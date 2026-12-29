// The server's end of the pipe to the terminal host: starts the host when one is needed.
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import net from 'node:net'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const HOST = fileURLToPath(new URL('./terminal-host.mjs', import.meta.url))

function startHost(identity) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOST], { detached: true, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], cwd: os.homedir() })
    const failed = () => { clearTimeout(timer); child.kill(); reject(new Error('host did not start')) }
    const timer = setTimeout(failed, 10000)
    child.once('error', failed)
    child.once('exit', failed)
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify(identity))
    child.stdout.once('data', () => {
      clearTimeout(timer)
      child.removeListener('exit', failed)
      child.stdout.destroy()
      child.unref()
      resolve()
    })
  })
}

// `onEvent` gets everything the host says by itself; `onDown` when the pipe is lost
export function createHostLink({ identity = null, onEvent, onDown }) {
  let socket = null, connecting = null, last = 0, closed = false
  const waiting = new Map() // request id -> what to do with the answer

  function open() {
    return new Promise((resolve, reject) => {
      const next = net.connect(identity.pipe)
      let text = '', greeted = false
      const timer = setTimeout(() => next.destroy(), 3000)
      next.setEncoding('utf8')
      next.on('error', () => {})
      next.on('connect', () => next.write(`${JSON.stringify({ auth: identity.key })}\n`))
      next.on('data', data => {
        text += data
        for (let at; (at = text.indexOf('\n')) >= 0;) {
          const message = JSON.parse(text.slice(0, at))
          text = text.slice(at + 1)
          if (message.ev === 'hello') { greeted = true; socket = next; clearTimeout(timer); resolve() }
          // handled at once, not later: what follows on the pipe comes after this answer
          if (message.ev) onEvent(message)
          else { const then = waiting.get(message.rid); waiting.delete(message.rid); then?.(message) }
        }
      })
      next.on('close', () => {
        clearTimeout(timer)
        if (!greeted) return reject(new Error('no host'))
        if (socket !== next) return
        socket = null
        for (const then of waiting.values()) then({ ok: false, lost: true })
        waiting.clear()
        if (!closed) onDown()
      })
    })
  }

  // false when there is no host and none is to be started
  function connect(start) {
    if (closed) return Promise.resolve(false)
    if (socket) return Promise.resolve(true)
    if (connecting) return connecting.then(done => done || (start ? connect(start) : false))
    connecting = (async () => {
      if (identity) {
        try { await open(); return true } catch { identity = null }
      }
      if (!start) return false
      identity = { pipe: `\\\\.\\pipe\\agent-console-${crypto.randomBytes(16).toString('hex')}`, key: crypto.randomBytes(32).toString('hex') }
      await startHost(identity)
      await open()
      return true
    })().finally(() => { connecting = null })
    return connecting
  }

  function tell(message, then) {
    if (!socket) return then?.({ ok: false, lost: true })
    if (then) { message.rid = ++last; waiting.set(message.rid, then) }
    socket.write(`${JSON.stringify(message)}\n`)
  }

  return {
    connect,
    tell,
    ask: message => new Promise(resolve => tell(message, resolve)),
    identity: () => identity,
    // ends every terminal and the host with them
    async shutdown() {
      if (!await connect(false).catch(() => false)) return
      const gone = new Promise(resolve => socket.once('close', resolve))
      tell({ op: 'shutdown' })
      await Promise.race([gone, new Promise(resolve => setTimeout(resolve, 15000).unref())])
    },
    // leaves the host and its terminals running
    close() {
      closed = true
      socket?.destroy()
    },
  }
}
