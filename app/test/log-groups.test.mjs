import test from 'node:test'
import assert from 'node:assert/strict'
import { groupTurns, summarize, turnResult, turnSpan, buildEntries, clockLabel, elapsed } from '../web/log-groups.js'

let i = 0
const step = (k, extra = {}) => ({ i: i++, k, t: i * 1000, ...extra })
const you = (text = '問') => step('you', { text })
const reply = (text = '答') => step('reply', { text })
const think = () => step('think', { ms: 500 })
const tool = (name, extra = {}) => { const s = step('tool', { name, args: {}, res: { k: 'ok' }, ...extra }); s.end ??= s.t + 500; return s }
const running = name => step('tool', { name, args: {} })
const build = (steps, { live = false, open = () => true, runs = () => false } = {}) => buildEntries(groupTurns(steps), { live, isOpen: open, isRunOpen: runs })
const types = entries => entries.map(e => e.type === 'step' || e.type === 'msg' ? `${e.type}:${e.step.name ?? e.step.k}` : e.type)

test('turns start at your messages; steps before the first one make a turn without it', () => {
  const turns = groupTurns([reply(), you(), reply(), you()])
  assert.deepEqual(turns.map(t => [t.key === 'head', t.you?.k, t.steps.length]), [[true, undefined, 1], [false, 'you', 1], [false, 'you', 0]])
  assert.deepEqual(groupTurns([]), [])
})

test('each category is counted, the same file once', () => {
  const list = [tool('Read', { f: 1 }), tool('Read', { f: 1 }), tool('Read', { f: 2 })]
  assert.equal(summarize(list), '讀取 2 個檔案')
  assert.equal(summarize([tool('Edit', { f: 1 }), tool('Write', { f: 1 }), tool('NotebookEdit', { f: 3 })]), '修改 2 個檔案')
  assert.equal(summarize(['Grep', 'Glob', 'WebSearch', 'WebFetch'].map(n => tool(n))), '搜尋 4 次')
  assert.equal(summarize([tool('Bash'), tool('PowerShell')]), '執行 2 個指令')
  assert.equal(summarize([tool('Agent'), tool('Task')]), '派出 2 個 subagent')
  assert.equal(summarize([tool('SendMessage'), tool('Skill')]), '傳出 1 則訊息、其他 1 個動作')
  assert.equal(summarize([]), '思考')
})

test('at most three kinds, in order, the rest together', () => {
  const all = ['Skill', 'SendMessage', 'Bash', 'Grep', 'Edit', 'Read'].map((n, f) => tool(n, { f }))
  assert.equal(summarize(all), '讀取 1 個檔案、修改 1 個檔案、搜尋 1 次、其他 3 個動作')
})

test('one action is shown as it is; thinking around it is left out', () => {
  assert.deepEqual(types(build([you(), think(), tool('Read'), think(), reply()])), ['head', 'msg:you', 'step:Read', 'msg:reply', 'foot'])
  assert.deepEqual(types(build([you(), think(), reply()])), ['head', 'msg:you', 'step:think', 'msg:reply', 'foot'])
  const two = build([you(), think(), think(), reply()]).find(e => e.type === 'run')
  assert.equal(two.words, '思考')
})

test('a run folds into one line with its failures, and opens to every step', () => {
  const steps = [you(), think(), tool('Read', { f: 1 }), tool('Bash', { res: { k: 'fail' } }), think(), reply()]
  const run = build(steps).find(e => e.type === 'run')
  assert.deepEqual([run.words, run.failed, run.open], ['讀取 1 個檔案、執行 1 個指令', 1, false])
  assert.equal(run.ms, elapsed(steps.slice(1, 5)))
  assert.equal(build(steps).filter(e => e.type === 'step').length, 0) // nothing made for what is folded
  const opened = build(steps, { runs: r => r.some(s => s.i === steps[2].i) })
  assert.deepEqual(types(opened), ['head', 'msg:you', 'run', 'step:think', 'step:Read', 'step:Bash', 'step:think', 'msg:reply', 'foot'])
})

test('messages, notices, stops and compaction are never folded', () => {
  const steps = [you(), tool('Bash'), tool('Bash'), step('peer'), tool('Bash'), tool('Bash'), step('done'), step('stop'), step('compact')]
  assert.deepEqual(types(build(steps)), ['head', 'msg:you', 'run', 'msg:peer', 'run', 'step:done', 'step:stop', 'step:compact', 'foot'])
})

test('running actions stay under the folded line, also in a closed turn', () => {
  const steps = [you(), tool('Read'), tool('Bash'), running('Grep')]
  assert.deepEqual(types(build(steps, { live: true })), ['head', 'msg:you', 'run', 'step:Grep', 'foot'])
  assert.equal(build(steps, { live: true }).find(e => e.type === 'run').words, '讀取 1 個檔案、執行 1 個指令')
  // over: it did not finish, so it joins the line
  assert.deepEqual(types(build(steps)), ['head', 'msg:you', 'run', 'foot'])
  // a message typed while busy starts a turn; the tool stays in its own
  const queued = [...steps, you('插話'), think()]
  const list = build(queued, { live: true, open: t => t.you.text === '插話' })
  assert.deepEqual(types(list), ['head', 'step:Grep', 'head', 'msg:you', 'step:think', 'foot'])
  assert.equal(list[0].result, null)
})

test('what a closed turn came to', () => {
  const of = (steps, busy = false) => turnResult(groupTurns(steps)[0], busy, busy)
  const last = reply('後')
  assert.equal(of([you(), reply('前'), last]).reply, last)
  assert.deepEqual(of([you(), tool('Bash')]), { text: '沒有回覆' })
  assert.deepEqual(of([you(), reply(), step('stop')]), { text: '你中斷了' })
  assert.equal(of([you(), reply()], true), null)
  const list = build([you(), reply(), you()], { live: true, open: () => false })
  assert.ok(list[0].result.reply)
  assert.equal(list[1].result, null) // the latest is still going
})

test('an unfinished first turn is joined when earlier steps arrive', () => {
  const all = [you(), think(), tool('Bash'), tool('Bash'), reply(), you()]
  const late = groupTurns(all.slice(3))
  assert.equal(late[0].key, 'head')
  const joined = groupTurns(all)
  assert.deepEqual([joined.length, joined[0].key, joined[0].steps.length], [2, all[0].i, 4])
})

test('times', () => {
  const now = new Date(2026, 11, 26, 15, 0).getTime()
  assert.equal(clockLabel(new Date(2026, 11, 26, 14, 5).getTime(), now), '14:05')
  assert.equal(clockLabel(new Date(2026, 11, 25, 23, 59).getTime(), now), '昨天 23:59')
  assert.equal(clockLabel(new Date(2026, 11, 20, 14, 5).getTime(), now), '12/20 14:05')
  const turn = groupTurns([you(), tool('Bash')])[0]
  assert.equal(turnSpan(turn).to - turnSpan(turn).from, turn.steps[0].end - turn.you.t)
})

test('cut in while busy: the turn before says where the answer is', () => {
  const steps = [you(), running('Bash'), step('you', { text: '插話', queued: true }), reply()]
  const list = build(steps, { live: true, open: () => false })
  assert.deepEqual(list[0].result, { text: '回覆在下一則' })
  const answered = build([you(), reply('先說'), step('you', { text: '插話', queued: true })], { open: () => false })
  assert.equal(answered[0].result.reply.text, '先說')
})

test('a session that begins without your message has no title there, and stays open', () => {
  const start = [{ i: 0, k: 'reply', t: 1, text: 'x' }, { i: 1, k: 'you', t: 2, text: 'y' }]
  assert.equal(groupTurns(start)[0].untitled, true)
  const list = buildEntries(groupTurns(start), { isOpen: () => false, isRunOpen: () => false })
  assert.deepEqual(types(list), ['msg:reply', 'foot', 'head'])
  assert.equal(groupTurns([{ i: 7, k: 'reply', t: 1 }])[0].untitled, undefined) // cut off, not the start
})
