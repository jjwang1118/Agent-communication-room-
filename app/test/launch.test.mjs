import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { tempDir } from './fixture.mjs'

const launcher = fileURLToPath(new URL('../server/launch.mjs', import.meta.url))

// runs the real launcher against its own data folders, without opening a window
async function start(prepare, times = 1) {
  const root = tempDir(), dir = path.join(root, 'data')
  fs.mkdirSync(path.join(root, 'claude', 'projects'), { recursive: true })
  fs.mkdirSync(dir)
  prepare(path.join(dir, 'start.lock'))
  const env = { ...process.env, AGENT_CONSOLE_DATA_DIR: dir, AGENT_CONSOLE_CLAUDE_DIR: path.join(root, 'claude'), AGENT_CONSOLE_NO_OPEN: '1' }
  const began = Date.now()
  const codes = await Promise.all(Array.from({ length: times }, () => new Promise(resolve => {
    spawn(process.execPath, [launcher], { env, stdio: 'ignore' }).on('exit', resolve)
  })))
  const ms = Date.now() - began
  const info = JSON.parse(fs.readFileSync(path.join(dir, 'server.json'), 'utf8'))
  process.kill(info.pid) // the server this test started
  await new Promise(r => setTimeout(r, 500))
  const locked = fs.existsSync(path.join(dir, 'start.lock'))
  fs.rmSync(root, { recursive: true, force: true })
  return { codes, ms, locked }
}

test('a lock whose owner is gone is ignored at once', async () => {
  const r = await start(lock => fs.writeFileSync(lock, String(2 ** 30)))
  assert.deepEqual([r.codes, r.locked], [[0], false])
  assert.ok(r.ms < 2500, `took ${r.ms} ms`)
})

test('a lock whose pid now belongs to another program recovers within seconds', async () => {
  const r = await start(lock => fs.writeFileSync(lock, String(process.pid)))
  assert.deepEqual([r.codes, r.locked], [[0], false])
  assert.ok(r.ms < 8000, `took ${r.ms} ms`)
})

test('simultaneous starts with a left over lock all succeed', async () => {
  const r = await start(lock => fs.writeFileSync(lock, String(2 ** 30)), 3)
  assert.deepEqual(r.codes, [0, 0, 0])
})
