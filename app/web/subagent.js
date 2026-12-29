// Subagent column: tally, chooser, up to six blocks and the large view of one of them.
import { $, el, button, setText, setAttr, setClass, reconcile } from './dom.js'
import { BIG, SMALL, phaseOf } from './orb.js'
import { turnTimes, span } from './plain-tool.js'
import { createLog } from './log-view.js'
import { addBall, addWriter } from './orbs.js'
import { MAX, isRunning, order, tally, newMemory, follow, choose, swap, pin, exchange, append, dropAction, lampOf, LAMP_WORD, changedPlaces, others, statusOf, modelName, ballState, COLOR } from './subagent-pick.js'
import { createDrag, dragging, cancelDrag } from './subagent-drag.js'
import { createSwapMenu } from './swap-menu.js'
import { openStream } from './stream.js'
import { menuOpen } from './menu.js'

const NO_LOG = '讀不到這個 subagent 的紀錄', LATER = '之後才會開放'
const ALL_PINNED = '3 個都固定了，先取消一個固定'
let swapMenu, pinNote, pinTimer
let app, root, head, count, chooser, pills, more, area, cards, empty, detail, writer
let expanded = false, fitted = 0 // the chooser: open over several lines; the width it was last fitted to
let here = null // the session on screen: replaced as a whole when the selection changes
let large = null // the large view of one subagent
const memories = new Map() // session id -> what you chose to see there
let changed = () => {}

// the chat and the message box need the list, and which one is enlarged
export const current = () => ({ list: here?.list ?? [], large: large?.id ?? null, info: id => here?.blocks.get(id)?.log.info })
export const onChange = next => { changed = next }

function lamp() {
  const node = el('span', 'lamp')
  node.setAttribute('aria-hidden', 'true')
  return node
}
function paintLamp(node, state) {
  const on = lampOf(state)
  setAttr(node, 'data-lamp', on)
  setAttr(node, 'title', LAMP_WORD[on])
}

// colours 0, 1 and 3, fixed by the id
const palette = id => [0, 1, 3][Math.floor(phaseOf(id) * 1000) % 3]
const live = () => { const s = app.selected()?.status; return !!s && s !== 'ended' }
const agentOf = id => here?.list?.find(a => a.id === id)

export function mount(context) {
  app = context
  root = $('M')
  head = el('div', 'head')
  count = el('span', 'tally')
  head.append(el('h2', '', 'subagent'), count)
  pills = el('div', 'pills')
  chooser = el('div', 'chooser')
  more = button('more-agents', '')
  more.onclick = () => expand(!expanded)
  chooser.append(pills, more)
  new ResizeObserver(() => { if (chooser.clientWidth !== fitted) fitPills() }).observe(chooser)
  area = el('div', 'cards-wrap')
  cards = el('div', 'cards')
  empty = el('p', 'cards-note')
  pinNote = el('p', 'pin-note')
  pinNote.setAttribute('role', 'status')
  area.append(cards, pinNote)
  swapMenu = createSwapMenu()
  detail = el('div', 'agent-detail')
  detail.hidden = true
  root.append(head, chooser, area, detail)
  writer = addWriter(paint)
  createDrag({ root, pills, cards, drop: dropped, started: () => swapMenu.close(),
    agent: id => agentOf(id), action: (drag, over) => here && dropAction(here.memory, drag, over) })
  // what changed while the window was in the background shows now
  document.addEventListener('visibilitychange', light)
  // before anything else sees the key: an open menu closes first
  addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !(large || expanded) || menuOpen() || !$('gitDetail').hidden || event.target.closest?.('.has-popup')) return
    event.preventDefault()
    if (large) return closeDetail(true)
    expand(false)
    more.focus()
  }, true)
}

export function render() {
  const id = app.selected()?.id ?? null
  if (id === (here?.id ?? null)) {
    if (!here) return
    // the session ended or came back: the words in an empty column change
    if (here.live !== live()) return layout()
    return writer.soon()
  }
  leave()
  if (!id) return
  let memory = memories.get(id)
  if (!memory) memories.set(id, memory = newMemory())
  // laid: the ids last on screen (null: nothing to compare with yet); unseen: blocks still to light up
  here = { id, memory, list: null, error: false, laid: null, lost: false, unseen: new Set(), blocks: new Map(), source: null, conn: null, retry: 0, posting: Promise.resolve(), sent: '' }
  layout()
  connect(here)
}

// everything of the previous session goes at once
function leave() {
  cancelDrag()
  if (here) {
    here.source?.close()
    clearTimeout(here.retry)
    for (const block of here.blocks.values()) drop(block)
    closeLarge()
    here = null
  }
  setText(count, '')
  changed()
  swapMenu.close()
  pinSays()
  expanded = false
  pills.replaceChildren()
  fitPills()
  cards.replaceChildren()
}

/* ---------- the connection ---------- */

function connect(mine) {
  const show = mine.memory.shown.map(s => s.id)
  const after = [...mine.blocks].filter(([, b]) => b.cursor).map(([id, b]) => `${id}:${b.cursor}`)
  const source = openStream('agents', mine.id, { show: show.join(), after: after.join() })
  mine.source = source
  mine.sent = show.join()
  source.onmessage = event => {
    if (here === mine && mine.source === source) receive(mine, JSON.parse(event.data))
  }
  // start again ourselves, saying what is shown now and how far each log got
  source.onerror = () => {
    if (here !== mine || mine.source !== source) return
    source.close()
    mine.conn = null
    mine.lost = true
    if (!mine.list) { mine.error = true; layout() }
    clearTimeout(mine.retry)
    mine.retry = setTimeout(() => { if (here === mine) connect(mine) }, 1000)
  }
}

function receive(mine, data) {
  if (data.conn) {
    mine.conn = data.conn
    return tell(mine)
  }
  if (data.agent) {
    const block = mine.blocks.get(data.agent)
    if (!block) return
    block.cursor = data.cursor ?? block.cursor
    block.log.receive(data)
    if (large?.id === data.agent) large.log.receive(data)
    return writer.soon()
  }
  if (data.error) {
    mine.error = true
    return layout()
  }
  mine.error = false
  mine.list = data.list
  // what changed while the connection was away is not announced
  if (mine.lost) { mine.lost = false; mine.laid = null }
  // the ones you are reading are not swapped away, and nothing is while you drag
  follow(mine.memory, data.list, id => dragging() || id === large?.id || !!mine.blocks.get(id)?.reading())
  layout()
  tell(mine)
}

// which logs to send; in order, one request after the other
function tell(mine, fresh = []) {
  const show = mine.memory.shown.map(s => s.id)
  if (!mine.conn || (!fresh.length && show.join() === mine.sent)) return
  mine.sent = show.join()
  const body = JSON.stringify({ conn: mine.conn, show, fresh })
  mine.posting = mine.posting.then(() => fetch(`/api/session/${mine.id}/agents/show`, { method: 'POST', body })).catch(() => {})
}

/* ---------- blocks ---------- */

function summary() {
  const node = el('div', 'sum'), words = el('p'), bar = el('div', 'bar')
  words.append(el('span'), el('span'))
  bar.append(el('span'), el('span'))
  node.append(words, bar)
  return node
}

// times of the current run; an ended one stops counting
function timesOf(agent, info) {
  const running = isRunning(agent), now = running ? Date.now() : agent.end
  const total = Math.max(.1, (now - agent.since) / 1000)
  // waiting for its subagents is not thinking
  const times = info ? turnTimes(running ? 'busy' : 'ended', { ...info, start: agent.since, last: agent.end, ...(agent.state === 'wait' && { event: 0 }) }, now) : { total, think: 0, tool: 0 }
  const parts = info ? `思考 ${span(times.think)}・工具 ${span(times.tool)}` : ''
  const hover = info ? `${parts}・等待和其他 ${span(Math.max(0, times.total - times.think - times.tool))}` : ''
  return { ...times, total: span(times.total), parts, hover, whole: times.total }
}

function fillBar(bar, { think, tool, whole }) {
  bar.firstChild.style.width = (think / whole * 100).toFixed(2) + '%'
  bar.lastChild.style.width = (tool / whole * 100).toFixed(2) + '%'
}

function fillSummary(node, agent, info) {
  const times = timesOf(agent, info), [words, bar] = node.children
  setText(words.firstChild, `共 ${times.total}`)
  setText(words.lastChild, times.parts)
  fillBar(bar, times)
  setAttr(bar, 'title', times.hover)
}

const logOf = (mine, id, part, options) => {
  const log = createLog({ sub: true, errorText: NO_LOG, onChange: () => writer.soon(), label: 'subagent 的動作紀錄',
    // still running: tools without a result are still going
    status: () => live() && isRunning(agentOf(id) ?? {}) ? 'busy' : 'ended', ...options })
  log.show(`${mine.id}/${id}${part}`, `/api/session/${mine.id}/agents/${id}`)
  return log
}

const ballOf = (id, node, pts, radius, log, hidden, clip) => addBall({ el: node, pts, radius, clip,
  get: () => {
    const agent = agentOf(id)
    return agent && !hidden() ? { id, ...ballState(agent, log.info, log.quick, performance.now()), pal: palette(id), ready: true } : null
  } })

function createBlock(mine, id) {
  const card = el('div', 'card'), open = button('card-open', ''), ball = el('span', 'card-ball'), words = el('span', 'card-words')
  words.append(el('b'), el('i'), el('em'), el('small'))
  words.firstChild.append(lamp(), el('span'))
  open.append(ball, words)
  open.onclick = () => openDetail(id, true)
  const time = el('div', 'card-time'), bar = el('div', 'bar')
  bar.append(el('span'), el('span'))
  time.append(bar)
  const log = logOf(mine, id, '', { foldable: false, messageTall: 160, compact: true })
  const tools = el('div', 'card-tools'), change = button('card-swap', '換'), hold = button('card-pin', '固定')
  change.setAttribute('aria-haspopup', 'menu')
  change.setAttribute('aria-expanded', false)
  change.onclick = () => swapMenu.open(change, id, {
    candidates: text => others(here.memory, here.list, text),
    pick: next => swapTo(id, next),
  })
  hold.onclick = () => { pin(here.memory, id); layout() }
  tools.append(change, hold)
  card.append(open, time, log.wrap, tools)
  card.dataset.key = id
  const spot = ballOf(id, ball, SMALL, r => r * .86, log, () => !!large, cards)
  const block = { card, open, words, time, tools, change, hold, log, spot, cursor: '',
    reading: () => {
      const picked = getSelection()
      return log.busyReading() || (!picked.isCollapsed && picked.containsNode(card, true))
    } }
  mine.blocks.set(id, block)
  return block
}

function drop(block) {
  block.spot.remove()
  block.log.destroy()
  block.card.remove()
}

// Tally, chooser and which blocks there are. Words and times are painted separately.
function layout() {
  const mine = here
  if (!mine) return
  const list = mine.list ?? []
  mine.live = live()
  const shown = mine.memory.shown.map(s => s.id).filter(id => agentOf(id))
  const words = tally(list, shown.length)
  if (count.textContent !== words) count.replaceChildren(...words.split(/(失敗 \d+)/).map((part, i) => i % 2 ? el('span', 'failed', part) : part))
  const chips = list.length > MAX ? order(list).map(a => ({ key: a.id, agent: a })) : []
  reconcile(pills, chips, () => {
    const pill = button('pill', '')
    pill.onclick = () => press(pill.dataset.key)
    return pill
  }, (pill, { agent }) => {
    if (!pill.firstChild) pill.append(el('span'))
    setText(pill.firstChild, agent.name)
    setAttr(pill, 'data-lamp', lampOf(agent.state))
    setAttr(pill, 'aria-pressed', shown.includes(agent.id))
    setAttr(pill, 'title', `${agent.name}（${agent.state === 'tool' ? '使用工具中' : statusOf(agent).label}）`)
  })

  fitPills()
  const fresh = []
  for (const [id, block] of mine.blocks) if (mine.list && !shown.includes(id)) { drop(block); mine.blocks.delete(id) }
  for (const id of shown) {
    if (mine.blocks.has(id)) continue
    createBlock(mine, id)
    fresh.push(id)
  }
  const note = mine.error && !list.length ? '讀不到 subagent 的資料' : !mine.list ? '讀取中…'
    : !list.length ? (live() ? '還沒有 subagent，等主 agent 派任務' : '這個 session 沒有用到 subagent')
    : shown.length ? '' : '從上面選要看的 subagent'
  setText(empty, note)
  if (note) { if (empty.parentNode !== cards) cards.append(empty) }
  else empty.remove()
  // a new block goes where its place is; the others only move when two of them traded places
  let after = null
  for (const id of [...shown].reverse()) {
    const { card } = mine.blocks.get(id)
    if (card.parentNode !== cards) cards.insertBefore(card, after)
    else if (card.nextElementSibling !== after) move(card, after)
    after = card
  }
  const swappable = list.length > MAX, rest = others(mine.memory, list).length
  for (const id of shown) {
    const block = mine.blocks.get(id), entry = mine.memory.shown.find(s => s.id === id)
    block.card.classList.toggle('swappable', swappable)
    setAttr(block.open, 'title', shown.length > 1 ? '點一下放大，拖動可以換位置' : '放大')
    block.tools.hidden = !swappable
    block.change.disabled = !rest
    setAttr(block.change, 'aria-label', `換掉 ${agentOf(id).name}`)
    setAttr(block.hold, 'aria-pressed', !!entry.pinned)
  }
  // its block may have been swapped by itself while you were choosing
  if (swapMenu.target && !(swappable && shown.includes(swapMenu.target))) swapMenu.close()
  else swapMenu.draw()
  if (mine.list) {
    for (const id of mine.laid ? changedPlaces(mine.laid, shown) : []) mine.unseen.add(id)
    mine.laid = shown
  }
  if (fresh.length) tell(mine, fresh)
  // the one you had enlarged here comes back
  if (!large && mine.memory.detail && mine.blocks.has(mine.memory.detail)) openDetail(mine.memory.detail, false)
  light()
  changed()
  writer.soon()
}

// Lights up the blocks that changed, once you can see them; those gone in the meantime are forgotten.
function light() {
  if (!here || large || document.hidden) return
  for (const id of here.unseen) {
    const card = here.blocks.get(id)?.card
    if (!card) continue
    card.querySelector(':scope > .card-flash')?.remove() // again from the start
    const flash = el('div', 'card-flash')
    flash.onanimationend = () => flash.remove()
    card.append(flash)
  }
  here.unseen.clear()
}

// moves a block without losing where it was scrolled to or what had the focus
function move(card, before) {
  const scrolled = [cards, ...card.querySelectorAll('*')].filter(n => n.scrollTop).map(n => [n, n.scrollTop])
  const held = document.activeElement
  const playing = () => card.querySelector(':scope > .card-flash')?.getAnimations()[0]
  const at = playing()?.currentTime
  if (cards.moveBefore) cards.moveBefore(card, before)
  else cards.insertBefore(card, before)
  if (at != null && playing()) playing().currentTime = at
  for (const [node, top] of scrolled) node.scrollTop = top
  if (card.contains(held) && document.activeElement !== held) held.focus({ preventScroll: true })
}

// what was let go of: `id` was dragged
function dropped(id, todo) {
  if (todo.type === 'exchange') exchange(here.memory, id, todo.id)
  else if (todo.type === 'replace') swap(here.memory, todo.id, id)
  else append(here.memory, id)
  layout()
  tell(here)
}

function expand(open) {
  expanded = open
  fitPills()
}

// Closed, the chooser is one line: what does not fit is hidden, from the keyboard too.
// The button is there only when something does not fit without it, so this cannot flip back and forth.
function fitPills() {
  const items = [...pills.children], scrolled = pills.scrollTop
  chooser.hidden = !items.length
  chooser.classList.toggle('open', expanded)
  more.hidden = true
  for (const item of items) item.style.visibility = ''
  fitted = chooser.clientWidth
  if (!items.length) return
  const wraps = () => items.at(-1).offsetTop > items[0].offsetTop
  if (!wraps()) return
  more.hidden = false
  setText(more, expanded ? '收合 ▴' : `全部 ${items.length} 個 ▾`)
  setAttr(more, 'aria-expanded', expanded)
  if (expanded) { pills.scrollTop = scrolled; return }
  const top = items[0].offsetTop
  for (const item of items.filter(item => item.offsetTop > top)) item.style.visibility = 'hidden'
  pills.scrollTop = 0
}

function press(id) {
  closeDetail(false)
  pinSays(choose(here.memory, here.list, id) ? '' : ALL_PINNED)
  layout()
  tell(here)
}

// the note under the chooser goes away by itself
function pinSays(text = '') {
  clearTimeout(pinTimer)
  setText(pinNote, text)
  if (text) pinTimer = setTimeout(() => setText(pinNote, ''), 3000)
}

function swapTo(out, next) {
  swap(here.memory, out, next)
  layout()
  tell(here)
  here.blocks.get(next)?.change.focus({ preventScroll: true })
}

// a line that is cut off says all of it on hover
function tip(node) {
  if (node.scrollWidth > node.clientWidth) setAttr(node, 'title', node.textContent)
  else node.removeAttribute('title')
}

function paintStatus(node, agent, info) {
  const state = statusOf(agent, info)
  setText(node, state.label)
  setAttr(node, 'title', state.label)
  setAttr(node, 'data-s', COLOR[agent.state] ?? '')
  return state
}

function paint() {
  if (!here?.list) return
  for (const [id, block] of here.blocks) {
    const agent = agentOf(id)
    if (!agent) continue
    const info = block.log.info, [name, status, third] = block.words.children
    paintLamp(name.firstChild, agent.state)
    setText(name.lastChild, agent.name)
    setText(block.words.lastChild, modelName(agent.model))
    const running = isRunning(agent), times = timesOf(agent, info), state = paintStatus(status, agent, info)
    if (!running) {
      const ended = `${state.label}・花了 ${times.total}`
      setText(status, ended)
      setAttr(status, 'title', ended)
    }
    setText(third, running ? `這一步 ${span((Date.now() - state.since) / 1000)}・共 ${times.total}` : times.parts)
    for (const node of [name.lastChild, third, block.words.lastChild]) tip(node)
    setAttr(block.time, 'title', times.hover)
    fillBar(block.time.firstChild, times)
    if (!large) block.log.update() // covered ones wait
  }
  paintLarge()
}

/* ---------- the large view ---------- */

function openDetail(id, byYou) {
  const agent = agentOf(id), block = here?.blocks.get(id)
  if (!agent || !block) return
  closeLarge()
  here.memory.detail = id
  const top = el('div', 'head'), title = el('div', 'detail-title'), back = button('back', '回到全部')
  const name = el('h2'), from = el('p', 'detail-from')
  name.append(lamp(), el('span'))
  title.append(name, from)
  back.onclick = () => closeDetail(true)
  const log = logOf(here, id, '/detail', {})
  top.append(title, log.foldAll, back)
  const ball = el('div', 'ball'), info = el('div', 'info'), text = el('div'), line = el('i')
  const stop = button('stop', '停止'), pause = button('pause', '中斷')
  for (const b of [pause, stop]) { b.disabled = true; b.title = LATER }
  text.append(line)
  const sum = summary()
  info.append(text, pause, stop, sum)
  detail.replaceChildren(top, ball, info, log.wrap)
  detail.hidden = false
  detail.setAttribute('aria-label', agent.name)
  for (const node of [head, chooser, area]) node.inert = true
  const seed = block.log.snapshot()
  if (seed) log.receive(seed)
  large = { id, log, name, from, line, sum, info, back, spot: ballOf(id, ball, BIG, r => Math.min(r * .82, 170), log, () => false) }
  paintLarge()
  if (byYou) back.focus()
  changed()
  writer.soon()
}

function paintLarge() {
  const agent = large && agentOf(large.id)
  if (!agent) return
  const info = large.log.info, parent = agentOf(agent.parent)
  paintLamp(large.name.firstChild, agent.state)
  setText(large.name.lastChild, agent.name)
  large.name.lastChild.title = agent.name
  setText(large.from, [modelName(agent.model), parent && `由「${parent.name}」派出`].filter(Boolean).join('・'))
  large.from.hidden = !large.from.textContent
  tip(large.from)
  const state = statusOf(agent, info)
  setText(large.line, isRunning(agent) ? `${state.label}　${span((Date.now() - state.since) / 1000)}` : state.label)
  setAttr(large.line, 'title', state.label)
  setAttr(large.info, 'data-s', COLOR[agent.state] ?? '')
  fillSummary(large.sum, agent, info)
  large.log.update()
}

// takes the large view off the screen; what you had open stays remembered
function closeLarge() {
  if (!large) return
  large.spot.remove()
  large.log.destroy()
  large = null
  detail.hidden = true
  detail.replaceChildren()
  for (const node of [head, chooser, area]) node.inert = false
  changed()
}

function closeDetail(refocus) {
  if (!large) return
  const id = large.id
  closeLarge()
  here.memory.detail = null
  light()
  if (refocus) here.blocks.get(id)?.open.focus()
  writer.soon()
}
