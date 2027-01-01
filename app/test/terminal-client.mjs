// A stand-in for a window: listens to the events and posts what the terminal block posts.
import fs from 'node:fs'
import { createRequire } from 'node:module'
import http from 'node:http'
import path from 'node:path'
import { align } from '../web/terminal-align.js'

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

export async function until(check, what = 'it', ms = 20000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) {
    const got = await check()
    if (got) return got
  }
  throw new Error(`timed out waiting for ${what}`)
}

// the text without the terminal's control sequences
export const plain = data => data.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-_]/g, '')

export const alive = pid => { try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' } }

// a home of its own for the shells: nothing a test types may reach the user's own history
export function ownHome(dir) {
  const APPDATA = path.join(dir, 'AppData', 'Roaming')
  fs.mkdirSync(APPDATA, { recursive: true })
  return { USERPROFILE: dir, APPDATA, HOME: dir, HOMEDRIVE: dir.slice(0, 2), HOMEPATH: dir.slice(2), HISTFILE: path.join(dir, '.bash_history') }
}

// what a window would be showing: the same messages applied to the same terminal code, without a browser
function createScreen() {
  const require = createRequire(import.meta.url)
  const { Terminal } = require('@xterm/headless')
  let term = null, options = null
  // as in the page, a change of size waits for what is being drawn
  const after = job => term.write('', job)
  return {
    apply(msg, build) {
      if (msg.type === 'replay') {
        options ??= { scrollback: 5000, allowProposedApi: true, reflowCursorLine: true, windowsPty: { backend: 'conpty', buildNumber: build } }
        term ??= new Terminal({ ...options, cols: msg.cols, rows: msg.rows })
        if (msg.reset) term.write('\x1bc')
        after(() => term.resize(msg.cols, msg.rows))
        term.write(msg.data)
      } else if (!term) return
      else if (msg.type === 'data') term.write(msg.data)
      else if (msg.type === 'size') after(() => term.resize(msg.cols, msg.rows))
      else if (msg.type === 'align') after(() => align(term, msg.row, msg.col))
      else if (msg.type === 'clear') after(() => term.clear())
    },
    // whole lines: a wrapped one is put together again
    async lines() {
      if (!term) return []
      await new Promise(done => term.write('', done))
      const buffer = term.buffer.active, lines = []
      for (let i = 0; i < buffer.length; i++) {
        const line = buffer.getLine(i), text = line.translateToString(true)
        if (line.isWrapped && lines.length) lines[lines.length - 1] += text
        else lines.push(text)
      }
      return lines
    },
  }
}

export function request(port, url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: url, method, headers, agent: false }, res => {
      let data = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { data += chunk })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }))
    })
    req.on('error', reject)
    req.end(body)
  })
}

export async function openWindow(port, token, { drawn = false, window } = {}) {
  const headers = { 'x-console-key': token }
  const w = { conn: '', list: null, out: {}, seq: {}, resets: {}, replayed: {}, sizes: {}, events: 0, clears: 0, ended: false, autoAck: true }
  const screens = {}
  // the lines a window would have; `drawn` when the packages are there to draw with
  if (drawn) w.lines = async id => screens[id]?.lines() ?? []
  const req = http.get({ host: '127.0.0.1', port, path: '/api/events', headers, agent: false }, res => {
    let text = ''
    res.setEncoding('utf8')
    res.on('data', chunk => {
      text += chunk
      for (let at; (at = text.indexOf('\n\n')) >= 0;) {
        const block = text.slice(0, at)
        text = text.slice(at + 2)
        const event = /^event: (.*)$/m.exec(block)?.[1], data = /^data: (.*)$/m.exec(block)?.[1]
        if (event === 'hello') w.conn = data
        if (event !== 'term') continue
        const msg = JSON.parse(data)
        w.events++
        if (drawn && msg.type !== 'list' && !(msg.type === 'data' && msg.seq <= w.seq[msg.id])) (screens[msg.id] ??= createScreen()).apply(msg, w.build)
        if (msg.type === 'list') { w.list = msg; w.build = msg.build }
        else if (msg.type === 'size') { w.sizes[msg.id] = [msg.cols, msg.rows]; w.seq[msg.id] = msg.seq }
        else if (msg.type === 'align') w.seq[msg.id] = msg.seq
        else if (msg.type === 'clear') { w.clears++; w.seq[msg.id] = msg.seq }
        else {
          if (msg.type === 'replay' && msg.reset) { w.out[msg.id] = ''; w.resets[msg.id] = (w.resets[msg.id] ?? 0) + 1; w.replayed[msg.id] = msg.data.length }
          else if (msg.seq <= w.seq[msg.id]) { if (msg.data) w.twice = true; continue }
          w.out[msg.id] = (w.out[msg.id] ?? '') + msg.data
          w.seq[msg.id] = msg.seq
          if (msg.type === 'data' && w.autoAck) w.post('ack', { n: msg.data.length }).catch(() => {})
        }
      }
    })
    res.on('end', () => { w.ended = true })
    res.on('error', () => { w.ended = true })
  })
  req.on('error', () => { w.ended = true })
  w.post = (what, body, extra = {}) => request(port, `/api/term/${what}`, { method: 'POST', body: JSON.stringify({ conn: w.conn, ...body }),
    headers: { ...headers, origin: `http://127.0.0.1:${port}`, ...extra } })
  w.watch = async (project, have) => {
    w.list = null
    await w.post('watch', { project, have, window })
    return until(() => w.list?.project === project && w.list, 'the list')
  }
  w.create = async (project, kind, more = {}) => {
    const res = await w.post('create', { project, kind, cols: 120, rows: 30, ...more })
    return { status: res.status, ...res.body ? JSON.parse(res.body) : {} }
  }
  w.type = (id, data) => w.post('input', { id, data, at: Date.now() })
  w.text = id => plain(w.out[id] ?? '')
  w.sees = (id, pattern, ms) => until(() => pattern.exec(w.text(id)), `${pattern} in ${JSON.stringify(w.text(id).slice(-600))}`, ms)
  w.term = id => w.list?.terms.find(t => t.id === id)
  w.close = () => req.destroy()
  await until(() => w.conn, 'the connection')
  return w
}
