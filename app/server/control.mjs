// Takes over a session: one `claude -p --resume` process per session, spoken to over stdin and stdout.
// Nothing is ever allowed except by an answer from the page, and no message or account data is written down.
import { spawn as nodeSpawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { findClaude } from './claude-path.mjs'
import { folderKey } from './sessions.mjs'
import { readJson, writeJson } from './settings.mjs'
import { remind } from './tasks.mjs'
import { toolArgs } from './transcript.mjs'
import { plainTool } from '../web/plain-tool.js'
import { otherCommands, parseCommand, knownCommand } from '../web/command-list.js'
import { relayText } from '../web/chat.js'
import { isMode, modeName } from '../web/modes.js'
import { reveal, commandWarnings } from '../web/card-checks.js'

export const TEXT_LIMIT = 100000
const NOTES = 100, OUTBOX = 40, DETAIL = 20000, LIVE = 200000
// switches this close together leave one line in the chat
const MODE_LINE_GAP = 2000
// longer than this is not offered for allowing; an allow this soon after another answer was aimed at something else
const CARD_MAX = 200000, ALLOW_GAP = 300
const UNREADABLE = '內容太長或看不懂，不能從這裡允許'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const WHY = {
  elsewhere: '這個 session 開在別的視窗，這裡只能看。在那邊關閉後，就能從這裡繼續。',
  folder: '資料夾不存在，這裡只能看。',
  remote: '這是遠端的 session，這裡只能看。',
  claude: '找不到 claude 程式，這裡只能看。',
  billing: '這樣會用 API 計費，已經停下來',
  start: '開不起來這個 session',
  ended: 'session 程序結束了',
  updating: '程式正在更新，請稍候再送一次',
  unsure: '暫時無法確認這個 session 是否開在別的視窗，請再試一次',
  mode: '確認不了模式，已經停下來',
  unswitched: '模式沒有換成功',
}
const UNRESOLVED = new Set(['opening', 'sent', 'queued', 'read'])

export class Refused extends Error {
  constructor(message, status = 409) { super(message); this.status = status }
}

// no API key, and nothing handed down from another Claude session
export function cleanEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !/^(ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDECODE|CLAUDE_CODE_.*)$/i.test(key)))
}

// only the process started here and what it started
export function killTree(child, spawn) {
  if (process.platform === 'win32' && child.pid && spawn === nodeSpawn) {
    nodeSpawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill())
  } else child.kill()
}

export const claudeArgs = id => ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
  '--permission-prompt-tool', 'stdio', '--include-partial-messages', '--resume', id]

const str = value => typeof value === 'string' ? value : ''
const clip = (value, max = DETAIL) => value.length > max ? `${value.slice(0, max)}\n…（內容太長，後面沒有顯示）` : value

const isText = v => typeof v === 'string'
const optional = (v, type) => v === undefined || typeof v === type
const listing = value => JSON.stringify(value, null, 2)
const without = (input, keys) => Object.fromEntries(Object.entries(input).filter(([key]) => !keys.includes(key)))

// the questions, or null when they cannot be shown as they are
function askCard(input) {
  const { questions } = input
  const good = Array.isArray(questions) && questions.length && questions.every(q => str(q?.question) && optional(q.header, 'string') && optional(q.multiSelect, 'boolean')
    && Array.isArray(q.options) && q.options.every(o => str(o?.label) && optional(o.description, 'string')))
  if (!good || new Set(questions.map(q => q.question)).size !== questions.length) return null
  const card = { kind: 'ask', title: '問你問題', questions: questions.map(q => ({ question: q.question, header: q.header ?? '', multi: q.multiSelect === true,
    options: q.options.map(o => ({ label: o.label, description: o.description ?? '' })) })) }
  // what goes back holds these as well, so they are shown
  const rest = without(input, ['questions', 'answers'])
  const inside = questions.flatMap(q => [without(q, ['question', 'header', 'multiSelect', 'options']), ...q.options.map(o => without(o, ['label', 'description']))])
    .filter(extra => Object.keys(extra).length)
  if (Object.keys(rest).length || inside.length) card.extra = listing(inside.length ? { ...rest, 題目裡的其他內容: inside } : rest)
  return card
}

// What a permission card says. All of it is shown, because exactly this is what gets allowed;
// when that is not possible the card is `blocked` and can only be refused.
export function cardFor(request) {
  const tool = str(request.tool_name), input = request.input
  if (!tool || !input || typeof input !== 'object' || Array.isArray(input)) return null
  const long = JSON.stringify(input).length > CARD_MAX
  const command = tool === 'Bash' || tool === 'PowerShell'
  const title = command ? '執行指令' : plainTool(tool, toolArgs(tool, input))
  const blocked = () => ({ kind: 'allow', title: tool === 'AskUserQuestion' ? '回答問題' : title, blocked: UNREADABLE,
    params: clip(listing(input)), ...(command && isText(input.command) && { command: clip(input.command), cautions: commandWarnings(input.command) }) })
  if (long) return blocked()
  if (tool === 'AskUserQuestion') return askCard(input) ?? blocked()
  const card = { kind: 'allow', title }
  let shown = []
  if (command) {
    if (!str(input.command) || !optional(input.description, 'string') || !optional(input.timeout, 'number')
      || !optional(input.run_in_background, 'boolean') || !optional(input.dangerouslyDisableSandbox, 'boolean')) return blocked()
    card.command = input.command
    card.cautions = commandWarnings(input.command)
    card.said = `執行指令 ${input.command.trim().split('\n')[0].slice(0, 200)}`
    if (input.description) card.description = input.description
    if (input.dangerouslyDisableSandbox) card.warning = '這個指令要求在沙箱外執行'
    shown = ['command', 'description']
  } else if (tool === 'Edit' || tool === 'Write') {
    const texts = tool === 'Edit' ? [input.old_string, input.new_string] : [input.content]
    if (!str(input.file_path) || !texts.every(isText) || !optional(input.replace_all, 'boolean')) return blocked()
    const lines = (sign, value) => value.replace(/\r\n/g, '\n').split('\n').map(line => [sign, line])
    card.diff = tool === 'Edit' ? [...lines('-', input.old_string), ...lines('+', input.new_string)] : lines('+', input.content)
    if (tool === 'Edit' && input.replace_all) card.replaceAll = true
    shown = tool === 'Edit' ? ['file_path', 'old_string', 'new_string', 'replace_all'] : ['file_path', 'content']
  }
  const rest = without(input, shown)
  if (Object.keys(rest).length) card.params = listing(rest)
  const file = str(input.file_path ?? input.notebook_path)
  if (file) card.file = file // the whole path: a name alone does not say where
  return card
}

// the answers, keyed by the question as asked; null unless every one is answered
export function answersFor(questions, answers) {
  if (!answers || typeof answers !== 'object') return null
  const out = {}
  for (const q of questions) {
    const given = Object.hasOwn(answers, q.question) ? answers[q.question] : undefined
    const list = (Array.isArray(given) ? given : [given]).filter(v => typeof v === 'string' && v.trim()).map(v => v.slice(0, 4000))
    if (!list.length || (!q.multi && list.length > 1)) return null
    Object.defineProperty(out, q.question, { value: list.join(', '), enumerable: true })
  }
  return out
}

export function createControl({ store, dir, claude, spawn = nodeSpawn, env = process.env, idleMs = 120000, noWindowMs = 30 * 60000,
  killMs = 10000, initMs = 60000, modeMs = 30000, onChange = () => {}, onLive = () => {}, onRateLimit = () => {} }) {
  const records = new Map() // session id -> what is known about it, with or without a process
  const commandsFile = path.join(dir, 'commands.json')
  const own = new Set() // pids of the processes started here
  // the modes picked here, by session: Claude Code forgets them on every --resume
  const modesFile = path.join(dir, 'modes.json'), saved = readJson(modesFile)
  const choices = new Map(Object.entries(saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {}).filter(([, mode]) => isMode(mode)))
  let picks = 0, stamped = 0
  // only ever goes up, also across a restart: the page tells an older view from a newer one by it
  const stamp = () => stamped = Math.max(Date.now(), stamped + 1)
  let frozen = false, windows = 0, awayTimer = null, closed = false
  let away = false // no window for so long that nothing is asked any more

  function record(id) {
    let r = records.get(id)
    if (!r) records.set(id, r = { id, proc: null, starting: null, outbox: [], cards: [], notes: [], seen: new Set(), events: new Set(),
      watched: new Map(), commands: null, models: null, model: '', fullModel: '', replied: 0, chain: Promise.resolve(), running: false, tasks: 0, names: new Map(), live: null, liveSeq: 0, turnAt: 0, leaving: false, idle: null, released: 0, stopped: '',
      // the mode Claude Code says is in use; what was picked is in `choices`
      mode: '', modeRev: 0, switching: null, kept: '', picked: 0, pickedWhileOpening: false, modeLine: null, planAllowed: false, unswitched: 0, looking: null, resend: false, modeRefused: '', openedWith: '' })
    return r
  }
  const session = id => store.snapshot().sessions.find(s => s.id === id)
  const changed = r => { settle(r); tell(r); onChange(r.id) }
  // those waiting to hear what became of a message; nothing is said while the program is going
  function tell(r) {
    if (closed) return
    for (const [uuid, told] of r.watched) {
      const m = r.outbox.find(o => o.uuid === uuid)
      if (m && m.state !== 'done' && m.state !== 'failed') continue
      r.watched.delete(uuid)
      try { told(m?.state === 'failed' ? m.reason : '') } catch {}
    }
  }
  const busy = r => r.running || r.outbox.some(m => UNRESOLVED.has(m.state))
  const active = r => !!r.starting || (!!r.proc && (busy(r) || r.tasks > 0 || r.cards.length > 0 || !!r.switching))
  const held = r => !!r && (!!r.proc || !!r.starting)

  function note(r, kind, text) {
    r.notes.push({ id: crypto.randomUUID(), t: Date.now(), kind, text })
    if (r.notes.length > NOTES) r.notes.shift()
  }
  function trimOutbox(r) {
    while (r.outbox.length > OUTBOX) {
      const at = r.outbox.findIndex(m => !UNRESOLVED.has(m.state) && m.state !== 'failed') // a failure stays until dealt with
      if (at < 0) return
      r.outbox.splice(at, 1)
    }
  }

  // hands the session back after a while with nothing to do, or at once when another window has it
  function settle(r) {
    clearTimeout(r.idle)
    r.idle = null
    const p = r.proc
    if (!p || p.ending || !p.ready || r.starting) return
    if (r.leaving && !r.running) return release(r)
    if (!active(r)) r.idle = setTimeout(() => { if (r.proc === p && !active(r)) release(r) }, idleMs)
  }

  const write = (p, message) => {
    if (!p || p.ending || p.gone) return false
    p.child.stdin.write(`${JSON.stringify(message)}\n`)
    return true
  }
  const respond = (p, request_id, response) => write(p, { type: 'control_response', response: { subtype: 'success', request_id, response } })
  const deny = (p, id, message) => respond(p, id, { behavior: 'deny', message })

  // every waiting card is refused and folded into one line
  function withdraw(r, message = '使用者沒有允許。') {
    for (const card of r.cards.splice(0)) {
      deny(r.proc, card.request, message)
      note(r, 'done', '已經不需要處理')
    }
  }

  const kill = p => { if (!p.gone) killTree(p.child, spawn) }

  // closes stdin so it ends by itself; only after a while is it forced
  function release(r) {
    const p = r.proc
    if (!p || p.ending) return p?.exited ?? Promise.resolve()
    withdraw(r)
    p.ending = true
    clearTimeout(r.idle)
    p.child.stdin.end()
    p.timer = setTimeout(() => kill(p), killMs)
    onChange(r.id)
    return p.exited
  }

  // stops at once: nothing it asks for is answered any more
  function fatal(r, p, reason) {
    r.stopped = reason
    r.cards.length = 0
    r.running = false
    r.live = null
    p.ending = true
    // said under the message that did not go through; on its own line when there is none
    if (!r.outbox.some(m => UNRESOLVED.has(m.state))) note(r, 'error', reason)
    fail(r, reason)
    kill(p)
    changed(r)
  }

  function fail(r, reason, which = () => true) {
    for (const m of r.outbox) if (UNRESOLVED.has(m.state) && which(m)) Object.assign(m, { state: 'failed', reason, ...(m.state === 'read' && { begun: true }) })
  }

  function gone(r, p) {
    p.gone = true
    clearTimeout(p.timer)
    for (const waiting of p.pending.values()) waiting(null)
    p.pending.clear()
    if (r.proc !== p) return
    clearTimeout(r.idle)
    r.proc = null
    r.released = Date.now()
    r.running = false
    r.tasks = 0
    r.live = null
    if (r.cards.length) { r.cards.length = 0; note(r, 'done', '已經不需要處理') }
    // what was not written to it yet goes to the next one instead
    fail(r, r.stopped || (r.leaving ? WHY.elsewhere : WHY.ended), m => m.state !== 'opening')
    r.model = r.fullModel = r.mode = ''
    r.modeRev = stamp()
    r.planAllowed = false
    r.leaving = false
    tell(r)
    onLive(r.id, null)
    onChange(r.id)
  }

  function asked(r, p, message) {
    const request = message.request, id = message.request_id
    if (typeof id !== 'string') return
    if (request?.subtype !== 'can_use_tool') return void write(p, { type: 'control_response', response: { subtype: 'error', request_id: id, error: 'unsupported' } })
    if (r.cards.some(c => c.request === id)) return
    let card = null
    try { card = cardFor(request) } catch {}
    if (r.leaving) return void deny(p, id, '這個 session 在別的視窗打開了，這裡沒有允許。')
    if (!card || p.ending) return void deny(p, id, '這個要求的內容看不懂，沒有允許。')
    if (away) {
      deny(p, id, '很久沒有人回覆，沒有允許。')
      note(r, 'done', '很久沒有人回覆，沒有允許')
      return changed(r)
    }
    const agent = str(request.agent_id)
    if (agent) card.who = r.names.get(agent) || store.tracker(r.id).list.find(a => a.id === agent)?.name || 'subagent'
    r.cards.push({ ...card, id: crypto.randomUUID(), request: id, input: request.input, t: Date.now(), ...(request.tool_name === 'ExitPlanMode' && { exitsPlan: true }) })
    changed(r)
  }

  function lifecycle(r, m) {
    const found = r.outbox.find(o => o.uuid === m.command_uuid)
    if (!found || found.state === 'failed') return
    if (m.state === 'queued') { if (r.running) found.state = 'queued' }
    else if (m.state === 'started') { found.state = 'read'; r.running = true }
    else if (m.state === 'completed') found.state = 'done'
    else if (m.state === 'cancelled') {
      if (found.state === 'queued') Object.assign(found, { state: 'failed', reason: '被中斷了，沒有處理' })
      else found.state = 'done'
    }
    changed(r)
  }

  // when a piece of the reply starts: since when its turn runs, and which messages are still to be answered
  function piece(r, text, done) {
    // the ones after what is being worked on; queued or not yet started when nothing says which that is
    const at = r.outbox.findLastIndex(o => o.state === 'read')
    const later = r.outbox.filter((o, i) => i > at && (o.state === 'queued' || o.state === 'opening' || (at >= 0 && o.state === 'sent'))).map(o => o.uuid)
    return { id: ++r.liveSeq, t: Date.now(), since: r.turnAt, later, text, done }
  }

  function streamed(r, m) {
    const e = m.event
    if (e?.type === 'content_block_start' && e.content_block?.type === 'text') r.live = piece(r, str(e.content_block.text), false)
    else if (e?.type === 'content_block_delta' && e.delta?.type === 'text_delta' && r.live && !r.live.done) {
      if (r.live.text.length < LIVE) r.live.text += str(e.delta.text)
    } else return
    onLive(r.id, r.live)
  }

  const textOf = content => Array.isArray(content) ? content.filter(b => b?.type === 'text').map(b => str(b.text)).join('\n') : str(content)

  function assistant(r, m) {
    // /compact sends earlier local output again, with the same outer uuid
    if (typeof m.uuid === 'string') {
      if (r.events.has(m.uuid)) return
      r.events.add(m.uuid)
    }
    const text = textOf(m.message?.content)
    if (m.message?.model === '<synthetic>') {
      const command = r.outbox.find(o => o.local && UNRESOLVED.has(o.state))
      if (command && text) { note(r, 'result', clip(text)); changed(r) }
      return
    }
    if (!text) return
    r.live = r.live && !r.live.done ? { ...r.live, text: text.slice(0, LIVE), done: true } : piece(r, text.slice(0, LIVE), true)
    onLive(r.id, r.live)
  }

  function result(r, m) {
    r.running = false
    // cut off: the file may never get these words, so the page is told to keep them where they are
    if (r.live && str(m.terminal_reason).startsWith('aborted')) onLive(r.id, r.live = { ...r.live, stopped: true })
    const uuids = Array.isArray(m.user_message_uuids) ? m.user_message_uuids : null
    for (const o of r.outbox) {
      // without a list (a local command) it closes what was being worked on, unless the turn was its own
      if (uuids?.length ? uuids.includes(o.uuid) && UNRESOLVED.has(o.state) : m.origin?.kind !== 'task-notification' && (o.state === 'read' || o.state === 'sent')) o.state = 'done'
    }
    if (m.is_error && !str(m.terminal_reason).startsWith('aborted')) note(r, 'error', '這一輪出錯了，沒有完成')
    changed(r)
  }

  function take(r, p, line) {
    let m
    try { m = JSON.parse(line) } catch { return }
    if (!m || typeof m !== 'object' || r.proc !== p) return
    if (m.type === 'control_response') {
      // our own answers come back too: only ids we are waiting for count
      const waiting = p.pending.get(m.response?.request_id)
      if (waiting) { p.pending.delete(m.response.request_id); waiting(m.response) }
      return
    }
    if (m.type === 'control_request') return asked(r, p, m)
    if (m.type === 'control_cancel_request') {
      const at = r.cards.findIndex(c => c.request === m.request_id)
      if (at >= 0) { r.cards.splice(at, 1); note(r, 'done', '已經不需要處理'); changed(r) }
      return
    }
    if (m.type === 'rate_limit_event') return onRateLimit(m.rate_limit_info)
    if (m.type === 'command_lifecycle' || m.subtype === 'command_lifecycle') return lifecycle(r, m)
    if (m.type === 'system') {
      if (m.subtype === 'init') {
        if (m.apiKeySource !== 'none') return fatal(r, p, WHY.billing)
        reported(r, m.permissionMode)
        r.planAllowed = false
        r.running = true
        r.turnAt = Date.now()
        if (str(m.model)) r.fullModel = m.model
        if (Array.isArray(m.terminal_slash_commands) && r.commands) r.commands = otherCommands(r.commands.map(c => ({ ...c })), m.terminal_slash_commands)
        return changed(r)
      }
      if (m.subtype === 'status' && reported(r, m.permissionMode)) changed(r)
      if (m.subtype === 'task_started' && str(m.task_id) && str(m.description)) r.names.set(m.task_id, m.description.slice(0, 200))
      else if (m.subtype === 'background_tasks_changed' && Array.isArray(m.tasks)) { r.tasks = m.tasks.length; changed(r) }
      return
    }
    if (m.parent_tool_use_id) return // a subagent's own words
    if (m.type === 'stream_event') return streamed(r, m)
    if (m.type === 'assistant') return assistant(r, m)
    if (m.type === 'result') return result(r, m)
  }

  function request(p, body, ms = initMs) {
    const request_id = crypto.randomUUID()
    return new Promise(resolve => {
      const done = response => { clearTimeout(timer); resolve(response) }
      const timer = setTimeout(() => { p.pending.delete(request_id); resolve(null) }, ms)
      p.pending.set(request_id, done)
      if (!write(p, { type: 'control_request', request_id, request: body })) { p.pending.delete(request_id); done(null) }
    })
  }

  function choose(r, mode) {
    if (isMode(mode)) choices.set(r.id, mode)
    else choices.delete(r.id)
    r.modeRev = stamp()
    try { writeJson(modesFile, Object.fromEntries(choices)) } catch {} // not saved: still counts while running
  }

  // true when Claude Code is now in another mode than before
  function reported(r, mode) {
    if (typeof mode !== 'string' || !mode) return false
    if (r.planAllowed && mode !== 'plan') {
      r.planAllowed = false
      // you allowed the plan, so planning is over for the next takeover too
      if (choices.get(r.id) === 'plan') choose(r, mode)
    }
    if (r.mode === mode) return false
    r.mode = mode.slice(0, 40)
    r.modeRev = stamp()
    return true
  }

  // one line for a run of quick switches, none when it ends where it began
  function modeLine(r, mode, from) {
    const last = r.modeLine
    if (last && r.notes.at(-1) === last && Date.now() - last.t < MODE_LINE_GAP && !r.outbox.some(m => m.at > last.t)) {
      r.notes.pop()
      from = r.modeFrom
    }
    r.modeLine = null
    if (from === mode) return
    note(r, 'line', `模式換成 ${modeName(mode)}`)
    r.modeLine = r.notes.at(-1)
    r.modeFrom = from
  }

  // true only when Claude Code confirms; false when it says no; null when nothing is known
  async function setTo(p, mode) {
    const response = await request(p, { subtype: 'set_permission_mode', mode }, modeMs)
    if (!response) return null
    return response.subtype === 'success' && (response.response?.mode ?? mode) === mode
  }

  // a mode that cannot be used gives way to asking every time; if that fails too, the process is ended
  async function fallBack(r, p, wanted) {
    if (wanted === 'default' || await setTo(p, 'default') !== true || p.gone || p.ending) {
      // kept, so that nothing is written by a later takeover either until asking every time works
      choose(r, 'default')
      if (!p.gone) fatal(r, p, WHY.mode)
      throw new Refused(WHY.mode)
    }
    reported(r, 'default')
    r.resend = false
    r.modeRefused = wanted
    r.unswitched++ // whatever waits was meant for the mode picked, not for this one
    if (choices.get(r.id) === wanted) {
      choose(r, 'default') // remembered, so that a later takeover does not slip back into your own setting
      r.pickedWhileOpening = false // the line below says it
    }
    note(r, 'line', `「${modeName(wanted)}」不能用，改成每次都問`)
  }

  // before the first message: ready only once Claude Code is in the mode picked, however often that changes meanwhile
  async function applyChoice(r, p) {
    const from = r.mode
    r.resend = false
    for (;;) {
      const wanted = choices.get(r.id)
      if (!wanted || wanted === r.mode) break
      if (await others(r.id)) throw new Refused(WHY.elsewhere)
      const done = await setTo(p, wanted)
      if (p.gone || p.ending) throw new Refused(r.stopped || WHY.start)
      if (done) reported(r, wanted)
      else if (choices.get(r.id) === wanted) await fallBack(r, p, wanted)
      else if (done === null) r.mode = '' // it may still take effect: the newer pick is always sent
    }
    p.ready = true
    if (r.pickedWhileOpening && choices.get(r.id) === r.mode) modeLine(r, r.mode, r.openedWith || from)
  }

  // for a session with a process: goes on until Claude Code is in the mode last picked
  async function switchMode(r) {
    await null // so that `switching` is set before this can end
    const from = r.mode
    let switched = ''
    try {
      for (;;) {
        const wanted = choices.get(r.id), p = r.proc
        if (!wanted || !p?.ready || p.ending || (wanted === r.mode && !r.resend)) return
        await stillOurs(r)
        if (r.proc !== p || p.ending || p.gone || choices.get(r.id) !== wanted) continue
        const done = await setTo(p, wanted)
        if (p.gone || p.ending) return // remembered: applied at the next takeover
        if (done) {
          reported(r, wanted)
          r.resend = false
          r.kept = switched = wanted
        } else if (choices.get(r.id) !== wanted) {
          // a newer pick is sent next; what is in use is not known until then
          if (done === null) r.mode = ''
        } else if (done === false && r.mode) {
          throw Object.assign(new Refused(`Claude Code 不接受「${modeName(wanted)}」，模式沒有改變`), { refused: true })
        } else {
          switched = ''
          await fallBack(r, p, wanted)
          r.kept = 'default' // and on to a pick made meanwhile
        }
      }
    } catch (error) {
      r.unswitched++
      // back to what was picked before; a fallback has already settled what is remembered
      if (error.message !== WHY.mode) {
        choose(r, r.kept)
        if (r.resend) { // the pick after an allowed plan came to nothing: the plan counts as before
          r.planAllowed = true
          reported(r, r.mode)
        }
        // nobody knows which mode it is in: nothing more may be written to it
        const p = r.proc
        if (!r.mode && !r.leaving && p && !p.ending && !p.gone) fatal(r, p, WHY.mode)
      }
      throw error
    } finally {
      r.switching = null // at once: a pick right after this starts a new one
      if (switched) modeLine(r, switched, from)
    }
  }

  // why a session cannot be controlled, or ''
  function cannot(s, r) {
    if (frozen) return WHY.updating
    if (r?.leaving) return WHY.elsewhere
    if (held(r)) return ''
    if (s.remote) return WHY.remote
    if (s.status !== 'ended' && !(r && Date.now() - r.released < 5000)) return WHY.elsewhere
    if (!(claude === undefined ? findClaude({ env }) : claude)) return WHY.claude
    return fs.existsSync(s.folder) ? '' : WHY.folder
  }

  // what Claude Code reports while that is current, else what was picked
  const modeState = (id, r) => ({ mode: r?.proc?.ready && !r.proc.ending && !r.switching ? r.mode : choices.get(id) ?? '', modeRev: r?.modeRev ?? 0, modeRefused: r?.modeRefused ?? '' })

  // never starts a process and never answers a card
  async function setMode(id, body) {
    const mode = body?.mode
    if (!isMode(mode)) throw new Refused('沒有這個模式', 400)
    const turn = ++picks
    // messages wait until it is known what becomes of this pick
    const asked = session(id) && record(id)
    let settled = () => {}
    if (asked) {
      const looking = asked.looking = Promise.all([asked.looking, new Promise(resolve => { settled = resolve })])
      looking.then(() => { if (asked.looking === looking) asked.looking = null })
    }
    let s, r
    try {
      ({ s, r } = await usable(id))
      const why = cannot(s, r)
      if (why) throw new Refused(why)
    } catch (error) {
      if (asked) asked.unswitched++
      settled()
      throw error
    }
    if (turn < r.picked) { // a later pick got here first
      settled()
      return { ok: true, ...modeState(id, r) }
    }
    r.picked = turn
    if (!r.switching) r.kept = choices.get(id)
    if (r.starting && !r.pickedWhileOpening) r.openedWith = r.kept ?? ''
    r.modeRefused = ''
    choose(r, mode)
    // an allowed plan may have ended planning without a word: then the pick is always sent
    if (r.planAllowed) r.resend = true
    r.planAllowed = false
    if (r.starting) r.pickedWhileOpening = true
    if (r.proc?.ready && !r.proc.ending) r.switching ??= switchMode(r).finally(() => changed(r))
    settled()
    changed(r)
    if (r.starting) await r.starting.catch(() => {}) // the answer says what became of it
    try { await r.switching } catch (error) {
      if (!(error instanceof Refused)) throw error
      // the page is told what to go back to
      throw Object.assign(new Refused(error.message, error.status), { extra: { ...modeState(id, r), ...((error.refused || error.message === WHY.mode) && { refused: true }) } })
    }
    return { ok: true, ...modeState(id, r) }
  }

  const cached = key => { const all = readJson(commandsFile); return Array.isArray(all?.[key]) ? all[key] : [] }
  function remember(key, commands) {
    const all = readJson(commandsFile) ?? {}
    all[key] = commands
    try { writeJson(commandsFile, all) } catch {}
  }

  async function others(id) {
    let found
    try { found = await store.owners(id, own) } catch { throw new Refused(WHY.unsure) }
    return found.length > 0
  }

  // the option in the model menu that is in use: the one chosen here, else the one the full name belongs to
  function modelOf(r) {
    if (r.model || !r.fullModel) return r.model
    const full = r.fullModel.toLowerCase(), big = /\[1m\]/, models = r.models ?? []
    const found = models.find(m => m.value.toLowerCase() === full)
      ?? models.find(m => m.value !== 'default' && big.test(m.value) === big.test(full) && full.includes(m.value.toLowerCase().replace(big, '')))
      ?? models.find(m => m.full === r.fullModel)
    return found?.value ?? ''
  }

  function handOver(r) {
    if (r.leaving) return
    r.leaving = true
    note(r, 'line', r.running ? '這個 session 在別的視窗打開了，這一輪結束後交給那邊' : '這個 session 在別的視窗打開了，交給那邊')
    withdraw(r, '這個 session 在別的視窗打開了，這裡沒有允許。')
  }
  // asked again before every write: another window may have opened it since the last look
  async function stillOurs(r) {
    if (!await others(r.id)) return
    handOver(r)
    throw new Refused(WHY.elsewhere)
  }

  // takes the session over if need be, then writes; a process that went while we looked is replaced
  async function deliver(r, entry, content, unswitched) {
    for (let tries = 0; tries < 3; tries++) {
      if (entry.state !== 'opening') return
      await acquire(r)
      const p = r.proc
      // never written while the mode is still being changed
      do {
        while (r.looking || r.switching) await (r.looking ?? r.switching).catch(() => {})
        await stillOurs(r)
      } while (r.looking || r.switching)
      // sent for a mode that did not come about: never written under the one before
      if (r.unswitched !== unswitched) throw new Refused(r.stopped || WHY.unswitched)
      if (entry.state !== 'opening') return
      if (!p || r.proc !== p || p.ending || p.gone) continue
      // The reminder about the project's list is only in what is written, never in what the page is shown.
      // A command would stop being one with anything in front of it.
      const said = parseCommand(content) ? content : remind(session(r.id)?.folder ?? '', content)
      write(p, { type: 'user', message: { role: 'user', content: said }, parent_tool_use_id: null, session_id: '', uuid: entry.uuid })
      entry.state = r.running ? 'queued' : 'sent'
      return
    }
    throw new Refused(r.stopped || WHY.ended)
  }

  async function start(r) {
    // the one that is ending must be gone first: never two for one session
    if (r.proc) await r.proc.exited
    const s = session(r.id)
    if (!s) throw new Refused('找不到這個 session', 404)
    if (s.remote) throw new Refused(WHY.remote)
    const program = claude === undefined ? findClaude({ env }) : claude
    if (!program) throw new Refused(WHY.claude)
    const cwd = s.folder
    try { if (!fs.statSync(cwd).isDirectory()) throw new Error() } catch { throw new Refused(WHY.folder) }
    // checked again at the last moment; nothing is awaited between this and starting
    if (await others(r.id)) throw new Refused(WHY.elsewhere)
    if (closed || frozen) throw new Refused(WHY.updating)
    let child
    try {
      child = spawn(program.command, [...program.args, ...claudeArgs(r.id)], { cwd, env: cleanEnv(env), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
    } catch { throw new Refused(WHY.start) }
    if (child.pid) own.add(child.pid)
    let exit
    const p = { child, pending: new Map(), ready: false, ending: false, gone: false, timer: null, exited: new Promise(resolve => { exit = resolve }) }
    r.proc = p
    r.stopped = ''
    r.leaving = false
    r.released = 0
    const finish = () => { if (p.gone) return; own.delete(child.pid); gone(r, p); exit() }
    child.on('error', finish)
    child.on('close', finish)
    // over when the program itself is: something it started may keep its output open for much longer
    child.on('exit', () => {
      p.ending = true
      setTimeout(() => { child.stdout.destroy(); finish() }, 250) // what it last said is still read
    })
    child.stdin.on('error', () => {})
    const decoder = new StringDecoder('utf8')
    let buffer = ''
    child.stdout.on('data', data => {
      buffer += decoder.write(data)
      for (let at; (at = buffer.indexOf('\n')) >= 0;) {
        const line = buffer.slice(0, at)
        buffer = buffer.slice(at + 1)
        try { take(r, p, line) } catch {} // an unexpected shape: never an answer
      }
    })
    const response = await request(p, { subtype: 'initialize' })
    if (response?.subtype !== 'success' || p.gone || p.ending) {
      kill(p)
      await p.exited
      throw new Refused(r.stopped || WHY.start)
    }
    // only the commands and models are kept; the account in this answer is never stored or sent on
    const got = response.response ?? {}
    r.commands = otherCommands(got.commands)
    r.models = (Array.isArray(got.models) ? got.models : []).filter(m => str(m?.value)).map(m => ({ value: m.value, name: str(m.displayName) || m.value, full: str(m.resolvedModel) }))
    remember(folderKey(s.folder), r.commands)
    r.mode = ''
    reported(r, got.current_permission_mode)
    try { await applyChoice(r, p) } catch (error) {
      r.unswitched++
      await release(r) // never left half taken over
      throw error
    }
  }

  // one start at a time, however many ask
  function acquire(r) {
    if (r.proc?.ready && !r.proc.ending && !r.starting) return Promise.resolve()
    if (!r.starting) r.pickedWhileOpening = false
    return r.starting ??= start(r).finally(() => { r.starting = null; changed(r) })
  }

  async function usable(id) {
    const s = session(id)
    if (!s) throw new Refused('找不到這個 session', 404)
    if (frozen) throw new Refused(WHY.updating)
    const r = record(id)
    if (r.leaving) throw new Refused(WHY.elsewhere)
    if (!held(r)) {
      if (s.remote) throw new Refused(WHY.remote)
      if (await others(id)) throw new Refused(WHY.elsewhere)
    }
    return { s, r }
  }

  async function send(id, body) {
    const uuid = str(body?.uuid), text = typeof body?.text === 'string' ? body.text.replace(/\r\n?/g, '\n') : ''
    if (!UUID.test(uuid) || !text.trim() || [...text].length > TEXT_LIMIT) throw new Refused('訊息的格式不對，或超過 100,000 字', 400)
    const to = body.to
    if (!(to === undefined || to === null || typeof to === 'string')) throw new Refused('傳送對象不對', 400)
    // before anything is waited for: a switch that fails from here on also stops this message
    const unswitched = records.get(id)?.unswitched ?? 0
    const { s, r } = await usable(id)
    if (r.seen.has(uuid)) return { ok: true } // pressed twice, or sent again by the browser
    const command = parseCommand(text)
    let content = text, target = null
    if (command) {
      if (to) throw new Refused('指令只能傳給主 agent', 400)
      const known = knownCommand(command.name, r.commands ?? cached(folderKey(s.folder)))
      if (!known) throw new Refused('沒有這個指令', 400)
      if (command.name === 'model') {
        await acquire(r)
        if (command.args) return setModel(id, { model: command.args })
        return { models: models(r), model: modelOf(r) }
      }
      content = text.trim()
    } else if (to) {
      const tracker = store.tracker(id)
      await tracker.refresh()
      const agent = tracker.list.find(a => a.id === to && a.state === 'running')
      if (!agent) throw new Refused('這個 subagent 已經不在進行中', 400)
      target = { id: agent.id, name: agent.name }
      content = relayText(agent.name, agent.id, text)
    }
    if (r.seen.has(uuid)) return { ok: true }
    r.seen.add(uuid)
    if (typeof body.retry === 'string') r.outbox = r.outbox.filter(o => !(o.uuid === body.retry && o.state === 'failed'))
    const local = command?.name === 'context' || command?.name === 'usage'
    const entry = { uuid, text, sent: content, to: target, at: Date.now(), state: 'opening', ...(local && { local }) }
    r.outbox.push(entry)
    trimOutbox(r)
    // one after another, so that they arrive in the order they were sent
    r.chain = r.chain.then(() => deliver(r, entry, content, unswitched)).catch(error => {
      if (entry.state === 'opening') Object.assign(entry, { state: 'failed', reason: error instanceof Refused ? error.message : WHY.start })
    }).finally(() => changed(r))
    changed(r)
    return { ok: true }
  }

  async function setModel(id, body) {
    const { r } = await usable(id)
    const wanted = str(body?.model)
    if (!wanted) throw new Refused('沒有指定模型', 400)
    await acquire(r)
    try { await stillOurs(r) } catch (error) { changed(r); throw error }
    const found = r.models.find(m => m.value === wanted || m.name.toLowerCase() === wanted.toLowerCase())
    if (!found) throw new Refused('沒有這個模型', 400)
    const response = await request(r.proc, { subtype: 'set_model', model: found.value }, 30000)
    if (response?.subtype !== 'success') throw new Refused('沒有換成功')
    r.model = found.value
    note(r, 'line', `換成 ${found.name}`)
    changed(r)
    return { ok: true }
  }

  const models = r => r.models?.map(({ value, name }) => ({ value, name })) ?? null

  // the only place anything is allowed
  function answer(id, body) {
    const r = records.get(id), at = r?.cards.findIndex(c => c.id === body?.card) ?? -1
    if (at < 0) throw new Refused('這個要求已經不需要處理')
    const card = r.cards[at]
    if (body.allow === true && card.blocked) throw new Refused(card.blocked)
    // two presses in a row: the second was on a card that had just moved under the pointer
    if (body.allow === true && Date.now() - r.replied < ALLOW_GAP) throw new Refused('按得太快，沒有送出；看清楚後再按一次')
    let response, said
    if (card.kind === 'ask') {
      const answers = body.allow === true ? answersFor(card.questions, body.answers) : null
      if (!answers) throw new Refused('還有問題沒有回答', 400)
      response = { behavior: 'allow', updatedInput: { ...card.input, answers } }
      said = `你回答了：${Object.values(answers).join('；')}`
    } else if (body.allow === true) {
      if (card.exitsPlan) r.planAllowed = true
      response = { behavior: 'allow', updatedInput: card.input }
      said = `你允許了：${card.said ?? card.title}`
    } else if (body.allow === false) {
      const extra = str(body.note).trim().slice(0, 4000)
      response = { behavior: 'deny', message: extra ? `使用者沒有允許。使用者說：${extra}` : '使用者沒有允許。' }
      said = `你沒有允許：${card.said ?? card.title}`
    } else throw new Refused('回覆的格式不對', 400)
    if (!respond(r.proc, card.request, response)) throw new Refused('送出失敗，session 正在結束')
    r.replied = Date.now()
    r.cards.splice(at, 1)
    note(r, 'done', clip(reveal(said).text, 300))
    changed(r)
    return { ok: true }
  }

  async function interrupt(id) {
    const r = records.get(id)
    if (!r?.proc?.ready || r.proc.ending) throw new Refused('目前沒有在工作')
    const p = r.proc
    withdraw(r, '使用者中斷了。')
    const response = await request(p, { subtype: 'interrupt' }, 30000)
    if (response?.subtype !== 'success') throw new Refused('中斷沒有成功')
    changed(r)
    return { ok: true }
  }

  // another window opened a session we hold: give it up when this turn is over
  async function poll() {
    for (const r of records.values()) {
      if (!r.proc?.ready || r.proc.ending || r.leaving) continue
      let found = false
      try { found = await others(r.id) } catch {}
      if (!found) continue
      handOver(r)
      changed(r)
    }
  }

  return {
    send, setModel, setMode, answer, interrupt, poll,
    // waits until a message has been handed over; the reason when it could not be
    async delivered(id, uuid) {
      const r = records.get(id)
      if (!r) return ''
      await r.chain
      const m = r.outbox.find(o => o.uuid === uuid)
      return m?.state === 'failed' ? m.reason : ''
    },
    // calls back once: '' when the message's turn is over, else why it did not go through
    watch(id, uuid, told) {
      const r = records.get(id)
      if (!r) return
      r.watched.set(uuid, told)
      tell(r)
    },
    // what the list shows for a session: null when it says nothing
    status(id) {
      const r = records.get(id)
      if (!r) return null
      if (r.cards.length) return 'waiting'
      if (held(r)) return busy(r) ? 'busy' : 'idle'
      return Date.now() - r.released < 5000 ? 'ended' : null
    },
    view(id) {
      const s = session(id), r = records.get(id)
      if (!s) return null
      const reason = cannot(s, r)
      const phase = !r || (!r.proc && !r.starting) ? 'closed' : r.starting || !r.proc.ready ? 'opening' : r.proc.ending ? 'closing'
        : r.cards.length ? 'waiting' : busy(r) || r.tasks ? 'busy' : 'idle'
      return { id, can: !reason, reason, elsewhere: reason === WHY.elsewhere, held: held(r), phase, waitingElsewhere: !held(r) && s.status === 'waiting',
        outbox: (r?.outbox ?? []).map(({ sent, ...o }) => ({ ...o, sent: sent === o.text ? undefined : sent })),
        cards: (r?.cards ?? []).map(({ input, request: _, exitsPlan: __, ...card }) => card),
        notes: r?.notes ?? [], commands: r?.commands ?? cached(folderKey(s.folder)), models: r ? models(r) : null, model: r ? modelOf(r) : '', tasks: r?.tasks ?? 0, ...modeState(id, r) }
    },
    live: id => records.get(id)?.live ?? null,
    windows(n) {
      windows = n
      clearTimeout(awayTimer)
      awayTimer = null
      if (n) away = false
      if (n || closed) return
      // nobody has been there to answer for a long time: not allowed, and stop
      awayTimer = setTimeout(() => {
        away = true
        for (const r of records.values()) {
          if (!r.cards.length) continue
          withdraw(r, '很久沒有人回覆，沒有允許。')
          changed(r)
        }
      }, noWindowMs)
    },
    active: () => [...records.values()].some(active),
    // for restoring files: is this one at work, and is that process ours
    working: id => { const r = records.get(id); return !!r && (active(r) || busy(r)) }, // a message on its way counts
    engaged: () => [...records.values()].filter(r => r.proc || r.starting || busy(r)).map(r => r.id),
    owns: pid => own.has(pid),
    holds: () => [...records.values()].filter(r => r.proc).map(r => r.id),
    // for updating in place: nothing new is accepted while the idle ones are ended
    freeze() { frozen = true },
    thaw() { frozen = false },
    closeAll: () => Promise.all([...records.values()].map(r => release(r))),
    // the program is going: nothing pending is allowed
    close() {
      closed = true
      clearTimeout(awayTimer)
      for (const r of records.values()) {
        clearTimeout(r.idle)
        if (!r.proc) continue
        const p = r.proc
        release(r)
        clearTimeout(p.timer)
        if (busy(r)) kill(p)
      }
    },
  }
}
