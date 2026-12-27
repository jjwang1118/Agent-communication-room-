// Writes that stopped half way, the backups of a file, and what Claude is told. Under playground/ only.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createUndo } from '../server/restore.mjs'
import { uuid } from './fixture.mjs'
import { world } from './files-fixture.mjs'
import { backLines, recoverLabel, recoverLines } from '../web/files-actions.js'

const child = fileURLToPath(new URL('./files-crash-child.mjs', import.meta.url))
const BEFORE = 'one\ntwo\n', AFTER = 'ONE\ntwo\n', MINE = 'written by hand\n'
const read = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null
const bytesOf = (w, backup) => read(path.join(w.data, 'undo', `${backup.id}.bak`))

function stopped(w, to, stop, what, backup = '') {
  const ran = spawnSync(process.execPath, [child, w.data, w.id, w.full('a.txt'), to ?? '-', stop, what, backup], { env: { ...process.env, AGENT_CONSOLE_EDIT_ROOT: w.play } })
  assert.ok(ran.status === 7 || ran.status === 0, String(ran.stderr))
}
// every content is either the file itself or in "the backups of this file"
async function findable(w, ...contents) {
  const row = await w.item('a.txt')
  const held = [read(w.full('a.txt')), ...row ? (await w.diff(row)).backups.map(b => bytesOf(w, b)) : []]
  for (const content of contents) if (content !== null) assert.ok(held.includes(content), `lost: ${JSON.stringify(content)}`)
}

// `pre`: what the file holds before the write that stops; `to`: what that write was to make of it
const CASES = {
  'a restore of a change': { pre: AFTER, to: BEFORE, stop: 'half', label: '換回復原前的內容', setup: w => { w.put('a.txt', AFTER); w.append(w.edit('a.txt', 'one', 'ONE', BEFORE)) } },
  'a restore that removes a new file': { pre: AFTER, to: null, stop: 'before', label: '換回復原前的內容', setup: w => { w.put('a.txt', AFTER); w.append(w.write('a.txt', AFTER)) } },
  'a restore that brings back a deleted file': { pre: null, to: BEFORE, stop: 'half', label: '換回復原前的內容', setup: w => {
    w.backup([['a.txt', BEFORE]])
    w.append(w.bash([{ filePath: w.full('a.txt'), hunks: [{ oldStart: 1, oldLines: 2, newStart: 0, newLines: 0, lines: ['-one', '-two'] }] }]))
  } },
  'the undo of a restore': { pre: BEFORE, to: AFTER, stop: 'half', what: 'unrestore', label: '換回復原後的內容', setup: async w => {
    w.put('a.txt', AFTER)
    w.append(w.edit('a.txt', 'one', 'ONE', BEFORE))
    assert.equal((await w.act('restore', await w.item('a.txt'))).ok, true)
  } },
}
async function begin(t, name) {
  const w = await world(), c = CASES[name]
  t.after(w.end)
  await c.setup(w)
  await w.item('a.txt')
  stopped(w, c.to, c.stop, c.what ?? 'restore')
  return { w, c }
}

for (const name of Object.keys(CASES)) {
  for (const how of ['rewritten', 'deleted', 'unchanged']) {
    test(`${name} stopped half way, then the file ${how}`, async t => {
      const { w, c } = await begin(t, name)
      if (how === 'rewritten') w.put('a.txt', MINE)
      if (how === 'deleted') fs.rmSync(w.full('a.txt'), { force: true })
      const left = read(w.full('a.txt'))
      await w.restart()
      const one = await w.item('a.txt')
      if (left === c.pre || left === c.to) {
        assert.notEqual(one?.state, 'interrupted')
        assert.equal(read(w.full('a.txt')), left)
        return
      }
      assert.equal(one.state, 'interrupted')
      assert.equal(recoverLabel(one), c.label)
      const words = recoverLines(one)
      assert.match(words[0][0], c.pre === null ? /會從專案移走/ : /現在的內容會換成/)
      assert.equal(words.length, left === null ? 1 : 2, 'no backup is promised of a file that is not there')

      assert.equal((await w.act('recover', one)).ok, true)
      assert.equal(read(w.full('a.txt')), c.pre)
      await findable(w, left)

      // and from the list of backups it returns, under the same checks
      if (left === null) return
      const row = await w.item('a.txt')
      const backup = (await w.diff(row)).backups.find(b => bytesOf(w, b) === left)
      assert.match(backLines(row, backup)[0][0], /現在的內容會換成今天 \d\d:\d\d 的版本/)
      assert.equal((await w.post('/api/files/back', { session: w.id, file: row.id, seen: row.seen, backup: backup.id })).ok, true)
      assert.equal(read(w.full('a.txt')), left)
      await findable(w, c.pre, left)
    })
  }

  test(`${name}: keeping what is there leaves the file alone`, async t => {
    const { w, c } = await begin(t, name)
    w.put('a.txt', MINE)
    await w.restart()
    assert.equal((await w.act('keepnow', await w.item('a.txt'))).ok, true)
    assert.equal(read(w.full('a.txt')), MINE)
    assert.equal((await w.item('a.txt')).state, 'kept')
    await findable(w, c.pre, MINE)
  })

  test(`${name}: putting it back stops half way too, twice`, async t => {
    const { w, c } = await begin(t, name)
    w.put('a.txt', MINE)
    await w.restart()
    await w.item('a.txt')
    for (const mine of ['and again by hand\n', 'a third time\n']) {
      // removing is one step, so there is no half to stop in
      stopped(w, null, c.pre === null ? 'before' : 'half', 'recover')
      w.put('a.txt', mine)
      createUndo(w.data).clean()
      await w.restart()
    }
    assert.equal((await w.act('recover', await w.item('a.txt'))).ok, true)
    assert.equal(read(w.full('a.txt')), c.pre)
    await findable(w, MINE, 'a third time\n')
  })
}

async function edited(t) {
  const w = await world()
  t.after(w.end)
  w.put('a.txt', AFTER)
  w.put('b.txt', AFTER)
  for (const name of ['a.txt', 'b.txt']) w.append(w.edit(name, 'one', 'ONE', BEFORE))
  return w
}
const back = (w, row, backup, session = w.id) => w.post('/api/files/back', { session, file: row.id, seen: row.seen, backup })

test('only a backup of this very file and session, and only what was seen, is put back', async t => {
  const w = await edited(t)
  assert.equal((await w.act('restore', await w.item('a.txt'))).ok, true)
  assert.equal((await w.act('restore', await w.item('b.txt'))).ok, true)
  const a = await w.item('a.txt'), b = await w.item('b.txt')
  const [mine] = (await w.diff(a)).backups, [other] = (await w.diff(b)).backups
  const elsewhere = createUndo(w.data).store(Buffer.from('other session\n'), { session: uuid(9), file: w.full('a.txt'), why: 'keep' })
  await w.restart()
  for (const id of [other.id, elsewhere.slice(0, -4), '../records', 'f'.repeat(32), '']) {
    assert.equal((await back(w, await w.item('a.txt'), id)).status, 409, id)
  }
  const row = await w.item('a.txt')
  w.put('a.txt', 'changed after you looked\n')
  assert.equal((await back(w, row, mine.id)).status, 409)
  assert.equal(read(w.full('a.txt')), 'changed after you looked\n')
  w.put('a.txt', AFTER)
  const now = await w.item('a.txt')
  assert.equal((await w.diff(now)).backups.find(x => x.id === mine.id).same, true)
  assert.match((await back(w, now, mine.id)).error, /和現在一樣/)
})

test('a file back at what it was before stays on the list while it has backups; records may be lost', async t => {
  const w = await edited(t)
  await w.act('restore', await w.item('a.txt'))
  w.put('a.txt', AFTER) // put back by hand
  assert.equal((await w.item('a.txt')).state, 'pending')
  w.put('a.txt', BEFORE)
  const row = await w.item('a.txt')
  assert.equal(row.state, 'same')
  assert.equal((await w.diff(row)).backups.length, 1)
  for (const file of ['records.json', 'records.prev.json']) fs.writeFileSync(path.join(w.data, 'undo', file), '{half')
  await w.restart()
  assert.equal((await w.diff(await w.item('a.txt'))).backups.length, 1)
})

test('notes and contents are cleaned together; one without the other is not listed', t => {
  const data = fs.mkdtempSync(path.join(process.env.TEMP, 'ac-undo-'))
  t.after(() => fs.rmSync(data, { recursive: true, force: true }))
  const folder = path.join(data, 'undo'), about = { session: 's', file: 'C:\\f', why: 'keep' }
  const first = createUndo(data), [a, b, c] = ['aa', 'bb', 'cc'].map(x => first.store(Buffer.from(x), about))
  fs.writeFileSync(path.join(folder, b.replace('bak', 'json')), '{half')
  fs.unlinkSync(path.join(folder, c))
  const undo = createUndo(data)
  assert.deepEqual(undo.backups('s', 'c:\\f').map(x => x.name), [a])
  undo.clean()
  assert.ok(!fs.existsSync(path.join(folder, c.replace('bak', 'json'))), 'a note alone goes')
  assert.ok(fs.existsSync(path.join(folder, b)), 'content alone waits for its time')
  createUndo(data, { keepBytes: 0 }).clean()
  assert.deepEqual(fs.readdirSync(folder), [])
})

test('Claude is told by the state of the file, once, also after a stop just after the write', async t => {
  const w = await edited(t)
  await w.item('a.txt')
  stopped(w, BEFORE, 'after', 'restore')
  await w.restart()
  const row = await w.item('a.txt')
  assert.deepEqual([row.state, row.tell > 0], ['restored', true])
  assert.equal((await w.post('/api/files/told', { session: w.id, files: [{ id: row.id, at: row.tell }] })).ok, true)
  await w.restart()
  assert.equal((await w.item('a.txt')).tell, 0)

  assert.equal((await w.act('unrestore', await w.item('a.txt'))).ok, true)
  assert.equal((await w.act('restore', await w.item('a.txt'))).ok, true)
  assert.ok((await w.item('a.txt')).tell > 0, 'a new restore is news again')
  stopped(w, AFTER, 'after', 'unrestore')
  await w.restart()
  assert.equal((await w.item('a.txt')).tell ?? 0, 0)
  assert.equal(read(w.full('a.txt')), AFTER)
})
