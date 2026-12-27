// Keep, restore and undo: the only place that writes, and the only one that touches your files.
// Nothing is written unless every check passes. Paths come from the list in files.mjs, never from a request.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { FILE_MAX, WHY, fileId, readNow, sha } from './files.mjs'

export const KEEP_MS = 30 * 24 * 3600 * 1000, KEEP_BYTES = 500 * 1024 * 1024
const BACKUP = /^[0-9a-f]{32}\.bak$/
const NOTE = /^[0-9a-f]{32}\.json$/
const BACKUPS = /[0-9a-f]{32}\.bak/g
const noteOf = name => name.replace(/bak$/, 'json')
const SAY = {
  gone: '這個檔案已經不在清單裡，請再看一次', changed: '檔案剛剛又變了，請再看一次', busy: '有 agent 正在工作，等它停下來再復原',
  backup: '備份寫不進去，沒有復原', record: '紀錄檔讀不到或寫不進去，沒有動任何檔案', edited: '復原之後又改過，沒辦法取消',
  open: '檔案打不開（可能被別的程式占用），沒有復原', again: '這個檔案還在處理中',
  lost: '備份已經清掉了，沒辦法換回', same: '這一版和現在一樣',
}

export class Kept extends Error {}
const refuse = words => { throw new Kept(words) }
// the file may be left half written: what was noted about it has to stay
const half = words => { throw Object.assign(new Kept(words), { partial: true }) }

export function createUndo(dir, { io = fs, keepMs = KEEP_MS, keepBytes = KEEP_BYTES } = {}) {
  const folder = path.join(dir, 'undo'), index = path.join(folder, 'records.json'), previous = path.join(folder, 'records.prev.json')
  // { records } of one copy; null when it is damaged, undefined when there is none
  const load = file => {
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8'))
      return value && typeof value === 'object' && !Array.isArray(value) ? value : null
    } catch (error) { return error.code === 'ENOENT' ? undefined : null }
  }
  const current = load(index), before = current ? undefined : load(previous)
  let records = current || before || {}
  // neither copy can be used although there was one: nothing is written until someone looks
  const broken = !current && !before && (current === null || before === null)
  let good = !!current // whether records.json is worth keeping as the previous copy
  let damaged = !current && !!before // said until something has been written again

  // written beside, onto the disk, then put in place in one step
  function replace(file, bytes) {
    const temp = `${file}.${process.pid}.tmp`, fd = io.openSync(temp, 'w')
    try {
      io.writeFileSync(fd, bytes)
      io.fsyncSync(fd)
    } finally {
      io.closeSync(fd)
    }
    io.renameSync(temp, file)
  }

  // our own folder, not one that stands for another place
  const ours = () => { try { const s = fs.lstatSync(folder); return s.isDirectory() && !s.isSymbolicLink() } catch { return false } }
  const where = name => path.join(folder, String(name))

  function blob(name, hash) {
    if (!BACKUP.test(name ?? '')) return null
    try {
      const bytes = fs.readFileSync(where(name))
      return sha(bytes) === hash ? bytes : null
    } catch { return null }
  }
  blob.path = name => BACKUP.test(name ?? '') && fs.existsSync(where(name)) ? where(name) : ''

  // one new file, on disk and read back
  function create(name, bytes) {
    const fd = io.openSync(where(name), 'wx')
    try {
      io.writeFileSync(fd, bytes)
      io.fsyncSync(fd)
    } finally {
      io.closeSync(fd)
    }
    if (!io.readFileSync(where(name)).equals(bytes)) throw new Error('not the same')
  }

  // Each backup says itself what it is, in a note beside it, so finding it never depends on the records.
  const notes = new Map() // backup name -> { session, file, time, hash, why }; read once, then kept up to date
  function readNote(name) {
    try {
      const note = JSON.parse(fs.readFileSync(where(noteOf(name)), 'utf8'))
      if ([note.session, note.file, note.hash, note.why].every(v => typeof v === 'string') && typeof note.time === 'number') return note
    } catch {} // none, or damaged: the content is cleared in time and not listed
    return null
  }
  if (ours()) {
    for (const name of fs.readdirSync(folder)) {
      const note = BACKUP.test(name) && readNote(name)
      if (note) notes.set(name, note)
    }
  }

  function store(bytes, about) {
    fs.mkdirSync(folder, { recursive: true })
    if (!ours()) throw new Error('not our folder')
    const name = `${crypto.randomBytes(16).toString('hex')}.bak`, note = { ...about, time: Date.now(), hash: sha(bytes) }
    create(name, bytes)
    create(noteOf(name), Buffer.from(JSON.stringify(note)))
    notes.set(name, note)
    return name
  }

  // the backups of one file, newest first
  function backups(session, file) {
    const found = []
    for (const [name, note] of notes) {
      if (note.session !== session || note.file.toLowerCase() !== file) continue
      try { found.push({ ...note, id: name.slice(0, -4), name, size: fs.statSync(where(name)).size }) } catch {} // gone
    }
    return found.sort((a, b) => b.time - a.time)
  }
  const backedUp = session => [...new Set([...notes.values()].filter(n => n.session === session).map(n => n.file))]

  // older than 30 days, then the oldest until it fits; only files this program named, each with its note
  function clean(spare = '') {
    if (broken || !ours()) return
    // what an unfinished restore needs stays
    const needed = new Set(Object.values(records).filter(r => r?.restoring).flatMap(r => JSON.stringify(r).match(BACKUPS) ?? []))
    const names = fs.readdirSync(folder), found = []
    for (const name of names) {
      // a note whose content is gone says nothing
      if (NOTE.test(name) && !names.includes(name.replace(/json$/, 'bak'))) try { fs.unlinkSync(where(name)) } catch {}
      if (!BACKUP.test(name) || name === spare || needed.has(name)) continue
      try {
        const stat = fs.lstatSync(where(name))
        if (stat.isFile()) found.push({ name, time: stat.mtimeMs, size: stat.size })
      } catch {}
    }
    let total = found.reduce((sum, f) => sum + f.size, 0)
    for (const f of found.sort((a, b) => a.time - b.time)) {
      if (Date.now() - f.time < keepMs && total <= keepBytes) break
      try {
        fs.unlinkSync(where(f.name))
        total -= f.size
        notes.delete(f.name)
        fs.unlinkSync(where(noteOf(f.name)))
      } catch {}
    }
  }

  const key = (session, file) => `${session}|${file}`
  const saved = (session, file) => records[key(session, file)] ?? null
  function save(session, file, record) {
    if (broken) refuse(SAY.record)
    const k = key(session, file), old = records[k]
    if (record) records[k] = record
    else delete records[k]
    try {
      fs.mkdirSync(folder, { recursive: true })
      if (!ours()) throw new Error('not our folder')
      if (good) replace(previous, io.readFileSync(index))
      replace(index, Buffer.from(JSON.stringify(records, null, 2)))
      good = true
      damaged = false
    } catch {
      if (old) records[k] = old
      else delete records[k]
      refuse(SAY.record)
    }
  }

  // Brings the record of a file up to date with what is in it (`hash`), and returns it.
  function settle(session, file, hash) {
    const record = saved(session, file), begun = record?.restoring, done = record?.restored
    if (broken || !record) return record
    let next
    if (begun) {
      if (hash === begun.before) next = begun.prev // nothing happened
      else if (hash === begun.after) next = begun.done // it did finish
      else return record
    } else if (done && hash === done.before && hash !== done.after) {
      next = record.kept ? { path: record.path, kept: record.kept } : null // put back by hand
    } else return record
    try { save(session, file, next) } catch { return record }
    return saved(session, file)
  }

  const unfinished = session => Object.entries(records).filter(([k, r]) => k.startsWith(`${session}|`) && r?.restoring).map(([, r]) => r.path)

  // Claude has heard of these restores, or you said not to tell it
  function told(session, list) {
    for (const [k, record] of Object.entries(records)) {
      if (!k.startsWith(`${session}|`) || !record?.restored || record.restored.told) continue
      const file = k.slice(session.length + 1)
      if (list.some(t => t?.id === fileId(session, file) && t.at === record.restored.at)) save(session, file, { ...record, restored: { ...record.restored, told: true } })
    }
  }

  return { blob, store, backups, backedUp, clean, saved, save, settle, unfinished, told, folder, get broken() { return broken }, get damaged() { return damaged } }
}

export function createRestore({ files, undo, io = fs }) {
  const working = new Map() // file -> { what, done }

  function overwrite(fd, bytes) {
    for (let at = 0; at < bytes.length;) at += io.writeSync(fd, bytes, at, bytes.length - at, at)
    io.ftruncateSync(fd, bytes.length)
    io.fsyncSync(fd)
  }

  // Turns the file from `from` into `to`; null means there is no file. All in one go, nothing awaited.
  function write(file, from, to, backup) {
    if (from === null) {
      let fd
      try { fd = io.openSync(file, 'wx') } catch { refuse(SAY.changed) }
      try {
        overwrite(fd, to)
        if (!io.readFileSync(file).equals(to)) throw new Error('not the same')
      } catch {
        io.closeSync(fd)
        fd = undefined
        try { io.unlinkSync(file) } catch { half(`寫入失敗，${file} 可能只寫了一半`) }
        refuse('寫入失敗，沒有復原')
      } finally {
        if (fd !== undefined) io.closeSync(fd)
      }
      return
    }
    let fd
    try { fd = io.openSync(file, 'r+') } catch { refuse(SAY.open) }
    try {
      const open = io.fstatSync(fd, { bigint: true }), named = io.lstatSync(file, { bigint: true })
      if (!named.isFile() || open.ino !== named.ino || open.nlink > 1n) refuse(SAY.changed)
      if (!io.readFileSync(fd).equals(from)) refuse(SAY.changed)
      if (to === null) {
        try { io.unlinkSync(file) } catch { refuse(SAY.open) }
        return
      }
      try {
        overwrite(fd, to)
        if (!io.readFileSync(file).equals(to)) throw new Error('not the same')
      } catch {
        try {
          overwrite(fd, from)
          if (!io.readFileSync(file).equals(from)) throw new Error('not the same')
        } catch { half(`寫入失敗，而且沒辦法換回；原本的內容在 ${backup}`) }
        refuse('寫入失敗，已經換回原本的內容')
      }
    } finally {
      io.closeSync(fd)
    }
  }

  async function find(session, id, seen) {
    let found
    try { found = (await files.look(session, { only: id })).items.get(id) } catch { refuse('讀不到這個對話改了哪些檔案，沒有動任何檔案') }
    if (!found) refuse(SAY.gone)
    if (found.seen !== seen) refuse(SAY.changed)
    return found
  }

  // The last checks and the write, with no waiting in between. What is there now is backed up first.
  // `plan` gets the name of that backup and says what to record while writing and once it is done.
  function commit(session, e, to, why, plan) {
    if (!files.writable) refuse('操作台目前只能看，不會改檔案')
    if (files.busyNow(session, e)) refuse(SAY.busy)
    const unsafe = files.check(e)
    if (unsafe) refuse(unsafe)
    const now = readNow(e.file)
    if (now.hash !== e.now.hash || (now.exists && !now.bytes)) refuse(SAY.changed)
    let name = ''
    if (now.bytes) {
      try { name = undo.store(now.bytes, { session, file: e.file, why }) } catch { refuse(SAY.backup) }
    }
    const old = undo.saved(session, e.key), { during, done } = plan(name, old, now)
    // recorded first: if the program stops half way, this is still there
    if (during !== old) undo.save(session, e.key, during)
    try { write(e.file, now.bytes, to, undo.blob.path(name)) } catch (error) {
      if (!error.partial && during !== old) { try { undo.save(session, e.key, old) } catch {} }
      throw error
    }
    // should this fail, the next look finds the content it was to become and records it then
    try { undo.save(session, e.key, done) } catch {}
    try { undo.clean(name) } catch {}
  }

  // a write from one state of the record to another, which can be taken up again if it stops
  const change = (e, what, to, done) => (name, old, now) => {
    const after = to === null ? 'none' : sha(to), next = done(name, now, after)
    return { done: next, during: { path: e.file, restoring: { at: Date.now(), what, before: now.hash, after, blob: name, prev: old, done: next } } }
  }
  const keptOnly = record => record?.kept ? { path: record.path, kept: record.kept } : null
  const bytesOf = (name, hash, lost) => hash === 'none' ? null : undo.blob(name, hash) ?? refuse(lost)

  // notes the content that is there now as seen; your file is not touched
  function keepAsSeen(session, e, seen) {
    const now = readNow(e.file)
    if (sha(`${now.hash}|${e.base.hash}`) !== seen || (now.exists && !now.bytes)) refuse(SAY.changed)
    let name = ''
    if (now.bytes) {
      try { name = undo.store(now.bytes, { session, file: e.file, why: 'keep' }) } catch { refuse('備份寫不進去，沒有記下來') }
    }
    undo.save(session, e.key, { path: e.file, kept: { at: Date.now(), hash: now.hash, blob: name } })
    try { undo.clean(name) } catch {}
  }

  const actions = {
    async keep(session, e, seen) {
      if (e.state !== 'pending') refuse(SAY.gone)
      keepAsSeen(session, e, seen)
    },
    // gives up on what was left half done: the file stays as it is now
    async keepnow(session, e, seen) {
      if (e.state !== 'interrupted') refuse(SAY.gone)
      keepAsSeen(session, e, seen)
    },
    async restore(session, e) {
      if (e.state !== 'pending') refuse(SAY.gone)
      if (e.why) refuse(e.why)
      if (e.base.bytes?.length > FILE_MAX) refuse(WHY.big)
      if (await files.busy(session, e)) refuse(SAY.busy)
      commit(session, e, e.base.bytes, 'restore', change(e, 'restore', e.base.bytes, (name, now, after) =>
        ({ path: e.file, ...keptOnly(undo.saved(session, e.key)), restored: { at: Date.now(), before: now.hash, blob: name, after } })))
    },
    async unrestore(session, e) {
      const record = undo.saved(session, e.key), done = record?.restored
      if (!done || e.state === 'interrupted') refuse(SAY.gone)
      if (e.now.hash !== done.after) refuse(SAY.edited)
      const bytes = bytesOf(done.blob, done.before, '備份已經清掉了，沒辦法取消')
      if (await files.busy(session, e)) refuse(SAY.busy)
      commit(session, e, bytes, 'unrestore', change(e, 'unrestore', bytes, () => keptOnly(record)))
    },
    // puts back what was there before a write that stopped half way; the record stays until it has worked
    async recover(session, e) {
      const record = undo.saved(session, e.key), begun = record?.restoring
      if (e.state !== 'interrupted' || !begun) refuse(SAY.gone)
      const bytes = bytesOf(begun.blob, begun.before, SAY.lost)
      if (await files.busy(session, e)) refuse(SAY.busy)
      commit(session, e, bytes, 'back', () => ({ during: record, done: begun.prev }))
    },
    // one of the backups of this file, and of no other
    async back(session, e, seen, id) {
      if (e.state === 'interrupted') refuse(SAY.gone)
      const backup = undo.backups(session, e.key).find(b => b.id === id)
      if (!backup) refuse(SAY.lost)
      if (backup.hash === e.now.hash) refuse(SAY.same)
      const bytes = bytesOf(backup.name, backup.hash, SAY.lost)
      if (await files.busy(session, e)) refuse(SAY.busy)
      commit(session, e, bytes, 'back', change(e, 'back', bytes, () => keptOnly(undo.saved(session, e.key))))
    },
  }

  // one action per file at a time; the same one asked twice is done once
  function run(what, session, id, seen, backup = '') {
    if (undo.broken) return Promise.reject(new Kept(WHY.broken))
    const key = `${session}|${id}`, asked = `${what}|${seen}|${backup}`, held = working.get(key)
    if (held) return held.asked === asked ? held.done : Promise.reject(new Kept(SAY.again))
    const done = find(session, id, seen).then(e => actions[what](session, e, seen, backup)).finally(() => working.delete(key))
    working.set(key, { asked, done })
    return done
  }

  return { run }
}
