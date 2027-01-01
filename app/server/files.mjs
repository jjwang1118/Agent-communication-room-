// The files a session changed, what each was like before, and whether it may be written back.
// Read only: everything that writes is in restore.mjs.
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { pidAlive } from './sessions.mjs'
import { createParser, createReader } from './transcript.mjs'
import { DIFF_BYTES, DIFF_LINES, DIFF_MS, SLICE_MS, diffSteps, inSlices, splitLines } from './line-diff.mjs'
import { isListFile, ours } from './tasks.mjs'

export const FILE_MAX = 20 * 1024 * 1024
const LINES_SHOWN = 2000, HELD = 3, LIST_DIFF_MS = 100, PART_MS = 300
const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
export const WHY = {
  outside: '這個檔案在專案外面，不能從這裡復原', own: '這是 Claude Code 或操作台自己的檔案，不能從這裡復原', unknown: '找不到修改之前的內容，沒辦法復原',
  broken: '復原的紀錄壞掉了，現在只能看，備份還在', big: '檔案超過 20 MB，不能從這裡復原', readonly: '這個檔案是唯讀的，沒辦法復原', folder: '原本的資料夾已經不在了，沒辦法復原',
}

const str = value => typeof value === 'string' ? value : ''
export const sha = data => crypto.createHash('sha256').update(data).digest('hex')
const norm = text => text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
// the same words, but another mark at the start or other line ends
function reshaped(a, b) {
  const shape = text => {
    const crlf = text.includes('\r\n'), lf = /(^|[^\r])\n/.test(text)
    return [text.startsWith('\uFEFF'), crlf || lf ? `${+crlf}${+lf}` : '']
  }
  const [mark, ends] = shape(a), [mark2, ends2] = shape(b)
  return mark !== mark2 || (!!ends && !!ends2 && ends !== ends2)
}
const lower = file => path.resolve(file).toLowerCase()
export const inside = (root, file) => lower(file).startsWith(lower(root).replace(/\\?$/, path.sep))
const same = (a, b) => lower(a) === lower(b)
const real = file => { try { return fs.realpathSync.native(file) } catch { return path.resolve(file) } }
// UNC and device paths are never touched: looking at one can already reach over the network
const local = file => process.platform !== 'win32' || /^[a-z]:\\/i.test(file)

// ---------- what a transcript says ----------

const SNAPSHOT = Buffer.from('"type":"file-history-snapshot"'), RESULT = Buffer.from('"toolUseResult"'), CWD = Buffer.from('"cwd"')

const hunksOf = value => (Array.isArray(value) ? value : []).filter(h => Array.isArray(h?.lines))
  .map(h => ({ oldStart: Number(h.oldStart) || 0, newStart: Number(h.newStart) || 0, newLines: Number(h.newLines) || 0, lines: h.lines.filter(l => typeof l === 'string') }))

export function createChanges({ agent = '' } = {}) {
  const changes = [], backups = new Map(), rows = new Set(), firsts = new Set(), places = new Set()
  let said = '', cwd = ''
  // which messages are yours is the chat's business: ask it
  const turns = agent ? null : createParser({ keep: 1, onYou: text => { said = text.replace(/\s+/g, ' ').slice(0, 200) } })

  function add(change) {
    const key = change.path.toLowerCase()
    // the content before is only of use for the first change of a file
    if (typeof change.original === 'string') {
      change.originalHash = sha(norm(change.original))
      if (firsts.has(key)) change.original = null
    }
    firsts.add(key)
    changes.push({ agent, said, ...change })
  }

  function take(line) {
    const snapshot = !agent && line.includes(SNAPSHOT)
    turns?.take(line)
    if (!snapshot && !line.includes(RESULT) && (cwd || !line.includes(CWD))) return
    let row
    try { row = JSON.parse(line.toString('utf8')) } catch { return }
    if (!row || typeof row !== 'object' || (row.isSidechain && !agent)) return
    if (row.type === 'file-history-snapshot') {
      for (const [file, b] of Object.entries(row.snapshot?.trackedFileBackups ?? {})) {
        const version = Number(b?.version), time = Date.parse(b?.backupTime) || 0, old = backups.get(file)
        if (!Number.isFinite(version) || !(b.backupFileName === null || typeof b.backupFileName === 'string')) continue
        if (!old || version < old.version || (version === old.version && time < old.time)) backups.set(file, { name: b.backupFileName, version, time })
      }
      return
    }
    cwd ||= str(row.cwd)
    if (str(row.cwd)) places.add(row.cwd)
    const out = row.toolUseResult
    if (!out || typeof out !== 'object') return
    if (Array.isArray(row.message?.content) && row.message.content.some(b => b?.is_error)) return
    if (typeof row.uuid === 'string') {
      if (rows.has(row.uuid)) return
      rows.add(row.uuid)
    }
    const time = Date.parse(row.timestamp) || 0, base = str(row.cwd) || cwd
    const full = file => path.isAbsolute(file) || !base ? path.resolve(file) : path.resolve(base, file)
    if (str(out.filePath) && Array.isArray(out.structuredPatch)) {
      const patch = hunksOf(out.structuredPatch), shared = { path: full(out.filePath), time, patch, original: out.originalFile }
      if (typeof out.oldString === 'string' && typeof out.newString === 'string') add({ ...shared, kind: 'edit', old: out.oldString, new: out.newString, all: out.replaceAll === true })
      else if (typeof out.content === 'string') add({ ...shared, kind: out.type === 'create' ? 'create' : 'write', content: out.content })
    }
    for (const file of Array.isArray(out.bashEditDiff?.files) ? out.bashEditDiff.files : []) {
      if (str(file?.filePath)) add({ kind: 'bash', path: full(file.filePath), time, patch: hunksOf(file.hunks) })
    }
  }
  return { take, changes, backups, places, get cwd() { return cwd } }
}

// ---------- doing the changes again ----------

const untabbed = line => line.replace(/^\t+/, tabs => '  '.repeat(tabs.length))

function patched(text, hunks) {
  const lines = text.split('\n')
  for (const h of [...hunks].sort((a, b) => b.oldStart - a.oldStart)) {
    const at = Math.max(0, h.oldStart - 1), next = []
    let i = at
    for (const line of h.lines) {
      const sign = line[0]
      if (sign === '+') next.push(line.slice(1).replace(/\r$/, ''))
      else if (sign === ' ' || sign === '-') {
        if (i >= lines.length || untabbed(lines[i]) !== untabbed(line.slice(1).replace(/\r$/, ''))) return null
        if (sign === ' ') next.push(lines[i])
        i++
      }
    }
    lines.splice(at, i - at, ...next)
  }
  return lines.join('\n')
}

// `state` is the text (LF, no BOM) or null for no file. `ok` is false when the change does not fit it.
export function replayStep(state, c) {
  if (c.kind === 'create') return { ok: state === null, state: norm(c.content) }
  if (c.kind === 'write') {
    const content = norm(c.content)
    const ok = state !== null && (c.originalHash ? sha(state) === c.originalHash : c.patch.length ? patched(state, c.patch) !== null : state === content)
    return { ok, state: content }
  }
  if (c.kind === 'bash') {
    const out = c.patch.length ? patched(state ?? '', c.patch) : null
    const emptied = c.patch.length > 0 && c.patch.every(h => h.newLines === 0)
    return { ok: out !== null, state: out === null ? state : emptied && !out.trim() ? null : out }
  }
  let old = norm(c.old)
  const next = norm(c.new)
  if (state === null || !old) return { ok: !old && !state, state: !old && !state ? next : state }
  if (!state.includes(old)) return { ok: false, state }
  // removing a whole line takes its line break with it
  if (!next && !old.endsWith('\n') && state.includes(`${old}\n`)) old += '\n'
  return { ok: true, state: c.all ? state.split(old).join(next) : state.replace(old, () => next) }
}

// the recorded lines around an edit, where there are any, have to be in place too
const fits = (state, c) => c.kind === 'bash' && !c.patch.length || replayStep(state, c).ok && (c.kind !== 'edit' || !c.patch.length || patched(state ?? '', c.patch) !== null)

// ---------- the files on disk ----------

const RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i

// Why this path must not be written, or ''. Looked at level by level, right before writing as well.
export function blocked(file, { root, forbidden, editRoot }) {
  if (!local(file) || path.resolve(file) !== file || !inside(root, file)) return WHY.outside
  if (forbidden.some(f => same(f, file) || inside(f, file))) return WHY.own
  const top = path.parse(file).root, parts = file.slice(top.length).split(path.sep)
  for (const part of parts) {
    if (!part || part.includes(':') || /[. ]$/.test(part) || RESERVED.test(part) || /^\.(git|claude)$/i.test(part)) return WHY.outside
  }
  if (editRoot !== undefined && !(editRoot && inside(real(editRoot), file))) return WHY.outside
  let at = top
  for (let i = 0; i < parts.length; i++) {
    at = path.join(at, parts[i])
    const last = i === parts.length - 1
    let stat
    try { stat = fs.lstatSync(at) } catch (error) {
      return error.code !== 'ENOENT' ? WHY.outside : last ? '' : WHY.folder
    }
    if (stat.isSymbolicLink() || (last ? !stat.isFile() || stat.nlink > 1 : !stat.isDirectory())) return WHY.outside
    // short names, drives that stand for a folder and the like: the real place has to be the one named
    let actual
    try { actual = fs.realpathSync.native(at) } catch { return WHY.outside }
    if (!same(actual, at)) return WHY.outside
    if (last && !(stat.mode & 0o200)) return WHY.readonly
  }
  return ''
}

// { exists, hash, size, bytes } ; bytes is left out for a very large file
export function readNow(file) {
  let stat
  try { stat = fs.lstatSync(file) } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return { exists: false, hash: 'none', size: 0, bytes: null }
    throw error
  }
  if (!stat.isFile()) return { exists: true, hash: `other:${stat.mtimeMs}`, size: 0, bytes: null, odd: true }
  if (stat.size > FILE_MAX) return { exists: true, hash: `big:${stat.size}:${stat.mtimeMs}`, size: stat.size, bytes: null }
  const bytes = fs.readFileSync(file)
  return { exists: true, hash: sha(bytes), size: bytes.length, bytes }
}

const statSign = file => { try { const s = fs.lstatSync(file); return `${s.size}:${s.mtimeMs}:${s.ctimeMs}:${s.mode}` } catch { return '-' } }
const textOf = bytes => bytes.toString('utf8')
const isBinary = bytes => bytes.includes(0)
const UNKNOWN = { known: false, hash: 'unknown' }
const absent = { known: true, exists: false, hash: 'none', bytes: null }
const present = bytes => ({ known: true, exists: true, hash: sha(bytes), bytes })

// The content the recorded text stands for. Line ends it has itself are kept; otherwise those of the file
// as it is now, and its mark. The record may have lost either, so only the text is certain.
function asNow(original, now) {
  if (original.includes('\uFFFD')) return null
  let text = original
  if (now.exists) {
    if (!now.bytes || isBinary(now.bytes)) return null
    const current = textOf(now.bytes)
    if (!Buffer.from(current).equals(now.bytes)) return null // not UTF-8: the record cannot be exact
    const crlf = current.split('\r\n').length - 1, lf = current.split('\n').length - 1 - crlf
    if (!text.includes('\r\n')) {
      text = text.replace(/^\uFEFF/, '')
      if (crlf && !lf) text = text.replace(/\n/g, '\r\n')
      if (current.startsWith('\uFEFF')) text = '\uFEFF' + text
    }
  }
  return Buffer.from(text)
}

// The long name of every part given in the short 8.3 form. Links stay as they are named: they are refused later.
export function longName(file) {
  if (!local(file) || !file.includes('~')) return file
  const top = path.parse(file).root
  let at = top
  for (const part of file.slice(top.length).split(path.sep)) {
    let name = part
    if (part.includes('~')) {
      try {
        const here = path.join(at, part)
        if (!fs.lstatSync(here).isSymbolicLink()) name = path.basename(fs.realpathSync.native(here))
      } catch {} // not there: as written
    }
    at = path.join(at, name)
  }
  return at
}

// gives the rest of the program a turn once the last one was a while ago
function createPause() {
  let since = performance.now()
  return async () => {
    if (performance.now() - since < SLICE_MS) return false
    await new Promise(setImmediate)
    since = performance.now()
    return true
  }
}

// ---------- the list of one session ----------

export const fileId = (session, key) => sha(`${session}\n${key}`).slice(0, 24)

export function createFiles({ store, claudeDir, dir, git, undo, control, editRoot }) {
  const { blob } = undo
  const held = new Map() // session id -> readers, kept for the last few looked at
  const protectedFolders = () => [claudeDir, path.join(os.homedir(), '.claude'), dir, APP].map(real)
  const secret = (claude, file) => inside(claude, file) && /(\.key|credentials[^\\/]*)$/i.test(file)

  const session = id => store.snapshot().sessions.find(s => s.id === id)

  async function rootOf(folder) {
    const top = await git.top(folder), home = real(os.homedir())
    // a home folder kept in git does not make everything in it this project
    if (top && (same(top, home) || inside(top, home))) return path.resolve(folder)
    return top && (same(top, folder) || inside(top, folder)) ? top : path.resolve(folder)
  }

  // every recorded change of one session, oldest first; only what was appended is read
  async function gather(id) {
    const entry = held.get(id) ?? { readers: new Map(), cache: new Map(), running: Promise.resolve() }
    held.delete(id)
    held.set(id, entry)
    for (const other of held.keys()) { if (held.size <= HELD) break; held.delete(other) }
    const read = async () => {
      const main = store.transcript(id)?.file ?? null
      const wanted = new Map(main ? [['', main]] : [])
      if (main) {
        const sub = path.join(path.dirname(main), id, 'subagents')
        let names = []
        try { names = await fsp.readdir(sub, { recursive: true }) } catch (error) { if (error.code !== 'ENOENT') throw error }
        for (const name of names) {
          const agent = /^agent-([\w-]{1,80})\.jsonl$/.exec(path.basename(name))?.[1]
          if (agent) wanted.set(agent, path.join(sub, name))
        }
      }
      for (const key of entry.readers.keys()) if (!wanted.has(key)) entry.readers.delete(key)
      for (const [agent, file] of wanted) {
        let reader = entry.readers.get(agent)
        if (!reader) entry.readers.set(agent, reader = createReader(() => ({ file }), { agent }, createChanges))
        await reader.refresh()
        // with a part missing, "before" could be wrong
        if (reader.failed) throw new Error('unreadable')
      }
      const parsers = [...entry.readers.values()].map(r => r.parser), top = entry.readers.get('')?.parser
      return { changes: parsers.flatMap(p => p.changes).sort((a, b) => a.time - b.time), backups: top?.backups ?? new Map(), places: [...top?.places ?? []], cwd: top?.cwd ?? '', epoch: [...entry.readers.values()].map(r => r.epoch).join() }
    }
    const next = entry.running.then(read, read)
    entry.running = next.catch(() => {})
    return { entry, ...await next }
  }

  // what the file was like before this conversation changed it
  function original(id, first, backup, now) {
    if (backup && !(first && first.time < backup.time)) {
      let before = null
      if (backup.name === null) before = absent
      else if (/^[\w@-][\w@.-]{0,200}$/.test(backup.name)) {
        const file = path.join(claudeDir, 'file-history', id, backup.name)
        try { if (fs.statSync(file).size <= FILE_MAX) before = present(fs.readFileSync(file)) } catch {} // cleared away
      }
      // the first change has to fit it, or it is not the content before
      if (before && (!first || fits(before.exists ? norm(textOf(before.bytes)) : null, first))) return before
    }
    if (first?.kind === 'create') return absent
    if (typeof first?.original === 'string') {
      const bytes = asNow(first.original, now)
      // the record has the words; whether it kept the mark at the start and the line ends is not certain
      if (bytes) return { ...present(bytes), loose: true }
    }
    return UNKNOWN
  }

  async function compareBytes(before, after, ms) {
    if ((before && isBinary(before)) || (after && isBinary(after))) return { note: 'binary' }
    if ((before?.length ?? 0) > DIFF_BYTES || (after?.length ?? 0) > DIFF_BYTES) return { note: 'large' }
    const a = before ? splitLines(textOf(before)) : [], b = after ? splitLines(textOf(after)) : []
    if (a.length > DIFF_LINES || b.length > DIFF_LINES) return { note: 'large' }
    return await inSlices(diffSteps(a, b, ms)) ?? { note: 'large' }
  }

  const counted = change => {
    let add = 0, del = 0
    for (const h of change.patch) for (const l of h.lines) { if (l[0] === '+') add++; else if (l[0] === '-') del++ }
    if (change.kind === 'create') add = splitLines(change.content).length
    return { add, del }
  }

  // what was noted about a file, brought up to date with what is in it now
  const anchorOf = record => Math.max(record?.kept?.at ?? 0, record?.restored?.at ?? 0)

  // one file of one session; null when there is nothing to show
  async function judge(id, file, found, root, { ms, forbidden, pause }) {
    const now = readNow(file)
    const record = undo.settle(id, file.toLowerCase(), now.hash)
    const later = found.all.filter(c => c.time > anchorOf(record))
    const stuck = record?.restoring
    if (stuck) {
      return { state: 'interrupted', kind: now.exists ? 'mod' : 'del', add: null, del: null, why: '', now, base: { known: false, hash: stuck.before }, later,
        recover: { can: stuck.before === 'none' || !!blob(stuck.blob, stuck.before), what: stuck.what, gone: stuck.before === 'none', backup: stuck.before === 'none' ? '' : blob.path(stuck.blob) },
        seen: sha(`${now.hash}|${stuck.before}`) }
    }
    let base
    if (record?.kept) {
      const bytes = record.kept.hash === 'none' ? null : blob(record.kept.blob, record.kept.hash)
      base = record.kept.hash === 'none' ? absent : bytes ? present(bytes) : { known: false, hash: record.kept.hash }
    } else base = original(id, found.all[0], found.backup, now)

    let state = 'pending', back = null
    const noted = record?.kept || record?.restored
    // a file with backups stays on the list, or they could no longer be reached from here
    const backed = () => undo.backups(id, file.toLowerCase()).length > 0
    if (record?.restored) {
      const { after, before, blob: name } = record.restored
      if (now.hash === after) {
        state = 'restored'
        back = before === 'none' || blob(name, before) ? { can: true } : { can: false, why: '備份已經清掉了，沒辦法取消' }
      } else {
        back = { can: false, why: '復原之後又改過，沒辦法取消', backup: before === 'none' ? '' : blob.path(name) }
        if (!later.length) state = 'restored'
      }
    } else if (record?.kept && now.hash === record.kept.hash) state = 'kept'
    else if (!noted && base.known && (base.hash === now.hash || (!base.exists && !now.exists))) {
      if (!backed()) return null
      state = 'same'
    }

    const kind = base.known && !base.exists ? 'new' : !now.exists ? 'del' : 'mod'
    // other: compared, and something else changed it too. unsure: there was no way to compare
    let diff = null, other = false, unsure = false
    if (state === 'pending' && base.known) {
      diff = !now.exists || now.bytes ? await compareBytes(base.bytes, now.bytes, ms) : { note: 'large' }
      if (diff.note) unsure = true
      else {
        let text = base.exists ? norm(textOf(base.bytes)) : null, fits = true, loose = false
        for (const change of later) {
          await pause()
          const next = replayStep(text, change)
          fits &&= next.ok
          text = next.state
          loose ||= change.kind === 'bash'
        }
        const actual = now.exists ? norm(textOf(now.bytes)) : null
        const trim = value => loose && value !== null ? value.replace(/\n$/, '') : value
        other = !fits || trim(text) !== trim(actual)
      }
    }
    // null: not counted, which is not the same as none
    let add = diff?.added ?? null, del = diff?.removed ?? null
    if (!base.known) {
      let a = 0, d = 0
      for (const change of later) { const n = counted(change); a += n.add; d += n.del }
      if (a || d) { add = a; del = d }
    }
    // what something else did to the mark or the line ends since the last content that is on record
    let format = !!base.loose
    if (!format && state === 'pending' && base.exists && now.bytes && !isBinary(now.bytes) && !isBinary(base.bytes)) {
      const written = later.findLast(c => c.kind === 'create' || c.kind === 'write')
      format = reshaped(written ? written.content : textOf(base.bytes), textOf(now.bytes))
    }
    // Claude is told of a restore it has not heard of, also when you changed the file yourself since
    const tell = state === 'restored' && !record.restored.told ? record.restored.at : 0
    const why = !base.known ? WHY.unknown : (now.bytes === null && now.exists) || base.bytes?.length > FILE_MAX ? (now.odd ? WHY.outside : WHY.big)
      : blocked(file, { root, forbidden, editRoot })
    return { state, kind, kept: !!record?.kept, tell, format, undo: back, other, unsure, add, del, why, base, now, diff, later, seen: sha(`${now.hash}|${base.hash}`) }
  }

  const byPlace = (a, b) => (b.state === 'interrupted') - (a.state === 'interrupted') || b.time - a.time || a.shown.localeCompare(b.shown)

  // The changed files with their state. `only`: that one file, read again. `part` hears what is ready so far.
  async function look(id, { only = '', ms = LIST_DIFF_MS, part } = {}) {
    const s = session(id)
    if (!s || s.remote) throw new Error('unreadable')
    const folder = longName(path.resolve(s.folder))
    const last = longName(await rootOf(folder))
    const { entry, changes, backups, places, cwd, epoch } = await gather(id)
    // The agent moves around: every folder it worked in is the project, not only the last one.
    // The widest that holds the file counts, a home folder only when there is no other.
    const home = real(os.homedir()), wide = f => same(f, home) || inside(f, home)
    const roots = [...new Set([last, ...places.filter(local).map(f => longName(path.resolve(f)))])].sort((a, b) => wide(a) - wide(b) || a.length - b.length)
    const rootFor = file => roots.find(r => inside(r, file)) ?? last
    const names8 = new Map(), long = file => names8.get(file) ?? names8.set(file, longName(file)).get(file)
    const claude = real(claudeDir), forbidden = protectedFolders()
    const files = new Map() // lower case path -> { file, all, backup }
    const at = file => {
      const key = file.toLowerCase()
      let found = files.get(key)
      if (!found) files.set(key, found = { file, all: [], backup: null })
      return found
    }
    const listed = ours(folder)
    for (const change of changes) {
      if (!local(change.path)) continue
      const file = long(change.path)
      if (!secret(claude, file) && !(listed && isListFile(folder, file))) at(file).all.push(change)
    }
    for (const [name, backup] of backups) {
      const found = files.get(long(path.resolve(cwd || s.folder, name)).toLowerCase())
      if (found && (!found.backup || backup.time < found.backup.time || (backup.time === found.backup.time && backup.version < found.backup.version))) found.backup = backup
    }
    // a restore that was not finished is shown even if the records of the change are gone
    for (const file of [...undo.unfinished(id), ...undo.backedUp(id)]) at(file)

    const tracker = store.tracker(id)
    if (changes.some(c => c.agent)) await tracker.refresh()
    const names = new Map(tracker.list.map(a => [a.id, a.name]))
    const who = agent => agent ? names.get(agent) ?? 'subagent' : '主 agent'

    // newest first, so that what is ready early stays where it is
    const order = [...files].map(([key, found]) => {
      const record = undo.saved(id, key), shownTime = found.all.findLast(c => c.time > anchorOf(record)) ?? found.all.at(-1)
      return { key, found, first: record?.restoring ? 1 : 0, time: shownTime?.time ?? 0, fid: fileId(id, key) }
    }).filter(f => !only || f.fid === only).sort((a, b) => b.first - a.first || b.time - a.time)

    const items = new Map(), pause = createPause()
    let told = performance.now()
    for (const { key, found, fid } of order) {
      if (await pause() && part && performance.now() - told > PART_MS) {
        told = performance.now()
        part(items)
      }
      const root = rootFor(found.file)
      const sign = () => [statSign(found.file), found.all.length, epoch, JSON.stringify(undo.saved(id, key)), undo.backups(id, key).length, found.backup?.name, root].join('|')
      let cached = only ? null : entry.cache.get(key)
      if (cached?.sign !== sign()) {
        let judged = null
        // a changed file that cannot be read stays on the list; nothing can be done with it
        try { judged = await judge(id, found.file, found, root, { ms, forbidden, pause }) } catch {
          judged = { state: 'pending', kind: 'mod', add: null, del: null, why: '讀不到這個檔案，沒辦法復原', now: {}, base: { known: false }, later: found.all, seen: 'unreadable' }
        }
        // signed after judging, which may have brought the note about the file up to date
        cached = { sign: sign(), judged }
        // the content itself is not remembered
        entry.cache.set(key, { sign: cached.sign, judged: judged && { ...judged, diff: null, base: { ...judged.base, bytes: undefined }, now: { ...judged.now, bytes: undefined } } })
      }
      const j = cached.judged
      if (!j) continue
      const newest = j.later.at(-1) ?? found.all.at(-1)
      const shown = inside(root, found.file) ? path.relative(root, found.file).replaceAll('\\', '/') : found.file
      items.set(fid, { ...j, id: fid, file: found.file, key, root, shown, who: who(newest?.agent), time: newest?.time ?? 0, agentName: who })
    }
    return { folder: s.folder, items }
  }

  const row = e => ({ viewOnly: !writable, id: e.id, path: e.shown, rel: inside(e.root, e.file) ? e.shown : e.file, kind: e.kind, kept: e.kept, state: e.state, add: e.add, del: e.del,
    who: e.who, time: e.time, why: undo.broken ? WHY.broken : e.why, other: e.other, unsure: e.unsure, format: e.format, tell: e.tell, gone: !e.now.exists, recover: e.recover, undo: e.undo, seen: e.seen })

  const answer = (id, items, more) => ({ id, list: [...items.values()].map(e => ({ e, r: row(e) })).sort((a, b) => byPlace(a.e, b.e)).map(x => x.r),
    ...(more && { computing: true }), ...(undo.broken && { broken: undo.folder }), ...(undo.damaged && { damaged: true }) })

  async function list(id, part) {
    try {
      const { items } = await look(id, { part: part && (ready => part(answer(id, ready, true))) })
      return answer(id, items)
    } catch {
      return { id, error: true }
    }
  }

  function clip(parts) {
    let room = LINES_SHOWN, over = false
    for (const part of parts) {
      part.hunks = part.hunks.map(({ at, lines }) => {
        if (lines.length > room) over = true
        const kept = lines.slice(0, Math.max(0, room))
        room -= lines.length
        return { at, lines: kept }
      }).filter(h => h.lines.length)
    }
    return { parts, over }
  }

  async function diff(id, fileId) {
    const e = (await look(id, { only: fileId, ms: DIFF_MS })).items.get(fileId)
    if (!e) return null
    let parts = [], note = ''
    if (e.state === 'interrupted') parts = []
    else if (!e.base.known) {
      parts = e.later.map(c => ({ label: `${new Date(c.time).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false })}・${e.agentName(c.agent)}`,
        hunks: c.kind === 'create' ? [{ at: 1, lines: splitLines(c.content).map(l => '+' + l) }] : c.patch.map(h => ({ at: h.newStart || 1, lines: h.lines.filter(l => l[0] !== '\\') })) }))
    } else if (e.now.exists && !e.now.bytes) note = 'large'
    else {
      const found = e.diff ?? await compareBytes(e.base.bytes, e.now.bytes, DIFF_MS)
      if (found.note) note = found.note
      else {
        parts = [{ hunks: found.hunks }]
        if (!found.hunks.length && e.base.hash !== e.now.hash) note = 'ends'
      }
    }
    // the same content twice: the newest is enough
    const seen = new Set(), backups = undo.backups(id, e.key).filter(b => !seen.has(b.hash) && seen.add(b.hash))
      .map(b => ({ id: b.id, time: b.time, why: b.why, size: b.size, same: b.hash === e.now.hash }))
    return { ...row(e), ...clip(parts), note, full: e.file, backups, folder: undo.folder, ...(undo.broken && { broken: undo.folder }),
      changes: e.later.map(c => ({ time: c.time, who: e.agentName(c.agent), agent: !!c.agent, ...counted(c), said: c.agent ? e.agentName(c.agent) : c.said })) }
  }

  // ---------- is anyone working where this file is ----------

  // every running process, read fresh; throws when that cannot be told
  function running() {
    const folder = path.join(claudeDir, 'sessions')
    let names
    try { names = fs.readdirSync(folder) } catch (error) { if (error.code === 'ENOENT') return []; throw error }
    const found = []
    for (const name of names) {
      if (!/^\d+\.json$/.test(name)) continue
      let json = null
      try { json = JSON.parse(fs.readFileSync(path.join(folder, name), 'utf8')) } catch (error) { if (error.code === 'ENOENT') continue }
      const pid = json?.pid ?? Number.parseInt(name, 10)
      if (!pidAlive(pid)) continue
      if (!json) throw new Error('unreadable')
      found.push({ ...json, pid })
    }
    return found
  }

  const overlaps = (folder, e) => !folder || [folder, real(folder)].some(f => same(e.root, f) || inside(e.root, f) || inside(f, e.file))

  // the processes and held sessions that matter for this file
  function around(id, e) {
    const sessions = store.snapshot().sessions, folderOf = other => sessions.find(s => s.id === other)?.folder
    const live = running().filter(j => !(j.spare && j.status !== 'busy') && (j.sessionId === id || overlaps(j.cwd, e) || (folderOf(j.sessionId) && overlaps(folderOf(j.sessionId), e))))
    const ours = control.engaged().filter(other => other === id || overlaps(folderOf(other), e))
    return { live, ours }
  }

  // answers right away, so that nothing happens between this and writing
  function busyNow(id, e) {
    try {
      const { live, ours } = around(id, e)
      return live.some(j => !control.owns(j.pid) && j.status !== 'idle') || [id, ...ours].some(other => control.working(other))
    } catch { return true }
  }

  // the background subagents as well
  async function busy(id, e) {
    if (busyNow(id, e)) return true
    try {
      const { live, ours } = around(id, e)
      for (const other of new Set([...live.map(j => j.sessionId), ...ours])) {
        const tracker = store.tracker(other)
        await tracker.refresh()
        // 'unfinished' in a running session: the list has not noticed yet that it is running
        if (tracker.list.some(a => a.state !== 'done' && a.state !== 'failed' && a.state !== 'killed')) return true
      }
      return false
    } catch { return true }
  }

  // Changing your files is planned, not offered yet: only the tests, which name a folder for it, may write.
  const writable = typeof editRoot === 'string'
  const check = e => blocked(e.file, { root: e.root, forbidden: protectedFolders(), editRoot })

  return { list, diff, look, busy, busyNow, check, writable }
}
