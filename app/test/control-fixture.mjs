// A session program with the made-up Claude Code, for the tests of messages and of the permission mode.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createControl } from '../server/control.mjs'
import { createStore } from '../server/sessions.mjs'
import { uuid, tempDir, userRow, writeTranscript } from './fixture.mjs'

export const FAKE = fileURLToPath(new URL('./fake-claude.mjs', import.meta.url))
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
export const made = []
export async function clean() {
  for (const { control } of made) control.close()
  await sleep(500)
  for (const { dirs } of made) for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch {} }
}

export async function setup({ env = {}, ...options } = {}) {
  const claudeDir = tempDir(), dir = tempDir(), work = tempDir(), logFile = path.join(dir, 'fake.log')
  writeTranscript(claudeDir, 'p', uuid(1), [userRow('舊的工作', { cwd: work, timestamp: '2026-01-01T00:00:00.000Z' })])
  const store = createStore({ claudeDir, lookup: async () => new Map() })
  await store.refresh()
  const control = createControl({ store, dir, claude: { command: process.execPath, args: [FAKE] },
    env: { ...process.env, FAKE_LOG: logFile, FAKE_CLAUDE_DIR: claudeDir, ...env }, ...options })
  made.push({ control, dirs: [claudeDir, dir, work] })
  const lines = () => fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : []
  const id = uuid(1)
  const view = () => control.view(id)
  const until = async (check, what = '', ms = 10000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) { const got = check(); if (got) return got }
    assert.fail(`timed out ${what} ${JSON.stringify(view())}`)
  }
  const send = (text, extra = {}) => control.send(id, { uuid: crypto.randomUUID(), text, ...extra })
  return { claudeDir, dir, work, store, control, id, view, until, send, lines,
    spawns: () => lines().filter(l => l.spawn), answers: () => lines().filter(l => l.got?.type === 'control_response').map(l => l.got.response) }
}
