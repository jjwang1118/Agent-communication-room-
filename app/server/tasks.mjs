// The TO DO list of a project: plain text files under <project>/agent-console/, shared with the agent.
// Nothing is written outside that folder; the page names a project and a file id, never a path.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readJson, writeJson } from './settings.mjs'

export const FOLDER = 'agent-console'
export const RULES_FILE = fileURLToPath(new URL('./task-rules.md', import.meta.url))
export const FILE_MAX = 64 * 1024
const DIRS = ['todo', 'plan', 'done'], ID = /^\d{8}-\d{4}-[A-Za-z0-9-]{1,40}$/
const READ_MAX = 500, TITLE_MAX = 200, NOTE_MAX = 2000
const BODY = { what: '做什麼', why: '為什麼', how: '怎麼做' }
// of one thing, sent to the page
const BODY_SHOWN = 4000, RECORDS_SHOWN = 100, RECORD_SHOWN = 500
// of the app's own record: confirmed ids, removed things, projects, and characters in all
const CONFIRMED_MAX = 5000, REMOVED_MAX = 50, PROJECTS_MAX = 30, STORE_MAX = 2 * 1024 * 1024

export const WHY = {
  foreign: '專案裡已經有叫 agent-console 的資料夾，不能放清單',
  linked: '清單的資料夾或檔案是捷徑（連結），不能使用',
  remote: '這個專案不在這台電腦上，不能使用清單',
  folder: '專案的資料夾不存在，不能使用清單',
  read: '讀不到清單',
  write: '寫不進去，請再試一次',
  changed: '這件事剛剛又變了，請再看一次',
  gone: '這件事已經不在了',
  long: '名稱最長 200 字，不能是空的',
  note: '要改的地方不能是空的，最長 2000 字',
  body: '說明三段合起來最長 2000 字',
  big: '這個檔案太大，不能修改',
  undo: '已經不能復原了',
  encoding: '這個檔案不是 UTF-8 的文字，看不懂，不能修改',
  sent: '這件事已經傳過了，等它回應',
  kept: '清單沒有換回來，還停在進行中。等現在的工作停下來，再按「接著做」',
}

export class Stop extends Error {
  constructor(message, status = 409) { super(message); this.status = status }
}
const stop = (why, status) => { throw new Stop(why, status) }

const same = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
const sha = text => crypto.createHash('sha256').update(text).digest('hex')
const rulesText = () => fs.readFileSync(RULES_FILE, 'utf8').replace(/\r\n/g, '\n')
// strictly: what is not UTF-8 would be written back as something else. null when it is not.
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const decode = bytes => { try { return utf8.decode(bytes) } catch { return null } }
const firstLine = text => text.replace(/^\uFEFF/, '').split('\n').map(l => l.trim()).find(Boolean) ?? ''

/* ---------- where it is safe to be ---------- */

// every step below the project: '' as it should be, 'missing', or 'bad' (a link, a hard link, another kind)
function check(root, ...parts) {
  let at = root
  for (const [i, part] of parts.entries()) {
    at = path.join(at, part)
    let stat
    try { stat = fs.lstatSync(at) } catch (error) {
      if (error.code === 'ENOENT') return 'missing'
      throw error
    }
    const file = i === parts.length - 1 && part.endsWith('.md')
    if (stat.isSymbolicLink() || (file ? !stat.isFile() || stat.nlink > 1 : !stat.isDirectory())) return 'bad'
    if (!same(fs.realpathSync.native(at), at)) return 'bad'
  }
  return ''
}

// { root, exists }; throws why the list of this folder cannot be used
function open(folder) {
  if (folder.startsWith('/')) stop(WHY.remote)
  let root
  try {
    root = fs.realpathSync.native(folder)
    if (!fs.statSync(root).isDirectory()) stop(WHY.folder)
  } catch { stop(WHY.folder) }
  let base
  try { base = fs.lstatSync(path.join(root, FOLDER)) } catch (error) {
    if (error.code === 'ENOENT') return { root, exists: false }
    throw error
  }
  if (base.isSymbolicLink()) stop(WHY.linked)
  if (!base.isDirectory()) stop(WHY.foreign)
  if (check(root, FOLDER)) stop(WHY.linked)
  const readme = check(root, FOLDER, 'README.md')
  if (readme === 'bad') stop(WHY.linked)
  // only a folder this program made: its README says so in the first line
  if (readme) stop(WHY.foreign)
  const bytes = fs.readFileSync(path.join(root, FOLDER, 'README.md'))
  if (firstLine(bytes.toString('utf8')) !== firstLine(rulesText())) stop(WHY.foreign)
  for (const dir of DIRS) if (check(root, FOLDER, dir) === 'bad') stop(WHY.linked)
  return { root, exists: true, badReadme: decode(bytes) === null }
}

export function ours(folder) {
  try { return open(folder).exists } catch { return false }
}

/* ---------- putting a file in place ---------- */

function temp(file, text) {
  const name = `${file}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`
  try { fs.writeFileSync(name, text, { flag: 'wx' }) } catch (error) { remove(name); throw error }
  return name
}
const remove = file => { try { fs.unlinkSync(file) } catch {} }
function rename(from, to) {
  for (let tries = 0; ; tries++) {
    try { return fs.renameSync(from, to) } catch (error) {
      // a virus scanner or the agent holds it for a moment
      if (tries >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15)
    }
  }
}
function swap(from, to) {
  try { rename(from, to) } catch (error) { remove(from); throw error }
}
// the rules in the project follow the program's; one that is not text is left as it is
function renew(root, badReadme) {
  const rules = rulesText(), readme = path.join(root, FOLDER, 'README.md')
  if (!badReadme && fs.readFileSync(readme, 'utf8').replace(/\r\n/g, '\n') !== rules) swap(temp(readme, rules), readme)
}

/* ---------- what goes along with a message ---------- */

// Said with every message: a taken over session is not given instructions any other way.
const REMINDER = `<system-reminder>
這個專案的清單在 agent-console/（操作台自動附上這段提醒）。依使用者的意思判斷：之後要做就只加入清單、不動手；現在要做就先加入再做；執行清單上的事，先讀那個檔案；只是問問題或討論，不動清單。寫法照 agent-console/README.md。
</system-reminder>`

// `content` is text or a list of blocks; it stays as it is where there is no list
export function remind(folder, content) {
  let found
  try { found = open(folder) } catch { return content }
  if (!found.exists) return content
  try { renew(found.root, found.badReadme) } catch {} // the message goes all the same
  return typeof content === 'string' ? `${REMINDER}\n${content}` : [{ type: 'text', text: `${REMINDER}\n` }, ...content]
}
// the list's own files are not among the files a conversation changed
export function isListFile(folder, file) {
  const rel = path.relative(path.join(folder, FOLDER), file).replaceAll('\\', '/')
  return /^(README\.md|(todo|plan|done)\/[^/]+\.md)$/i.test(rel)
}

/* ---------- the text of one thing ---------- */

const STEP = /^[-*]\s*\[\s*([xX]?)\s*\]\s*(.*?)\s*$/, HEADING = /^##(?!#)/
const LABEL = /^(做什麼|為什麼|怎麼做)\s*[:：][ \t]*(.*)$/
// a line of the explanation that would be read as something else is written with a \ before it
const MARKED = /^\\*(?:\s*(?:#|[-*]\s*\[|---)|(?:做什麼|為什麼|怎麼做)\s*[:：])/
const unmarked = line => line[0] === '\\' && MARKED.test(line) ? line.slice(1) : line
const trimmed = lines => lines.join('\n').replace(/^(?:[ \t]*\n)+/, '').trimEnd()

// `lines` are those between the name and the steps; without one of the three openings it is 做什麼
function readBody(lines) {
  const parts = { what: [], why: [], how: [] }
  let at = 'what'
  for (const line of lines) {
    const label = LABEL.exec(line)
    if (!label) parts[at].push(unmarked(line))
    else {
      at = Object.keys(BODY).find(key => BODY[key] === label[1])
      parts[at].push(label[2])
    }
  }
  return Object.fromEntries(Object.entries(parts).map(([key, value]) => [key, trimmed(value)]))
}
const bodyLines = body => Object.entries(BODY).filter(([key]) => body[key])
  .flatMap(([key, label]) => body[key].split('\n').map((line, i) => !i ? `${label}：${line}` : MARKED.test(line) ? `\\${line}` : line))
const bodyEnd = (lines, title) => {
  const at = lines.findIndex((l, i) => i > title && (HEADING.test(l) || STEP.test(bare(l))))
  return at < 0 ? lines.length : at
}
const recordOf = line => {
  const text = /^[-*]\s+(.*)$/.exec(line)?.[1]
  if (text === undefined) return null
  const timed = /^(\d{4}-\d\d-\d\d \d\d:\d\d)\s+(.*)$/.exec(text)
  const real = timed && !Number.isNaN(Date.parse(timed[1].replace(' ', 'T')))
  return { at: real ? timed[1] : '', text: (real ? timed[2] : text).slice(0, RECORD_SHOWN) }
}

export function parse(text) {
  if (text.includes('\0')) return null
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/), meta = {}
  let at = 0
  if (lines[0].trim() === '---') {
    const end = lines.findIndex((l, i) => i > 0 && l.trim() === '---')
    if (end < 0) return null
    for (const line of lines.slice(1, end)) {
      const found = /^\s*([A-Za-z_]+)\s*[:：]\s*(.*?)(?:\s+#.*)?\s*$/.exec(line)
      if (found) meta[found[1].toLowerCase()] = found[2]
    }
    at = end + 1
  }
  while (at < lines.length && !/^#\s+\S/.test(lines[at])) at++
  if (at === lines.length) return null
  const title = lines[at].replace(/^#\s+/, '').trim().slice(0, 1000), steps = [], sections = {}, above = []
  let name = ''
  for (const line of lines.slice(at + 1)) {
    const head = /^##(?!#)\s*(.*?)\s*$/.exec(line), step = !name && STEP.exec(line)
    if (head) name = head[1]
    else if (step) steps.push({ done: !!step[1], text: step[2].slice(0, 300) })
    else if (!name) { if (!steps.length) above.push(line) }
    else if (line.trim()) (sections[name] ??= []).push(line.trim())
  }
  const section = key => (sections[key] ?? []).join(' ').slice(0, 500)
  const said = section('提議'), kind = /^(刪除|現在做|移回\s*PLAN)\s*[:：]\s*(.*)$/i.exec(said)
  const proposal = !said ? null : kind ? { kind: { 刪除: 'delete', 現在做: 'now' }[kind[1]] ?? 'back', text: kind[2] } : { kind: '', text: said }
  const records = (sections['紀錄'] ?? []).map(recordOf).filter(Boolean)
  return { meta, title, body: readBody(above), steps, records, result: section('結果').replace(/^可以試\s*[:：]\s*/, ''), proposal }
}

const eolOf = text => text.includes('\r\n') ? '\r\n' : '\n'
// lines with their endings, so that what is not touched stays byte for byte
const split = text => text.split(/(?<=\n)/)
const bare = line => line.replace(/^\uFEFF/, '').replace(/\r?\n$/, '')
const titleAt = lines => {
  let from = 0
  if (bare(lines[0] ?? '').trim() === '---') from = lines.findIndex((l, i) => i > 0 && bare(l).trim() === '---') + 1
  return lines.findIndex((l, i) => i >= from && /^#\s+\S/.test(bare(l)))
}

export function setMeta(text, key, value) {
  const lines = split(text), eol = eolOf(text)
  if (bare(lines[0] ?? '').trim() !== '---') {
    if (value === null) return text
    const mark = text.startsWith('\uFEFF') ? '\uFEFF' : ''
    return `${mark}---${eol}${key}: ${value}${eol}---${eol}${text.slice(mark.length)}`
  }
  const end = lines.findIndex((l, i) => i > 0 && bare(l).trim() === '---')
  const at = lines.findIndex((l, i) => i > 0 && i < end && new RegExp(`^\\s*${key}\\s*[:：]`, 'i').test(l))
  if (value === null) { if (at > 0) lines.splice(at, 1) }
  else if (at > 0) lines[at] = `${key}: ${value}${eol}`
  else lines.splice(end, 0, `${key}: ${value}${eol}`)
  return lines.join('')
}

export function setTitle(text, title) {
  const lines = split(text), at = titleAt(lines)
  if (at < 0) return text
  lines[at] = `${lines[at].startsWith('\uFEFF') ? '\uFEFF' : ''}# ${title}${/\r?\n$/.exec(lines[at])?.[0] ?? ''}`
  return lines.join('')
}

export function addStep(text, step) {
  const lines = split(text), eol = eolOf(text), title = titleAt(lines)
  let end = lines.findIndex((l, i) => i > title && /^##(?!#)/.test(l))
  if (end < 0) end = lines.length
  let at = -1
  for (let i = title + 1; i < end; i++) if (STEP.test(bare(lines[i]))) at = i
  const first = at < 0
  if (first) for (at = end - 1; at > title && !bare(lines[at]).trim();) at--
  if (!lines[at].endsWith('\n')) lines[at] += eol
  lines.splice(at + 1, 0, ...first ? [eol] : [], `- [ ] ${step}${eol}`)
  return lines.join('')
}

// the parts of the explanation that changed, where they are; null when it is all written anew
function setParts(lines, title, end, eol, body) {
  const keys = Object.keys(BODY), found = {}
  let key = 'what', some = false
  for (let i = title + 1; i < end; i++) {
    const line = bare(lines[i]), label = LABEL.exec(line)
    if (label) {
      key = keys.find(k => BODY[k] === label[1])
      if (found[key]) return null
    }
    if (!line.trim()) continue
    some = true
    found[key] = { from: found[key]?.from ?? i, to: i + 1 }
  }
  if (!some || keys.every(k => !body[k])) return null
  const before = readBody(lines.slice(title + 1, end).map(bare)), last = Math.max(...Object.values(found).map(f => f.to)), swaps = []
  for (const key of keys) {
    if (body[key] === before[key]) continue
    const later = Object.keys(found).filter(k => keys.indexOf(k) > keys.indexOf(key)).map(k => found[k].from)
    const at = later.length ? Math.min(...later) : last
    swaps.push({ ...found[key] ?? { from: at, to: at }, said: bodyLines({ [key]: body[key] }).map(line => line + eol) })
  }
  if (!lines[last - 1].endsWith('\n')) lines[last - 1] += eol
  for (const { from, to, said } of swaps.reverse().sort((a, b) => b.from - a.from || b.to - a.to)) lines.splice(from, to - from, ...said)
  return lines.join('')
}

// the explanation, between the name and what comes after it
export function setBody(text, body) {
  const lines = split(text), eol = eolOf(text), title = titleAt(lines)
  if (title < 0) return text
  const end = bodyEnd(lines, title), kept = setParts([...lines], title, end, eol, body)
  if (kept !== null) return kept
  const said = bodyLines(body).map(line => line + eol)
  if (!lines[title].endsWith('\n')) lines[title] += eol
  const after = end < lines.length ? [eol] : []
  lines.splice(title + 1, end - title - 1, ...said.length ? [eol, ...said, ...after] : after)
  return lines.join('')
}

// one more line at the end of 紀錄; left out when the file has no room for it
export function addRecord(text, line) {
  const lines = split(text), eol = eolOf(text), title = titleAt(lines)
  const ended = i => { if (!lines[i].endsWith('\n')) lines[i] += eol }
  const head = lines.findIndex((l, i) => i > title && /^##(?!#)\s*紀錄\s*$/.test(bare(l)))
  let at = head
  if (head < 0) {
    for (at = lines.length - 1; at > 0 && !bare(lines[at]).trim();) at--
    ended(at)
    lines.splice(at + 1, lines.length, eol, `## 紀錄${eol}`, line + eol)
  } else {
    for (let i = head + 1; i < lines.length && !HEADING.test(lines[i]); i++) if (bare(lines[i]).trim()) at = i
    ended(at)
    lines.splice(at + 1, 0, line + eol)
  }
  const out = lines.join('')
  return Buffer.byteLength(out) > FILE_MAX ? text : out
}

export function dropSection(text, name) {
  let inside = false
  return split(text).filter(line => {
    const head = /^##(?!#)\s*(.*?)\s*$/.exec(bare(line))
    if (head) inside = head[1] === name
    return !inside
  }).join('')
}

const two = n => String(n).padStart(2, '0')
const minute = (d = new Date()) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`
const mark = text => setMeta(text, 'changed', `you ${minute()}`)
const oneLine = value => typeof value === 'string' ? value.replace(/[\s\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim() : ''

// what you write, as it can be written: lines kept, other control characters not
const manyLines = value => value.replace(/\r\n?|[\u2028\u2029]/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim()
// the parts of `given` that are there, laid over `before`
function bodyWith(given, before = { what: '', why: '', how: '' }) {
  const body = { ...before }, yours = {}, size = parts => [...Object.values(parts).join('')].length
  for (const key of Object.keys(BODY)) if (typeof given?.[key] === 'string') body[key] = yours[key] = manyLines(given[key])
  // where the agent wrote too much already, only what you write counts
  if (size(size(before) > NOTE_MAX ? yours : body) > NOTE_MAX) stop(WHY.body, 400)
  return body
}
const noted = (text, what) => addRecord(text, `- ${minute()} ${what}`)
// when it was added: the name of the file says
const addedAt = id => new Date(+id.slice(0, 4), id.slice(4, 6) - 1, +id.slice(6, 8), +id.slice(9, 11), +id.slice(11, 13)).getTime()

const stateOf = item => {
  const state = (item.meta.state ?? '').toLowerCase()
  return state === 'check' || state === 'done' ? 'check' : state === 'doing' ? 'doing' : 'todo'
}
const orderOf = item => item.meta.order?.trim() && Number.isFinite(Number(item.meta.order)) ? Number(item.meta.order) : null
const byOrder = (a, b) => (a.order ?? Infinity) - (b.order ?? Infinity) || a.id.localeCompare(b.id)

/* ---------- the list ---------- */

export function createTasks({ dir, beforeSwap = () => {} }) {
  const storeFile = path.join(dir, 'tasks.json'), saved = readJson(storeFile)
  const projects = saved?.projects && typeof saved.projects === 'object' ? saved.projects : {}
  let written = JSON.stringify({ projects })
  const misses = new Map() // project key and id -> checks in a row it was gone or unreadable
  const undos = new Map() // project key -> what the last action can take back
  // both by project key and id, and only for as long as the program runs
  const flights = new Map() // a message on its way or being worked on: { state, sha of the thing then }
  const failures = new Map() // why the last message did not go: { reason, sha of the thing then }
  const cache = new Map() // file -> { sign, text }

  const fresh = () => ({ at: Date.now(), confirmed: [], moved: [], plan: [], last: {}, mine: {}, removed: [] })
  function save() {
    const keys = () => Object.keys(projects).sort((a, b) => projects[a].at - projects[b].at)
    for (const key of keys().slice(0, -PROJECTS_MAX)) delete projects[key]
    // too much: what was confirmed long ago is forgotten first, then whole projects
    let size = JSON.stringify({ projects }).length
    for (const rec of keys().map(k => projects[k])) {
      for (const id of Object.keys(rec.last).sort()) {
        if (size <= STORE_MAX) break
        if (!rec.confirmed.includes(id)) continue
        size -= JSON.stringify(rec.last[id]).length
        delete rec.last[id]
      }
    }
    while (keys().length > 1 && JSON.stringify({ projects }).length > STORE_MAX) delete projects[keys()[0]]
    const next = JSON.stringify({ projects })
    if (next === written) return
    try { writeJson(storeFile, { projects }); written = next } catch {}
  }

  const where = (root, sub, id) => path.join(root, FOLDER, sub, `${id}.md`)
  const list = (values, value) => { if (!values.includes(value)) values.push(value) }
  const drop = (values, value) => { const at = values.indexOf(value); if (at >= 0) values.splice(at, 1) }

  // the ids in one of the three folders, and the .md files that are not named like a thing
  function names(root, sub, bad) {
    if (check(root, FOLDER, sub)) return []
    const ids = []
    for (const name of fs.readdirSync(path.join(root, FOLDER, sub))) {
      if (!name.endsWith('.md')) continue // also what is half way through being written
      if (ID.test(name.slice(0, -3))) ids.push(name.slice(0, -3))
      else bad.push(`${sub}/${name}`)
    }
    return ids.sort()
  }

  // { text, mtime }, or null when it cannot be read as a thing; its folder has been checked already,
  // so only the file itself is looked at (this runs for every file every two seconds)
  function read(root, sub, id) {
    const file = where(root, sub, id)
    try {
      const stat = fs.lstatSync(file), sign = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
      if (!stat.isFile() || stat.nlink > 1 || stat.size > FILE_MAX) return null
      let held = cache.get(file)
      if (held?.sign !== sign) {
        if (cache.size > 3000) cache.clear()
        cache.set(file, held = { sign, text: decode(fs.readFileSync(file)) })
      }
      if (held.text === null) return null
      return { text: held.text, mtime: stat.mtimeMs }
    } catch { return null }
  }

  // what is remembered about a project; at the first look, what is done already counts as confirmed
  function record(key, root) {
    return projects[key] ??= { ...fresh(), confirmed: names(root, 'done', []).slice(-CONFIRMED_MAX) }
  }

  // Everything about the list of one project. `polled` is the regular check: only those count as "gone twice".
  function view(key, folder, polled = false) {
    const out = { project: key, items: [], removed: [], bad: [] }
    try {
      const { root, exists, badReadme } = open(folder)
      if (!exists) return out
      const bad = badReadme ? ['README.md'] : [], todo = names(root, 'todo', bad), plan = names(root, 'plan', []), done = names(root, 'done', bad)
      const rec = record(key, root)
      rec.at ||= Date.now()
      for (const id of todo) {
        if (rec.plan.includes(id)) list(rec.moved, id)
        drop(rec.confirmed, id)
      }
      rec.plan = plan.slice(-CONFIRMED_MAX)

      const count = name => {
        const n = (misses.get(name) ?? 0) + (polled ? 1 : 0)
        misses.set(name, n)
        return n
      }
      const add = (sub, id, text, mtime) => {
        const found = parse(text)
        const confirmed = sub === 'done' && rec.confirmed.includes(id)
        const group = sub === 'done' ? (confirmed ? 'done' : 'check') : stateOf(found)
        const name = `${key}\n${id}`, now = sha(text)
        // gone once the thing changes
        if (flights.get(name)?.state === 'sent' && flights.get(name).sha !== now) flights.delete(name)
        const failure = failures.get(name)
        if (failure) failure.sha ??= now // it could not be read when it failed
        if (failure && failure.sha !== now) failures.delete(name)
        const sent = flights.get(name)?.state, error = failures.get(name)?.reason
        // when it was finished: what you pressed, else the last change
        const finished = found.records.findLast(r => r.at && /^使用者(按「可以」|直接完成)/.test(r.text))?.at
        const changed = finished ?? /(\d{4}-\d\d-\d\d \d\d:\d\d)/.exec(found.meta.changed ?? '')?.[1]
        const body = Object.fromEntries(Object.entries(found.body).map(([k, v]) => [k, v.slice(0, BODY_SHOWN)]))
        out.items.push({ id, group, title: found.title, body, records: found.records.slice(-RECORDS_SHOWN), added: addedAt(id),
          steps: found.steps, result: found.result, proposal: found.proposal,
          by: ['you', 'agent'].includes(found.meta.by) ? found.meta.by : '',
          changedBy: rec.mine[id] === sha(text) ? 'you' : 'agent', time: Math.round(mtime),
          ...(sub === 'done' && { date: Math.round(changed ? Date.parse(changed.replace(' ', 'T')) : mtime) }),
          order: orderOf(found), moved: rec.moved.includes(id), ...sent && { sent }, ...error && { error } })
      }
      const present = new Set([...todo, ...done])
      for (const [sub, ids] of [['todo', todo.slice(0, READ_MAX)], ['done', done.filter(id => !todo.includes(id)).slice(-READ_MAX)]]) {
        for (const id of ids) {
          const got = read(root, sub, id), name = `${key}\n${id}`
          if (got && parse(got.text)) {
            misses.delete(name)
            rec.last[id] = { dir: sub, text: got.text, time: Math.round(got.mtime) }
            add(sub, id, got.text, got.mtime)
          } else if (rec.last[id] && count(name) < 2) add(sub, id, rec.last[id].text, rec.last[id].time)
          else bad.push(`${sub}/${id}.md`)
        }
      }
      // gone: not said until it is missing in two checks, and shown as it was meanwhile
      for (const [id, held] of Object.entries(rec.last)) {
        if (present.has(id)) continue
        const name = `${key}\n${id}`
        const later = plan.includes(id) // put off by the agent: said too, or it would vanish without a word
        if (!later && count(name) < 2) add(held.dir, id, held.text, held.time)
        else {
          rec.removed = [...rec.removed.filter(r => r.id !== id), { id, dir: held.dir, text: held.text, ...later && { later } }].slice(-REMOVED_MAX)
          delete rec.last[id]
          misses.delete(name)
        }
      }
      // put off and then taken away from there too: said like any other, after two checks
      for (const r of rec.removed) {
        if (!r.later) continue
        const name = `${key}\n${r.id}`
        if (present.has(r.id) || plan.includes(r.id)) misses.delete(name)
        else if (count(name) >= 2) { delete r.later; misses.delete(name) }
      }
      rec.removed = rec.removed.filter(r => !present.has(r.id) && (r.later || !plan.includes(r.id)))
      out.removed = rec.removed.map(r => ({ id: r.id, title: parse(r.text)?.title ?? r.id, ...r.later && { later: true } }))
      out.bad = bad.slice(0, 50)
      const group = name => out.items.filter(i => i.group === name)
      out.items = [...group('check').sort(byOrder), ...group('doing').sort(byOrder), ...group('todo').sort(byOrder),
        ...group('done').sort((a, b) => b.date - a.date || b.id.localeCompare(a.id))]
      save()
    } catch (error) {
      return { project: key, reason: error instanceof Stop ? error.message : WHY.read }
    }
    return out
  }

  /* ---------- writing ---------- */

  // Out of the way under a name that is not read, so that it can come back without anything being written.
  function setAside(file) {
    const name = `${file}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`
    rename(file, name)
    return name
  }
  // when its place cannot be had again, it stays under a name the list reports as one it cannot read
  function putBack(name, file) {
    try { if (!fs.existsSync(file)) return rename(name, file) } catch {}
    try { rename(name, file.replace(/\.md$/, `.kept-${crypto.randomBytes(2).toString('hex')}.md`)) } catch {}
  }
  // what is remembered of one thing, to be given back when an action does not go through
  function snapshot(rec, id) {
    const before = [rec.last[id], rec.mine[id]]
    return () => {
      ;[rec.last[id], rec.mine[id]] = before
      for (const map of [rec.last, rec.mine]) if (map[id] === undefined) delete map[id]
    }
  }
  // the text of one thing, right before it is written
  function current(root, sub, id) {
    const state = check(root, FOLDER, sub, `${id}.md`)
    if (state) stop(state === 'bad' ? WHY.linked : WHY.gone)
    if (fs.statSync(where(root, sub, id)).size > FILE_MAX) stop(WHY.big)
    return decode(fs.readFileSync(where(root, sub, id))) ?? stop(WHY.encoding)
  }
  const sized = text => Buffer.byteLength(text) > FILE_MAX ? stop(WHY.big) : text
  function wrote(rec, sub, id, text) {
    rec.mine[id] = sha(text)
    rec.last[id] = { dir: sub, text, time: Date.now() }
    for (const other of Object.keys(rec.mine)) if (!rec.last[other]) delete rec.mine[other]
  }
  // applies a change to what is there now; if it is written to meanwhile, to what is there then
  function rewrite(rec, root, sub, id, change) {
    for (let tries = 0; tries < 5; tries++) {
      const old = current(root, sub, id), next = sized(change(old))
      if (next === old) return
      const made = temp(where(root, sub, id), next)
      try {
        beforeSwap(where(root, sub, id))
        if (current(root, sub, id) !== old) continue
        swap(made, where(root, sub, id))
      } finally { remove(made) } // nothing is there once it has been put in place
      return wrote(rec, sub, id, next)
    }
    stop(WHY.changed)
  }
  // a new file, never over one that is there
  function create(rec, root, sub, id, text) {
    if (check(root, FOLDER, sub)) stop(WHY.linked)
    const file = where(root, sub, id), made = temp(file, sized(text))
    try {
      if (check(root, FOLDER, sub, `${id}.md`) !== 'missing') stop(WHY.changed)
      swap(made, file)
    } finally { remove(made) }
    wrote(rec, sub, id, text)
  }
  // from one folder to another: both or neither, so a move that fails leaves no second copy
  function transfer(rec, root, from, to, id, change) {
    for (let tries = 0; tries < 5; tries++) {
      const old = current(root, from, id), restore = snapshot(rec, id)
      create(rec, root, to, id, change(old))
      const back = () => { remove(where(root, to, id)); restore() }
      try {
        beforeSwap(where(root, from, id))
        if (current(root, from, id) === old) return void fs.unlinkSync(where(root, from, id))
      } catch (error) {
        back()
        throw error.code === 'ENOENT' ? new Stop(WHY.changed) : error // moved away just now
      }
      back()
    }
    stop(WHY.changed)
  }
  // to done/. A copy already there gives way to the one in todo/, and is kept for 復原.
  function complete(rec, root, id, said) {
    const original = current(root, 'todo', id)
    const file = where(root, 'done', id)
    let replaced = null, held = '', written
    if (check(root, FOLDER, 'done', `${id}.md`) !== 'missing') {
      replaced = current(root, 'done', id)
      held = setAside(file)
    }
    try {
      transfer(rec, root, 'todo', 'done', id, text => written = noted(mark(setMeta(text, 'state', null)), said))
    } catch (error) {
      if (held) putBack(held, file)
      throw error
    }
    if (held) remove(held)
    list(rec.confirmed, id)
    rec.confirmed = rec.confirmed.slice(-CONFIRMED_MAX)
    drop(rec.moved, id)
    return { undo: { kind: 'complete', id, from: 'todo', original, written, replaced } }
  }

  // the folders and the rules, made the first time something is added and kept up to date after that
  function prepare(folder) {
    let { root, exists, badReadme } = open(folder)
    const rules = rulesText(), base = path.join(root, FOLDER), readme = path.join(base, 'README.md')
    if (!exists) {
      fs.mkdirSync(base)
      // an empty folder left behind would be taken for someone else's
      try { swap(temp(readme, rules), readme) } catch (error) {
        try { fs.rmdirSync(base) } catch {}
        throw error
      }
    } else renew(root, badReadme)
    for (const sub of DIRS) {
      fs.mkdirSync(path.join(base, sub), { recursive: true })
      if (check(root, FOLDER, sub)) stop(WHY.linked)
    }
    return root
  }

  const idOf = body => typeof body.id === 'string' && ID.test(body.id) ? body.id : stop(WHY.gone, 400)
  // where the thing is now, and what it says
  function locate(root, id) {
    const sub = ['todo', 'done'].find(s => check(root, FOLDER, s, `${id}.md`) !== 'missing') ?? stop(WHY.gone)
    const text = current(root, sub, id)
    return { sub, text, item: parse(text) ?? stop(WHY.changed) }
  }

  const actions = {
    add(rec, root, key, body) {
      const title = oneLine(body.title)
      if (!title || [...title].length > TITLE_MAX) stop(WHY.long, 400)
      const taken = new Set([...names(root, 'todo', []), ...names(root, 'plan', []), ...names(root, 'done', []), ...rec.removed.map(r => r.id)])
      const d = new Date(), at = `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}`
      let id
      do { id = `${at}-${crypto.randomBytes(2).toString('hex').slice(0, 2)}` } while (taken.has(id))
      const orders = names(root, 'todo', []).map(other => parse(read(root, 'todo', other)?.text ?? '')).filter(Boolean).map(orderOf)
      const order = Math.floor(Math.max(0, ...orders.filter(n => n !== null))) + 10
      const text = setBody(`---\nstate: todo\norder: ${order}\nby: you\nchanged: you ${minute()}\n---\n# ${title}\n`, bodyWith(body.body))
      create(rec, root, 'todo', id, noted(text, '使用者新增'))
      return { id }
    },
    confirm(rec, root, key, body) {
      const id = idOf(body), { sub, item } = locate(root, id)
      if (sub === 'todo') return stateOf(item) === 'check' ? complete(rec, root, id, '使用者按「可以」') : stop(WHY.changed)
      rewrite(rec, root, 'done', id, text => noted(mark(text), '使用者按「可以」'))
      list(rec.confirmed, id)
      rec.confirmed = rec.confirmed.slice(-CONFIRMED_MAX)
      drop(rec.moved, id)
      return { undo: { kind: 'complete', id, from: 'done' } }
    },
    // yours to say, whether or not it was started
    finish(rec, root, key, body) {
      const id = idOf(body), { sub, item } = locate(root, id)
      return sub === 'todo' && stateOf(item) !== 'check' ? complete(rec, root, id, '使用者直接完成') : stop(WHY.changed)
    },
    // with a copy in both folders, it is the thing that goes, so both do
    delete(rec, root, key, body) {
      const id = idOf(body), { sub, text } = locate(root, id), confirmed = rec.confirmed.includes(id)
      const other = sub === 'todo' && check(root, FOLDER, 'done', `${id}.md`) !== 'missing' ? current(root, 'done', id) : null
      // all of them or none
      const gone = []
      try {
        for (const file of [where(root, sub, id), ...other === null ? [] : [where(root, 'done', id)]]) gone.push([setAside(file), file])
      } catch (error) {
        for (const [name, file] of gone.reverse()) putBack(name, file)
        throw error
      }
      for (const [name] of gone) remove(name)
      delete rec.last[id]
      drop(rec.confirmed, id)
      drop(rec.moved, id)
      return { undo: { kind: 'delete', id, from: sub, text, confirmed, other } }
    },
    // all of it or nothing: when this throws, the same 復原 can be pressed again
    undo(rec, root, key, body, held) {
      if (!held || held.token !== body.token) stop(WHY.undo)
      const { kind, id, from } = held, restore = snapshot(rec, id), back = text => noted(text, '使用者按「復原」')
      if (kind === 'delete') {
        const made = []
        try {
          for (const [sub, text] of [[from, back(held.text)], ...held.other === null ? [] : [['done', held.other]]]) {
            create(rec, root, sub, id, text)
            made.push(where(root, sub, id))
          }
        } catch (error) {
          made.forEach(remove)
          restore()
          throw error
        }
        if (held.confirmed) list(rec.confirmed, id)
        return
      }
      if (from === 'todo') {
        // back to what it was; what has been written into it since stays, in the state it had
        const { original, written, replaced } = held, state = parse(original)?.meta.state ?? null
        // the records are only added to: the one of finishing stays, also when nothing else was written since
        // (none when the file had no room for it)
        const finished = written.match(/^- .*使用者(?:按「可以」|直接完成)/gm)?.at(-1)
        const earlier = now => back(now !== written ? mark(setMeta(now, 'state', state)) : finished ? addRecord(original, finished) : original)
        if (replaced === null) transfer(rec, root, 'done', 'todo', id, earlier)
        else {
          // the copy that gave way goes back over the finished one, in one step
          const now = current(root, 'done', id)
          create(rec, root, 'todo', id, earlier(now))
          const kept = snapshot(rec, id)
          try { rewrite(rec, root, 'done', id, old => old === now ? replaced : stop(WHY.changed)) } catch (error) {
            remove(where(root, 'todo', id))
            restore()
            throw error
          }
          kept()
        }
      } else rewrite(rec, root, 'done', id, text => back(mark(text)))
      drop(rec.confirmed, id)
    },
    edit(rec, root, key, body) {
      // only what you changed comes; the rest stays as it is by now
      const id = idOf(body), title = body.title === undefined ? null : oneLine(body.title)
      if (title !== null && (!title || [...title].length > TITLE_MAX)) stop(WHY.long, 400)
      const { sub } = locate(root, id)
      rewrite(rec, root, sub, id, text => {
        const next = title === null ? text : setTitle(text, title)
        return mark(body.body ? setBody(next, bodyWith(body.body, parse(next)?.body)) : next)
      })
    },
    keep(rec, root, key, body) {
      const id = idOf(body), { sub } = locate(root, id)
      rewrite(rec, root, sub, id, text => mark(dropSection(text, '提議')))
    },
    // only what has not been started is put in order; `before` is '' for the end
    move(rec, root, key, body) {
      const id = idOf(body)
      const all = names(root, 'todo', []).map(other => ({ id: other, item: parse(read(root, 'todo', other)?.text ?? '') }))
        .filter(o => o.item && stateOf(o.item) === 'todo').map(o => ({ id: o.id, order: orderOf(o.item) })).sort(byOrder)
      const moved = all.find(o => o.id === id) ?? stop(WHY.changed)
      const rest = all.filter(o => o !== moved)
      let at = body.before ? rest.findIndex(o => o.id === body.before) : rest.length
      if (at < 0) stop(WHY.changed)
      rest.splice(at, 0, moved)
      const low = at ? rest[at - 1].order : 0, high = rest[at + 1]?.order
      // one number is changed when there is room for it, else they are all numbered anew
      const room = low !== null && (at === rest.length - 1 || (high !== null && high - low > 1))
      const next = room ? [[moved, high === undefined ? Math.floor(low) + 10 : Math.floor((low + high) / 2)]] : rest.map((o, i) => [o, (i + 1) * 10])
      for (const [o, order] of next) if (o.order !== order) rewrite(rec, root, 'todo', o.id, text => mark(setMeta(text, 'order', order)))
    },
    putback(rec, root, key, body) {
      const held = rec.removed.find(r => r.id === idOf(body)) ?? stop(WHY.gone)
      if (held.later) {
        transfer(rec, root, 'plan', 'todo', held.id, mark)
        drop(rec.plan, held.id)
      } else create(rec, root, held.dir, held.id, held.text)
      rec.removed = rec.removed.filter(r => r !== held)
    },
    dismiss(rec, root, key, body) {
      const id = idOf(body)
      rec.removed = rec.removed.filter(r => r.id !== id)
      drop(rec.confirmed, id)
    },
  }

  function run(key, folder, what, body) {
    if (!Object.hasOwn(actions, what)) stop(WHY.gone, 404)
    const held = undos.get(key)
    try {
      // only adding makes the folder
      if (what !== 'add' && !open(folder).exists) stop(WHY.gone)
      const root = prepare(folder)
      const got = actions[what](record(key, root), root, key, body, held) ?? {}
      projects[key].at = Date.now()
      undos.delete(key)
      if (got.undo) {
        const token = crypto.randomUUID()
        undos.set(key, { ...got.undo, token })
        got.undo = token
      }
      return got
    } catch (error) {
      if (error instanceof Stop) throw error
      throw new Stop(WHY.write, 500)
    } finally {
      save()
    }
  }

  // What to tell the main agent. Checked first; then `write` what has to be in the file before it is told,
  // `handed` once it has been, and `done` when its turn is over, or `fail` when it did not go after all.
  const writing = work => {
    try { return work() } catch (error) { throw error instanceof Stop ? error : new Stop(WHY.write, 500) }
  }
  const message = (key, folder, what, body) => writing(() => compose(key, folder, what, body))
  function compose(key, folder, what, body) {
    const { root, exists } = open(folder)
    if (!exists) stop(WHY.gone)
    const id = idOf(body), { sub, text, item } = locate(root, id)
    const group = sub === 'todo' ? stateOf(item) : projects[key]?.confirmed.includes(id) ? 'done' : 'check'
    if (group !== { start: 'todo', continue: 'doing', rework: 'check' }[what]) stop(WHY.changed)
    const note = what === 'rework' ? oneLine(body.note) : ''
    if (what === 'rework' && (!note || [...note].length > NOTE_MAX)) stop(WHY.note, 400)
    const name = `${key}\n${id}`, out = flights.get(name)
    if (out && (out.state === 'sending' || out.sha === sha(text))) stop(WHY.sent)
    const flight = { state: 'sending', sha: sha(text) }
    failures.delete(name)
    flights.set(name, flight)

    const change = what === 'rework' ? () => rework(key, folder, id, note) : null
    let revert = null
    const done = () => { if (flights.get(name) === flight) flights.delete(name) }
    return {
      text: change
        ? `清單上的這件事要改：「${item.title}」\n要改的地方：${note}\n檔案：${FOLDER}/todo/${id}.md\n請先讀裡面的說明和紀錄。操作台會把它改回進行中，並把要改的地方加成一個新步驟（檔案裡還沒有時，請你照做）。請照 ${FOLDER}/README.md 更新清單。`
        : `請${what === 'start' ? '開始' : '接著'}做清單上的這件事：「${item.title}」\n檔案：${FOLDER}/${sub}/${id}.md\n請先讀裡面的說明和紀錄。請照 ${FOLDER}/README.md 更新清單：動手前標成進行中並列出步驟，每做完一步就打勾，做完寫「結果」，標成等我確認。`,
      write() {
        if (!change) return
        const made = writing(change)
        revert = made.revert
        flight.sha = made.sha
      },
      handed() { flight.state = 'sent' },
      done,
      // `said` is the whole reason, `noted` whether it can be seen under the thing right now
      fail(reason) {
        done()
        let said = reason
        // left as it is when somebody else has written since; said when it could not be written back
        try { revert?.() } catch (error) {
          if (!(error instanceof Stop)) said = `${reason.replace(/。$/, '')}。${WHY.kept}`
        }
        revert = null
        const failure = { reason: said, sha: null }
        try { failure.sha = sha(locate(open(folder).root, id).text) } catch {}
        failures.set(name, failure)
        save()
        return { noted: failure.sha !== null, said }
      },
    }
  }

  // back to being done, with what you want changed as a new step; `revert` undoes it while nobody else has written
  function rework(key, folder, id, note) {
    undos.delete(key)
    const root = prepare(folder), rec = record(key, root), now = locate(root, id), from = now.sub, mine = rec.mine[id]
    let written
    const change = text => written = noted(mark(addStep(setMeta(text, 'state', 'doing'), note)), `使用者要改：${note}`)
    if (from === 'todo') rewrite(rec, root, 'todo', id, change)
    else transfer(rec, root, 'done', 'todo', id, change)
    drop(rec.confirmed, id)
    save()
    const revert = () => {
      if (current(root, 'todo', id) !== written) return
      const old = text => text === written ? now.text : stop(WHY.changed)
      if (from === 'todo') rewrite(rec, root, 'todo', id, old)
      else transfer(rec, root, 'todo', 'done', id, old)
      if (mine === undefined) delete rec.mine[id]
      else rec.mine[id] = mine
    }
    return { sha: sha(written), revert }
  }

  return { view, run, message }
}
