// The ball's kind of action, how long a shape is held, and which messages fly.
import test from 'node:test'
import assert from 'node:assert/strict'
import { ballState } from '../web/subagent-pick.js'
import { glimpse, toolKind, holdShape, agentState, HOLD } from '../web/plain-tool.js'
import { orb, BIG, SMALL } from '../web/orb.js'
import { chatItems } from '../web/chat.js'
import { newFlightMemory, flightsFor, forgetSteps, findAgent, route, MAX_FLIGHTS, flightItems } from '../web/flight-rules.js'

test('the kind of action goes by the tool name alone', () => {
  for (const [kind, names] of Object.entries({ read: ['Read', 'Grep', 'Glob'], edit: ['Edit', 'Write', 'NotebookEdit'],
    web: ['WebFetch', 'WebSearch'], other: ['Bash', 'PowerShell', 'Agent', 'SendMessage', 'mcp__x__Read', 'constructor'] }))
    for (const name of names) assert.equal(toolKind(name), kind, name)
})

test('the main ball and a subagent ball take the tool the words name', () => {
  const info = { running: 2, tool: { name: 'Grep', args: { pattern: 'x' }, t: 1 } }
  const state = agentState('busy', info)
  assert.equal(state.kind, 'read')
  assert.equal(state.label, '搜尋「x」 等 2 個')
  assert.equal(ballState({ state: 'tool' }, info).kind, 'read')
  assert.equal(ballState({ state: 'tool' }, undefined).kind, undefined) // log not loaded: the ring
  assert.equal(ballState({ state: 'think' }, info).kind, undefined)
  assert.equal(agentState('busy', { ...info, agentsOnly: true }).kind, undefined)
})

test('a quick action keeps its shape for 2.2 seconds', () => {
  const read = holdShape(null, 'read', 10)
  assert.equal(HOLD, 2.2)
  for (const next of ['think', 'edit', 'other', 'tool']) assert.equal(holdShape(read, next, 12.19).shape, 'read', next)
  assert.deepEqual(holdShape(read, 'think', 12.21), { shape: 'think', since: 12.21 })
  for (const next of ['wait', 'done', 'stopped']) assert.equal(holdShape(read, next, 10.01).shape, next)
  assert.equal(holdShape(read, 'read', 11), read) // still the same one
  assert.equal(holdShape(holdShape(null, 'other', 0), 'think', 1).shape, 'other')
  // thinking, and a tool nobody has named yet, give way at once
  assert.equal(holdShape(holdShape(null, 'think', 0), 'web', .1).shape, 'web')
  assert.equal(holdShape(holdShape(null, 'tool', 0), 'edit', .1).shape, 'edit')
})

const NOW = Date.parse('2026-01-02T10:00:00')
const step = (i, k, extra = {}) => ({ i, k, t: NOW - 1000, ...extra })
const dispatch = (i, name, extra = {}) => step(i, 'tool', { name: 'Agent', args: { description: name }, ...extra })
const ok = { res: { k: 'ok' }, end: NOW - 500 }
const agents = [{ id: 'a1', name: '甲', state: 'think', since: NOW - 60000 }]
const items = (steps, outbox = []) => flightItems(chatItems({ steps, outbox, agents, now: NOW }))
// a session that was already on screen: its first listing is history
function session(steps = []) {
  const memory = newFlightMemory()
  const run = (more, extra = {}) => flightsFor(memory, items(more, extra.outbox), { steps: more, agents, ready: true, now: NOW, ...extra })
  run(steps)
  return { memory, run }
}
const you = (i, text, extra) => step(i, 'you', { text, ...extra })
const out = (uuid, text, extra = {}) => ({ uuid, text, at: NOW - 500, state: 'sent', ...extra })
const ways = list => list.map(f => `${f.from}>${f.to}${f.agent ? `:${f.agent.id ?? f.agent.name}` : ''}`)

test('the three kinds of message fly; replies, interrupts and notes do not', () => {
  const { run } = session()
  const steps = [you(0, '做'), dispatch(1, '甲', { a: 'a1', ...ok }), step(2, 'tool', { name: 'SendMessage', args: { to: 'a1' }, ...ok }),
    step(3, 'peer', { name: '甲', a: 'a1', text: '回報' }), step(4, 'reply', { text: '好' }), step(5, 'stop'), step(6, 'compact'),
    step(7, 'peer', { name: '另一個 session', text: '嗨' })]
  assert.deepEqual(ways(run(steps)), ['you>main', 'main>sub:a1', 'main>sub:a1', 'sub>main:a1'])
})

test('nothing flies on first listing, after reconnecting, and a call answered over 10 seconds ago does not', () => {
  const first = newFlightMemory()
  assert.equal(flightsFor(first, items([you(0, '舊')]), { ready: true, now: NOW }).length, 0)
  const { memory, run } = session()
  assert.equal(run([you(0, '做')], { ready: false }).length, 0)
  assert.equal(run([you(0, '做'), you(1, '斷線時')]).length, 0) // the listing that catches up
  assert.equal(run([you(0, '做'), you(1, '斷線時'), you(2, '新的')]).length, 1)
  memory.primed = false
  assert.equal(run([you(3, '回來後')]).length, 0)
  const late = end => step(4, 'tool', { name: 'SendMessage', args: { to: 'a1' }, t: end, end, res: { k: 'ok' } })
  assert.equal(session().run([late(NOW - 10001)]).length, 0)
  assert.equal(session().run([late(NOW - 10000)]).length, 1)
})

test('what waited for a busy main agent flies when it is written down', () => {
  const { run } = session()
  assert.deepEqual(ways(run([step(0, 'peer', { name: '甲', a: 'a1', text: '回報', t: NOW - 90000 }), you(1, '排隊的', { t: NOW - 60000 })])), ['sub>main:a1', 'you>main'])
})

test('covered, hidden or reduced motion: nothing flies, and not later either', () => {
  const { run } = session()
  assert.equal(run([you(0, '做')], { off: true }).length, 0)
  assert.equal(run([you(0, '做')]).length, 0)
})

test('a sent message flies once, also when the transcript gives it another key', () => {
  for (const withU of [true, false]) {
    const { run, memory } = session()
    const sent = [out('u1', '你好')]
    assert.deepEqual(ways(run([], { outbox: sent, pressed: new Set(['u1']) })), ['you>main'])
    const written = [you(0, '你好', withU ? { u: 'u1' } : {})]
    assert.equal(run(written, { outbox: sent }).length, 0)
    assert.equal(run(written).length, 0)
    assert.equal(memory.ids.get('m0'), 'u1')
  }
  // the view had dropped it before the transcript wrote it, without its uuid
  const { run } = session()
  run([], { outbox: [out('u2', '再見')] })
  assert.equal(run([]).length, 0)
  assert.equal(run([you(0, '再見')]).length, 0)
})

test('what you press flies even before the session is read; a retry flies again', () => {
  const memory = newFlightMemory()
  const go = (outbox, pressed) => flightsFor(memory, items([], outbox), { ready: false, now: NOW, pressed })
  assert.equal(go([out('u1', 'a')], new Set(['u1'])).length, 1)
  assert.equal(go([out('u1', 'a', { state: 'failed' })]).length, 0)
  assert.equal(go([out('u9', 'a')], new Set(['u9'])).length, 1)
})

test('one report from two sources flies once; being given more makes the next one news', () => {
  const { run } = session()
  const notice = step(0, 'done', { name: '甲', a: 'a1', status: 'completed' })
  assert.equal(run([notice]).length, 1)
  const both = [notice, step(1, 'peer', { name: '甲', a: 'a1', text: '回報' })]
  assert.equal(run(both).length, 0)
  const again = [...both, step(2, 'tool', { name: 'SendMessage', args: { to: 'a1' }, ...ok }), step(3, 'done', { name: '甲', a: 'a1', status: 'completed' })]
  assert.deepEqual(ways(run(again)), ['main>sub:a1', 'sub>main:a1'])
})

test('a stopped sender, or a send that failed, does not fly', () => {
  assert.equal(route({ type: 'entry', from: 'sub', a: 'a1', status: 'killed', step: { k: 'done' } }), null)
  assert.equal(route({ type: 'entry', from: 'sub', a: 'a1', status: 'failed', step: { k: 'done' } }), null)
  assert.equal(route({ type: 'entry', from: 'main', a: 'a1', step: { name: 'SendMessage', res: { k: 'fail' } } }), null)
})

test('at most five at once; the rest only show', () => {
  const { run } = session()
  const many = Array.from({ length: 9 }, (_, i) => you(i, `第${i}`))
  assert.equal(MAX_FLIGHTS, 5)
  assert.equal(run(many, { active: 2 }).length, 3)
  assert.equal(run(many).length, 0) // no queue
})

test('a transcript read anew does not hold back its new step numbers', () => {
  const { run, memory } = session([you(7, '舊')])
  forgetSteps(memory)
  assert.equal(run([you(7, '新')]).length, 1)
})

test('a dispatch finds its subagent by id, else the one of that name that began now', () => {
  const list = [{ id: 'old', name: '甲', since: NOW - 60000 }, { id: 'new', name: '甲', since: NOW }]
  assert.equal(findAgent({ name: '甲', dispatch: true, t: NOW }, list).id, 'new')
  assert.equal(findAgent({ name: '甲', dispatch: true, t: NOW + 60000 }, list), undefined)
  assert.equal(findAgent({ id: 'nobody', name: '甲', dispatch: true, t: NOW }, list), undefined)
  assert.equal(findAgent({ id: 'old', name: '乙' }, list).id, 'old')
  assert.equal(findAgent({ name: '甲' }, list), undefined) // two of that name
})

test('a call waits for its answer: refused never flies, allowed late still does', () => {
  const send = extra => step(0, 'tool', { name: 'SendMessage', args: { to: 'a1' }, t: NOW - 30000, ...extra })
  const refused = session()
  assert.equal(refused.run([send()]).length, 0)
  assert.equal(refused.run([send({ res: { k: 'denied' }, end: NOW })]).length, 0)
  const allowed = session()
  assert.equal(allowed.run([send()]).length, 0)
  assert.deepEqual(ways(allowed.run([send(ok)])), ['main>sub:a1'])
  assert.equal(allowed.run([send(ok)]).length, 0)
  const denied = session()
  assert.equal(denied.run([dispatch(0, '新')]).length, 0)
  assert.equal(denied.run([dispatch(0, '新', { res: { k: 'denied' }, end: NOW })]).length, 0)
})

test('two dispatches of one name go to one subagent each', () => {
  const list = [{ id: 'x1', name: '同名', since: NOW - 900 }, { id: 'x2', name: '同名', since: NOW - 800 }]
  const { run } = session(), both = [dispatch(0, '同名'), dispatch(1, '同名')]
  assert.deepEqual(ways(run(both, { agents: list.slice(0, 1) })), ['main>sub:x1'])
  assert.deepEqual(ways(run(both, { agents: list })), ['main>sub:x2'])
  assert.equal(run(both, { agents: list }).length, 0)
})

test('an action over before it was seen still shows for a moment, only while thinking', () => {
  const quick = { name: 'Read', at: 1000 }
  assert.equal(glimpse('think', quick, 1200), 'read')
  assert.equal(glimpse('think', quick, 1400), null)
  assert.equal(glimpse('done', quick, 1200), null)
  assert.deepEqual(ballState({ state: 'think' }, {}, quick, 1100), { state: 'tool', kind: 'read' })
  assert.equal(ballState({ state: 'tool' }, { tool: null }, null, 0).state, 'think')
  assert.deepEqual(ballState({ state: 'tool' }, null, null, 0), { state: 'tool', kind: undefined })
  assert.equal(ballState({ state: 'killed' }, {}, quick, 1100).state, 'stopped')
})

test('every shape draws, alone and half way from one to another', () => {
  let dots = 0
  const g = { beginPath() {}, fill() {}, arc(x, y, r) { assert.ok(Number.isFinite(x + y + r)); dots++ } }
  const rest = { pal: 0, life: .3, ring: 0, dim: 1, burst: 0 }
  for (const pts of [BIG, SMALL]) for (const look of [{ read: 1 }, { edit: 1 }, { web: 1 }, { ring: .5, read: .5 }, { edit: .4, web: .4 }, {}]) {
    dots = 0
    orb(g, 50, 50, 40, 12.34, { ...rest, pts, ...look })
    assert.ok(dots > pts.length / 4, JSON.stringify(look))
  }
})
