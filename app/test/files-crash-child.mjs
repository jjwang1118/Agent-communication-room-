// A write (restore, its undo, putting old content back, one backup) whose program ends half way.
// argv: data folder, session, file, content a restore writes (`-`: no file), where to stop, action, backup id
import crypto from 'node:crypto'
import fs from 'node:fs'
import { createRestore, createUndo } from '../server/restore.mjs'

const [data, session, file, to, stop, what = 'restore', backup = ''] = process.argv.slice(2)
const hash = bytes => bytes === null ? 'none' : crypto.createHash('sha256').update(bytes).digest('hex')
const now = fs.existsSync(file) ? fs.readFileSync(file) : null, bytes = to === '-' ? null : Buffer.from(to)
const entry = { key: file.toLowerCase(), file, state: what === 'recover' ? 'interrupted' : 'pending', why: '', seen: 's',
  now: { hash: hash(now), exists: now !== null }, base: { hash: hash(bytes), bytes } }
const files = { writable: true, look: async () => ({ items: new Map([['id', entry]]) }), busy: async () => false, busyNow: () => false, check: () => '' }
const io = { ...fs }
const end = () => process.exit(7)
if (stop === 'before') io.openSync = (name, mode, ...rest) => name === file ? end() : fs.openSync(name, mode, ...rest)
if (stop === 'half') io.writeSync = (fd, buffer) => { fs.writeSync(fd, buffer, 0, 2, 0); end() }
if (stop === 'after') {
  io.ftruncateSync = (fd, length) => { fs.ftruncateSync(fd, length); end() }
  io.unlinkSync = name => { fs.unlinkSync(name); end() }
}
await createRestore({ files, undo: createUndo(data), io }).run(what, session, 'id', 's', backup)
