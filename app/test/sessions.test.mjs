import test from 'node:test'
import { createSettings } from '../server/settings.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createStore, folderKey, normalizeFolder, pidAlive } from '../server/sessions.mjs'
import { lookupStartTimes } from '../server/processes.mjs'
import { parseDialogOutput, dialogArgs, pickFolder, DIALOG_SCRIPT } from '../server/folder-dialog.mjs'
import { execFileSync } from 'node:child_process'
import { uuid, tempDir, line, userRow, writeTranscript, writeLive, writeMeta } from './fixture.mjs'

const dirs = []
const fresh = () => { const d = tempDir(); dirs.push(d); return d }
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }) })

const at = minute => `2026-01-01T00:${String(minute).padStart(2, '0')}:00.000Z`
const row = (cwd, minute = 0, extra = {}) => userRow('假的提示', { cwd, gitBranch: 'main', timestamp: at(minute), ...extra })
const alive = new Set()
const open = (claude, more = {}) => createStore({ claudeDir: claude, isAlive: pid => alive.has(pid), lookup: async () => new Map(), ...more })
const load = async store => { await store.refresh(); return store.snapshot() }
const byId = (snapshot, n) => snapshot.sessions.find(s => s.id === uuid(n))

test('title priority and fallbacks', async () => {
  const c = fresh(), titles = [{ type: 'agent-name', agentName: '代理名' }, { type: 'ai-title', aiTitle: '舊 AI' }, { type: 'ai-title', aiTitle: '新 AI' }]
  writeTranscript(c, 'p', uuid(1), [row('C:\\demo'), ...titles, { type: 'custom-title', customTitle: '自訂' }, { type: 'ai-title', aiTitle: '更後面' }])
  writeTranscript(c, 'p', uuid(2), [row('C:\\demo'), ...titles])
  writeTranscript(c, 'p', uuid(3), [row('C:\\demo'), titles[0]])
  writeTranscript(c, 'p', uuid(4), [
    userRow('<local-command-caveat>x</local-command-caveat>', { cwd: 'C:\\demo', isMeta: true }),
    userRow('<command-name>/clear</command-name>', { cwd: 'C:\\demo' }),
    userRow([{ type: 'tool_result', tool_use_id: 't', content: 'no' }], { cwd: 'C:\\demo' }),
    userRow('<system-reminder>x</system-reminder>幫我做一個\n記帳的網頁，要可以匯出報表還要有圖表和分類功能', { cwd: 'C:\\demo', origin: { kind: 'human' } }),
    userRow('第二則', { cwd: 'C:\\demo' })])
  writeTranscript(c, 'p', uuid(5), [{ parentUuid: null, type: 'assistant', cwd: 'C:\\demo', message: { content: [] } }])
  const s = await load(open(c))
  assert.equal(byId(s, 1).title, '自訂')
  assert.equal(byId(s, 2).title, '新 AI')
  assert.equal(byId(s, 3).title, '代理名')
  assert.equal(byId(s, 4).title, [...'幫我做一個 記帳的網頁，要可以匯出報表還要有圖表和分類功能'].slice(0, 20).join(''))
  assert.equal(byId(s, 5).title, '未命名的工作')
})

test('last top level cwd, branch and time; nested keys ignored', async () => {
  const c = fresh()
  writeTranscript(c, 'p', uuid(1), [row('C:\\one', 1), row('C:\\中文 資料夾', 2, { gitBranch: 'feat/x' }),
    { parentUuid: null, type: 'user', toolUseResult: { cwd: 'C:\\nested', timestamp: at(59) }, message: { content: [] } },
    { type: 'api-request', timestamp: at(58) }, '{ broken "cwd":"C:\\\\bad" "timestamp":"x\n', 'not json\n'])
  const s = byId(await load(open(c)), 1)
  assert.equal(s.folder, 'C:\\中文 資料夾')
  assert.equal(s.branch, 'feat/x')
  assert.equal(s.time, Date.parse(at(2)))
  assert.equal(s.status, 'ended')
})

test('a session stays with the folder it was started in', async () => {
  const c = fresh(), home = 'C:\\demo\\my-app', dir = 'C--demo-my-app'
  const file = writeTranscript(c, dir, uuid(1), [row(home, 1), row(`${home}\\docs\\specs`, 2)])
  writeTranscript(c, dir, uuid(2), [row(home, 1), row('D:\\elsewhere', 2)])
  writeTranscript(c, dir, uuid(3), [row(`${home}\\src`, 1)]) // never seen at the top itself
  writeTranscript(c, 'C--demo-my-app-docs', uuid(4), [row(`${home}\\docs`, 1), row(home, 2)])
  const store = open(c)
  const s = await load(store)
  for (const n of [1, 2, 3]) assert.equal(byId(s, n).folder, home)
  assert.equal(byId(s, 4).folder, `${home}\\docs`) // started one level down: a project of its own
  fs.appendFileSync(file, line(row('D:\\elsewhere', 3)))
  assert.equal(byId(await load(store), 1).folder, home)
})

test('unfinished last line waits; growth is read incrementally; shrink rescans', async () => {
  const c = fresh()
  const last = line({ type: 'custom-title', customTitle: '標題二' })
  const file = writeTranscript(c, 'p', uuid(1), [row('C:\\demo'), { type: 'custom-title', customTitle: '標題一' }, last.slice(0, 20)])
  const store = open(c)
  assert.equal(byId(await load(store), 1).title, '標題一')
  fs.appendFileSync(file, last.slice(20, -1))
  assert.equal(byId(await load(store), 1).title, '標題一')
  fs.appendFileSync(file, '\n')
  assert.equal(byId(await load(store), 1).title, '標題二')
  writeTranscript(c, 'p', uuid(1), [row('C:\\small')])
  const s = byId(await load(store), 1)
  assert.equal(s.folder, 'C:\\small')
  assert.equal(s.title, '假的提示')
})

test('large lines that cross read chunks', async () => {
  const c = fresh()
  writeTranscript(c, 'p', uuid(1), [row('C:\\demo'), row('C:\\big', 3, { pad: '長'.repeat(1_500_000) }), { type: 'custom-title', customTitle: '之後' }])
  const s = byId(await load(open(c)), 1)
  assert.equal(s.folder, 'C:\\big')
  assert.equal(s.title, '之後')
})

test('exclusions, live sessions without a transcript, status mapping', async () => {
  const c = fresh()
  alive.clear()
  for (const n of [1, 2, 3, 4, 7]) writeTranscript(c, 'p', uuid(n), [row('C:\\demo', n)])
  writeTranscript(c, 'p', `${uuid(8)}.orphaned-123`, [row('C:\\demo')])
  writeTranscript(c, 'p', 'agent-abc', [row('C:\\demo')])
  fs.writeFileSync(path.join(c, 'projects', 'p', 'x.key'), 'secret')
  const live = (pid, n, more) => { alive.add(pid); writeLive(c, pid, { sessionId: uuid(n), cwd: 'C:\\demo', procStart: '1', ...more }) }
  live(101, 1, { status: 'busy' })
  live(102, 2, { status: 'waiting' })
  live(103, 3, { status: 'something-new' })
  live(104, 4, { spare: true })
  live(105, 5, { status: 'idle', updatedAt: 5 })
  live(106, 6, { parkedJobId: 'job' })
  writeLive(c, 107, { sessionId: uuid(7), cwd: 'C:\\demo', status: 'busy' }) // dead pid
  fs.writeFileSync(path.join(c, 'sessions', '1.key'), 'secret')
  const s = await load(open(c))
  assert.deepEqual(s.sessions.map(x => x.id).sort(), [1, 2, 3, 5, 7].map(uuid))
  assert.deepEqual([1, 2, 3, 5, 7].map(n => byId(s, n).status), ['busy', 'waiting', 'idle', 'idle', 'ended'])
  assert.equal(byId(s, 5).title, '未命名的工作')
  assert.equal(s.sessions.at(-1).id, uuid(7)) // ended ones come last
  assert.equal(s.projects[0].busy, 1)
  assert.equal(s.projects[0].waiting, true)
})

test('start time must match', async () => {
  const c = fresh()
  alive.clear()
  for (const n of [1, 2]) { writeTranscript(c, 'p', uuid(n), [row('C:\\demo')]); alive.add(200 + n); writeLive(c, 200 + n, { sessionId: uuid(n), procStart: '555', status: 'busy' }) }
  let calls = 0
  const store = open(c, { lookup: async () => { calls++; return new Map([[201, '555'], [202, '999']]) } })
  const s = await load(store)
  assert.equal(byId(s, 1).status, 'busy')
  assert.equal(byId(s, 2).status, 'ended')
  await load(store)
  assert.equal(calls, 1) // cached
})

test('real process lookup', { skip: process.platform !== 'win32' }, async () => {
  assert.equal(pidAlive(process.pid), true)
  assert.equal(pidAlive(2 ** 30), false)
  assert.match((await lookupStartTimes([process.pid])).get(process.pid), /^\d{17,19}$/)
})

test('start times are looked up again when the json changes and every so often', async () => {
  const c = fresh()
  alive.clear()
  alive.add(401)
  for (const n of [1, 2]) writeTranscript(c, 'p', uuid(n), [row('C:\\demo')])
  writeLive(c, 401, { sessionId: uuid(1), procStart: '555', status: 'busy' })
  const calls = []
  let actual = '555'
  const lookup = async pids => { calls.push(pids); return new Map(actual ? [[401, actual]] : []) }
  const store = open(c, { lookup, recheckMs: 200 })
  await load(store)
  await load(store)
  assert.equal(calls.length, 1)
  writeLive(c, 401, { sessionId: uuid(2), procStart: '555', status: 'busy' })
  await load(store)
  assert.equal(calls.length, 2)
  actual = '999' // the pid now belongs to another process
  assert.equal(byId(await load(store), 2).status, 'busy')
  await new Promise(r => setTimeout(r, 250))
  assert.equal(byId(await load(store), 2).status, 'ended')
  assert.deepEqual(calls.at(-1), [401])
  actual = '' // no answer keeps what was known
  await new Promise(r => setTimeout(r, 250))
  assert.equal(byId(await load(store), 2).status, 'ended')
})

test('a title not read yet says loading, not untitled', async () => {
  const c = fresh()
  alive.clear()
  alive.add(501)
  writeTranscript(c, 'p', uuid(1), [{ parentUuid: null, type: 'assistant', cwd: 'C:\\demo', message: { content: [] } }])
  writeLive(c, 501, { sessionId: uuid(1), cwd: 'C:\\demo', status: 'busy' })
  const titles = []
  const store = open(c, { onProgress: () => { const s = store.snapshot().sessions[0]; if (s) titles.push(s.title) } })
  await load(store)
  assert.equal(titles.at(-1), '未命名的工作')
  // while the first scan is running the title is unknown, not "untitled"
  const midway = open(c)
  const pending = midway.refresh()
  let seen = ''
  while (!seen) { await new Promise(r => setImmediate(r)); seen = midway.snapshot().sessions[0]?.title ?? '' }
  await pending
  assert.equal(seen, '讀取中…')
  assert.equal(midway.snapshot().sessions[0].title, '未命名的工作')
})

test('running subagents are counted only for running sessions', async () => {
  const c = fresh()
  alive.clear()
  for (const n of [1, 2]) {
    writeTranscript(c, 'p', uuid(n), [row('C:\\demo')])
    writeMeta(c, 'p', uuid(n), 'agent-a', { finished: true })
    writeMeta(c, 'p', uuid(n), 'agent-b', {})
    writeMeta(c, 'p', uuid(n), 'agent-c', { finished: false })
  }
  alive.add(301)
  writeLive(c, 301, { sessionId: uuid(1), status: 'busy' })
  const s = await load(open(c))
  assert.equal(byId(s, 1).subagents, 2)
  assert.equal(byId(s, 2).subagents, 0)
})

test('projects merge without case; remote, missing and opened folders', async () => {
  const c = fresh(), real = fresh()
  writeTranscript(c, 'a', uuid(1), [row('C:\\No\\Such\\Folder', 1)])
  writeTranscript(c, 'b', uuid(2), [row('c:\\no\\such\\folder\\', 2)])
  writeTranscript(c, 'ssh-x', uuid(3), [row('/home/demo/app', 3)])
  writeTranscript(c, 'd', uuid(4), [row(real, 4)])
  const store = open(c)
  await store.refresh([{ folder: 'C:\\no-such-opened', at: Date.now() }])
  const s = store.snapshot([{ folder: 'C:\\no-such-opened', at: Date.now() }])
  assert.equal(s.projects.length, 4)
  assert.equal(s.projects[0].folder, 'C:\\no-such-opened')
  assert.equal(s.projects[0].missing, true)
  const merged = s.projects.find(p => p.key === 'c:\\no\\such\\folder')
  assert.equal(merged.folder, 'c:\\no\\such\\folder')
  assert.equal(merged.missing, true)
  assert.equal(byId(s, 3).remote, true)
  assert.equal(s.projects.find(p => p.folder === '/home/demo/app').missing, false)
  assert.equal(s.projects.find(p => p.key === folderKey(real)).missing, false)
  assert.equal(normalizeFolder('D:/'), 'D:\\')
})

test('only a missing or unreadable projects folder counts as unreadable', async () => {
  const bare = fresh()
  fs.mkdirSync(path.join(bare, 'projects'))
  const empty = await load(open(bare))
  assert.deepEqual([empty.sessions.length, empty.error, empty.ready], [0, false, true])
  const missing = await load(open(path.join(fresh(), 'nothing')))
  assert.deepEqual([missing.sessions.length, missing.error], [0, true])
  const c = fresh()
  writeTranscript(c, 'p', uuid(1), ['garbage\n'])
  assert.equal((await load(open(c))).error, false) // readable, just nothing to list
  assert.equal((await load(open(fresh()))).error, true) // no projects folder
  const file = fresh()
  fs.writeFileSync(path.join(file, 'projects'), 'not a folder')
  assert.equal((await load(open(file))).error, true)
  writeTranscript(c, 'p', uuid(2), [row('C:\\demo')])
  const s = await load(open(c))
  assert.deepEqual([s.sessions.length, s.error], [1, false])
})

test('folder dialog: command, parsing, script and UTF-8 output (dialog never opened)', async () => {
  const args = dialogArgs()
  assert.ok(args.includes('-STA'))
  assert.equal(Buffer.from(args.at(-1), 'base64').toString('utf16le'), DIALOG_SCRIPT)
  assert.match(DIALOG_SCRIPT, /TopMost = \$true/)
  assert.match(DIALOG_SCRIPT, /ShowDialog\(\$owner\)/)
  assert.equal(parseDialogOutput('PICKED:C:\\測試 資料夾\r\n'), 'C:\\測試 資料夾')
  assert.equal(parseDialogOutput(''), null)
  if (process.platform !== 'win32') return
  // PowerShell only parses the real script here
  execFileSync('powershell.exe', dialogArgs(`$null = [scriptblock]::Create(@'\n${DIALOG_SCRIPT}\n'@)`))
  const stub = DIALOG_SCRIPT.replace(/\$owner = [\s\S]*/, "[Console]::Out.Write('PICKED:C:\\測試 資料夾')")
  assert.equal(await pickFolder(stub), 'C:\\測試 資料夾')
})

test('the right column is remembered: its tab, and whether it is folded away', () => {
  const dir = tempDir()
  assert.deepEqual([createSettings(dir).value.rightTab, createSettings(dir).value.rightShut], ['talk', false])
  createSettings(dir).update({ rightTab: 'plan', rightShut: true })
  createSettings(dir).update({ rightTab: '../x', rightShut: 'no' })
  assert.deepEqual([createSettings(dir).value.rightTab, createSettings(dir).value.rightShut], ['plan', true])
})
