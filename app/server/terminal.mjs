// The terminals as the page sees them: which windows look at which project, what may be asked for,
// and passing on between the windows and the host that holds the terminals.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHostLink } from './terminal-link.mjs'
import { findShells } from './terminal-shells.mjs'

const MODULES = fileURLToPath(new URL('../node_modules', import.meta.url))
// the only files of the packages that are ever served
export const VENDOR = {
  '/vendor/xterm.mjs': ['@xterm/xterm/lib/xterm.mjs', 'text/javascript'],
  '/vendor/xterm.css': ['@xterm/xterm/css/xterm.css', 'text/css'],
  '/vendor/addon-fit.mjs': ['@xterm/addon-fit/lib/addon-fit.mjs', 'text/javascript'],
  '/vendor/addon-search.mjs': ['@xterm/addon-search/lib/addon-search.mjs', 'text/javascript'],
  '/vendor/addon-web-links.mjs': ['@xterm/addon-web-links/lib/addon-web-links.mjs', 'text/javascript'],
}
// a window this far behind gets no more until it has caught up, then everything anew
const BEHIND = 2000000, CAUGHT_UP = 200000
const INPUT_MAX = 100000, NAME_MAX = 40
// keys this old are thrown away, see the host
const STALE_MS = 2500
const ID = /^[0-9a-f]{16}$/

const size = (value, min, max) => Number.isInteger(value) && value >= min && value <= max
const sized = body => size(body.cols, 2, 1000) && size(body.rows, 1, 500)

export function createTerminals({ clients, projectFolder, defaultKind, identity = null, modules = MODULES }) {
  let terms = [], shells = null
  const owners = new Map() // terminal id -> the window that typed last; its width counts, also after it was reloaded
  const crashed = new Set() // projects whose terminals went with their host
  const starting = new Set() // projects a terminal is being made for by itself

  const vendor = pathname => VENDOR[pathname] && { file: path.join(modules, ...VENDOR[pathname][0].split('/')), type: VENDOR[pathname][1] }
  const installed = () => ['node-pty', '@xterm/headless', '@xterm/addon-serialize'].every(name => fs.existsSync(path.join(modules, ...name.split('/'), 'package.json'))) && Object.keys(VENDOR).every(p => fs.existsSync(vendor(p).file))
  const kinds = () => (shells ??= findShells())

  const link = createHostLink({
    identity,
    onEvent(message) {
      if (message.ev === 'hello' || message.ev === 'list') return listed(message.terms)
      if (message.ev === 'size') {
        const t = find(message.id)
        if (t) Object.assign(t, { cols: message.cols, rows: message.rows })
      }
      for (const res of clients) {
        const view = res.term
        // one that is behind gets everything anew later; being told of a later step it would seem to have what it missed
        if (!view?.synced.has(message.id) || view.behind) continue
        if (message.ev !== 'data') send(res, { type: message.ev, ...message, ev: undefined })
        else {
          send(res, { type: 'data', id: message.id, seq: message.seq, data: message.data, reply: responder(message.id) === res })
          view.unacked += message.data.length
          if (view.unacked > BEHIND) view.behind = true
        }
      }
    },
    // the host is gone without ending its terminals in the ordinary way
    onDown() {
      for (const t of terms) crashed.add(t.project)
      listed([])
    },
  })
  // after an update the terminals are already there
  const ready = identity ? link.connect(false).catch(() => false) : Promise.resolve(false)

  const send = (res, value) => res.write(`event: term\ndata: ${JSON.stringify(value)}\n\n`)
  const find = id => terms.find(t => t.id === id)
  const watching = key => [...clients].filter(res => res.term?.project === key)
  // exactly one window answers what a program asks the terminal
  function responder(id) {
    const list = watching(find(id)?.project)
    return list.find(res => res.term.window === owners.get(id)) ?? list[0]
  }

  async function problem(key) {
    if (!installed()) return 'package'
    const folder = projectFolder(key)
    // a folder of another computer
    if (!folder || folder.startsWith('/') || folder.startsWith('\\\\')) return 'folder'
    try { return (await fs.promises.stat(folder)).isDirectory() ? '' : 'folder' } catch { return 'folder' }
  }

  async function sendList(res) {
    const view = res.term
    const trouble = await problem(view.project)
    if (res.term !== view) return
    send(res, { type: 'list', project: view.project, problem: trouble, crashed: crashed.has(view.project), build: Number(os.release().split('.')[2]) || 0,
      kinds: kinds().map(({ kind, label }) => ({ kind, label })),
      terms: terms.filter(t => t.project === view.project).map(({ pid, project, ...t }) => t) })
    for (const t of terms) if (t.project === view.project) sync(res, t.id)
  }

  // everything this window does not have yet; from then on it gets what is new
  function sync(res, id) {
    const view = res.term
    if (view.synced.has(id) || view.asked.has(id)) return
    view.asked.add(id)
    link.tell({ op: 'replay', id, have: Number(view.have[id]) || 0 }, reply => {
      view.asked.delete(id)
      delete view.have[id]
      if (res.term !== view || !reply.ok) return
      view.synced.add(id)
      send(res, { type: 'replay', id, seq: reply.seq, reset: reply.reset, data: reply.data, cols: reply.cols, rows: reply.rows })
    })
  }

  function listed(next) {
    terms = next
    for (const id of owners.keys()) if (!find(id)) owners.delete(id)
    for (const res of clients) if (res.term) sendList(res).catch(() => {})
  }

  async function watch(res, { project, have, window }) {
    if (typeof project !== 'string' || project.length > 1000) return { status: 400 }
    if (!project) { res.term = null; return { status: 204 } }
    if (projectFolder(project) === null) { res.term = null; return { status: 404 } }
    res.term = { project, window: typeof window === 'string' && /^[\w-]{8,40}$/.test(window) ? window : res.conn, synced: new Set(), asked: new Set(), have: have && typeof have === 'object' ? have : {}, unacked: 0, behind: false }
    await ready
    if (res.term) await sendList(res)
    return { status: 204 }
  }

  async function create({ project, kind, cols, rows, auto }) {
    if (typeof project !== 'string' || !sized({ cols, rows }) || (kind !== undefined && typeof kind !== 'string')) return { status: 400 }
    if (projectFolder(project) === null) return { status: 404 }
    const shell = kinds().find(s => s.kind === (kind ?? defaultKind())) ?? (kind === undefined ? kinds()[0] : null)
    if (!shell) return { status: 400 }
    const trouble = await problem(project)
    if (trouble) return { status: 409, value: { problem: trouble } }
    await ready
    // two windows opening the same project must not make two
    if (auto === true) {
      if (starting.has(project) || terms.some(t => t.project === project)) return { status: 200, value: {} }
      starting.add(project)
    }
    try {
      const ask = async () => {
        await link.connect(true)
        return link.ask({ op: 'create', project, kind: shell.kind, label: shell.label, file: shell.file, args: shell.args, env: shell.env, cwd: projectFolder(project), cols, rows })
      }
      crashed.delete(project)
      let reply = await ask()
      if (reply.lost) reply = await ask() // the host was just leaving
      return reply.ok ? { status: 200, value: { id: reply.id } } : { status: 409, value: { error: reply.error ?? '程式沒有啟動起來' } }
    } catch {
      return { status: 409, value: { error: '負責終端機的程式沒有啟動起來' } }
    } finally {
      if (auto === true) starting.delete(project)
    }
  }

  // the host has the last word on whether keys came in time, so it is waited for
  async function input(res, t, body) {
    if (typeof body.data !== 'string' || body.data.length > INPUT_MAX || !Number.isFinite(body.at)) return { status: 400 }
    if (Date.now() - body.at > STALE_MS) return { status: 408 }
    if (sized(body)) {
      owners.set(t.id, res.term?.window ?? res.conn)
      link.tell({ op: 'resize', id: t.id, cols: body.cols, rows: body.rows })
    }
    const reply = await link.ask({ op: 'input', id: t.id, data: body.data, at: body.at, auto: body.auto === true })
    return { status: reply.ok ? 204 : reply.stale ? 408 : 404 }
  }

  function act(res, what, body) {
    if (what === 'ack') {
      const view = res.term
      if (!view || !size(body.n, 0, 100000000)) return { status: 400 }
      view.unacked = Math.max(0, view.unacked - body.n)
      if (view.behind && view.unacked < CAUGHT_UP) {
        view.behind = false
        view.unacked = 0
        view.synced.clear()
        for (const t of terms) if (t.project === view.project) sync(res, t.id)
      }
      return { status: 204 }
    }
    const t = typeof body.id === 'string' && ID.test(body.id) ? find(body.id) : null
    if (!t) return { status: 404 }
    if (what === 'input') return input(res, t, body)
    if (what === 'resize') {
      if (!sized(body)) return { status: 400 }
      const owner = owners.get(t.id)
      if (owner && owner !== res.term?.window && watching(t.project).some(c => c.term.window === owner)) return { status: 204 }
      t.cols = body.cols
      t.rows = body.rows
      link.tell({ op: 'resize', id: t.id, cols: body.cols, rows: body.rows })
    } else if (what === 'rename') {
      const name = typeof body.name === 'string' ? body.name.trim() : ''
      if (!name || name.length > NAME_MAX || /\p{Cc}/u.test(name)) return { status: 400 }
      link.tell({ op: 'rename', id: t.id, name })
    } else if (what === 'clear' || what === 'close') {
      link.tell({ op: what, id: t.id })
    } else return { status: 404 }
    return { status: 204 }
  }

  return {
    vendor,
    watch,
    act: async (res, what, body) => what === 'create' ? create(body) : what === 'watch' ? watch(res, body) : act(res, what, body),
    identity: link.identity,
    shutdown: link.shutdown,
    close: link.close,
  }
}
