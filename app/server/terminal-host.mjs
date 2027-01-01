// Holds the terminals. A process of its own, so that they go on while the server is replaced.
// The server talks to it over a named pipe, one JSON object on each line; the pipe's name and the key
// come on standard input. With no server for a while it ends every terminal, then itself.
import { execFile, fork } from 'node:child_process'
import crypto from 'node:crypto'
import { createRequire } from 'node:module'
import net from 'node:net'
import { createMirror } from './terminal-mirror.mjs'

const require = createRequire(import.meta.url)
const BATCH = 12, EMPTY_MS = 3000, QUIET_MS = 600
// a key older than this is not typed any more: the window has said, or is about to, that it was not sent
const STALE_MS = 2500
// an end this soon after the user typed was asked for
const ASKED_MS = 2000
// this much output waiting to be read into the screen, and the program waits
const BACKLOG = 4000000, CAUGHT_UP = 1000000
const GRACE = Number(process.env.AGENT_CONSOLE_HOST_GRACE_MS) || 30000
const terms = new Map() // id -> terminal
let full = false, server = null, graceTimer = null, emptyTimer = null, ending = false

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const alive = pid => { try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' } }

// as the user's own environment, without what belongs to this program or to another Claude session
// (started from inside Claude Code, it also inherits what that sets for its own commands: no colors, no git questions)
const terminalEnv = env => {
  const drop = env.CLAUDECODE ? /^(CLAUDECODE|CLAUDE_CODE_.*|AGENT_CONSOLE_.*|NO_COLOR|GIT_EDITOR|GIT_ASKPASS|GIT_TERMINAL_PROMPT)$/i : /^(CLAUDE_CODE_.*|AGENT_CONSOLE_.*)$/i
  return Object.fromEntries(Object.entries(env).filter(([key]) => !drop.test(key)))
}

function say(message) {
  if (!server || server.destroyed) return
  // the pipe is full: the programs wait until it has been read
  if (!server.write(`${JSON.stringify(message)}\n`)) {
    full = true
    for (const term of terms.values()) term.pty?.pause()
  }
}
// goes on unless the pipe or the terminal's own screen is behind
function resume(term) {
  if (!full && term.backlog < CAUGHT_UP) term.pty?.resume()
}
const list = () => [...terms.values()].map(({ id, project, kind, name, status, cols, rows, pid }) => ({ id, project, kind, name, status, cols, rows, pid }))
const changed = () => say({ ev: 'list', terms: list() })

// reads what has arrived into the screen
function flush(term) {
  clearTimeout(term.timer)
  term.timer = null
  const data = term.pending
  if (!data) return
  term.pending = ''
  term.backlog += data.length
  if (term.backlog > BACKLOG) term.pty?.pause()
  term.screen.write(data).then(() => {
    term.backlog -= data.length
    resume(term)
  })
}

function nameFor(project, label) {
  const taken = new Set([...terms.values()].filter(t => t.project === project).map(t => t.name))
  if (!taken.has(label)) return label
  for (let n = 2; ; n++) if (!taken.has(`${label} ${n}`)) return `${label} ${n}`
}

function reason(error) {
  const code = /error code: (\d+)/.exec(error.message)?.[1]
  if (code === '267') return '這個資料夾打不開'
  if (code === '2' || /File not found/i.test(error.message)) return '這台電腦上找不到這個程式'
  if (code === '5') return 'Windows 不允許啟動這個程式'
  return '程式沒有啟動起來'
}

function create({ project, kind, label, file, args, env, cwd, cols, rows }) {
  // the newer console that comes with node-pty: the one built into Windows drops lines when the width changes
  const pty = require('node-pty').spawn(file, args, { cols, rows, cwd, useConptyDll: true, env: { ...terminalEnv(process.env), ...env } })
  const id = crypto.randomBytes(8).toString('hex')
  const term = { id, project, kind, name: nameFor(project, label), status: 'running', cols, rows,
    pid: pty.pid, pty, screen: createMirror({ cols, rows, send: message => say({ ...message, id }) }), pending: '', timer: null, backlog: 0, typedAt: 0, heard: 0 }
  terms.set(term.id, term)
  clearTimeout(emptyTimer)
  let first = true
  pty.onData(data => {
    // that console first asks what kind of terminal it has: answered here, so that no window has to,
    // and no late answer ends up on the command line
    if (first && data.includes('\x1b[c')) {
      data = data.replace('\x1b[c', '')
      pty.write('\x1b[?1;2c')
    }
    first = false
    term.heard = Date.now()
    term.pending += data
    term.timer ??= setTimeout(flush, BATCH, term)
  })
  const exited = (exitCode, at) => {
    if (!terms.has(term.id) || term.ending || !term.pty) return
    flush(term)
    release(term)
    // ended well, or right after the user typed (`exit`, Ctrl+D): nothing to keep
    if (exitCode === 0 || at - term.typedAt < ASKED_MS) return remove(term)
    term.status = 'dead'
    // told after the last of its output
    term.screen.then(changed)
  }
  pty.onExit(({ exitCode }) => exited(exitCode, Date.now()))
  // that event waits for everything on the console to end; the shell itself leaving is enough,
  // once its last output has arrived
  const agent = pty._agent, ended = agent._$onProcessExit.bind(agent)
  agent._$onProcessExit = exitCode => {
    ended(exitCode)
    const since = Date.now()
    const wait = () => {
      if (!term.pty) return
      if (Date.now() - term.heard < QUIET_MS && Date.now() - since < 5000) return setTimeout(wait, 100)
      exited(exitCode, since)
    }
    setTimeout(wait, QUIET_MS)
  }
  changed()
  return term.id
}

// the programs attached to the terminal's console, listed by node-pty's own helper without showing a window
function attached(pid) {
  return new Promise(resolve => {
    let helper
    // the program's folder may be gone by now: then only the shell is known
    try { helper = fork(require.resolve('node-pty/lib/conpty_console_list_agent'), [String(pid)], { windowsHide: true, silent: true }) }
    catch { return resolve([pid]) }
    const done = pids => { clearTimeout(timer); resolve(pids) }
    const timer = setTimeout(() => { helper.kill(); done([pid]) }, 5000)
    helper.once('message', message => done(message.consoleProcessList))
    helper.once('exit', () => setTimeout(done, 100, [pid]))
  })
}

// closes the pseudo console, and with it whatever is still attached to it
function release(term) {
  const { pty } = term
  if (!pty) return
  term.pty = null
  try { pty.kill() } catch {}
  // node-pty lets go of its reading thread only if more output happens to come
  setTimeout(() => pty._agent?._conoutSocketWorker.dispose(), 1000)
}

// ends a terminal and everything in it, and waits until that is so
async function end(term) {
  term.ending = true
  if (!term.pty) return
  const pids = await attached(term.pid)
  release(term)
  for (let i = 0; i < 30 && pids.some(alive); i++) await sleep(100)
  for (const pid of pids.filter(alive)) await new Promise(resolve => execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve()))
}

function remove(term) {
  if (!terms.delete(term.id)) return
  clearTimeout(term.timer)
  // after its last output has gone out
  term.screen.then(() => term.screen.dispose())
  changed()
  leaveIfEmpty()
}

// with no terminal there is nothing to stay for
function leaveIfEmpty() {
  clearTimeout(emptyTimer)
  if (!terms.size) emptyTimer = setTimeout(endAll, EMPTY_MS)
}

async function endAll() {
  if (ending) return
  ending = true
  // whatever goes wrong while ending one, this process does not stay behind
  await Promise.allSettled([...terms.values()].map(end))
  process.exit(0)
}

function handle(message) {
  const { op, rid } = message, term = terms.get(message.id)
  const reply = value => say({ rid, ...value })
  if (op === 'create') {
    try { reply({ ok: true, id: create(message) }) }
    catch (error) {
      reply({ ok: false, error: reason(error) })
      leaveIfEmpty()
    }
  } else if (op === 'replay') {
    if (!term) return reply({ ok: false })
    flush(term)
    // the size as it is when the copy is made, not when it was asked for
    term.screen.since(message.have, copy => reply({ ok: true, cols: term.cols, rows: term.rows, ...copy }))
  } else if (op === 'shutdown') {
    endAll()
  } else if (!term) {
    reply({ ok: false })
  } else if (op === 'input') {
    if (Date.now() - message.at > STALE_MS) return reply({ ok: false, stale: true })
    if (term.pty) {
      if (!message.auto) term.typedAt = Date.now()
      term.pty.write(message.data)
    }
    reply({ ok: true })
  } else if (op === 'resize') {
    if (term.cols === message.cols && term.rows === message.rows) return
    flush(term)
    term.cols = message.cols
    term.rows = message.rows
    try { term.pty?.resize(term.cols, term.rows) } catch {}
    term.screen.resize(term.cols, term.rows)
  } else if (op === 'clear') {
    flush(term)
    term.screen.clear()
    try { term.pty?.clear() } catch {}
  } else if (op === 'rename') {
    term.name = message.name
    changed()
  } else if (op === 'close') {
    end(term).then(() => remove(term))
  }
}

const matches = (given, key) => typeof given === 'string' && Buffer.byteLength(given) === Buffer.byteLength(key)
  && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(key))

function connection(socket, key) {
  let text = '', trusted = false
  socket.setEncoding('utf8')
  socket.on('error', () => {})
  socket.on('data', data => {
    text += data
    for (let at; (at = text.indexOf('\n')) >= 0;) {
      let message
      try { message = JSON.parse(text.slice(0, at)) } catch { return socket.destroy() }
      text = text.slice(at + 1)
      if (trusted) { handle(message); continue }
      if (!matches(message.auth, key)) return socket.destroy()
      trusted = true
      server?.destroy() // the newest server is the one
      server = socket
      clearTimeout(graceTimer)
      full = false
      socket.on('drain', () => { full = false; for (const term of terms.values()) resume(term) })
      say({ ev: 'hello', terms: list() })
    }
    if (!trusted && text.length > 4096) socket.destroy()
  })
  socket.on('close', () => {
    if (server !== socket) return
    server = null
    full = false
    for (const term of terms.values()) resume(term)
    graceTimer = setTimeout(endAll, GRACE)
  })
}

async function main() {
  let text = ''
  for await (const data of process.stdin) text += data
  const { pipe, key } = JSON.parse(text)
  // a fault in one terminal must not end the others
  process.on('uncaughtException', () => {})
  const listener = net.createServer(socket => connection(socket, key))
  listener.once('error', () => process.exit(1))
  listener.listen(pipe, () => {
    process.stdout.on('error', () => {})
    process.stdout.write('listening\n')
    graceTimer = setTimeout(endAll, GRACE)
  })
}

main()
