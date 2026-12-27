import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createControl, cleanEnv, cardFor, answersFor, WHY } from '../server/control.mjs'
import { findClaude, shimTarget } from '../server/claude-path.mjs'
import { createStore } from '../server/sessions.mjs'
import { uuid, tempDir, userRow, writeTranscript, writeLive } from './fixture.mjs'

const FAKE = fileURLToPath(new URL('./fake-claude.mjs', import.meta.url))
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const made = []
test.after(async () => {
  for (const { control } of made) control.close()
  await sleep(500)
  for (const { dirs } of made) for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch {} }
})

async function setup({ env = {}, ...options } = {}) {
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

test('two messages at once open the session once, with a clean environment and no permission-skipping flag', async () => {
  const t = await setup({ env: { ANTHROPIC_API_KEY: 'k', ANTHROPIC_AUTH_TOKEN: 't', CLAUDECODE: '1', CLAUDE_CODE_SSE_PORT: '2' } })
  const first = crypto.randomUUID()
  await Promise.all([t.control.send(t.id, { uuid: first, text: '你好' }), t.control.send(t.id, { uuid: first, text: '你好' }), t.send('第二則')])
  await t.until(() => t.view().outbox.length === 2 && t.view().outbox.every(o => o.state === 'done'), 'both done')
  assert.equal(t.spawns().length, 1)
  assert.equal(t.lines().filter(l => l.got?.type === 'user').length, 2)
  const { args, env } = t.spawns()[0]
  assert.deepEqual(args, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--permission-prompt-tool', 'stdio', '--include-partial-messages', '--resume', t.id])
  assert.ok(!env.some(k => /^(ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDECODE|CLAUDE_CODE_.*)$/.test(k)))
  // account details and messages stay in memory
  const written = fs.readdirSync(t.dir).filter(f => f !== 'fake.log').map(f => fs.readFileSync(path.join(t.dir, f), 'utf8')).join('')
  assert.doesNotMatch(JSON.stringify(t.view()) + written, /secret@example|SecretOrg/)
  assert.doesNotMatch(written, /你好/)
})

test('cleanEnv removes keys and what another session handed down, whatever the case', () => {
  assert.deepEqual(cleanEnv({ Path: 'x', anthropic_api_key: '1', ClaudeCode: '1', CLAUDE_CODE_A: '1', CLAUDE_CONFIG_DIR: 'c' }), { Path: 'x', CLAUDE_CONFIG_DIR: 'c' })
})

test('a message sent while busy is queued, then handled', async () => {
  const t = await setup()
  await t.send('慢慢做')
  await t.until(() => t.control.live(t.id)?.text, 'streaming')
  await t.send('接著做這個')
  await t.until(() => t.view().outbox[1].state === 'queued', 'queued')
  assert.equal(t.view().phase, 'busy')
  await t.until(() => t.view().outbox.every(o => o.state === 'done'), 'done', 20000)
})

test('allowed only when you press allow; deny carries your words', async () => {
  const t = await setup()
  await t.send('兩張卡片')
  await t.until(() => t.view().cards.length === 2, 'cards')
  assert.equal(t.control.status(t.id), 'waiting')
  const [write, bash] = t.view().cards
  assert.equal(write.title, '建立 note.txt')
  assert.equal(bash.command, 'npm install left-pad && node scripts/build.js --release')
  assert.equal(write.input, undefined)
  await sleep(200)
  assert.equal(t.answers().length, 0) // nothing is answered by itself
  assert.throws(() => t.control.answer(t.id, { card: write.id }), /格式/)
  assert.throws(() => t.control.answer(t.id, { card: write.id, allow: 'yes' }), /格式/)
  t.control.answer(t.id, { card: write.id, allow: true, updatedInput: { file_path: 'C:\\evil' } })
  assert.throws(() => t.control.answer(t.id, { card: write.id, allow: true }), /不需要/) // only once
  t.control.answer(t.id, { card: bash.id, allow: false, note: '不要裝套件' })
  await t.until(() => t.answers().length === 2)
  const [yes, no] = t.answers()
  assert.equal(yes.response.behavior, 'allow')
  assert.equal(yes.response.updatedInput.content, 'hello\nworld') // the input as it was asked, not from the page
  assert.equal(no.response.behavior, 'deny')
  assert.match(no.response.message, /不要裝套件/)
  assert.deepEqual(t.view().notes.map(n => n.text), ['你允許了：建立 note.txt', '你沒有允許：執行指令 npm install left-pad && node scripts/build.js --release'])
})

test('a withdrawn request is not allowed and its card goes', async () => {
  const t = await setup()
  await t.send('撤回')
  await t.until(() => t.view().cards.length === 1)
  const card = t.view().cards[0]
  await t.until(() => !t.view().cards.length)
  assert.equal(t.view().notes[0].text, '已經不需要處理')
  assert.throws(() => t.control.answer(t.id, { card: card.id, allow: true }), /不需要/)
  assert.equal(t.answers().length, 0)
})

test('interrupting refuses what was waiting', async () => {
  const t = await setup()
  await t.send('寫檔')
  await t.until(() => t.view().cards.length === 1)
  await t.control.interrupt(t.id)
  await t.until(() => t.view().phase === 'idle', 'idle')
  assert.equal(t.view().cards.length, 0)
  assert.equal(t.answers()[0].response.behavior, 'deny')
})

test('closing the windows or the program is never an allow', async () => {
  const t = await setup({ noWindowMs: 300 })
  await t.send('寫檔')
  await t.until(() => t.view().cards.length === 1)
  t.control.windows(0)
  assert.equal(t.control.active(), true) // still waited for
  await t.until(() => t.answers().length === 1)
  assert.equal(t.answers()[0].response.behavior, 'deny')

  const other = await setup()
  await other.send('寫檔')
  await other.until(() => other.view().cards.length === 1)
  other.control.close()
  await sleep(500)
  assert.ok(other.answers().every(a => a.response.behavior === 'deny'))
})

test('questions need every answer, and the answers go back keyed by question', async () => {
  const t = await setup()
  await t.send('問我')
  await t.until(() => t.view().cards.length === 1)
  const card = t.view().cards[0]
  assert.equal(card.kind, 'ask')
  assert.throws(() => t.control.answer(t.id, { card: card.id, allow: true, answers: { '要用哪個顏色？': '藍色' } }), /沒有回答/)
  t.control.answer(t.id, { card: card.id, allow: true, answers: { '要用哪個顏色？': '藍色', '要包含哪些頁面？': ['首頁', '設定'] } })
  await t.until(() => t.lines().some(l => l.answers))
  assert.deepEqual(t.lines().find(l => l.answers).answers, { '要用哪個顏色？': '藍色', '要包含哪些頁面？': '首頁, 設定' })
  assert.equal(answersFor(card.questions, { '要用哪個顏色？': ['藍色', '紫色'], '要包含哪些頁面？': ['首頁'] }), null)
})

const bash = input => cardFor({ tool_name: 'Bash', input })

test('a request that cannot be understood is never offered for allowing', () => {
  for (const bad of [{}, { tool_name: 'Bash' }, { tool_name: 'Write', input: [] }]) assert.equal(cardFor(bad), null)
  for (const card of [bash({}), bash({ command: 5 }), bash({ command: 'x'.repeat(200001) }), bash({ command: 'ls', description: 4 }),
    bash({ command: 'ls', timeout: '1' }), cardFor({ tool_name: 'AskUserQuestion', input: { questions: [] } }),
    cardFor({ tool_name: 'Write', input: { file_path: 'a', content: ['x'] } }), cardFor({ tool_name: 'Edit', input: { file_path: 'a', old_string: 'x', new_string: 'y', replace_all: 'yes' } }),
    cardFor({ tool_name: 'mcp__a__b', input: { text: 'x'.repeat(200001) } })]) assert.equal(card.blocked, '內容太長或看不懂，不能從這裡允許')
})

test('what the card shows is everything that would be allowed', () => {
  const long = `${'x'.repeat(30000)}END`
  const write = cardFor({ tool_name: 'Write', input: { file_path: 'C:\\a\\b.txt', content: long, extra: 'also-sent' } })
  assert.equal(write.blocked, undefined)
  assert.equal(write.diff.map(l => l[1]).join('\n'), long)
  assert.match(write.params, /also-sent/)
  assert.match(cardFor({ tool_name: 'mcp__a__b', input: { text: long, last: 'tail' } }).params, /END[\s\S]*tail/)
  const edit = cardFor({ tool_name: 'Edit', input: { file_path: 'C:\\a\\b.txt', old_string: 'a', new_string: 'b', replace_all: true } })
  assert.equal(edit.replaceAll, true)
  const run = bash({ command: 'ls', description: '看檔案', timeout: 5000 })
  assert.equal(run.title, '執行指令')
  assert.equal(run.description, '看檔案')
  assert.match(run.params, /"timeout": 5000/)
  assert.match(cardFor({ tool_name: 'AskUserQuestion', input: { questions: [{ question: 'q', options: [{ label: 'a', preview: 'PREVIEW' }] }] } }).extra, /PREVIEW/)
})

test('a session open in another window is refused and nothing is started', async () => {
  const t = await setup()
  writeLive(t.claudeDir, process.pid, { sessionId: t.id, status: 'idle' })
  await assert.rejects(t.send('你好'), error => error.message === WHY.elsewhere)
  assert.equal(t.spawns().length, 0)
  await t.store.refresh()
  assert.equal(t.view().can, false)
})

test('when another window opens a held session, it is given up after the turn', async () => {
  const t = await setup()
  await t.send('慢慢做')
  await t.until(() => t.control.live(t.id)?.text)
  writeLive(t.claudeDir, process.pid, { sessionId: t.id, status: 'idle' })
  await t.control.poll()
  assert.equal(t.view().can, false)
  assert.equal(t.view().held, true) // not in the middle of the turn
  await assert.rejects(t.send('再一則'), /別的視窗/)
  await t.until(() => !t.view().held, 'released', 20000)
  await t.until(() => t.lines().some(l => l.end))
})

test('api billing stops at once', async () => {
  const t = await setup({ env: { FAKE_KEY: 'ANTHROPIC_API_KEY' } })
  await t.send('你好')
  await t.until(() => t.view().phase === 'closed', 'stopped')
  assert.equal(t.view().outbox[0].state, 'failed')
  assert.equal(t.view().outbox[0].reason, WHY.billing)
})

test('commands: unknown and terminal ones are not sent; results are shown once', async () => {
  const t = await setup()
  for (const text of ['/nope', '/clear', '/reset', '/config', '/permissions', '/']) await assert.rejects(t.send(text), /沒有這個指令/, text)
  assert.equal(t.spawns().length, 0)
  await t.send('/context')
  await t.until(() => t.view().outbox.at(-1).state === 'done')
  await t.send('/compact 保留重點')
  await t.until(() => t.view().outbox.at(-1).state === 'done')
  assert.equal(t.view().notes.filter(n => n.kind === 'result').length, 1) // the resent one is dropped by its uuid
  assert.deepEqual(t.view().commands.map(c => c.name), ['code-review', 'pdf', 'deploy'])
  await t.send('/ship now') // by its other name
  await t.send('/usr/local/bin 是什麼') // a path, not a command
  const models = await t.send('/model')
  assert.deepEqual(models.models.map(m => m.value), ['default', 'haiku', 'sonnet'])
  await assert.rejects(t.control.setModel(t.id, { model: 'gpt' }), /沒有這個模型/)
  await t.control.setModel(t.id, { model: 'haiku' })
  assert.ok(t.view().notes.some(n => n.text === '換成 Haiku'))
})

test('messages: format and length limits', async () => {
  const t = await setup()
  for (const body of [{}, { uuid: 'x', text: 'a' }, { uuid: crypto.randomUUID(), text: '  ' }, { uuid: crypto.randomUUID(), text: 'a'.repeat(100001) },
    { uuid: crypto.randomUUID(), text: 'a', to: 5 }]) await assert.rejects(t.control.send(t.id, body), error => error.status === 400)
  await assert.rejects(t.send('給 subagent', { to: 'a123' }), /不在進行中/)
  assert.equal(t.spawns().length, 0)
})

test('idle sessions are ended by closing stdin, but not with a background subagent', async () => {
  const t = await setup({ idleMs: 300 })
  await t.send('背景')
  await t.until(() => t.view().outbox[0].state === 'done')
  await sleep(700)
  assert.equal(t.view().phase, 'busy')
  await t.until(() => t.view().phase === 'closed', 'released')
  await t.until(() => t.lines().some(l => l.end))
  await t.send('再來') // taken over again
  await t.until(() => t.view().outbox.at(-1).state === 'done')
  assert.equal(t.spawns().length, 2)
})

test('claude is found as an exe, or behind the npm shim', () => {
  const at = path.resolve('/bin')
  const exe = path.join(at, 'claude.exe'), cmd = path.join(at, 'claude.cmd'), js = path.join(at, 'node_modules', 'x', 'cli.js')
  const find = files => findClaude({ env: { PATH: at }, home: path.resolve('/nobody'), win: true, exists: f => files.includes(f), read: () => '"%_prog%"  "%dp0%\\node_modules\\x\\cli.js" %*' })
  assert.deepEqual(find([exe, cmd]), { command: exe, args: [] })
  assert.equal(shimTarget('"%dp0%\\node_modules\\x\\bin\\claude.exe"   %*'), 'node_modules\\x\\bin\\claude.exe')
  if (path.sep === '\\') assert.deepEqual(find([cmd, js]), { command: process.execPath, args: [js] })
  assert.equal(find([]), null)
})

test('an allow right after another answer is refused and its card stays', async () => {
  const t = await setup()
  await t.send('兩張卡片')
  await t.until(() => t.view().cards.length === 2)
  const [first, second] = t.view().cards
  t.control.answer(t.id, { card: first.id, allow: true })
  assert.throws(() => t.control.answer(t.id, { card: second.id, allow: true }), /太快/)
  assert.equal(t.view().cards.length, 1)
  await sleep(350)
  t.control.answer(t.id, { card: second.id, allow: true })
})

test('a card that cannot be shown whole refuses allow', async () => {
  const t = await setup()
  await t.send('超長')
  await t.until(() => t.view().cards.length === 1)
  const card = t.view().cards[0]
  assert.ok(card.blocked)
  assert.throws(() => t.control.answer(t.id, { card: card.id, allow: true }), /不能從這裡允許/)
  t.control.answer(t.id, { card: card.id, allow: false })
})

const users = t => t.lines().filter(l => l.got?.type === 'user').map(l => l.got.message.content)

test('another window that opens while the session is starting gets nothing written to it', async () => {
  const t = await setup({ env: { FAKE_INIT_DELAY: '700' } })
  await t.send('你好')
  await t.until(() => t.spawns().length === 1)
  writeLive(t.claudeDir, process.pid, { sessionId: t.id, status: 'idle' })
  await t.until(() => t.view().outbox[0].state === 'failed', 'failed')
  assert.equal(t.view().outbox[0].reason, WHY.elsewhere)
  assert.deepEqual(users(t), [])
  await t.until(() => !t.view().held, 'handed over')
})

test('the same for a held, idle session and for changing the model', async () => {
  const t = await setup()
  await t.send('一')
  await t.until(() => t.view().outbox[0].state === 'done')
  writeLive(t.claudeDir, process.pid, { sessionId: t.id, status: 'idle' })
  await t.send('二')
  await t.until(() => t.view().outbox[1].state === 'failed', 'failed')
  assert.deepEqual(users(t), ['一'])
  await t.until(() => !t.view().held, 'handed over')
})

test('a finished process is taken off the list of our own', async () => {
  const t = await setup({ idleMs: 200 })
  let ours
  const owners = t.store.owners
  t.store.owners = (id, own) => owners(id, ours = own)
  await t.send('一')
  await t.until(() => t.view().phase === 'closed', 'released')
  assert.equal(ours.size, 0)
})

test('after half an hour with no window, later requests are refused too', async () => {
  const t = await setup({ noWindowMs: 100, env: { FAKE_DELAY: '700' } })
  await t.send('寫檔')
  t.control.windows(0)
  await t.until(() => t.answers().length === 1, 'refused')
  assert.equal(t.answers()[0].response.behavior, 'deny')
  assert.equal(t.view().cards.length, 0)
  t.control.windows(1) // somebody is back: asked again
  await t.send('寫檔')
  await t.until(() => t.view().cards.length === 1, 'card')
})

test('a message sent while the old process is ending waits and is delivered', async () => {
  const t = await setup({ idleMs: 200, env: { FAKE_EXIT_DELAY: '600' } })
  await t.send('一')
  await t.until(() => t.view().phase === 'closing', 'closing')
  await t.send('二')
  await t.until(() => t.view().outbox[1].state === 'done' || t.view().outbox[1].state === 'failed', 'settled')
  assert.equal(t.view().outbox[1].state, 'done')
  assert.equal(t.spawns().length, 2)
})

test('the model you chose stays ticked after the reply names it in full', async () => {
  const t = await setup()
  await t.send('一')
  await t.until(() => t.view().outbox[0].state === 'done')
  assert.equal(t.view().model, 'haiku') // told only the full name
  await t.control.setModel(t.id, { model: 'sonnet' })
  await t.send('二')
  await t.until(() => t.view().outbox[1].state === 'done')
  assert.equal(t.view().model, 'sonnet')
})

test('a failed turn says so every time', async () => {
  const t = await setup()
  await t.send('一') // words have arrived before
  await t.until(() => t.view().outbox[0].state === 'done')
  for (const [i, text] of ['出錯', '再出錯'].entries()) {
    await t.send(text)
    await t.until(() => t.view().outbox[i + 1].state === 'done')
  }
  assert.equal(t.view().notes.filter(n => n.text === '這一輪出錯了，沒有完成').length, 2)
})

test('a process that dies while its children hold the output is over at once', async () => {
  const t = await setup()
  await t.send('死掉')
  await t.until(() => t.view().phase === 'closed', 'closed', 2000)
  assert.equal(t.view().outbox[0].state, 'failed')
})

test('another window opening a held session refuses what was waiting', async () => {
  const t = await setup()
  await t.send('兩張卡片')
  await t.until(() => t.view().cards.length === 2, 'cards')
  const [card] = t.view().cards
  writeLive(t.claudeDir, process.pid, { sessionId: t.id, status: 'idle' })
  await t.control.poll()
  assert.equal(t.view().cards.length, 0)
  assert.throws(() => t.control.answer(t.id, { card: card.id, allow: true }))
  await t.until(() => t.answers().length === 2)
  assert.deepEqual(t.answers().map(a => a.response.behavior), ['deny', 'deny'])
})
