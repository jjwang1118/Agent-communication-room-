// Local server: serves the page and pushes the data. Listens on 127.0.0.1 only.
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createStore, folderKey, normalizeFolder } from './sessions.mjs'
import { createSettings, dataDir, readJson, writeJson } from './settings.mjs'
import { pickFolder } from './folder-dialog.mjs'
import { createTranscripts } from './transcript.mjs'
import { createImages } from './images.mjs'
import { createSubagents } from './subagents.mjs'
import { createGit } from './git.mjs'
import { createControl, Refused } from './control.mjs'
import { createTasks, Stop, WHY } from './tasks.mjs'
import { createFiles } from './files.mjs'
import { createRestore, createUndo, Kept } from './restore.mjs'
import { createUsage, usageFolder } from './usage.mjs'
import { readVersion, startNext, takeOver } from './update.mjs'
import { createTerminals } from './terminal.mjs'
import { carried } from './stream-carried.mjs'
import { openInBrowser, webAddress } from './open-link.mjs'

const WEB = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web')
const SESSION_PATH = /^\/api\/session\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(events|steps|step\/(\d{1,9})(\/detail|\/image\/(\d{1,3}|all))?)$/i
const SUBAGENT_PATH = /^\/api\/session\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/agents\/(events|show|([\w-]{1,80})\/(steps|step\/(\d{1,9})(\/detail|\/image\/(\d{1,3}|all))?))$/i
const CONTROL_PATH = /^\/api\/session\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(send|model|mode|answer|interrupt)$/i
// bytes; a message of 100,000 characters can take four each, and some more when escaped
const BODY_MAX = { send: 700000, model: 2000, mode: 200, answer: 100000, interrupt: 100 }
const TERM_PATH = /^\/api\/term\/(watch|create|close|rename|input|resize|clear|ack)$/
const LISTED_MAX = 200
const TASKS_PATH = /^\/api\/tasks\/(add|confirm|finish|delete|undo|edit|keep|move|putback|dismiss|start|continue|rework)$/
const STREAM_PATH = /^\/api\/stream\/(open|close)$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }
const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store',
}

// compares bytes: a non-ASCII guess can have the same character count but more bytes
function same(a, b) {
  if (typeof a !== 'string') return false
  const x = Buffer.from(a), y = Buffer.from(b)
  return x.length === y.length && crypto.timingSafeEqual(x, y)
}

export function createApp({ claudeDir, dir, pick = pickFolder, idleMs = 60000, graceMs = Math.max(idleMs, 30000), pollMs = 2000, onIdle = () => {}, onVersion = () => {}, wantedPort = 0, token = crypto.randomBytes(32).toString('hex'), storeOptions = {}, controlOptions = {}, gitOptions = {}, usageOptions = null, version = readVersion(), editRoot = process.env.AGENT_CONSOLE_EDIT_ROOT, terminalOptions = {}, openLink = openInBrowser }) {
  let reported = readVersion()
  const settings = createSettings(dir)
  const clients = new Set()
  let port = 0, last = '', pushTimer = null, idleTimer = null, pollTimer = null, picking = false, closed = false

  const store = createStore({ claudeDir, hidden: usageFolder(dir), ...storeOptions, onProgress: () => { pushTimer ??= setTimeout(push, 100) } })
  const transcripts = createTranscripts(store, { headers: HEADERS })
  const subagents = createSubagents(store, { headers: HEADERS })
  const images = createImages()
  const dirty = new Set(), moving = new Map() // sessions whose chat changed; text still arriving
  let flushTimer = null
  // off unless asked for: it runs the real claude against the real account
  const usage = usageOptions && createUsage({ dir, ...usageOptions, onChange: () => push(),
    models: () => [...new Set(store.snapshot().sessions.map(s => s.context?.model).filter(Boolean))] })
  const windows = () => { control.windows(clients.size); usage?.windows(clients.size) }
  const control = createControl({ store, dir, ...controlOptions, onRateLimit: info => usage?.rateLimit(info),
    onChange: id => { dirty.add(id); flushTimer ??= setTimeout(flush, 100) },
    onLive: (id, live) => { moving.set(id, live); flushTimer ??= setTimeout(flush, 100) } })
  // the folder of a listed session or project; an address never names a folder itself
  const git = createGit({
    resolve: of => {
      const { sessions, projects } = store.snapshot(settings.value.opened)
      return (sessions.find(s => s.id === of) ?? projects.find(p => p.key === of))?.folder ?? null
    },
    send: (res, data) => res.write(`event: git\ndata: ${data}\n\n`),
    ...gitOptions,
  })
  const terminals = createTerminals({
    clients,
    // the folder comes from the list here, never from the page
    projectFolder: key => store.snapshot(settings.value.opened).projects.find(p => p.key === key)?.folder ?? null,
    defaultKind: () => settings.value.shell,
    ...terminalOptions,
  })
  const tasks = createTasks({ dir })
  const projectOf = key => store.snapshot(settings.value.opened).projects.find(p => p.key === key)
  // the list of the project a window is on, when it has changed
  function sendTasks(polled = false) {
    const seen = new Map()
    for (const res of clients) {
      const project = res.tasks && projectOf(res.tasks)
      if (!project) continue
      let next = seen.get(project.key)
      if (next === undefined) seen.set(project.key, next = JSON.stringify(tasks.view(project.key, project.folder, polled)))
      if (next === res.tasksSent) continue
      res.tasksSent = next
      res.write(`event: tasks\ndata: ${next}\n\n`)
    }
  }
  const undo = createUndo(dir)
  const files = createFiles({ store, claudeDir, dir, git, undo, control, editRoot })
  const restore = createRestore({ files, undo })
  try { undo.clean() } catch {}
  // the changed files of one session, only to the windows looking at it, only when they have changed
  const listing = new Map() // session id -> asked again while it was being worked out
  async function sendFiles(id) {
    if (!id) return
    if (listing.has(id)) return void listing.set(id, true)
    listing.set(id, false)
    const write = (value, whole) => {
      const next = JSON.stringify(value)
      for (const res of clients) {
        // what is ready so far is only for a window that has no list yet
        if (res.watching !== id || res.files === next || (!whole && res.wholeList === id)) continue
        res.files = next
        if (whole) res.wholeList = id
        res.write(`event: files\ndata: ${next}\n\n`)
      }
    }
    try {
      write(await files.list(id, part => write(part, false)), true)
    } finally {
      const again = listing.get(id)
      listing.delete(id)
      if (again) sendFiles(id).catch(() => {})
    }
  }
  const state = () => {
    const { project, all, collapsed, terminal, terminalHeight, shell, filesOpen, rightTab, rightShut } = settings.value
    return JSON.stringify({ ...store.snapshot(settings.value.opened, control.status), usage: usage?.view(), settings: { project, all, collapsed, terminal, terminalHeight, shell, filesOpen, rightTab, rightShut } })
  }
  // the chat of one session, to the windows that are looking at it, when it has changed
  function sendChat(res) {
    const view = res.watching && control.view(res.watching)
    if (!view) return
    const next = JSON.stringify(view)
    if (next === res.chat) return
    res.chat = next
    res.write(`event: chat\ndata: ${next}\n\n`)
  }
  const sendLive = (res, id, live) => res.write(`event: live\ndata: ${JSON.stringify({ id, live })}\n\n`)
  // at most every 100 ms, however fast the words arrive
  function flush() {
    flushTimer = null
    if (dirty.size) push()
    for (const res of clients) {
      if (dirty.has(res.watching)) sendChat(res)
      if (moving.has(res.watching)) sendLive(res, res.watching, moving.get(res.watching))
    }
    dirty.clear()
    moving.clear()
  }
  function push() {
    clearTimeout(pushTimer)
    pushTimer = null
    const next = state()
    if (next !== last) {
      last = next
      for (const res of clients) res.write(`data: ${next}\n\n`)
    }
    for (const res of clients) sendChat(res)
  }
  async function poll() {
    try { await store.refresh(settings.value.opened) } catch {}
    try { await control.poll() } catch {}
    push()
    for (const id of new Set([...clients].map(c => c.watching))) sendFiles(id).catch(() => {})
    try { sendTasks(true) } catch {}
    usage?.tick()
    const now = readVersion()
    if (now && now !== reported) { reported = now; onVersion() }
    if (!closed) pollTimer = setTimeout(poll, pollMs)
  }
  // with no window left, work in progress goes on; the program ends once it is done
  function countdown(ms) {
    clearTimeout(idleTimer)
    idleTimer = setTimeout(async () => {
      if (control.active()) return countdown(Math.min(ms, 1000))
      await control.closeAll()
      if (clients.size) return
      await terminals.shutdown()
      if (!clients.size) onIdle()
    }, ms)
  }
  const heartbeat = setInterval(() => { for (const res of clients) res.write(': ping\n\n'); transcripts.heartbeat(); subagents.heartbeat() }, 15000)

  const send = (res, status, body = '', type = 'text/plain') => {
    res.writeHead(status, { ...HEADERS, 'Content-Type': `${type}; charset=utf-8` })
    res.end(body)
  }
  const cookieName = () => `ac_${port}`
  const authorized = req => same(req.headers['x-console-key'], token)
    || (req.headers.cookie ?? '').split(';').some(part => {
      const [name, value] = part.trim().split('=')
      return name === cookieName() && same(value, token)
    })

  async function readBody(req, max = 4096) {
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      // the rest is read and thrown away, so that the answer can still be heard
      if (size <= max) chunks.push(chunk)
    }
    if (size > max) throw new Error('too large')
    // decoded in one go: a chunk may end in the middle of a character
    const body = Buffer.concat(chunks).toString('utf8')
    return body ? JSON.parse(body) : {}
  }

  async function act(req, res, id, what) {
    const reply = (status, value) => send(res, status, JSON.stringify(value), 'application/json')
    if (!store.transcript(id)) return send(res, 404)
    let body
    try { body = await readBody(req, BODY_MAX[what]) } catch { return reply(400, { error: '內容的格式不對，或太大' }) }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return reply(400, { error: '內容的格式不對' })
    try {
      if (what === 'send' && listed.has(body.retry)) {
        const got = await retryListed(id, body)
        return reply(got.status, got.value)
      }
      const done = what === 'send' ? await control.send(id, body) : what === 'model' ? await control.setModel(id, body)
        : what === 'mode' ? await control.setMode(id, body)
        : what === 'answer' ? control.answer(id, body) : await control.interrupt(id)
      reply(200, done)
    } catch (error) {
      // nothing of the request goes into the message
      if (error instanceof Refused) reply(error.status, { error: error.message, ...error.extra })
      else reply(500, { error: '程式出錯了，沒有送出' })
    }
  }

  // the page names a project, a kind and a terminal, never a folder or a program
  async function terminalAction(req, res, what) {
    let body
    // a paste comes in pieces of at most 100,000 characters
    try { body = await readBody(req, 700000) } catch { return send(res, 400) }
    const client = [...clients].find(c => c.conn === body?.conn)
    if (!client) return send(res, 409)
    const { status, value } = await terminals.act(client, what, body)
    send(res, status, value ? JSON.stringify(value) : '', 'application/json')
  }

  // the logs a window reads, carried on its events connection: one of each channel at a time
  async function streamAction(req, res, what) {
    let body
    try { body = await readBody(req, 8192) } catch { return send(res, 400) }
    const { conn, channel, sub, session, show = '', after = '' } = body ?? {}
    if (!['main', 'agents'].includes(channel) || typeof sub !== 'string' || !/^[\w-]{1,40}$/.test(sub)) return send(res, 400)
    if (what === 'open' && ![session, show, after].every(v => typeof v === 'string')) return send(res, 400)
    const client = [...clients].find(c => c.conn === conn)
    if (!client) return send(res, 409)
    const old = client.streams.get(channel)
    if (what === 'close') {
      if (old?.sub === sub) { old.end(); client.streams.delete(channel) }
      return send(res, 204)
    }
    if (!UUID.test(session) || !store.transcript(session)) return send(res, 404)
    old?.end()
    const stream = carried(client, sub)
    client.streams.set(channel, stream)
    send(res, 204)
    if (channel === 'main') transcripts.stream(session, stream, after)
    else subagents.stream(session, stream, show, after)
  }

  // the page names a session and a file from its list, never a path
  async function fileAction(req, res, what) {
    const reply = (status, value) => send(res, status, JSON.stringify(value), 'application/json')
    let body
    try { body = await readBody(req) } catch { return reply(400, { error: '內容的格式不對' }) }
    const { session, file, seen, backup = '', files: heard } = body ?? {}
    const sound = what === 'told' ? Array.isArray(heard) : [file, seen, backup].every(v => typeof v === 'string')
    if (!sound || typeof session !== 'string' || !store.transcript(session)) return reply(400, { error: '內容的格式不對' })
    try {
      if (what === 'told') undo.told(session, heard)
      else await restore.run(what, session, file, seen, backup)
      reply(200, { ok: true })
    } catch (error) {
      reply(error instanceof Kept ? 409 : 500, { error: error instanceof Kept ? error.message : '程式出錯了' })
    }
    await sendFiles(session).catch(() => {})
  }

  // messages the list has sent, so that 再試一次 in the conversation does what the list's button does
  // Kept in a file of the app's own: it restarts itself at every update, and the page still offers 再試一次.
  const listedFile = path.join(dir, 'listed.json'), saved = readJson(listedFile)
  const listed = new Map((Array.isArray(saved) ? saved : []).filter(e => Array.isArray(e) && typeof e[0] === 'string'
    && typeof e[1]?.project === 'string' && ['start', 'continue', 'rework'].includes(e[1].what)).slice(-LISTED_MAX)) // uuid -> { project, what, id, note }
  function remember(uuid, sent) {
    listed.set(uuid, sent)
    if (listed.size > LISTED_MAX) listed.delete(listed.keys().next().value)
    try { writeJson(listedFile, [...listed]) } catch {} // the message goes all the same
  }

  // Writes what has to be written, then tells the main agent; `before` goes in front of the words.
  async function tellAgent(project, session, thing, message, before = '') {
    remember(message.uuid, { project: project.key, ...thing })
    const job = tasks.message(project.key, project.folder, thing.what, thing)
    // from here on a failure is written under the thing itself
    const failed = (status, reason) => {
      const { noted, said } = job.fail(reason)
      sendTasks()
      return { status, value: { error: said, noted } }
    }
    try {
      job.write()
      sendTasks()
      await control.send(session, { ...message, text: before + job.text })
      const why = await control.delivered(session, message.uuid)
      if (why) return failed(409, why)
      job.handed()
    } catch (error) {
      const known = error instanceof Stop || error instanceof Refused
      return failed(known ? error.status : 500, known ? error.message : '程式出錯了')
    }
    // it can still fail after it was handed over
    control.watch(session, message.uuid, why => { if (why) job.fail(why); else job.done(); sendTasks() })
    sendTasks()
    return { status: 200, value: { ok: true } }
  }

  // 再試一次 on one of those: the same as pressing the list's button again
  async function retryListed(session, body) {
    const { project: key, ...thing } = listed.get(body.retry), project = projectOf(key)
    if (!project || !store.snapshot().sessions.some(s => s.id === session && s.key === key)) return { status: 409, value: { error: WHY.changed } }
    // what the page puts in front of a message: the files you took back since the last one
    const before = /^（我在操作台復原了這些檔案：[^\n]*）\n\n/.exec(String(body.text))?.[0] ?? ''
    try {
      return await tellAgent(project, session, thing, { uuid: String(body.uuid), retry: body.retry }, before)
    } catch (error) {
      if (!(error instanceof Stop)) throw error
      return { status: error.status, value: { error: error.message === WHY.gone ? WHY.changed : error.message } }
    } finally {
      sendTasks()
    }
  }

  // the page names a project, a file of its list and a conversation, never a path
  async function taskAction(req, res, what) {
    const reply = (status, value) => send(res, status, JSON.stringify(value), 'application/json')
    let body
    try { body = await readBody(req, 32768) } catch { return reply(400, { error: '內容的格式不對，或太大' }) }
    const project = typeof body?.project === 'string' && projectOf(body.project)
    if (!project) return reply(404, { error: '找不到這個專案' })
    try {
      if (!['start', 'continue', 'rework'].includes(what)) return reply(200, { ok: true, ...tasks.run(project.key, project.folder, what, body) })
      const session = store.snapshot().sessions.find(s => s.id === body.session && s.key === project.key)
      if (!session) return reply(409, { error: '請先選這個專案的一個對話' })
      const got = await tellAgent(project, session.id, { what, id: body.id, note: body.note }, { uuid: crypto.randomUUID() })
      reply(got.status, got.value)
    } catch (error) {
      const known = error instanceof Stop || error instanceof Refused
      reply(known ? error.status : 500, { error: known ? error.message : '程式出錯了' })
    } finally {
      sendTasks()
    }
  }

  async function openFolder(res) {
    if (picking) return send(res, 409)
    picking = true
    try {
      const chosen = await pick()
      if (!chosen) return send(res, 200, '{}', 'application/json')
      const folder = normalizeFolder(chosen), key = folderKey(chosen)
      const known = store.snapshot(settings.value.opened).projects.some(p => p.key === key)
      if (!known) settings.value.opened.unshift({ folder, at: Date.now() })
      settings.update({ project: key, all: false })
      push()
      send(res, 200, JSON.stringify({ key }), 'application/json')
    } catch {
      send(res, 500)
    } finally {
      picking = false
    }
  }

  // the `n`th picture of a step, or for `all` which of them are there; `found` says where it comes from, never the address
  async function sendImage(res, id, found, n) {
    if (found === 'stale') return send(res, 409)
    const folder = found?.which.src ? store.snapshot().sessions.find(s => s.id === id)?.folder : ''
    if (n === 'all') return found ? send(res, 200, JSON.stringify(await images.check(found.which, folder)), 'application/json') : send(res, 404)
    let got = null
    try { got = found && await images.load(found.which, Number(n), { file: found.file, subagent: found.subagent, folder }) } catch {}
    if (got?.status !== 200) return send(res, got?.status ?? 404)
    res.writeHead(200, { ...HEADERS, 'Content-Type': got.type, 'Content-Length': got.body.length })
    res.end(got.body)
  }

  // only ids in the current list are answered; the file comes from the store, never from the address
  async function sessionData(req, res, id, what, step, detail, image, params) {
    if (!store.transcript(id)) return send(res, 404)
    if (what === 'events') return transcripts.stream(id, res, req.headers['last-event-id'] ?? params.get('after'))
    if (image !== undefined) return sendImage(res, id, await transcripts.picture(id, Number(step), params.get('epoch')), image)
    if (step !== undefined) {
      const found = await transcripts[detail ? 'detail' : 'content'](id, Number(step), params.get('epoch'))
      if (found === 'stale') return send(res, 409)
      return found ? send(res, 200, JSON.stringify(found), 'application/json') : send(res, 404)
    }
    const older = await transcripts.earlier(id, Number(params.get('before')) || 0, params.get('epoch'))
    if (!older) return send(res, 409)
    send(res, 200, JSON.stringify(older), 'application/json')
  }

  async function subagentData(res, id, what, agent, part, step, detail, image, params) {
    if (!store.transcript(id) || what === 'show') return send(res, 404)
    if (what === 'events') return subagents.stream(id, res, params.get('show'), params.get('after'))
    if (image !== undefined) return sendImage(res, id, await subagents.picture(id, agent, Number(step), params.get('epoch')), image)
    let found
    if (step !== undefined) found = await subagents[detail ? 'detail' : 'content'](id, agent, Number(step), params.get('epoch'))
    else found = await subagents.earlier(id, agent, Number(params.get('before')) || 0, params.get('epoch'))
    if (found === 'stale') return send(res, 409)
    return found ? send(res, 200, JSON.stringify(found), 'application/json') : send(res, 404)
  }

  // The terminal draws with styles of its own making; a number used once lets those through and no others.
  function page(res, content) {
    const nonce = crypto.randomBytes(16).toString('base64')
    res.writeHead(200, { ...HEADERS, 'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': HEADERS['Content-Security-Policy'].replace("style-src 'self'", `style-src 'self' 'nonce-${nonce}'`) })
    res.end(content.replaceAll('__NONCE__', nonce))
  }

  async function handle(req, res) {
    if (req.headers.host !== `127.0.0.1:${port}`) return send(res, 403)
    const [rawPath, query = ''] = req.url.split(/\?(.*)/s)
    let pathname
    try { pathname = decodeURIComponent(rawPath) } catch { return send(res, 400) }
    if (pathname.includes('..') || pathname.includes('\\') || pathname.includes('\0')) return send(res, 403)

    const key = new URLSearchParams(query).get('key')
    if (req.method === 'GET' && pathname === '/' && same(key, token)) {
      res.writeHead(302, { ...HEADERS, Location: '/', 'Set-Cookie': `${cookieName()}=${token}; HttpOnly; SameSite=Strict; Path=/` })
      return res.end()
    }
    if (!authorized(req)) return send(res, 403, '請雙擊 start.cmd 開啟。')

    if (req.method === 'POST') {
      if (req.headers.origin !== `http://127.0.0.1:${port}`) return send(res, 403)
      const carry = STREAM_PATH.exec(pathname)
      if (carry) return streamAction(req, res, carry[1])
      // a web address Ctrl+clicked in a terminal
      if (pathname === '/api/open-link') {
        let address
        try { address = webAddress((await readBody(req, 16384))?.url) } catch {}
        if (!address) return send(res, 400)
        openLink(address)
        return send(res, 204)
      }
      if (pathname === '/api/open-folder') return openFolder(res)
      if (pathname === '/api/settings') {
        try { settings.update(await readBody(req)) } catch { return send(res, 400) }
        push()
        return send(res, 204)
      }
      // which subagents this window wants the logs of
      const agents = SUBAGENT_PATH.exec(pathname)
      if (agents?.[2] === 'show' && store.transcript(agents[1])) {
        let body
        try { body = await readBody(req) } catch { return send(res, 400) }
        if (typeof body?.conn !== 'string' || !Array.isArray(body.show) || !(body.fresh === undefined || Array.isArray(body.fresh))) return send(res, 400)
        return send(res, subagents.show(agents[1], body.conn, body.show, body.fresh) ? 204 : 409)
      }
      const fileWhat = /^\/api\/files\/(keep|keepnow|restore|unrestore|recover|back|told)$/.exec(pathname)
      if (fileWhat) return fileAction(req, res, fileWhat[1])
      const listed = TASKS_PATH.exec(pathname)
      if (listed) return taskAction(req, res, listed[1])
      const action = CONTROL_PATH.exec(pathname)
      if (action) return act(req, res, action[1], action[2])
      const terminal = TERM_PATH.exec(pathname)
      if (terminal) return terminalAction(req, res, terminal[1])
      // which session this window is looking at
      if (pathname === '/api/watch') {
        let body
        try { body = await readBody(req) } catch { return send(res, 400) }
        const client = [...clients].find(c => c.conn === body?.conn)
        if (!client) return send(res, 409)
        // what the Git block shows: a session, a project or nothing
        if (body.git !== undefined) {
          const { sessions, projects } = store.snapshot(settings.value.opened)
          const known = sessions.some(s => s.id === body.git) || projects.some(p => p.key === body.git)
          if (!known) git.unwatch(client)
          else git.watch(client, body.git)
          return send(res, known || body.git === '' ? 204 : 404)
        }
        // which project's list this window shows
        if (body.tasks !== undefined) {
          client.tasks = typeof body.tasks === 'string' && projectOf(body.tasks) ? body.tasks : ''
          client.tasksSent = ''
          sendTasks()
          return send(res, client.tasks || body.tasks === '' ? 204 : 404)
        }
        client.watching = typeof body.id === 'string' && store.transcript(body.id) ? body.id : ''
        client.chat = client.files = client.wholeList = ''
        sendChat(client)
        sendFiles(client.watching).catch(() => {})
        if (client.watching) sendLive(client, client.watching, control.live(client.watching))
        return send(res, 204)
      }
      return send(res, 404)
    }
    if (req.method !== 'GET') return send(res, 405)
    if (pathname === '/api/ping') {
      if (!clients.size) countdown(graceMs) // a window is about to open
      return send(res, 200, 'agent-console')
    }
    if (pathname === '/favicon.ico') return send(res, 204)
    if (pathname === '/api/events') {
      res.writeHead(200, { ...HEADERS, 'Content-Type': 'text/event-stream; charset=utf-8' })
      res.conn = crypto.randomUUID()
      res.streams = new Map() // channel -> the log stream carried on this connection
      res.write(`retry: 1000\nevent: version\ndata: ${version}\n\nevent: hello\ndata: ${res.conn}\n\ndata: ${state()}\n\n`)
      clients.add(res)
      clearTimeout(idleTimer)
      windows()
      res.on('close', () => {
        clients.delete(res)
        for (const stream of res.streams.values()) stream.end()
        git.unwatch(res)
        if (closed) return
        windows()
        if (!clients.size) countdown(idleMs)
      })
      return
    }
    if (pathname === '/api/files/diff') {
      const params = new URLSearchParams(query), id = params.get('session')
      if (!store.transcript(id)) return send(res, 404)
      let found
      try { found = await files.diff(id, params.get('file')) } catch { return send(res, 503) }
      return found ? send(res, 200, JSON.stringify(found), 'application/json') : send(res, 404)
    }
    if (pathname.startsWith('/api/git/')) {
      const { status, body } = await git.query(pathname.slice('/api/git/'.length), new URLSearchParams(query))
      return send(res, status, JSON.stringify(body), 'application/json')
    }
    const agents = SUBAGENT_PATH.exec(pathname)
    if (agents) return subagentData(res, agents[1], agents[2], agents[3], agents[4], agents[5], agents[6], agents[7], new URLSearchParams(query))
    const session = SESSION_PATH.exec(pathname)
    if (session) return sessionData(req, res, session[1], session[2], session[3], session[4], session[5], new URLSearchParams(query))
    const vendor = terminals.vendor(pathname)
    const file = vendor ? vendor.file : path.join(WEB, pathname === '/' ? 'index.html' : pathname)
    const type = vendor ? vendor.type : TYPES[path.extname(file)]
    if (!type || (!vendor && !file.startsWith(WEB + path.sep))) return send(res, 404)
    let content
    try { content = await fs.promises.readFile(file) } catch { return send(res, 404) }
    if (file === path.join(WEB, 'index.html')) return page(res, String(content))
    send(res, 200, content, type)
  }

  const server = http.createServer((req, res) => { handle(req, res).catch(() => { if (!res.headersSent) send(res, 500); else res.end() }) })

  return {
    token,
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(wantedPort, '127.0.0.1', () => {
        port = server.address().port
        countdown(graceMs) // time for the first window to appear
        windows()
        poll()
        resolve(port)
      })
    }),
    version, // what open windows show
    terminals,
    address: () => server.address(),
    control,
    drop: () => { for (const res of clients) res.destroy(); transcripts.drop(); subagents.drop() }, // tests: a lost connection
    close: () => {
      closed = true
      control.close()
      terminals.close()
      usage?.close()
      git.close()
      for (const timer of [pushTimer, idleTimer, pollTimer, flushTimer]) clearTimeout(timer)
      clearInterval(heartbeat)
      for (const res of clients) res.end()
      transcripts.close()
      subagents.close()
      server.close()
      server.closeAllConnections()
    },
  }
}

// waits until nothing is going on, then ends every taken-over session; new messages are refused meanwhile
export async function handOver(control, waitMs = 500) {
  while (control.active()) await new Promise(resolve => setTimeout(resolve, waitMs))
  control.freeze()
  await control.closeAll()
}

async function main() {
  const dir = dataDir(), info = path.join(dir, 'server.json')
  process.stderr.on('error', () => {}) // the launcher stops listening once we are up
  let app
  const next = process.argv.includes('--take-over') ? await takeOver() : null // same port and key, so open windows stay valid
  const stop = () => {
    app.close()
    if (readJson(info)?.pid === process.pid) { try { fs.unlinkSync(info) } catch {} }
    process.exit(0)
  }
  const open = async (wantedPort, token, version, identity) => {
    app = createApp({
      claudeDir: process.env.AGENT_CONSOLE_CLAUDE_DIR || path.join(os.homedir(), '.claude'),
      // a made-up data folder is a test: the real account is left alone
      usageOptions: process.env.AGENT_CONSOLE_CLAUDE_DIR ? null : {},
      dir, idleMs: Number(process.env.AGENT_CONSOLE_IDLE_MS) || 60000, onIdle: stop, onVersion: update, wantedPort, token, version, terminalOptions: { identity },
    })
    const port = await app.listen()
    writeJson(info, { pid: process.pid, port, token: app.token })
    return port
  }
  // a new version is in place: the next process loads it, then takes over; if it cannot, this one goes on
  async function update() {
    // taken-over sessions finish first and are ended normally
    await handOver(app.control)
    const { port } = app.address(), { token, version } = app, terminal = app.terminals.identity()
    let closed = false
    try {
      await startNext(fileURLToPath(import.meta.url), { port, token, terminal }, () => { closed = true; app.close() })
      process.exit(0)
    } catch {
      if (closed) await open(port, token, version, terminal).catch(() => process.exit(1))
      else app.control.thaw()
    }
  }
  await open(next?.port, next?.token, undefined, next?.terminal)
  next?.done()
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    process.stderr.write(`${error.code || ''} ${error.message}\n`)
    process.exit(1)
  })
}
