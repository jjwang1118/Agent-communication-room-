import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { createControl, WHY } from '../server/control.mjs'
import { MODES, isMode, modeName, nextMode } from '../web/modes.js'
import { uuid, writeLive } from './fixture.mjs'
import { FAKE, sleep, made, setup, clean } from './control-fixture.mjs'

test.after(clean)

// the permission mode

const modeFile = t => path.join(t.dir, 'modes.json')
const remembered = t => JSON.parse(fs.readFileSync(modeFile(t), 'utf8'))[t.id]
const pick = (t, mode) => t.control.setMode(t.id, { mode })
// what was written to Claude Code, in order: the modes asked for and the messages
const written = t => t.lines().map(l => l.got?.request?.subtype === 'set_permission_mode' ? `mode:${l.got.request.mode}` : l.got?.type === 'user' ? `say:${l.got.message.content}` : null).filter(Boolean)
const modeNotes = t => t.view().notes.map(n => n.text).filter(text => text.includes('模式') || text.includes('不能用'))
const done = (t, n) => t.until(() => t.view().outbox.length === n && t.view().outbox[n - 1].state === 'done', `message ${n}`)
const held = async options => {
  const t = await setup(options)
  await t.send('一')
  await done(t, 1)
  return t
}

test('the four modes go round, and nothing chosen starts after the first', () => {
  assert.deepEqual(MODES.map(m => m.value), ['default', 'acceptEdits', 'plan', 'auto'])
  assert.deepEqual(['default', 'acceptEdits', 'plan', 'auto', '', 'dontAsk'].map(nextMode), ['acceptEdits', 'plan', 'auto', 'default', 'acceptEdits', 'acceptEdits'])
  assert.deepEqual(['auto', '', 'dontAsk'].map(modeName), ['自動判斷', '照你的設定', '其他'])
  assert.ok(!isMode('bypassPermissions') && !isMode('dontAsk') && !isMode('toString'))
})

test('each mode is sent, confirmed and said in the chat', async () => {
  const t = await held()
  assert.equal(t.view().mode, 'default') // what Claude Code reports
  for (const mode of ['acceptEdits', 'plan', 'auto', 'default']) {
    const before = t.view().modeRev
    const got = await pick(t, mode)
    assert.equal(got.mode, mode)
    assert.ok(got.modeRev > before)
    assert.equal(t.view().mode, mode)
    assert.equal(remembered(t), mode)
    assert.deepEqual(modeNotes(t), mode === 'default' ? [] : [`模式換成 ${modeName(mode)}`]) // back where it began: nothing to say
  }
  assert.deepEqual(written(t), ['say:一', 'mode:acceptEdits', 'mode:plan', 'mode:auto', 'mode:default'])
  // the one in use already: nothing to send or to say
  const notes = t.view().notes.length
  await pick(t, 'default')
  assert.equal(written(t).length, 5)
  assert.equal(t.view().notes.length, notes)
})

test('other values are refused and nothing is remembered or sent', async () => {
  const t = await held()
  for (const mode of ['bypassPermissions', 'dontAsk', 'manual', 'toString', '', 5, undefined]) await assert.rejects(pick(t, mode), error => error.status === 400)
  assert.deepEqual(written(t), ['say:一'])
  assert.equal(fs.existsSync(modeFile(t)), false)
})

test('choosing without a process starts nothing; it is applied before the first message, again after a release and by a new program', async () => {
  const t = await setup({ idleMs: 200 })
  assert.equal(t.view().mode, '')
  await pick(t, 'plan')
  assert.equal(t.view().mode, 'plan')
  await sleep(200)
  assert.equal(t.spawns().length, 0)
  assert.equal(t.view().notes.length, 0)
  await t.send('一')
  await done(t, 1)
  assert.deepEqual(written(t), ['mode:plan', 'say:一'])
  assert.equal(t.view().notes.length, 0)
  await t.until(() => t.view().phase === 'closed', 'released')
  assert.equal(t.view().mode, 'plan')
  await t.send('二')
  await done(t, 2)
  assert.deepEqual(written(t), ['mode:plan', 'say:一', 'mode:plan', 'say:二'])
  await t.until(() => t.view().phase === 'closed', 'released again')

  const next = createControl({ store: t.store, dir: t.dir, claude: { command: process.execPath, args: [FAKE] },
    env: { ...process.env, FAKE_LOG: path.join(t.dir, 'fake.log'), FAKE_CLAUDE_DIR: t.claudeDir } })
  made.push({ control: next, dirs: [] })
  assert.equal(next.view(t.id).mode, 'plan')
  await next.send(t.id, { uuid: crypto.randomUUID(), text: '三' })
  await t.until(() => written(t).includes('say:三'))
  assert.deepEqual(written(t).slice(-2), ['mode:plan', 'say:三'])
})

test('a choice made while the session is being taken over is applied before the message', async () => {
  const t = await setup({ env: { FAKE_INIT_DELAY: '600', FAKE_MODE_DELAY: '300' } })
  await pick(t, 'plan')
  await t.send('一')
  await t.until(() => t.spawns().length === 1)
  const first = pick(t, 'auto')
  await t.until(() => written(t).includes('mode:auto'))
  await Promise.all([first, pick(t, 'acceptEdits')]) // while the other is being applied
  await done(t, 1)
  assert.deepEqual(written(t), ['mode:auto', 'mode:acceptEdits', 'say:一'])
  assert.deepEqual(modeNotes(t), ['模式換成 自動改檔案'])
})

test('a message sent right after a switch waits for it', async () => {
  const t = await held({ env: { FAKE_MODE: 'auto', FAKE_MODE_DELAY: '400' } })
  const switching = pick(t, 'default')
  await t.send('二')
  await switching
  await done(t, 2)
  assert.deepEqual(written(t), ['say:一', 'mode:default', 'say:二'])
})

test('a mode that cannot be used at takeover gives way to asking every time, which is remembered', async () => {
  for (const env of [{ FAKE_BAD_MODES: 'auto' }, { FAKE_SILENT_MODES: 'auto' }]) {
    const t = await setup({ env: { ...env, FAKE_MODE: 'acceptEdits' }, modeMs: 500 })
    await pick(t, 'auto')
    await t.send('一')
    await t.until(() => t.view().outbox[0].state === 'failed', 'not sent')
    assert.equal(t.view().outbox[0].reason, WHY.unswitched)
    assert.deepEqual(written(t), ['mode:auto', 'mode:default'])
    assert.deepEqual(modeNotes(t), ['「自動判斷」不能用，改成每次都問'])
    assert.equal(remembered(t), 'default')
    assert.equal(t.view().mode, 'default')
    await t.send('二') // now it is known to ask every time
    await done(t, 2)
    assert.deepEqual(written(t), ['mode:auto', 'mode:default', 'say:二'])
  }
})

test('when asking every time cannot be set either, no message is written', async () => {
  for (const env of [{ FAKE_BAD_MODES: 'auto,default' }, { FAKE_SILENT_MODES: 'auto,default' }]) {
    const t = await setup({ env: { ...env, FAKE_MODE: 'acceptEdits' }, modeMs: 500 })
    await pick(t, 'auto')
    await t.send('一')
    await t.send('二')
    await t.until(() => t.view().outbox.every(o => o.state === 'failed') && t.view().phase === 'closed', 'refused')
    assert.equal(t.view().outbox[0].reason, WHY.mode)
    assert.deepEqual(written(t), ['mode:auto', 'mode:default'])
    assert.equal(t.spawns().length, 1)
    // still asked for at the next try, so that it cannot slip through in your own setting
    assert.equal(remembered(t), 'default')
    await t.send('三')
    await t.until(() => t.view().outbox[2].state === 'failed', 'refused again')
    assert.ok(!written(t).some(line => line.startsWith('say:')))
  }
})

test('a refused switch in a held session goes back to the earlier choice', async () => {
  const t = await held({ env: { FAKE_BAD_MODES: 'auto' } })
  await pick(t, 'plan')
  await assert.rejects(pick(t, 'auto'), error => error.message === 'Claude Code 不接受「自動判斷」，模式沒有改變' && error.extra.mode === 'plan' && error.extra.modeRev > 0)
  assert.equal(t.view().mode, 'plan')
  assert.equal(remembered(t), 'plan')
  assert.deepEqual(modeNotes(t), ['模式換成 只規劃'])
})

test('a switch that is never answered ends in asking every time, or in no process', async () => {
  const t = await held({ env: { FAKE_SILENT_MODES: 'auto' }, modeMs: 500 })
  assert.equal((await pick(t, 'auto')).mode, 'default')
  assert.deepEqual(written(t), ['say:一', 'mode:auto', 'mode:default'])
  assert.deepEqual(modeNotes(t), ['「自動判斷」不能用，改成每次都問'])
  assert.equal(remembered(t), 'default')

  const stuck = await held({ env: { FAKE_MODE: 'auto', FAKE_SILENT_MODES: 'default' }, modeMs: 500 })
  const failing = assert.rejects(pick(stuck, 'default'), error => error.message === WHY.mode)
  await stuck.send('二')
  await failing
  await stuck.until(() => stuck.view().phase === 'closed', 'ended')
  assert.deepEqual(written(stuck).filter(line => line.startsWith('say:')), ['say:一'])
  assert.equal(stuck.view().outbox[1].state, 'failed')
})

test('a pick that is never answered and then replaced during a takeover leaves no doubt about the mode', async () => {
  const t = await setup({ env: { FAKE_INIT_DELAY: '100', FAKE_MODE_DELAY: '900' }, modeMs: 500 })
  await pick(t, 'auto')
  await t.send('一')
  await t.until(() => written(t).includes('mode:auto'))
  await pick(t, 'default') // what Claude Code was in before, so it looks as if there were nothing to send
  await t.until(() => t.view().outbox[0].state !== 'opening', 'settled')
  await sleep(1000)
  // asked for again; here that is too slow as well, so nothing is said
  assert.deepEqual(written(t), ['mode:auto', 'mode:default'])
  assert.equal(t.view().outbox[0].reason, WHY.mode)
})

test('messages waiting for a switch that fails are not written under the mode before', async () => {
  const t = await held({ env: { FAKE_MODE: 'auto', FAKE_BAD_MODES: 'plan', FAKE_MODE_DELAY: '300' } })
  const failing = assert.rejects(pick(t, 'plan'))
  await t.send('二')
  await t.send('三')
  await failing
  await t.until(() => t.view().outbox.slice(1).every(o => o.state === 'failed'), 'not sent')
  assert.deepEqual(t.view().outbox.slice(1).map(o => o.reason), [WHY.unswitched, WHY.unswitched])
  assert.deepEqual(written(t), ['say:一', 'mode:plan'])
  assert.equal(t.view().mode, 'auto')
  await t.send('四') // now you can see which mode it is in
  await t.until(() => written(t).includes('say:四'))
})

test('a pick after an allowed plan is always sent: planning may have ended without a word', async () => {
  const t = await setup({ env: { FAKE_AFTER_PLAN: 'default' } })
  await pick(t, 'plan')
  await t.send('交出計畫')
  await t.until(() => t.view().cards.length === 1)
  t.control.answer(t.id, { card: t.view().cards[0].id, allow: true })
  await done(t, 1)
  await pick(t, 'plan')
  await t.send('二')
  await done(t, 2)
  assert.deepEqual(written(t), ['mode:plan', 'say:交出計畫', 'mode:plan', 'say:二'])
})

test('a message still looking for its subagent when the switch fails is not written either', async () => {
  const t = await held({ env: { FAKE_MODE: 'auto', FAKE_BAD_MODES: 'plan' } })
  t.store.tracker = () => ({ refresh: () => sleep(400), list: [{ id: 'a1', name: '查資料', state: 'running' }] })
  const failing = assert.rejects(pick(t, 'plan'), error => error.extra.refused === true)
  await t.send('二', { to: 'a1' })
  await failing
  await t.until(() => t.view().outbox[1].state === 'failed', 'not sent')
  assert.equal(t.view().outbox[1].reason, WHY.unswitched)
  assert.deepEqual(written(t), ['say:一', 'mode:plan'])
})

test('messages waiting for a switch that is never answered are not written under asking every time', async () => {
  const t = await held({ env: { FAKE_SILENT_MODES: 'plan' }, modeMs: 500 })
  const switching = pick(t, 'plan')
  await t.send('二')
  assert.equal((await switching).mode, 'default')
  await t.until(() => t.view().outbox[1].state === 'failed', 'not sent')
  assert.equal(t.view().outbox[1].reason, WHY.unswitched)
  assert.deepEqual(written(t), ['say:一', 'mode:plan', 'mode:default'])
})

test('a pick refused while the session is being taken over stops the message, and the answer says so', async () => {
  for (const env of [{ FAKE_BAD_MODES: 'plan' }, { FAKE_SILENT_MODES: 'plan' }]) {
    const t = await setup({ env: { ...env, FAKE_INIT_DELAY: '500' }, modeMs: 500 })
    await t.send('一')
    await t.until(() => t.spawns().length === 1)
    assert.equal((await pick(t, 'plan')).mode, 'default')
    await t.until(() => t.view().outbox[0].state === 'failed', 'not sent')
    assert.deepEqual(written(t), ['mode:plan', 'mode:default'])
  }
})

test('changed and changed back while being taken over says nothing', async () => {
  const t = await setup({ env: { FAKE_INIT_DELAY: '500', FAKE_MODE_DELAY: '200' } })
  await t.send('一')
  await t.until(() => t.spawns().length === 1)
  await Promise.all([pick(t, 'acceptEdits'), pick(t, 'default')])
  await done(t, 1)
  assert.deepEqual(modeNotes(t), [])
})

test('a message sent while falling back is not written either', async () => {
  const t = await held({ env: { FAKE_SILENT_MODES: 'auto', FAKE_MODE_DELAY: '500' }, modeMs: 800 })
  const switching = pick(t, 'auto')
  await t.until(() => written(t).includes('mode:default'))
  await t.send('二')
  await switching
  await t.until(() => t.view().outbox[1].state === 'failed', 'not sent')
  assert.deepEqual(written(t), ['say:一', 'mode:auto', 'mode:default'])
})

test('a look that fails after an allowed plan does not end the process', async () => {
  const t = await setup()
  await pick(t, 'plan')
  await t.send('交出計畫')
  await t.until(() => t.view().cards.length === 1)
  t.control.answer(t.id, { card: t.view().cards[0].id, allow: true })
  // before Claude Code says that it left planning
  const owners = t.store.owners
  t.store.owners = async () => { throw new Error('busy') }
  await assert.rejects(pick(t, 'auto'), error => error.message === WHY.unsure)
  t.store.owners = owners
  await done(t, 1)
  assert.equal(t.view().phase, 'idle')
  assert.deepEqual(modeNotes(t), [])
})

test('a mode refused at takeover is told to the page until the next pick', async () => {
  const t = await setup({ env: { FAKE_BAD_MODES: 'acceptEdits' } })
  await pick(t, 'acceptEdits')
  await t.send('一')
  await t.until(() => t.view().outbox[0].state === 'failed', 'not sent')
  assert.equal(t.view().modeRefused, 'acceptEdits')
  await pick(t, 'plan')
  assert.equal(t.view().modeRefused, '')
})

test('changed and changed back to what was chosen before the takeover says nothing', async () => {
  const t = await setup({ env: { FAKE_INIT_DELAY: '500', FAKE_MODE_DELAY: '100' } })
  await pick(t, 'plan')
  await t.send('一')
  await t.until(() => t.spawns().length === 1)
  await Promise.all([pick(t, 'auto'), pick(t, 'plan')])
  await done(t, 1)
  assert.deepEqual(modeNotes(t), [])
})

test('what had begun when the process was stopped is marked as begun, what waited is not', async () => {
  const t = await held({ env: { FAKE_SILENT_MODES: 'auto,default', FAKE_DELAY: '700' }, modeMs: 300 })
  await t.send('慢慢做')
  await t.until(() => t.view().outbox[1].state === 'read', 'begun')
  const failing = assert.rejects(pick(t, 'auto'), error => error.message === WHY.mode)
  await t.send('三')
  await failing
  await t.until(() => t.view().outbox[2].state === 'failed', 'stopped')
  assert.equal(t.view().outbox[1].begun, true)
  assert.equal(t.view().outbox[2].begun, undefined)
})

test('a failed pick after an allowed plan does not undo that planning is over', async () => {
  const t = await setup({ env: { FAKE_AFTER_PLAN: 'acceptEdits' } })
  await pick(t, 'plan')
  await t.send('交出計畫')
  await t.until(() => t.view().cards.length === 1)
  t.control.answer(t.id, { card: t.view().cards[0].id, allow: true })
  const owners = t.store.owners
  t.store.owners = async () => { throw new Error('busy') }
  await assert.rejects(pick(t, 'auto'))
  t.store.owners = owners
  await done(t, 1)
  await t.until(() => remembered(t) === 'acceptEdits', 'the new mode is remembered')
})

test('two picks in the same moment end at the second', async () => {
  const t = await held()
  await Promise.all([pick(t, 'default'), pick(t, 'plan')])
  assert.equal(t.view().mode, 'plan')
  assert.equal(remembered(t), 'plan')
})

test('asking every time refused in a held session changes nothing and ends nothing', async () => {
  const t = await held({ env: { FAKE_MODE: 'auto', FAKE_BAD_MODES: 'default' } })
  await assert.rejects(pick(t, 'default'), error => error.message.includes('不接受「每次都問」') && error.extra.mode === 'auto')
  assert.equal(t.view().phase, 'idle')
  assert.deepEqual(modeNotes(t), [])
})

test('a pick that could not be looked into stops the message sent with it, also without a process', async () => {
  const t = await setup()
  await pick(t, 'auto')
  const owners = t.store.owners
  let asked = 0
  t.store.owners = async (...args) => { if (++asked === 1) { await sleep(200); throw new Error('busy') } return owners(...args) }
  const failing = assert.rejects(pick(t, 'plan'), error => error.message === WHY.unsure)
  await t.send('一')
  await failing
  await t.until(() => t.view().outbox[0].state === 'failed', 'not sent')
  assert.deepEqual(written(t).filter(line => line.startsWith('say:')), [])
  await t.send('二')
  await done(t, 2)
})

test('the same when the look for another window fails during a switch', async () => {
  const t = await held({ env: { FAKE_MODE: 'auto' } })
  const owners = t.store.owners
  t.store.owners = async () => { await sleep(200); throw new Error('busy') }
  const failing = assert.rejects(pick(t, 'default'), error => error.message === WHY.unsure)
  await t.send('二')
  await failing
  t.store.owners = owners
  await t.until(() => t.view().outbox[1].state === 'failed', 'not sent')
  assert.deepEqual(written(t), ['say:一'])
})

test('a refusal while the mode is unknown ends in asking every time', async () => {
  const t = await held({ env: { FAKE_MODE: 'acceptEdits', FAKE_SILENT_MODES: 'auto', FAKE_BAD_MODES: 'plan' }, modeMs: 500 })
  const first = pick(t, 'auto')
  await t.until(() => written(t).includes('mode:auto'))
  await Promise.all([first, pick(t, 'plan')])
  assert.deepEqual(written(t), ['say:一', 'mode:auto', 'mode:plan', 'mode:default'])
  assert.equal(t.view().mode, 'default')
  assert.equal(remembered(t), 'default')
})

test('asking every time after a refused mode also holds at the next takeover', async () => {
  const t = await setup({ idleMs: 200, env: { FAKE_MODE: 'acceptEdits', FAKE_BAD_MODES: 'auto' } })
  await pick(t, 'auto')
  await t.send('一')
  await t.until(() => t.view().outbox[0].state === 'failed', 'not sent')
  await t.until(() => t.view().phase === 'closed', 'released')
  assert.equal(t.view().mode, 'default')
  await t.send('二')
  await done(t, 2)
  assert.deepEqual(written(t), ['mode:auto', 'mode:default', 'mode:default', 'say:二'])
})

test('quick switches end at the last one, with one line', async () => {
  const t = await held({ env: { FAKE_MODE_DELAY: '200' } })
  const got = await Promise.all(['acceptEdits', 'plan', 'auto', 'plan'].map(mode => pick(t, mode)))
  assert.ok(got.every(g => g.mode === 'plan'))
  assert.equal(written(t).at(-1), 'mode:plan')
  assert.equal(t.view().mode, 'plan')
  assert.equal(remembered(t), 'plan')
  assert.deepEqual(modeNotes(t), ['模式換成 只規劃'])
  // one after another, faster than a person reads, is still one line
  await pick(t, 'auto')
  assert.deepEqual(modeNotes(t), ['模式換成 自動判斷'])
  await pick(t, 'default')
  assert.deepEqual(modeNotes(t), []) // where it began
})

test('a process that ends during a switch leaves the choice for the next takeover', async () => {
  const t = await held({ env: { FAKE_MODE_DELAY: '1500' } })
  const switching = pick(t, 'auto')
  await t.until(() => written(t).includes('mode:auto'))
  await t.control.closeAll()
  assert.equal((await switching).mode, 'auto')
  assert.equal(remembered(t), 'auto')
  await t.send('二')
  await done(t, 2)
  assert.deepEqual(written(t).slice(-2), ['mode:auto', 'say:二'])
})

test('allowing a plan moves the remembered choice on; other changes by Claude do not', async () => {
  const t = await setup()
  await pick(t, 'plan')
  await t.send('交出計畫')
  await t.until(() => t.view().cards.length === 1)
  assert.equal(t.view().cards[0].exitsPlan, undefined)
  t.control.answer(t.id, { card: t.view().cards[0].id, allow: true })
  await done(t, 1)
  assert.equal(t.view().mode, 'acceptEdits')
  assert.equal(remembered(t), 'acceptEdits')

  const other = await setup()
  await pick(other, 'auto')
  await other.send('自己規劃')
  await done(other, 1)
  assert.equal(other.view().mode, 'plan')
  assert.equal(remembered(other), 'auto')

  const refused = await setup()
  await pick(refused, 'plan')
  await refused.send('交出計畫')
  await refused.until(() => refused.view().cards.length === 1)
  refused.control.answer(refused.id, { card: refused.view().cards[0].id, allow: false })
  await done(refused, 1)
  assert.equal(remembered(refused), 'plan')
})

test('switching never answers a card that is waiting', async () => {
  const t = await setup()
  await t.send('寫檔')
  await t.until(() => t.view().cards.length === 1)
  await pick(t, 'auto')
  await pick(t, 'acceptEdits')
  await sleep(200)
  assert.equal(t.view().cards.length, 1)
  assert.equal(t.view().phase, 'waiting')
  assert.equal(t.answers().length, 0)
})

test('the mode of a session open elsewhere cannot be changed', async () => {
  const t = await setup()
  writeLive(t.claudeDir, process.pid, { sessionId: t.id, status: 'idle' })
  await assert.rejects(pick(t, 'auto'), error => error.message === WHY.elsewhere)
  assert.equal(fs.existsSync(modeFile(t)), false)
  assert.equal(t.spawns().length, 0)

  const taken = await held()
  writeLive(taken.claudeDir, process.pid, { sessionId: taken.id, status: 'idle' })
  await assert.rejects(pick(taken, 'auto'), error => error.message === WHY.elsewhere)
  assert.deepEqual(written(taken), ['say:一'])

  const nowhere = await setup({ claude: null })
  await assert.rejects(pick(nowhere, 'auto'), error => error.message === WHY.claude)
})

test('a takeover that cannot go on while applying the mode leaves no process behind', async () => {
  const t = await setup()
  await pick(t, 'plan')
  const owners = t.store.owners
  let asked = 0
  // the looks before choosing was done; of those of the takeover, the third is the one before the mode is written
  t.store.owners = (...args) => ++asked === 3 ? Promise.reject(new Error('busy')) : owners(...args)
  await t.send('一')
  await t.until(() => t.view().outbox[0].state === 'failed' && t.view().phase === 'closed', 'given up')
  assert.equal(t.view().outbox[0].reason, WHY.unsure)
  assert.deepEqual(written(t), [])
  await t.send('二')
  await done(t, 2)
  assert.deepEqual(written(t), ['mode:plan', 'say:二'])
})

test('a damaged or odd modes.json is ignored', async () => {
  for (const content of ['{ broken', 'null', '["auto"]', JSON.stringify({ [uuid(1)]: 'bypassPermissions' }), JSON.stringify({ [uuid(1)]: 5 })]) {
    const t = await setup()
    fs.writeFileSync(path.join(t.dir, 'modes.json'), content)
    const control = createControl({ store: t.store, dir: t.dir })
    assert.equal(control.view(t.id).mode, '', content)
    control.close()
  }
})

test('a choice that cannot be saved still counts while the program runs', async () => {
  const t = await setup()
  fs.mkdirSync(path.join(t.dir, 'modes.json'))
  await pick(t, 'plan')
  await t.send('一')
  await done(t, 1)
  assert.deepEqual(written(t), ['mode:plan', 'say:一'])
})
