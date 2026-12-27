import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createUsage, usageFolder } from '../server/usage.mjs'
import { createStore } from '../server/sessions.mjs'
import { createApp } from '../server/index.mjs'
import { contextRow, planRow, tokens } from '../web/usage.js'
import { uuid, tempDir, line, userRow, writeTranscript, writeLive } from './fixture.mjs'

const fake = { command: process.execPath, args: [fileURLToPath(new URL('./fake-usage.mjs', import.meta.url))] }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function until(check, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) if (check()) return
  throw new Error('timed out')
}
const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
const later = ms => new Date(Date.now() + ms).toISOString()
const good = (five = 13, reset = later(3600000)) => ({ rate_limits_available: true,
  rate_limits: { five_hour: { utilization: five, resets_at: reset }, seven_day: { utilization: 42, resets_at: later(86400000) }, extra: 'SecretExtra' } })

const made = []
test.after(async () => {
  await sleep(300)
  for (const d of made) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch {} }
})

// a fake claude with its own folder; `say` changes what the next one answers
function setup(plan) {
  const dir = tempDir(), planFile = path.join(dir, 'plan.json'), logFile = path.join(dir, 'log')
  made.push(dir)
  const say = next => fs.writeFileSync(planFile, JSON.stringify(next))
  say(plan)
  fs.writeFileSync(logFile, '')
  const env = { ...process.env, FAKE_PLAN: planFile, FAKE_LOG: logFile, ANTHROPIC_API_KEY: 'x', CLAUDE_CODE_PLUGIN_DIRS: 'x' }
  const log = () => fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(JSON.parse)
  const spawns = () => log().filter(e => e.spawn)
  return { dir, say, log, spawns, env }
}
function start(t, plan, options = {}) {
  const s = setup(plan), sent = []
  const usage = createUsage({ dir: s.dir, claude: fake, env: s.env, onChange: () => sent.push(usage.view()), ...options })
  t.after(() => usage.close())
  return { ...s, usage, sent }
}
const ended = (s, n = 1) => until(() => s.log().filter(e => e.end).length >= n)

test('one query: safe arguments, control requests only, and only the numbers are kept', async t => {
  const s = start(t, { usage: good(), models: { 'claude-a': { rawMaxTokens: 1000000, autoWindowAhead: 400000 } } }, { models: () => ['claude-a'] })
  assert.equal(s.usage.view().state, 'loading')
  s.usage.windows(1)
  await ended(s)
  const [first] = s.spawns()
  for (const arg of ['--no-session-persistence', '--strict-mcp-config', '--safe-mode']) assert.ok(first.args.includes(arg), arg)
  assert.ok(!first.env.includes('ANTHROPIC_API_KEY') && !first.env.includes('CLAUDE_CODE_PLUGIN_DIRS'))
  assert.equal(path.basename(first.cwd), path.basename(usageFolder(s.dir)))
  const got = s.log().filter(e => e.got).map(e => e.got)
  assert.ok(got.every(m => m.type === 'control_request'))
  assert.deepEqual(got.map(m => m.request.subtype), ['initialize', 'get_usage', 'set_model', 'get_context_usage'])
  const view = s.usage.view()
  assert.deepEqual([view.state, view.five.used, view.seven.used], ['ok', 13, 42])
  assert.ok(view.five.resetsAt > Date.now())
  assert.deepEqual(view.limits, { 'claude-a': { max: 1000000, ahead: 400000 } })
  const kept = JSON.stringify(s.sent) + fs.readFileSync(path.join(s.dir, 'limits.json'), 'utf8')
  assert.doesNotMatch(kept, /secret|123\.45/i)
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(s.dir, 'limits.json'), 'utf8'))['claude-a']), ['max', 'ahead', 'at'])
})

test('a window that is null, and an account without a plan', async t => {
  const a = start(t, { usage: { rate_limits_available: true, rate_limits: { five_hour: null, seven_day: { utilization: 5, resets_at: null } } } })
  a.usage.windows(1)
  await ended(a)
  assert.equal(a.usage.view().five, null)
  assert.deepEqual([a.usage.view().seven.used, a.usage.view().seven.resetsAt], [5, null])
  const b = start(t, { usage: { rate_limits_available: false, rate_limits: null } })
  b.usage.windows(1)
  await ended(b)
  assert.deepEqual([b.usage.view().state, b.usage.view().five], ['none', null])
})

test('no claude installed', async t => {
  const s = start(t, {}, { claude: null })
  s.usage.windows(1)
  await until(() => s.usage.view().state === 'missing')
})

test('no answer: ended after the time limit, and only one at a time', async t => {
  const s = start(t, { usage: 'hang' }, { timeoutMs: 1500 })
  s.usage.windows(1)
  for (let i = 0; i < 5; i++) { s.usage.tick(); s.usage.windows(0); s.usage.windows(1) }
  await until(() => s.usage.view().state === 'failed')
  assert.equal(s.spawns().length, 1)
  await until(() => !alive(s.spawns()[0].spawn))
})

test('failures double the wait, success keeps the last numbers through later failures', async t => {
  const s = start(t, { usage: good() }, { everyMs: 250, maxMs: 1000 })
  s.usage.windows(1)
  await ended(s)
  s.say({ usage: 'error' })
  await until(() => s.spawns().length >= 5, 12000)
  const at = s.spawns().map(e => e.at), gaps = at.slice(1).map((t, i) => t - at[i])
  assert.ok(gaps[1] >= 450, `${gaps}`)
  assert.ok(gaps[2] >= 900, `${gaps}`)
  assert.ok(gaps[3] >= 900 && gaps[3] < 1900, `capped: ${gaps}`)
  assert.equal(s.usage.view().five.used, 13)
})

test('asked again right after the reset time, and not at all without a window', async t => {
  const s = start(t, { usage: good(99, later(2500)) }, { everyMs: 600000 })
  await sleep(100)
  assert.equal(s.spawns().length, 0)
  s.usage.windows(1)
  await ended(s)
  s.say({ usage: good(1) })
  await ended(s, 2)
  await sleep(400)
  assert.equal(s.spawns().length, 2)
  assert.equal(s.usage.view().five.used, 1)

  const quiet = start(t, { usage: good() }, { everyMs: 200 })
  quiet.usage.windows(1)
  await ended(quiet)
  quiet.usage.windows(0)
  const count = quiet.spawns().length
  await sleep(600)
  assert.equal(quiet.spawns().length, count)
})

test('limits are kept for a day; a model that cannot be set gives none and is not asked again', async t => {
  let models = ['claude-a', 'claude-gone']
  const s = start(t, { usage: good(), models: { 'claude-a': { rawMaxTokens: 200000 }, 'claude-b': { rawMaxTokens: 5 } } }, { models: () => models })
  s.usage.windows(1)
  await ended(s)
  assert.deepEqual(s.usage.view().limits, { 'claude-a': { max: 200000, ahead: 0 }, 'claude-gone': { max: 0, ahead: 0 } })
  s.usage.tick()
  await sleep(300)
  assert.equal(s.spawns().length, 1)
  // a new model is asked about at once, and only it
  models = [...models, 'claude-b']
  s.usage.tick()
  await ended(s, 2)
  const set = s.log().filter(e => e.got?.request.subtype === 'set_model').map(e => e.got.request.model)
  assert.deepEqual(set, ['claude-a', 'claude-gone', 'claude-b'])
  // another start reads the file and asks about none of them
  const again = createUsage({ dir: s.dir, claude: fake, env: s.env, models: () => models })
  t.after(() => again.close())
  assert.equal(again.view().limits['claude-a'].max, 200000)
  again.windows(1)
  await ended(s, 3)
  assert.equal(s.log().filter(e => e.got?.request.subtype === 'set_model').length, 3)
})

test('a rate limit event of a taken-over session: fractions and seconds', () => {
  const usage = createUsage({ dir: tempDir(), claude: null })
  usage.rateLimit({ status: 'allowed' })
  assert.equal(usage.view().state, 'loading')
  usage.rateLimit({ unifiedWindows: { five_hour: { utilization: 0.57, resetsAt: 1900000000 } } })
  assert.deepEqual([usage.view().state, usage.view().five.used, usage.view().five.resetsAt, usage.view().seven], ['ok', 57, 1900000000000, null])
})

const reply = (model, input, read = 0, write = 0, extra = {}) => ({ type: 'assistant', cwd: 'C:\\demo', ...extra,
  message: { model, content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: 999 } } })
const boundary = post => ({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto', preTokens: 900, ...(post && { postTokens: post }) } })

test('context comes from the last reply of the main agent, also as the file grows', async () => {
  const claude = tempDir()
  made.push(claude)
  const store = createStore({ claudeDir: claude, lookup: async () => new Map() })
  const file = writeTranscript(claude, 'p', uuid(1), [userRow('hi', { cwd: 'C:\\demo' })])
  const context = async (...rows) => {
    fs.appendFileSync(file, rows.map(line).join(''))
    await store.refresh()
    return store.snapshot().sessions[0].context
  }
  assert.equal(await context(), null) // no reply yet
  assert.deepEqual(await context(reply('claude-a', 1, 100, 10)), { used: 111, model: 'claude-a' })
  // neither a subagent's row nor a made-up one counts, however many there are
  assert.deepEqual(await context(...Array.from({ length: 12 }, () => reply('claude-b', 5000, 0, 0, { isSidechain: true })),
    ...Array.from({ length: 12 }, () => reply('<synthetic>', 0))), { used: 111, model: 'claude-a' })
  assert.deepEqual(await context(boundary()), { used: null, model: 'claude-a' })
  assert.deepEqual(await context(userRow('more')), { used: null, model: 'claude-a' })
  assert.deepEqual(await context(reply('claude-b', 7)), { used: 7, model: 'claude-b' }) // another model
  assert.deepEqual(await context(reply('claude-b', 8), boundary(55)), { used: null, model: 'claude-b' })
})

test('what the rows say', () => {
  const usage = { state: 'ok', limits: { m: { max: 1000000, ahead: 400000 }, small: { max: 200000, ahead: 0 }, x: { max: 0, ahead: 0 } } }
  const ctx = (used, model = 'm') => contextRow({ used, model }, usage)
  assert.deepEqual([ctx(157000).text, ctx(157000).title], ['39%', '這個對話用了 15.7 萬／40 萬 token，快滿時 Claude 會自動整理'])
  assert.equal(ctx(500000).text, '50%') // past where it would tidy up: the whole of it
  assert.match(ctx(500000).title, /50 萬／100 萬/)
  assert.equal(ctx(100000, 'small').text, '50%')
  assert.deepEqual([ctx(157000, 'x').text, ctx(157000, 'x').title, ctx(157000, 'x').percent], ['15.7 萬', '不知道這個模型的上限', null])
  assert.equal(ctx(157000, 'new').text, '…') // about to be asked
  assert.equal(contextRow({ used: 157000, model: 'new' }, { state: 'missing', limits: {} }).text, '15.7 萬')
  assert.equal(contextRow({ used: 5, model: 'm' }, { state: 'loading', limits: {} }).text, '…')
  assert.equal(contextRow(null, usage).text, '—')
  assert.deepEqual([contextRow({ used: null, model: 'm' }, usage).text, contextRow({ used: null }, usage).title], ['—', '剛整理過，下次回覆後更新'])
  assert.equal(tokens(8500), '8500')

  const now = new Date(2026, 11, 26, 20, 0).getTime()
  const five = { used: 12.6, resetsAt: new Date(2026, 11, 26, 23, 50).getTime(), at: now - 3 * 60000 }
  const real = Date.now
  Date.now = () => now
  try {
    const shown = planRow({ state: 'ok', five }, 'five', now)
    assert.deepEqual([shown.text, shown.title, shown.stale], ['13%', '今天 23:50 重新計算，3 分鐘前更新', false])
    assert.match(planRow({ state: 'ok', five: { ...five, resetsAt: new Date(2026, 11, 30, 15, 0).getTime() } }, 'five', now).title, /^12月30日 15:00 重新計算/)
    assert.equal(planRow({ state: 'ok', five: { ...five, at: now - 16 * 60000 } }, 'five', now).stale, true)
    assert.equal(planRow({ state: 'ok', five: { ...five, resetsAt: now - 1 } }, 'five', now).text, '—')
  } finally { Date.now = real }
  assert.equal(planRow(undefined, 'five').text, '…')
  assert.equal(planRow({ state: 'none' }, 'five').title, '這個帳號沒有方案用量')
  assert.equal(planRow({ state: 'missing' }, 'five').title, '找不到 Claude Code')
  assert.equal(planRow({ state: 'failed' }, 'seven').title, '讀不到用量')
})

test('the server sends it on the events stream, hides the query from the list, and asks nothing unless told to', async t => {
  const s = setup({ usage: good(), models: { 'claude-a': { rawMaxTokens: 1000000 } } }), claude = tempDir(), dir = s.dir
  made.push(claude)
  writeTranscript(claude, 'p', uuid(1), [userRow('hi', { cwd: dir }), reply('claude-a', 500)])
  writeLive(claude, process.pid, { sessionId: uuid(2), cwd: usageFolder(dir), status: 'idle' })
  const app = createApp({ claudeDir: claude, dir, pollMs: 100, storeOptions: { lookup: async () => new Map() }, usageOptions: { claude: fake, env: s.env } })
  const port = await app.listen(), abort = new AbortController()
  t.after(() => { abort.abort(); app.close() })
  const res = await fetch(`http://127.0.0.1:${port}/api/events`, { headers: { 'x-console-key': app.token }, signal: abort.signal })
  let text = ''
  ;(async () => { for await (const chunk of res.body) text += Buffer.from(chunk).toString() })().catch(() => {})
  await until(() => /"limits":\{"claude-a"/.test(text))
  assert.match(text, /"context":\{"used":500,"model":"claude-a"\}/)
  assert.match(text, /"used":13/)
  assert.doesNotMatch(text, /secret/i)
  assert.ok(!text.includes(uuid(2)))

  const off = createApp({ claudeDir: claude, dir: s.dir, pollMs: 100 })
  t.after(() => off.close())
  const other = await off.listen(), spawned = s.spawns().length
  const stop = new AbortController()
  await fetch(`http://127.0.0.1:${other}/api/events`, { headers: { 'x-console-key': off.token }, signal: stop.signal })
  await sleep(500)
  stop.abort()
  assert.equal(s.spawns().length, spawned)
})

test('what a taken-over session says about the plan reaches the page', async t => {
  const claude = tempDir(), dir = tempDir(), work = tempDir()
  made.push(claude, dir, work)
  writeTranscript(claude, 'p', uuid(1), [userRow('hi', { cwd: work })])
  const app = createApp({ claudeDir: claude, dir, pollMs: 100, storeOptions: { lookup: async () => new Map() }, usageOptions: { claude: null },
    controlOptions: { claude: { command: process.execPath, args: [fileURLToPath(new URL('./fake-claude.mjs', import.meta.url))] },
      env: { ...process.env, FAKE_CLAUDE_DIR: claude } } })
  const port = await app.listen(), abort = new AbortController()
  t.after(async () => { abort.abort(); await app.control.closeAll(); app.close() })
  const res = await fetch(`http://127.0.0.1:${port}/api/events`, { headers: { 'x-console-key': app.token }, signal: abort.signal })
  let text = ''
  ;(async () => { for await (const chunk of res.body) text += Buffer.from(chunk).toString() })().catch(() => {})
  await sleep(300)
  await app.control.send(uuid(1), { uuid: '00000000-0000-4000-8000-000000000099', text: '查額度' })
  await until(() => /"five":\{"used":25,"resetsAt":1900000000000/.test(text))
})

test('a program that never stops talking is ended, and odd numbers are not shown', async () => {
  const dir = tempDir()
  made.push(dir)
  const flood = path.join(dir, 'flood.mjs')
  fs.writeFileSync(flood, "const big = 'x'.repeat(65536); const go = () => { while (process.stdout.write(big)); process.stdout.once('drain', go) }; go()")
  const usage = createUsage({ dir, claude: { command: process.execPath, args: [flood] } })
  const from = Date.now()
  usage.windows(1)
  while (usage.view().state === 'loading' && Date.now() - from < 15000) await new Promise(r => setTimeout(r, 50))
  assert.equal(usage.view().state, 'failed')
  assert.ok(Date.now() - from < 8000)
  usage.windows(0)
  usage.rateLimit({ unifiedWindows: { five_hour: { utilization: null, resetsAt: 1 }, seven_day: { utilization: -0.05, resetsAt: 1 } } })
  assert.deepEqual([usage.view().five, usage.view().seven], [null, null])
  usage.close()
})
