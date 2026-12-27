import test from 'node:test'
import assert from 'node:assert/strict'
import { compare, diffLines, splitLines } from '../server/line-diff.mjs'
import { world } from './files-fixture.mjs'

test('line comparison: applying what it says to the old lines gives the new ones', () => {
  let seed = 7
  const random = n => (seed = (seed * 48271) % 2147483647) % n
  const make = () => Array.from({ length: random(60) }, () => 'abcdefg'[random(2 + random(6))])
  for (let round = 0; round < 600; round++) {
    const a = make(), b = round % 2 ? make() : a.filter(() => random(10)).flatMap(l => random(10) ? [l] : [l, 'z'])
    const { added, removed, hunks } = diffLines(a, b)
    const out = [...a]
    for (const h of [...hunks].reverse()) {
      const old = h.lines.filter(l => l[0] !== '+').map(l => l.slice(1))
      assert.deepEqual(out.slice(h.from - 1, h.from - 1 + old.length), old)
      out.splice(h.from - 1, old.length, ...h.lines.filter(l => l[0] !== '-').map(l => l.slice(1)))
    }
    assert.deepEqual(out, b)
    assert.equal(b.length - a.length, added - removed)
    // as few changes as possible
    const table = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0))
    for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1])
    assert.equal(removed, a.length - table[0][0])
  }
})

test('line comparison gives up after a second rather than hang', () => {
  const a = Array.from({ length: 20000 }, (_, i) => `a${i}`), b = a.map((_, i) => `b${i}`)
  const from = performance.now()
  assert.equal(compare(a, b), null)
  assert.ok(performance.now() - from < 1500)
  assert.deepEqual(splitLines('a\r\nb\n'), ['a', 'b'])
})

test('which files are listed, what they were before, and whether something else changed them', async t => {
  const w = await world()
  t.after(w.end)
  const { put, append, edit, write, bash, backup } = w
  // two edits of one file, one by a subagent, a relative backup key
  put('src/a.txt', 'ONE\ntwo\nTHREE\n')
  backup([['src\\a.txt', 'one\ntwo\nthree\n']])
  append(edit('src/a.txt', 'one', 'ONE', 'one\ntwo\nthree\n'))
  w.agent('a1', '查資料', [edit('SRC/A.TXT', 'three', 'THREE')])
  put('back.txt', 'same\n')
  append(edit('back.txt', 'same', 'other', 'same\n'))
  append(edit('back.txt', 'other', 'same'))
  put('new.txt', 'hello\n')
  append(write('new.txt', 'hello\n'))
  put('gone.txt', 'x')
  backup([['gone.txt', 'x\ny\n']])
  append(bash([{ filePath: w.full('gone.txt'), hunks: [{ oldStart: 1, oldLines: 2, newStart: 0, newLines: 0, lines: ['-x', '-y'] }] }]))
  const fs = await import('node:fs')
  fs.unlinkSync(w.full('gone.txt'))
  // original file in the record, Windows line ends and a mark, no final newline, Chinese
  put('crlf.txt', '\uFEFF第一行\r\n新的\r\n末行')
  append(edit('crlf.txt', '舊的', '新的', '第一行\n舊的\n末行'))
  put('null.txt', 'b\n')
  append(edit('null.txt', 'a', 'b'))
  put('cleared.txt', 'b\n')
  backup([['cleared.txt', undefined]])
  append(edit('cleared.txt', 'a', 'b', 'a\n'))
  put('nullbackup.txt', 'made\n')
  backup([['nullbackup.txt', null]])
  append(write('nullbackup.txt', 'made\n'))
  put('touched.txt', 'ONE\ntwo\nby hand\n')
  append(edit('touched.txt', 'one', 'ONE', 'one\ntwo\n'))
  put('bin.dat', Buffer.from([0, 1, 2, 3]))
  backup([['bin.dat', Buffer.from([0, 9])]])
  append(bash([{ filePath: 'bin.dat', hunks: [] }]))
  put('big.txt', 'y\n'.repeat(700000))
  backup([['big.txt', 'x\n'.repeat(700000)]])
  append(write('big.txt', 'y\n'.repeat(700000), 'x\n'.repeat(700000)))
  // a backup taken after the first change, and one that the first change does not fit: neither is "before"
  put('late.txt', 'c\n')
  append(edit('late.txt', 'a', 'b', 'a\n'))
  append(edit('late.txt', 'b', 'c'))
  backup([['late.txt', 'b\n']])
  put('wrong.txt', 'b\n')
  backup([['wrong.txt', 'zzz\n']])
  append(edit('wrong.txt', 'a', 'b', 'a\n'))
  // refused and failed calls do not count
  put('refused.txt', 'r')
  append(w.result('Error: not allowed'))

  const got = await w.items()
  assert.deepEqual(Object.keys(got).sort(), ['bin.dat', 'big.txt', 'cleared.txt', 'crlf.txt', 'gone.txt', 'late.txt', 'new.txt', 'null.txt', 'nullbackup.txt', 'src/a.txt', 'touched.txt', 'wrong.txt'].sort())
  const shape = name => [got[name].kind, got[name].add, got[name].del, got[name].other, got[name].why && '!']
  assert.deepEqual(shape('src/a.txt'), ['mod', 2, 2, false, ''])
  assert.equal(got['src/a.txt'].who, '查資料')
  assert.deepEqual(shape('new.txt'), ['new', 1, 0, false, ''])
  assert.deepEqual(shape('nullbackup.txt'), ['new', 1, 0, false, ''])
  assert.deepEqual(shape('gone.txt').slice(0, 3), ['del', 0, 2])
  assert.equal(got['gone.txt'].why, '')
  assert.deepEqual(shape('crlf.txt'), ['mod', 1, 1, false, ''])
  assert.deepEqual(shape('cleared.txt'), ['mod', 1, 1, false, ''])
  assert.deepEqual(shape('late.txt'), ['mod', 1, 1, false, ''])
  assert.deepEqual(shape('wrong.txt'), ['mod', 1, 1, false, ''])
  assert.deepEqual(shape('touched.txt'), ['mod', 2, 1, true, ''])
  assert.match(got['null.txt'].why, /找不到修改之前的內容/)
  assert.equal(got['bin.dat'].why, '')

  const a = await w.diff(got['src/a.txt'])
  assert.deepEqual(a.changes.map(c => [c.who, c.add, c.said]), [['主 agent', 0, '整理報表'], ['查資料', 0, '查資料']])
  assert.deepEqual(a.parts[0].hunks[0].lines, ['-one', '+ONE', ' two', '-three', '+THREE'])
  assert.equal((await w.diff(got['big.txt'])).note, 'large')
  assert.equal((await w.diff(got['bin.dat'])).note, 'binary')
  assert.equal((await w.diff(got['null.txt'])).parts.length, 1)

  // restoring gives back the exact bytes
  assert.equal((await w.act('restore', got['crlf.txt'])).ok, true)
  assert.equal(w.get('crlf.txt').toString(), '\uFEFF第一行\r\n舊的\r\n末行')
  assert.equal((await w.act('restore', got['gone.txt'])).ok, true)
  assert.equal(w.get('gone.txt').toString(), 'x\ny\n')
  assert.equal((await w.act('restore', got['bin.dat'])).ok, true)
  assert.deepEqual([...w.get('bin.dat')], [0, 9])
  assert.equal((await w.act('restore', got['big.txt'])).ok, true)
  assert.equal(w.get('big.txt').toString(), 'x\n'.repeat(700000))
  // the list only goes to a window that watches, and takes no path
  assert.equal((await w.post('/api/files/restore', { session: w.id, file: w.full('new.txt'), seen: got['new.txt'].seen })).status, 409)
  assert.ok(w.get('new.txt'))
})
