// Pictures in a conversation: which files a reply mentions, and reading one picture when the page asks
// for it. Read only. The page names a step and a number, never a path.
import fsp from 'node:fs/promises'
import path from 'node:path'
import { eachLine, isSkipped } from './sessions.mjs'

export const IMAGE_MAX = 20 * 1024 * 1024
const PER_REPLY = 60, PER_FILE = 12, PATH_MAX = 1024

/* ---------- which files a reply mentions ---------- */

const ANY = /\.(?:png|jpe?g|gif|webp|bmp)/i
const ENDS = /\.(?:png|jpe?g|gif|webp|bmp)$/i
// where a path in ordinary words stops: space, quotes, brackets, Chinese punctuation
const STOP = /[\s"'`<>()[\]{}|，。；：！？、「」『』（）【】《》〈〉“”‘’…]+/
const FENCE = /^(`{3,}|~{3,})/
const LEAD = /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?[ \t>]*/
// Chinese written right after a file name, as in "a.png裡"
const GLUED = /(\.(?:png|jpe?g|gif|webp|bmp))[\u2E80-\u9FFF\uF900-\uFAFF].*$/i
// inline code that is a command line rather than one file name
const COMMAND = /^(?:node|python|py|npm|npx|git|cp|mv|rm|start|open|cat|type|copy|move|del|magick|ffmpeg|curl|wget|code|echo)\s|\s--?[A-Za-z]|[|&;>]|\.(?:png|jpe?g|gif|webp|bmp)\s/i

const decode = s => { try { return decodeURIComponent(s) } catch { return s } }

// the local path that a piece of text names, or '' when it is not an image file
function localPath(raw, encoded) {
  if (raw.length > PATH_MAX || /[\x00-\x1f*"<>|]/.test(raw)) return ''
  let file = encoded && raw.includes('%') ? decode(raw) : raw
  if (/^file:\/\//i.test(raw)) {
    const rest = decode(raw.slice(7))
    file = rest[0] !== '/' ? `\\\\${rest}` : /^\/[A-Za-z]:/.test(rest) ? rest.slice(1) : rest
  } else if (raw.includes('://') || /^(?:data:|www\.)/i.test(raw)) return ''
  const ext = ENDS.exec(file)?.[0]
  // ".png" alone names a kind of file, not a file
  return ext && file.slice(Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\')) + 1).length > ext.length ? file : ''
}

// "](target)" starting after the "(": the target and where it ends, or null. Every character is looked at once.
function target(s, from) {
  if (s[from] === '<') {
    let end = from + 1
    while (end < s.length && s[end] !== '>' && s[end] !== '<' && end - from <= PATH_MAX) end++
    return s[end] === '>' ? { url: s.slice(from + 1, end), end: end + 1 } : null
  }
  for (let i = from, depth = 0; i < s.length && i - from <= PATH_MAX + 300; i++) {
    if (s[i] === '(') depth++
    else if (s[i] === ')' && !depth--) {
      let url = s.slice(from, i).trim()
      const quote = url.at(-1)
      if (quote === '"' || quote === "'") {
        const at = url.lastIndexOf(` ${quote}`, url.length - 2)
        if (at > 0) url = url.slice(0, at).trim()
      }
      return { url, end: i + 1 }
    } else if (s[i] === ']' && s[i + 1] === '(') return null
  }
  return null
}

function words(s, found) {
  for (let token of s.split(STOP)) {
    if (!ANY.test(token)) continue
    let from = 0, to = token.length
    while (from < to && '*~'.includes(token[from])) from++
    while (to > from && '.,:;!?*~'.includes(token[to - 1])) to--
    token = token.slice(from, to)
    if (token.startsWith('__') && token.endsWith('__')) token = token.slice(2, -2)
    found(token.replace(GLUED, '$1'), false)
  }
}

// a stretch of a line outside inline code
function plain(s, found) {
  let done = 0
  for (let at = s.indexOf(']('); at >= 0; at = s.indexOf('](', at + 2)) {
    if (at < done) continue
    const link = target(s, at + 2)
    if (!link || !localPath(link.url, true)) continue
    words(s.slice(done, at), found)
    found(link.url, true)
    done = link.end
  }
  words(s.slice(done), found)
}

function scanLine(line, found) {
  const runs = new Map() // length of a run of backticks -> where they start
  for (const m of line.matchAll(/`+/g)) {
    let list = runs.get(m[0].length)
    if (!list) runs.set(m[0].length, list = { at: [], next: 0 })
    list.at.push(m.index)
  }
  let done = 0
  if (runs.size) {
    for (const m of line.matchAll(/`+/g)) {
      const n = m[0].length, list = runs.get(n)
      if (m.index < done) continue
      while (list.next < list.at.length && list.at[list.next] < m.index + n) list.next++
      const close = list.at[list.next]
      if (close === undefined) continue
      plain(line.slice(done, m.index), found)
      const code = line.slice(m.index + n, close).trim()
      if (/\s/.test(code) && COMMAND.test(code)) words(code, found)
      else if (localPath(code)) found(code, false)
      else words(code, found)
      done = close + n
    }
  }
  plain(line.slice(done), found)
}

// [{ raw, path }] in the order written; `raw` is what stands in the text. Code blocks are left out.
export function findPaths(text) {
  const out = [], seen = new Set()
  if (typeof text !== 'string' || !ANY.test(text)) return out
  const found = (raw, encoded) => {
    const file = !seen.has(raw) && localPath(raw, encoded)
    if (!file) return
    seen.add(raw)
    out.push({ raw, path: file })
  }
  let fence = ''
  for (const line of text.split(/\r\n?|\n/)) {
    if (out.length >= PER_REPLY * 2) break
    const rest = line.slice(LEAD.exec(line)[0].length), mark = FENCE.exec(rest)?.[1]
    if (fence) {
      if (mark?.startsWith(fence) && !rest.slice(mark.length).trim()) fence = ''
    } else if (mark && !(mark[0] === '`' && rest.slice(mark.length).includes('`'))) fence = mark
    else if (line.includes('.')) scanLine(line, found)
  }
  return out
}

// a plain slice would keep the whole reply alive
const copy = s => Buffer.from(s, 'utf16le').toString('utf16le')
const isAbsolute = file => /^[A-Za-z]:[\\/]/.test(file) || path.isAbsolute(file)

// what a reply step keeps: `img` goes to the page (a name and the words to make pressable), `src` stays here
export function mentioned(text, cwd) {
  const img = [], src = [], files = new Map()
  const folder = typeof cwd === 'string' ? cwd : ''
  for (const { raw, path: file } of findPaths(text)) {
    let key = path.normalize(isAbsolute(file) || !folder ? file : path.join(folder, file))
    if (process.platform === 'win32') key = key.toLowerCase()
    const at = files.get(key)
    if (at !== undefined) { if (img[at].raw.length < PER_FILE) img[at].raw.push(copy(raw)); continue }
    if (img.length >= PER_REPLY) continue
    files.set(key, img.length)
    img.push({ name: copy(file.slice(Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\')) + 1)), raw: [copy(raw)] })
    src.push({ path: copy(file), cwd: folder })
  }
  return img.length ? { img, src } : {}
}

// the pictures carried inside a message or a tool result, as base64
export const imageData = content => Array.isArray(content)
  ? content.filter(b => b?.type === 'image' && b.source?.type === 'base64' && typeof b.source.data === 'string' && b.source.data).map(b => b.source.data)
  : []

/* ---------- reading a picture ---------- */

const RESERVED = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)[ ]*(?:\.|$)/i

// A file on a local disk, by its words alone: no network or device path, no data stream.
export function isLocal(file) {
  if (typeof file !== 'string' || !file || file.length > 4096 || /[\x00-\x1f*?"<>|]/.test(file)) return false
  if (/^[\\/]{2}/.test(file)) return false
  const rest = /^[A-Za-z]:[\\/]/.test(file) ? file.slice(2) : file
  return !rest.includes(':') && !rest.split(/[\\/]/).some(part => RESERVED.test(part))
}

// "\\?\C:\…" is how Windows may hand back a local path
const unprefixed = file => /^\\\\\?\\[A-Za-z]:\\/.test(file) ? file.slice(4) : file

// Where a path really leads, looked at link by link so that a link to somewhere else is never followed.
// null when it leads off this disk; throws when there is nothing there.
export async function realFile(file, io = fsp) {
  let full = path.resolve(file), hops = 0
  for (let again = true; again;) {
    again = false
    const root = path.parse(full).root, parts = full.slice(root.length).split(path.sep).filter(Boolean)
    for (let i = 0, at = root; i < parts.length; i++) {
      at = path.join(at, parts[i])
      if (!(await io.lstat(at)).isSymbolicLink()) continue
      const to = unprefixed(await io.readlink(at))
      if (!isLocal(to) || ++hops > 20) return null
      full = path.resolve(path.dirname(at), to, ...parts.slice(i + 1))
      again = true
      break
    }
    if (!isLocal(full)) return null
  }
  const real = unprefixed(await io.realpath(full))
  return isLocal(real) ? real : null
}

// the type by how the file begins; neither its name nor what the record says counts
export function sniff(b) {
  const has = (at, text) => b.length >= at + text.length && b.toString('latin1', at, at + text.length) === text
  if (has(0, '\x89PNG\r\n\x1a\n')) return 'image/png'
  if (has(0, '\xff\xd8\xff')) return 'image/jpeg'
  if (has(0, 'GIF87a') || has(0, 'GIF89a')) return 'image/gif'
  if (has(0, 'RIFF') && has(8, 'WEBP')) return 'image/webp'
  if (has(0, 'BM') && b.length >= 26) return 'image/bmp'
  return ''
}

const MISSING = { status: 404 }, TOO_BIG = { status: 413 }
const picture = body => { const type = sniff(body); return type ? { status: 200, type, body } : { status: 415 } }

// `folders`: where a relative path is looked for, in this order; `look`: only whether it can be shown
export async function readImage(file, folders = [], io = fsp, look = false) {
  if (!isLocal(file)) return MISSING
  const places = isAbsolute(file) ? [file] : folders.filter(f => isLocal(f) && isAbsolute(f)).map(f => path.join(f, file))
  for (const place of places) {
    let handle
    try {
      const real = await realFile(place, io)
      // a pipe or a device is not opened at all
      if (!real || !(await io.stat(real)).isFile()) continue
      handle = await io.open(real, 'r')
      const { size } = await handle.stat()
      if (size > IMAGE_MAX) return TOO_BIG
      const want = look ? Math.min(size, 32) : size, body = Buffer.alloc(want)
      let got = 0
      for (let n = 1; got < want && n; got += n) n = (await handle.read(body, got, want - got, got)).bytesRead
      return picture(body.subarray(0, got))
    } catch (error) {
      if (handle) return { status: 415 }
    } finally {
      await handle?.close()
    }
  }
  return MISSING
}

// the pictures of one record: a user message by its uuid, or the result of one call by its id
async function scan(file, { row: uuid, tool }, subagent) {
  const needle = Buffer.from(JSON.stringify(uuid ?? tool).slice(1, -1))
  let found = null
  const take = line => {
    if (found || !line.includes(needle) || isSkipped(line)) return
    let row
    try { row = JSON.parse(line.toString('utf8')) } catch { return }
    if (!row || (row.isSidechain && !subagent)) return
    if (tool) {
      const block = row.type === 'user' && Array.isArray(row.message?.content)
        && row.message.content.find(b => b?.type === 'tool_result' && b.tool_use_id === tool)
      if (block) found = imageData(block.content)
    } else if (row.uuid === uuid) found = imageData(row.type === 'attachment' ? row.attachment?.prompt : row.message?.content)
  }
  const handle = await fsp.open(file, 'r')
  try {
    await eachLine(handle, 0, (await handle.stat()).size, take)
  } finally {
    await handle.close()
  }
  return found
}

// The page asks for the pictures of one step one by one: one scan serves them all, and is let go soon.
export function createImages({ keepMs = 5000, keepMax = 48 * 1024 * 1024, search = scan } = {}) {
  const held = new Map() // record -> { list (a promise), size, timer }
  let scans = Promise.resolve(), kept = 0
  function drop(key) {
    const entry = held.get(key)
    if (!entry) return
    clearTimeout(entry.timer)
    kept -= entry.size
    held.delete(key)
  }
  function pictures(file, which, subagent) {
    const key = `${file}\0${which.row ?? ''}\0${which.tool ?? ''}`
    let entry = held.get(key)
    if (entry) return entry.list
    entry = { size: 0 }
    held.set(key, entry)
    entry.list = scans.then(() => search(file, which, subagent))
    scans = entry.list.catch(() => {})
    entry.list.then(list => {
      if (held.get(key) !== entry) return
      if (!list) return drop(key) // not written yet
      entry.size = list.reduce((sum, data) => sum + data.length, 0)
      kept += entry.size
      entry.timer = setTimeout(drop, keepMs, key)
      entry.timer.unref?.()
      for (const old of held.keys()) { if (kept <= keepMax) break; if (held.get(old).size) drop(old) }
    }, () => drop(key))
    return entry.list
  }

  return {
    // `which` is what parser.picture() gave; null when there is no such picture
    async load(which, n, { file, subagent = false, folder = '' }) {
      if (which.src) return which.src[n] ? readImage(which.src[n].path, [which.src[n].cwd, folder]) : null
      const data = (await pictures(file, which, subagent))?.[n]
      if (data === undefined) return null
      if (data.length / 4 * 3 > IMAGE_MAX + 3) return TOO_BIG
      const body = Buffer.from(data, 'base64')
      return body.length > IMAGE_MAX ? TOO_BIG : picture(body)
    },
    // which of the files a reply mentions can be shown, as one status each; only how they begin is read
    async check(which, folder = '') {
      const out = []
      for (const { path: file, cwd } of which.src ?? []) out.push((await readImage(file, [cwd, folder], fsp, true)).status)
      return out
    },
    get held() { return held.size },
  }
}
