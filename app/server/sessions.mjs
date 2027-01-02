// Reads Claude Code data (read only) and turns it into projects and sessions.
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { lookupStartTimes } from './processes.mjs'
import { createTracker } from './subagents.mjs'

const UUID_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/i
const SESSION_JSON = /^\d+\.json$/ // never matches *.key
const SESSION_ID = /^[\w-]{1,100}$/
const HOME_TRIES = 50 // rows looked at for the folder a session was started in
const CONCURRENCY = 4, RING = 8, SMALL = 64 * 1024, NEWLINE = 10
const SKIP_PREFIX = ['{"type":"api-request', '{"type":"data-flow', '{"type":"file-history'].map(s => Buffer.from(s))
const TITLE_KINDS = [['custom-title', 'customTitle'], ['ai-title', 'aiTitle'], ['agent-name', 'agentName']]
  .map(([type, field]) => ({ type, field, needle: Buffer.from(`"type":"${type}"`) }))
// the main agent's own replies and where the conversation was tidied up, for how full its context is
const ASSISTANT = Buffer.from('"type":"assistant"'), USAGE = Buffer.from('"usage":'), COMPACT = Buffer.from('"compact_boundary"')
const NOT_MAIN = ['"isSidechain":true', '"model":"<synthetic>"'].map(s => Buffer.from(s))
const count = value => Number.isFinite(value) && value >= 0 ? value : 0
const CWD = Buffer.from('"cwd":"'), TIMESTAMP = Buffer.from('"timestamp":"'), USER = Buffer.from('"type":"user"'), TOOL_RESULT = Buffer.from('"tool_use_id"')

const parse = buffer => { try { const o = JSON.parse(buffer.toString('utf8')); return o && typeof o === 'object' ? o : null } catch { return null } }
const text = value => typeof value === 'string' ? value : ''
export const cleanTitle = value => text(value).replace(/\s+/g, ' ').trim().slice(0, 200)

// One project per folder: trailing slashes dropped, compared without case.
export function normalizeFolder(cwd) {
  let folder = cwd
  if (/^[a-z]:/i.test(folder)) folder = folder.replaceAll('/', '\\')
  folder = folder.replace(/(?<=.)[\\/]+$/, '')
  if (folder.endsWith(':')) folder += '\\'
  return folder
}
export const folderKey = cwd => normalizeFolder(cwd).toLowerCase()

// The folder a session was started in: Claude names the transcript's folder after it, with every other
// sign made a dash. Found at or above a folder the session was in, or '' when it is not there.
export function startFolder(cwd, file) {
  const name = path.basename(path.dirname(file)).toLowerCase()
  for (let folder = normalizeFolder(cwd); ; folder = path.dirname(folder)) {
    if (folder.replace(/[^a-z0-9]/gi, '-').toLowerCase() === name) return folder
    if (path.dirname(folder) === folder) return ''
  }
}

export function dropReminders(text) {
  const open = '<system-reminder>', close = '</system-reminder>'
  let out = '', at = 0
  for (;;) {
    const from = text.indexOf(open, at), to = from < 0 ? -1 : text.indexOf(close, from)
    if (to < 0) return out + text.slice(at)
    out += text.slice(at, from) + ' '
    at = to + close.length
  }
}

// The newest of these rows decides: { used, model }; used is null when tidied up since: the size recorded then
// leaves out the instructions and tools, about two thirds of what the next reply turns out to use.
function contextOf(rows, known) {
  let tidied = false
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = parse(rows[i])
    if (!row || row.isSidechain) continue
    if (row.type === 'system' && row.subtype === 'compact_boundary') {
      tidied = true
    } else if (row.type === 'assistant' && row.message?.usage && row.message.model !== '<synthetic>') {
      const usage = row.message.usage, model = text(row.message.model)
      return tidied ? { used: null, model } : { used: count(usage.input_tokens) + count(usage.cache_read_input_tokens) + count(usage.cache_creation_input_tokens), model }
    }
  }
  return tidied ? { used: null, model: known?.model ?? '' } : known
}

// First thing the user typed, or '' when this row is not a real prompt.
function promptText(row) {
  if (row.type !== 'user' || row.isMeta || row.isSidechain || row.isCompactSummary) return ''
  if (row.origin?.kind && row.origin.kind !== 'human') return ''
  const content = row.message?.content
  let value = typeof content === 'string' ? content
    : Array.isArray(content) ? content.filter(b => b?.type === 'text').map(b => text(b.text)).join(' ') : ''
  value = dropReminders(value).replace(/<\/?pasted_content[^<>]*>/g, ' ').trim()
  if (/^(<command-|<local-command|<task-notification|\[Request interrupted|Caveat:)/.test(value)) return ''
  return [...cleanTitle(value)].slice(0, 20).join('')
}

const newRecord = file => ({ file, offset: 0, size: 0, mtime: 0, titles: {}, first: '', home: '', homeTries: 0, cwd: '', branch: '', time: 0, context: null, scanned: false, failed: false })

// Hands every complete line between `start` and `size` to `take`; returns where the next one begins.
export async function eachLine(handle, start, size, take) {
  let offset = start, position = start, parts = []
  if (size <= start) return offset
  const stream = handle.createReadStream({ start, end: size - 1, autoClose: false, highWaterMark: 1 << 20 })
  for await (const chunk of stream) {
    let from = 0
    for (let at; (at = chunk.indexOf(NEWLINE, from)) !== -1; from = at + 1) {
      const piece = chunk.subarray(from, at)
      take(parts.length ? Buffer.concat([...parts, piece]) : piece)
      parts = []
      offset = position + at + 1
    }
    if (from < chunk.length) parts.push(chunk.subarray(from))
    position += chunk.length
  }
  return offset
}

// Reads only what was appended since the last call; an unfinished last line waits.
export async function scanFile(record, stat) {
  if (stat.size < record.size) Object.assign(record, newRecord(record.file))
  const handle = await fsp.open(record.file, 'r')
  try {
    if (record.offset > 0) {
      const byte = Buffer.alloc(1)
      await handle.read(byte, 0, 1, record.offset - 1)
      if (byte[0] !== NEWLINE) Object.assign(record, newRecord(record.file)) // rewritten
    }
    const cwdRing = [], timeRing = [], contextRing = []
    const keep = (ring, line) => { ring.push(line); if (ring.length > RING) ring.shift() }
    const take = line => {
      if (isSkipped(line)) return
      if (line.length < SMALL) {
        const kind = TITLE_KINDS.find(k => line.includes(k.needle))
        if (kind) {
          const row = parse(line)
          if (row?.type === kind.type) {
            const title = cleanTitle(row[kind.field])
            if (title) record.titles[kind.type] = title
            return
          }
        }
      }
      if (line.includes(CWD)) {
        keep(cwdRing, line)
        // where it began, which stays when the agent moves to another folder
        if (!record.home && record.homeTries < HOME_TRIES) {
          record.homeTries++
          const at = text(parse(line)?.cwd)
          if (at) record.home = startFolder(at, record.file)
        }
      }
      if (line.includes(TIMESTAMP)) keep(timeRing, line)
      if ((line.includes(ASSISTANT) && line.includes(USAGE) && !NOT_MAIN.some(n => line.includes(n)))
        || (line.length < SMALL && line.includes(COMPACT))) keep(contextRing, line)
      if (!record.first && line.includes(USER) && !line.includes(TOOL_RESULT)) {
        const row = parse(line)
        if (row) record.first = promptText(row)
      }
    }
    record.offset = await eachLine(handle, record.offset, stat.size, take)
    // newest first; a nested "cwd" is not a top level one, so fall back to earlier rows
    for (let i = cwdRing.length - 1, haveCwd = false; i >= 0; i--) {
      const row = parse(cwdRing[i])
      if (!row) continue
      if (!haveCwd && typeof row.cwd === 'string' && row.cwd) {
        record.cwd = row.cwd
        haveCwd = true
      }
      if (haveCwd && typeof row.gitBranch === 'string') { record.branch = row.gitBranch; break }
    }
    for (let i = timeRing.length - 1; i >= 0; i--) {
      const time = Date.parse(parse(timeRing[i])?.timestamp)
      if (time) { record.time = time; break }
    }
    record.context = contextOf(contextRing, record.context)
    record.size = stat.size
    record.mtime = stat.mtimeMs
    record.scanned = true
    record.failed = false
  } finally {
    await handle.close()
  }
}

async function pool(items, limit, work) {
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await work(items[next++])
  }))
}

const list = async dir => { try { return await fsp.readdir(dir, { withFileTypes: true }) } catch { return [] } }

export function pidAlive(pid) {
  try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' }
}

export const isSkipped = line => SKIP_PREFIX.some(p => line.length >= p.length && line.compare(p, 0, p.length, 0, p.length) === 0)

export function createStore({ claudeDir, lookup = lookupStartTimes, isAlive = pidAlive, onProgress = () => {}, recheckMs = 60000, hidden: ownFolder = '' }) {
  const projectsDir = path.join(claudeDir, 'projects'), sessionsDir = path.join(claudeDir, 'sessions')
  const records = new Map() // file -> record
  const matches = new Map() // "pid:procStart:sessionId" -> process is still the same one
  const trackers = new Map() // session id -> its subagents, most recently used last
  const folders = new Map() // folder key -> { exists, checked }
  let live = new Map() // session id -> session json of a running process
  let since = new Map() // session id -> when it was opened, the earliest of its processes
  let hidden = new Set() // ids only known from spare or parked processes
  let counts = new Map() // session id -> running subagents
  let ready = false, broken = false, listed = false, checkedAll = 0

  // resolves once the list is usable; `confirmed` settles later, when start times are known
  async function readLive() {
    const found = []
    for (const entry of await list(sessionsDir)) {
      if (!entry.isFile() || !SESSION_JSON.test(entry.name)) continue
      try {
        const json = JSON.parse(await fsp.readFile(path.join(sessionsDir, entry.name), 'utf8'))
        if (ownFolder && folderKey(text(json.cwd)) === folderKey(ownFolder)) continue // the short-lived usage query
        if (Number.isInteger(json.pid) && json.pid > 0 && SESSION_ID.test(json.sessionId) && isAlive(json.pid)) found.push(json)
      } catch {} // half written or unreadable: try again next time
    }
    const keyOf = json => `${json.pid}:${json.procStart}:${json.sessionId}`
    const present = new Set(found.map(keyOf))
    for (const key of matches.keys()) if (!present.has(key)) matches.delete(key)
    // new or changed ones at once; everything again now and then, in case a pid was reused
    const sweep = Date.now() - checkedAll >= recheckMs
    const due = found.filter(json => typeof json.procStart === 'string' && (sweep || !matches.has(keyOf(json))))
    if (sweep) checkedAll = Date.now()
    // the list is built from what is known so far; the lookup settles the rest
    const apply = () => {
      const next = new Map(), skipped = new Set(), opened = new Map()
      for (const json of found) {
        if (matches.get(keyOf(json)) === false) continue
        if (json.spare || json.parkedJobId) { skipped.add(json.sessionId); continue }
        const other = next.get(json.sessionId)
        if (!other || (json.updatedAt || 0) > (other.updatedAt || 0)) next.set(json.sessionId, json)
        opened.set(json.sessionId, Math.min(opened.get(json.sessionId) ?? Infinity, json.startedAt || 1))
      }
      live = next
      since = opened
      hidden = new Set([...skipped].filter(id => !next.has(id)))
    }
    if (!due.length) { apply(); return {} }
    // a new process counts as running until its start time says otherwise
    for (const json of due) if (!matches.has(keyOf(json))) matches.set(keyOf(json), undefined)
    apply()
    const confirmed = lookup(due.map(json => json.pid)).catch(() => new Map()).then(times => {
      for (const json of due) {
        const actual = times.get(json.pid), key = keyOf(json)
        // no answer: keep what was known
        matches.set(key, actual === undefined ? matches.get(key) ?? true : actual === json.procStart)
      }
      apply()
      onProgress()
    })
    return { confirmed }
  }

  async function listTranscripts() {
    let dirs
    try { dirs = await fsp.readdir(projectsDir, { withFileTypes: true }) }
    catch {
      broken = true
      return []
    }
    const found = []
    dirs = dirs.filter(d => d.isDirectory())
    let blocked = 0
    await pool(dirs, 16, async dir => {
      const base = path.join(projectsDir, dir.name)
      let entries = []
      try { entries = await fsp.readdir(base, { withFileTypes: true }) } catch { blocked++ }
      for (const entry of entries) {
        if (!entry.isFile() || !UUID_FILE.test(entry.name)) continue
        const file = path.join(base, entry.name)
        try { found.push({ file, stat: await fsp.stat(file) }) } catch {}
      }
    })
    broken = dirs.length > 0 && blocked === dirs.length
    return found
  }

  // the subagents of one session; the list and the subagent column share it, so their numbers agree
  function tracker(id) {
    const held = trackers.get(id) ?? createTracker({ id, locate: () => bestRecords().get(id)?.file ?? null, live: () => live.has(id) && since.get(id) })
    trackers.delete(id)
    trackers.set(id, held)
    let spare = trackers.size - live.size - 3
    for (const other of trackers.keys()) {
      if (spare <= 0) break
      if (other !== id && !live.has(other)) { trackers.delete(other); spare-- }
    }
    return held
  }

  async function countSubagents() {
    const next = new Map()
    for (const id of live.keys()) {
      try {
        const held = tracker(id)
        await held.refresh()
        next.set(id, held.running)
      } catch {}
    }
    counts = next
  }

  // the same session can be in two folders after /cd; the newest file wins
  function bestRecords() {
    const best = new Map()
    for (const record of records.values()) {
      const id = path.basename(record.file, '.jsonl')
      const other = best.get(id)
      if (!other || record.mtime > other.mtime) best.set(id, record)
    }
    return best
  }

  async function checkFolders(wanted) {
    await Promise.all(wanted.map(async folder => {
      if (folder.startsWith('/')) return
      const key = folderKey(folder), known = folders.get(key)
      if (known && Date.now() - known.checked < 10000) return
      let exists = false
      try { exists = (await fsp.stat(folder)).isDirectory() } catch {}
      folders.set(key, { exists, checked: Date.now() })
    }))
  }

  // opened: folders the user picked, so that a missing one is noticed even without sessions
  async function refresh(opened = []) {
    const { confirmed } = await readLive()
    const found = await listTranscripts()
    // known from the start, so that an unread one says "loading" instead of "untitled"
    for (const { file } of found) if (!records.has(file)) records.set(file, newRecord(file))
    listed = true
    const present = new Set(found.map(f => f.file))
    for (const file of records.keys()) if (!present.has(file)) records.delete(file)
    const changed = found.filter(({ file, stat }) => {
      const record = records.get(file)
      return !record?.scanned || record.size !== stat.size || record.mtime !== stat.mtimeMs
    }).sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs)
    await pool(changed, CONCURRENCY, async ({ file, stat }) => {
      const record = records.get(file)
      try { await scanFile(record, stat) } catch { record.failed = true; record.scanned = false }
      onProgress()
    })
    await confirmed
    await countSubagents()
    await checkFolders(snapshot(opened).projects.map(p => p.folder))
    ready = true
    onProgress()
  }

  // `override(id)` is what this program knows about a session it has taken over
  function snapshot(opened = [], override) {
    const sessions = [], best = bestRecords()
    const add = (id, record, json) => {
      const cwd = record?.home || record?.cwd || text(json?.cwd)
      if (!cwd) return
      const folder = normalizeFolder(cwd), titles = record?.titles ?? {}
      const status = override?.(id) ?? (!json ? 'ended' : json.status === 'busy' || json.status === 'waiting' ? json.status : 'idle')
      const time = record?.time || record?.mtime || json?.updatedAt || json?.statusUpdatedAt || json?.startedAt || 0
      sessions.push({ id, folder, key: folderKey(cwd), status, time: Math.round(time),
        title: titles['custom-title'] || titles['ai-title'] || titles['agent-name'] || record?.first
          || ((record ? record.scanned : listed) ? '未命名的工作' : '讀取中…'),
        branch: record?.branch && record.branch !== 'HEAD' ? record.branch : '',
        context: record?.context ?? null,
        remote: cwd.startsWith('/'), subagents: status !== 'ended' ? counts.get(id) ?? 0 : 0 })
    }
    for (const [id, record] of best) {
      if (hidden.has(id) || record.failed) continue
      if (record.scanned || live.has(id)) add(id, record, live.get(id))
    }
    for (const [id, json] of live) if (!best.has(id)) add(id, null, json)
    sessions.sort((a, b) => (a.status === 'ended') - (b.status === 'ended') || b.time - a.time || a.id.localeCompare(b.id))

    const projects = new Map()
    const project = (key, folder) => {
      let p = projects.get(key)
      if (!p) projects.set(key, p = { key, folder, time: 0, busy: 0, waiting: false, missing: folders.get(key)?.exists === false })
      return p
    }
    // newest first, so the spelling of the latest session names the folder
    for (const s of [...sessions].sort((a, b) => b.time - a.time)) {
      const p = project(s.key, s.folder)
      p.time = Math.max(p.time, s.time)
      if (s.status === 'busy') p.busy++
      if (s.status === 'waiting') p.waiting = true
    }
    for (const { folder, at } of opened) {
      const p = project(folderKey(folder), normalizeFolder(folder))
      p.time = Math.max(p.time, at)
    }
    return { ready, dir: claudeDir, error: !sessions.length && (broken || (records.size > 0 && [...records.values()].every(r => r.failed))),
      sessions, projects: [...projects.values()].sort((a, b) => b.time - a.time || a.key.localeCompare(b.key)) }
  }

  // the transcript of a listed session: null when unknown, { file: null } before it has one
  function transcript(id) {
    if (!snapshot().sessions.some(s => s.id === id)) return null
    return { file: bestRecords().get(id)?.file ?? null }
  }

  // Live processes, other than `own`, that have this session open right now (read fresh, not from the list).
  // Throws when that cannot be told: the caller must then not start another.
  async function owners(id, own = new Set()) {
    let names
    try { names = await fsp.readdir(sessionsDir) }
    catch (error) { if (error.code === 'ENOENT') return []; throw error }
    const found = []
    for (const name of names) {
      if (!SESSION_JSON.test(name)) continue
      let json = null
      for (let attempt = 0; attempt < 2 && !json; attempt++) {
        if (attempt) await new Promise(resolve => setTimeout(resolve, 150))
        try { json = JSON.parse(await fsp.readFile(path.join(sessionsDir, name), 'utf8')) }
        catch (error) { if (error.code === 'ENOENT') break }
      }
      const pid = json?.pid ?? Number.parseInt(name, 10)
      if (own.has(pid) || !isAlive(pid)) continue
      if (!json) {
        if (await fsp.stat(path.join(sessionsDir, name)).then(() => true, () => false)) throw new Error('unreadable')
        continue
      }
      if (json.sessionId === id) found.push(json)
    }
    if (!found.length) return []
    const times = await lookup(found.map(json => json.pid)).catch(() => new Map())
    // no answer: it counts
    return found.filter(json => typeof json.procStart !== 'string' || times.get(json.pid) === undefined || times.get(json.pid) === json.procStart).map(json => json.pid)
  }

  return { refresh, snapshot, transcript, tracker, owners }
}
