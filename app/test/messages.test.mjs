// Full messages, and how much of a long log is sent at a time.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import { createParser, MESSAGE_MAX, FULL_MAX, PAGE, TURNS, PAGE_MAX } from '../server/transcript.mjs'
import { createApp } from '../server/index.mjs'
import { uuid, tempDir, line, writeTranscript, writeLive } from './fixture.mjs'

let n = 0
const stamp = () => new Date(Date.parse('2026-01-01T00:00:00Z') + ++n * 1000).toISOString()
const user = (content, extra = { origin: { kind: 'human' } }) => ({ type: 'user', uuid: `u${++n}`, timestamp: stamp(), cwd: 'C:\\demo', message: { role: 'user', content }, ...extra })
const bot = block => ({ type: 'assistant', uuid: `a${++n}`, timestamp: stamp(), message: { content: [block] } })
const text = value => bot({ type: 'text', text: value })
const think = () => bot({ type: 'thinking' })
const parse = rows => { const p = createParser(); for (const r of rows) p.take(Buffer.from(JSON.stringify(r))); return p }

test('a message keeps its lines and is cut at a line end after 4,000 characters', () => {
  const long = Array.from({ length: 100 }, (_, i) => `${i} ` + '字'.repeat(80)).join('\n')
  const p = parse([user('一\r\n\r\n二'), text(long)])
  const [short, cut] = p.latest()
  assert.deepEqual([short.text, short.cut], ['一\n\n二', undefined])
  assert.equal(cut.cut, true)
  assert.ok(cut.text.length <= MESSAGE_MAX && long.startsWith(cut.text + '\n'))
  assert.equal(cut.full, undefined) // never sent with the steps
  assert.deepEqual(p.content(cut.i), { text: long, over: false })
  assert.deepEqual(p.content(short.i), { text: '一\n\n二', over: false })
  // one endless line has no line end to cut at, and is not split inside a character
  const one = parse([text('a' + '😀'.repeat(3000))]).latest()[0]
  assert.equal(one.text.length, MESSAGE_MAX - 1)
})

test('the full text stops at 200,000 characters; other steps have none', () => {
  const p = parse([text('x\n'.repeat(150000)), bot({ type: 'tool_use', id: 't', name: 'Read', input: { file_path: 'C:\\a\\x.ts' } }), think()])
  const got = p.content(0)
  assert.equal(got.over, true)
  assert.ok(got.text.length <= FULL_MAX)
  for (const i of [1, 2, 3, -1]) assert.equal(p.content(i), null)
})

test('a report loses its wrapper and the shared indentation, so a table is a table', () => {
  const wrapped = '[Subagent hand-back] notice for the model. The report follows:\n\n  | a | b |\n  |---|---|\n    - 內縮\n  結束'
  for (const origin of [{ kind: 'peer', name: '甲', body: wrapped }, { kind: 'peer', name: '甲', handbackReportText: '  | a | b |\r\n  |---|---|\r\n    - 內縮\r\n  結束' }]) {
    assert.equal(parse([user(wrapped, { origin })]).latest()[0].text, '| a | b |\n|---|---|\n  - 內縮\n結束')
  }
})

test('files get a number each, so the page can count them without paths', () => {
  const read = (id, path) => bot({ type: 'tool_use', id, name: 'Read', input: { file_path: path } })
  const list = parse([read('1', 'C:\\a\\x.ts'), read('2', 'C:\\b\\x.ts'), read('3', 'C:\\a\\x.ts')]).latest()
  assert.deepEqual(list.map(s => s.f), [1, 2, 1])
  assert.doesNotMatch(JSON.stringify(list), /C:/)
})

// `sizes`: steps in each turn, your message included
const turnsOf = sizes => parse(sizes.flatMap(size => [user('q'), ...Array.from({ length: size - 1 }, think)]))
const pages = p => {
  const out = [p.latest()]
  while (out[0][0].i > p.first) out.unshift(p.before(out[0][0].i))
  assert.deepEqual(out.flat().map(s => s.i), Array.from({ length: out.flat().length }, (_, k) => k + p.first)) // nothing twice, nothing missing
  return out.map(page => page.length)
}

test('a page is 10 turns or 200 steps, whichever is more, from the start of a turn', () => {
  assert.deepEqual(pages(turnsOf(Array(25).fill(3))), [75]) // fewer than 200 steps in all
  assert.deepEqual(pages(turnsOf(Array(30).fill(30))), [300, 300, 300]) // 10 turns hold more than 200 steps
  assert.equal(turnsOf(Array(30).fill(30)).latest().length, TURNS * 30)
  assert.deepEqual(pages(turnsOf(Array(100).fill(5))), [100, 200, 200]) // 200 steps hold more than 10 turns
  assert.equal(turnsOf(Array(40).fill(7)).latest().length, Math.ceil(PAGE / 7) * 7)
})

test('a page never passes 1,000 steps: it starts with a later turn instead', () => {
  const twelve = turnsOf(Array(12).fill(150))
  assert.deepEqual([twelve.latest().length, twelve.latest()[0].k], [900, 'you'])
  assert.deepEqual(pages(twelve), [900, 900])
  // only a turn longer than the limit is sent from its middle
  const p = turnsOf([50, 1500, 20])
  assert.deepEqual(pages(p), [550, PAGE_MAX, 20])
  const one = turnsOf([1500])
  assert.deepEqual([one.latest().length, one.latest()[0].k], [PAGE_MAX, 'think'])
})

test('a line end far back is not worth cutting at', () => {
  const [step] = parse([text('短行\n' + '長'.repeat(9000))]).latest()
  assert.deepEqual([step.text.length, step.cut], [MESSAGE_MAX, true])
  const [kept] = parse([text('a'.repeat(2500) + '\n' + 'b'.repeat(9000))]).latest()
  assert.equal(kept.text.length, 2500)
})

test('a message typed while busy is marked', () => {
  const p = parse([user('一'), { type: 'attachment', uuid: 'zq', timestamp: stamp(), attachment: { type: 'queued_command', prompt: '插話', origin: { kind: 'human' } } }])
  assert.deepEqual(p.latest().map(s => s.queued), [undefined, true])
})

test('the address for one message: permissions, errors and content', async () => {
  const claude = tempDir(), dir = tempDir(), id = uuid(9)
  const long = '行\n'.repeat(3000)
  writeTranscript(claude, 'p', id, [user('問'), text(long), bot({ type: 'tool_use', id: 't', name: 'Bash', input: {} })].map(line))
  writeLive(claude, process.pid, { sessionId: id, status: 'busy' })
  const app = createApp({ claudeDir: claude, dir, pollMs: 50 })
  const port = await app.listen()
  const get = (url, headers = { 'x-console-key': app.token }) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: url, headers }, res => {
      let body = ''
      if (res.headers['content-type'].startsWith('text/event-stream')) {
        res.on('data', chunk => { body += chunk; const data = /^data: (.*)\n\n/m.exec(body); if (data) { req.destroy(); resolve(JSON.parse(data[1])) } })
      } else {
        res.on('data', chunk => { body += chunk })
        res.on('end', () => resolve({ status: res.statusCode, body }))
      }
    })
    req.on('error', reject)
    req.end()
  })
  try {
    await new Promise(r => setTimeout(r, 200))
    const { epoch, steps } = await get(`/api/session/${id}/events`)
    assert.equal(steps[1].cut, true)
    const url = `/api/session/${id}/step/1?epoch=${epoch}`
    assert.equal((await get(url, {})).status, 403)
    assert.equal((await get(url, { 'x-console-key': app.token, host: 'evil.example' })).status, 403)
    const got = await get(url)
    assert.equal(got.status, 200)
    assert.equal(JSON.parse(got.body).text, long.trimEnd())
    assert.equal((await get(`/api/session/${id}/step/1?epoch=old`)).status, 409)
    assert.equal((await get(`/api/session/${id}/step/1`)).status, 409)
    for (const bad of [`${id}/step/2?epoch=${epoch}`, `${id}/step/99?epoch=${epoch}`, `${id}/step/-1?epoch=${epoch}`, `${id}/step/1.5?epoch=${epoch}`, `${uuid(8)}/step/1?epoch=${epoch}`, `abc/step/1`]) {
      assert.equal((await get(`/api/session/${bad}`)).status, 404, bad)
    }
  } finally {
    app.close()
    for (const d of [claude, dir]) fs.rmSync(d, { recursive: true, force: true })
  }
})
