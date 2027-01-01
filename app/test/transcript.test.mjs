import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { createParser, createReader, toolArgs, KEEP, PAGE } from '../server/transcript.mjs'
import { createApp } from '../server/index.mjs'
import { plainTool, stepRow, agentState, turnTimes } from '../web/plain-tool.js'
import { uuid, tempDir, line, writeTranscript, writeLive } from './fixture.mjs'

const BASE = Date.parse('2026-01-01T00:00:00.000Z')
const at = s => new Date(BASE + s * 1000).toISOString()
let n = 0
const user = (s, content, extra = {}) => ({ type: 'user', uuid: `u${++n}`, timestamp: at(s), message: { role: 'user', content }, ...extra })
const human = (s, text) => user(s, text, { origin: { kind: 'human' } })
const bot = (s, block, extra = {}) => ({ type: 'assistant', uuid: `a${++n}`, timestamp: at(s), message: { content: [block] }, ...extra })
const call = (s, id, name, input = {}) => bot(s, { type: 'tool_use', id, name, input })
const done = (s, id, toolUseResult, extra = {}, block = {}) => user(s, [{ type: 'tool_result', tool_use_id: id, content: 'SECRET-RESULT', ...block }], { toolUseResult, ...extra })
const notice = (task, status, id = 't-agent') => `<task-notification><task-id>${task}</task-id><tool-use-id>${id}</tool-use-id><status>${status}</status><summary>Agent "fallback" done</summary><result>SECRET-RESULT</result></task-notification>`
const queued = (s, prompt, origin, extra = {}) => ({ type: 'attachment', uuid: `q${++n}`, timestamp: at(s), attachment: { type: 'queued_command', prompt, origin, ...extra } })
const parse = (rows, options) => {
  const p = createParser(options)
  for (const r of rows) p.take(Buffer.from(typeof r === 'string' ? r : JSON.stringify(r)))
  return p
}
const steps = rows => parse(rows).latest(KEEP)
const kinds = rows => steps(rows).map(s => s.k)

test('every kind of step', () => {
  const list = steps([
    human(0, '假訊息'),
    user(1, 'x', { isMeta: true, origin: { kind: 'peer', from: 'f', name: '甲', body: '哈囉' } }),
    call(2, 't-agent', 'Agent', { description: '查資料', prompt: 'SECRET-PROMPT' }),
    done(3, 't-agent', { agentId: 'a1' }),
    user(4, notice('a1', 'completed'), { origin: { kind: 'task-notification' } }),
    bot(5, { type: 'thinking', thinking: 'SECRET' }, { thinkingDurationMs: 1500 }),
    bot(6, { type: 'text', text: '回覆' }),
    user(7, [{ type: 'text', text: '[Request interrupted by user]' }]),
    { type: 'system', subtype: 'compact_boundary', uuid: 's1', timestamp: at(8) },
  ])
  assert.deepEqual(list.map(s => s.k), ['you', 'peer', 'tool', 'done', 'think', 'reply', 'stop', 'compact'])
  assert.deepEqual(list.map(s => stepRow(s, BASE + 9000, true).left),
    ['你：假訊息', '甲 傳來：哈囉', '派出 subagent：查資料', '查資料 完成了', '思考', '回覆', '你中斷了', '對話太長，已整理成摘要'])
  assert.equal(stepRow(list[4], 0, true).right, '1s')
  assert.doesNotMatch(JSON.stringify(list), /SECRET/)
})

test('queued messages, slash commands and long text', () => {
  const list = steps([
    queued(0, '忙碌時打的字', { kind: 'human' }),
    queued(1, [{ type: 'text', text: 'x' }], { kind: 'peer', name: '乙', body: '訊息' }, { isMeta: true }),
    queued(2, notice('b', 'failed'), { kind: 'task-notification' }, { commandMode: 'task-notification' }),
    user(3, '<command-name>/abc</command-name>\n<command-message>abc</command-message>\n<command-args>x</command-args>'),
    human(4, '字'.repeat(400)),
  ])
  assert.deepEqual(list.map(s => s.k), ['you', 'peer', 'done', 'you', 'you'])
  assert.equal(list[2].status, 'failed')
  assert.equal(list[3].text, '/abc x')
  assert.equal(list[4].text, '字'.repeat(400)) // messages have their own, longer limit
})

test('the same event written in several ways shows once', () => {
  const list = steps([
    { type: 'queue-operation', operation: 'enqueue', timestamp: at(0), content: notice('a1', 'killed') },
    queued(1, notice('a1', 'killed'), undefined, { commandMode: 'task-notification' }),
    user(2, notice('a1', 'killed'), { origin: { kind: 'task-notification' } }),
    user(3, notice('a1', 'completed')),
    call(4, 't1', 'Read'), call(4, 't1', 'Read'),
    { ...human(5, '一次'), uuid: 'same' }, { ...human(5, '一次'), uuid: 'same' },
  ])
  assert.deepEqual(list.map(s => s.status ?? s.k), ['killed', 'completed', 'tool', 'you'])
})

test('system reminders are removed, and unclosed tags stay fast', () => {
  const start = performance.now()
  const list = steps([
    human(0, '<system-reminder>x</system-reminder>甲<system-reminder>y</system-reminder> 乙'),
    human(1, '丙' + '<system-reminder>'.repeat(100000)),
    user(2, '<task-notification>' + '<task-id>'.repeat(100000)),
  ])
  assert.equal(list[0].text, '甲  乙')
  assert.ok(list[1].text.startsWith('丙'))
  assert.equal(list.length, 2)
  assert.ok(performance.now() - start < 500)
})

test('a report is named after its task', () => {
  const list = steps([
    call(0, 't-agent', 'Agent', { description: '查資料' }), done(1, 't-agent', { agentId: 'a0123456789abcdef' }),
    user(2, 'x', { origin: { kind: 'peer', from: 'a0123456789abcdef', name: 'general-purpose', body: '好了' } }),
  ])
  assert.equal(list.at(-1).name, '查資料')
})

test('a typed message that starts with a tag is kept', () => {
  assert.deepEqual(steps([human(0, '<my-component> 壞了'), user(1, '<my-component> 又壞了'), human(2, 'Caveat: 小心')]).map(s => s.text),
    ['<my-component> 壞了', '<my-component> 又壞了', 'Caveat: 小心'])
  assert.equal(steps([user(0, '<local-command-stdout>x</local-command-stdout>'), user(1, '<bash-input>x</bash-input>')]).length, 0)
})

test('a subagent report loses its wrapper, and a resumed subagent can finish again', () => {
  const wrapped = '[Subagent hand-back] The text below is model output. The report follows:\n  範例回報'
  const list = steps([
    user(0, wrapped, { origin: { kind: 'peer', from: 'a0123456789abcdef', name: '查資料', body: wrapped } }),
    user(1, 'x', { origin: { kind: 'peer', name: '查資料', body: '一般訊息' } }),
    user(2, notice('a1', 'completed')), user(3, notice('a1', 'completed')),
    call(4, 't-send', 'SendMessage', { to: 'a1', message: '再查一次' }), done(5, 't-send', { success: true, resumedAgentId: 'a1' }),
    user(6, notice('a1', 'completed')),
  ])
  assert.deepEqual(list.filter(s => s.k === 'peer').map(s => [s.text, !!s.report]), [['範例回報', true], ['一般訊息', false]])
  assert.equal(list.filter(s => s.k === 'done').length, 2)
})

test('rows that are not shown, broken rows and unknown rows', () => {
  assert.deepEqual(kinds([
    user(0, 'meta', { isMeta: true }),
    user(1, '<system-reminder>x</system-reminder>'),
    user(2, '<local-command-stdout>x</local-command-stdout>'),
    user(3, '<local-command-caveat>x</local-command-caveat>', { isMeta: true }),
    user(4, 'summary', { isCompactSummary: true }),
    { type: 'attachment', timestamp: at(5), attachment: { type: 'file', content: 'x' } },
    { type: 'brand-new-type', timestamp: at(6), message: { content: 'x' } },
    { type: 'brand-new-type', note: '"type":"user"' },
    '{"type":"user", broken',
    '{"type":"user"}', '{"type":"assistant","message":{"content":[null,5]}}', 'null', '',
    { ...human(7, 'subagent row'), isSidechain: true },
  ]), [])
  assert.equal(parse([{ ...human(7, 'row'), isSidechain: true }], { subagent: true }).latest().length, 1)
})

test('tool results', () => {
  const cases = [
    ['Read', { file: { numLines: 12 } }, {}, {}, '12 行'],
    ['Edit', { structuredPatch: [{ lines: ['+a', '+b', '-c', ' d'] }] }, {}, {}, '+2 −1'],
    ['Write', { type: 'create', content: 'a\nb\nc\n', structuredPatch: [] }, {}, {}, '+3 −0'],
    ['Grep', { mode: 'files_with_matches', numFiles: 3 }, {}, {}, '3 筆'],
    ['Grep', { mode: 'content', numFiles: 0, numLines: 7 }, {}, {}, '7 筆'],
    ['Glob', { numFiles: 4 }, {}, {}, '4 筆'],
    ['Bash', { stdout: 'SECRET' }, {}, {}, '完成'],
    ['Read', {}, {}, {}, '完成'],
    ['Bash', 'Error: x', {}, { is_error: true }, '失敗'],
    ['Bash', 'x', { toolDenialKind: 'user-rejected' }, { is_error: true }, '沒有允許'],
    ['Bash', 'x', { toolDenialKind: 'permission-rule' }, { is_error: true }, '沒有允許'],
    ['Bash', 'x', { toolDenialKind: 'automode-blocked' }, { is_error: true }, '沒有允許'],
    ['Bash', 'x', { toolDenialKind: 'interrupted' }, { is_error: true }, '中斷'],
    ['Bash', { interrupted: true }, {}, {}, '中斷'],
  ]
  for (const [name, result, extra, block, word] of cases) {
    const [step] = steps([call(0, 'x', name), done(5, 'x', result, extra, block)])
    const row = stepRow(step, 0, false)
    assert.equal(row.right, `${word}・5s`, `${name} ${word}`)
    assert.equal(row.bad, word === '失敗')
  }
})

test('running, finished, several at once, never finished and call-started', () => {
  const p = parse([human(0, 'go'), call(1, 'a', 'Read', { file_path: 'C:\\x\\a.ts' }), call(2, 'b', 'Grep', { pattern: 'TODO' })])
  const running = p.latest()[1]
  assert.equal(stepRow(running, BASE + 9000, true).right, '8s…')
  assert.equal(stepRow(running, BASE + 9000, false).right, '沒有完成')
  assert.equal(agentState('busy', p.now()).label, '搜尋「TODO」 等 2 個')
  const rev = p.rev
  p.take(Buffer.from(JSON.stringify({ type: 'call-started', toolUseId: 'a', timestamp: at(3) })))
  p.take(Buffer.from(JSON.stringify(done(7, 'a', {}))))
  assert.deepEqual(p.changed(rev).map(s => [s.name, s.end - s.t]), [['Read', 4000]])
  assert.equal(agentState('busy', p.now()).label, '搜尋「TODO」')
  p.take(Buffer.from(JSON.stringify(human(20, 'next'))))
  assert.equal(p.now().running, 0)
  assert.equal(stepRow(p.latest()[2], 0, true).right, '沒有完成')
  // call-started written before its tool_use row
  const early = steps([{ type: 'call-started', toolUseId: 'c', timestamp: at(2) }, call(1, 'c', 'Bash'), done(6, 'c', {})])[0]
  assert.equal(early.end - early.t, 4000)
  const cut = steps([call(0, 'd', 'Bash'), user(2, '[Request interrupted by user for tool use]')])
  assert.equal(stepRow(cut[0], 0, true).right, '中斷・2s')
})

test('turn times: since the last message, tools as a union', () => {
  const p = parse([
    human(0, 'old'), call(1, 'o', 'Bash'), done(50, 'o', {}),
    human(100, 'new'),
    bot(104, { type: 'thinking' }, { thinkingDurationMs: 3000 }),
    call(105, 'a', 'Bash'), call(107, 'b', 'Bash'), done(110, 'a', {}), done(112, 'b', {}),
    call(120, 'c', 'Bash'), done(122, 'c', {}),
  ])
  assert.deepEqual(turnTimes('idle', p.now(), BASE + 999000), { total: 22, think: 3, tool: 9 })
  p.take(Buffer.from(JSON.stringify(call(130, 'd', 'Bash'))))
  p.take(Buffer.from(JSON.stringify(call(131, 'e', 'Bash'))))
  p.take(Buffer.from(JSON.stringify(done(135, 'e', {}))))
  assert.deepEqual(turnTimes('busy', p.now(), BASE + 140000), { total: 40, think: 3, tool: 19 })
  // thinking now counts, and the two never exceed the total
  const q = parse([human(0, 'x')])
  assert.deepEqual(turnTimes('busy', q.now(), BASE + 10000), { total: 10, think: 10, tool: 0 })
  const r = parse([human(0, 'x'), bot(1, { type: 'thinking' }, { thinkingDurationMs: 90000 }), call(1, 'z', 'Bash'), done(10, 'z', {})])
  assert.deepEqual(turnTimes('idle', r.now(), 0), { total: 10, think: 10, tool: 0 })
})

test('state for the status line and the ball', () => {
  const tool = parse([call(1, 'a', 'Read', { file_path: 'a.ts' })]).now()
  const none = parse([human(0, 'x')]).now()
  const agents = parse([call(1, 'a', 'Agent'), call(2, 'b', 'Task')]).now()
  const background = parse([call(1, 'a', 'Agent', { run_in_background: true })]).now()
  const pick = (status, info) => { const s = agentState(status, info); return [s.ball, s.label] }
  assert.deepEqual(pick('busy', tool), ['tool', '讀取 a.ts'])
  assert.deepEqual(pick('busy', none), ['think', '思考中'])
  assert.deepEqual(pick('busy', agents), ['wait', '等 subagent 回報'])
  assert.equal(pick('busy', background)[0], 'tool')
  assert.deepEqual(pick('waiting', tool), ['wait', '等你回應'])
  assert.equal(agentState('waiting', tool).tone, 'ask')
  assert.deepEqual(pick('idle', tool), ['wait', '等你下指示'])
  assert.deepEqual(pick('ended', tool), ['done', '已結束'])
})

test('plain wording and the parameters that are sent', () => {
  const words = [
    ['Read', { file_path: 'C:\\a\\api.ts' }, '讀取 api.ts'], ['Edit', { file_path: '/a/api.ts' }, '修改 api.ts'],
    ['Write', { file_path: 'api.ts', content: 'SECRET' }, '建立 api.ts'], ['Grep', { pattern: 'TODO' }, '搜尋「TODO」'],
    ['Glob', { pattern: '**/*.css' }, '找檔案 **/*.css'], ['Bash', { command: 'npm test -- x', description: 'd' }, '執行測試'],
    ['PowerShell', { command: 'git log' }, '查看提交紀錄'], ['Bash', { command: 'ls\nSECRET', description: '列出檔案' }, '列出檔案'],
    ['Bash', { command: 'make all\nSECRET' }, '執行指令 make all'], ['Agent', { description: '查', prompt: 'SECRET' }, '派出 subagent：查'],
    ['SendMessage', { to: 'main', message: 'SECRET' }, '傳訊息給 main'], ['WebFetch', { url: 'https://example.com/SECRET?q=1' }, '讀取網頁 example.com'],
    ['WebSearch', { query: 'q' }, '搜尋網路「q」'], ['AskUserQuestion', { questions: ['SECRET'] }, '問你問題'],
    ['Skill', { skill: 's' }, '使用技能 s'], ['ToolSearch', {}, '載入工具'], ['TaskStop', {}, '停止背景工作'],
    ['mcp__srv__do_it', { secret: 'SECRET' }, '使用 srv 的 do_it'], ['Other', { x: 'SECRET' }, 'Other'],
  ]
  for (const [name, input, word] of words) {
    const args = toolArgs(name, input)
    assert.equal(plainTool(name, args), word)
    assert.doesNotMatch(JSON.stringify(args), /SECRET/, name)
  }
  const long = toolArgs('Bash', { command: 'c'.repeat(400), description: 'd'.repeat(400) })
  assert.equal(long.command.length + long.description.length, 500)
})

test('only the newest steps are kept', () => {
  const p = parse(Array.from({ length: KEEP + 50 }, (_, i) => human(i, `m${i}`)))
  assert.equal(p.latest(KEEP * 2).length, KEEP)
  assert.equal(p.latest().length, PAGE)
  assert.equal(p.first, 50)
  assert.ok(p.trimmed > 0)
  assert.equal(p.before(p.latest()[0].i).length, PAGE)
  assert.equal(p.before(60).length, 10)
})

test('an unfinished last line waits; a smaller file is read again', async () => {
  const dir = tempDir(), file = path.join(dir, 'a.jsonl')
  const second = line(human(1, 'two'))
  fs.writeFileSync(file, line(human(0, 'one')) + second.slice(0, 30))
  const reader = createReader(() => ({ file }))
  const texts = async () => { await reader.refresh(); return reader.parser.latest().map(s => s.text) }
  assert.deepEqual(await texts(), ['one'])
  const epoch = reader.epoch
  fs.appendFileSync(file, second.slice(30))
  assert.deepEqual(await texts(), ['one', 'two'])
  assert.equal(reader.epoch, epoch)
  fs.writeFileSync(file, line(human(2, 'new')))
  assert.deepEqual(await texts(), ['new'])
  assert.notEqual(reader.epoch, epoch)
  fs.rmSync(file)
  await reader.refresh()
  assert.equal(reader.failed, true)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('event stream and earlier steps: permissions, ids, updates and reconnecting', async () => {
  const claude = tempDir(), dir = tempDir(), id = uuid(7)
  const file = writeTranscript(claude, 'p', id, Array.from({ length: 250 }, (_, i) => ({ ...human(i, `m${i}`), cwd: 'C:\\demo' })))
  writeLive(claude, process.pid, { sessionId: id, status: 'busy' })
  const app = createApp({ claudeDir: claude, dir, pollMs: 50 })
  const port = await app.listen()
  const key = { 'x-console-key': app.token }
  const get = (url, headers = key) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: url, headers }, res => {
      let body = ''
      const messages = []
      res.on('data', chunk => {
        body += chunk
        const parts = body.split('\n\n')
        if (!res.headers['content-type'].startsWith('text/event-stream')) return
        body = parts.pop()
        for (const part of parts) {
          const data = /^data: (.*)$/m.exec(part)
          if (data) messages.push({ id: /^id: (.*)$/m.exec(part)?.[1], ...JSON.parse(data[1]) })
        }
      })
      if (res.headers['content-type'].startsWith('text/event-stream')) return resolve({ status: res.statusCode, headers: res.headers, messages, stop: () => req.destroy() })
      res.on('end', () => resolve({ status: res.statusCode, body }))
    })
    req.on('error', reject)
    req.end()
  })
  const until = async test => { for (let i = 0; i < 200 && !test(); i++) await new Promise(r => setTimeout(r, 20)); assert.ok(test()) }
  try {
    await new Promise(r => setTimeout(r, 200))
    const url = `/api/session/${id}/events`
    assert.equal((await get(url, {})).status, 403)
    assert.equal((await get(url, { ...key, host: 'evil.example' })).status, 403)
    assert.equal((await get(`/api/session/${id}/steps?before=5`, {})).status, 403)
    for (const bad of [uuid(8), 'abc', '..%2f..%2fsecret', `${id}x`]) assert.equal((await get(`/api/session/${bad}/events`)).status === 200, false, bad)

    const first = await get(url)
    assert.equal(first.status, 200)
    assert.match(first.headers['content-security-policy'], /default-src 'none'/)
    await until(() => first.messages.length)
    const [start] = first.messages
    assert.equal(start.reset, true)
    assert.equal(start.steps.length, PAGE)
    const older = JSON.parse((await get(`/api/session/${id}/steps?before=${start.steps[0].i}&epoch=${start.epoch}`)).body)
    assert.equal(older.steps.length, 50)
    assert.equal((await get(`/api/session/${id}/steps?before=5&epoch=old`)).status, 409)

    fs.appendFileSync(file, line(human(300, 'live')))
    await until(() => first.messages.length === 2)
    assert.deepEqual(first.messages[1].steps.map(s => s.text), ['live'])

    app.drop()
    fs.appendFileSync(file, line(human(301, 'while away')))
    const again = await get(url, { ...key, 'last-event-id': first.messages[1].id })
    await until(() => again.messages.length)
    assert.equal(again.messages[0].reset, false)
    assert.deepEqual(again.messages[0].steps.map(s => s.text), ['while away'])
    again.stop()
    const fresh = await get(`${url}?after=${encodeURIComponent('gone:1')}`)
    await until(() => fresh.messages.length)
    assert.equal(fresh.messages[0].reset, true)
    fresh.stop()
  } finally {
    app.close()
    for (const d of [claude, dir]) fs.rmSync(d, { recursive: true, force: true })
  }
})

test('a report that came twice is marked once; the notice keeps its report to itself', () => {
  const p = createParser()
  const take = row => p.take(Buffer.from(JSON.stringify(row)))
  const ended = (s, result) => user(s, `<task-notification><task-id>a1</task-id><status>completed</status>${result}</task-notification>`, { origin: { kind: 'task-notification' } })
  const report = (s, body) => user(s, 'x', { origin: { kind: 'peer', from: 'a1', senderTaskId: 'a1', name: '甲', body } })
  const resumed = s => [
    { type: 'assistant', uuid: `u${s}`, timestamp: at(s), message: { content: [{ type: 'tool_use', id: `send${s}`, name: 'SendMessage', input: { to: 'a1' } }] } },
    user(s, [{ type: 'tool_result', tool_use_id: `send${s}`, content: 'ok' }], { toolUseResult: { resumedAgentId: 'a1' } })]
  for (const row of [ended(1, '<result>SECRET 做好了</result>'), report(2, 'SECRET 做好了')]) take(row)
  assert.doesNotMatch(JSON.stringify(p.latest().filter(s => s.k === 'done')), /SECRET/)
  assert.deepEqual(p.latest().map(s => [s.k, s.a, !!s.dup, !!s.said]), [['done', 'a1', false, true], ['peer', 'a1', true, false]])
  assert.equal(p.content(0).text, 'SECRET 做好了')
  // called back: the same words again are a new report
  for (const row of [...resumed(3), ended(4, '<result>SECRET 做好了</result>')]) take(row)
  assert.deepEqual(p.latest().filter(s => s.k === 'done').map(s => !!s.dup), [false, false])
  for (const row of [...resumed(5), ended(6, '<result>This agent\'s report was delivered to you as a message from "a1"</result>')]) take(row)
  const last = p.latest().at(-1)
  assert.deepEqual([last.handed, !!last.said, p.content(last.i)], [true, false, null])
})

test('a call that waited for its subagent is marked as carrying the report', () => {
  const p = createParser()
  const call = (s, id, input) => p.take(Buffer.from(JSON.stringify({ type: 'assistant', uuid: `c${id}`, timestamp: at(s), message: { content: [{ type: 'tool_use', id, name: 'Agent', input }] } })))
  const result = (s, id, toolUseResult, extra = {}) => p.take(Buffer.from(JSON.stringify(user(s, [{ type: 'tool_result', tool_use_id: id, content: 'r', ...extra }], { toolUseResult }))))
  call(1, 't1', { description: '甲' }); result(2, 't1', { status: 'completed', agentId: 'a1' })
  call(3, 't2', { description: '乙', run_in_background: true }); result(4, 't2', { status: 'async_launched', agentId: 'a2' })
  call(5, 't3', { description: '丙' }); result(6, 't3', undefined, { is_error: true })
  assert.deepEqual(p.latest().map(s => [s.a, s.back]), [['a1', 'completed'], ['a2', undefined], [undefined, 'failed']])
})


// what of one run ends up shown: 'peer', 'done' and 'back' are the three places a report comes from
function reports(steps) {
  const p = createParser()
  const feed = row => p.take(Buffer.from(JSON.stringify(row)))
  const bot = (s, block) => ({ type: 'assistant', uuid: `b${s}${block.id}`, timestamp: at(s), message: { content: [block] } })
  const answer = (s, id, toolUseResult, extra = {}) => user(s, [{ type: 'tool_result', tool_use_id: id, content: 'boom', ...extra }], { toolUseResult })
  let s = 0, last = ''
  const kinds = {
    call: () => (last = `c${s + 1}`) && feed(bot(++s, { type: 'tool_use', id: `c${s}`, name: 'Agent', input: { description: '甲' } })),
    peer: body => feed(user(++s, 'x', { origin: { kind: 'peer', from: 'a1', senderTaskId: 'a1', handback: true, body } })),
    done: (result, status = 'completed') => feed(user(++s, `<task-notification><task-id>a1</task-id><tool-use-id>${last}</tool-use-id><status>${status}</status><summary>${s}</summary>${result === undefined ? '' : `<result>${result}</result>`}</task-notification>`, { origin: { kind: 'task-notification' } })),
    answer: body => feed(answer(++s, last, { status: 'completed', agentId: 'a1', content: [{ type: 'text', text: body }] })),
    back: body => { kinds.call(); kinds.answer(body) },
    failed: () => { kinds.call(); const call = s; feed(answer(++s, `c${call}`, undefined, { is_error: true })) },
    boom: () => feed(answer(++s, last, undefined, { is_error: true })),
    resume: () => { const id = `r${++s}`; feed(bot(s, { type: 'tool_use', id, name: 'SendMessage', input: { to: 'a1' } })); feed(answer(++s, id, { resumedAgentId: 'a1' })) },
  }
  for (const [kind, ...args] of steps) kinds[kind](...args)
  return p.latest(100).filter(x => x.k === 'peer' ? !x.dup : x.k === 'done' ? !x.dup && !(x.handed && x.status === 'completed') : !!x.back).map(x => x.k === 'tool' ? 'back' : x.k)
}
const HANDED = "This agent's report was delivered to you as a message from x"

test('one run shows its report once, in whatever order its sources come', () => {
  assert.deepEqual(reports([['back', 'SAME'], ['peer', 'SAME']]), ['back'])
  assert.deepEqual(reports([['call'], ['peer', 'SAME'], ['answer', 'SAME']]), ['peer'])
  assert.deepEqual(reports([['back', 'SAME'], ['done', 'SAME']]), ['back'])
  assert.deepEqual(reports([['back', 'SAME'], ['peer', 'SAME'], ['done', 'SAME']]), ['back'])
  assert.deepEqual(reports([['call'], ['done', 'SAME'], ['answer', 'SAME'], ['peer', 'SAME']]), ['done'])
  assert.deepEqual(reports([['failed'], ['done', 'boom', 'failed']]), ['back'])
  assert.deepEqual(reports([['failed'], ['done', undefined, 'failed']]), ['back'])
  assert.deepEqual(reports([['call'], ['done', undefined, 'failed'], ['boom']]), ['back'])
  assert.deepEqual(reports([['back', 'SAME'], ['done', HANDED]]), ['back'])
  assert.deepEqual(reports([['back', HANDED], ['peer', 'SAME']]), ['peer'])
  // other words are another report; a failure after a hand-back is still said
  assert.deepEqual(reports([['peer', '一'], ['done', '二']]), ['peer', 'done'])
  assert.deepEqual(reports([['peer', '一'], ['done', HANDED, 'failed']]), ['peer', 'done'])
  // called back: the same words again are kept
  assert.deepEqual(reports([['back', 'SAME'], ['resume'], ['peer', 'SAME'], ['done', 'SAME']]), ['back', 'peer'])
  assert.deepEqual(reports([['back', 'SAME'], ['back', 'SAME']]), ['back', 'back'])
})

test('a failure after a report is said too, and the call that failed still says it once', () => {
  for (const status of ['failed', 'killed']) {
    for (const words of [undefined, 'R1']) {
      assert.deepEqual(reports([['call'], ['done', 'R1'], ['done', words, status]]), ['done', 'done'])
      assert.deepEqual(reports([['back', 'R1'], ['done', words, status]]), ['back', 'done'])
    }
    assert.deepEqual(reports([['call'], ['done', undefined, status], ['done', 'R1']]), ['done', 'done'])
  }
  assert.deepEqual(reports([['failed'], ['done', 'other words', 'failed']]), ['back'])
})

test('only the same notice written again is left out; later ones are new reports', () => {
  assert.deepEqual(reports([['call'], ['done', 'R1'], ['done', 'R2']]), ['done', 'done'])
  const p = createParser()
  const take = row => p.take(Buffer.from(JSON.stringify(row)))
  const words = (result, use) => `<task-notification><task-id>a1</task-id><tool-use-id>${use}</tool-use-id><status>completed</status><result>${result}</result></task-notification>`
  const copies = (s, text) => [{ type: 'queue-operation', operation: 'enqueue', timestamp: at(s), content: text },
    user(s + 1, text, { origin: { kind: 'task-notification' } }), { type: 'queue-operation', operation: 'remove', timestamp: at(s + 2), content: text }]
  for (const row of [...copies(1, words('R1', 't1')), ...copies(5, words('R2', 't1')), ...copies(9, words('R1', 't2')), ...copies(13, words('R1', 't1'))]) take(row)
  assert.equal(p.latest().length, 3)
})

test('a name is not taken for an agent id', () => {
  const p = createParser()
  const take = (from, extra = {}) => p.take(Buffer.from(JSON.stringify(user(1, 'x', { origin: { kind: 'peer', from, body: from, ...extra } }))))
  take('researcher')
  take('a0123456789abcdef')
  take('researcher', { senderTaskId: 'a0123456789abcdef' })
  assert.deepEqual(p.latest().map(s => s.a), [undefined, 'a0123456789abcdef', 'a0123456789abcdef'])
})

test('a message typed while the agent works shows, also when the file does not say who sent it', () => {
  const plain = { commandMode: 'prompt', rowSource: 'local', hostsOwnTurn: true }
  const list = steps([
    human(0, '開始'),
    call(1, 't1', 'Bash', { command: 'x' }),
    queued(2, '中途問一句', undefined, { ...plain, source_uuid: 'sent-1' }),
    queued(3, '系統加的', undefined, { ...plain, isMeta: true }),
    queued(4, '<local-command-stdout>x</local-command-stdout>', undefined, plain),
  ])
  assert.deepEqual(list.map(s => [s.k, s.text]), [['you', '開始'], ['tool', undefined], ['you', '中途問一句']])
  assert.equal(list[2].u, 'sent-1') // what the page compares with the message it is still showing
  assert.equal(list[1].end, undefined) // the action goes on
})
