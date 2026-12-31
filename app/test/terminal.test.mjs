// The terminals through the server, with real shells in made-up folders.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createApp } from '../server/index.mjs'
import { createMirror } from '../server/terminal-mirror.mjs'
import { findShells } from '../server/terminal-shells.mjs'
import { createSettings } from '../server/settings.mjs'
import { uuid, tempDir, userRow, writeTranscript } from './fixture.mjs'
import { neighbour } from '../web/terminal-next.js'
import { alive, openWindow, ownHome, request, sleep, until } from './terminal-client.mjs'

// read by the host when it starts; put back afterwards, as other test files may share this process
const home = tempDir()
const set = { ...ownHome(home), AGENT_CONSOLE_HOST_GRACE_MS: '1500', CLAUDECODE: '1', CLAUDE_CODE_FAKE: '1', NO_COLOR: '1', GIT_TERMINAL_PROMPT: '0', AGENT_CONSOLE_FAKE: '1', ANTHROPIC_API_KEY: 'not-a-key' }
const before = Object.fromEntries(Object.keys(set).map(key => [key, process.env[key]]))
Object.assign(process.env, set)

const claude = tempDir(), dir = tempDir(), work = tempDir()
const folders = { a: path.join(work, 'a 中文'), b: path.join(work, 'b'), gone: path.join(work, 'gone'), remote: '/home/someone/x' }
fs.mkdirSync(folders.a)
fs.mkdirSync(folders.b)
Object.values(folders).forEach((cwd, i) => writeTranscript(claude, `p${i}`, uuid(i + 1), [userRow('假的提示', { cwd })]))
const [A, B, GONE, REMOTE] = Object.values(folders).map(f => f.toLowerCase())

let app, port, w
test.before(async () => {
  app = createApp({ claudeDir: claude, dir, pollMs: 100 })
  port = await app.listen()
  await until(async () => (await request(port, '/api/events-none', { headers: { 'x-console-key': app.token } })).status === 404)
  w = await openWindow(port, app.token)
  await until(async () => (await w.post('watch', { project: REMOTE })).status === 204, 'the projects')
})
test.after(async () => {
  w?.close()
  await app.terminals.shutdown()
  app.close()
  for (const [key, value] of Object.entries(before)) value === undefined ? delete process.env[key] : process.env[key] = value
  // a program that has just ended may hold its folder a moment longer
  for (const d of [claude, dir, work, home]) await until(() => { try { fs.rmSync(d, { recursive: true, force: true }); return true } catch { return false } }, `${d} to be let go`)
})

test('the kept screen: 5,000 lines, what was missed, and a copy that draws the same', async () => {
  const sent = []
  const m = createMirror({ cols: 40, rows: 5, send: message => sent.push(message) })
  await m.write('\x1b[31mone\x1b[0m\r\n中文\r\n')
  const have = m.seq
  await m.write('three\r\n')
  let copy
  await m.since(have, c => { copy = c })
  assert.deepEqual([copy.reset, copy.data], [false, 'three\r\n'])
  await m.resize(20, 5)
  await m.since(have, c => { copy = c })
  assert.equal(copy.reset, true) // made for another width: the screen is sent, not the output
  await m.write(Array.from({ length: 6000 }, (_, i) => `L${i}\r\n`).join('') + '\x1b[?2004h\x1b[?25l')
  await m.since(0, c => { copy = c })
  const again = createMirror({ cols: 20, rows: 5, send: () => {} })
  await again.write(copy.data)
  assert.deepEqual(again.lines(), m.lines())
  assert.ok(m.lines().length <= 5005 && m.lines().includes('L1000') && !m.lines().includes('L900'))
  assert.ok(copy.data.includes('\x1b[?2004h') && copy.data.endsWith('\x1b[?25l'))
  // a full-screen program is copied as one, over what was there
  await m.write('\x1b[?1049h\x1b[Hfull screen')
  await m.since(0, c => { copy = c })
  assert.ok(copy.data.includes('\x1b[?1049h') && copy.data.includes('full screen'))
  m.dispose()
  again.dispose()
})

test('only shells that exist are offered, and never the bash of WSL', () => {
  const env = { ComSpec: 'C:\\W\\cmd.exe', SystemRoot: 'C:\\W', ProgramFiles: 'C:\\P', Path: 'C:\\W\\System32;D:\\Git\\cmd' }
  const have = new Set(['C:\\W\\cmd.exe', 'C:\\W\\System32\\bash.exe', 'C:\\W\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'])
  assert.deepEqual(findShells(env, f => have.has(f)).map(s => s.kind), ['cmd', 'powershell'])
  have.add('D:\\Git\\cmd\\git.exe').add('D:\\Git\\bin\\bash.exe')
  assert.equal(findShells(env, f => have.has(f)).find(s => s.kind === 'bash').file, 'D:\\Git\\bin\\bash.exe')
})

test('open by default; a saved choice stays; height and kind are checked', () => {
  const d = tempDir()
  assert.equal(createSettings(d).value.terminal, true)
  // what version 16 and earlier saved by themselves is not a choice
  fs.writeFileSync(path.join(d, 'settings.json'), JSON.stringify({ project: 'x', terminal: false, filesOpen: true }))
  assert.deepEqual([createSettings(d).value.terminal, createSettings(d).value.filesOpen], [true, true])
  createSettings(d).update({ terminal: false, terminalHeight: 20, shell: 'C:\\evil.exe' })
  const again = createSettings(d)
  assert.deepEqual([again.value.terminal, again.value.terminalHeight, again.value.shell], [false, 140, 'cmd'])
  again.update({ shell: 'bash', terminalHeight: 333 })
  assert.deepEqual([createSettings(d).value.shell, createSettings(d).value.terminalHeight], ['bash', 333])
  fs.rmSync(d, { recursive: true, force: true })
})

test('the page gets a new number for its styles each time, and nothing else is loosened', async () => {
  const get = url => request(port, url, { headers: { 'x-console-key': app.token } })
  const [one, two] = [await get('/'), await get('/index.html')]
  const nonce = res => /style-src 'self' 'nonce-([^']+)'/.exec(res.headers['content-security-policy'])[1]
  assert.notEqual(nonce(one), nonce(two))
  assert.ok(one.body.includes(`nonce="${nonce(one)}"`))
  assert.doesNotMatch(one.headers['content-security-policy'], /unsafe/)
  assert.equal((await get('/vendor/xterm.mjs')).status, 200)
  assert.equal((await get('/vendor/xterm.css')).status, 200)
  for (const url of ['/vendor/xterm.js', '/node_modules/node-pty/package.json', '/vendor/../package.json']) assert.notEqual((await get(url)).status, 200, url)
  assert.equal((await request(port, '/vendor/xterm.mjs')).status, 403)
})

test('the key, the Origin, the project, the kind and the sizes are all checked', async () => {
  for (const what of ['watch', 'create', 'input', 'resize', 'rename', 'close', 'clear', 'ack']) {
    assert.equal((await w.post(what, {}, { origin: 'http://evil.example' })).status, 403, what)
    assert.equal((await w.post(what, {}, { 'x-console-key': 'wrong' })).status, 403, what)
  }
  assert.equal((await w.post('create', { conn: 'nobody', project: A, cols: 80, rows: 24 })).status, 409)
  assert.equal((await w.create('c:\\windows', 'cmd')).status, 404) // not a listed project
  assert.equal((await w.create(A, 'C:\\Windows\\notepad.exe')).status, 400)
  assert.equal((await w.create(A, 'cmd', { cols: 100000 })).status, 400)
  assert.equal((await w.create(A, 'cmd', { rows: '10' })).status, 400)
  assert.equal((await w.post('input', { id: '0000000000000000', data: 'x' })).status, 404)
  for (const [project, folder] of [[GONE, 'gone'], [REMOTE, 'remote']]) {
    assert.equal((await w.watch(project)).problem, 'folder', folder)
    assert.deepEqual(await w.create(project, 'cmd'), { status: 409, problem: 'folder' }, folder)
  }
})

test('open, type, rename, switch project and back, clear and leave', async () => {
  const list = await w.watch(A)
  assert.equal(list.problem, '')
  assert.ok(list.kinds.some(k => k.kind === 'cmd'))
  const { id } = await w.create(A, 'cmd')
  await w.sees(id, />/)
  // the folder of the project, and the environment
  await w.type(id, 'echo [%CD%]\r')
  await w.sees(id, /\[[^\]%]*a 中文\]/i)
  await w.type(id, 'echo [%NO_COLOR%][%GIT_TERMINAL_PROMPT%][%CLAUDECODE%][%CLAUDE_CODE_FAKE%][%AGENT_CONSOLE_FAKE%][%ANTHROPIC_API_KEY%]\r')
  await w.sees(id, /\[%NO_COLOR%\]\[%GIT_TERMINAL_PROMPT%\]\[%CLAUDECODE%\]\[%CLAUDE_CODE_FAKE%\]\[%AGENT_CONSOLE_FAKE%\]\[not-a-key\]/)
  // one key at a time, without waiting: they arrive in order
  for (const c of 'echo 0123456789中文abcdefghij\r') await w.type(id, c)
  await w.sees(id, /\n0123456789中文abcdefghij/)
  // the width follows
  await w.post('resize', { id, cols: 93, rows: 20 })
  await until(() => w.sizes[id]?.[0] === 93, 'the size')
  await w.type(id, 'node -p "\'wide=\'+process.stdout.columns"\r')
  await w.sees(id, /wide=93/)

  const second = (await w.create(A, 'cmd')).id
  await until(() => w.list.terms.length === 2)
  assert.deepEqual(w.list.terms.map(t => t.name), ['cmd', 'cmd 2'])
  assert.equal((await w.post('rename', { id: second, name: '  ' })).status, 400)
  assert.equal((await w.post('rename', { id: second, name: 'x'.repeat(41) })).status, 400)
  await w.post('rename', { id: second, name: '伺服器' })
  await until(() => w.term(second)?.name === '伺服器')
  // made by itself only when there is none
  assert.equal((await w.create(A, 'cmd', { auto: true })).id, undefined)

  // another project has its own; what ran meanwhile is there on return, once
  await w.type(id, 'node -e "setTimeout(()=>console.log(\'MEAN\'+\'WHILE\'),700)"\r')
  const have = { ...w.seq }, kept = w.out[id]
  assert.equal((await w.watch(B)).terms.length, 0)
  const events = w.events
  await sleep(1500)
  assert.equal(w.events, events) // nothing of a project that is not on screen
  await w.watch(A, have)
  await w.sees(id, /MEANWHILE/)
  assert.ok(w.out[id].startsWith(kept))
  assert.equal(w.resets[id], 1)
  assert.ok(!w.twice)
  assert.equal(w.text(id).match(/MEANWHILE/g).length, 1)

  // a second window: the same terminals; the width of the one that typed last
  const other = await openWindow(port, app.token)
  await other.watch(A)
  await other.sees(id, /MEANWHILE/)
  await w.post('input', { id, data: '', cols: 93, rows: 20, at: Date.now() })
  assert.equal((await other.post('resize', { id, cols: 50, rows: 10 })).status, 204)
  await sleep(300)
  assert.deepEqual([w.sizes[id], other.sizes[id]?.[0] === 50], [[93, 20], false]) // not its turn: nothing changed
  await other.post('input', { id, data: '', cols: 50, rows: 10, at: Date.now() })
  await until(() => w.sizes[id]?.[0] === 50, 'the other width')

  await w.post('clear', { id })
  await until(() => w.clears && other.clears, 'both cleared')
  await other.watch(B)
  await other.watch(A)
  await until(() => other.out[id] !== undefined)
  await sleep(200)
  assert.doesNotMatch(other.text(id), /MEANWHILE/)
  other.close()

  await w.type(id, 'exit\r')
  await until(() => w.list.terms.length === 1, 'exit to remove it')
  // ending by itself with an error keeps the output
  await w.type(second, 'echo before-the-end\r')
  // ended from outside, a while after the last key
  await w.type(second, 'node -e "console.log(\'SHELL\'+process.ppid+\';\')"\r')
  const shell = Number((await w.sees(second, /SHELL(\d+);/))[1])
  await sleep(2200)
  process.kill(shell)
  await until(() => w.term(second)?.status === 'dead', 'a dead terminal')
  await w.sees(second, /before-the-end/)
  await w.post('close', { id: second })
  await until(() => w.list.terms.length === 0)
})

test('an end right after typing was asked for, whatever the exit code', async () => {
  await w.watch(B)
  for (const [kind, keys] of [['cmd', ['no-such-command\r', 'abc', '\x1b', 'exit\r']], ['cmd', ['exit 5\r']], ['cmd', ['exi', '\x1b[D', '\x1b[C', 't /b 3\r']]]) {
    const { id } = await w.create(B, kind)
    await w.sees(id, />/)
    for (const key of keys) { await w.type(id, key); await sleep(150) }
    await until(() => w.list.terms.length === 0, `${JSON.stringify(keys)} to remove it`)
  }
})

test('what the terminal answers by itself is not the user typing', async () => {
  await w.watch(B)
  const { id } = await w.create(B, 'cmd')
  await w.sees(id, />/)
  await w.type(id, 'node -e "console.log(\'SHELL\'+process.ppid+\';\')"\r')
  const shell = Number((await w.sees(id, /SHELL(\d+);/))[1])
  await sleep(2200)
  await w.post('input', { id, data: '\x1b[I', auto: true, at: Date.now() })
  process.kill(shell)
  await until(() => w.term(id)?.status === 'dead', 'a dead terminal')
  await w.post('close', { id })
  await until(() => w.list.terms.length === 0)
})

test('keys that are old when they arrive are never typed', async () => {
  await w.watch(B)
  const { id } = await w.create(B, 'cmd')
  await w.sees(id, />/)
  assert.equal((await w.post('input', { id, data: 'echo TOO-LATE\r', at: Date.now() - 2600 })).status, 408)
  assert.equal((await w.post('input', { id, data: 'echo no-time\r' })).status, 400)
  assert.equal((await w.type(id, 'echo ON-TIME\r')).status, 204)
  await w.sees(id, /ON-TIME[\s\S]*ON-TIME/)
  assert.doesNotMatch(w.text(id), /TOO-LATE|no-time/)
  await w.post('close', { id })
  await until(() => w.list.terms.length === 0)
})

// stops a process as it is, and lets it go on
const freeze = (pid, on) => execFileSync('powershell', ['-NoProfile', '-Command', `Add-Type -Name N -Namespace R -MemberDefinition '[DllImport("ntdll.dll")] public static extern int Nt${on ? 'Suspend' : 'Resume'}Process(System.IntPtr h);'; [R.N]::Nt${on ? 'Suspend' : 'Resume'}Process((Get-Process -Id ${pid}).Handle)`], { windowsHide: true })

test('keys held up in a stopped host are thrown away when it goes on', async () => {
  await w.watch(B)
  const { id } = await w.create(B, 'cmd')
  await w.sees(id, />/)
  const host = Number(execFileSync('powershell', ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.ParentProcessId -eq ${process.pid} -and $_.CommandLine -match 'terminal-host' }).ProcessId`], { encoding: 'utf8' }).trim())
  let answer
  freeze(host, true)
  try {
    answer = w.type(id, 'echo HELD-UP\r')
    await sleep(3000)
  } finally { freeze(host, false) }
  assert.equal((await answer).status, 408)
  await w.type(id, 'echo GOING-ON\r')
  await w.sees(id, /GOING-ON[\s\S]*GOING-ON/)
  assert.doesNotMatch(w.text(id), /HELD-UP/)
  await w.post('close', { id })
  await until(() => w.list.terms.length === 0)
})

// sizes a window goes through; a list in a list is a drag, with no time to settle in between
const RESIZES = {
  'narrower and back': [[80, 10], [140, 10]],
  'very narrow and back, twice': [[70, 10], [36, 10], [140, 10], [36, 10], [140, 10]],
  taller: [[140, 30]],
  'taller and shorter': [[140, 30], [140, 6], [140, 30], [140, 10]],
  drag: [[[130, 11], [110, 13], [90, 15], [70, 17], [50, 19], [60, 14], [90, 9], [120, 7], [140, 10]]],
}
const ROW = n => `ROW-${n}-abcdefghijklmnopqrstuvwxyz0123456789abcdefghijklmnopqrstuvwxyz中文-END-${n}`
const LOOP = (n, extra = '') => `for /L %i in (1,1,${n}) do @${extra}echo ROW-%i-abcdefghijklmnopqrstuvwxyz0123456789abcdefghijklmnopqrstuvwxyz中文-END-%i\r`

// every row, in order, then the two lines typed afterwards
async function intact(window, id, count, label) {
  const lines = await until(async () => { const l = await window.lines(id); return l.includes('second-after') && l }, `${label}: ${JSON.stringify((await window.lines(id)).slice(-12))}`)
  const at = [...Array.from({ length: count }, (_, i) => lines.indexOf(ROW(i + 1))), lines.indexOf('first-after'), lines.indexOf('second-after')]
  const lost = at.filter(i => i < 0).length
  assert.equal(lost, 0, `${label}: ${lost} of ${at.length} missing: ${JSON.stringify(lines.slice(-20))}`)
  assert.deepEqual(at, [...at].sort((a, b) => a - b), `${label}: in order`)
}

for (const [name, sizes] of [...Object.entries(RESIZES), ['while it is printing', RESIZES['very narrow and back, twice']]]) {
  test(`no output is lost to a change of size: ${name}`, async () => {
    await w.watch(B)
    const window = await openWindow(port, app.token, { drawn: true })
    await window.watch(B)
    const { id } = await window.create(B, 'cmd', { cols: 140, rows: 10 })
    await window.sees(id, />/)
    const printing = name === 'while it is printing'
    await window.type(id, LOOP(60, printing ? 'ping -n 1 127.0.0.1 >nul & ' : ''))
    await window.sees(id, printing ? /ROW-3-/ : /中文-END-60/)
    await sleep(printing ? 0 : 300)
    for (const size of sizes) {
      for (const [cols, rows] of Array.isArray(size[0]) ? size : [size]) await window.post('resize', { id, cols, rows })
      await sleep(printing ? 120 : 400)
    }
    await window.sees(id, /中文-END-60\r?\n[\s\S]*>/)
    await sleep(500)
    await window.type(id, 'echo first-after\r')
    await sleep(500)
    await window.type(id, 'echo second-after\r')
    await intact(window, id, 60, 'the window that was there')
    // one that was reloaded, and so a second one
    const fresh = await openWindow(port, app.token, { drawn: true })
    await fresh.watch(B)
    await intact(fresh, id, 60, 'a window opened afterwards')
    fresh.close()
    await window.post('close', { id })
    await until(() => !window.term(id))
    window.close()
  })
}

for (const kind of ['powershell', 'bash']) test(`${kind} starts in the project folder and takes Chinese`, async t => {
  const list = await w.watch(A)
  if (!list.kinds.some(k => k.kind === kind)) return t.skip('not on this computer')
  const { id } = await w.create(A, kind)
  await w.sees(id, kind === 'bash' ? /\$ / : /PS .*>/)
  await w.type(id, `echo "got-中文"; ${kind === 'bash' ? 'pwd' : '(Get-Location).Path'}\r`)
  await w.sees(id, /[\r\n]got-中文[\s\S]*a 中文/)
  if (kind === 'powershell') {
    await w.type(id, `if ((Get-PSReadLineOption).HistorySavePath.StartsWith($env:APPDATA)) { echo ('own' + '-history') }\r`)
    await w.sees(id, /own-history/)
  }
  await w.post('close', { id })
  await until(() => !w.term(id))
})

test('closing a terminal ends the programs in it', async () => {
  await w.watch(A)
  const { id } = await w.create(A, 'cmd')
  await w.sees(id, />/)
  await w.type(id, 'node -e "console.log(\'PID\'+process.pid+\';\');setInterval(()=>0,1000)"\r')
  const pid = Number((await w.sees(id, /PID(\d+);/))[1])
  assert.ok(alive(pid))
  await w.post('close', { id })
  await until(() => !alive(pid) && !w.term(id), 'the program to end')
})

test('a change of size while a full-screen program runs loses nothing either', async () => {
  await w.watch(B)
  const window = await openWindow(port, app.token, { drawn: true })
  await window.watch(B)
  const { id } = await window.create(B, 'cmd', { cols: 140, rows: 10 })
  await window.sees(id, />/)
  await window.type(id, LOOP(60))
  await window.sees(id, /中文-END-60/)
  // takes the whole screen and gives it back at the next key
  await window.type(id, 'node -e "process.stdout.write(\'\\x1b[?1049hFULL\');process.stdin.setRawMode(true);process.stdin.once(\'data\',()=>{process.stdout.write(\'\\x1b[?1049l\');process.exit()})"\r')
  await window.sees(id, /\?1049h|FULL/)
  for (const [cols, rows] of [[36, 10], [140, 30], [140, 10]]) {
    await window.post('resize', { id, cols, rows })
    await sleep(400)
  }
  await window.type(id, 'q')
  await sleep(700)
  await window.type(id, 'echo first-after\r')
  await sleep(500)
  await window.type(id, 'echo second-after\r')
  await intact(window, id, 60, 'the window that was there')
  const fresh = await openWindow(port, app.token, { drawn: true })
  await fresh.watch(B)
  await intact(fresh, id, 60, 'a window opened afterwards')
  fresh.close()
  await window.post('close', { id })
  await until(() => !window.term(id))
  window.close()
})

test('exit closes the terminal although something it started is still running, and ends that too', async () => {
  await w.watch(A)
  const { id } = await w.create(A, 'cmd')
  await w.sees(id, />/)
  await w.type(id, 'start /b node -e "console.log(\'PID\'+process.pid+\';\');setInterval(()=>0,1000)"\r')
  const pid = Number((await w.sees(id, /PID(\d+);/))[1])
  await w.type(id, 'exit\r')
  await until(() => !w.term(id), 'the terminal to go', 10000)
  await until(() => !alive(pid), 'what it started to end')
})

test('a window that falls far behind gets no more until it catches up, then everything anew', async () => {
  await w.watch(B)
  const { id } = await w.create(B, 'cmd')
  await w.sees(id, />/)
  w.autoAck = false
  let got = 0
  await w.type(id, 'node -e "for(let i=0;i<60000;i++)console.log(\'x\'.repeat(100));console.log(\'FINI\'+\'SHED\')"\r')
  await until(() => { const now = w.out[id].length, still = now === got; got = now; return still && now > 1000000 ? true : sleep(1500).then(() => false) }, 'the flow to stop', 60000)
  assert.ok(got < 4000000, `held back at ${got}`)
  assert.equal((await request(port, '/api/ping', { headers: { 'x-console-key': app.token } })).status, 200)
  const resets = w.resets[id]
  w.autoAck = true
  await w.post('ack', { n: got })
  await w.sees(id, /FINISHED/, 40000)
  assert.equal(w.resets[id], resets + 1)
  assert.ok(w.replayed[id] < 1000000, `only the last 5,000 lines are sent again: ${w.replayed[id]}`)
  await w.post('close', { id })
  await until(() => !w.term(id))
})

test('a window that falls behind while the size changes gets what it missed, also after another project', async () => {
  await w.watch(B)
  const slow = await openWindow(port, app.token, { drawn: true })
  await slow.watch(B)
  const { id } = await slow.create(B, 'cmd', { cols: 140, rows: 10 })
  await slow.sees(id, />/)
  slow.autoAck = false
  await slow.type(id, 'node -e "for(let i=0;i<24000;i++)console.log(\'x\'.repeat(100));for(let i=1;i<=40;i++)console.log(\'LINE\'+\'-\'+i+\'-\')"\r')
  await until(() => slow.out[id].length > 2000000, 'the window to be behind', 60000)
  await w.sees(id, /LINE-40-/, 60000)
  await slow.post('resize', { id, cols: 100, rows: 12 })
  await sleep(600)
  // away and back without having caught up; says what it has, as the page does
  await slow.watch(A)
  await slow.watch(B, { [id]: slow.seq[id] })
  slow.autoAck = true
  await slow.sees(id, /LINE-40-/, 20000)
  const lines = await slow.lines(id)
  for (let i = 1; i <= 40; i++) assert.ok(lines.includes(`LINE-${i}-`), `LINE-${i}-`)
  await slow.post('close', { id })
  await until(() => !slow.term(id))
  slow.close()
})

test('two windows of different widths: only the one that typed last sets the size, and both draw the same', async () => {
  await w.watch(B)
  const [one, two] = [await openWindow(port, app.token, { drawn: true }), await openWindow(port, app.token, { drawn: true })]
  await one.watch(B)
  await two.watch(B)
  const { id } = await one.create(B, 'cmd', { cols: 140, rows: 10 })
  await two.sees(id, />/)
  const type = (window, data, cols, rows) => window.post('input', { id, data, at: Date.now(), cols, rows })
  await type(one, 'echo from-one\r', 120, 12)
  await until(() => String(two.sizes[id]) === '120,12', 'the size of the one that typed')
  const answer = await two.post('resize', { id, cols: 70, rows: 8 })
  // no size in the answer: it comes in step with the output, and an old one would put the window out of step
  assert.deepEqual([answer.status, answer.body], [204, ''])
  await two.watch(A)
  await two.watch(B)
  assert.deepEqual([two.term(id).cols, two.term(id).rows], [120, 12]) // what the server says is what it is
  await type(two, 'echo from-two\r', 70, 8)
  await until(() => String(one.sizes[id]) === '70,8', 'the size of the other')
  await one.sees(id, /[\r\n]from-two/)
  await sleep(400)
  assert.deepEqual((await one.lines(id)).filter(Boolean), (await two.lines(id)).filter(Boolean))
  await one.post('close', { id })
  await until(() => !w.term(id))
  one.close()
  two.close()
})

test('the window that typed last still sets the size after it was reloaded', async () => {
  const name = 'the-window-that-typed'
  await w.watch(B)
  let one = await openWindow(port, app.token, { window: name })
  const two = await openWindow(port, app.token)
  await one.watch(B)
  await two.watch(B)
  const { id } = await one.create(B, 'cmd', { cols: 140, rows: 10 })
  await one.post('input', { id, data: '', at: Date.now(), cols: 120, rows: 12 })
  await until(() => String(two.sizes[id]) === '120,12', 'its size')
  one.close()
  one = await openWindow(port, app.token, { window: name })
  await one.watch(B)
  await two.post('resize', { id, cols: 70, rows: 8 })
  await one.post('resize', { id, cols: 118, rows: 11 })
  await until(() => String(two.sizes[id]) === '118,11', 'its size again')
  await one.post('close', { id })
  await until(() => !w.term(id))
  one.close()
  two.close()
})

test('closing the one in front brings its neighbour: the next, else the one before', () => {
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map(id => ({ id }))
  assert.equal(neighbour([a, b, c, d], [a, c, d], 'b'), 'c')
  assert.equal(neighbour([a, b, c, d], [a, b, c], 'd'), 'c')
  assert.equal(neighbour([a, b, c, d], [a], 'c'), 'a')
  assert.equal(neighbour([a], [], 'a'), undefined)
})

test('with the packages missing, everything else still works', async () => {
  const d = tempDir(), other = createApp({ claudeDir: claude, dir: d, pollMs: 100, terminalOptions: { modules: path.join(d, 'no-modules') } })
  const p = await other.listen(), get = url => request(p, url, { headers: { 'x-console-key': other.token } })
  assert.equal((await get('/')).status, 200)
  assert.equal((await get('/app.js')).status, 200)
  assert.equal((await get('/vendor/xterm.mjs')).status, 404)
  const window = await openWindow(p, other.token)
  await until(async () => (await window.post('watch', { project: A })).status === 204)
  assert.equal((await window.watch(A)).problem, 'package')
  assert.deepEqual(await window.create(A, 'cmd'), { status: 409, problem: 'package' })
  window.close()
  other.close()
  fs.rmSync(d, { recursive: true, force: true })
})

test('a host that no server comes back to ends everything by itself', async () => {
  const d = tempDir(), other = createApp({ claudeDir: claude, dir: d, pollMs: 100 })
  const p = await other.listen(), window = await openWindow(p, other.token)
  await until(async () => (await window.post('watch', { project: B })).status === 204)
  const { id } = await window.create(B, 'cmd')
  await window.sees(id, />/)
  await window.type(id, 'node -e "console.log(\'PID\'+process.pid+\';\');setInterval(()=>0,1000)"\r')
  const pid = Number((await window.sees(id, /PID(\d+);/))[1])
  window.close()
  other.close() // gone without saying anything
  await sleep(700)
  assert.ok(alive(pid))
  await until(() => !alive(pid), 'the host to give up')
  fs.rmSync(d, { recursive: true, force: true })
})

test('a host with no terminal left leaves, and a new one is started when asked', async () => {
  await w.watch(B)
  const one = (await w.create(B, 'cmd')).id
  await w.sees(one, />/)
  await w.post('close', { id: one })
  await until(() => !w.term(one))
  await sleep(4000)
  const two = (await w.create(B, 'cmd')).id
  await w.sees(two, />/)
  await w.post('close', { id: two })
  await until(() => !w.term(two))
})

test('shutting down ends the host and every program', async () => {
  await w.watch(A)
  const { id } = await w.create(A, 'cmd')
  await w.sees(id, />/)
  await w.type(id, 'node -e "console.log(\'PID\'+process.pid+\';\'+process.ppid+\';\');setInterval(()=>0,1000)"\r')
  const [, pid, shell] = await w.sees(id, /PID(\d+);(\d+);/)
  await app.terminals.shutdown()
  await until(() => !alive(Number(pid)) && !alive(Number(shell)), 'the programs to end')
})
