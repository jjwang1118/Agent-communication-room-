// updating in place: the window's port and key stay the same
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { tempDir } from './fixture.mjs'

const sleep = ms => new Promise(r => setTimeout(r, ms))
async function until(check, ms = 12000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) { try { const got = await check(); if (got) return got } catch {} }
  throw new Error('timed out')
}

for (const broken of [false, 'load', 'start']) test(broken ? `a new version that cannot ${broken} leaves the old one running` : 'a new version takes over the same port and key', async () => {
  const dir = tempDir(), app = path.join(dir, 'app'), data = path.join(dir, 'data'), claude = path.join(dir, 'claude')
  for (const part of ['server', 'web']) fs.cpSync(fileURLToPath(new URL(`../${part}`, import.meta.url)), path.join(app, part), { recursive: true })
  for (const d of [data, claude]) fs.mkdirSync(d)
  fs.writeFileSync(path.join(app, 'version'), '1')
  const env = { ...process.env, AGENT_CONSOLE_CLAUDE_DIR: claude, AGENT_CONSOLE_DATA_DIR: data, AGENT_CONSOLE_NO_OPEN: '1' }
  const first = spawn(process.execPath, [path.join(app, 'server', 'index.mjs')], { env, stdio: 'ignore' })
  const info = () => JSON.parse(fs.readFileSync(path.join(data, 'server.json'), 'utf8'))
  let last
  try {
    const old = await until(info)
    const version = async () => {
      const stop = new AbortController()
      try {
        const res = await fetch(`http://127.0.0.1:${old.port}/api/events`, { headers: { 'x-console-key': old.token }, signal: stop.signal })
        const { value } = await res.body.getReader().read()
        return /event: version\ndata: (.*)/.exec(Buffer.from(value).toString())[1]
      } finally { stop.abort() }
    }
    assert.equal(await until(version), '1')
    if (broken === 'load') fs.appendFileSync(path.join(app, 'server', 'sessions.mjs'), '\nthis is not code')
    if (broken === 'start') {
      const file = path.join(app, 'server', 'settings.mjs'), text = fs.readFileSync(file, 'utf8')
      const changed = text.replace('export function createSettings(dir) {', '$& throw new Error("broken")')
      assert.notEqual(changed, text)
      fs.writeFileSync(file, changed)
    }
    fs.writeFileSync(path.join(app, 'version'), '2')
    if (broken) {
      await sleep(4500)
      assert.equal(await until(version), '1')
      assert.equal(info().pid, old.pid)
    } else {
      last = await until(() => info().pid !== old.pid && info())
      assert.deepEqual([last.port, last.token], [old.port, old.token])
      assert.equal(await until(version), '2')
      await until(() => first.exitCode !== null)
    }
  } finally {
    first.kill()
    if (last) process.kill(last.pid)
    await sleep(200)
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
