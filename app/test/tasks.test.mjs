// The TO DO list: files in <project>/agent-console/. Everything here is written in folders made for the test.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import test, { after } from 'node:test'
import { createApp } from '../server/index.mjs'
import { createTasks, parse, ours, remind, isListFile, RULES_FILE, WHY, addStep, setMeta, setTitle, setBody, addRecord, dropSection } from '../server/tasks.mjs'
import { createStore, folderKey } from '../server/sessions.mjs'
import { createParser } from '../server/transcript.mjs'
import { matchSent } from '../web/chat.js'
import { uuid, tempDir, userRow, writeTranscript } from './fixture.mjs'
import { setup, clean, FAKE, sleep } from './control-fixture.mjs'
import { world as changedWorld } from './files-fixture.mjs'

const made = []
after(async () => {
  await clean()
  for (const dir of made) { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch {} }
})
const temp = () => { const dir = fs.realpathSync.native(tempDir()); made.push(dir); return dir }

// a project and the app's record of it
function world(options = {}) {
  const folder = temp(), data = temp()
  const tasks = createTasks({ dir: data, ...options })
  const file = (sub, id) => path.join(folder, 'agent-console', sub, `${id}.md`)
  const view = (polled = true) => tasks.view('p', folder, polled)
  const run = (what, body) => tasks.run('p', folder, what, body)
  const add = title => run('add', { title }).id
  const read = (sub, id) => fs.readFileSync(file(sub, id), 'utf8')
  const put = (sub, id, text) => fs.writeFileSync(file(sub, id), text)
  const change = (sub, id, from, to) => put(sub, id, read(sub, id).replace(from, to))
  const item = id => view().items.find(i => i.id === id)
  return { folder, data, tasks, file, view, run, add, read, put, change, item }
}
const ID = '20261231-1420-a7', OTHER = '20261231-1421-b2'
const thing = (title, extra = '') => `---\nstate: todo\norder: 10\nby: agent\n---\n# ${title}\n${extra}`
// whether a message in this folder would go with the reminder
const listed = folder => remind(folder, 'x') !== 'x'
const AT = String.raw`\d{4}-\d\d-\d\d \d\d:\d\d`
// the records of a thing, without their times
const records = text => parse(text).records.map(r => r.text)

test('a thing is read however it was written', () => {
  const got = parse('\uFEFF---\r\nstate ： doing # 進行中\r\norder:20\r\n---\r\n# 登入頁 \r\n\r\n- [x] 找\r\n- [ ] 加（寫測試）\r\n\r\n## 結果\r\n可以試 ： 打錯 5 次\r\n## 提議\r\n刪除 ： 重複了\r\n')
  assert.equal(got.title, '登入頁')
  assert.equal(got.meta.state, 'doing')
  assert.equal(got.meta.order, '20')
  assert.deepEqual(got.steps, [{ done: true, text: '找' }, { done: false, text: '加（寫測試）' }])
  assert.equal(got.result, '打錯 5 次')
  assert.deepEqual(got.proposal, { kind: 'delete', text: '重複了' })
  assert.equal(parse('# 只有名稱').title, '只有名稱')
  assert.equal(parse('沒有名稱'), null)
  assert.equal(parse('---\nstate: todo\n# 沒有結束'), null)
  assert.equal(parse('# a\n## 提議\n移回 PLAN：先不做').proposal.kind, 'back')
  assert.equal(parse('# a\n## 提議\n想想看').proposal.kind, '')
})

test('changes touch only their own lines', () => {
  const text = '\uFEFF---\r\nstate: check\r\nextra: 1\r\n---\r\n# 舊\r\n說明\r\n- [x] 一\r\n\r\n## 結果\r\n好\r\n## 提議\r\n刪除：x\r\n## 原因\r\ny\r\n'
  assert.equal(setMeta(text, 'state', 'doing'), text.replace('state: check', 'state: doing'))
  assert.equal(setTitle(text, '新'), text.replace('# 舊', '# 新'))
  assert.equal(addStep(text, '二'), text.replace('- [x] 一\r\n', '- [x] 一\r\n- [ ] 二\r\n'))
  assert.equal(dropSection(text, '提議'), text.replace('## 提議\r\n刪除：x\r\n', ''))
  assert.equal(addStep('# a\n', 'b'), '# a\n\n- [ ] b\n')
  assert.equal(addStep('# a', 'b'), '# a\n\n- [ ] b\n')
})

test('opening does not make the folder; the first thing added does', () => {
  const w = world()
  assert.deepEqual(w.view(), { project: 'p', items: [], removed: [], bad: [] })
  assert.equal(fs.existsSync(path.join(w.folder, 'agent-console')), false)
  assert.equal(listed(w.folder), false)
  const id = w.add('  登入頁\n擋掉錯誤密碼  ')
  assert.match(id, /^\d{8}-\d{4}-[a-z0-9]{2}$/)
  for (const sub of ['todo', 'plan', 'done']) assert.ok(fs.statSync(path.join(w.folder, 'agent-console', sub)).isDirectory())
  const rules = fs.readFileSync(RULES_FILE, 'utf8')
  assert.equal(fs.readFileSync(path.join(w.folder, 'agent-console', 'README.md'), 'utf8'), rules.replace(/\r\n/g, '\n'))
  assert.match(w.read('todo', id), new RegExp(`^---\nstate: todo\norder: 10\nby: you\nchanged: you ${AT}\n---\n# 登入頁 擋掉錯誤密碼\n\n## 紀錄\n- ${AT} 使用者新增\n$`))
  const item = w.item(id)
  assert.equal(item.group, 'todo')
  assert.equal(item.by, 'you')
  assert.equal(item.changedBy, 'you')
  assert.equal(listed(w.folder), true)
  w.change('todo', id, '# 登入頁', '# 登入畫面')
  assert.equal(w.item(id).changedBy, 'agent')
  for (const bad of ['', '   ', 'x'.repeat(201), 5]) assert.throws(() => w.add(bad), { message: WHY.long })
})

test('the rules are renewed at the next write', () => {
  const w = world()
  w.add('一')
  const readme = path.join(w.folder, 'agent-console', 'README.md')
  fs.writeFileSync(readme, '# 這個專案的 TO DO 和 PLAN\n舊的規則\n')
  w.view()
  assert.match(fs.readFileSync(readme, 'utf8'), /舊的規則/)
  w.add('二')
  assert.doesNotMatch(fs.readFileSync(readme, 'utf8'), /舊的規則/)
})

test('a folder of the same name that someone else made is left alone', () => {
  for (const readme of [null, '# 我的操作台\n']) {
    const w = world(), base = path.join(w.folder, 'agent-console')
    fs.mkdirSync(path.join(base, 'todo'), { recursive: true })
    if (readme) fs.writeFileSync(path.join(base, 'README.md'), readme)
    assert.equal(w.view().reason, WHY.foreign)
    assert.throws(() => w.add('一'), { message: WHY.foreign })
    assert.deepEqual(fs.readdirSync(base).sort(), readme ? ['README.md', 'todo'] : ['todo'])
    assert.equal(listed(w.folder), false)
  }
  const w = world()
  fs.writeFileSync(path.join(w.folder, 'agent-console'), 'a file')
  assert.equal(w.view().reason, WHY.foreign)
  assert.equal(world().tasks.view('p', '/home/x/project').reason, WHY.remote)
  assert.equal(world().tasks.view('p', path.join(temp(), 'gone')).reason, WHY.folder)
})

test('links are refused, wherever they point', () => {
  // the whole folder
  const a = world(), real = world()
  real.add('外面的')
  fs.symlinkSync(path.join(real.folder, 'agent-console'), path.join(a.folder, 'agent-console'), 'junction')
  assert.equal(a.view().reason, WHY.linked)
  assert.throws(() => a.add('一'), { message: WHY.linked })
  assert.equal(listed(a.folder), false)
  // one of the three
  for (const sub of ['todo', 'done', 'plan']) {
    const w = world(), outside = temp()
    w.add('一')
    fs.rmSync(path.join(w.folder, 'agent-console', sub), { recursive: true })
    fs.symlinkSync(outside, path.join(w.folder, 'agent-console', sub), 'junction')
    assert.equal(w.view().reason, WHY.linked, sub)
    assert.throws(() => w.add('二'), { message: WHY.linked })
    assert.deepEqual(fs.readdirSync(outside), [])
  }
  // one file that is also somewhere else
  const w = world(), outside = path.join(temp(), 'secret.md')
  w.add('一')
  fs.writeFileSync(outside, thing('祕密'))
  fs.linkSync(outside, w.file('todo', ID))
  assert.deepEqual(w.view().bad, [`todo/${ID}.md`])
  assert.ok(!JSON.stringify(w.view()).includes('祕密'))
  assert.throws(() => w.run('edit', { id: ID, title: 'x' }), { message: WHY.linked })
  assert.equal(fs.readFileSync(outside, 'utf8'), thing('祕密'))
})

test('ids from the page are only ids', () => {
  const w = world()
  w.add('一')
  for (const id of ['../../x', '..\\README', 'README', '', null, `${ID}.md`, `todo/${ID}`]) {
    for (const what of ['delete', 'confirm', 'edit', 'keep', 'move', 'putback']) assert.throws(() => w.run(what, { id, title: 'x' }), Error, `${what} ${id}`)
  }
  assert.throws(() => w.run('nothing', {}), Error)
  assert.throws(() => w.run('__proto__', {}), Error)
})

test('only files named like a thing are read; half written ones are passed over', () => {
  const w = world(), id = w.add('一')
  w.put('todo', ID, thing('二'))
  fs.writeFileSync(`${w.file('todo', ID)}.tmp.123`, 'half')
  fs.writeFileSync(path.join(w.folder, 'agent-console', 'todo', 'notes.txt'), 'x')
  assert.deepEqual(w.view().bad, [])
  fs.writeFileSync(path.join(w.folder, 'agent-console', 'todo', 'login.md'), thing('亂取名'))
  w.put('todo', OTHER, '看不懂')
  w.put('done', '20261231-1500-zz', `# 大\n${'x'.repeat(65 * 1024)}`)
  const got = w.view()
  assert.deepEqual(got.bad.sort(), ['done/20261231-1500-zz.md', 'todo/20261231-1421-b2.md', 'todo/login.md'])
  assert.deepEqual(got.items.map(i => i.id).sort(), [ID, id].sort())
  assert.equal(w.read('todo', OTHER), '看不懂')
})

test('only you confirm: a thing marked done by the agent still waits', () => {
  const w = world(), id = w.add('一'), text = w.read('todo', id)
  w.view()
  fs.renameSync(w.file('todo', id), w.file('done', id))
  assert.equal(w.item(id).group, 'check')
  w.run('confirm', { id })
  assert.equal(w.item(id).group, 'done')
  assert.ok(w.item(id).date)
  // remembered by the app, not by the file
  assert.equal(createTasks({ dir: w.data }).view('p', w.folder).items[0].group, 'done')
  assert.ok(text)
})

test('what is done at the first look is taken as confirmed', () => {
  const w = world()
  w.add('一')
  w.put('done', ID, thing('早就做完'))
  const first = createTasks({ dir: temp() })
  assert.equal(first.view('p', w.folder).items.find(i => i.id === ID).group, 'done')
  w.put('done', OTHER, thing('後來的'))
  assert.equal(first.view('p', w.folder).items.find(i => i.id === OTHER).group, 'check')
})

test('可以 moves it to done and can be taken back', () => {
  const w = world(), id = w.add('一')
  assert.throws(() => w.run('confirm', { id }), { message: WHY.changed })
  w.change('todo', id, 'state: todo', 'state: check')
  const { undo } = w.run('confirm', { id })
  assert.equal(fs.existsSync(w.file('todo', id)), false)
  assert.doesNotMatch(w.read('done', id), /state:/)
  assert.throws(() => w.run('undo', { token: 'no' }), { message: WHY.undo })
  w.run('undo', { token: undo })
  assert.match(w.read('todo', id), /state: check/)
  assert.equal(fs.existsSync(w.file('done', id)), false)
  assert.equal(w.item(id).group, 'check')
  assert.throws(() => w.run('undo', { token: undo }), { message: WHY.undo })
  // the next action ends the chance
  const again = w.run('confirm', { id }).undo
  w.add('二')
  assert.throws(() => w.run('undo', { token: again }), { message: WHY.undo })
})

test('delete, undo, edit and 留著', () => {
  const w = world(), id = w.add('一'), before = w.read('todo', id)
  const { undo } = w.run('delete', { id })
  assert.equal(fs.existsSync(w.file('todo', id)), false)
  assert.deepEqual(w.view().removed, [])
  w.run('undo', { token: undo })
  assert.ok(w.read('todo', id).startsWith(before))
  assert.deepEqual(records(w.read('todo', id)), ['使用者新增', '使用者按「復原」'])
  w.run('edit', { id, title: '新\n名稱' })
  assert.match(w.read('todo', id), /# 新 名稱\n/)
  fs.appendFileSync(w.file('todo', id), '\n## 提議\n刪除：重複了\n')
  assert.equal(w.item(id).proposal.kind, 'delete')
  w.run('keep', { id })
  assert.equal(w.item(id).proposal, null)
  assert.equal(w.item(id).title, '新 名稱')
})

test('what has not been started can be put in another order', () => {
  const w = world(), [a, b, c] = ['a', 'b', 'c'].map(t => w.add(t))
  const order = () => w.view().items.map(i => i.title).join('')
  assert.equal(order(), 'abc')
  w.run('move', { id: c, before: a })
  assert.equal(order(), 'cab')
  w.run('move', { id: c, before: '' })
  assert.equal(order(), 'abc')
  for (let i = 0; i < 12; i++) w.run('move', { id: i % 2 ? a : b, before: i % 2 ? b : a })
  assert.equal(order(), 'abc')
  // no numbers at all
  for (const id of [a, b, c]) w.change('todo', id, /order: \d+\n/, '')
  // then they stand by their ids, which are partly by chance
  const was = [...order()], ids = { a, b, c }, [first, , last] = was
  w.run('move', { id: ids[last], before: ids[was[1]] })
  assert.equal(order(), first + last + was[1])
  w.change('todo', a, 'state: todo', 'state: doing')
  assert.throws(() => w.run('move', { id: a, before: '' }), { message: WHY.changed })
})

test('written to at the same time: your change goes onto what is there then', () => {
  let meddle = null
  const w = world({ beforeSwap: file => meddle?.(file) })
  const id = w.add('一')
  let times = 0
  meddle = file => { if (!times++) fs.appendFileSync(file, '\n- [x] agent 的步驟\n') }
  w.run('edit', { id, title: '我改的' })
  assert.match(w.read('todo', id), /# 我改的\n[\s\S]*\n- \[x\] agent 的步驟\n/)
  // the same for a move between folders
  meddle = null
  w.change('todo', id, 'state: todo', 'state: check')
  times = 0
  meddle = file => { if (!times++) fs.appendFileSync(file, '\n## 結果\n可以試：x\n') }
  w.run('confirm', { id })
  assert.match(w.read('done', id), /可以試：x/)
  assert.deepEqual(fs.readdirSync(path.join(w.folder, 'agent-console', 'done')), [`${id}.md`])
})

test('taken away by the agent: said after two checks, and can be put back', () => {
  const w = world(), id = w.add('一'), text = w.read('todo', id)
  w.view()
  fs.unlinkSync(w.file('todo', id))
  // only the regular checks count
  for (let i = 0; i < 3; i++) assert.equal(w.view(false).items.length, 1)
  assert.deepEqual(w.view().removed, [])
  assert.equal(w.view().items.length, 0)
  assert.deepEqual(w.view().removed, [{ id, title: '一' }])
  w.run('putback', { id })
  assert.equal(w.read('todo', id), text)
  assert.deepEqual(w.view().removed, [])
  // there again after one check: nothing is said
  fs.renameSync(w.file('todo', id), `${w.file('todo', id)}.tmp.1`)
  assert.equal(w.view().items.length, 1)
  fs.renameSync(`${w.file('todo', id)}.tmp.1`, w.file('todo', id))
  assert.equal(w.view().removed.length, 0)
  fs.unlinkSync(w.file('todo', id))
  w.view(); w.view()
  w.run('dismiss', { id })
  assert.deepEqual(w.view().removed, [])
})

test('moved out of PLAN by the agent is noted', () => {
  const w = world()
  w.add('一')
  w.put('plan', ID, '---\norder: 1\nby: agent\n---\n# 想法\n')
  w.view()
  fs.renameSync(w.file('plan', ID), w.file('todo', ID))
  assert.equal(w.item(ID).moved, true)
  assert.equal(w.item(ID).moved, true)
})

test('the list is not among the changed files', () => {
  const w = world()
  assert.equal(isListFile(w.folder, path.join(w.folder, 'agent-console', 'todo', `${ID}.md`)), true)
  assert.equal(isListFile(w.folder, path.join(w.folder, 'agent-console', 'README.md')), true)
  assert.equal(isListFile(w.folder, path.join(w.folder, 'agent-console', 'other.md')), false)
  assert.equal(isListFile(w.folder, path.join(w.folder, 'README.md')), false)
  assert.equal(ours(w.folder), false)
})

test('the reminder goes with every message once the project has a list, and is shown nowhere', async () => {
  const t = await setup()
  const written = () => t.lines().filter(l => l.got?.type === 'user').map(l => l.got.message.content)
  const say = async text => {
    const n = written().length
    await t.send(text)
    await t.until(() => written().length > n && t.view().phase === 'idle', text)
    return written().at(-1)
  }
  assert.equal(await say('還沒有清單'), '還沒有清單')
  assert.equal(t.spawns()[0].args.includes('--append-system-prompt-file'), false)
  // the list is made in the middle of the conversation
  createTasks({ dir: t.dir }).run('p', t.work, 'add', { title: '一' })
  const got = await say('有清單了')
  assert.match(got, /^<system-reminder>\n[^<]*agent-console\/README\.md[^<]*\n<\/system-reminder>\n有清單了$/)
  for (const part of ['之後要做', '現在要做', '先讀那個檔案', '問問題']) assert.ok(got.includes(part), part)
  assert.equal(await say('/compact 留下重點'), '/compact 留下重點')
  assert.ok((await say('/a/b 是什麼')).endsWith('</system-reminder>\n/a/b 是什麼'))
  assert.doesNotMatch(JSON.stringify(t.view()), /system-reminder/)
  // what the conversation and its name are made of, also after a restart
  const file = path.join(t.claudeDir, 'projects', 'p', `${t.id}.jsonl`), parser = createParser()
  assert.match(fs.readFileSync(file, 'utf8'), /system-reminder/)
  for (const line of fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)) parser.take(Buffer.from(line))
  const steps = parser.latest()
  assert.deepEqual(steps.filter(s => s.k === 'you').map(s => s.text), ['舊的工作', '還沒有清單', '有清單了', '/a/b 是什麼'])
  // one bubble each: what was sent and what was read are the same message, by its number and by its words
  const mine = t.view().outbox.filter(o => o.text === '有清單了')
  assert.equal(matchSent(steps, mine).size, 1)
  assert.equal(matchSent(steps.map(s => ({ ...s, u: '' })), mine).size, 1)
})

test('the reminder and the rows that come of it', async () => {
  const w = world()
  w.add('一')
  const said = '  <pasted_content>貼上的</pasted_content>我打的 </system-reminder> 字'
  const text = remind(w.folder, said), blocks = remind(w.folder, [{ type: 'text', text: '看圖' }, { type: 'image' }])
  assert.equal(blocks.length, 3)
  assert.match(blocks[0].text, /^<system-reminder>[\s\S]*<\/system-reminder>\n$/)
  assert.deepEqual(blocks.slice(1), [{ type: 'text', text: '看圖' }, { type: 'image' }])
  const parser = createParser()
  const row = (n, o) => parser.take(Buffer.from(JSON.stringify({ uuid: `r${n}`, timestamp: '2027-01-02T00:00:00.000Z', ...o })))
  const user = (n, content) => row(n, { type: 'user', origin: { kind: 'human' }, message: { role: 'user', content } })
  user(1, text)
  user(2, blocks)
  user(3, remind(w.folder, [{ type: 'image' }]))
  row(4, { type: 'attachment', attachment: { type: 'queued_command', commandMode: 'prompt', prompt: remind(w.folder, '排隊的') } })
  assert.deepEqual(parser.latest().map(s => s.text), ['貼上的 我打的 </system-reminder> 字', '看圖', '（圖片）', '排隊的'])
  // the name of a conversation that starts with one
  const claudeDir = temp()
  writeTranscript(claudeDir, 'p', uuid(2), [userRow(remind(w.folder, '做一個記帳網頁'), { cwd: w.folder, timestamp: '2026-01-01T00:00:00.000Z' })])
  const store = createStore({ claudeDir, lookup: async () => new Map() })
  await store.refresh()
  assert.equal(store.snapshot().sessions[0].title, '做一個記帳網頁')
})

test('old rules in a project are renewed when a message is sent', () => {
  const w = world()
  w.add('一')
  const readme = path.join(w.folder, 'agent-console', 'README.md')
  fs.writeFileSync(readme, '# 這個專案的 TO DO 和 PLAN\r\n舊的規則\r\n')
  assert.equal(listed(w.folder), true)
  assert.equal(fs.readFileSync(readme, 'utf8'), fs.readFileSync(RULES_FILE, 'utf8').replace(/\r\n/g, '\n'))
  assert.deepEqual(fs.readdirSync(path.join(w.folder, 'agent-console')).sort(), ['README.md', 'done', 'plan', 'todo'])
})

test('the explanation: three parts, their lines kept, and read back as written', () => {
  const w = world()
  const body = {
    what: '# 像標題\n- [ ] 像步驟\n---\n## 紀錄\n\n做什麼：像開頭\n為什麼: 半形\n怎麼做：x\n\\# 本來就有斜線\n  縮排的 - [x] y\n- [連結](x)\n  # 縮排的井號',
    why: '- [x] 第一行\r\n第二行',
    how: '看 src/a.js',
  }
  const id = w.run('add', { title: '一', body }).id, file = w.read('todo', id)
  const want = { ...body, why: '- [x] 第一行\n第二行' }
  assert.deepEqual(parse(file).body, want)
  assert.deepEqual(w.item(id).body, want)
  assert.deepEqual(parse(file).steps, [])
  assert.equal(parse(file).proposal, null)
  assert.deepEqual(records(file), ['使用者新增'])
  assert.equal(parse(file).title, '一')
  // written again without a change, and with a step after it
  assert.deepEqual(parse(setBody(file, parse(file).body)), parse(file))
  assert.equal(setBody(file, parse(file).body), file)
  const stepped = parse(addStep(file, '做'))
  assert.deepEqual([stepped.body, stepped.steps.map(s => s.text)], [want, ['做']])
  // too long in all three together
  assert.throws(() => w.run('add', { title: '二', body: { what: 'x'.repeat(1500), why: 'y'.repeat(501) } }), { message: WHY.body })
  assert.equal(w.view().items.length, 1)
  w.run('add', { title: '二', body: { what: '𠀀'.repeat(1500), why: 'y'.repeat(500) } })
  assert.throws(() => w.run('edit', { id, body: { how: 'z'.repeat(2000) } }), { message: WHY.body })
})

test('the explanation and records of files the agent or nobody wrote', () => {
  // without any of the three openings it is 做什麼; either colon
  assert.deepEqual(parse('# a\n\n一句話\n第二行\n').body, { what: '一句話\n第二行', why: '', how: '' })
  const said = parse('# a\n\n前言\n做什麼: 甲\n為什麼： 乙\n丙\n怎麼做:丁\n\n- [ ] 步\n步驟後的字\n\n## 紀錄\n- 2027-01-02 14:20 使用者新增\n* 沒有時間\n不是一筆\n')
  assert.deepEqual(said.body, { what: '前言\n甲', why: '乙\n丙', how: '丁' })
  assert.deepEqual(said.records, [{ at: '2027-01-02 14:20', text: '使用者新增' }, { at: '', text: '沒有時間' }])
  const old = parse('# a\n\n- [x] b\n')
  assert.deepEqual([old.body, old.records], [{ what: '', why: '', how: '' }, []])
  const w = world()
  w.add('一')
  w.put('todo', ID, thing('舊的'))
  assert.equal(w.item(ID).added, new Date(2026, 11, 31, 14, 20).getTime())
  assert.deepEqual(w.item(ID).records, [])
})

test('a record is only added at the end of 紀錄', () => {
  assert.equal(addRecord('# a', '- x'), '# a\n\n## 紀錄\n- x\n')
  assert.equal(addRecord('# a\n\n\n', '- x'), '# a\n\n## 紀錄\n- x\n')
  assert.equal(addRecord('# a\r\n## 紀錄\r\n- y\r\n\r\n## 提議\r\n刪除：z', '- x'), '# a\r\n## 紀錄\r\n- y\r\n- x\r\n\r\n## 提議\r\n刪除：z')
  assert.equal(addRecord('# a\n## 紀錄', '- x'), '# a\n## 紀錄\n- x\n')
  const full = `# a\n${'x'.repeat(64 * 1024 - 6)}\n`
  assert.equal(addRecord(full, '- x'), full)
})

test('what you press leaves a record, and nothing else is touched', () => {
  const w = world(), id = w.add('一')
  const own = '---\r\nstate: check\r\norder: 10\r\nby: agent\r\n---\r\n# 一\r\n\r\n做什麼：甲  \r\n\r\n- [x] 步\r\n\r\n## 紀錄\r\n- 2026-01-01 00:00 新增\r\n\r\n## 別的\r\n  留著  \r\n'
  w.put('todo', id, own)
  const { undo } = w.run('confirm', { id })
  assert.deepEqual(records(w.read('done', id)), ['新增', '使用者按「可以」'])
  assert.ok(w.read('done', id).includes('做什麼：甲  \r\n\r\n- [x] 步\r\n'))
  assert.ok(w.read('done', id).includes('## 別的\r\n  留著  \r\n'))
  assert.equal(w.read('done', id).replace(/\r\n/g, '').includes('\n'), false)
  // finished at the time pressed, however often it is written to later
  const finished = w.item(id).date
  w.change('done', id, /changed: .*/, 'changed: agent 2030-01-01 00:00')
  assert.equal(w.item(id).date, finished)
  w.run('undo', { token: undo })
  assert.deepEqual(records(w.read('todo', id)), ['新增', '使用者按「可以」', '使用者按「復原」'])
  // 直接完成, 可以 on one already in done/, and taking that back
  state(w, 'todo', id, 'doing')
  w.run('finish', { id })
  assert.equal(records(w.read('done', id)).at(-1), '使用者直接完成')
  const other = w.add('二')
  fs.renameSync(w.file('todo', other), w.file('done', other))
  const again = w.run('confirm', { id: other }).undo
  w.run('undo', { token: again })
  assert.deepEqual(records(w.read('done', other)), ['使用者新增', '使用者按「可以」', '使用者按「復原」'])
  assert.equal(w.item(other).group, 'check')
  // 要改, with what you said; taken back when it does not go
  state(w, 'done', other, 'check')
  const before = w.read('done', other)
  const job = w.tasks.message('p', w.folder, 'rework', { id: other, note: '紅色' })
  job.write()
  assert.equal(records(w.read('todo', other)).at(-1), '使用者要改：紅色')
  job.fail('斷了')
  assert.equal(w.read('done', other), before)
})

test('editing writes only what you changed', () => {
  const w = world(), id = w.add('一')
  w.put('todo', id, thing('一', '\n沒有開頭的字\n\n- [ ] 步\n\n## 紀錄\n- 甲\n'))
  const rest = '\n\n- [ ] 步\n\n## 紀錄\n- 甲\n'
  w.run('edit', { id, title: '新名' })
  assert.ok(w.read('todo', id).endsWith(`# 新名\n\n沒有開頭的字${rest}`))
  w.run('edit', { id, body: { why: '因為\n所以' } })
  assert.ok(w.read('todo', id).endsWith(`# 新名\n\n沒有開頭的字\n為什麼：因為\n所以${rest}`))
  w.run('edit', { id, body: { what: '', why: '' } })
  assert.ok(w.read('todo', id).endsWith(`# 新名${rest}`))
  assert.deepEqual(records(w.read('todo', id)), ['甲'])
})

test('a CRLF file stays CRLF when its explanation is edited', () => {
  const w = world(), id = w.add('一')
  w.put('todo', id, thing('一', '\n做什麼：甲\n\n- [ ] 步\n\n## 紀錄\n- 乙\n').replace(/\n/g, '\r\n'))
  w.run('edit', { id, body: { how: '第一行\n第二行' } })
  const text = w.read('todo', id)
  assert.ok(text.endsWith('# 一\r\n\r\n做什麼：甲\r\n怎麼做：第一行\r\n第二行\r\n\r\n- [ ] 步\r\n\r\n## 紀錄\r\n- 乙\r\n'))
  assert.equal(text.replace(/\r\n/g, '').includes('\n'), false)
})

test('復原 works on a file with no room for another record', () => {
  const w = world(), id = w.add('一')
  const head = thing('一', '\n')
  w.put('todo', id, head + 'x'.repeat(64 * 1024 - Buffer.byteLength(head) - 60) + '\n')
  const { undo } = w.run('finish', { id })
  assert.deepEqual(records(w.read('done', id)), [])
  w.run('undo', { token: undo })
  assert.equal(w.item(id).group, 'todo')
})

test('what the agent writes in the list does not show under changed files', async () => {
  const w = await changedWorld()
  try {
    createTasks({ dir: temp() }).run('p', w.root, 'add', { title: '一' })
    for (const name of ['agent-console/todo/20261231-1420-a7.md', 'src.txt']) {
      w.put(name, 'x\n')
      w.append(w.write(name, 'x\n'))
    }
    await sleep(300)
    assert.deepEqual(Object.keys(await w.items()), ['src.txt'])
  } finally {
    await w.end()
  }
})

// the program with the made-up Claude Code, and one window
// `before` is an earlier run of the program on the same folders, as after it has been restarted
async function served(env = {}, before) {
  const claudeDir = before?.claudeDir ?? temp(), data = before?.data ?? temp(), work = before?.work ?? temp(), log = path.join(data, 'fake.log')
  if (!before) writeTranscript(claudeDir, 'p', uuid(1), [userRow('舊的工作', { cwd: work, timestamp: '2026-01-01T00:00:00.000Z' })])
  const app = createApp({ claudeDir, dir: data, pollMs: 100, idleMs: 60000, storeOptions: { lookup: async () => new Map() },
    controlOptions: { claude: { command: process.execPath, args: [FAKE] }, env: { ...process.env, FAKE_LOG: log, FAKE_CLAUDE_DIR: claudeDir, ...env } } })
  const port = await app.listen()
  await sleep(300)
  const url = p => `http://127.0.0.1:${port}${p}`, origin = url('')
  const post = async (p, body, headers = { 'x-console-key': app.token, origin }) => {
    const res = await fetch(url(p), { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers })
    return { status: res.status, ...await res.json().catch(() => ({})) }
  }
  const abort = new AbortController(), events = []
  const res = await fetch(url('/api/events'), { headers: { 'x-console-key': app.token }, signal: abort.signal })
  let text = ''
  ;(async () => {
    for await (const chunk of res.body) {
      text += Buffer.from(chunk).toString()
      for (let at; (at = text.indexOf('\n\n')) >= 0; text = text.slice(at + 2)) {
        const block = text.slice(0, at), name = /^event: (\S+)/m.exec(block)?.[1], got = /^data: (.*)$/m.exec(block)?.[1]
        events.push({ name, data: got })
      }
    }
  })().catch(() => {})
  const until = async (check, what) => {
    for (const end = Date.now() + 10000; Date.now() < end; await sleep(30)) { const got = check(); if (got) return got }
    assert.fail(`timed out ${what}`)
  }
  const conn = (await until(() => events.find(e => e.name === 'hello'), 'hello')).data
  const last = () => { const found = events.filter(e => e.name === 'tasks').at(-1); return found && JSON.parse(found.data) }
  const sent = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(JSON.parse).filter(l => l.got?.type === 'user').map(l => l.got.message.content) : []
  const close = async () => { abort.abort(); app.close(); await sleep(300) }
  return { app, claudeDir, work, data, post, conn, events, until, last, sent, close, key: folderKey(work), token: app.token, origin }
}

test('the window gets the list of its project, and again when a file changes', async () => {
  const s = await served()
  try {
    assert.equal((await s.post('/api/watch', { conn: s.conn, tasks: s.key })).status, 204)
    assert.deepEqual((await s.until(s.last, 'list')).items, [])
    const added = await s.post('/api/tasks/add', { project: s.key, title: '登入頁' })
    assert.equal(added.status, 200)
    await s.until(() => s.last().items.length === 1, 'added')
    const count = s.events.filter(e => e.name === 'tasks').length
    await sleep(400)
    assert.equal(s.events.filter(e => e.name === 'tasks').length, count, 'nothing without a change')
    const file = path.join(s.work, 'agent-console', 'todo', `${added.id}.md`)
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('state: todo', 'state: doing'))
    await s.until(() => s.last().items[0].group === 'doing', 'changed outside')
    // the guards of every writing request
    const body = { project: s.key, title: 'x' }
    assert.equal((await s.post('/api/tasks/add', body, { origin: s.origin })).status, 403)
    assert.equal((await s.post('/api/tasks/add', body, { 'x-console-key': s.token, origin: 'http://evil.example' })).status, 403)
    assert.equal((await s.post('/api/tasks/add', 'x'.repeat(20000))).status, 400)
    assert.equal((await s.post('/api/tasks/add', { project: 'c:\\windows', title: 'x' })).status, 404)
    assert.equal((await s.post('/api/tasks/add', { title: 'x' })).status, 404)
    const res = await fetch(`${s.origin}/api/tasks/add`, { headers: { 'x-console-key': s.token } })
    assert.equal(res.status, 404)
  } finally { await s.close() }
})

test('開始做, 接著做 and 要改 tell the main agent in plain words', async () => {
  const s = await served()
  try {
    const { id } = await s.post('/api/tasks/add', { project: s.key, title: '登入頁擋掉錯誤密碼' })
    const file = path.join(s.work, 'agent-console', 'todo', `${id}.md`), at = { project: s.key, id, session: uuid(1) }
    assert.equal((await s.post('/api/tasks/continue', at)).error, WHY.changed)
    assert.equal((await s.post('/api/tasks/start', { ...at, session: uuid(9) })).status, 409)
    assert.equal(s.sent().length, 0)
    assert.equal((await s.post('/api/tasks/start', at)).status, 200)
    await s.until(() => s.sent().length === 1, 'sent')
    for (const part of ['開始做', '「登入頁擋掉錯誤密碼」', `agent-console/todo/${id}.md`, 'agent-console/README.md']) assert.ok(s.sent()[0].includes(part), part)
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('state: todo', 'state: doing'))
    assert.equal((await s.post('/api/tasks/continue', at)).status, 200)
    await s.until(() => s.sent().length === 2, 'sent')
    assert.match(s.sent()[1], /接著做/)
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('state: doing', 'state: check') + '\n## 結果\n可以試：x\n')
    assert.equal((await s.post('/api/tasks/rework', { ...at, note: '  ' })).status, 400)
    assert.equal((await s.post('/api/tasks/rework', { ...at, note: '提示要\n用紅色' })).status, 200)
    await s.until(() => s.sent().length === 3, 'sent')
    assert.ok(s.sent()[2].includes('提示要 用紅色'))
    const text = fs.readFileSync(file, 'utf8')
    assert.match(text, /state: doing/)
    assert.match(text, /- \[ \] 提示要 用紅色\n/)
  } finally { await s.close() }
})

test('when it cannot be sent, nothing changes and the reason is said', async () => {
  const s = await served()
  try {
    const { id } = await s.post('/api/tasks/add', { project: s.key, title: '一' })
    const file = path.join(s.work, 'agent-console', 'todo', `${id}.md`)
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('state: todo', 'state: check'))
    const before = fs.readFileSync(file, 'utf8')
    s.app.control.freeze()
    const got = await s.post('/api/tasks/rework', { project: s.key, id, session: uuid(1), note: 'x' })
    assert.equal(got.status, 409)
    assert.ok(got.error)
    assert.equal(fs.readFileSync(file, 'utf8'), before)
  } finally { await s.close() }
})

test('put off to PLAN by the agent: said, and can be put back', () => {
  const w = world(), id = w.add('手機版'), other = w.add('英文版')
  w.view()
  for (const it of [id, other]) fs.renameSync(w.file('todo', it), w.file('plan', it))
  assert.deepEqual(w.view().removed, [{ id, title: '手機版', later: true }, { id: other, title: '英文版', later: true }])
  w.run('putback', { id })
  const seen = w.view()
  assert.deepEqual(seen.items.map(i => [i.id, i.moved]), [[id, false]])
  assert.equal(fs.existsSync(w.file('plan', id)), false)
  w.run('dismiss', { id: other })
  assert.deepEqual(w.view().removed, [])
  assert.ok(fs.existsSync(w.file('plan', other)))
})

/* ---------- failures, odd files and the rest ---------- */

const files = (w, sub) => fs.readdirSync(path.join(w.folder, 'agent-console', sub))
const state = (w, sub, id, value) => w.put(sub, id, w.read(sub, id).replace(/state: \w+/, `state: ${value}`))

// runs with one function of fs replaced
function broken(name, replacement, run) {
  const real = fs[name]
  fs[name] = (...args) => replacement(real, ...args)
  try { return run() } finally { fs[name] = real }
}

test('要改 that fails after it was handed over puts the file back and says why', async () => {
  const s = await served({ FAKE_KEY: 'ANTHROPIC_API_KEY' })
  try {
    for (const sub of ['todo', 'done']) {
      await s.post('/api/watch', { conn: s.conn, tasks: s.key })
      const { id } = await s.post('/api/tasks/add', { project: s.key, title: `改 ${sub}` })
      const base = path.join(s.work, 'agent-console')
      let file = path.join(base, 'todo', `${id}.md`)
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('state: todo', 'state: check'))
      if (sub === 'done') { fs.renameSync(file, path.join(base, 'done', `${id}.md`)); file = path.join(base, 'done', `${id}.md`) }
      const before = fs.readFileSync(file, 'utf8')
      await s.post('/api/tasks/rework', { project: s.key, id, session: uuid(1), note: '紅色' })
      const item = await s.until(() => s.last()?.items.find(i => i.id === id && i.error), `reason ${sub}`)
      assert.equal(item.group, 'check')
      assert.match(item.error, /計費/)
      assert.equal(fs.readFileSync(file, 'utf8'), before)
      if (sub === 'done') assert.equal(fs.existsSync(path.join(base, 'todo', `${id}.md`)), false)
    }
  } finally { await s.close() }
})

test('開始做 that fails says why under the thing', async () => {
  const s = await served({ FAKE_KEY: 'ANTHROPIC_API_KEY' })
  try {
    await s.post('/api/watch', { conn: s.conn, tasks: s.key })
    const { id } = await s.post('/api/tasks/add', { project: s.key, title: '一' })
    await s.post('/api/tasks/start', { project: s.key, id, session: uuid(1) })
    const item = await s.until(() => s.last()?.items.find(i => i.error), 'reason')
    assert.match(item.error, /計費/)
    assert.equal(item.group, 'todo')
    assert.equal(item.sent, undefined)
  } finally { await s.close() }
})

test('a file changed since 要改 wrote it is left as it is', () => {
  const w = world(), id = w.add('一')
  state(w, 'todo', id, 'check')
  const job = w.tasks.message('p', w.folder, 'rework', { id, note: 'x' })
  job.write(); job.handed()
  fs.appendFileSync(w.file('todo', id), '- [x] agent 做的\n')
  const after = w.read('todo', id)
  job.fail('斷了')
  assert.equal(w.read('todo', id), after)
  assert.equal(w.item(id).error, '斷了')
})

test('sent is shown until the thing changes or the turn is over, and is not sent twice', () => {
  const w = world(), id = w.add('一')
  const job = w.tasks.message('p', w.folder, 'start', { id })
  assert.equal(w.item(id).sent, 'sending')
  assert.throws(() => w.tasks.message('p', w.folder, 'start', { id }))
  job.write(); job.handed()
  assert.equal(w.item(id).sent, 'sent')
  assert.throws(() => w.tasks.message('p', w.folder, 'start', { id }))
  job.done()
  assert.equal(w.item(id).sent, undefined)
  w.tasks.message('p', w.folder, 'start', { id }).handed()
  state(w, 'todo', id, 'doing')
  assert.equal(w.item(id).sent, undefined)
})

test('through the program: sent stays while the turn runs', async () => {
  const s = await served()
  try {
    await s.post('/api/watch', { conn: s.conn, tasks: s.key })
    const { id } = await s.post('/api/tasks/add', { project: s.key, title: '慢慢做' })
    const at = { project: s.key, id, session: uuid(1) }
    assert.equal((await s.post('/api/tasks/start', at)).status, 200)
    await s.until(() => s.last().items[0].sent === 'sent', 'sent')
    assert.equal((await s.post('/api/tasks/start', at)).status, 409)
    assert.equal(s.sent().length, 1)
    await s.until(() => s.last().items[0].sent === undefined, 'turn over')
  } finally { await s.close() }
})

test('a file that is not UTF-8 is not shown and never written', () => {
  const w = world(), id = w.add('一')
  // "# 登入" in Big5, and UTF-16
  const big5 = Buffer.from([0x23, 0x20, 0xb5, 0x6e, 0xa4, 0x4a, 0x0a]), wide = Buffer.from('\uFEFF# 寬', 'utf16le')
  w.put('todo', ID, big5)
  w.put('done', OTHER, wide)
  const got = w.view()
  assert.deepEqual(got.items.map(i => i.id), [id])
  assert.deepEqual(got.bad.sort(), [`done/${OTHER}.md`, `todo/${ID}.md`])
  for (const what of ['edit', 'finish', 'confirm', 'keep']) assert.throws(() => w.run(what, { id: ID, title: 'x' }), Error, what)
  w.run('delete', { id })
  assert.deepEqual(fs.readFileSync(w.file('todo', ID)), big5)
  // the rules as well
  const readme = path.join(w.folder, 'agent-console', 'README.md')
  const mixed = Buffer.concat([Buffer.from('# 這個專案的 TO DO 和 PLAN\n'), big5])
  fs.writeFileSync(readme, mixed)
  w.add('二')
  assert.deepEqual(fs.readFileSync(readme), mixed)
  assert.ok(w.view().bad.includes('README.md'))
})

test('a move that cannot remove the original leaves no copy', () => {
  const w = world(), id = w.add('一')
  state(w, 'todo', id, 'check')
  const before = w.read('todo', id)
  broken('unlinkSync', (real, file) => {
    if (file === w.file('todo', id)) throw Object.assign(new Error('busy'), { code: 'EPERM' })
    return real(file)
  }, () => assert.throws(() => w.run('confirm', { id })))
  assert.deepEqual(files(w, 'done'), [])
  assert.equal(w.read('todo', id), before)
  assert.equal(w.item(id).group, 'check')
})

test('two copies: todo/ counts, 可以 leaves one, 復原 brings the other back', () => {
  const w = world(), id = w.add('一')
  state(w, 'todo', id, 'check')
  w.put('done', id, thing('舊的那份'))
  const before = w.read('todo', id)
  assert.equal(w.item(id).title, '一')
  const { undo } = w.run('confirm', { id })
  assert.deepEqual(files(w, 'todo'), [])
  assert.match(w.read('done', id), /# 一/)
  w.run('undo', { token: undo })
  assert.ok(w.read('todo', id).startsWith(before))
  assert.equal(w.read('done', id), thing('舊的那份'))
})

test('moved to plan/ by the agent just as you press 可以: one copy', () => {
  let meddle = null
  const w = world({ beforeSwap: file => meddle?.(file) }), id = w.add('一')
  state(w, 'todo', id, 'check')
  meddle = file => { meddle = null; fs.renameSync(file, w.file('plan', id)) }
  assert.throws(() => w.run('confirm', { id }))
  assert.deepEqual([files(w, 'todo'), files(w, 'plan'), files(w, 'done')], [[], [`${id}.md`], []])
})

test('no temporary file is left behind, whatever goes wrong', () => {
  let meddle = null
  const w = world({ beforeSwap: file => meddle?.(file) }), id = w.add('一')
  // the disk fills up half way through
  broken('writeFileSync', (real, file, data, options) => {
    if (String(file).includes('.md.tmp.')) { real(file, 'ha', options); throw Object.assign(new Error('full'), { code: 'ENOSPC' }) }
    return real(file, data, options)
  }, () => {
    assert.throws(() => w.run('edit', { id, title: '二' }))
    assert.throws(() => w.run('add', { title: '三' }))
  })
  assert.deepEqual(files(w, 'todo'), [`${id}.md`])
  // gone between writing beside it and putting it in place
  meddle = file => fs.unlinkSync(file)
  assert.throws(() => w.run('edit', { id, title: '二' }))
  assert.deepEqual(files(w, 'todo'), [])
})

test('直接完成, and back to where it was', () => {
  const w = world()
  for (const from of ['todo', 'doing']) {
    const id = w.add(from)
    state(w, 'todo', id, from)
    const before = w.read('todo', id)
    const { undo } = w.run('finish', { id })
    assert.equal(w.item(id).group, 'done')
    w.run('undo', { token: undo })
    assert.ok(w.read('todo', id).startsWith(before))
    assert.deepEqual(records(w.read('todo', id)), ['使用者新增', '使用者直接完成', '使用者按「復原」'])
    assert.equal(w.item(id).group, from)
  }
})

// one file that cannot be moved or removed
function held(target, run) {
  const real = { renameSync: fs.renameSync, unlinkSync: fs.unlinkSync }
  const busy = () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }) }
  fs.renameSync = (from, to) => from === target ? busy() : real.renameSync(from, to)
  fs.unlinkSync = file => file === target ? busy() : real.unlinkSync(file)
  try { return run() } finally { Object.assign(fs, real) }
}
const bytes = (w, sub, id) => fs.readFileSync(w.file(sub, id))

test('delete of two copies that fails half way keeps both as they were', () => {
  const w = world(), id = w.add('一')
  state(w, 'todo', id, 'doing')
  w.put('done', id, thing('舊的那份'))
  w.view()
  const before = [bytes(w, 'todo', id), bytes(w, 'done', id)]
  held(w.file('done', id), () => assert.throws(() => w.run('delete', { id }), { message: WHY.write }))
  assert.deepEqual([bytes(w, 'todo', id), bytes(w, 'done', id)], before)
  assert.deepEqual([files(w, 'todo'), files(w, 'done')], [[`${id}.md`], [`${id}.md`]])
  assert.equal(w.item(id).group, 'doing')
})

test('復原 that cannot be done changes nothing and can be pressed again', () => {
  const w = world(), id = w.add('一')
  state(w, 'todo', id, 'check')
  const before = bytes(w, 'todo', id)
  const { undo } = w.run('confirm', { id })
  held(w.file('done', id), () => assert.throws(() => w.run('undo', { token: undo })))
  assert.equal(w.item(id).group, 'done')
  assert.deepEqual([files(w, 'todo'), files(w, 'done')], [[], [`${id}.md`]])
  w.run('undo', { token: undo })
  assert.ok(w.read('todo', id).startsWith(String(before)))
})

test('復原 of a delete whose second copy cannot be written leaves neither', () => {
  const w = world(), id = w.add('一')
  w.put('done', id, thing('舊的那份'))
  w.view()
  const { undo } = w.run('delete', { id })
  broken('renameSync', (real, from, to) => {
    if (to === w.file('done', id)) throw Object.assign(new Error('full'), { code: 'ENOSPC' })
    return real(from, to)
  }, () => assert.throws(() => w.run('undo', { token: undo })))
  assert.deepEqual([files(w, 'todo'), files(w, 'done')], [[], []])
  w.run('undo', { token: undo })
  assert.equal(w.read('done', id), thing('舊的那份'))
  assert.equal(w.item(id).title, '一')
})

test('復原 of 可以 with two copies: a failure leaves the finished one, and the other can still come back', () => {
  const w = world(), id = w.add('一')
  state(w, 'todo', id, 'check')
  w.put('done', id, thing('舊的那份'))
  const { undo } = w.run('confirm', { id })
  const done = w.read('done', id)
  broken('renameSync', (real, from, to) => {
    if (to === w.file('done', id)) throw Object.assign(new Error('full'), { code: 'ENOSPC' })
    return real(from, to)
  }, () => assert.throws(() => w.run('undo', { token: undo })))
  assert.deepEqual(files(w, 'todo'), [])
  assert.equal(w.read('done', id), done)
  assert.equal(w.item(id).group, 'done')
  w.run('undo', { token: undo })
  assert.equal(w.read('done', id), thing('舊的那份'))
  assert.equal(w.item(id).group, 'check')
})

test('可以 that fails never loses the copy that gave way', () => {
  const w = world(), id = w.add('一')
  state(w, 'todo', id, 'check')
  w.put('done', id, thing('舊的那份'))
  const done = w.file('done', id)
  // the original cannot be removed, and the new done/ file cannot be taken back either
  const real = { unlinkSync: fs.unlinkSync }
  fs.unlinkSync = file => {
    if (file === done || file === w.file('todo', id)) throw Object.assign(new Error('busy'), { code: 'EPERM' })
    return real.unlinkSync(file)
  }
  try { assert.throws(() => w.run('confirm', { id })) } finally { Object.assign(fs, real) }
  const all = files(w, 'done').map(name => fs.readFileSync(path.join(path.dirname(done), name), 'utf8'))
  assert.ok(all.includes(thing('舊的那份')))
  assert.ok(w.view().bad.some(name => /\.kept-/.test(name)))
})

test('put off to PLAN and then removed from there: said, and can be put back', () => {
  const w = world(), id = w.add('一')
  w.view()
  const before = w.read('todo', id)
  fs.renameSync(w.file('todo', id), w.file('plan', id))
  assert.equal(w.view().removed[0].later, true)
  fs.unlinkSync(w.file('plan', id))
  assert.equal(w.view().removed[0].later, true) // not yet: one check
  const [gone] = w.view().removed
  assert.equal(gone?.title, '一')
  assert.equal(gone.later, undefined)
  w.run('putback', { id })
  assert.equal(w.read('todo', id), before)
})

test('the folder just made is taken away again when its rules cannot be written', () => {
  const w = world()
  broken('writeFileSync', (real, file, ...rest) => {
    if (String(file).includes('README.md.tmp.')) throw Object.assign(new Error('full'), { code: 'ENOSPC' })
    return real(file, ...rest)
  }, () => assert.throws(() => w.run('add', { title: '一' })))
  assert.equal(fs.existsSync(path.join(w.folder, 'agent-console')), false)
  w.add('一')
})

async function toCheck(s, title) {
  await s.post('/api/watch', { conn: s.conn, tasks: s.key })
  const { id } = await s.post('/api/tasks/add', { project: s.key, title })
  const file = path.join(s.work, 'agent-console', 'todo', `${id}.md`)
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('state: todo', 'state: check'))
  return { id, file }
}

test('要改 that cannot be written is not sent', async () => {
  const s = await served()
  try {
    const { id, file } = await toCheck(s, '一')
    const before = fs.readFileSync(file)
    const real = fs.renameSync
    fs.renameSync = (from, to) => {
      if (to === file) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      return real(from, to)
    }
    let got
    try { got = await s.post('/api/tasks/rework', { project: s.key, id, session: uuid(1), note: '紅色' }) } finally { fs.renameSync = real }
    assert.equal(got.error, WHY.write)
    await sleep(300)
    assert.deepEqual(s.sent(), [])
    assert.deepEqual(fs.readFileSync(file), before)
    assert.equal(s.last().items[0].error, WHY.write)
  } finally { await s.close() }
})

test('再試一次 in the conversation does what the list button does', async () => {
  const s = await served()
  try {
    const { id, file } = await toCheck(s, '一')
    await s.post('/api/watch', { conn: s.conn, id: uuid(1) })
    const chat = () => JSON.parse(s.events.filter(e => e.name === 'chat').at(-1)?.data ?? 'null')
    // a long turn is running, the rework waits behind it, and the program dies
    await s.post(`/api/session/${uuid(1)}/send`, { uuid: crypto.randomUUID(), text: '慢慢做' })
    await s.until(() => s.sent().length === 1, 'the long turn')
    await s.post('/api/tasks/rework', { project: s.key, id, session: uuid(1), note: '紅色' })
    const log = () => fs.readFileSync(path.join(s.data, 'fake.log'), 'utf8').split('\n').filter(Boolean).map(JSON.parse)
    process.kill(log().filter(l => l.spawn).at(-1).spawn)
    const failed = await s.until(() => chat()?.outbox.find(m => m.state === 'failed' && m.text.includes('紅色')), 'failed message')
    await s.until(() => /state: check/.test(fs.readFileSync(file, 'utf8')), 'put back')
    const sent = () => s.sent().filter(text => text.includes('紅色')).length, before = sent()
    const again = () => s.post(`/api/session/${uuid(1)}/send`, { uuid: crypto.randomUUID(), text: failed.text, retry: failed.uuid })
    assert.equal((await again()).status, 200)
    assert.match(fs.readFileSync(file, 'utf8'), /state: doing[\s\S]*- \[ \] 紅色/)
    await s.until(() => sent() === before + 1, 'told once more')
    await s.until(() => s.last().items[0].sent !== 'sending' && !s.last().items[0].error, 'reason cleared')
    // it is doing now: the same message does not apply any more
    const late = await again()
    assert.equal(late.error, WHY.changed)
    assert.equal(sent(), before + 1)
  } finally { await s.close() }
})

// a rework that waits behind a long turn, and the program it was going to dies
async function failedRework(s) {
  const { id, file } = await toCheck(s, '一')
  await s.post('/api/watch', { conn: s.conn, id: uuid(1) })
  await s.post(`/api/session/${uuid(1)}/send`, { uuid: crypto.randomUUID(), text: '慢慢做' })
  await s.until(() => s.sent().length === 1, 'the long turn')
  await s.post('/api/tasks/rework', { project: s.key, id, session: uuid(1), note: '紅色' })
  const log = fs.readFileSync(path.join(s.data, 'fake.log'), 'utf8').split('\n').filter(Boolean).map(JSON.parse)
  process.kill(log.filter(l => l.spawn).at(-1).spawn)
  const failed = await s.until(() => JSON.parse(s.events.filter(e => e.name === 'chat').at(-1)?.data ?? 'null')
    ?.outbox.find(m => m.state === 'failed' && m.text.includes('紅色')), 'failed message')
  await s.until(() => /state: check/.test(fs.readFileSync(file, 'utf8')), 'put back')
  const again = run => run.post(`/api/session/${uuid(1)}/send`, { uuid: crypto.randomUUID(), text: failed.text, retry: failed.uuid })
  const sent = () => s.sent().filter(text => text.includes('紅色')).length
  return { id, file, again, sent, before: sent() }
}

test('再試一次 after the program was restarted still goes through the list', async () => {
  let s = await served()
  try {
    const f = await failedRework(s)
    await s.close()
    s = await served({}, s)
    assert.equal((await f.again(s)).status, 200)
    assert.match(fs.readFileSync(f.file, 'utf8'), /state: doing[\s\S]*- \[ \] 紅色/)
    await s.until(() => f.sent() === f.before + 1, 'told once more') // the stand-in notes it a moment later
  } finally { await s.close() }
})

test('再試一次 after a restart, of a thing you have said 可以 to, tells nobody', async () => {
  let s = await served()
  try {
    const f = await failedRework(s)
    await s.close()
    s = await served({}, s)
    await s.post('/api/tasks/confirm', { project: s.key, id: f.id })
    assert.equal((await f.again(s)).error, WHY.changed)
    assert.equal(f.sent(), f.before)
  } finally { await s.close() }
})

test('a record of sent messages that cannot be read or written does not stop sending', async () => {
  const s = await served()
  try {
    // a folder where the file would be
    fs.mkdirSync(path.join(s.data, 'listed.json'))
    const { id } = await toCheck(s, '一')
    assert.equal((await s.post('/api/tasks/rework', { project: s.key, id, session: uuid(1), note: '紅色' })).status, 200)
    await s.until(() => s.sent().length === 1, 'told')
  } finally { await s.close() }
})

test('要改 that cannot be put back says what to press', () => {
  const lost = '清單沒有換回來，還停在進行中。等現在的工作停下來，再按「接著做」'
  for (const name of ['renameSync', 'readFileSync']) {
    const w = world(), id = w.add('一')
    state(w, 'todo', id, 'check')
    const job = w.tasks.message('p', w.folder, 'rework', { id, note: 'x' })
    job.write(); job.handed()
    w.view()
    broken(name, (real, a, b) => {
      if ((name === 'renameSync' ? b : a) === w.file('todo', id)) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      return real(a, b)
    }, () => job.fail('斷了'))
    assert.match(w.read('todo', id), /state: doing/)
    assert.equal(w.item(id).error, `斷了。${lost}`, name)
  }
})

test('only the part of the explanation that changed is written again', () => {
  const file = '---\nstate: todo\n---\n# 一\n\n怎麼做: 先\n  - [ ] 子項\n\n做什麼:  甲\n\n- [ ] 步驟\n', body = parse(file).body
  assert.equal(setBody(file, body), file)
  assert.equal(setBody(file, { ...body, what: '乙' }), file.replace('做什麼:  甲', '做什麼：乙'))
  const why = setBody(file, { ...body, why: '因為\n# 二' })
  assert.deepEqual(parse(why).body, { ...body, why: '因為\n# 二' })
  assert.ok(why.includes('怎麼做: 先\n  - [ ] 子項\n') && why.includes('做什麼:  甲\n'))
  // every way of changing, in every order of the parts
  const L = { what: '做什麼', why: '為什麼', how: '怎麼做' }, values = ['', '甲', '甲\n\n為什麼：乙\n# 三'], eols = ['\n', '\r\n']
  const orders = [[], ['what'], ['how', 'what'], ['why', 'what', 'how'], ['what', 'why', 'how'], ['how']]
  for (const eol of eols) for (const order of orders) for (const tail of ['', `- [ ] 步${eol}`, `## 紀錄${eol}- x${eol}`]) {
    const text = `# 一${eol}${eol}${order.map(k => `${L[k]}：舊${k}${eol}`).join('')}${eol}${tail}`, was = parse(text)
    for (const what of values) for (const why of values) for (const how of values) {
      const now = parse(setBody(text, { what, why, how }))
      assert.deepEqual(now, { ...was, body: { what, why, how } })
    }
  }
})

test('a time that is none stays text, and too long an explanation of the agent does not stop an edit', () => {
  assert.deepEqual(parse('# 一\n\n## 紀錄\n- 2027-13-40 10:00 新增\n').records, [{ at: '', text: '2027-13-40 10:00 新增' }])
  const long = '字'.repeat(2100)
  const w = world(), { id } = w.run('add', { title: '一' }), file = path.join(w.folder, 'agent-console', 'todo', `${id}.md`)
  fs.writeFileSync(file, setBody(fs.readFileSync(file, 'utf8'), { what: long, why: '', how: '' }))
  w.run('edit', { id, body: { why: '好' } })
  assert.deepEqual(parse(fs.readFileSync(file, 'utf8')).body, { what: long, why: '好', how: '' })
  assert.throws(() => w.run('edit', { id, body: { why: '字'.repeat(2001) } }), { message: WHY.body })
})
