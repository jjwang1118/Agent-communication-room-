// Turns one agent's jsonl (main session or subagent) into steps, and keeps reading what is appended.
// Read only. Tool results are reduced to a few numbers; their content is never kept
// (step-detail.mjs reads it again from the file when a step is opened).
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { imageData, mentioned } from './images.mjs'
import { dropReminders, eachLine, isSkipped } from './sessions.mjs'
import { findDetail } from './step-detail.mjs'

export const KEEP = 2000, PAGE = 200, TURNS = 10, PAGE_MAX = 1000
export const MESSAGE_MAX = 4000, FULL_MAX = 200000
const TEXT_MAX = 300, ARGS_MAX = 500

const has = (line, needle) => line.includes(needle)
const USER = Buffer.from('"type":"user"'), ASSISTANT = Buffer.from('"type":"assistant"'), STARTED = Buffer.from('"type":"call-started"')
const QUEUE = Buffer.from('"type":"queue-operation"'), ATTACHMENT = Buffer.from('"type":"attachment"'), SYSTEM = Buffer.from('"type":"system"')
const NOTICE = Buffer.from('<task-notification'), QUEUED = Buffer.from('"queued_command"')
const COMPACT = Buffer.from('"compact_boundary"'), LOCAL = Buffer.from('"local_command"')

// cheap test before parsing: most large rows are of no use here
const wanted = line => !isSkipped(line) && (has(line, USER) || has(line, ASSISTANT) || has(line, STARTED)
  || (has(line, QUEUE) && has(line, NOTICE)) || (has(line, ATTACHMENT) && has(line, QUEUED))
  || (has(line, SYSTEM) && (has(line, COMPACT) || has(line, LOCAL))))

const str = value => typeof value === 'string' ? value : ''
const clip = (value, max = TEXT_MAX) => {
  const clean = str(value).replace(/\s+/g, ' ').trim()
  if (clean.length <= max) return clean
  const chars = [...clean.slice(0, max * 2 + 2)]
  return chars.length > max ? chars.slice(0, max).join('') + '…' : clean
}
// does not split a surrogate pair
const cutAt = (s, max) => s.charCodeAt(max - 1) >= 0xd800 && s.charCodeAt(max - 1) <= 0xdbff ? max - 1 : max

// A message keeps its lines. The log gets up to MESSAGE_MAX, cut at a line end;
// when that is not all of it, the longer copy stays here until asked for.
function message(value) {
  const all = str(value).replace(/\r\n?/g, '\n').replace(/^(?:[ \t]*\n)+/, '').trimEnd()
  if (all.length <= MESSAGE_MAX) return { text: all }
  let end = all.lastIndexOf('\n', MESSAGE_MAX)
  // cutting at a line end far back would drop most of it
  if (end < MESSAGE_MAX / 2) end = cutAt(all, MESSAGE_MAX)
  const over = all.length > FULL_MAX
  // a plain slice would keep the whole original alive
  const full = over ? Buffer.from(all.slice(0, cutAt(all, FULL_MAX)), 'utf16le').toString('utf16le') : all
  return { text: full.slice(0, end).trimEnd(), cut: true, full, ...(over && { over }) }
}

// removes the indentation that every line shares
function dedent(value) {
  const lines = value.split('\n')
  let width = Infinity
  for (const l of lines) if (l.trim()) width = Math.min(width, l.length - l.trimStart().length)
  return width > 0 && width < Infinity ? lines.map(l => l.slice(width)).join('\n') : value
}

const textOf = content => typeof content === 'string' ? content
  : Array.isArray(content) ? content.filter(b => b?.type === 'text').map(b => str(b.text)).join('\n') : ''
// plain searches: a lazy pattern gets slow on many unclosed tags
const tag = (text, name) => {
  const open = `<${name}>`, from = text.indexOf(open)
  const to = from < 0 ? -1 : text.indexOf(`</${name}>`, from + open.length)
  return to < 0 ? '' : text.slice(from + open.length, to).trim()
}

// only what the plain wording and the hover text need
export function toolArgs(name, input = {}) {
  const args = {}
  const put = (key, value) => { if (str(value)) args[key] = value }
  const file = value => str(value).split(/[\\/]/).filter(Boolean).pop() ?? ''
  if (['Read', 'Edit', 'Write', 'NotebookEdit'].includes(name)) put('file', file(input.file_path ?? input.notebook_path))
  else if (name === 'Grep' || name === 'Glob') put('pattern', input.pattern)
  else if (name === 'Bash' || name === 'PowerShell') {
    put('command', str(input.command).trim().split(/\r?\n/)[0])
    put('description', input.description)
  } else if (name === 'Agent' || name === 'Task') put('description', input.description)
  else if (name === 'SendMessage') put('to', input.to ?? input.recipient)
  else if (name === 'WebFetch') { try { put('domain', new URL(input.url).hostname) } catch {} }
  else if (name === 'WebSearch') put('query', input.query)
  else if (name === 'Skill') put('skill', input.skill)
  let left = ARGS_MAX
  for (const key of Object.keys(args)) {
    args[key] = args[key].slice(0, left)
    left -= args[key].length
  }
  return args
}

// what an end notice says instead of a report that was handed back as a message
const HANDED = "This agent's report was delivered to you as a message"
const DENIED = ['user-rejected', 'automode-blocked', 'permission-rule']
const count = value => Number.isFinite(value) ? value : null

export function toolResult(name, block, row) {
  const out = row.toolUseResult, denial = row.toolDenialKind
  if (denial === 'interrupted' || out?.interrupted === true) return { k: 'int' }
  if (DENIED.includes(denial)) return { k: 'denied' }
  if (block.is_error) {
    const said = textOf(block.content) || str(block.content)
    if (said.startsWith('[Request interrupted')) return { k: 'int' }
    if (said.startsWith("The user doesn't want to")) return { k: 'denied' }
    return { k: 'fail' }
  }
  if (name === 'Read') {
    const n = count(out?.file?.numLines)
    if (n !== null) return { k: 'lines', n }
  } else if (name === 'Edit' || name === 'Write') {
    if (Array.isArray(out?.structuredPatch)) {
      let a = 0, d = 0
      for (const hunk of out.structuredPatch) for (const l of hunk?.lines ?? []) {
        if (l[0] === '+') a++
        else if (l[0] === '-') d++
      }
      // a new file has no patch; its content is all added
      if (out.type === 'create' && typeof out.content === 'string') a = out.content.replace(/\n$/, '').split('\n').length
      if (a || d) return { k: 'diff', a, d }
    }
  } else if (name === 'Grep' || name === 'Glob') {
    const n = count(out?.mode === 'content' ? out.numLines : out?.mode === 'count' ? out.numMatches : out?.numFiles)
    if (n !== null) return { k: 'hits', n }
  }
  return { k: 'ok' }
}

// Adds [a, b] to a sorted list of separate intervals.
function addSpan(spans, a, b) {
  if (!(b > a)) return
  let i = spans.length
  while (i && spans[i - 1][1] >= a) i--
  let j = i
  while (j < spans.length && spans[j][0] <= b) j++
  if (j > i) { a = Math.min(a, spans[i][0]); b = Math.max(b, spans[j - 1][1]) }
  spans.splice(i, j - i, [a, b])
}

// what SendMessage wraps around a follow-up to a subagent; only the message itself is shown
const COORDINATOR = [/^\s*The coordinator sent a message while you were working:\n/, /\n\nAddress this before completing your current task\.\s*$/]

// `parent` is the agent that dispatched this subagent, when that is another subagent
export function createParser({ subagent = false, keep = KEEP, parent = '', onYou } = {}) {
  const steps = []
  const open = new Map() // tool_use id -> running step
  const tools = new Set(), rows = new Set()
  const notices = new Map() // the text of an end notice, hashed -> whose it is and whether it has been delivered
  const started = new Map() // tool_use id -> call-started time
  const files = new Map() // full path -> number, so the page can count files without seeing paths
  const labels = new Map() // tool_use id or agent id -> description
  let seq = 0, rev = 0, trimmed = 0, lastTime = 0, lastCommand = { text: '', time: 0 }
  let turn = { start: 0, think: 0, spans: [], last: 0 }
  let followUp = { text: '', time: 0 }
  let uuid = '', record = '' // of the row being read: the one a message was sent with, and its own

  function add(k, time, extra) {
    const step = { i: seq++, k, t: time, ...extra, rev: ++rev }
    steps.push(step)
    if (steps.length > keep) trimmed = Math.max(trimmed, steps.shift().rev)
    turn.start ||= time
    turn.last = Math.max(turn.last, time)
    return step
  }
  // a subagent waiting for its own subagent is not using a tool
  const waits = step => subagent && !!step.foreground
  function finish(id, end, res) {
    const step = open.get(id)
    if (!step) return
    open.delete(id)
    step.res = res
    if (end !== null) {
      step.end = Math.max(end, step.t)
      if (!waits(step)) addSpan(turn.spans, Math.max(step.t, turn.start), step.end)
      turn.last = Math.max(turn.last, step.end)
    }
    step.rev = ++rev
  }
  const closeOpen = (k, time) => { for (const id of [...open.keys()]) finish(id, k === 'int' ? time : null, { k }) }

  // a queued message arrives in the middle of a turn, so running tools keep running
  // `uuid` is the one the message was sent with, when the file has it
  // `pics`: how many pictures the row carries
  function userMessage(text, time, queued, pics = 0) {
    if (!queued) closeOpen('none')
    turn = { start: time, think: 0, spans: [], last: time }
    // without the row's own id they cannot be found again
    const shown = record ? pics : 0, said = !text && pics && !shown ? '（圖片）' : text
    onYou?.(message(said).text || '（圖片）')
    add('you', time, { ...message(said), ...(queued && { queued: true }), ...(uuid && { u: uuid }),
      ...(shown && { img: Array.from({ length: shown }, () => ({})), row: record }) })
  }

  function typed(raw, time, queued, human, pics = 0) {
    let text = dropReminders(raw).replace(/<\/?pasted_content[^<>]*>/g, ' ').trim()
    const command = tag(text, 'command-name')
    if (command && text.startsWith('<command-')) {
      text = `/${command.replace(/^\//, '')} ${tag(text, 'command-args')}`.trim()
      if (text === lastCommand.text && Math.abs(time - lastCommand.time) < 2000) return // the same command, written twice
      lastCommand = { text, time }
    } else if (!human && /^(<(local-command|command|bash|ide|user-memory|system)[-_][a-z_-]*[\s>]|Caveat: The messages below)/.test(text)) return // injected blocks
    if (text || pics) userMessage(text, time, queued, pics)
  }

  // the main agent (or the parent) gives a subagent something more to do: a new turn starts
  function told(content, time) {
    const text = COORDINATOR.reduce((s, part) => s.replace(part, ''), dropReminders(content)).trim()
    if (!text || (text === followUp.text && Math.abs(time - followUp.time) < 5000)) return
    followUp = { text, time }
    userMessage(text, time, open.size > 0)
  }
  const fromAbove = origin => origin?.kind === 'coordinator' || (!!parent && origin?.kind === 'peer' && origin.from === parent && !origin.handback)

  // One run of a subagent can report in three places: the message it hands back ('peer'), the end notice
  // ('done') and the result of a call that waited for it (`back`). Whichever comes later adds nothing
  // when its words are already there; `old` marks the runs before it was called back.
  const bare = step => (step.full ?? step.text ?? '').replace(/\s+/g, '')
  const reports = s => !s.dup && !s.old && (s.k === 'peer' || s.k === 'done' || !!s.back)
  function hide(step) {
    if (step.k === 'tool') delete step.back
    else step.dup = true
    step.rev = ++rev
  }
  const bad = step => ['failed', 'killed'].includes(step.status ?? step.back)
  function settle(step) {
    if (!step.a) return
    const words = bare(step), ending = step.k !== 'peer'
    for (const other of steps) {
      if (other === step || other.a !== step.a || !reports(other)) continue
      const ends = other.k !== 'peer'
      // failing after a report is news of its own
      if (bad(step) !== bad(other)) continue
      // a call that failed and the notice of it are one failure, however each words it
      if (bad(step) && ending && ends && (step.k === 'tool' || other.k === 'tool') && (bare(other) || !words)) return hide(step)
      // the same words from another source, or a second end with nothing to say
      if ((words && bare(other) === words && (ending || ends)) || (ending && ends && !words)) return hide(step)
      if (ending && ends && !bare(other)) hide(other)
    }
  }
  const calledBack = id => { for (const s of steps) if (s.a === id) s.old = true }
  const agentId = value => /^[\w-]{1,80}$/.test(str(value)) ? value : ''

  function peer(origin, content, time) {
    const from = str(origin?.from)
    const name = labels.get(from) || str(origin?.name) || (/^a[0-9a-f]{12,}$/i.test(from) ? 'subagent' : from) || '另一個 session'
    const said = str(origin?.handbackReportText) || str(origin?.body) || tag(content, 'agent-message') || content
    // a report comes wrapped in a notice meant for the model; people only need the report
    const lines = said.replace(/\r\n?/g, '\n'), wrapped = lines.trimStart().startsWith('[Subagent hand-back]')
    const report = wrapped || origin?.handback === true || !!str(origin?.handbackReportText)
    const body = wrapped ? lines.replace(/^[\s\S]*?The report follows:[ \t]*\n?/, '') : lines
    // only an id: `from` can be just a name
    const a = agentId(origin?.senderTaskId) || (labels.has(from) || /^a[0-9a-f]{12,}$/i.test(from) ? agentId(from) : '')
    settle(add('peer', time, { name: clip(name, 80), ...(a && { a }), ...(report && { report }), ...message(dedent(body.replace(/^(?:[ \t]*\n)+/, ''))) }))
  }

  const ENDED = { completed: 'completed', failed: 'failed', killed: 'killed', stopped: 'killed' }
  // One notice is written several times, word for word (queued, delivered, taken off the queue); the
  // next end of the same subagent differs, in its call id and usage if not in its report.
  function notice(text, time, delivered) {
    const task = tag(text, 'task-id'), status = ENDED[tag(text, 'status')]
    if (!task || !status) return
    const key = crypto.createHash('sha1').update(text.trim()).digest('base64')
    const seen = notices.get(key)
    if (seen) return void (seen.delivered ||= delivered)
    notices.set(key, { task, delivered })
    const name = labels.get(tag(text, 'tool-use-id')) || labels.get(task) || tag(text, 'summary').match(/"([^"]+)"/)?.[1] || 'subagent'
    const a = agentId(task)
    // a call that failed names no agent in its result; the notice says which call was whose
    const call = steps.find(s => s.id === tag(text, 'tool-use-id') && (s.name === 'Agent' || s.name === 'Task'))
    if (call && a && !call.a) {
      call.a = a
      call.rev = ++rev
      if (call.back) settle(call)
    }
    // the report stays here until the chat asks for it: updates carry no result
    const from = text.indexOf('<result>'), to = text.lastIndexOf('</result>')
    const result = from < 0 || to < from ? '' : text.slice(from + 8, to)
    // a report that was handed back arrives as a message; the notification only says so
    const handed = result.trimStart().startsWith(HANDED)
    const said = handed ? null : message(dedent(result.replace(/^(?:[ \t]*\r?\n)+/, '')))
    const step = add('done', time, { name: clip(name, 80), status, ...(a && { a }), ...(handed && { handed }),
      ...(said?.text && { said: true, full: said.full ?? said.text, ...(said.over && { over: true }) }) })
    settle(step)
  }

  function assistant(row, time) {
    const content = Array.isArray(row.message?.content) ? row.message.content : []
    let thought = false
    for (const block of content) {
      if (block?.type === 'thinking' || block?.type === 'redacted_thinking') {
        if (thought) continue
        thought = true
        const ms = Number(row.thinkingDurationMs) || 0
        add('think', time, { ms })
        turn.think += ms
      } else if (block?.type === 'text') {
        if (row.message.model === '<synthetic>' && !row.isApiErrorMessage) continue
        const said = message(block.text)
        if (said.text) add('reply', time, { ...said, ...mentioned(block.text, row.cwd) })
      } else if (block?.type === 'tool_use' && typeof block.id === 'string' && !tools.has(block.id)) {
        tools.add(block.id)
        const name = str(block.name), input = block.input ?? {}
        // what a subagent hands back reads as its reply, not as an action
        if (subagent && name === 'SubagentHandback') {
          const said = message(input.message)
          if (said.text) add('reply', time, { ...said, report: true, ...mentioned(input.message, row.cwd) })
          continue
        }
        if (str(input.description)) labels.set(block.id, input.description)
        const extra = { id: block.id, name, args: toolArgs(name, input) }
        if ((name === 'Agent' || name === 'Task') && !input.run_in_background) extra.foreground = true
        const target = str(input.file_path ?? input.notebook_path)
        if (extra.args.file && target) {
          if (!files.has(target)) files.set(target, files.size + 1)
          extra.f = files.get(target)
        }
        open.set(block.id, add('tool', started.get(block.id) ?? time, extra))
        started.delete(block.id)
      }
    }
  }

  function user(row, time) {
    const content = row.message?.content
    const results = Array.isArray(content) ? content.filter(b => b?.type === 'tool_result') : []
    for (const block of results) {
      const step = open.get(block.tool_use_id)
      if (!step) continue
      const agent = row.toolUseResult?.agentId, resumed = row.toolUseResult?.resumedAgentId
      // sent back to work: it can finish once more
      if (typeof resumed === 'string') {
        // the end it had been told of may come again in the same words; a copy still on its way may not
        for (const [key, seen] of notices) if (seen.task === resumed && seen.delivered) notices.delete(key)
        calledBack(resumed)
      }
      if (typeof agent === 'string' && labels.has(block.tool_use_id)) labels.set(agent, labels.get(block.tool_use_id))
      const res = toolResult(step.name, block, row)
      finish(block.tool_use_id, time, res)
      if (step.name === 'SendMessage' && agentId(resumed)) step.a = resumed
      if (step.name !== 'Agent' && step.name !== 'Task') continue
      // another call of the same subagent: what it reported before this belongs to an earlier run
      if (agentId(agent)) for (const s of steps) if (s !== step && s.a === agent && s.t < step.t) s.old = true
      if (agentId(agent)) step.a = agent
      // a call that waited for its subagent: the result is the report, unless it was handed back as a message
      const back = row.toolUseResult?.status === 'completed' && step.a ? 'completed'
        : block.is_error && step.foreground && res.k !== 'denied' ? (res.k === 'int' ? 'killed' : 'failed') : ''
      if (!back) continue
      // kept here only to be compared; the page asks for it
      const out = row.toolUseResult?.content
      const report = message(textOf(out) || textOf(block.content) || str(block.content))
      if (report.text.startsWith(HANDED)) continue
      Object.assign(step, { back, full: report.full ?? report.text })
      settle(step)
    }
    if (results.length) return
    const text = textOf(content).trim(), kind = row.origin?.kind
    if (kind === 'task-notification' || text.startsWith('<task-notification')) return notice(text, time, true)
    if (subagent && fromAbove(row.origin)) return told(text, time)
    if (kind === 'peer' || kind === 'coordinator') return peer(row.origin, text, time)
    if (row.isMeta || row.isCompactSummary || (kind && kind !== 'human')) return
    if (text.startsWith('[Request interrupted')) {
      closeOpen('int', time)
      return void add('stop', time, {})
    }
    const pics = imageData(content).length
    if (!dropReminders(text).trim() && Array.isArray(content) && content.some(b => b?.type === 'image')) return userMessage(pics ? '' : '（圖片）', time, false, pics)
    typed(text, time, false, kind === 'human', pics)
  }

  // a message typed or sent while the agent was busy only shows up as this kind of attachment
  function queued(row, time) {
    const a = row.attachment
    if (a?.type !== 'queued_command') return
    const text = textOf(a.prompt).trim(), kind = a.origin?.kind
    if (a.commandMode === 'task-notification' || text.startsWith('<task-notification')) notice(text, time, true)
    else if (subagent && fromAbove(a.origin)) told(text, time)
    else if (kind === 'peer' || kind === 'coordinator') peer(a.origin, text, time)
    // newer versions of Claude Code leave out where it came from when you typed it
    else if (!a.isMeta && (kind === 'human' || (!kind && a.commandMode === 'prompt'))) typed(text, time, true, kind === 'human', imageData(a.prompt).length)
  }

  function take(line) {
    if (!wanted(line)) return
    let row
    try { row = JSON.parse(line.toString('utf8')) } catch { return }
    if (!row || typeof row !== 'object' || (row.isSidechain && !subagent)) return
    if (typeof row.uuid === 'string') {
      if (rows.has(row.uuid)) return
      rows.add(row.uuid)
    }
    const time = Date.parse(row.timestamp) || lastTime
    uuid = str(row.type === 'attachment' ? row.attachment?.source_uuid : row.uuid)
    record = str(row.uuid)
    try {
      if (row.type === 'call-started') {
        const step = open.get(row.toolUseId)
        if (step) { step.t = time; step.rev = ++rev }
        else if (!tools.has(row.toolUseId)) started.set(row.toolUseId, time)
        return
      }
      if (row.type === 'assistant') assistant(row, time)
      else if (row.type === 'user') user(row, time)
      else if (row.type === 'attachment') queued(row, time)
      else if (row.type === 'queue-operation') { if (str(row.content).startsWith('<task-notification')) notice(row.content, time, false) }
      else if (row.type === 'system' && row.subtype === 'compact_boundary') add('compact', time, {})
      else if (row.type === 'system' && row.subtype === 'local_command' && str(row.content).startsWith('<command-')) typed(row.content, time, false)
      else return
      lastTime = Math.max(lastTime, time)
    } catch {} // an unexpected shape: skip the row
  }

  // think and tool time since `since`, from the kept steps
  function sinceThen(since) {
    let think = 0
    const spans = []
    for (const s of steps) {
      if (s.k === 'think' && s.t >= since) think += s.ms
      else if (s.k === 'tool' && s.end > since && !waits(s)) addSpan(spans, Math.max(s.t, since), s.end)
    }
    return { start: since, think, spans, last: turn.last }
  }

  // what is going on now, and the times of the current turn (or since `since`, for a subagent's current run)
  function now(since) {
    const running = [...open.values()].sort((a, b) => a.t - b.t)
    const span = since ? sinceThen(since) : turn
    const working = running.find(s => !waits(s))
    const from = working ? Math.max(working.t, span.start) : null
    let closed = 0, before = 0
    for (const [a, b] of span.spans) {
      closed += b - a
      if (from !== null) before += Math.max(0, Math.min(b, from) - a)
    }
    const last = running.at(-1)
    return {
      start: span.start, last: span.last, think: span.think, closed, before, from, event: lastTime,
      running: running.length,
      agentsOnly: running.length > 0 && running.every(s => s.foreground),
      since: running[0]?.t ?? null,
      tool: last ? { name: last.name, args: last.args, t: last.t } : null,
    }
  }

  const wire = ({ rev, id, foreground, full, over, old, src, row, ...step }) => step

  // Where a page ending before steps[end] starts: the last TURNS turns or PAGE steps, whichever reaches
  // further back, completed to the start of that turn. When that would pass PAGE_MAX steps, it starts
  // with the next turn instead; only a turn longer than the limit is sent from its middle.
  function pageStart(end) {
    const floor = Math.max(0, end - PAGE_MAX)
    let turns = 0, tenth = 0
    for (let j = end - 1; j >= 0; j--) {
      if (steps[j].k === 'you' && ++turns === TURNS) { tenth = j; break }
    }
    const want = Math.min(tenth, Math.max(0, end - PAGE))
    let start = want
    while (start > floor && steps[start].k !== 'you') start--
    if (start >= floor && (start === 0 || steps[start].k === 'you')) return start
    for (let j = Math.max(want, floor); j < end; j++) if (steps[j].k === 'you') return j
    return floor
  }
  const page = end => steps.slice(pageStart(end), end).map(wire)
  const MESSAGES = new Set(['you', 'peer', 'reply'])

  return {
    take, now,
    get rev() { return rev },
    get lastKind() { const s = steps.at(-1); return s && (s.report ? 'report' : s.k) },
    get trimmed() { return trimmed }, // newest change that has been dropped
    get first() { return steps[0]?.i ?? 0 }, // oldest step still kept
    latest: n => n ? steps.slice(-n).map(wire) : page(steps.length),
    // step numbers have no gaps, so a number is also a position
    before: i => page(Math.max(0, Math.min(steps.length, i - (steps[0]?.i ?? 0)))),
    // the whole text of one message; null for any other step
    content(i) {
      const step = steps[i - (steps[0]?.i ?? 0)]
      return step && (MESSAGES.has(step.k) || step.said) ? { text: step.full ?? step.text, over: !!step.over } : null
    },
    // the call behind a tool step; null for any other step
    tool(i) {
      const step = steps[i - (steps[0]?.i ?? 0)]
      return step?.k === 'tool' ? { id: step.id } : null
    },
    // where the pictures of a step come from; null when it has none
    picture(i) {
      const step = steps[i - (steps[0]?.i ?? 0)]
      return step?.src ? { src: step.src } : step?.row ? { row: step.row } : step?.k === 'tool' ? { tool: step.id } : null
    },
    changed: after => steps.filter(s => s.rev > after).map(wire),
  }
}

let epochs = 0

// One transcript file being followed. `locate` returns { file } or null.
export function createReader(locate, options, create = createParser) {
  let parser, file = null, offset = 0, size = 0, loaded = false, failed = false, running = null
  const reset = () => { parser = create(options); offset = 0; size = 0; loaded = false; epoch = `${Date.now().toString(36)}-${++epochs}` }
  let epoch
  reset()

  async function read() {
    const found = locate()
    if (!found) return
    if (found.file !== file) { file = found.file; reset() }
    if (!file) { loaded = true; failed = false; return }
    let handle
    try {
      handle = await fsp.open(file, 'r')
      const stat = await handle.stat()
      if (stat.size < size) reset()
      else if (offset > 0) {
        const byte = Buffer.alloc(1)
        await handle.read(byte, 0, 1, offset - 1)
        if (byte[0] !== 10) reset() // rewritten
      }
      if (stat.size > offset) offset = await eachLine(handle, offset, stat.size, parser.take)
      size = stat.size
      loaded = true
      failed = false
    } catch {
      failed = true
      reset()
    } finally {
      await handle?.close()
    }
  }

  return {
    refresh: () => running ??= read().finally(() => { running = null }),
    get parser() { return parser },
    get epoch() { return epoch },
    get loaded() { return loaded },
    get failed() { return failed },
    get file() { return file && path.basename(file) },
    get path() { return file },
  }
}

// Serves the event streams and keeps the last few transcripts in memory.
export function createTranscripts(store, { headers, pollMs = 500, cache = 3 } = {}) {
  const readers = new Map() // session id -> { reader, clients }, most recently used last
  let timer = null, closed = false, scans = Promise.resolve()

  function entry(id) {
    let e = readers.get(id)
    if (e) readers.delete(id)
    else e = { reader: createReader(() => store.transcript(id)), clients: new Set() }
    readers.set(id, e)
    for (const [other, old] of readers) {
      if (readers.size <= cache) break
      if (other !== id && !old.clients.size) readers.delete(other)
    }
    return e
  }

  // sends one window what it does not have yet
  function update(reader, client) {
    const { res } = client, p = reader.parser
    if (reader.failed) {
      if (client.sent !== 'error') res.write(`data: ${JSON.stringify({ error: true })}\n\n`)
      client.sent = 'error'
      return
    }
    if (!reader.loaded) return
    const now = p.now(), key = `${reader.epoch}:${p.rev}:${JSON.stringify(now)}`
    if (client.sent === key) return
    const reset = client.epoch !== reader.epoch || client.rev < p.trimmed
    const message = { epoch: reader.epoch, reset, first: p.first, steps: reset ? p.latest() : p.changed(client.rev), now }
    client.sent = key
    client.epoch = reader.epoch
    client.rev = p.rev
    res.write(`id: ${reader.epoch}:${p.rev}\ndata: ${JSON.stringify(message)}\n\n`)
  }

  async function tick() {
    await Promise.all([...readers.values()].filter(e => e.clients.size).map(async e => {
      try {
        await e.reader.refresh()
        for (const client of e.clients) update(e.reader, client)
      } catch {}
    }))
    if (!closed) timer = setTimeout(tick, pollMs)
  }
  timer = setTimeout(tick, pollMs)

  const all = () => [...readers.values()].flatMap(e => [...e.clients])

  return {
    // `after` ("epoch:rev") lets a reconnecting window continue where it was
    stream(id, res, after) {
      const e = entry(id), [epoch, rev] = String(after ?? '').split(':')
      const client = { res, epoch, rev: Number(rev) || 0, sent: '' }
      res.writeHead(200, { ...headers, 'Content-Type': 'text/event-stream; charset=utf-8' })
      res.write('retry: 1000\n\n')
      e.clients.add(client)
      res.on('close', () => e.clients.delete(client))
      e.reader.refresh().then(() => { if (e.clients.has(client)) update(e.reader, client) }).catch(() => {})
    },
    // older steps for "load earlier"; null when the window's copy is out of date
    async earlier(id, before, epoch) {
      const { reader } = entry(id)
      await reader.refresh()
      if (reader.epoch !== epoch) return null
      return { epoch, first: reader.parser.first, steps: reader.parser.before(before) }
    },
    // one message in full; 'stale' when the window's copy is out of date
    async content(id, i, epoch) {
      const { reader } = entry(id)
      await reader.refresh()
      if (reader.epoch !== epoch) return 'stale'
      return reader.parser.content(i)
    },
    // where a step's pictures come from, and the file to look in
    async picture(id, i, epoch) {
      const { reader } = entry(id)
      await reader.refresh()
      if (reader.epoch !== epoch) return 'stale'
      const which = reader.parser.picture(i)
      return which && reader.path ? { which, file: reader.path } : null
    },
    // one step's input and result, scanned from the file one request at a time
    async detail(id, i, epoch) {
      const { reader } = entry(id)
      await reader.refresh()
      if (reader.epoch !== epoch) return 'stale'
      const tool = reader.parser.tool(i), file = reader.path
      if (!tool || !file) return null
      const scan = scans.then(() => findDetail(file, tool.id))
      scans = scan.catch(() => {})
      return scan
    },
    heartbeat: () => { for (const { res } of all()) res.write(': ping\n\n') },
    drop: () => { for (const { res } of all()) res.destroy() },
    cached: () => [...readers.keys()],
    close() {
      closed = true
      clearTimeout(timer)
      for (const { res } of all()) res.end()
    },
  }
}
