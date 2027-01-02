// The subagents of one session: who they are, what became of them, and the logs of the ones on screen.
// Read only. Files are found by listing the session's folder; nothing is built from what a request says.
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { isSkipped } from './sessions.mjs'
import { createParser, createReader } from './transcript.mjs'
import { findDetail } from './step-detail.mjs'

export const SHOWN_MAX = 3
const NO_FILE_MS = 5000
export const AGENT_ID = /^[\w-]{1,80}$/
const CHUNK = 64 * 1024, TAIL_MAX = 8 * 1024 * 1024, MODEL_MAX = 4 * 1024 * 1024

const str = value => typeof value === 'string' ? value : ''
const tag = (text, name) => {
  const open = `<${name}>`, from = text.indexOf(open)
  const to = from < 0 ? -1 : text.indexOf(`</${name}>`, from + open.length)
  return to < 0 ? '' : text.slice(from + open.length, to).trim()
}
const textOf = content => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map(b => str(b?.text)).join('\n') : ''

// ---------- what a transcript says about the subagents it dispatched ----------

const NEEDLES = ['"agentId"', 'resumedAgentId', '<task-notification', '"peer"', '"task_id"', 'stoppedTaskId', '"name":"Agent"', '"name":"Task"', '"is_error":true']
  .map(s => Buffer.from(s))
const STATUS = { completed: 'done', failed: 'failed', killed: 'killed', stopped: 'killed' }

export function createSignals() {
  const ends = new Map() // agent id -> newest end { t, status }
  const calls = new Map() // Agent tool_use id -> end, for a foreground call that came back without an agent id
  const resumes = new Map() // agent id -> when it was last sent back to work
  const seen = new Set(), dispatched = new Set()

  // the same report is written several times; only the first copy counts, or a late one would end a resumed agent
  function end(map, id, t, status, key) {
    if (!id || !status || !t) return
    if (key) {
      if (seen.has(key)) return
      seen.add(key)
    }
    if (!(map.get(id)?.t > t)) map.set(id, { t, status })
  }
  function notice(text, t) {
    if (!text.startsWith('<task-notification')) return
    const key = crypto.createHash('sha1').update(text).digest('base64')
    end(ends, tag(text, 'task-id'), t, STATUS[tag(text, 'status')], key)
  }
  function handback(origin, t) {
    if (origin?.kind !== 'peer' || origin.handback !== true) return
    end(ends, str(origin.senderTaskId) || str(origin.from), t, 'done', str(origin.handbackToolUseId))
  }

  function take(line) {
    if (isSkipped(line) || !NEEDLES.some(n => line.includes(n))) return
    let row
    try { row = JSON.parse(line.toString('utf8')) } catch { return }
    if (!row || typeof row !== 'object') return
    const t = Date.parse(row.timestamp) || 0
    if (row.type === 'queue-operation') {
      if (str(row.stoppedTaskId)) end(ends, row.stoppedTaskId, t, 'killed')
      return notice(str(row.content), t)
    }
    if (row.type === 'attachment') {
      handback(row.attachment?.origin, t)
      return notice(textOf(row.attachment?.prompt).trim(), t)
    }
    const content = row.message?.content
    if (row.type === 'assistant') {
      for (const block of Array.isArray(content) ? content : []) if (block?.type === 'tool_use' && (block.name === 'Agent' || block.name === 'Task')) dispatched.add(block.id)
      return
    }
    if (row.type !== 'user') return
    handback(row.origin, t)
    if (!Array.isArray(content)) return notice(str(content).trim(), t)
    const out = row.toolUseResult
    for (const block of content) {
      if (block?.type !== 'tool_result') continue
      if (str(out?.resumedAgentId)) resumes.set(out.resumedAgentId, Math.max(t, resumes.get(out.resumedAgentId) ?? 0))
      else if (str(out?.task_id) && !block.is_error && /stop|kill/i.test(textOf(block.content) + str(out.message))) end(ends, out.task_id, t, 'killed')
      // a foreground call returns when its subagent is over
      if (out?.status === 'completed' && str(out.agentId)) end(ends, out.agentId, t, 'done')
      if (dispatched.has(block.tool_use_id) && block.is_error) {
        const stopped = row.toolDenialKind === 'interrupted' || textOf([block]).startsWith('[Request interrupted') || str(block.content).startsWith('[Request interrupted')
        end(calls, block.tool_use_id, t, stopped ? 'killed' : 'failed')
      }
    }
  }
  return { take, ends, calls, resumes }
}

// ---------- the list ----------

async function readAt(handle, start, length) {
  const buffer = Buffer.alloc(length)
  const { bytesRead } = await handle.read(buffer, 0, length, start)
  return buffer.subarray(0, bytesRead)
}

// Only the first and last lines of a file: when it began, when it last wrote, and whether that was an API error.
// `known`: the model has been read before, so a tail without a reply is no reason to look further back.
async function fileEnds(file, size, head, known) {
  const handle = await fsp.open(file, 'r')
  try {
    let start = head
    if (!start) {
      const first = (await readAt(handle, 0, Math.min(size, CHUNK))).toString('utf8')
      start = Date.parse(/"timestamp":"([^"]+)"/.exec(first)?.[1]) || 0
    }
    for (let length = CHUNK; ; length *= 4) {
      const from = Math.max(0, size - length)
      const lines = (await readAt(handle, from, size - from)).toString('utf8').split('\n')
      lines.pop() // unfinished, or empty
      if (from) lines.shift()
      let last = 0, model = '', apiError = null
      for (let i = lines.length - 1; i >= 0 && !model; i--) {
        let row
        try { row = JSON.parse(lines[i]) } catch { continue }
        last ||= Date.parse(row?.timestamp) || 0
        if (row?.type !== 'user' && row?.type !== 'assistant') continue
        apiError ??= row.isApiErrorMessage === true
        const used = row.type === 'assistant' ? str(row.message?.model) : ''
        if (used && !used.startsWith('<')) model = used.slice(0, 80) // `<synthetic>`: written by the program itself
      }
      if ((apiError !== null && (model || known || length >= MODEL_MAX)) || !from || length >= TAIL_MAX) return { start, last, apiError: apiError ?? false, ...(model && { model }) }
    }
  } finally {
    await handle.close()
  }
}

// What became of one subagent; `live` is when its session was opened, or false. The newest signal wins, so it can finish, be called back and finish again.
function judge(agent, sources, live) {
  let end = null, resume = 0
  for (const s of sources) {
    for (const found of [s.ends.get(agent.id), s.calls.get(agent.toolUseId)]) if (found && !(end?.t > found.t)) end = found
    resume = Math.max(resume, s.resumes.get(agent.id) ?? 0)
  }
  const since = Math.max(agent.start, resume)
  const over = (state, t) => ({ state, since, end: Math.max(since, t) })
  if (end && end.t >= resume) return over(end.status, end.t)
  // meta.finished carries no time: once called back, only a later report ends it again
  if (agent.finished && !resume) return over(agent.apiError ? 'failed' : 'done', agent.last)
  if (agent.apiError && agent.last >= resume) return over('failed', agent.last)
  // it ends with the program it runs in, also when that leaves no word of it
  return live && Math.max(since, agent.last) >= live ? { state: 'running', since, end: 0 } : over('unfinished', agent.last)
}

export function createTracker({ id, locate, live }) {
  const agents = new Map() // agent id -> what its two files say
  const nested = new Map() // parent agent id -> reader of the signals in its own transcript
  let main = null, list = [], running = null

  const signals = createReader(() => main && { file: main }, undefined, createSignals)

  async function look(dir, name) {
    const agentId = name.slice(0, -'.meta.json'.length).replace(/^agent-/, '')
    if (!AGENT_ID.test(agentId)) return null
    const metaFile = path.join(dir, name), file = path.join(dir, `${name.slice(0, -'.meta.json'.length)}.jsonl`)
    const agent = agents.get(agentId) ?? { id: agentId, size: -1, start: 0, last: 0, apiError: false, metaTime: 0 }
    try {
      const { mtimeMs } = await fsp.stat(metaFile)
      if (mtimeMs !== agent.metaTime) {
        const meta = JSON.parse(await fsp.readFile(metaFile, 'utf8'))
        Object.assign(agent, { metaTime: mtimeMs, finished: meta.finished === true, toolUseId: str(meta.toolUseId),
          parent: str(meta.parentAgentId), planned: str(meta.model).slice(0, 80), name: (str(meta.description) || str(meta.agentType) || 'subagent').replace(/\s+/g, ' ').trim().slice(0, 200) })
      }
    } catch {
      if (!agent.metaTime) return null // half written: next time
    }
    let size = -1
    try { size = (await fsp.stat(file)).size } catch {}
    if (size >= 0 && size !== agent.size) {
      try {
        const found = await fileEnds(file, size, size < agent.size || !agent.dated ? 0 : agent.start, Boolean(agent.model))
        Object.assign(agent, found, { size, file, dated: found.start > 0 })
      } catch {}
    }
    agent.start ||= agent.metaTime // a stand-in until the transcript has a time
    agent.last ||= agent.start
    return agent
  }

  async function scan() {
    main = locate()
    let names = [], dir = null
    if (main) {
      dir = path.join(path.dirname(main), id, 'subagents')
      try { names = (await fsp.readdir(dir)).filter(n => n.endsWith('.meta.json')) }
      catch (error) { if (error.code !== 'ENOENT') throw error }
    }
    const found = new Map()
    for (const name of names) {
      const agent = await look(dir, name)
      if (agent) found.set(agent.id, agent)
    }
    agents.clear()
    for (const [key, agent] of found) agents.set(key, agent)

    if (agents.size) await signals.refresh()
    const parents = new Set([...agents.values()].map(a => a.parent).filter(p => agents.get(p)?.file))
    for (const key of nested.keys()) if (!parents.has(key)) nested.delete(key)
    for (const key of parents) {
      if (!nested.has(key)) nested.set(key, createReader(() => agents.has(key) ? { file: agents.get(key).file } : null, undefined, createSignals))
      await nested.get(key).refresh()
    }

    list = [...agents.values()].map(a => {
      const sources = [signals.parser, nested.get(a.parent)?.parser].filter(Boolean)
      return { id: a.id, name: a.name, model: a.model || a.planned || '', parent: agents.has(a.parent) ? a.parent : '', ...judge(a, sources, live()) }
    })
  }

  return {
    refresh: () => running ??= scan().finally(() => { running = null }),
    get list() { return list },
    get running() { return list.filter(a => a.state === 'running').length },
    file: agentId => agents.get(agentId)?.file ?? null,
    parentOf: agentId => agents.get(agentId)?.parent ?? '',
  }
}

// ---------- the event stream of the subagent column ----------

export function createSubagents(store, { headers, pollMs = 500 } = {}) {
  const sessions = new Map() // session id -> { tracker, readers: agent id -> reader, clients, listed }
  let timer = null, closed = false, scans = Promise.resolve()

  const known = (tracker, agentId) => AGENT_ID.test(agentId ?? '') && tracker.list.some(a => a.id === agentId)

  function readerFor(tracker, readers, agentId) {
    let reader = readers.get(agentId)
    if (!reader) {
      reader = createReader(() => tracker.file(agentId) && { file: tracker.file(agentId) },
        { subagent: true, parent: tracker.parentOf(agentId) }, createParser)
      readers.set(agentId, reader)
    }
    return reader
  }

  // running splits into using a tool, thinking, and only waiting for the subagents it dispatched
  function describe(entry) {
    const { list } = entry.tracker
    return list.map(a => {
      if (a.state !== 'running') return a
      const reader = entry.readers.get(a.id)
      if (!reader?.loaded) return { ...a, state: 'think' }
      const now = reader.parser.now(a.since), kids = list.some(k => k.parent === a.id && k.state === 'running')
      const state = now.running ? (now.agentsOnly ? 'wait' : 'tool') : kids && reader.parser.lastKind === 'reply' ? 'wait' : 'think'
      return { ...a, state }
    })
  }

  const write = (client, message) => client.res.write(`data: ${JSON.stringify(message)}\n\n`)

  function sendList(entry, client) {
    const message = entry.failed ? { error: true } : { list: describe(entry) }
    const key = JSON.stringify(message)
    if (client.listed === key) return
    client.listed = key
    write(client, message)
  }

  // the log of one shown agent: only what this window does not have yet
  function sendLog(entry, client, agentId) {
    const reader = entry.readers.get(agentId), agent = entry.tracker.list.find(a => a.id === agentId)
    if (!reader || !agent) return
    const sent = client.cursors.get(agentId) ?? {}
    // only the meta file: give its transcript a moment to appear
    const missing = !entry.tracker.file(agentId) && Date.now() - agent.since > NO_FILE_MS
    if (missing || reader.failed || (reader.loaded && !reader.file)) {
      if (sent.key !== 'error') write(client, { agent: agentId, error: true })
      return void client.cursors.set(agentId, { key: 'error' })
    }
    if (!reader.loaded) return
    const p = reader.parser, now = p.now(agent.since), key = `${reader.epoch}:${p.rev}:${JSON.stringify(now)}`
    if (sent.key === key) return
    const reset = sent.epoch !== reader.epoch || sent.rev < p.trimmed
    write(client, { agent: agentId, epoch: reader.epoch, cursor: `${reader.epoch}:${p.rev}`, reset, first: p.first, steps: reset ? p.latest() : p.changed(sent.rev), now })
    client.cursors.set(agentId, { epoch: reader.epoch, rev: p.rev, key })
  }

  // brings one session up to date for all its windows
  function update(id, entry) {
    return entry.busy ??= (async () => {
      if (Date.now() - entry.scanned >= pollMs * 2 - 50) {
        entry.scanned = Date.now()
        try {
          await entry.tracker.refresh()
          entry.failed = false
        } catch { entry.failed = true }
        for (const client of entry.clients) sendList(entry, client)
      }
      const wanted = new Set()
      for (const client of entry.clients) for (const a of client.show) if (known(entry.tracker, a)) wanted.add(a)
      for (const a of entry.tracker.list) if (a.state === 'running') wanted.add(a.id)
      // logs nobody looks at and nothing is happening in are let go
      for (const a of entry.readers.keys()) if (!wanted.has(a)) entry.readers.delete(a)
      await Promise.all([...wanted].map(a => readerFor(entry.tracker, entry.readers, a).refresh()))
      for (const client of entry.clients) {
        sendList(entry, client)
        for (const a of client.show) sendLog(entry, client, a)
      }
    })().catch(() => {}).finally(() => { entry.busy = null })
  }

  async function tick() {
    await Promise.all([...sessions].map(([id, entry]) => update(id, entry)))
    if (!closed) timer = setTimeout(tick, pollMs)
  }
  timer = setTimeout(tick, pollMs)

  const clients = () => [...sessions.values()].flatMap(e => [...e.clients])
  const ids = value => (Array.isArray(value) ? value : []).filter(a => typeof a === 'string' && AGENT_ID.test(a)).slice(0, SHOWN_MAX)

  // older steps, one message or one action of one agent; 'stale' when the window's copy is out of date
  async function open(id, agentId, epoch) {
    const entry = sessions.get(id)
    const tracker = entry?.tracker ?? store.tracker(id)
    if (!entry) await tracker.refresh()
    if (!known(tracker, agentId)) return null
    const reader = entry ? readerFor(tracker, entry.readers, agentId) : createReader(() => ({ file: tracker.file(agentId) }), { subagent: true, parent: tracker.parentOf(agentId) })
    await reader.refresh()
    return reader.epoch === epoch ? reader : 'stale'
  }

  return {
    stream(id, res, show, after) {
      let entry = sessions.get(id)
      if (!entry) sessions.set(id, entry = { tracker: store.tracker(id), readers: new Map(), clients: new Set(), scanned: 0, failed: false, busy: null })
      const client = { res, conn: crypto.randomUUID(), show: new Set(ids(str(show).split(','))), cursors: new Map(), listed: '' }
      // where a reconnecting window got to: "agent:epoch:rev,..."
      for (const part of str(after).split(',')) {
        const [agentId, epoch, rev] = part.split(':')
        if (rev && client.show.has(agentId)) client.cursors.set(agentId, { epoch, rev: Number(rev) || 0 })
      }
      res.writeHead(200, { ...headers, 'Content-Type': 'text/event-stream; charset=utf-8' })
      res.write('retry: 1000\n\n')
      write(client, { conn: client.conn })
      entry.clients.add(client)
      res.on('close', () => {
        entry.clients.delete(client)
        if (!entry.clients.size && sessions.get(id) === entry) sessions.delete(id)
      })
      // an update already under way may have passed the list: go again after it
      entry.scanned = 0
      Promise.resolve(entry.busy).then(() => { entry.scanned = 0; return update(id, entry) })
    },
    // another choice of subagents, over an ordinary request; `fresh` ones start from nothing
    show(id, conn, show, fresh) {
      const entry = sessions.get(id), client = entry && [...entry.clients].find(c => c.conn === conn)
      if (!client) return false
      client.show = new Set(ids(show))
      for (const a of client.cursors.keys()) if (!client.show.has(a)) client.cursors.delete(a)
      for (const a of ids(fresh)) client.cursors.delete(a)
      Promise.resolve(entry.busy).then(() => update(id, entry))
      return true
    },
    async earlier(id, agentId, before, epoch) {
      const reader = await open(id, agentId, epoch)
      return reader && reader !== 'stale' ? { epoch, first: reader.parser.first, steps: reader.parser.before(before) } : reader
    },
    async content(id, agentId, i, epoch) {
      const reader = await open(id, agentId, epoch)
      return reader && reader !== 'stale' ? reader.parser.content(i) : reader
    },
    async picture(id, agentId, i, epoch) {
      const reader = await open(id, agentId, epoch)
      if (!reader || reader === 'stale') return reader
      const which = reader.parser.picture(i)
      return which && reader.path ? { which, file: reader.path, subagent: true } : null
    },
    async detail(id, agentId, i, epoch) {
      const reader = await open(id, agentId, epoch)
      if (!reader || reader === 'stale') return reader
      const tool = reader.parser.tool(i), file = reader.path
      if (!tool || !file) return null
      const scan = scans.then(() => findDetail(file, tool.id, { subagent: true }))
      scans = scan.catch(() => {})
      return scan
    },
    heartbeat: () => { for (const { res } of clients()) res.write(': ping\n\n') },
    drop: () => { for (const { res } of clients()) res.destroy() },
    cached: () => [...sessions].map(([id, e]) => [id, [...e.readers.keys()]]),
    close() {
      closed = true
      clearTimeout(timer)
      for (const { res } of clients()) res.end()
    },
  }
}
