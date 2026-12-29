import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createApp, handOver } from '../server/index.mjs'
import { uuid, tempDir, userRow, writeTranscript } from './fixture.mjs'

const claudeDir = tempDir(), dir = tempDir(), work = tempDir()
writeTranscript(claudeDir, 'p', uuid(1), [userRow('舊的工作', { cwd: work, timestamp: '2026-01-01T00:00:00.000Z' })])
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
let app, port, idle = 0

test.before(async () => {
  app = createApp({ claudeDir, dir, pollMs: 100, idleMs: 200, onIdle: () => idle++, storeOptions: { lookup: async () => new Map() },
    controlOptions: { claude: { command: process.execPath, args: [fileURLToPath(new URL('./fake-claude.mjs', import.meta.url))] },
      env: { ...process.env, FAKE_CLAUDE_DIR: claudeDir } } })
  port = await app.listen()
  await sleep(300)
})
test.after(async () => {
  app.close()
  await sleep(300)
  for (const d of [claudeDir, dir, work]) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch {} }
})

const url = p => `http://127.0.0.1:${port}${p}`
const post = (p, body, headers = {}) => fetch(url(p), { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body),
  headers: { 'x-console-key': app.token, origin: url(''), ...headers } })

test('control endpoints keep the checks, take only JSON of a limited size, and only known sessions', async () => {
  const send = `/api/session/${uuid(1)}/send`
  assert.equal((await post(send, {}, { origin: 'http://evil.example' })).status, 403)
  assert.equal((await post(send, {}, { 'x-console-key': 'no' })).status, 403)
  assert.equal((await post(send, 'not json')).status, 400)
  assert.equal((await post(send, '[1]')).status, 400)
  assert.equal((await post(send, 'x'.repeat(800000))).status, 400)
  assert.equal((await post(`/api/session/${uuid(9)}/send`, {})).status, 404)
  assert.equal((await post(`/api/session/${uuid(1)}/anything`, {})).status, 404)
  assert.equal((await fetch(url(send), { headers: { 'x-console-key': app.token } })).status, 404)
  assert.equal((await post('/api/watch', { conn: 'nobody', id: uuid(1) })).status, 409)
})

test('the mode route keeps the checks and takes only the four modes', async () => {
  const mode = `/api/session/${uuid(1)}/mode`
  assert.equal((await post(mode, { mode: 'plan' }, { 'x-console-key': 'no' })).status, 403)
  assert.equal((await post(mode, { mode: 'plan' }, { origin: 'http://evil.example' })).status, 403)
  assert.equal((await post(mode, { mode: 'bypassPermissions' })).status, 400)
  assert.equal((await post(mode, { mode: 'plan', more: 'x'.repeat(500) })).status, 400)
  assert.equal((await post(`/api/session/${uuid(9)}/mode`, { mode: 'plan' })).status, 404)
  const got = await post(mode, { mode: 'default' })
  assert.equal(got.status, 200)
  assert.equal((await got.json()).mode, 'default')
  assert.equal(app.control.holds().length, 0)
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'modes.json'), 'utf8'))[uuid(1)], 'default')
})

test('the chat of the watched session arrives on the one events stream; the program waits for work to end', async () => {
  const abort = new AbortController()
  const res = await fetch(url('/api/events'), { headers: { 'x-console-key': app.token }, signal: abort.signal })
  let text = ''
  const reading = (async () => { for await (const chunk of res.body) text += Buffer.from(chunk).toString() })().catch(() => {})
  await sleep(100)
  const conn = /event: hello\ndata: (\S+)/.exec(text)[1]
  assert.equal((await post('/api/watch', { conn, id: uuid(1) })).status, 204)
  const big = `慢慢做 ${'中'.repeat(60000)}`
  assert.equal((await post(`/api/session/${uuid(1)}/send`, { uuid: crypto.randomUUID(), text: big })).status, 200)
  await sleep(700)
  assert.match(text, /event: chat/)
  assert.equal(app.control.active(), true)
  assert.match(text, /event: live/)
  assert.ok(text.match(/event: live/g).length <= 10, 'at most one every 100 ms')
  assert.match(text, /"status":"busy"/)

  abort.abort()
  await reading
  await sleep(100) // past the idle time: still working, so not ended
  const before = idle // the other tests of the run may have used up the start-up grace
  await sleep(300)
  assert.equal(idle, before)
  let handed = false
  const handing = handOver(app.control, 50).then(() => { handed = true })
  await sleep(100)
  assert.equal(handed, false)
  await handing
  assert.equal(app.control.holds().length, 0)
  await assert.rejects(app.control.send(uuid(1), { uuid: crypto.randomUUID(), text: 'x' }), /更新/)
  await sleep(1500)
  assert.ok(idle > before)
  assert.ok(!fs.readdirSync(dir).some(f => fs.readFileSync(path.join(dir, f), 'utf8').includes('慢慢做')))
})
