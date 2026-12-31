// Which messages get a light, and between whom. Pure functions, also run by the tests.
import { matchSent } from './chat.js'

export const FLY = 1.6, MAX_FLIGHTS = 5, FRESH = 10000, WAIT = 2000

// Kept for each session on screen. `primed`: what is listed now has been taken note of, so whatever
// is new next time really is new. `ids`: list key -> the message it is, however often its key changes.
export const newFlightMemory = () => ({ primed: false, seen: new Set(), sent: new Map(), ids: new Map(), reports: [],
  // step number of a dispatch -> the subagent it turned out to be
  given: new Map() })

// the transcript was read anew: its step numbers mean other steps now
export function forgetSteps(memory) {
  memory.given.clear()
  for (const set of [memory.seen, memory.ids]) for (const key of [...set.keys()]) if (/^[emb]\d/.test(key)) set.delete(key)
}

const NOT_SENT = new Set(['fail', 'denied', 'int'])
// What can fly, of the two lists: your messages and everything between the agents, in time order.
export const flightItems = ({ items, talk }) => [...items.filter(i => i.type === 'me'), ...talk.filter(i => i.type === 'entry')].sort((a, b) => a.t - b.t)

// from and to are 'you', 'main' or 'sub'; `agent` says which subagent. null: this one never flies.
export function route(item) {
  // yours go to the main agent, also the ones it is asked to pass on
  if (item.type === 'me') return item.state === 'failed' ? null : { from: 'you', to: 'main' }
  if (item.type !== 'entry') return null
  if (item.from === 'main') {
    const step = item.step, dispatch = step.name !== 'SendMessage'
    if (NOT_SENT.has(step.res?.k)) return null
    // a dispatch is only sure of its id once the step has it; a name alone may be an earlier one's
    return { from: 'main', to: 'sub', agent: { id: dispatch ? step.a : item.a, name: item.name, dispatch, t: item.t } }
  }
  // a stopped sender sends nothing; without an id it is not a subagent of this session
  if (!item.a || item.status === 'failed' || item.status === 'killed') return null
  return { from: 'sub', to: 'main', agent: { id: item.a, name: item.name } }
}

export const isStopped = agent => agent?.state === 'failed' || agent?.state === 'killed'

// the subagent meant, once the list has it
export function findAgent({ id, name, dispatch, t }, list, taken = new Set()) {
  const byId = list.find(a => a.id === id)
  if (byId) return byId
  const named = list.filter(a => a.name === name)
  // just dispatched: the first of that name that began now and is not another dispatch's
  if (dispatch) return id ? undefined : named.filter(a => a.since >= t - 5000 && !taken.has(a.id)).sort((a, b) => a.since - b.since)[0]
  return named.length === 1 ? named[0] : undefined
}

// One run of a subagent can report twice: what it handed back, and the bare notice that it ended.
function reportedAlready(memory, item, now) {
  if (item.from !== 'sub') {
    memory.reports = memory.reports.filter(r => r.a !== item.a) // given more to do: the next one is news
    return false
  }
  const bare = item.step.k !== 'peer'
  memory.reports = memory.reports.filter(r => now - r.at < FRESH)
  if (memory.reports.some(r => r.a === item.a && (bare || r.bare))) return true
  memory.reports.push({ a: item.a, bare, at: now })
  return false
}

// A call can still be refused, by you or by an error. It counts once it has an answer, or its subagent is there.
function settle(memory, item, way, agents, taken, now) {
  // what waited while the main agent was busy is written down late, with the time it was sent: it is news now
  if (item.from !== 'main') return now
  const { step } = item, agent = way.agent
  if (agent.dispatch && !agent.id) {
    agent.id = memory.given.get(step.i) ?? findAgent(agent, agents, taken)?.id
    if (agent.id) { memory.given.set(step.i, agent.id); taken.add(agent.id) }
  }
  if (step.res) return step.end ?? item.t
  return agent.dispatch && agent.id ? now : null
}

// What to launch for the items now listed. `ready`: the transcript and the session's state are both
// here and up to date. `off`: nothing may fly. `pressed`: uuids of what you have just sent from here.
export function flightsFor(memory, items, { steps = [], agents = [], ready, off = false, now, pressed = new Set(), active = 0 }) {
  for (const { type, uuid, entry, state } of items) {
    if (type !== 'me' || !uuid) continue
    if (state === 'failed') memory.sent.delete(uuid)
    else memory.sent.set(uuid, { uuid, text: entry.text, sent: entry.sent, at: entry.at, state: 'sent' })
  }
  // a message you sent is the same one when the transcript has it, under another key
  const byStep = new Map([...matchSent(steps, [...memory.sent.values()])].map(([uuid, i]) => [i, uuid]))
  const news = ready && memory.primed, out = []
  memory.primed = !!ready
  const taken = new Set([...memory.given.values(), ...steps.map(s => s.name !== 'SendMessage' && s.a).filter(Boolean)])
  for (const item of items) {
    const way = route(item)
    if (!way) continue
    const at = settle(memory, item, way, agents, taken, now)
    if (at === null && news) continue // no answer yet: looked at again next time
    const uuid = item.type === 'me' ? item.uuid ?? byStep.get(item.step.i) ?? item.step.u : null
    const id = uuid ?? item.key, known = memory.seen.has(id) || memory.seen.has(item.key)
    memory.seen.add(id).add(item.key)
    memory.ids.set(item.key, id)
    if (known || !(news || pressed.has(uuid)) || now - at > FRESH) continue
    if (item.type === 'entry' && reportedAlready(memory, item, now)) continue
    // past the limit it simply shows: nothing waits its turn
    if (off || active + out.length >= MAX_FLIGHTS) continue
    out.push({ ...way, id, key: item.key })
  }
  return out
}
