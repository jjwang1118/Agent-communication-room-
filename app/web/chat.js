// Turns the main agent's steps, and what the server says about a taken-over session, into the chat.
// Pure functions, also run by the tests.
import { modelName } from './subagent-pick.js'

export const relayText = (name, id, text) => `請用 SendMessage 把下面這段話原樣轉達給 subagent「${name.replace(/」/g, '')}」（agentId: ${id}），轉達後簡短回我一句：\n\n${text}`
const RELAY = /^請用 SendMessage 把下面這段話原樣轉達給 subagent「([^」]*)」（agentId: ([\w-]+)），轉達後簡短回我一句：\n\n?([\s\S]*)$/
export function parseRelay(text) {
  const found = RELAY.exec(text)
  return found ? { to: { name: found[1], id: found[2] }, text: found[3] } : null
}

const norm = text => String(text ?? '').replace(/\r\n?/g, '\n').trim()
const sameText = (step, sent) => step.cut ? norm(sent).startsWith(norm(step.text)) : norm(step.text) === norm(sent)

// which of the messages sent from here the transcript already holds: by uuid first, else by words and time
export function matchSent(steps, outbox) {
  const mine = steps.filter(s => s.k === 'you'), used = new Set(), found = new Map()
  for (const entry of outbox) {
    if (entry.state === 'failed') continue
    const step = mine.find(s => !used.has(s.i) && s.u === entry.uuid)
    if (step) { used.add(step.i); found.set(entry.uuid, step.i) }
  }
  for (const entry of outbox) {
    if (entry.state === 'failed' || entry.state === 'opening' || found.has(entry.uuid)) continue
    const step = mine.find(s => !used.has(s.i) && s.t >= entry.at - 5000 && sameText(s, entry.sent ?? entry.text))
    if (step) { used.add(step.i); found.set(entry.uuid, step.i) }
  }
  return found
}

// True once the transcript has the words that were arriving. A piece that was cut off, or that another
// has followed (`old`, its end may never have been sent), is there when the file has any part of it.
export const liveWritten = (steps, live) => !!live && steps.some(s => {
  // never what an earlier turn said, even in the same words
  if (s.k !== 'reply' || s.t < Math.max(live.t - 2000, live.since ?? 0)) return false
  if (sameText(s, live.text) || (live.done && s.t >= live.t)) return true
  // a part is only looked for before your next message
  if (!(live.stopped || live.old) || s.t < live.t || steps.some(y => y.k === 'you' && y.t > live.t && y.t <= s.t)) return false
  const written = norm(s.text), shown = norm(live.text)
  return written.startsWith(shown) || shown.startsWith(written)
})

// Puts a piece of the reply where it happened: before what was said or asked after it began. It takes
// the place of what its own turn said before, as only the newest words of a turn are listed.
function placeLive(items, live) {
  let at = items.findIndex(i => i.type === 'me' ? live.later?.includes(i.uuid ?? i.step.u) || i.t > live.t : i.t > live.t)
  if (at < 0) at = items.length
  let key = null
  for (let n = at - 1; n >= 0 && items[n].type !== 'me'; n--) {
    const item = items[n]
    if (item.type !== 'reply' || item.t < (live.since ?? 0)) continue
    key = item.key
    items.splice(n, 1)
    at--
    break
  }
  if (!key) {
    const last = items.slice(0, at).findLast(i => i.type === 'me')
    key = `r${last ? last.step?.i ?? 'live' : 'head'}`
    if (items.some(i => i.key === key)) key = `rlive${live.id}`
  }
  items.splice(at, 0, { type: 'reply', key, t: live.t, live })
}

const PROCESSING = new Set(['opening', 'sent', 'read', 'queued'])
const isDispatch = step => step.k === 'tool' && (step.name === 'Agent' || step.name === 'Task')
const isSend = step => step.k === 'tool' && step.name === 'SendMessage'

// the subagent meant: by id when there is one, else by a name only one of them has
function agentOf(names, id, name) {
  if (names.byId.has(id)) return names.byId.get(id)
  const same = names.agents.filter(a => a.name === name)
  return same.length === 1 ? same[0] : null
}

// something said between agents, as a bubble: `from` is who speaks, `need` what has to be fetched first
function said(step, names) {
  if (isDispatch(step)) {
    const name = step.args?.description || 'subagent'
    return { from: 'main', name, a: step.a ?? agentOf(names, null, name)?.id, who: `主 agent → ${name}`, need: { detail: '交代的內容' } }
  }
  if (isSend(step)) {
    const to = step.args?.to || '?', agent = agentOf(names, step.a ?? to, to), name = agent?.name ?? to
    // a name two of them share says nothing about which one
    const a = step.a ?? agent?.id ?? (names.agents.some(x => x.name === to) ? undefined : to)
    return { from: 'main', name, a, who: `主 agent → ${name}`, need: { detail: '內容' } }
  }
  if ((step.k !== 'peer' && step.k !== 'done') || step.dup) return null
  if (step.k === 'done') {
    // background commands end with the same notice; only subagents speak
    const ours = names.byId.has(step.a) || names.ids.has(step.a) || (!step.a && names.agents.some(a => a.name === step.name))
    if (!ours || (step.handed && step.status === 'completed')) return null
  }
  const entry = speaker(names, step.a, step.name)
  return step.k === 'peer' ? { ...entry, text: step.text }
    : { ...entry, status: step.status, need: step.said ? { content: true } : null }
}

function speaker(names, given, fallback) {
  // a name that was put where an id belongs says no more than the name
  const id = names.byId.has(given) || !names.agents.some(a => a.name === given) ? given : undefined
  const agent = agentOf(names, id, fallback), name = agent?.name ?? fallback, model = modelName(agent?.model)
  return { from: 'sub', name, a: id ?? agent?.id, who: model ? `${name}・${model}` : name }
}

// What happened, in order. A round ends at your next message, or where the agent was woken after replying.
function fromSteps(steps, names) {
  const out = []
  let round = 'head', reply = null, replyAt = 0, lastWork = ''
  // where it was said: what was sent to a subagent afterwards stays below it
  const flush = () => { if (reply) out.splice(replyAt, 0, { type: 'reply', key: `r${round}`, t: reply.t, step: reply, round }); reply = null }
  for (const step of steps) {
    const entry = said(step, names)
    if (step.k === 'you') {
      flush()
      round = step.i
      lastWork = ''
      const relay = parseRelay(step.text)
      out.push({ type: 'me', key: `m${step.i}`, t: step.t, step, text: relay?.text ?? step.text, to: relay?.to ?? null })
    } else if (step.k === 'peer' || step.k === 'done' || isDispatch(step) || isSend(step)) {
      if ((step.k === 'peer' || step.k === 'done') && lastWork === 'reply') { flush(); round = `a${step.i}`; lastWork = '' }
      if (entry) out.push({ type: 'entry', key: `e${step.i}`, t: step.t, step, ...entry })
      if (step.k === 'tool') lastWork = 'tool' // still working: what was said before is not the end
    } else if (step.k === 'reply') { reply = step; replyAt = out.length; lastWork = 'reply' }
    else if (step.k === 'stop') { flush(); out.push({ type: 'line', key: `s${step.i}`, t: step.t, text: '你中斷了' }) }
    else if (step.k === 'compact') out.push({ type: 'line', key: `s${step.i}`, t: step.t, text: '對話太長，已整理成摘要' })
    else if (step.k === 'tool' || step.k === 'think') lastWork = step.k
  }
  flush()
  // the report of a call that was waited for shows when it came in, not where it was sent out
  for (const step of steps.filter(s => isDispatch(s) && s.back).sort((a, b) => a.end - b.end)) {
    const t = step.end ?? step.t, at = out.findIndex(i => i.t > t)
    out.splice(at < 0 ? out.length : at, 0, { type: 'entry', key: `b${step.i}`, t, step,
      ...speaker(names, step.a, step.args?.description || 'subagent'), status: step.back,
      need: { detail: step.back === 'completed' ? '結果' : '失敗原因' } })
  }
  return out
}

const about = (item, filter) => item.type === 'entry' ? item.a === filter.id || (!item.a && item.name === filter.name)
  : item.type === 'me' ? item.to?.id === filter.id : false

const dayOf = t => { const d = new Date(t); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}` }
const dayWords = (t, now) => {
  const d = new Date(t), year = d.getFullYear() === new Date(now).getFullYear() ? '' : `${d.getFullYear()} 年 `
  return `${year}${d.getMonth() + 1} 月 ${d.getDate()} 日`
}

// `turns` is how many of your messages to go back; `more` says something older is not shown
export function chatItems({ steps = [], outbox = [], notes = [], lives = [], agents = [], filter = null, turns = 20, now = Date.now() }) {
  // ids of the subagents these steps dispatched, so they are known before the list is
  const names = { byId: new Map(agents.map(a => [a.id, a])), agents, ids: new Set() }
  for (const s of steps) if (isDispatch(s) && s.a) names.ids.add(s.a)

  const yours = steps.filter(s => s.k === 'you'), cut = yours.length > turns
  const from = cut ? steps.indexOf(yours.at(-turns)) : 0
  const shown = steps.slice(from)
  let items = fromSteps(shown, names)

  const matched = matchSent(steps, outbox), waiting = [], settled = []
  for (const entry of outbox) {
    if (matched.has(entry.uuid)) continue
    // finished, and the transcript has gone past it without holding it: it was recorded in another form
    if (entry.state === 'done' && !entry.local && shown.some(s => s.t > entry.at + 5000)) continue
    const item = { type: 'me', key: `o${entry.uuid}`, t: entry.at, text: entry.text, to: entry.to, uuid: entry.uuid,
      state: entry.state, reason: entry.reason, entry }
    // one that was answered before the file holds it stays in the order it was sent
    ;(PROCESSING.has(entry.state) || (entry.state === 'done' && !entry.local) ? waiting : settled).push(item)
  }
  for (const note of notes) {
    settled.push({ type: note.kind === 'result' ? 'result' : 'line', key: `n${note.id}`, t: note.t, text: note.text, bad: note.kind === 'error' })
  }
  const oldest = cut ? shown[0]?.t ?? 0 : 0
  for (const extra of settled.sort((a, b) => a.t - b.t)) {
    if (extra.t < oldest && extra.state !== 'failed') continue
    const at = items.findIndex(i => i.t > extra.t)
    items.splice(at < 0 ? items.length : at, 0, extra)
  }

  // what is not in the file yet, in the order it was sent; the words arriving then go by time
  items.push(...waiting.sort((a, b) => a.t - b.t))
  for (const live of [...lives].sort((a, b) => a.t - b.t || a.id - b.id)) {
    if (live.text && !(cut && live.t < oldest) && !liveWritten(steps, live)) placeLive(items, live)
  }

  if (filter) items = items.filter(i => about(i, filter))

  const dated = []
  let day = dayOf(now)
  for (const item of items) {
    if (dayOf(item.t) !== day) {
      day = dayOf(item.t)
      dated.push({ type: 'date', key: `d${day}-${item.key}`, text: dayWords(item.t, now) })
    }
    dated.push(item)
  }
  return { items: dated, more: cut }
}
