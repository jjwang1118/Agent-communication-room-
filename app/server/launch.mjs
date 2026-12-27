// Starts the server if none answers, then opens the window.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { dataDir, readJson } from './settings.mjs'

const dir = dataDir(), info = path.join(dir, 'server.json'), lock = path.join(dir, 'start.lock')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function running() {
  const saved = readJson(info)
  if (!saved?.port || !saved.token) return null
  try {
    const res = await fetch(`http://127.0.0.1:${saved.port}/api/ping`, { headers: { 'x-console-key': saved.token }, signal: AbortSignal.timeout(2000) })
    return res.ok && await res.text() === 'agent-console' ? saved : null
  } catch { return null }
}

function startServer() {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./index.mjs', import.meta.url))],
    { detached: true, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
  const failure = { exited: false, message: '' }
  child.stderr.on('data', data => { failure.message = (failure.message + data).slice(-2000) })
  child.on('exit', () => { failure.exited = true })
  child.on('error', error => { failure.exited = true; failure.message = error.message })
  return { child, failure }
}

const STALE = 3000 // the owner touches the lock twice a second

function isAlive(pid) {
  try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' }
}

// left over: its owner is gone, or nobody has touched it (the pid may belong to another program by now)
function removeStaleLock() {
  try {
    const age = Date.now() - fs.statSync(lock).mtimeMs, pid = Number(fs.readFileSync(lock, 'utf8'))
    if (age > STALE || (pid > 0 && !isAlive(pid))) fs.unlinkSync(lock)
  } catch {}
}

// two quick double clicks must not start two servers
async function takeLock() {
  removeStaleLock()
  try { fs.writeFileSync(lock, String(process.pid), { flag: 'wx' }) } catch { return false }
  await sleep(50) // someone clearing a stale lock may have taken ours with it
  try { return fs.readFileSync(lock, 'utf8') === String(process.pid) } catch { return false }
}

async function ensureServer() {
  fs.mkdirSync(dir, { recursive: true })
  for (const end = Date.now() + 30000; Date.now() < end;) {
    let found = await running()
    if (found) return found
    if (!await takeLock()) { await sleep(200); continue }
    const beat = setInterval(() => { try { fs.utimesSync(lock, new Date(), new Date()) } catch {} }, 500)
    try {
      if ((found = await running())) return found
      const { child, failure } = startServer()
      for (let j = 0; j < 100; j++) {
        await sleep(100)
        if ((found = await running())) {
          child.stderr.destroy()
          child.unref()
          return found
        }
        if (failure.exited) break
      }
      child.kill()
      throw new Error(failure.message.trim() || '伺服器沒有回應')
    } finally {
      clearInterval(beat)
      try { fs.unlinkSync(lock) } catch {}
    }
  }
  throw new Error('等待另一次啟動逾時')
}

function openWindow(url) {
  if (process.env.AGENT_CONSOLE_NO_OPEN) return
  const edge = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA]
    .filter(Boolean).map(base => path.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe')).find(fs.existsSync)
  // extra browser switches, used by tests to keep their own profile
  const extra = JSON.parse(process.env.AGENT_CONSOLE_EDGE_ARGS || '[]')
  const [command, args] = edge ? [edge, [`--app=${url}`, ...extra]] : ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
  spawn(command, args, { detached: true, stdio: 'ignore' }).on('error', fail).unref()
}

function fail(error) {
  console.error(`\n無法啟動 agent-console。\n原因：${error.message}\n`)
  process.exitCode = 1
}

try {
  const { port, token } = await ensureServer()
  openWindow(`http://127.0.0.1:${port}/?key=${token}`)
} catch (error) {
  fail(error)
}
