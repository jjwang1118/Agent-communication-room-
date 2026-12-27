// Which subagents are on screen, and the words about them. Pure functions, also run by the tests.
import { plainTool, toolKind, glimpse } from './plain-tool.js'

export const MAX = 3
export const isRunning = a => a.state === 'tool' || a.state === 'think' || a.state === 'wait'

// the lamp beside a name, and what it says when you rest on it
const LAMP = { think: 'run', tool: 'run', wait: 'wait', failed: 'stop', killed: 'stop', done: 'off', unfinished: 'off' }
export const lampOf = state => LAMP[state] ?? 'off'
export const LAMP_WORD = { run: '執行中', wait: '等待中', stop: '已停止', off: '已結束' }

// Which blocks to light up, from the ids on screen before and after: the new ones, and those that
// traded places. Moving up to close a gap is neither.
export function changedPlaces(before, after) {
  const old = before.filter(id => after.includes(id)), kept = after.filter(id => before.includes(id))
  return [...after.filter(id => !before.includes(id)), ...kept.filter((id, i) => old[i] !== id)]
}

// running ones first (earliest start first), then the rest, newest end first
const recent = list => [...list].sort((a, b) => isRunning(b) - isRunning(a)
  || (isRunning(a) ? a.since - b.since : b.end - a.end) || a.id.localeCompare(b.id))

// chooser order: the failed ones come right after the running ones
const rank = a => isRunning(a) ? 0 : a.state === 'failed' ? 1 : 2
export const order = list => recent(list).sort((a, b) => rank(a) - rank(b))

export function tally(list, shown) {
  if (!list.length) return ''
  const running = list.filter(isRunning).length, failed = list.filter(a => a.state === 'failed').length
  return `共 ${list.length} 個\u3000進行中 ${running}・結束 ${list.length - running}`
    + (failed ? `・失敗 ${failed}` : '') + (list.length > MAX ? `・顯示 ${shown}/${MAX}` : '')
}

// `memory` is kept per session: shown [{ id, by: 'auto'|'user', n, pinned? }] in the order on screen
// (n: the order added), seen id -> was running
export const newMemory = () => ({ shown: [], added: 0, seen: new Map(), started: false, detail: null })
const entry = (memory, id, by) => ({ id, by, n: ++memory.added })

// Brings the choice up to date with a new list. `isProtected(id)`: being read, so not to be swapped out.
export function follow(memory, list, isProtected = () => false) {
  const byId = new Map(list.map(a => [a.id, a])), sorted = recent(list)
  memory.shown = memory.shown.filter(s => byId.has(s.id))
  const has = id => memory.shown.some(s => s.id === id), add = id => memory.shown.push(entry(memory, id, 'auto'))
  if (!memory.started) {
    for (const a of sorted.slice(0, MAX)) add(a.id)
    memory.started = list.length > 0
  } else {
    for (const a of sorted) {
      const was = memory.seen.get(a.id)
      // newly dispatched, or called back after it had ended
      if (has(a.id) || !(was === undefined || (was === false && isRunning(a)))) continue
      if (memory.shown.length < MAX) add(a.id)
      else if (isRunning(a)) {
        const out = memory.shown.filter(s => s.by === 'auto' && !s.pinned && !isRunning(byId.get(s.id)) && !isProtected(s.id))
          .sort((x, y) => byId.get(x.id).end - byId.get(y.id).end)[0]
        if (out) memory.shown.splice(memory.shown.indexOf(out), 1, entry(memory, a.id, 'auto'))
      }
    }
    if (list.length <= MAX) for (const a of sorted) if (!has(a.id)) add(a.id)
  }
  for (const a of list) memory.seen.set(a.id, isRunning(a))
}

// a press in the chooser; false when nothing can be changed because all of them are pinned
export function choose(memory, list, id) {
  const at = memory.shown.findIndex(s => s.id === id)
  if (at >= 0) memory.shown.splice(at, 1)
  else if (memory.shown.length < MAX) memory.shown.push(entry(memory, id, 'user'))
  else {
    // the first ended one on screen, else the one added longest ago
    const free = memory.shown.filter(s => !s.pinned)
    const out = free.find(s => { const a = list.find(x => x.id === s.id); return a && !isRunning(a) })
      ?? free.sort((x, y) => x.n - y.n)[0]
    if (!out) return false
    memory.shown.splice(memory.shown.indexOf(out), 1, entry(memory, id, 'user'))
  }
  return true
}

// puts `id` where `out` is; a pin does not come along
export function swap(memory, out, id) {
  const at = memory.shown.findIndex(s => s.id === out)
  if (at >= 0 && !memory.shown.some(s => s.id === id)) memory.shown.splice(at, 1, entry(memory, id, 'user'))
}

// two blocks trade places; each keeps its pin and who chose it
export function exchange(memory, a, b) {
  const i = memory.shown.findIndex(s => s.id === a), j = memory.shown.findIndex(s => s.id === b)
  if (i < 0 || j < 0) return
  ;[memory.shown[i], memory.shown[j]] = [memory.shown[j], memory.shown[i]]
}

// your own choice goes after the others, when there is room
export function append(memory, id) {
  if (memory.shown.length < MAX && !memory.shown.some(s => s.id === id)) memory.shown.push(entry(memory, id, 'user'))
}

// What letting go would do. `drag` is { from: 'pill'|'block', id }; `over` is { id } on a block,
// {} on a gap in the block area, null anywhere else. A name already on screen acts like its block.
export function dropAction(memory, drag, over) {
  if (!over) return null
  const find = id => memory.shown.find(s => s.id === id), target = over.id && find(over.id)
  if (find(drag.id)) return target && over.id !== drag.id ? { type: 'exchange', id: over.id } : null
  if (drag.from !== 'pill') return null
  if (target) return target.pinned ? { type: 'pinned' } : { type: 'replace', id: over.id }
  return !over.id && memory.shown.length < MAX ? { type: 'append' } : null
}

export function pin(memory, id) {
  const found = memory.shown.find(s => s.id === id)
  if (found) found.pinned = !found.pinned
}

// what a block can be swapped for, in chooser order, narrowed by what was typed
export function others(memory, list, text = '') {
  const word = text.trim().toLowerCase()
  return order(list).filter(a => !memory.shown.some(s => s.id === a.id) && a.name.toLowerCase().includes(word))
}

// claude-sonnet-5-6 -> Sonnet 5.6; sonnet -> Sonnet; anything else as it is
export function modelName(id = '') {
  const [, kind, major, minor] = /^(?:claude-)?(opus|sonnet|haiku|fable)(?:-(\d+)(?:-(\d{1,2}))?)?(?:-\d{8})?(?:\[.*\])?$/.exec(id) ?? []
  return kind ? kind[0].toUpperCase() + kind.slice(1) + (major ? ` ${major}${minor ? `.${minor}` : ''}` : '') : id
}

const WORDS = { think: '思考中', wait: '等 subagent 回報', done: '完成', failed: '失敗', killed: '被停止了', unfinished: '沒有完成' }
export const BALL = { tool: 'tool', think: 'think', wait: 'wait', done: 'done', unfinished: 'done', failed: 'stopped', killed: 'stopped' }
export const COLOR = { tool: 'tool', think: 'think', failed: 'stopped', killed: 'stopped' }

// What its ball shows: the tool the words name; just "a tool" while its log is not loaded.
export function ballState(agent, info, quick, now) {
  const state = agent.state === 'tool' && info && !info.tool ? 'think' : agent.state
  const kind = glimpse(state, quick, now)
  if (kind) return { state: 'tool', kind }
  return { state: BALL[state], kind: state === 'tool' && info?.tool ? toolKind(info.tool.name) : undefined }
}

// `info` is what the log says is going on (may be missing). `since` is when the current step began.
export function statusOf(agent, info) {
  if (agent.state === 'tool' && info?.tool) {
    const { name, args } = info.tool, more = info.running > 1 ? ` 等 ${info.running} 個` : ''
    return { label: plainTool(name, args) + more, since: info.since }
  }
  const state = agent.state === 'tool' ? 'think' : agent.state
  const since = state === 'think' ? info?.event : state === 'wait' ? info?.since ?? info?.event : null
  return { label: WORDS[state], since: since || agent.since }
}
