// Updating in place with a program running in a terminal, then ending with no window left.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSender } from '../web/terminal-send.js'
import { tempDir, uuid, userRow, writeTranscript } from './fixture.mjs'
import { alive, openWindow, ownHome, sleep, until } from './terminal-client.mjs'

const from = part => fileURLToPath(new URL(`../${part}`, import.meta.url))

test('a running program goes on through an update, and nothing is left when the program ends', async () => {
  const dir = tempDir(), app = path.join(dir, 'app'), data = path.join(dir, 'data'), claude = path.join(dir, 'claude'), work = path.join(dir, 'work')
  for (const part of ['server', 'web']) fs.cpSync(from(part), path.join(app, part), { recursive: true })
  fs.symlinkSync(from('node_modules'), path.join(app, 'node_modules'), 'junction')
  for (const d of [data, work]) fs.mkdirSync(d)
  writeTranscript(claude, 'p', uuid(1), [userRow('假的提示', { cwd: work })])
  fs.writeFileSync(path.join(app, 'version'), '1')
  const env = { ...process.env, ...ownHome(path.join(dir, 'home')), AGENT_CONSOLE_CLAUDE_DIR: claude, AGENT_CONSOLE_DATA_DIR: data, AGENT_CONSOLE_NO_OPEN: '1', AGENT_CONSOLE_IDLE_MS: '1500' }
  const first = spawn(process.execPath, [path.join(app, 'server', 'index.mjs')], { env, stdio: 'ignore' })
  const info = () => { try { return JSON.parse(fs.readFileSync(path.join(data, 'server.json'), 'utf8')) } catch { return null } }
  let pid = 0, server = 0, w
  try {
    const old = await until(info, 'the server')
    server = old.pid
    const project = work.toLowerCase()
    w = await openWindow(old.port, old.token)
    await until(async () => (await w.post('watch', { project })).status === 204, 'the project')
    const { id } = await w.create(project, 'cmd')
    await w.sees(id, />/)
    await w.type(id, 'node -e "console.log(\'PID\'+process.pid+\';\');let i=0;setInterval(()=>console.log(\'N\'+(i++)+\';\'),40)"\r')
    pid = Number((await w.sees(id, /PID(\d+);/))[1])
    await w.sees(id, /N20;/)

    fs.writeFileSync(path.join(app, 'version'), '2')
    const next = await until(() => info()?.pid !== old.pid && info(), 'the new server')
    server = next.pid
    await until(() => w.ended, 'the old connection to end')
    assert.ok(alive(pid))
    const seen = { out: w.out[id], seq: w.seq[id] }
    w = await openWindow(next.port, next.token)
    // as a window that kept its screen: only what it missed
    w.out[id] = seen.out
    w.seq[id] = seen.seq
    await w.watch(project, { [id]: seen.seq })
    const last = Number(/N(\d+);(?![\s\S]*N\d+;)/.exec(w.text(id))?.[1] ?? 0)
    await w.sees(id, new RegExp(`N${last + 60};`))
    const numbers = [...w.text(id).matchAll(/N(\d+);/g)].map(m => Number(m[1]))
    assert.deepEqual(numbers, numbers.map((_, i) => i), 'nothing missing and nothing twice')
    assert.ok(!w.twice)
    assert.equal(w.resets[id], undefined)
    // a window that was reloaded gets all of it
    const fresh = await openWindow(next.port, next.token)
    await fresh.watch(project)
    await fresh.sees(id, /N0;[\s\S]*N20;/)
    fresh.close()
    await w.type(id, '\x03')
    await until(() => !alive(pid), 'Ctrl+C to reach it')

    await w.type(id, 'node -e "console.log(\'AGAIN\'+process.pid+\';\');setInterval(()=>0,1000)"\r')
    pid = Number((await w.sees(id, /AGAIN(\d+);/))[1])
    w.close() // the last window
    await until(() => !alive(next.pid), 'the server to end')
    await until(() => !alive(pid), 'the program to end', 5000)
  } finally {
    w?.close()
    first.kill()
    if (server && alive(server)) process.kill(server)
    await sleep(500)
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})

test('the host ends everything although the program folder has gone with the server', async () => {
  const dir = tempDir(), app = path.join(dir, 'app'), data = path.join(dir, 'data'), claude = path.join(dir, 'claude'), work = tempDir()
  for (const part of ['server', 'web']) fs.cpSync(from(part), path.join(app, part), { recursive: true })
  fs.symlinkSync(from('node_modules'), path.join(app, 'node_modules'), 'junction')
  fs.mkdirSync(data)
  writeTranscript(claude, 'p', uuid(1), [userRow('假的提示', { cwd: work })])
  const env = { ...process.env, ...ownHome(path.join(dir, 'home')), AGENT_CONSOLE_CLAUDE_DIR: claude, AGENT_CONSOLE_DATA_DIR: data, AGENT_CONSOLE_NO_OPEN: '1', AGENT_CONSOLE_HOST_GRACE_MS: '1500' }
  const server = spawn(process.execPath, [path.join(app, 'server', 'index.mjs')], { env, stdio: 'ignore' })
  let pid = 0, w
  try {
    const info = await until(() => { try { return JSON.parse(fs.readFileSync(path.join(data, 'server.json'), 'utf8')) } catch { return null } }, 'the server')
    w = await openWindow(info.port, info.token)
    const project = work.toLowerCase()
    await until(async () => (await w.post('watch', { project })).status === 204, 'the project')
    const { id } = await w.create(project, 'cmd')
    await w.sees(id, />/)
    await w.type(id, 'node -e "console.log(\'PID\'+process.pid+\';\');setInterval(()=>0,1000)"\r')
    pid = Number((await w.sees(id, /PID(\d+);/))[1])
    server.kill()
    await sleep(200)
    fs.rmSync(app, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    await until(() => !alive(pid), 'the program to end')
  } finally {
    w?.close()
    server.kill()
    if (pid && alive(pid)) process.kill(pid)
    await sleep(500)
    for (const d of [dir, work]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})

// stops a process as it is, and lets it go on
const freeze = (pid, on) => execFileSync('powershell', ['-NoProfile', '-Command', `Add-Type -Name N -Namespace R -MemberDefinition '[DllImport("ntdll.dll")] public static extern int Nt${on ? 'Suspend' : 'Resume'}Process(System.IntPtr h);'; [R.N]::Nt${on ? 'Suspend' : 'Resume'}Process((Get-Process -Id ${pid}).Handle)`], { windowsHide: true })

// What the window says was not sent is never run, although it had already reached the server's side of the line.
test('keys held up in a stopped server are thrown away, and a large paste still goes through', async () => {
  const dir = tempDir(), data = path.join(dir, 'data'), claude = path.join(dir, 'claude'), work = path.join(dir, 'work')
  for (const d of [data, work]) fs.mkdirSync(d)
  writeTranscript(claude, 'p', uuid(1), [userRow('假的提示', { cwd: work })])
  const env = { ...process.env, ...ownHome(path.join(dir, 'home')), AGENT_CONSOLE_CLAUDE_DIR: claude, AGENT_CONSOLE_DATA_DIR: data, AGENT_CONSOLE_NO_OPEN: '1', AGENT_CONSOLE_HOST_GRACE_MS: '1500' }
  const server = spawn(process.execPath, [from('server/index.mjs')], { env, stdio: 'ignore' })
  const real = globalThis.fetch
  let w
  try {
    const info = await until(() => { try { return JSON.parse(fs.readFileSync(path.join(data, 'server.json'), 'utf8')) } catch { return null } }, 'the server')
    w = await openWindow(info.port, info.token)
    const project = work.toLowerCase()
    await until(async () => (await w.post('watch', { project })).status === 204, 'the project')
    const { id } = await w.create(project, 'cmd')
    await w.sees(id, />/)
    // the page's own sender, pointed at this server
    globalThis.fetch = (url, options) => real(`http://127.0.0.1:${info.port}${url}`, { ...options, headers: { 'x-console-key': info.token, origin: `http://127.0.0.1:${info.port}` } })
    let lost = 0
    const sender = createSender(() => lost++)
    sender.connect(w.conn)

    freeze(server.pid, true)
    try {
      sender.input(id, 'echo HELD-UP\r', {})
      await sleep(4500)
    } finally { freeze(server.pid, false) }
    await sleep(500)
    assert.equal(lost, 1, 'the user is told')
    sender.input(id, 'echo GOING-ON\r', {})
    await w.sees(id, /GOING-ON[\s\S]*GOING-ON/)
    assert.doesNotMatch(w.text(id), /HELD-UP/)

    const file = path.join(work, 'pasted.txt')
    const program = 'let n=0;process.stdin.setRawMode(true);process.stdin.on(\'data\',d=>{n+=d.length;if(d.includes(\'!\')){require(\'fs\').writeFileSync(\'pasted.txt\',String(n));process.exit()}});console.log(\'READY\')'
    fs.writeFileSync(path.join(work, 'count.js'), program)
    sender.input(id, 'node count.js\r', {})
    await w.sees(id, /\nREADY/)
    sender.input(id, 'x'.repeat(400000) + '!', {})
    await until(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8') === '400001', 'all of the paste', 60000)
    assert.equal(lost, 1)
  } finally {
    globalThis.fetch = real
    w?.close()
    server.kill()
    await sleep(2500) // the host leaves by itself
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})
