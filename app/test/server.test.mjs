import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createApp } from '../server/index.mjs'
import { uuid, tempDir, userRow, writeTranscript, writeLive } from './fixture.mjs'

const claude = tempDir(), dir = tempDir()
writeTranscript(claude, 'p', uuid(1), [userRow('假的提示', { cwd: 'C:\\demo' })])
writeLive(claude, process.pid, { sessionId: uuid(1), status: 'busy' })

const hashes = root => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(e => e.isFile())
  .map(e => path.join(e.parentPath, e.name)).sort()
  .map(f => `${f} ${fs.statSync(f).mtimeMs} ${crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')}`)

let app, port, idle = 0, picked = 'C:\\新 資料夾', before
test.before(async () => {
  before = hashes(claude)
  app = createApp({ claudeDir: claude, dir, pick: async () => picked, pollMs: 50, idleMs: 200, onIdle: () => idle++ })
  port = await app.listen()
})
test.after(() => {
  app.close()
  for (const d of [claude, dir]) fs.rmSync(d, { recursive: true, force: true })
})

const request = (url, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, path: url, method, headers }, res => {
    let data = ''
    if (res.headers['content-type']?.startsWith('text/event-stream')) {
      res.once('data', chunk => { resolve({ status: res.statusCode, body: String(chunk), stop: () => req.destroy() }) })
      return
    }
    res.on('data', chunk => { data += chunk })
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }))
  })
  req.on('error', reject)
  req.end(body)
})
const key = () => ({ 'x-console-key': app.token })
const origin = () => `http://127.0.0.1:${port}`
const sleep = ms => new Promise(r => setTimeout(r, ms))

test('listens on 127.0.0.1 only', () => assert.equal(app.address().address, '127.0.0.1'))

test('key, Host, Origin and path checks', async () => {
  for (const url of ['/', '/app.js', '/api/ping', '/api/events', '/?key=wrong']) assert.equal((await request(url)).status, 403, url)
  assert.equal((await request('/', { headers: { ...key(), host: `localhost:${port}` } })).status, 403)
  assert.equal((await request('/', { headers: { ...key(), host: 'evil.example' } })).status, 403)
  for (const o of [undefined, 'http://evil.example', `http://localhost:${port}`, 'null']) {
    const headers = { ...key(), ...(o && { origin: o }) }
    assert.equal((await request('/api/settings', { method: 'POST', headers, body: '{}' })).status, 403, o)
    assert.equal((await request('/api/open-folder', { method: 'POST', headers })).status, 403, o)
  }
  for (const url of ['/../server/index.mjs', '/%2e%2e/server/index.mjs', '/..%2fserver%2findex.mjs', '/..%5cserver%5cindex.mjs', '/%5c..%5c']) {
    assert.equal((await request(url, { headers: key() })).status, 403, url)
  }
  assert.equal((await request('/server/index.mjs', { headers: key() })).status, 404)
  assert.equal((await request('/api/open-folder', { headers: key() })).status, 404) // GET does not change anything
})

test('a non-ASCII fake key of the same length is refused, not a server error', async () => {
  const fake = 'é'.repeat(app.token.length)
  assert.equal((await request('/api/ping', { headers: { 'x-console-key': fake } })).status, 403)
  assert.equal((await request('/api/ping', { headers: { cookie: `ac_${port}=${fake}` } })).status, 403)
  assert.equal((await request(`/?key=${encodeURIComponent(fake)}`)).status, 403)
})

test('an authorized ping restarts the idle countdown', async () => {
  let ended = 0
  const d = tempDir(), other = createApp({ claudeDir: claude, dir: d, pollMs: 50, graceMs: 500, onIdle: () => ended++ })
  const p = await other.listen()
  const ping = key => fetch(`http://127.0.0.1:${p}/api/ping`, { headers: { 'x-console-key': key } })
  await sleep(350)
  assert.equal((await ping(other.token)).status, 200)
  await sleep(350) // past the first deadline
  assert.equal(ended, 0)
  await ping('wrong') // does not count
  await sleep(300)
  assert.equal(ended, 1)
  other.close()
  fs.rmSync(d, { recursive: true, force: true })
})

test('the key in the address becomes a cookie and leaves the address', async () => {
  const res = await request(`/?key=${app.token}`)
  assert.equal(res.status, 302)
  assert.equal(res.headers.location, '/')
  const cookie = res.headers['set-cookie'][0]
  assert.match(cookie, /HttpOnly; SameSite=Strict/)
  const page = await request('/', { headers: { cookie: cookie.split(';')[0] } })
  assert.equal(page.status, 200)
  assert.match(page.headers['content-security-policy'], /default-src 'none'; script-src 'self'/)
})

test('events, settings, folder picking and idle shutdown', async () => {
  await sleep(150)
  const first = await request('/api/events', { headers: key() })
  assert.match(first.body, /假的提示/)
  idle = 0 // the countdown may have ended while the other test files were loading
  const post = (url, body) => request(url, { method: 'POST', headers: { ...key(), origin: origin() }, body })
  assert.equal((await post('/api/settings', JSON.stringify({ collapsed: true, opened: [{ folder: 'X', at: 1 }], project: 5 }))).status, 204)
  assert.equal((await post('/api/settings', 'x'.repeat(5000))).status, 400)
  const opened = await post('/api/open-folder')
  assert.deepEqual(JSON.parse(opened.body), { key: 'c:\\新 資料夾' })
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'))
  assert.equal(saved.collapsed, true)
  assert.equal(saved.project, 'c:\\新 資料夾')
  assert.deepEqual(saved.opened.map(o => o.folder), ['C:\\新 資料夾'])
  picked = null
  assert.equal((await post('/api/open-folder')).body, '{}')

  first.stop() // a reload: gone and back at once
  await sleep(50)
  const second = await request('/api/events', { headers: key() })
  await sleep(350)
  assert.equal(idle, 0)
  second.stop()
  await sleep(350)
  assert.equal(idle, 1)
})

test('the data folder is left untouched and the program has no write call for it', () => {
  assert.deepEqual(hashes(claude), before)
  const server = fileURLToPath(new URL('../server/', import.meta.url))
  for (const name of fs.readdirSync(server)) {
    const source = fs.readFileSync(path.join(server, name), 'utf8')
    if (name === 'settings.mjs' || name === 'launch.mjs') continue // write to the app's own folder only
    if (name === 'restore.mjs') continue // writes to your files; restore.test.mjs watches it
    if (name === 'tasks.mjs') continue // writes only inside a project's agent-console folder; tasks.test.mjs watches it
    if (name === 'index.mjs') { assert.deepEqual(source.match(/fs\.\w*(write|unlink|rm|rename|mkdir|append)\w*/gi), ['fs.unlink', 'fs.unlinkSync'].slice(1)); continue }
    assert.doesNotMatch(source, /writeFile|appendFile|unlink|\brm(Sync)?\(|\brename(Sync)?\(|mkdir|truncate|createWriteStream|open\([^)]*'[wa]/, name)
  }
})
