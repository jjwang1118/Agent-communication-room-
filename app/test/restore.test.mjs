// Everything that writes is tried only in folders made under playground/ (see files-fixture.mjs).
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRestore, createUndo } from '../server/restore.mjs'
import { tempDir, writeLive } from './fixture.mjs'
import { sleep, world } from './files-fixture.mjs'

const BEFORE = 'one\ntwo\n', AFTER = 'ONE\ntwo\n'
const snapshot = dir => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(e => e.isFile())
  .map(e => path.join(e.parentPath, e.name)).sort().map(f => `${f} ${crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')}`)
// one edited file; returns the world and the row
async function edited(t, name = 'a.txt', options) {
  const w = await world(options)
  t.after(w.end)
  w.put(name, AFTER)
  w.append(w.edit(name, 'one', 'ONE', BEFORE))
  return { w, one: await w.item(name) }
}
// refused with these words, and not one byte under the test folder has changed
async function refused(w, one, words, what = 'restore') {
  const before = snapshot(w.play), got = await w.act(what, one)
  assert.equal(got.status, 409)
  assert.match(got.error, words)
  assert.deepEqual(snapshot(w.play), before)
}

test('keep, change again, restore, and undo the restore', async t => {
  const { w, one } = await edited(t)
  assert.equal((await w.act('keep', one)).ok, true)
  assert.equal(w.get('a.txt').toString(), AFTER)
  assert.equal((await w.item('a.txt')).state, 'kept')
  await refused(w, await w.item('a.txt'), /不在清單/)

  w.put('a.txt', 'ONE\nTWO\n')
  w.append({ ...w.edit('a.txt', 'two', 'TWO'), timestamp: new Date().toISOString() })
  let now = await w.item('a.txt')
  assert.deepEqual([now.state, now.add, now.del, now.other], ['pending', 1, 1, false])
  assert.equal((await w.diff(now)).changes.length, 1)
  assert.equal((await w.act('restore', now)).ok, true)
  assert.equal(w.get('a.txt').toString(), AFTER) // back to what was kept, not further

  now = await w.item('a.txt')
  assert.deepEqual([now.state, now.undo.can], ['restored', true])
  assert.equal((await w.act('unrestore', now)).ok, true)
  assert.equal(w.get('a.txt').toString(), 'ONE\nTWO\n')
  assert.equal((await w.item('a.txt')).state, 'pending')

  // changed after a restore: it cannot be taken back, and the backup is named
  await w.act('restore', await w.item('a.txt'))
  w.put('a.txt', 'by hand\n')
  now = await w.item('a.txt')
  assert.equal(now.undo.can, false)
  assert.match(now.undo.why, /復原之後又改過/)
  assert.equal(fs.readFileSync(now.undo.backup, 'utf8'), 'ONE\nTWO\n')
  await refused(w, now, /復原之後又改過/, 'unrestore')

  const records = fs.readFileSync(path.join(w.data, 'undo', 'records.json'), 'utf8')
  assert.doesNotMatch(records, /ONE|TWO/) // paths, times and hashes only
})

test('a new file is removed and can come back; a deleted one does not overwrite what is there', async t => {
  const w = await world()
  t.after(w.end)
  w.put('sub/new.txt', 'hello\n')
  w.append(w.write('sub/new.txt', 'hello\n'))
  assert.equal((await w.act('restore', await w.item('sub/new.txt'))).ok, true)
  assert.equal(w.get('sub/new.txt'), null)
  assert.ok(fs.existsSync(w.full('sub')), 'folders stay')
  const one = await w.item('sub/new.txt')
  w.put('sub/new.txt', 'someone else\n')
  await refused(w, one, /又變了|又改過/, 'unrestore')
  fs.unlinkSync(w.full('sub/new.txt'))
  assert.equal((await w.act('unrestore', await w.item('sub/new.txt'))).ok, true)
  assert.equal(w.get('sub/new.txt').toString(), 'hello\n')

  w.backup([['old.txt', 'old\n']])
  w.append(w.bash([{ filePath: w.full('old.txt'), hunks: [{ oldStart: 1, oldLines: 1, newStart: 0, newLines: 0, lines: ['-old'] }] }]))
  const gone = await w.item('old.txt')
  w.put('old.txt', 'something new\n')
  await refused(w, gone, /又變了/)
})

test('refused while an agent is at work: this session, another one in the folder, a background subagent', async t => {
  const { w, one } = await edited(t)
  const session = (file, json) => writeLive(w.claude, file, json)
  for (const status of ['busy', 'waiting', undefined, 'something new']) {
    session(process.pid, { sessionId: w.id, cwd: w.root, status })
    await refused(w, one, /有 agent 正在工作/)
  }
  session(process.pid, { sessionId: crypto.randomUUID(), cwd: w.play, status: 'busy' })
  await refused(w, one, /有 agent 正在工作/)
  // a state that cannot be read counts as busy
  fs.writeFileSync(path.join(w.claude, 'sessions', `${process.pid}.json`), '{half')
  await refused(w, one, /有 agent 正在工作/)

  session(process.pid, { sessionId: w.id, cwd: w.root, status: 'idle' })
  w.agent('a9', '背景工作', [{ type: 'user', uuid: 'u9', timestamp: new Date().toISOString(), message: { role: 'user', content: '去做' } }])
  await sleep(400)
  await refused(w, one, /有 agent 正在工作/)
  fs.rmSync(path.join(path.dirname(w.main), w.id), { recursive: true })
  // one busy elsewhere does not matter
  session(process.pid, { sessionId: crypto.randomUUID(), cwd: 'C:\\somewhere\\else', status: 'busy' })
  assert.equal((await w.act('restore', one)).ok, true)
})

test('refused while the session this program has taken over is working', async t => {
  const fake = fileURLToPath(new URL('./fake-claude.mjs', import.meta.url))
  const { w, one } = await edited(t, 'a.txt', { controlOptions: { claude: { command: process.execPath, args: [fake] }, env: { ...process.env } } })
  assert.equal((await w.post(`/api/session/${w.id}/send`, { uuid: crypto.randomUUID(), text: '背景' })).status, 200)
  await sleep(600)
  assert.equal(w.app.control.working(w.id), true)
  await refused(w, one, /有 agent 正在工作/)
  await sleep(1800)
  assert.equal(w.app.control.working(w.id), false)
  assert.equal((await w.act('restore', one)).ok, true)
})

test('request checks, stale content, made-up ids and two presses', async t => {
  const { w, one } = await edited(t)
  const body = { session: w.id, file: one.id, seen: one.seen }
  assert.equal((await w.post('/api/files/restore', body, { origin: 'http://evil.example' })).status, 403)
  assert.equal((await w.post('/api/files/restore', body, { 'x-console-key': 'no' })).status, 403)
  assert.equal((await fetch(w.url('/api/files/restore'), { headers: w.headers() })).status, 404)
  assert.equal((await w.post('/api/files/restore', { ...body, session: crypto.randomUUID() })).status, 400)
  await refused(w, { id: 'f'.repeat(24), seen: one.seen }, /不在清單/)
  await refused(w, { id: '../a.txt', seen: one.seen }, /不在清單/)
  await refused(w, { ...one, seen: '0'.repeat(64) }, /又變了/)
  w.put('a.txt', 'just changed\n')
  await refused(w, one, /又變了/)
  w.put('a.txt', AFTER)
  const [first, second] = await Promise.all([w.act('restore', one), w.act('restore', one)])
  assert.equal(first.ok, true)
  assert.ok(second.ok || second.status === 409)
  assert.equal(w.get('a.txt').toString(), BEFORE)
  assert.equal(fs.readdirSync(path.join(w.data, 'undo')).filter(f => f.endsWith('.bak')).length, 1, 'done once')
})

test('outside the project, inside .git or .claude, through a link, hard linked or read only', async t => {
  const w = await world()
  t.after(w.end)
  fs.mkdirSync(path.join(w.outside, 'deep'))
  fs.writeFileSync(path.join(w.outside, 'o.txt'), AFTER)
  fs.writeFileSync(path.join(w.outside, 'deep', 'j.txt'), AFTER)
  fs.symlinkSync(path.join(w.outside, 'deep'), w.full('link'), 'junction')
  fs.writeFileSync(path.join(w.outside, 'h.txt'), AFTER)
  fs.linkSync(path.join(w.outside, 'h.txt'), w.full('hard.txt'))
  const names = { '../outside/o.txt': w.full('../outside/o.txt'), '.git/config': '', '.claude/settings.json': '', 'link/j.txt': '', 'hard.txt': '', 'ro.txt': '' }
  for (const name of ['.git/config', '.claude/settings.json', 'ro.txt']) w.put(name, AFTER)
  fs.chmodSync(w.full('ro.txt'), 0o444)
  for (const name of Object.keys(names)) w.append(w.edit(name, 'one', 'ONE', BEFORE))
  const got = await w.items()
  for (const [name, shown] of Object.entries(names)) {
    const one = got[shown ? shown.replaceAll('\\', '\\') : name]
    assert.ok(one, name)
    await refused(w, one, name === 'ro.txt' ? /唯讀/ : /在專案外面/)
    assert.match(one.why, /./, name)
  }
  fs.chmodSync(w.full('ro.txt'), 0o666)
})

test('AGENT_CONSOLE_EDIT_ROOT: nothing outside it is written, even inside the project', async t => {
  const w = await world()
  t.after(w.end)
  const other = path.join(w.play, 'elsewhere')
  fs.mkdirSync(other)
  for (const editRoot of [other, '', path.join(w.play, 'missing')]) {
    const inner = await world({ editRoot, session: 2 })
    t.after(inner.end)
    inner.put('a.txt', AFTER)
    inner.append(inner.edit('a.txt', 'one', 'ONE', BEFORE))
    const one = await inner.item('a.txt')
    assert.match(one.why, /在專案外面/)
    await refused(inner, one, /在專案外面/)
  }
})

test('a backup that cannot be written, and a write that fails half way', async t => {
  const { w, one } = await edited(t)
  // where the backups go there is a file
  fs.writeFileSync(path.join(w.data, 'undo'), 'in the way')
  await refused(w, one, /備份寫不進去|紀錄檔/)
  fs.unlinkSync(path.join(w.data, 'undo'))

  // through the same code, with a disk that fails while your file is being written
  const { createFiles } = await import('../server/files.mjs')
  const data = tempDir()
  t.after(() => fs.rmSync(data, { recursive: true, force: true }))
  const file = w.full('a.txt')
  const entry = () => ({ key: file.toLowerCase(), file, state: 'pending', why: '', seen: 's', now: { hash: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'), exists: true },
    base: { hash: 'h', bytes: Buffer.from('a much longer content than before\n') } })
  const files = { writable: true, look: async () => ({ items: new Map([['id', entry()]]) }), busy: async () => false, busyNow: () => false, check: () => '' }
  assert.equal(typeof createFiles, 'function')
  let fail = 1
  const io = { ...fs, ftruncateSync: (...args) => { if (fail-- > 0) throw new Error('disk full'); fs.ftruncateSync(...args) } }
  const restore = createRestore({ files, undo: createUndo(data), io })
  await assert.rejects(restore.run('restore', 's', 'id', 's'), /已經換回原本的內容/)
  assert.equal(fs.readFileSync(file, 'utf8'), AFTER)
  // and when even that does not work, the backup is named
  fail = 9
  await assert.rejects(restore.run('restore', 's', 'id', 's'), error => /沒辦法換回/.test(error.message) && error.message.includes(path.join(data, 'undo')))
  const named = fs.readdirSync(path.join(data, 'undo')).filter(f => f.endsWith('.bak'))
  assert.ok(named.some(f => fs.readFileSync(path.join(data, 'undo', f), 'utf8') === AFTER))
  // a disk that lies about the backup: nothing of yours is touched
  fs.writeFileSync(file, AFTER)
  const bad = createUndo(tempDir(), { io: { ...fs, writeFileSync: fd => fs.writeSync(fd, 'x') } })
  await assert.rejects(createRestore({ files, undo: bad }).run('restore', 's', 'id', 's'), /備份寫不進去/)
  assert.equal(fs.readFileSync(file, 'utf8'), AFTER)
})

test('a damaged record file stops every write', async t => {
  const data = tempDir()
  t.after(() => fs.rmSync(data, { recursive: true, force: true }))
  fs.mkdirSync(path.join(data, 'undo'))
  fs.writeFileSync(path.join(data, 'undo', 'records.json'), '{half')
  const undo = createUndo(data)
  assert.throws(() => undo.save('s', 'f', {}), /紀錄檔/)
  assert.equal(fs.readFileSync(path.join(data, 'undo', 'records.json'), 'utf8'), '{half')
})

test('cleaning removes only its own backups: the old ones, then the oldest beyond the size', t => {
  const data = tempDir(), folder = path.join(data, 'undo')
  t.after(() => fs.rmSync(data, { recursive: true, force: true }))
  fs.mkdirSync(folder)
  const name = c => `${c.repeat(32)}.bak`
  const make = (file, days, size = 10) => {
    fs.writeFileSync(path.join(folder, file), 'x'.repeat(size))
    const time = new Date(Date.now() - days * 86400000)
    fs.utimesSync(path.join(folder, file), time, time)
  }
  make(name('a'), 31)
  make(name('b'), 3, 60)
  make(name('c'), 2, 60)
  make(name('d'), 1, 60)
  make('records.json', 90)
  fs.writeFileSync(path.join(folder, 'records.json'), '{}')
  make('notes.bak', 90)
  fs.mkdirSync(path.join(folder, name('e')))
  createUndo(data, { keepBytes: 130 }).clean()
  assert.deepEqual(fs.readdirSync(folder).sort(), [name('c'), name('d'), name('e'), 'notes.bak', 'records.json'].sort())
})

test('in a git project its top is the limit, not the session folder', async t => {
  const w = await world()
  t.after(w.end)
  // the repository is made above the session folder, still inside this test's own folder
  try { execFileSync('git', ['init', '-q', '--template=', w.play], { stdio: 'ignore' }) } catch { return t.skip('no git') }
  fs.writeFileSync(path.join(w.outside, 'o.txt'), AFTER)
  w.append(w.edit('../outside/o.txt', 'one', 'ONE', BEFORE))
  const one = await w.item('../outside/o.txt') ?? Object.values(await w.items())[0]
  assert.equal(one.why, '')
  assert.equal((await w.act('restore', one)).ok, true)
  assert.equal(fs.readFileSync(path.join(w.outside, 'o.txt'), 'utf8'), BEFORE)
})

test('the agent moved to a subfolder: the other folders it worked in still count, a place it never was does not', async t => {
  const w = await world()
  t.after(w.end)
  w.put('docs/a.txt', AFTER)
  fs.mkdirSync(w.full('deep'))
  w.append(w.edit('docs/a.txt', 'one', 'ONE', BEFORE))
  fs.writeFileSync(path.join(w.outside, 'b.txt'), AFTER)
  w.append({ ...w.edit('../outside/b.txt', 'one', 'ONE', BEFORE), cwd: w.full('deep') })
  await sleep(300)
  const all = await w.items(), one = all['docs/a.txt'], other = Object.values(all).find(i => i.path.endsWith('b.txt'))
  await refused(w, other, /在專案外面/)
  assert.equal((await w.act('restore', one)).status, 200)
  assert.equal(w.get('docs/a.txt').toString(), BEFORE)
})

test('without a folder named for tests nothing of yours is ever written; keeping still works', async t => {
  const w = await world({ editRoot: null })
  t.after(w.end)
  w.put('a.txt', AFTER)
  w.append(w.edit('a.txt', 'one', 'ONE', BEFORE))
  const one = await w.item('a.txt')
  assert.equal(one.viewOnly, true)
  await refused(w, one, /不會改檔案|不能從這裡復原/)
  assert.equal((await w.act('keep', one)).status, 200)
  assert.equal(w.get('a.txt').toString(), AFTER)
})
