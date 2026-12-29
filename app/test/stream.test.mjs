// A window keeps one connection: the logs travel on it. And the addresses the program will open.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import { createApp } from '../server/index.mjs'
import { webAddress } from '../server/open-link.mjs'
import { uuid, tempDir, userRow, writeTranscript } from './fixture.mjs'
import { request, sleep, until } from './terminal-client.mjs'

const claude = tempDir(), dir = tempDir(), work = tempDir()
const [one, two] = [1, 2].map(n => writeTranscript(claude, 'p', uuid(n), [userRow(`提示 ${n}`, { cwd: work })]))
const opened = []
let app, port
test.before(async () => {
  app = createApp({ claudeDir: claude, dir, pollMs: 100, openLink: address => opened.push(address) })
  port = await app.listen()
  await until(async () => (await post('stream/open', await body((await windowOf()).conn))).status === 204, 'the sessions')
})
const windows = []
test.after(() => {
  for (const w of windows) w.close()
  app.close()
  for (const d of [claude, dir, work]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})

const headers = () => ({ 'x-console-key': app.token, origin: `http://127.0.0.1:${port}` })
const post = (what, value, more = {}) => request(port, `/api/${what}`, { method: 'POST', body: typeof value === 'string' ? value : JSON.stringify(value), headers: { ...headers(), ...more } })
const body = async (conn, more = {}) => ({ conn, channel: 'main', sub: 'a', session: uuid(1), ...more })

// the events connection of one window: what came on it for each subscription
async function windowOf() {
  const w = { conn: '', got: [] }
  const req = http.get({ host: '127.0.0.1', port, path: '/api/events', headers: headers(), agent: false }, res => {
    let text = ''
    res.setEncoding('utf8')
    res.on('data', chunk => {
      text += chunk
      const blocks = text.split('\n\n')
      text = blocks.pop()
      for (const block of blocks) {
        const event = /^event: (.*)$/m.exec(block)?.[1], data = /^data: (.*)$/m.exec(block)?.[1]
        if (event === 'hello') w.conn = data
        if (event === 'stream') { const msg = JSON.parse(data); w.got.push({ ...msg, data: msg.data && JSON.parse(msg.data) }) }
      }
    })
    res.on('error', () => {})
  })
  req.on('error', () => {})
  w.of = sub => w.got.filter(m => m.sub === sub)
  w.close = () => req.destroy()
  windows.push(w)
  await until(() => w.conn, 'the connection')
  return w
}
const texts = list => list.flatMap(m => m.data.steps?.map(s => s.text) ?? [])
const add = (file, text) => fs.appendFileSync(file, `${JSON.stringify(userRow(text, { cwd: work }))}\n`)

test('a log travels on the events connection, and another choice ends the one before', async () => {
  const w = await windowOf()
  assert.equal((await post('stream/open', await body(w.conn))).status, 204)
  await until(() => texts(w.of('a')).includes('提示 1'))
  assert.equal((await post('stream/open', await body(w.conn, { sub: 'b', session: uuid(2) }))).status, 204)
  await until(() => texts(w.of('b')).includes('提示 2'))
  const before = w.of('a').length
  add(one, '舊的那一份')
  add(two, '新的那一份')
  await until(() => texts(w.of('b')).includes('新的那一份'))
  assert.equal(w.of('a').length, before)

  // closing what is no longer the current one changes nothing
  await post('stream/close', { conn: w.conn, channel: 'main', sub: 'a' })
  add(two, '還在')
  await until(() => texts(w.of('b')).includes('還在'))
  await post('stream/close', { conn: w.conn, channel: 'main', sub: 'b' })
  const closed = w.of('b').length
  add(two, '關掉之後')
  await sleep(500)
  assert.equal(w.of('b').length, closed)
})

test('after a lost connection it goes on from where it was, nothing twice', async () => {
  const w = await windowOf()
  await post('stream/open', await body(w.conn))
  const first = await until(() => w.of('a').find(m => m.data.steps))
  w.close()
  add(one, '斷線時寫的')
  const again = await windowOf()
  await post('stream/open', await body(again.conn, { after: first.id }))
  const next = await until(() => again.of('a').find(m => m.data.steps))
  assert.equal(next.data.reset, false)
  assert.ok(texts([next]).includes('斷線時寫的'))
  assert.ok(!texts([next]).includes('提示 1'))
})

test('the subagent column uses the same connection, beside the main one', async () => {
  const w = await windowOf()
  await post('stream/open', await body(w.conn))
  assert.equal((await post('stream/open', await body(w.conn, { channel: 'agents', sub: 'g' }))).status, 204)
  const { data } = await until(() => w.of('g').find(m => m.data.conn))
  await until(() => w.of('g').some(m => m.data.list))
  assert.equal((await post(`session/${uuid(1)}/agents/show`, { conn: data.conn, show: [] })).status, 204)
  add(one, '主紀錄照常')
  await until(() => texts(w.of('a')).includes('主紀錄照常'))
})

test('who may ask, and for what', async () => {
  const w = await windowOf(), good = await body(w.conn)
  assert.equal((await post('stream/open', good, { 'x-console-key': 'no' })).status, 403)
  assert.equal((await post('stream/open', good, { origin: 'http://evil.example' })).status, 403)
  assert.equal((await post('stream/open', { ...good, conn: 'nobody' })).status, 409)
  for (const session of [uuid(9), '../secret', '']) assert.equal((await post('stream/open', { ...good, session })).status, 404, session)
  for (const bad of [{ channel: 'x' }, { sub: 'a b' }, { sub: 5 }, { after: 1 }]) assert.equal((await post('stream/open', { ...good, ...bad })).status, 400, JSON.stringify(bad))
  assert.equal((await post('stream/open', 'nonsense')).status, 400)
})

test('only web pages are opened, in their normal form', async () => {
  for (const bad of ['file:///C:/Windows/System32/calc.exe', 'javascript:alert(1)', 'ms-settings:', 'C:\\Windows\\System32\\calc.exe', 'not an address', 5, `http://a.example/${'x'.repeat(2000)}`]) {
    assert.equal(webAddress(bad), null, String(bad))
    assert.equal((await post('open-link', { url: bad })).status, 400, String(bad))
  }
  assert.equal(opened.length, 0)
  assert.equal((await post('open-link', { url: 'https://a.example/?q="x y"&calc' })).status, 204)
  assert.deepEqual(opened, ['https://a.example/?q=%22x%20y%22&calc'])
  assert.equal((await post('open-link', { url: 'https://a.example/' }, { origin: 'http://evil.example' })).status, 403)
  assert.equal(opened.length, 1)
})

test('the page opens one events connection and no other', () => {
  const web = new URL('../web/', import.meta.url)
  const made = fs.readdirSync(web).filter(f => f.endsWith('.js')).flatMap(f => fs.readFileSync(new URL(f, web), 'utf8').match(/new EventSource\(/g) ?? [])
  assert.equal(made.length, 1)
})
