// Communication column: the chat with the selected session, what waits for you, and the message box.
import { $, el, button, setText, setAttr, reconcile } from './dom.js'
import { chatItems, liveWritten } from './chat.js'
import { render as renderMarkdown } from './markdown.js'
import { agentState, span } from './plain-tool.js'
import { createComposer } from './composer.js'
import { createCard, forget, settle } from './requests.js'
import * as mainAgent from './main-agent.js'
import * as subagent from './subagent.js'
import { order, statusOf, isRunning } from './subagent-pick.js'
import { createFlights } from './flights.js'
import { newFlightMemory, flightsFor, forgetSteps } from './flight-rules.js'
import { told } from './told.js'
import { parseCommand } from './command-list.js'

const TURNS = 20, TALL = 320, SHORT = 96
const LOADS = 4, NEAR = 400 // contents fetched at once, and how close to the view a bubble must be
const LINES = 3 // subagent status lines
let app, conn = '', list, scroll, earlier, note, typing, pill, composer, allButton, oneButton
let here = null // the session on screen: replaced as a whole when the selection changes
let filtered = false, frame = 0, forceBottom = false, stuck = true
let watcher, loading = 0, arrived = false, width = 0
let flights
const near = new Set() // bubbles close to the view whose content is still to be fetched
const limits = new Map(), opened = new Map() // per session: how far back, and what you unfolded

// Messages that did not go through stay until a retry does or you say to drop them: across switching and
// reloading, so they are kept with the window like the half-typed draft.
const unsent = {
  read(id) {
    try { const got = JSON.parse(sessionStorage.getItem(`unsent:${id}`)); if (got) return got } catch {}
    return { failed: [], dropped: [] }
  },
  change(id, work) {
    const got = unsent.read(id)
    work(got)
    try { sessionStorage.setItem(`unsent:${id}`, JSON.stringify(got)) } catch {}
    if (here?.id === id) here.unsent = got
  },
  keep: (id, { uuid, text, to, at, reason }) => unsent.change(id, got => {
    told.back(id, uuid) // not sent, whatever the reason: the line is back at once
    if (!got.dropped.includes(uuid)) got.failed = [...got.failed.filter(o => o.uuid !== uuid), { uuid, text, to, at, reason, state: 'failed' }]
  }),
  drop: (id, uuid) => unsent.change(id, got => {
    got.failed = got.failed.filter(o => o.uuid !== uuid)
    got.dropped = [...got.dropped, uuid].slice(-100)
  }),
}
const retrying = new Set()

const openOf = id => { let set = opened.get(id); if (!set) opened.set(id, set = new Set()); return set }
const newSession = id => ({ id, steps: new Map(), epoch: null, first: 0, info: null, loading: false, loadFailed: false,
  view: null, lives: new Map(), local: [], unsent: unsent.read(id), full: new Map(), details: new Map(), asked: new Set(), error: false,
  // what has flown, and which connection still has to catch up
  flight: newFlightMemory(), lost: { steps: false, view: false } })

const post = async (url, body) => {
  try {
    const res = await fetch(url, { method: 'POST', body: JSON.stringify(body) })
    let data = {}
    try { data = await res.json() } catch {}
    return res.ok ? data : { ...data, error: data.error || '送出失敗' }
  } catch { return { error: '和程式的連線中斷了' } }
}
const act = (id, what, body) => post(`/api/session/${id}/${what}`, body)

/* ---------- what arrives ---------- */

export function connected(next) {
  conn = next
  composer.forgetModes() // what comes now is the truth, also from a program that restarted
  // the first connection, or one made again: the chat that comes with it is not news
  if (here) { here.flight.primed = false; here.lost.view = true }
  watch()
}
function watch() {
  if (conn && here) post('/api/watch', { conn, id: here.id })
}
export function chat(view) {
  if (!here || view.id !== here.id) return
  here.view = view
  here.lost.view = false
  told.settle(view.id, view.outbox)
  const known = new Set(view.outbox.map(o => o.uuid))
  here.local = here.local.filter(o => !known.has(o.uuid))
  forget(new Set(view.cards.map(c => c.id)))
  for (const o of view.outbox) {
    if (o.state === 'failed') unsent.keep(view.id, o)
    else if (here.unsent.failed.some(f => f.uuid === o.uuid)) unsent.change(view.id, got => { got.failed = got.failed.filter(f => f.uuid !== o.uuid) })
  }
  soon()
}
export function live({ id, live }) {
  if (!here || id !== here.id || !live) return
  // the pieces before stay until the file has them
  for (const [key, piece] of here.lives) if (piece.id !== live.id) here.lives.set(key, { ...piece, old: true })
  here.lives.set(`${live.id}:${live.t}`, live)
  soon()
}

// the main agent column's steps: the chat is made from the same ones
function feed(id, message) {
  if (!here || id !== here.id) return
  if (message.lost) {
    here.flight.primed = false
    here.lost.steps = true
    return
  }
  here.lost.steps = false
  if (message.reset) here.flight.primed = false // history, however new it looks
  if (message.reset && message.epoch !== here.epoch) forgetSteps(here.flight)
  here.error = !!message.error
  if (message.error) return soon()
  const gap = message.reset && message.epoch === here.epoch && message.steps.length
    && message.steps[0].i > Math.max(-1, ...here.steps.keys()) + 1
  if ((message.reset && message.epoch !== here.epoch) || gap) {
    here.steps.clear()
    here.full.clear()
    here.details.clear()
  }
  here.epoch = message.epoch
  here.first = message.first
  here.info = message.now
  const oldest = here.steps.size ? here.steps.keys().next().value : 0
  for (const step of message.steps) if (step.i >= oldest) here.steps.set(step.i, step)
  soon()
}

const limit = () => limits.get(here.id) ?? TURNS
const hasOlder = () => here.steps.size > 0 && here.steps.keys().next().value > here.first
const yourCount = () => [...here.steps.values()].filter(s => s.k === 'you').length

async function loadEarlier() {
  const mine = here
  if (!mine || mine.loading || !hasOlder()) return
  mine.loading = true
  const res = await fetch(`/api/session/${mine.id}/steps?before=${mine.steps.keys().next().value}&epoch=${mine.epoch}`).catch(() => null)
  const got = res?.ok ? await res.json().catch(() => null) : null
  mine.loading = false
  mine.loadFailed = !got?.steps.length
  if (here !== mine || !got || got.epoch !== mine.epoch) return
  mine.first = got.first
  mine.flight.primed = false // older messages do not fly
  mine.steps = new Map([...got.steps.map(s => [s.i, s]), ...mine.steps])
  soon()
}

/* ---------- sending ---------- */

function deliver(text, agent, retry) {
  const mine = here, uuid = crypto.randomUUID()
  if (retry) {
    told.back(mine.id, retry)
    text = told.bare(text)
  }
  // only the main agent is told, and a command goes as it is
  if (!agent && !parseCommand(text)) text = told.attach(mine.id, text, uuid)
  const entry = { uuid, text, to: agent && { id: agent.id, name: agent.name }, at: Date.now(), state: mine.view?.held ? 'sent' : 'opening' }
  if (retry) retrying.add(retry) // kept until the new try is answered
  mine.local.push(entry)
  forceBottom = true
  soon()
  act(mine.id, 'send', { uuid, text, ...(agent && { to: agent.id }), ...(retry && { retry }) }).then(got => {
    if (got.error) {
      mine.local = mine.local.filter(o => o !== entry)
      if (here && here !== mine && here.id === mine.id) here.local = here.local.filter(o => o.uuid !== uuid)
      unsent.keep(mine.id, { ...entry, reason: got.error })
    }
    if (retry) { retrying.delete(retry); unsent.drop(mine.id, retry) }
    soon()
  })
}

/* ---------- drawing ---------- */

export function mount(context) {
  app = context
  const root = $('comm'), head = el('div', 'head comm-head'), tabs = el('div', 'filter')
  allButton = button('', '全部')
  oneButton = button('', '只看這個 subagent')
  allButton.onclick = () => setFilter(false)
  oneButton.onclick = () => setFilter(true)
  tabs.append(allButton, oneButton)
  head.append(el('h2', '', '溝通'), tabs)
  const wrap = el('div', 'chat-wrap')
  scroll = el('div', 'chat')
  scroll.tabIndex = 0
  scroll.setAttribute('aria-label', '和 agent 的對話')
  earlier = button('chat-earlier', '載入更早的對話')
  earlier.onclick = () => {
    stuck = false
    here.flight.primed = false
    limits.set(here.id, limit() + TURNS)
    if (yourCount() < limit()) loadEarlier()
    soon()
  }
  note = el('p', 'chat-note')
  list = el('div', 'chat-list')
  typing = el('div', 'chat-typing')
  watcher = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) near[isIntersecting ? 'add' : 'delete'](target)
    pump()
  }, { root: scroll, rootMargin: `${NEAR}px 0px` })
  scroll.append(earlier, note, list, typing)
  pill = button('new chat-new', '↓ 新訊息')
  pill.hidden = true
  pill.onclick = () => { toBottom(); scroll.focus({ preventScroll: true }) }
  scroll.addEventListener('scroll', () => {
    stuck = atBottom()
    if (stuck) pill.hidden = true
    pendingBar()
    settle()
  }, { passive: true })
  wrap.append(scroll, pill)
  composer = createComposer({
    view: () => here?.view,
    agents: () => subagent.current().list,
    large: () => subagent.current().large,
    deliver,
    restored: () => here ? told.waiting(here.id) : [],
    skipRestored: () => told.skip(here.id),
    openModels: () => act(here.id, 'send', { uuid: crypto.randomUUID(), text: '/model' }),
    setModel: async model => (await act(here.id, 'model', { model })).error ?? '',
    interrupt: async () => (await act(here.id, 'interrupt', {})).error ?? '',
    setMode: (session, mode) => act(session, 'mode', { mode }),
    toCards: () => list.querySelector('.ask-card')?.scrollIntoView({ block: 'nearest' }),
    pausable: on => mainAgent.setPause(on, () => composer.askInterrupt()),
  })
  root.append(head, wrap, composer.root)
  // the title row is as tall as the one next to it, which depends on a size this column cannot ask about
  requestAnimationFrame(() => {
    const beside = $('L').querySelector('.head')
    if (beside) new ResizeObserver(() => root.style.setProperty('--head', `${beside.offsetHeight}px`)).observe(beside)
  })
  mainAgent.onSteps(feed)
  flights = createFlights({ agents: () => subagent.current().list, large: () => subagent.current().large, changed: soon })
  // what came while the window was in the background does not fly afterwards
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || !here) return
    here.flight.primed = false
    soon()
  })
  told.onChange(soon)
  subagent.onChange(() => { if (!subagent.current().large) filtered = false; soon() })
  new ResizeObserver(() => {
    // a new width wraps differently: what is too long is judged again
    if (scroll.clientWidth !== width) {
      width = scroll.clientWidth
      for (const node of list.querySelectorAll('.msg')) measure(node)
    }
    if (stuck) toBottom()
    pendingBar()
    settle()
  }).observe(scroll)
  setInterval(() => { if (here) { paintTyping(); if (stuck) toBottom() } }, 1000)
}

function setFilter(one) {
  if (filtered === one) return
  filtered = one
  stuck = true
  soon()
}

export function render() {
  const id = app.selected()?.id ?? null
  if (id !== (here?.id ?? null)) {
    here = id && newSession(id)
    filtered = false
    stuck = true
    flights.clear()
    list.replaceChildren()
    watcher.disconnect()
    near.clear()
    pill.hidden = true
    watch()
  }
  composer.show(id)
  soon()
}

const atBottom = () => scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - 14
function toBottom() {
  stuck = true
  scroll.scrollTop = 1e9
  pill.hidden = true
}
function pendingBar() {
  const cards = [...list.querySelectorAll('.ask-card')]
  const bottom = scroll.getBoundingClientRect().bottom
  // shown while a card is below what you are looking at
  composer.pendingCards(cards.some(c => c.getBoundingClientRect().top > bottom - 40) ? cards.length : 0)
}
function soon() {
  frame ||= requestAnimationFrame(() => { frame = 0; paint() })
}

const clock = t => { const d = new Date(t); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` }

function large() {
  const { list: agents, large: open } = subagent.current()
  return open ? agents.find(a => a.id === open) : null
}

function paintFilter() {
  const one = large()
  if (!one) filtered = false
  setAttr(allButton, 'aria-pressed', !filtered)
  setAttr(oneButton, 'aria-pressed', filtered)
  allButton.disabled = false
  oneButton.disabled = !one
  return filtered ? one : null
}

function paint() {
  const filter = paintFilter()
  composer.update()
  if (!here) {
    list.replaceChildren()
    earlier.hidden = true
    setText(note, app.data?.ready ? '還沒有對話' : '讀取中…')
    note.hidden = false
    typing.replaceChildren()
    composer.pendingCards(0)
    return
  }
  const view = here.view
  // twenty of your messages to begin with: fetch further back until they are here
  if (hasOlder() && yourCount() < limit() && !here.loadFailed) loadEarlier()
  const outbox = [...(view?.outbox ?? []).filter(o => o.state !== 'failed'), ...here.local,
    ...here.unsent.failed.filter(o => !retrying.has(o.uuid))]
  const steps = [...here.steps.values()]
  const said = { steps, outbox, notes: view?.notes ?? [], lives: [...here.lives.values()], agents: subagent.current().list, turns: limit() }
  const { items, more } = chatItems({ ...said, filter })
  // lights fly for everything, also while the list shows one subagent only
  fly(filter ? chatItems(said).items : items, steps)
  for (const [key, piece] of here.lives) if (liveWritten(steps, piece)) here.lives.delete(key)
  const cards = view?.cards ?? [] // never filtered away: they wait for you
  for (const card of cards) items.push({ type: 'card', key: `c${card.id}`, card })
  if (view?.waitingElsewhere) items.push({ type: 'elsewhere', key: 'elsewhere' })

  const follow = stuck || forceBottom
  // reading further up: what you are looking at stays where it is, whatever is added above it
  const edge = scroll.getBoundingClientRect().top
  const anchors = follow ? [] : [...list.children].map(n => [n, n.getBoundingClientRect()])
    .filter(([, r]) => r.bottom > edge + 1).map(([n, r]) => [n, r.top])
  // fetched words make a bubble grow downward: hold the first one that starts in view, not the one cut off above
  if (arrived) anchors.sort(([, a], [, b]) => (a < edge) - (b < edge))
  arrived = false
  reconcile(list, items, create, update)
  markFlying()
  for (const node of list.querySelectorAll('.msg:not([data-measured])')) measure(node)
  earlier.hidden = !(more || hasOlder()) || !!filter
  setText(note, here.error ? '讀不到這個 session 的紀錄' : items.length || filter ? ''
    : !here.epoch ? '讀取中…' : view?.can ? '還沒有對話，在下面輸入第一句話' : '還沒有對話')
  note.hidden = !note.textContent
  paintTyping()
  const anchor = anchors.find(([n]) => n.isConnected)
  if (anchor) scroll.scrollTop += anchor[0].getBoundingClientRect().top - anchor[1]
  // only something newer than all you have had is a new message; older ones being loaded are not
  const latest = items.reduce((most, i) => Math.max(most, i.card?.t ?? i.t ?? 0), 0)
  if (follow) toBottom()
  else if (here.latest && latest > here.latest) pill.hidden = false
  here.latest = Math.max(here.latest ?? 0, latest)
  forceBottom = false
  pendingBar()
  settle()
}

function fly(items, steps) {
  const ready = !!here.epoch && !!here.view && !here.lost.steps && !here.lost.view
  flights.launch(flightsFor(here.flight, items, { steps, agents: subagent.current().list, ready, off: flights.off(), now: Date.now(),
    pressed: new Set(here.local.map(o => o.uuid)), active: flights.count() }))
}

// the bubble of a message on its way has a light border
function markFlying() {
  for (const node of list.children) node.classList.toggle('flying', flights.has(here.flight.ids.get(node.dataset.key)))
}

// what the main agent and each running subagent are doing, at the foot of the list
function paintTyping() {
  const status = app.selected()?.status, info = here.info
  const lines = []
  const since = t => t ? ` ${span((Date.now() - t) / 1000)}` : ''
  if (status === 'busy' && info && !filtered) {
    const state = agentState(status, info)
    lines.push(['', `主 agent ${state.state === 'tool' ? `正在${state.label}` : state.label}${since(state.since)}`])
  }
  const agents = subagent.current(), one = filtered ? large() : null
  const running = order(agents.list).filter(a => isRunning(a) && (!one || a.id === one.id))
  for (const agent of running.slice(0, LINES)) {
    const info = agents.info(agent.id)
    // not on screen as a block: only that it uses a tool is known, not which one or since when
    const state = agent.state === 'tool' && !info?.tool ? { label: '使用工具中' } : statusOf(agent, info)
    lines.push(['sub', `${agent.name} ${state.label}${since(state.since)}`])
  }
  if (running.length > LINES) lines.push(['sub', `還有 ${running.length - LINES} 個 subagent 正在工作`])
  while (typing.children.length > lines.length) typing.lastChild.remove()
  lines.forEach(([kind, words], n) => {
    const line = typing.children[n] ?? typing.appendChild(el('p'))
    line.className = kind
    setText(line, words)
  })
  typing.hidden = !lines.length
}

function create(item) {
  if (item.type === 'card') {
    const mine = here.id
    const node = el('div', 'item waits')
    node.append(createCard(item.card, async body => (await act(mine, 'answer', body)).error ?? ''))
    return node
  }
  return el('div', 'item')
}

function update(node, item) {
  if (item.type === 'card') return
  const sig = signature(item)
  if (node.sig === sig) return
  node.sig = sig
  node.className = `item ${item.type === 'elsewhere' ? 'waits' : item.type}${item.bad ? ' bad' : ''}`
  if (item.type === 'date' || item.type === 'line') node.replaceChildren(el('p', '', item.text))
  else if (item.type === 'elsewhere') node.replaceChildren(el('div', 'ask-card elsewhere-card', '它在另一個視窗等你回應，請到那邊處理'))
  else if (item.type === 'result') fillResult(node, item)
  else if (item.type === 'entry') fillEntry(node, item)
  else fillMessage(node, item)
}

function signature(item) {
  const open = openOf(here.id)
  if (item.type === 'entry') {
    const got = here.details.get(item.step.i)
    return JSON.stringify([here.epoch, item.who, item.t, item.text, item.status, !!item.need, got && (got.failed ? 'failed' : 'got'), open.has(item.key), here.full.has(item.step.i)])
  }
  if (item.type === 'me') return JSON.stringify([item.text, item.to?.name, item.state, item.reason, open.has(item.key), here.full.has(item.step?.i)])
  if (item.type === 'reply') return JSON.stringify([item.live?.text ?? item.step.text, !!item.live, open.has(item.key), here.full.has(item.step?.i)])
  return JSON.stringify([item.text, item.bad, open.has(item.key)])
}

// long words fold at 320px (`short`: 96px); `cut` ones are fetched whole when opened
function folding(key, text, step, short = false) {
  const clip = el('div', short ? 'msg-clip short' : 'msg-clip'), body = el('div', 'md'), more = button('more-full', ''), open = openOf(here.id).has(key)
  const full = open && step ? here.full.get(step.i) : null
  renderMarkdown(body, full?.text ?? text)
  if (full?.over) body.append(el('p', 'log-note', '內容太長，後面沒有顯示'))
  clip.append(body)
  clip.classList.toggle('open', open)
  setText(more, open ? '收合內容' : '看完整內容')
  more.setAttribute('aria-expanded', open)
  more.onclick = async () => {
    const set = openOf(here.id), mine = here, node = more.closest('.item')
    stuck = false
    if (set.has(key)) set.delete(key)
    else {
      if (step?.cut && !mine.full.has(step.i)) {
        setText(more, '讀取中…')
        const res = await fetch(`/api/session/${mine.id}/step/${step.i}?epoch=${mine.epoch}`).catch(() => null)
        const got = res?.ok ? await res.json().catch(() => null) : null
        if (!got) return setText(more, '讀不到這則內容，按一下再試')
        mine.full.set(step.i, got)
      }
      set.add(key)
    }
    if (here !== mine || !node?.isConnected) return soon()
    const edge = scroll.getBoundingClientRect().top, top = node.getBoundingClientRect().top
    paint()
    // its start stays where it was; folding one that began above the view brings the start down to it
    scroll.scrollTop += node.getBoundingClientRect().top - (set.has(key) ? top : Math.max(top, edge))
  }
  more.dataset.always = step?.cut || open ? '1' : ''
  more.hidden = !more.dataset.always
  return [clip, more]
}

// long ones fade out and get the button
function measure(node) {
  const clip = node.querySelector('.msg-clip'), more = node.querySelector('.more-full')
  if (!clip?.clientWidth) return
  const tall = clip.firstElementChild.offsetHeight > (clip.classList.contains('short') ? SHORT : TALL)
  clip.classList.toggle('tall', tall && !clip.classList.contains('open'))
  more.hidden = !(tall || more.dataset.always)
  node.dataset.measured = '1'
}

function fillMessage(node, item) {
  const mine = item.type === 'me', bubble = el('div', 'bubble')
  delete node.dataset.measured
  node.classList.add('msg')
  if (mine && item.to) node.replaceChildren(el('p', 'who', `傳給 ${item.to.name}（請主 agent 轉達）`), bubble)
  else if (mine) node.replaceChildren(bubble)
  else node.replaceChildren(el('p', 'who', `主 agent・${clock(item.t)}`), bubble)
  bubble.append(...folding(item.key, mine ? item.text : item.live?.text ?? item.step.text, item.step))
  if (!mine) return
  const under = el('p', 'under')
  if (item.state === 'opening') under.textContent = '正在開啟 session…'
  else if (item.state === 'queued') under.textContent = '排隊中，等它做完這一步'
  else if (item.state === 'failed') {
    under.classList.add('failed')
    const again = button('retry-send', '再試一次'), entry = item.entry
    again.onclick = () => deliver(entry.text, entry.to, entry.uuid)
    const forgetIt = button('retry-send drop-send', '不用了')
    forgetIt.onclick = () => { unsent.drop(here.id, entry.uuid); soon() }
    under.append(el('span', '', `${item.entry.begun ? '沒有做完' : '沒有送出'}：${item.reason}`), again, forgetIt)
  }
  if (under.textContent) node.append(under)
}

function fillResult(node, item) {
  delete node.dataset.measured
  node.classList.add('msg')
  const box = el('div', 'result-card')
  box.append(...folding(item.key, item.text), el('p', 'result-only', '只在這裡顯示，不會存進對話'))
  node.replaceChildren(box)
}

/* ---------- what agents say to each other ---------- */

const ENDED = { completed: '完成了，沒有留下內容', failed: '失敗，沒有完成', killed: '被停止了' }

// the same bubble as the main agent's reply; a subagent's only differs in colour
function fillEntry(node, item) {
  const bubble = el('div', item.from === 'sub' ? 'bubble sub' : 'bubble'), i = item.step.i
  delete node.dataset.measured
  node.classList.add('msg')
  node.replaceChildren(el('p', 'who', `${item.who}・${clock(item.t)}`), bubble)
  watcher.unobserve(node)
  near.delete(node)
  const none = () => bubble.append(el('p', item.status === 'failed' || item.status === 'killed' ? 'bubble-note bad' : 'bubble-note', ENDED[item.status] ?? '（沒有內容）'))
  if (!item.need) return item.text ? bubble.append(...folding(item.key, item.text, item.step)) : none()
  const got = here.details.get(i)
  if (!got) {
    bubble.append(el('p', 'bubble-note', '讀取中…'))
    node.need = { i, detail: !item.need.content }
    watcher.observe(node) // observing afresh reports where it is now
    return
  }
  if (got.failed) {
    const again = button('more-full', '再試一次')
    again.onclick = () => {
      here.details.delete(i)
      node.need = { i, detail: !item.need.content }
      near.add(node)
      pump()
      soon()
    }
    bubble.append(el('p', 'bubble-note', '讀不到內容'), again)
    return
  }
  const found = item.need.content ? got : got.sections.find(s => s.label === item.need.detail && !s.empty && !s.pending)
  if (!found?.text) return none()
  bubble.append(...folding(item.key, found.text, null, item.from === 'main'))
  if (found.over) bubble.append(el('p', 'log-note', '內容太長，後面沒有顯示'))
}

// fetches for the bubbles near the view, a few at a time
function pump() {
  for (const node of near) {
    if (loading >= LOADS) return
    const { i, detail } = node.need
    if (node.isConnected && here.asked.has(i)) continue // on its way
    near.delete(node)
    if (node.isConnected && !here.details.has(i)) load(here, i, detail)
  }
}

// a subagent's report, or what was sent along with a dispatch or a message
async function load(mine, i, detail) {
  const epoch = mine.epoch
  loading++
  mine.asked.add(i)
  const res = await fetch(`/api/session/${mine.id}/step/${i}${detail ? '/detail' : ''}?epoch=${epoch}`).catch(() => null)
  const got = res?.ok ? await res.json().catch(() => null) : null
  loading--
  mine.asked.delete(i)
  if (mine.epoch === epoch) mine.details.set(i, got ?? { failed: true })
  if (here === mine) {
    arrived = true
    soon()
    pump()
  } else if (here) pump()
}
