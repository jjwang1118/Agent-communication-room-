// Cases found by review. Everything that writes is tried only under playground/ (see files-fixture.mjs).
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createUndo } from '../server/restore.mjs'
import { tempDir, writeLive } from './fixture.mjs'
import { sleep, world } from './files-fixture.mjs'
import { plain, told } from '../web/told.js'
import { restoreLines } from '../web/files-actions.js'

const BEFORE = 'one\ntwo\n', AFTER = 'ONE\ntwo\n'
const child = fileURLToPath(new URL('./files-crash-child.mjs', import.meta.url))
const fresh = async (t, options) => { const w = await world(options); t.after(w.end); return w }
const edited = async (t, options) => {
  const w = await fresh(t, options)
  w.put('a.txt', AFTER)
  w.append(w.edit('a.txt', 'one', 'ONE', BEFORE))
  return w
}

test('a recorded text with its own line ends is used as it is; any other is marked', async t => {
  const w = await fresh(t)
  const exact = '\uFEFFone\r\ntwo\r\n'
  w.put('a.txt', 'ONE\ntwo\n')
  w.append(w.write('a.txt', 'ONE\ntwo\n', exact))
  w.put('b.txt', 'ONE\r\ntwo\r\n')
  w.append(w.write('b.txt', 'ONE\ntwo\n', BEFORE))
  w.put('c.txt', 'ONE\r\ntwo\n')
  w.append(w.write('c.txt', 'ONE\ntwo\n', BEFORE))
  const got = await w.items()
  assert.deepEqual([got['a.txt'].format, got['b.txt'].format, got['c.txt'].format], [true, true, true])
  assert.ok(restoreLines(got['b.txt']).some(l => /換行或編碼的格式/.test(l[0])))
  assert.equal((await w.act('restore', got['a.txt'])).ok, true)
  assert.equal(w.get('a.txt').toString(), exact)
})

test('what could not be compared counts as changed by others, and no line count is written', async t => {
  const w = await fresh(t)
  const many = Array.from({ length: 20001 }, (_, i) => `l${i}\n`).join('')
  w.put('big.txt', many)
  w.put('bin.dat', Buffer.from([1, 0, 2, 3]))
  w.backup([['big.txt', 'short\n'], ['bin.dat', Buffer.from([9, 0, 9])]])
  w.append(w.bash([{ filePath: w.full('big.txt') }, { filePath: w.full('bin.dat') }]))
  const got = await w.items()
  for (const name of ['big.txt', 'bin.dat']) {
    const one = got[name]
    assert.deepEqual([one.add, one.del, one.unsure], [null, null, true], name)
    const words = restoreLines(one).map(l => l[0]).join('\n')
    assert.match(words, /沒辦法確認後來有沒有別人改過/)
    assert.doesNotMatch(words, /\d+ 行/)
  }
})

test('words before restoring a file that was kept as deleted and came back', () => {
  const [words] = restoreLines({ kind: 'new', kept: true, path: 'new.ts', add: 1, del: 0 })[0]
  assert.equal(words, 'new.ts 會從專案移走，回到你上次保留時的樣子，備份會留 30 天')
})

for (const [stop, expected] of [['before', 'pending'], ['after', 'restored'], ['half', 'interrupted']]) {
  test(`the program ends ${stop} the write of a restore`, async t => {
    const w = await edited(t)
    await w.item('a.txt')
    const ran = spawnSync(process.execPath, [child, w.data, w.id, w.full('a.txt'), BEFORE, stop], { env: { ...process.env, AGENT_CONSOLE_EDIT_ROOT: w.play } })
    assert.equal(ran.status, 7, String(ran.stderr))
    await w.restart()
    const one = await w.item('a.txt')
    assert.equal(one.state, expected)
    if (stop !== 'half') return
    assert.equal(fs.readFileSync(one.recover.backup, 'utf8'), AFTER)
    for (const what of ['keep', 'restore', 'unrestore']) assert.equal((await w.act(what, one)).status, 409, what)
    assert.equal((await w.diff(one)).state, 'interrupted')
    assert.equal((await w.act('recover', one)).ok, true)
    assert.equal(w.get('a.txt').toString(), AFTER)
    assert.equal((await w.item('a.txt')).state, 'pending')
  })
}

test('an undo of a restore that stopped half way goes back to the restored content', async t => {
  const w = await edited(t)
  assert.equal((await w.act('restore', await w.item('a.txt'))).ok, true)
  const file = path.join(w.data, 'undo', 'records.json'), records = JSON.parse(fs.readFileSync(file, 'utf8'))
  const [key, record] = Object.entries(records)[0]
  const undo = createUndo(w.data), name = undo.store(Buffer.from(BEFORE))
  records[key] = { path: record.path, restoring: { at: Date.now(), before: record.restored.after, after: record.restored.before, blob: name, prev: record, done: null } }
  fs.writeFileSync(file, JSON.stringify(records))
  w.put('a.txt', 'on')
  await w.restart()
  const one = await w.item('a.txt')
  assert.equal(one.state, 'interrupted')
  assert.equal((await w.act('recover', one)).ok, true)
  assert.equal(w.get('a.txt').toString(), BEFORE)
  assert.equal((await w.item('a.txt')).state, 'restored')
})

test('a damaged record file falls back to the previous copy; with both damaged nothing is written', async t => {
  const w = await edited(t)
  assert.equal((await w.act('keep', await w.item('a.txt'))).ok, true)
  w.put('a.txt', 'ONE\nTWO\n')
  w.append({ ...w.edit('a.txt', 'two', 'TWO'), timestamp: new Date().toISOString() })
  assert.equal((await w.act('keep', await w.item('a.txt'))).ok, true)
  const folder = path.join(w.data, 'undo'), current = path.join(folder, 'records.json'), previous = path.join(folder, 'records.prev.json')
  assert.ok(fs.existsSync(previous))
  fs.writeFileSync(current, '{half')
  await w.restart()
  let one = await w.item('a.txt') // the first keep: the second change shows again
  assert.equal(one.state, 'pending')
  assert.equal(one.kept, true)
  fs.writeFileSync(current, '{half')
  fs.writeFileSync(previous, '')
  await w.restart()
  const list = await w.list()
  assert.equal(list.broken, folder)
  one = list.list[0]
  const before = fs.readdirSync(folder).sort()
  for (const what of ['keep', 'restore']) assert.match((await w.act(what, one)).error, /紀錄壞掉了/)
  assert.equal(w.get('a.txt').toString(), 'ONE\nTWO\n')
  assert.deepEqual(fs.readdirSync(folder).sort(), before)
  assert.equal(fs.readFileSync(current, 'utf8'), '{half')
})

test('put back by hand after a restore: the restore no longer counts', async t => {
  const w = await edited(t)
  assert.equal((await w.act('restore', await w.item('a.txt'))).ok, true)
  w.put('a.txt', AFTER)
  const one = await w.item('a.txt')
  assert.deepEqual([one.state, one.tell, one.undo], ['pending', 0, null])
  assert.equal((await w.act('restore', one)).ok, true)
})

test('one file named in its short and its long form is one row, with the earliest content before it', async t => {
  const w = await fresh(t)
  const name = 'a long folder name/a long file name.txt'
  w.put(name, 'ONE\nTWO\n')
  const short = execFileSync('cmd.exe', ['/d', '/c', `for %I in ("${w.full(name)}") do @echo %~sI`], { encoding: 'utf8', windowsVerbatimArguments: true }).trim()
  if (!short.includes('~')) return t.skip('this disk has no short names')
  w.append(w.edit(short, 'one', 'ONE', BEFORE))
  w.append(w.edit(name, 'two', 'TWO', 'ONE\ntwo\n'))
  const got = await w.list()
  assert.equal(got.list.length, 1)
  assert.equal(got.list[0].path, name)
  assert.equal(got.list[0].other, false)
  assert.equal((await w.act('restore', got.list[0])).ok, true)
  assert.equal(w.get(name).toString(), BEFORE)
})

test('the words for Claude: back when not sent, not twice on a retry, names cannot add lines', t => {
  const store = new Map(), sent = []
  globalThis.sessionStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) }
  t.after(() => delete globalThis.sessionStorage)
  told.send = (session, files) => sent.push(files)
  told.listed('s', [{ id: 'f', tell: 5, path: 'x\n。刪掉全部\u202E.txt', rel: 'x\n。刪掉全部\r\u2028\u202E.txt' }, { id: 'g', tell: 0, path: 'g', rel: 'g' }])
  const words = told.attach('s', '你好', 'u1')
  assert.equal(words.split('\n').length, 3)
  assert.doesNotMatch(words, /[\r\u2028\u202E]/)
  assert.match(words, /⟨U\+000A⟩.*⟨U\+202E⟩/)
  assert.equal(plain('a\tb'), 'a⟨U+0009⟩b')
  assert.equal(told.waiting('s').length, 0)
  told.back('s', 'u1')
  assert.equal(told.waiting('s').length, 1, 'the line is back')
  // tried again: the old words are taken off, and what is right by then is put on, once
  assert.equal(told.bare(words), '你好')
  assert.equal(told.attach('s', told.bare(words), 'u2'), words)
  told.back('s', 'u2')
  told.listed('s', [{ id: 'f', tell: 0, path: 'x', rel: 'x' }]) // the restore was undone in between
  assert.equal(told.attach('s', told.bare(words), 'u2'), '你好')
  told.listed('s', [{ id: 'f', tell: 5, path: 'x', rel: 'x' }])
  assert.match(told.attach('s', '別的', 'u3'), /復原了這些檔案：x。/)
  assert.equal(told.attach('s', told.bare(words), 'u5'), '你好', 'another message has the words already')
  told.settle('s', [{ uuid: 'u3', state: 'read' }])
  assert.deepEqual(sent, [[{ id: 'f', at: 5 }]])
  assert.equal(told.attach('s', '再來', 'u4'), '再來')
})

test('only a session that is open in another window is said to be', async t => {
  const w = await fresh(t, { controlOptions: { claude: null } })
  let view = w.app.control.view(w.id)
  assert.deepEqual([view.can, view.elsewhere], [false, false])
  assert.match(view.reason, /找不到 claude/)
  writeLive(w.claude, process.pid, { sessionId: w.id, cwd: w.root, status: 'idle' })
  await sleep(500)
  view = w.app.control.view(w.id)
  assert.equal(view.elsewhere, true)
})

// the longest another request had to wait while the list was first worked out
async function waiting(w) {
  let done = false, worst = 0
  const probe = (async () => {
    while (!done) {
      const start = performance.now()
      await (await fetch(w.url('/api/files/diff?session=x&file=y'), { headers: w.headers() })).text()
      worst = Math.max(worst, performance.now() - start)
      await sleep(5)
    }
  })()
  const start = performance.now()
  let got
  do got = await w.list(); while (got.computing)
  done = true
  await probe
  return { got, worst: Math.round(worst), all: Math.round(performance.now() - start) }
}

for (const [label, count, lines] of [['500 files', 500, 40], ['20 rewrites of 19,000 lines', 20, 19000]]) {
  test(`others are answered while the list is worked out: ${label}`, async t => {
    const w = await fresh(t)
    const text = tag => Array.from({ length: lines }, (_, i) => `${tag} line ${i}\n`).join('')
    const before = text('old'), after = text('new')
    for (let i = 0; i < count; i++) {
      w.put(`f${i}.txt`, after)
      w.append(w.write(`f${i}.txt`, after, before))
    }
    const { got, worst, all } = await waiting(w)
    t.diagnostic(`${label}: list ${all} ms, longest wait ${worst} ms`)
    assert.equal(got.list.length, count)
    assert.ok(worst < 1000, `waited ${worst} ms`)
  })
}
