// Switches the permission mode of a real Claude Code session on this computer. It uses a little quota (Haiku).
// Run it by hand: node app/test/switch-mode-local.mjs
// Files are written only in a new folder under playground/. The test session stays in the session list.
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { cleanEnv, createControl } from '../server/control.mjs'
import { findClaude } from '../server/claude-path.mjs'
import { createStore } from '../server/sessions.mjs'
import { MODES, modeName } from '../web/modes.js'
import { sleep } from './control-fixture.mjs'

let failed = 0
export const check = (ok, text) => { console.log(`${ok ? '✓' : '✗'} ${text}`); if (!ok) failed++ }

export async function real() {
  const claude = findClaude()
  if (!claude) throw new Error('找不到 Claude Code')
  const playground = fileURLToPath(new URL('../../playground/', import.meta.url))
  fs.mkdirSync(playground, { recursive: true })
  const work = fs.mkdtempSync(path.join(playground, 'switch-mode-')), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-test-'))
  const { session_id: id } = JSON.parse(execFileSync(claude.command, [...claude.args, '-p', '這是測試，只回覆 OK，不要用任何工具', '--model', 'haiku', '--output-format', 'json'],
    { cwd: work, env: cleanEnv(process.env), encoding: 'utf8', timeout: 120000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }))
  const store = createStore({ claudeDir: process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude') })
  await store.refresh()
  const control = createControl({ store, dir, idleMs: 3000 })
  control.windows(1)
  const view = () => control.view(id)
  const until = async (what, get, ms = 120000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) { const got = get(); if (got) return got }
    throw new Error(`等太久：${what} ${JSON.stringify({ phase: view().phase, mode: view().mode, outbox: view().outbox.map(o => [o.state, o.reason]), cards: view().cards.map(c => c.title) })}`)
  }
  const send = async text => {
    const uuid = crypto.randomUUID()
    await control.send(id, { uuid, text })
    return { state: () => view().outbox.find(o => o.uuid === uuid)?.state }
  }
  const finished = m => until('這一輪做完', () => ['done', 'failed'].includes(m.state()) && m.state())
  const pick = mode => control.setMode(id, { mode })
  const answer = allow => control.answer(id, { card: view().cards[0].id, allow })
  const close = async () => {
    await control.closeAll()
    for (const made of [work, dir]) { try { fs.rmSync(made, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch {} }
  }
  return { close, work, id, control, view, until, send, finished, pick, answer, file: name => path.join(work, name) }
}

async function run() {
  const t = await real()
  const write = name => t.send(`用 Write 工具在目前資料夾建立 ${name}，內容是 ok。直接做，不要用別的工具，也不要解釋。被拒絕就停止。`)
  try {
    await t.pick('plan')
    check(t.view().phase === 'closed' && t.view().mode === 'plan', '還沒接手時只記住，不啟動')
    await t.control.setModel(t.id, { model: 'haiku' })
    check(t.view().mode === 'plan', '接手時先套用選過的模式')
    check(await t.finished(await t.send('只回覆 OK，不要用任何工具')) === 'done' && t.view().mode === 'plan', '在「只規劃」回覆，Claude 回報的模式相同')

    for (const { value } of [...MODES.slice(3), ...MODES.slice(0, 3), MODES[0]]) {
      try { await t.pick(value) } catch (error) { console.log('  ' + error.message) }
      check(t.view().mode === value, `換成「${modeName(value)}」`)
    }

    let m = await write('ask.txt')
    await t.until('詢問的卡片', () => t.view().cards.length || m.state() === 'done')
    check(t.view().cards.length === 1 && !fs.existsSync(t.file('ask.txt')), '「每次都問」：寫檔前先問')
    if (t.view().cards.length) t.answer(false)
    await t.finished(m)
    check(!fs.existsSync(t.file('ask.txt')), '不允許就沒有寫')

    await t.pick('acceptEdits')
    m = await write('edit.txt')
    await t.until('寫好', () => t.view().cards.length || m.state() === 'done')
    check(!t.view().cards.length && fs.existsSync(t.file('edit.txt')), '「自動改檔案」：不問就寫好')

    await t.until('閒置後放開', () => t.view().phase === 'closed')
    await sleep(500)
    check(await t.finished(await t.send('只回覆 OK，不要用任何工具')) === 'done' && t.view().mode === 'acceptEdits', '放開再接手，仍是「自動改檔案」')
  } finally { await t.close() }
  console.log(failed ? `\n${failed} 項沒有通過` : '\n全部通過')
  process.exit(failed ? 1 : 0)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) run().catch(error => { console.error('✗ ' + error.message); process.exit(1) })
