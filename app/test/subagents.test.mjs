// Subagents: what became of each, their logs, which ones are shown, and the endpoints.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { createTracker } from '../server/subagents.mjs'
import { createParser } from '../server/transcript.mjs'
import { createStore } from '../server/sessions.mjs'
import { createApp } from '../server/index.mjs'
import { order, tally, newMemory, follow, choose, swap, pin, exchange, append, dropAction, lampOf, LAMP_WORD, changedPlaces, others, statusOf, modelName } from '../web/subagent-pick.js'
import { buildEntries, groupTurns } from '../web/log-groups.js'
import { stepRow } from '../web/plain-tool.js'
import { uuid, tempDir, line, writeTranscript, writeLive } from './fixture.mjs'

const BASE = Date.parse('2026-01-01T00:00:00.000Z')
const at = s => new Date(BASE + s * 1000).toISOString()
let n = 0
const user = (s, content, extra = {}) => ({ type: 'user', uuid: `u${++n}`, timestamp: at(s), message: { role: 'user', content }, ...extra })
const bot = (s, block, extra = {}) => ({ type: 'assistant', uuid: `a${++n}`, timestamp: at(s), message: { content: [block] }, ...extra })
const call = (s, id, name, input = {}) => bot(s, { type: 'tool_use', id, name, input })
const done = (s, id, toolUseResult = {}, extra = {}, block = {}) => user(s, [{ type: 'tool_result', tool_use_id: id, content: 'SECRET-RESULT', ...block }], { toolUseResult, ...extra })
const dispatch = (s, id, extra = {}) => [call(s, `c-${id}`, 'Agent', { description: id, prompt: 'SECRET-PROMPT', ...extra }),
  ...(extra.run_in_background === false ? [] : [done(s + 1, `c-${id}`, { status: 'async_launched', agentId: id })])]
const notice = (s, id, status, extra = '') => ({ type: 'queue-operation', operation: 'enqueue', timestamp: at(s), content: `<task-notification><task-id>${id}</task-id><status>${status}</status><summary>${extra}</summary></task-notification>` })
const resume = (s, id) => [call(s, `r-${s}`, 'SendMessage', { to: id, message: 'more' }), done(s, `r-${s}`, { success: true, resumedAgentId: id })]
const task = (s, text = '假任務') => user(s, text, { isSidechain: true })
const more = (s, text) => user(s, `The coordinator sent a message while you were working:\n${text}\n\nAddress this before completing your current task.`, { isMeta: true, isSidechain: true, origin: { kind: 'coordinator' } })
const side = rows => rows.map(r => ({ ...r, isSidechain: true }))

function folder(claude, id) {
  const dir = path.join(claude, 'projects', 'p', id, 'subagents')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}
function agent(dir, id, rows, meta = {}) {
  fs.writeFileSync(path.join(dir, `agent-${id}.meta.json`), JSON.stringify({ agentType: 'general-purpose', description: `任務 ${id}`, toolUseId: `c-${id}`, ...meta }))
  fs.writeFileSync(path.join(dir, `agent-${id}.jsonl`), side(rows).map(line).join(''))
}
const temps = []
const temp = () => { const d = tempDir(); temps.push(d); return d }
test.after(() => { for (const d of temps) fs.rmSync(d, { recursive: true, force: true }) })

async function states(mainRows, agents, live = true) {
  const claude = temp(), id = uuid(1), main = writeTranscript(claude, 'p', id, mainRows), dir = folder(claude, id)
  for (const [aid, rows, meta] of agents) agent(dir, aid, rows, meta)
  const tracker = createTracker({ id, locate: () => main, live: () => live })
  await tracker.refresh()
  return { tracker, main, dir, by: Object.fromEntries(tracker.list.map(a => [a.id, a])) }
}

test('every row of the state table', async () => {
  const own = [task(0), bot(5, { type: 'text', text: 'x' })]
  const handback = { type: 'user', uuid: 'hb', timestamp: at(9), message: { content: 'x' }, origin: { kind: 'peer', from: 'peer', handback: true, handbackToolUseId: 'h1' } }
  const { by } = await states([
    ...['run', 'meta', 'note', 'back', 'bad', 'api', 'stop', 'task', 'queue'].flatMap(a => dispatch(1, a)),
    ...dispatch(1, 'fg', { run_in_background: false }), done(12, 'c-fg', { status: 'completed', agentId: 'fg' }),
    ...dispatch(1, 'fgx', { run_in_background: false }), done(13, 'c-fgx', 'Error', { toolDenialKind: 'interrupted' }, { is_error: true }),
    notice(10, 'note', 'completed'), notice(11, 'bad', 'failed'), notice(12, 'stop', 'killed'), handback,
    call(14, 'ts', 'TaskStop', { task_id: 'task' }), done(14, 'ts', { task_id: 'task', message: 'Successfully stopped task' }),
    { type: 'queue-operation', operation: 'remove', timestamp: at(15), stoppedTaskId: 'queue' },
  ], [
    ['run', own], ['meta', own, { finished: true }], ['note', own], ['peer', own], ['back', own], ['bad', own],
    ['api', [...own, bot(6, { type: 'text', text: 'API Error' }, { isApiErrorMessage: true })]],
    ['stop', own], ['task', own], ['queue', own], ['fg', own], ['fgx', own],
  ])
  assert.deepEqual(Object.fromEntries(Object.entries(by).map(([k, v]) => [k, v.state])), {
    run: 'running', meta: 'done', note: 'done', peer: 'done', back: 'running', bad: 'failed', api: 'failed',
    stop: 'killed', task: 'killed', queue: 'killed', fg: 'done', fgx: 'killed',
  })
  // the end is the signal's time, or the last row's when the signal has none
  assert.equal(by.note.end, BASE + 10000)
  assert.equal(by.meta.end, BASE + 5000)
  assert.equal(by.run.since, BASE)
  const over = await states([...dispatch(1, 'run')], [['run', own]], false)
  assert.equal(over.by.run.state, 'unfinished')
  assert.equal(over.by.run.end, BASE + 5000)
  assert.equal(over.tracker.running, 0)
})

test('called back and finished again; a late copy of the old report changes nothing', async () => {
  const first = notice(10, 'a', 'completed', 'one')
  const s = await states([...dispatch(1, 'a'), first], [['a', [task(0), bot(5, { type: 'text', text: 'x' })], { finished: true }]])
  assert.equal(s.by.a.state, 'done')
  const next = async rows => {
    fs.appendFileSync(s.main, rows.map(line).join(''))
    await s.tracker.refresh()
    return s.tracker.list[0]
  }
  let a = await next(resume(20, 'a'))
  assert.deepEqual([a.state, a.since, s.tracker.running], ['running', BASE + 20000, 1])
  a = await next([{ type: 'attachment', uuid: 'late', timestamp: at(25), attachment: { type: 'queued_command', prompt: first.content } }])
  assert.equal(a.state, 'running')
  a = await next([notice(30, 'a', 'completed', 'two')])
  assert.deepEqual([a.state, a.since, a.end], ['done', BASE + 20000, BASE + 30000]) // only the latest run counts
})

test('a subagent of a subagent: its signals are in the parent\'s file', async () => {
  const s = await states(dispatch(1, 'up'), [
    ['up', [task(0), ...dispatch(2, 'kid'), notice(8, 'kid', 'completed')]],
    ['kid', [task(3)], { parentAgentId: 'up' }],
    ['lost', [task(3)], { parentAgentId: 'nobody' }],
  ])
  assert.equal(s.by.kid.state, 'done')
  assert.equal(s.by.kid.parent, 'up')
  assert.equal(s.by.lost.parent, '')
  assert.equal(s.by.up.state, 'running')
})

test('the count in the session list is the same as in the subagent column', async () => {
  const claude = temp(), id = uuid(1)
  writeTranscript(claude, 'p', id, [user(0, 'x', { cwd: 'C:\\demo' }), ...dispatch(1, 'a'), ...dispatch(1, 'b'), notice(9, 'b', 'completed')])
  writeLive(claude, process.pid, { sessionId: id, status: 'busy' })
  const dir = folder(claude, id)
  agent(dir, 'a', [task(2)])
  agent(dir, 'b', [task(2)]) // meta.finished not written yet
  const store = createStore({ claudeDir: claude, lookup: async () => new Map() })
  await store.refresh()
  assert.equal(store.snapshot().sessions[0].subagents, 1)
  assert.equal(store.tracker(id).running, 1)
})

test('turns, the report and follow-ups in a subagent\'s log', () => {
  const p = createParser({ subagent: true })
  const take = rows => side(rows).forEach(r => p.take(Buffer.from(JSON.stringify(r))))
  take([task(0, '第一件'), bot(1, { type: 'thinking' }, { thinkingDurationMs: 2000 }), call(2, 't1', 'Bash', { command: 'echo SECRET-ARG\nsecond' }), done(4, 't1'),
    call(5, 'hb', 'SubagentHandback', { message: '做完了' }), done(5, 'hb')])
  let steps = p.latest()
  assert.deepEqual(steps.map(s => s.k), ['you', 'think', 'tool', 'reply'])
  assert.equal(stepRow(steps[3], 0, false).message.who, '回報：')
  assert.equal(p.now().running, 0)
  // one task only: no first level of folding
  const flat = buildEntries(groupTurns(steps), { flat: true, isOpen: () => false, isRunOpen: () => false })
  assert.deepEqual(flat.map(e => e.type), ['msg', 'step', 'msg', 'foot'])

  take([more(100, '第二件'), call(101, 't2', 'Read', { file_path: 'a' }), done(104, 't2')])
  steps = p.latest()
  assert.equal(steps.filter(s => s.k === 'you').map(s => s.text).join('|'), '第一件|第二件')
  assert.equal(groupTurns(steps).length, 2)
  const run = p.now(BASE + 100000)
  assert.deepEqual([run.start, run.think, run.closed], [BASE + 100000, 0, 3000])
  assert.doesNotMatch(JSON.stringify(steps), /SECRET-RESULT/)
})

const item = (id, state, since, end = 0) => ({ id, state, since, end })

test('chooser order, tally words and status words', () => {
  const list = [item('old', 'done', 1, 5), item('late', 'tool', 9), item('new', 'failed', 2, 8), item('early', 'think', 3), item('gone', 'unfinished', 1, 6)]
  assert.deepEqual(order(list).map(a => a.id), ['early', 'late', 'new', 'gone', 'old'])
  assert.equal(tally([], 0), '')
  assert.equal(tally(list, 3), '共 5 個\u3000進行中 2・結束 3・失敗 1・顯示 3/3')
  const many = Array.from({ length: 12 }, (_, i) => item(`a${i}`, i < 8 ? 'think' : 'done', i, i))
  assert.equal(tally(many, 3), '共 12 個\u3000進行中 8・結束 4・顯示 3/3')
  assert.equal(statusOf(item('a', 'wait', 1), null).label, '等 subagent 回報')
  assert.equal(statusOf(item('a', 'tool', 1), { running: 2, since: 4, tool: { name: 'Read', args: { file: 'a.txt' } } }).label, '讀取 a.txt 等 2 個')
  assert.equal(statusOf(item('a', 'killed', 1), null).label, '被停止了')
})

test('the chooser puts failed ones after the running ones; the default choice goes by time', () => {
  const list = [item('bad', 'failed', 1, 2), ...Array.from({ length: 6 }, (_, i) => item(`d${i}`, 'done', 1, 10 + i)), item('run', 'think', 3)]
  assert.deepEqual(order(list).map(a => a.id), ['run', 'bad', 'd5', 'd4', 'd3', 'd2', 'd1', 'd0'])
  const memory = newMemory()
  follow(memory, list)
  assert.deepEqual(memory.shown.map(x => x.id), ['run', 'd5', 'd4'])
})

test('the model is named in plain words', () => {
  const names = { 'claude-sonnet-5-6': 'Sonnet 5.6', 'claude-haiku-4-5-20251001': 'Haiku 4.5', 'claude-opus-5': 'Opus 5', sonnet: 'Sonnet', 'claude-opus-5-6[1m]': 'Opus 5.6', other: 'other', '': '' }
  for (const [id, name] of Object.entries(names)) assert.equal(modelName(id), name)
})

test('waiting for its own subagent is neither thinking nor using a tool', () => {
  for (const [subagent, closed] of [[true, 0], [false, 40000]]) {
    const parser = createParser({ subagent })
    const rows = [task(0), call(1, 'fg', 'Agent', { description: 'x', prompt: 'p' })]
    const take = row => parser.take(Buffer.from(JSON.stringify({ ...row, isSidechain: subagent })))
    rows.forEach(take)
    if (subagent) assert.equal(parser.now(BASE).from, null)
    take(done(41, 'fg'))
    assert.equal(parser.now(BASE).closed, closed)
    if (subagent) assert.equal(parser.now().closed, 0)
  }
})

test('which ones are shown, and which give way', () => {
  const shown = m => m.shown.map(s => s.id)
  const few = newMemory()
  follow(few, [item('a', 'done', 1, 2), item('b', 'tool', 3)])
  assert.deepEqual(shown(few), ['b', 'a'])

  // over three: running first, then the latest ended
  const list = [...Array.from({ length: 5 }, (_, i) => item(`e${i}`, 'done', i, 100 + i)), item('r1', 'think', 50)]
  const m = newMemory()
  follow(m, list)
  assert.deepEqual(shown(m), ['r1', 'e4', 'e3'])

  // a new one takes the place of the one that ended first; one being read stays
  const plain = newMemory()
  follow(plain, list)
  list.push(item('n1', 'think', 200))
  follow(plain, list)
  assert.deepEqual(shown(plain), ['r1', 'e4', 'n1']) // in the same place
  follow(m, list, id => id === 'e3')
  assert.deepEqual(shown(m), ['r1', 'n1', 'e3'])

  // your own choice takes the place of an ended one, and is not swapped out: the next goes to the chooser
  choose(m, list, 'e0')
  assert.deepEqual(shown(m), ['r1', 'n1', 'e0'])
  list.push(item('n2', 'think', 201))
  follow(m, list)
  assert.deepEqual(shown(m), ['r1', 'n1', 'e0'])

  // a gap you made is filled by the next new one, not by an existing one
  choose(m, list, 'n1')
  follow(m, list)
  assert.deepEqual(shown(m), ['r1', 'e0'])
  // called back after it ended: it comes in again
  list[list.findIndex(a => a.id === 'e1')] = item('e1', 'think', 300)
  follow(m, list)
  assert.deepEqual(shown(m), ['r1', 'e0', 'e1'])
  // full: an ended one makes room first, else the oldest choice
  choose(m, list, 'n2')
  assert.deepEqual(shown(m), ['r1', 'n2', 'e1'])
  choose(m, list, 'n1')
  assert.deepEqual(shown(m), ['n1', 'n2', 'e1'])
})

test('swapping and pinning keep every block in its place', () => {
  const shown = m => m.shown.map(s => s.id)
  const list = [...Array.from({ length: 5 }, (_, i) => item(`e${i}`, 'done', i, 100 + i)), item('r1', 'think', 50)].map(a => ({ ...a, name: a.id }))
  const m = newMemory()
  follow(m, list) // r1, e4, e3
  swap(m, 'e4', 'e0')
  assert.deepEqual(shown(m), ['r1', 'e0', 'e3'])
  assert.equal(m.shown[1].by, 'user')
  swap(m, 'gone', 'e1') // nothing to replace
  swap(m, 'r1', 'e3') // already shown
  assert.deepEqual(shown(m), ['r1', 'e0', 'e3'])
  assert.deepEqual(others(m, list).map(a => a.id), ['e4', 'e2', 'e1'])
  assert.deepEqual(others(m, list, ' E2 ').map(a => a.id), ['e2'])

  // a pinned one is left alone, by a new arrival and by the chooser
  pin(m, 'e3')
  list.push(item('n1', 'think', 200))
  follow(m, list)
  assert.deepEqual(shown(m), ['r1', 'e0', 'e3'])
  assert.equal(choose(m, list, 'n1'), true)
  assert.deepEqual(shown(m), ['r1', 'n1', 'e3'])
  pin(m, 'r1')
  pin(m, 'n1')
  assert.equal(choose(m, list, 'e2'), false)
  assert.deepEqual(shown(m), ['r1', 'n1', 'e3'])
  // swapping a pinned one by hand takes the pin off; so does pressing it again
  swap(m, 'n1', 'e2')
  assert.ok(!m.shown[1].pinned)
  pin(m, 'r1')
  assert.ok(!m.shown[0].pinned)
  // pressing a pinned one in the chooser still removes it
  assert.equal(choose(m, list, 'e3'), true)
  assert.deepEqual(shown(m), ['r1', 'e2'])
})

test('dragging: what a drop does, and trading places', () => {
  const shown = m => m.shown.map(s => s.id)
  const list = [...Array.from({ length: 5 }, (_, i) => item(`e${i}`, 'done', i, 100 + i)), item('r1', 'think', 50)]
  const m = newMemory()
  follow(m, list) // r1, e4, e3
  pin(m, 'e3')
  const name = id => ({ from: 'pill', id }), block = id => ({ from: 'block', id })

  // a name that is not on screen
  assert.deepEqual(dropAction(m, name('e0'), { id: 'e4' }), { type: 'replace', id: 'e4' })
  assert.deepEqual(dropAction(m, name('e0'), { id: 'e3' }), { type: 'pinned' })
  assert.equal(dropAction(m, name('e0'), {}), null) // no room
  assert.equal(dropAction(m, name('e0'), null), null)
  // a name on screen and a block do the same, pinned or not
  for (const drag of [name, block]) {
    assert.deepEqual(dropAction(m, drag('r1'), { id: 'e3' }), { type: 'exchange', id: 'e3' })
    assert.deepEqual(dropAction(m, drag('e3'), { id: 'r1' }), { type: 'exchange', id: 'r1' })
    assert.equal(dropAction(m, drag('r1'), { id: 'r1' }), null)
    assert.equal(dropAction(m, drag('r1'), {}), null)
    assert.equal(dropAction(m, drag('r1'), null), null)
  }

  // trading places keeps the pin, who chose it and when
  choose(m, list, 'e4')
  choose(m, list, 'e4') // back, at the end, by you
  const before = Object.fromEntries(m.shown.map(s => [s.id, { ...s }]))
  exchange(m, 'r1', 'e3')
  assert.deepEqual(shown(m), ['e3', 'r1', 'e4'])
  exchange(m, 'e4', 'e3')
  assert.deepEqual(shown(m), ['e4', 'r1', 'e3'])
  for (const s of m.shown) assert.deepEqual(s, before[s.id])
  exchange(m, 'r1', 'gone')
  assert.deepEqual(shown(m), ['e4', 'r1', 'e3'])

  // a gap: added at the end as your own choice, never a fourth and never twice
  choose(m, list, 'r1')
  assert.deepEqual(dropAction(m, name('e0'), {}), { type: 'append' })
  assert.deepEqual(dropAction(m, name('e0'), { id: 'e4' }), { type: 'replace', id: 'e4' }) // still a replacement
  append(m, 'e4')
  append(m, 'e0')
  append(m, 'e1')
  assert.deepEqual(shown(m), ['e4', 'e3', 'e0'])
  assert.equal(m.shown[2].by, 'user')
})

test('the lamp of every state', () => {
  const lamps = { think: 'run', tool: 'run', wait: 'wait', failed: 'stop', killed: 'stop', done: 'off', unfinished: 'off' }
  for (const [state, lamp] of Object.entries(lamps)) assert.equal(lampOf(state), lamp, state)
  assert.deepEqual(Object.values(LAMP_WORD), ['執行中', '等待中', '已停止', '已結束'])
})

test('which blocks light up', () => {
  const lit = (a, b) => changedPlaces([...a], [...b]).sort().join('')
  assert.equal(lit('abc', 'abc'), '')
  assert.equal(lit('abc', 'adc'), 'd') // replaced
  assert.equal(lit('ab', 'abc'), 'c') // into an empty place
  assert.equal(lit('', 'ab'), 'ab')
  assert.equal(lit('abc', 'cba'), 'ac') // traded places
  assert.equal(lit('ab', 'ba'), 'ab')
  assert.equal(lit('abc', 'bc'), '') // one removed, the others move up
  assert.equal(lit('abc', 'ac'), '')
  assert.equal(lit('abc', ''), '')
})

/* ---------- the endpoints ---------- */

const sleep = ms => new Promise(r => setTimeout(r, ms))
let app, port, claude, data, sid, main, dir
test.before(async () => {
  claude = temp(), data = temp(), sid = uuid(7)
  main = writeTranscript(claude, 'p', sid, [user(0, 'x', { cwd: 'C:\\demo' }), ...dispatch(1, 'aaa'), ...dispatch(1, 'bbb'), notice(9, 'bbb', 'completed')])
  writeLive(claude, process.pid, { sessionId: sid, status: 'busy' })
  dir = folder(claude, sid)
  agent(dir, 'aaa', [task(2, 'SECRET-TASK-A'), call(3, 'bash1', 'Bash', { command: 'echo ok\nSECRET-SECOND-LINE' }), done(4, 'bash1', { stdout: 'SECRET-OUT' })])
  agent(dir, 'bbb', [task(2, '乙的任務')])
  app = createApp({ claudeDir: claude, dir: data, pollMs: 100 })
  port = await app.listen()
  await sleep(300)
})
test.after(() => app.close())

const headers = () => ({ 'x-console-key': app.token })
const request = (url, options = {}) => fetch(`http://127.0.0.1:${port}${url}`, { headers: headers(), ...options })
const post = (body, extra = {}) => request(`/api/session/${sid}/agents/show`, { method: 'POST', body: JSON.stringify(body), headers: { ...headers(), origin: `http://127.0.0.1:${port}`, ...extra } })

function stream(query) {
  const got = [], waits = []
  let text = ''
  const req = http.get({ host: '127.0.0.1', port, path: `/api/session/${sid}/agents/events${query}`, headers: headers() }, res => {
    res.on('data', chunk => {
      text += chunk
      const parts = text.split('\n\n')
      text = parts.pop()
      for (const part of parts) if (part.startsWith('data: ')) got.push(JSON.parse(part.slice(6)))
      for (const check of waits) check()
    })
  })
  const until = test_ => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('nothing came: ' + JSON.stringify(got).slice(0, 600))), 4000)
    const check = () => { const found = got.find(test_); if (found) { clearTimeout(timer); resolve(found) } }
    waits.push(check)
    check()
  })
  return { got, until, stop: () => req.destroy() }
}

test('the stream: list, chosen logs only, another choice, and reconnecting', async () => {
  const s = stream('?show=aaa')
  const { conn } = await s.until(m => m.conn)
  const list = await s.until(m => m.list)
  assert.deepEqual(list.list.map(a => [a.id, a.name]), [['aaa', '任務 aaa'], ['bbb', '任務 bbb']])
  assert.equal(list.list[1].state, 'done')
  const first = await s.until(m => m.agent === 'aaa')
  assert.deepEqual(first.steps.map(x => x.k), ['you', 'tool'])
  assert.equal(s.got.some(m => m.agent === 'bbb'), false)
  // the task is shown; arguments beyond what the line needs, and results, are not
  assert.doesNotMatch(JSON.stringify(s.got), /SECRET-SECOND-LINE|SECRET-OUT|SECRET-PROMPT/)

  assert.equal((await post({ conn, show: ['aaa', 'bbb', '../x', 'zzz'] })).status, 204)
  assert.equal((await s.until(m => m.agent === 'bbb')).reset, true)
  assert.equal((await post({ conn: 'nope', show: [] })).status, 409)
  assert.equal((await post({ conn, show: [] }, { origin: 'http://evil.example' })).status, 403)
  s.stop()

  // back after a gap: only what was added, nothing twice
  fs.appendFileSync(path.join(dir, 'agent-aaa.jsonl'), line({ ...bot(20, { type: 'text', text: '新的' }), isSidechain: true }))
  const again = stream(`?show=aaa&after=aaa:${first.cursor}`)
  const next = await again.until(m => m.agent === 'aaa')
  if (next.epoch === first.epoch) assert.deepEqual([next.reset, next.steps.map(x => x.k)], [false, ['reply']])
  else assert.deepEqual([next.reset, next.steps.map(x => x.i)], [true, [0, 1, 2]]) // read again from the file
  again.stop()
})

test('a body that is not the right shape is a bad request', async () => {
  const send = body => request(`/api/session/${sid}/agents/show`, { method: 'POST', body, headers: { ...headers(), origin: `http://127.0.0.1:${port}` } })
  for (const body of ['null', '[]', '"x"', '{}', '{"conn":1,"show":[]}', '{"conn":"c","show":null}', '{"conn":"c","show":[],"fresh":5}', 'nonsense']) {
    assert.equal((await send(body)).status, 400, body)
  }
})

test('a meta file alone: unreadable after five seconds, and read once the file is there', async () => {
  const meta = path.join(dir, 'agent-ccc.meta.json'), file = path.join(dir, 'agent-ccc.jsonl')
  fs.writeFileSync(meta, JSON.stringify({ description: '丙', toolUseId: 'c-ccc' }))
  const old = new Date(Date.now() - 4000)
  fs.utimesSync(meta, old, old)
  const s = stream('?show=ccc')
  await s.until(m => m.list?.some(a => a.id === 'ccc'))
  assert.equal(s.got.some(m => m.agent === 'ccc'), false)
  await s.until(m => m.agent === 'ccc' && m.error)
  fs.writeFileSync(file, line({ ...task(2, '丙的任務'), isSidechain: true }))
  const found = await s.until(m => m.agent === 'ccc' && m.steps?.length)
  assert.equal(found.reset, true)
  s.stop()
  fs.rmSync(meta)
  fs.rmSync(file)
})

test('endpoints: key, unknown ids, stale copies, full content and details', async () => {
  const s = stream('?show=aaa')
  const { epoch, steps } = await s.until(m => m.agent === 'aaa')
  const tool = steps.find(x => x.k === 'tool').i, base = `/api/session/${sid}/agents`
  for (const url of [`${base}/events`, `${base}/aaa/step/${tool}?epoch=${epoch}`]) {
    assert.equal((await fetch(`http://127.0.0.1:${port}${url}`)).status, 403)
  }
  assert.equal((await request(`${base}/aaa/step/0?epoch=${epoch}`)).status, 200)
  assert.equal((await request(`${base}/aaa/steps?before=1&epoch=${epoch}`)).status, 200)
  const detail = await (await request(`${base}/aaa/step/${tool}/detail?epoch=${epoch}`)).json()
  assert.deepEqual(detail.sections.map(x => x.text), ['echo ok\nSECRET-SECOND-LINE', 'SECRET-OUT'])
  assert.equal((await request(`${base}/aaa/step/${tool}/detail?epoch=old`)).status, 409)
  for (const bad of ['zzz', '..%2Fx', 'a.b', 'x'.repeat(200)]) assert.ok([403, 404].includes((await request(`${base}/${bad}/step/0?epoch=${epoch}`)).status), bad)
  assert.equal((await request(`/api/session/${uuid(99)}/agents/events`)).status, 404)
  assert.equal((await request(`${base}/show`)).status, 404)
  s.stop()
})

test('a transcript that appears after its meta gives the real start and end', async () => {
  const nodeFs = await import('node:fs'), nodePath = await import('node:path')
  const dir = tempDir(), id = '00000001-0000-4000-8000-000000000000', main = nodePath.join(dir, `${id}.jsonl`)
  const folder = nodePath.join(dir, id, 'subagents'), name = 'agent-a0000000000000001'
  nodeFs.mkdirSync(folder, { recursive: true })
  nodeFs.writeFileSync(main, '')
  nodeFs.writeFileSync(nodePath.join(folder, `${name}.meta.json`), JSON.stringify({ description: '晚到', finished: true }))
  const { createTracker } = await import('../server/subagents.mjs')
  const tracker = createTracker({ id, locate: () => main, live: () => true })
  await tracker.refresh()
  const row = (type, timestamp) => JSON.stringify({ type, timestamp, isSidechain: true, message: { role: type, content: 'x' } }) + '\n'
  nodeFs.writeFileSync(nodePath.join(folder, `${name}.jsonl`), row('user', '2026-01-01T00:00:00.000Z') + row('assistant', '2026-01-01T00:01:00.000Z'))
  await tracker.refresh()
  const [agent] = tracker.list
  assert.deepEqual([agent.since, agent.end], [Date.parse('2026-01-01T00:00:00Z'), Date.parse('2026-01-01T00:01:00Z')])
})

test('the model is found even when much was written after the last reply', async () => {
  const dir = temp(), id = uuid(1), main = path.join(dir, `${id}.jsonl`), folder = path.join(dir, id, 'subagents')
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(main, '')
  fs.writeFileSync(path.join(folder, 'agent-a1.meta.json'), JSON.stringify({ description: 'x', model: 'opus', finished: true }))
  const rows = [task(0), bot(1, { type: 'text', text: 'hi' }), user(2, 'y'.repeat(200000))]
  rows[1].message.model = 'claude-sonnet-5-6'
  fs.writeFileSync(path.join(folder, 'agent-a1.jsonl'), rows.map(r => JSON.stringify({ ...r, isSidechain: true }) + '\n').join(''))
  const tracker = createTracker({ id, locate: () => main, live: () => false })
  await tracker.refresh()
  assert.equal(tracker.list[0].model, 'claude-sonnet-5-6')
})

test('a subagent cut off when its session was closed is not running once that is open again', async () => {
  const own = [task(0), bot(5, { type: 'text', text: 'x' })], main = [...dispatch(1, 'cut'), ...dispatch(1, 'again'), ...resume(30, 'again'), ...dispatch(40, 'new')]
  const agents = [['cut', own], ['again', own], ['new', [task(40)]]]
  const { by } = await states(main, agents, BASE + 20000)
  assert.deepEqual([by.cut.state, by.cut.end, by.again.state, by.new.state], ['unfinished', BASE + 5000, 'running', 'running'])
  assert.equal(statusOf({ state: 'unfinished' }).label, '已中斷')

  // through the list of sessions, with two processes of one session: the one opened first counts
  const claude = temp(), id = uuid(1)
  writeTranscript(claude, 'p', id, main)
  for (const [aid, rows] of agents) agent(folder(claude, id), aid, rows)
  writeLive(claude, 1, { sessionId: id, cwd: 'C:\\demo', startedAt: BASE + 20000 })
  const store = () => createStore({ claudeDir: claude, isAlive: () => true, lookup: async () => new Map() })
  const count = async () => { const s = store(); await s.refresh(); return s.tracker(id).running }
  assert.equal(await count(), 2)
  writeLive(claude, 2, { sessionId: id, cwd: 'C:\\demo', startedAt: BASE + 2000 })
  assert.equal(await count(), 3)
})
