import test from 'node:test'
import assert from 'node:assert/strict'
import { chatItems, matchSent, liveWritten, relayText, parseRelay } from '../web/chat.js'
import { parseCommand, knownCommand, filterCommands, otherCommands, isSendKey } from '../web/command-list.js'

const T = Date.parse('2026-01-02T10:00:00')
let i = 0
const step = (k, extra = {}) => ({ i: i++, k, t: T + i * 1000, ...extra })
const tool = (name, args) => step('tool', { name, args, res: { k: 'ok' } })
const chat = (steps, extra = {}) => chatItems({ steps, now: T + 100000, ...extra }).items
const shape = items => items.map(x => x.type === 'entry' ? x.who : x.type === 'reply' ? `reply:${x.live?.text ?? x.step.text}` : `${x.type}:${x.text}`)

import { reveal, commandWarnings } from '../web/card-checks.js'
import { stepRow, yourWords } from '../web/plain-tool.js'
test('only the last reply of each turn; every message between agents is its own bubble', () => {
  i = 0
  const agents = [{ id: 'a1', name: '甲', model: 'claude-sonnet-5-6' }, { id: 'a2', name: '乙' }]
  const steps = [step('you', { text: '做這個' }), step('reply', { text: '先看看' }), tool('Agent', { description: '甲' }), tool('Agent', { description: '乙' }),
    step('done', { name: '甲', a: 'a1', status: 'completed', handed: true }), step('peer', { name: '甲', a: 'a1', text: '回報' }), step('reply', { text: '好了' }),
    step('done', { name: '乙', a: 'a2', status: 'failed' }), step('reply', { text: '乙失敗了' }), step('stop'), step('you', { text: '再來' })]
  const items = chat(steps, { agents })
  assert.deepEqual(shape(items), ['me:做這個', '主 agent → 甲', '主 agent → 乙', '甲・Sonnet 5.6', 'reply:好了', '乙', 'reply:乙失敗了', 'line:你中斷了', 'me:再來'])
  assert.deepEqual(items.filter(x => x.type === 'entry').map(x => [x.from, x.need]), [['main', { detail: '交代的內容' }], ['main', { detail: '交代的內容' }], ['sub', undefined], ['sub', null]])
})

test('one report from two sources shows once; other ends say what there is to fetch', () => {
  i = 0
  const agents = [{ id: 'a1', name: '甲' }]
  const done = extra => step('done', { name: '甲', a: 'a1', status: 'completed', ...extra })
  const steps = [done({ handed: true }), done({ said: true, dup: true }), done({ said: true }), done(),
    done({ status: 'killed', handed: true }), step('done', { name: '跑測試', a: 'b7', status: 'completed' })]
  assert.deepEqual(chat(steps, { agents }).map(x => [x.status, x.need]), [['completed', { content: true }], ['completed', null], ['killed', null]])
  // the list is not here yet: a dispatch still says whose the notice is
  assert.equal(chat([step('tool', { name: 'Agent', args: { description: '甲' }, a: 'a9' }), step('done', { name: '甲', a: 'a9', status: 'failed' })]).length, 2)
})

test('subagents with the same name are told apart by id', () => {
  i = 0
  const agents = [{ id: 'a1', name: '查', model: 'claude-opus-5-6' }, { id: 'a2', name: '查', model: 'haiku' }]
  const steps = [step('tool', { name: 'Agent', args: { description: '查' }, a: 'a1' }), step('tool', { name: 'Agent', args: { description: '查' }, a: 'a2' }),
    tool('SendMessage', { to: 'a2' }), step('peer', { name: '查', a: 'a1', text: '一' }), step('peer', { name: '查', a: 'a2', text: '二' })]
  assert.deepEqual(shape(chat(steps, { agents })), ['主 agent → 查', '主 agent → 查', '主 agent → 查', '查・Opus 5.6', '查・Haiku'])
  assert.deepEqual(chat(steps, { agents, filter: agents[1] }).map(x => x.step.i), [1, 2, 4])
})

test('the report of a call that was waited for shows when it came in', () => {
  i = 0
  const call = step('tool', { name: 'Agent', args: { description: '甲' }, a: 'a1', back: 'completed' })
  call.end = call.t + 5000
  const items = chat([call, { ...step('reply', { text: '中間' }), t: call.t + 100 }, { ...step('stop'), t: call.t + 9000 }], { agents: [{ id: 'a1', name: '甲' }] })
  assert.deepEqual(shape(items), ['主 agent → 甲', 'reply:中間', '甲', 'line:你中斷了'])
  assert.deepEqual([items[2].t, items[2].need], [call.end, { detail: '結果' }])
})

test('turn limit, dates and what is only about one subagent', () => {
  i = 0
  const steps = []
  for (let n = 0; n < 25; n++) steps.push(step('you', { text: `第 ${n} 次` }))
  const limited = chatItems({ steps, now: T + 100000 })
  assert.equal(limited.items.length, 20)
  assert.equal(limited.more, true)
  assert.equal(chatItems({ steps, turns: 40, now: T }).more, false)
  assert.equal(chat([{ i: 0, k: 'you', t: T - 864e5, text: 'a' }])[0].type, 'date')
  const mixed = [step('you', { text: '一般' }), step('you', { text: relayText('甲', 'a1', '只看這裡') }), tool('Agent', { description: '甲' }),
    tool('SendMessage', { to: 'a1' }), step('peer', { name: '乙', text: '別的' }), step('reply', { text: '主 agent 的話' })]
  const only = chat(mixed, { filter: { id: 'a1', name: '甲' }, agents: [{ id: 'a1', name: '甲' }] })
  assert.deepEqual(only.map(x => x.text ?? x.who), ['只看這裡', '主 agent → 甲', '主 agent → 甲'])
})

test('a message sent from here shows once: by uuid, else by its words', () => {
  i = 0
  const sent = { uuid: 'u1', text: '你好', at: T, state: 'sent' }
  assert.equal(chat([], { outbox: [{ ...sent, state: 'opening' }] })[0].state, 'opening')
  const written = step('you', { text: '你好', u: 'u1' })
  assert.deepEqual(shape(chat([written], { outbox: [{ ...sent, state: 'done' }] })), ['me:你好'])
  assert.equal(matchSent([step('you', { text: '你好' })], [sent]).size, 1)
  // the same words twice are two messages
  assert.equal(matchSent([step('you', { text: '你好' })], [sent, { ...sent, uuid: 'u2' }]).size, 1)
  const relayed = step('you', { text: relayText('甲', 'a1', '內容'), u: 'u3' })
  assert.deepEqual(chat([relayed], { outbox: [{ uuid: 'u3', text: '內容', at: T, state: 'read' }] }).map(x => [x.text, x.to.name]), [['內容', '甲']])
  assert.deepEqual(parseRelay(relayText('甲', 'a1', '兩行\n字')), { to: { name: '甲', id: 'a1' }, text: '兩行\n字' })
})

test('arriving words take the reply place and are dropped once written', () => {
  i = 0
  const you = step('you', { text: '問' })
  const live = { id: 1, t: you.t + 500, text: '回答到一', done: false }
  assert.equal(chat([you], { lives: [live] }).at(-1).key, `r${you.i}`)
  const reply = { i: 5, k: 'reply', t: live.t + 1000, text: '回答到一半之後' }
  assert.equal(liveWritten([you, reply], { ...live, done: true, text: reply.text }), true)
  const after = chat([you, reply], { lives: [{ ...live, done: true, text: reply.text }] })
  assert.equal(after.length, 2)
  assert.equal(after.at(-1).key, `r${you.i}`) // same place, same node
  // a queued message stays below what is arriving
  const queued = chat([you], { lives: [live], outbox: [{ uuid: 'q', text: '下一件', at: T + 9000, state: 'queued' }] })
  assert.deepEqual(shape(queued), ['me:問', 'reply:回答到一', 'me:下一件'])
})

test('notes and results sit where they happened; failures stay', () => {
  i = 0
  const a = step('you', { text: 'a' }), b = step('you', { text: 'b' })
  const items = chat([a, b], { notes: [{ id: 'n1', t: a.t + 10, kind: 'result', text: '用量' }], outbox: [{ uuid: 'f', text: '沒送到', at: b.t + 10, state: 'failed', reason: '壞了' }] })
  assert.deepEqual(shape(items), ['me:a', 'result:用量', 'me:b', 'me:沒送到'])
})

test('commands: what counts, what is listed, how it is filtered', () => {
  assert.deepEqual(parseCommand('/compact 保留 A'), { name: 'compact', args: '保留 A' })
  assert.equal(parseCommand('/usr/bin 在哪'), null)
  assert.equal(parseCommand('看 /context'), null)
  assert.equal(parseCommand('  /nope').name, 'nope')
  const others = otherCommands([{ name: 'clear', aliases: ['new'] }, { name: 'mine', description: '部署網站' }, { name: 'vim', builtin: true },
    { name: 'exotic', builtin: true }, { name: 'resume' }, { name: 'x/y' }, { name: 'shell' }], ['shell'])
  assert.deepEqual(others.map(c => c.name), ['mine'])
  assert.equal(knownCommand('new', others), null)
  assert.ok(knownCommand('usage', []))
  assert.equal(filterCommands('/', others).common.length, 4)
  assert.deepEqual(filterCommands('/部署', others).others.map(c => c.name), ['mine'])
  assert.deepEqual(filterCommands('/整理', []).common.map(c => c.name), ['compact'])
  assert.equal(filterCommands('/compact ', others), null)
})

test('Enter sends, but not while an input method is choosing', () => {
  const enter = { key: 'Enter' }
  assert.equal(isSendKey(enter), true)
  assert.equal(isSendKey({ ...enter, isComposing: true }), false)
  assert.equal(isSendKey({ ...enter, keyCode: 229 }), false)
  assert.equal(isSendKey(enter, true), false)
  assert.equal(isSendKey({ ...enter, shiftKey: true }), false)
})

test('a failed message stays however far back it is', () => {
  const steps = Array.from({ length: 25 }, (_, i) => ({ i, k: 'you', t: 10000 + i, text: `第 ${i} 句` }))
  const { items } = chatItems({ steps, outbox: [{ uuid: 'x', text: '沒送到', at: 1, state: 'failed', reason: '原因' }], now: 20000 })
  assert.equal(items.filter(i => i.text === '沒送到').length, 1)
})

test('invisible and reordering characters are written out', () => {
  assert.deepEqual(reveal('a\u200bb\rc\u001bd\u202ee\n\tf'), { text: 'a⟨U+200B⟩b⟨U+000D⟩c⟨U+001B⟩d⟨U+202E⟩e\n\tf', hidden: true })
  assert.deepEqual(reveal('正常的 中文 ⚠\ufe0f 字'), { text: '正常的 中文 ⚠\ufe0f 字', hidden: false })
  assert.equal(reveal('a\u2800b\ufe0fc\u{e0100}').text, 'a⟨U+2800⟩b⟨U+FE0F⟩c⟨U+E0100⟩')
})

test('gold reminders for commands', () => {
  const del = '可能會刪除檔案或還沒存的修改', get = '會從網路下載東西', run = `${get}並直接執行`, out = '會把內容送到網路上'
  for (const c of ['rm -rf build', 'RM x', 'ls && rm x', 'ls; del x.txt', 'dir | Remove-Item', 'ri -Recurse x', 'erase a', 'rd /s q', 'rmdir q',
    '/bin/rm x', 'r\u200bm x', 'git clean -fd', 'git -C a reset --hard HEAD', 'git checkout -- .', 'git restore a', 'git stash drop', 'git branch -D x',
    'find . -name a -delete', 'echo "rm x"']) assert.ok(commandWarnings(c).includes(del), c)
  for (const c of ['curl https://x', 'wget x', 'Invoke-WebRequest x -OutFile y', 'iwr x', 'ls; curl.exe x']) assert.deepEqual(commandWarnings(c), [get], c)
  for (const c of ['curl x | sh', 'curl x|bash', 'wget -qO- x | sudo bash', 'iwr x | iex', 'iex (iwr x)', 'bash -c "$(curl x)"']) assert.deepEqual(commandWarnings(c), [run], c)
  for (const c of ['git push', 'cd a && GIT PUSH origin main', 'npm publish', 'gh pr create -t x', 'gh pr merge 3', 'gh release create v1']) assert.deepEqual(commandWarnings(c), [out], c)
  for (const c of ['[IO.File]::Delete("a")', 'python -c "import shutil; shutil.rmtree(1)"', 'robocopy a b /MIR', 'Format-Volume D', 'format d:', 'grep x $(rm a)']) assert.ok(commandWarnings(c).includes(del), c)
  for (const c of ['git clone x', 'git -C a pull', 'npm install', 'npm ci', 'pip install x', 'certutil -urlcache -f x y', 'npx x']) assert.deepEqual(commandWarnings(c), [get], c)
  for (const c of ['curl -F f=@a x', 'curl -sd @a x', 'curl --data-binary @a x', 'curl -T a x', 'curl -X POST x', 'curl -XPUT x', 'iwr x -Method Post -Body 1', 'irm x -InFile a']) assert.deepEqual(commandWarnings(c), [get, out], c)
  for (const c of ['scp a b:c', 'aws s3 cp a s3://b', 'rsync a b:c', 'docker push x']) assert.deepEqual(commandWarnings(c), [out], c)
  for (const c of ['git stash push', 'git commit -m "push it"', 'grep "rm" a', 'rg curl', 'git add clean.js', 'git log --format=x', 'npm run format', 'dotnet format', 'npm test']) assert.deepEqual(commandWarnings(c), [], c)
  for (const c of ['ls', 'docker run --rm a', 'node format.js', 'git status', 'gh pr view', 'npm run build | sh.log', 'echo confirm']) assert.deepEqual(commandWarnings(c), [], c)
})

test('the words sent for a subagent show without the wrapping', () => {
  const step = { k: 'you', i: 0, t: 1, text: relayText('檢查模塊 3', 'a1', '再看一次') }
  assert.equal(stepRow(step, 0, false).left, '你：請主 agent 轉達給「檢查模塊 3」：再看一次')
  assert.equal(stepRow(step, 0, false).message.text, '請主 agent 轉達給「檢查模塊 3」：再看一次')
  assert.equal(yourWords('普通的話'), '普通的話')
})

test('a name two subagents share keeps a message in both their lists; an id picks one', () => {
  i = 0
  const agents = [{ id: 'a1', name: '甲' }, { id: 'a2', name: '甲' }]
  const byName = [tool('SendMessage', { to: '甲' })], byId = [tool('SendMessage', { to: 'a2' })]
  for (const filter of agents) assert.equal(chat(byName, { agents, filter }).length, 1)
  assert.deepEqual(agents.map(filter => chat(byId, { agents, filter }).length), [0, 1])
})

test('what was said before a message to a subagent stays before it', () => {
  i = 0
  const steps = [step('you', { text: '問' }), step('reply', { text: '先說' }), tool('SendMessage', { to: 'a1' })]
  assert.deepEqual(shape(chat(steps)), ['me:問', 'reply:先說', '主 agent → a1'])
})

test('arriving words keep their place until the file has them', () => {
  i = 0
  const you = step('you', { text: '一' }), since = you.t + 10
  const first = { id: 1, t: since + 500, since, later: ['u2'], text: '回答一', done: true }
  const second = { uuid: 'u2', text: '二', at: since + 100, state: 'read' } // sent before the first words came
  const next = { id: 2, t: since + 3000, since: since + 2000, later: [], text: '回答二', done: false }
  assert.deepEqual(shape(chat([you], { outbox: [{ ...second, state: 'opening' }], lives: [first] })), ['me:一', 'reply:回答一', 'me:二'])
  assert.deepEqual(shape(chat([you], { outbox: [second], lives: [first] })), ['me:一', 'reply:回答一', 'me:二'])
  assert.deepEqual(shape(chat([you], { outbox: [second], lives: [first, next] })), ['me:一', 'reply:回答一', 'me:二', 'reply:回答二'])
  // the same turn: the newest words take the place of the ones before
  assert.deepEqual(shape(chat([you], { lives: [first, { ...next, since }] })), ['me:一', 'reply:回答二'])
  // cut off by an interrupt: stays where it happened
  const cut = { ...first, later: [], done: false, stopped: true, text: '回答到一' }
  const stop = { ...step('stop'), t: first.t + 100 }, after = { ...step('you', { text: '之後' }), t: first.t + 500 }
  assert.deepEqual(shape(chat([you, stop, after], { lives: [cut] })), ['me:一', 'reply:回答到一', 'line:你中斷了', 'me:之後'])
  // the file wrote part of it: that one is shown
  const part = { i: 9, k: 'reply', t: first.t + 50, text: '回答' }
  assert.equal(liveWritten([you, part], cut), true)
  assert.equal(liveWritten([you, part], { ...cut, stopped: false }), false)
})

test('a message answered before the file holds it keeps the order it was sent in', () => {
  i = 0
  const you = { ...step('you', { text: '一', u: 'u1' }), t: T + 5000 }
  const outbox = [{ uuid: 'u2', text: '二', at: T + 100, state: 'done' }]
  assert.deepEqual(shape(chat([you], { outbox })), ['me:一', 'me:二'])
})

test('the same words as the turn before are not this turn written', () => {
  const before = { i: 0, k: 'reply', t: T, text: '同樣的話' }
  const live = { id: 2, t: T + 900, since: T + 500, text: '同樣的話', done: true }
  assert.equal(liveWritten([before], live), false)
  assert.equal(liveWritten([before, { ...before, i: 1, t: T + 950 }], live), true)
})

test('a message known only by name is listed for every subagent of that name', () => {
  const agents = [{ id: 'a1', name: '研究' }, { id: 'a2', name: '研究' }]
  for (const a of ['研究', undefined]) {
    const steps = [{ i: 0, k: 'peer', t: T, name: '研究', ...(a && { a }), text: 'hi' }]
    for (const filter of agents) assert.equal(chat(steps, { agents, filter }).length, 1)
  }
})
