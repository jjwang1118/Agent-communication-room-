// Folding of a long action log: turns, runs of thinking and tools, and their summaries.
// Pure functions over the steps of one agent, so the subagent view can use them too.

const PROCESS = new Set(['think', 'tool'])
const CATEGORIES = [
  { names: ['Read'], word: n => `讀取 ${n} 個檔案`, files: true },
  { names: ['Edit', 'Write', 'NotebookEdit'], word: n => `修改 ${n} 個檔案`, files: true },
  { names: ['Grep', 'Glob', 'WebSearch', 'WebFetch'], word: n => `搜尋 ${n} 次` },
  { names: ['Bash', 'PowerShell'], word: n => `執行 ${n} 個指令` },
  { names: ['Agent', 'Task'], word: n => `派出 ${n} 個 subagent` },
  { names: ['SendMessage'], word: n => `傳出 ${n} 則訊息` },
]
const SHOWN = 3

// A turn starts at each message of yours. Steps before the first one make a turn without it.
export function groupTurns(steps) {
  const turns = []
  for (const step of steps) {
    if (step.k === 'you' || !turns.length) turns.push({ key: step.k === 'you' ? step.i : 'head', you: step.k === 'you' ? step : null, steps: [] })
    if (step.k !== 'you') turns.at(-1).steps.push(step)
  }
  // the session itself begins here without a message of yours: nothing to give a title to
  if (turns[0] && !turns[0].you && turns[0].steps[0].i === 0) turns[0].untitled = true
  return turns
}

export const isRunning = (step, live) => step.k === 'tool' && !step.res && live

// "讀取 3 個檔案、執行 4 個指令", at most three kinds and then the rest
export function summarize(tools) {
  const counts = CATEGORIES.map(() => new Set())
  let other = 0
  for (const step of tools) {
    const at = CATEGORIES.findIndex(c => c.names.includes(step.name))
    if (at < 0) other++
    else counts[at].add(CATEGORIES[at].files ? step.f ?? step.args?.file ?? `#${step.i}` : step.i)
  }
  const words = []
  counts.forEach((set, at) => {
    if (!set.size) return
    if (words.length < SHOWN) words.push(CATEGORIES[at].word(set.size))
    else other += set.size
  })
  if (other) words.push(`其他 ${other} 個動作`)
  return words.join('、') || '思考'
}

const startOf = step => step.k === 'think' ? step.t - (step.ms || 0) : step.t
const endOf = step => step.end ?? step.t

// wall time from the first of these steps to the last
export function elapsed(steps) {
  let from = Infinity, to = 0
  for (const step of steps) {
    from = Math.min(from, startOf(step))
    to = Math.max(to, endOf(step))
  }
  return Math.max(0, to - from) || 0
}

// What one run of thinking and tools shows: plain rows, or one summary line with what is still running.
export function foldRun(run, live, isRunOpen, push) {
  const row = step => push({ type: 'step', key: `s${step.i}`, step })
  const tools = run.filter(s => s.k === 'tool')
  if (!tools.length && run.length === 1) return row(run[0])
  if (tools.length === 1) return row(tools[0])
  const running = tools.filter(s => isRunning(s, live)), finished = tools.filter(s => !isRunning(s, live))
  if (tools.length && finished.length < 2) return tools.forEach(row)
  const counted = run.filter(s => !isRunning(s, live)), open = isRunOpen(run)
  push({
    type: 'run', key: `r${run[0].i}`, open, steps: run, words: summarize(finished), ms: elapsed(counted),
    failed: finished.filter(s => s.res?.k === 'fail').length,
  })
  if (open) run.forEach(step => push({ type: 'step', key: `s${step.i}`, step, inner: true }))
  else running.forEach(row)
}

// What a closed turn says it came to; null while it is still going.
// `next` is the turn after it: when you cut in while it was busy, the answer comes there
export function turnResult(turn, busy, live, next) {
  const cutIn = !!next?.you?.queued
  if (busy || (!cutIn && turn.steps.some(s => isRunning(s, live)))) return null
  const last = turn.steps.findLast(s => s.k === 'reply' || s.k === 'stop')
  if (!last) return { text: cutIn ? '回覆在下一則' : '沒有回覆' }
  return last.k === 'stop' ? { text: '你中斷了' } : { reply: last }
}

export function turnSpan(turn) {
  const first = turn.you ?? turn.steps[0]
  let to = first.t
  for (const step of turn.steps) to = Math.max(to, endOf(step))
  return { from: turn.you ? first.t : startOf(first), to }
}

// The flat list of lines to show. Nothing is made for what is folded away.
export function buildEntries(turns, { live = false, isOpen, isRunOpen, isKept = () => false, flat = false }) {
  const entries = [], push = entry => entries.push(entry)
  turns.forEach((turn, at) => {
    const latest = at === turns.length - 1, open = turn.untitled || flat || isOpen(turn)
    if (!turn.untitled && !flat) push({ type: 'head', key: `h${turn.key}`, turn, open, latest, first: at === 0, result: open ? null : turnResult(turn, latest && live, live, turns[at + 1]) })
    if (!open) {
      for (const step of turn.steps) if (isRunning(step, live) || isKept(step)) push({ type: 'step', key: `s${step.i}`, step })
      return
    }
    if (turn.you) push({ type: 'msg', key: `m${turn.you.i}`, step: turn.you })
    let run = []
    const flush = () => { if (run.length) foldRun(run, live, isRunOpen, push); run = [] }
    for (const step of turn.steps) {
      if (PROCESS.has(step.k)) { run.push(step); continue }
      flush()
      if (step.k === 'reply' || step.k === 'peer') push({ type: 'msg', key: `m${step.i}`, step })
      else push({ type: 'step', key: `s${step.i}`, step })
    }
    flush()
    push({ type: 'foot', key: `f${turn.key}`, turn, latest })
  })
  return entries
}

const two = n => String(n).padStart(2, '0')
export function clockLabel(time, now) {
  const at = new Date(time), today = new Date(now), clock = `${two(at.getHours())}:${two(at.getMinutes())}`
  const days = Math.round((new Date(today.getFullYear(), today.getMonth(), today.getDate()) - new Date(at.getFullYear(), at.getMonth(), at.getDate())) / 864e5)
  return days <= 0 ? clock : days === 1 ? `昨天 ${clock}` : `${at.getMonth() + 1}/${at.getDate()} ${clock}`
}
