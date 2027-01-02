// The selected session: your conversation with it, in the main agent column; what goes between it and its
// subagents, in the right column; and the input area below the two agent columns.
import { $, el, button, setText, reconcile } from './dom.js'
import { chatItems, liveWritten } from './chat.js'
import { render as renderMarkdown } from './markdown.js'
import { stepRow, span, isLive } from './plain-tool.js'
import { createActionRows, newRow, fillRow } from './action-rows.js'
import { createComposer } from './composer.js'
import { createDock, forget, settle } from './requests.js'
import * as mainAgent from './main-agent.js'
import * as subagent from './subagent.js'
import * as rightPanel from './right-panel.js'
import { createPane } from './scroll-pane.js'
import { createTalk } from './talk.js'
import { createFlights } from './flights.js'
import { newFlightMemory, flightsFor, flightItems, forgetSteps } from './flight-rules.js'
import { addWriter } from './orbs.js'
import { told } from './told.js'
import { parseCommand } from './command-list.js'
import { pictures } from './images.js'

const TURNS = 20, TALL = 320, SHORT = 96, SECTION = 260
let app, conn = '', input, chatPane, talkPane, composer, dock
let here = null // the session on screen: replaced as a whole when the selection changes
let frame = 0, forceBottom = false
let tickers = [] // times that are still running
let flights
// per session: how far back, what you unfolded, the key a reply had while its words were arriving,
// where you were between the agents and what was fetched for it
const limits = new Map(), opened = new Map(), folds = new Map(), aliases = new Map(), places = new Map(), fetched = new Map()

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

const remembered = (map, id, make) => { let got = map.get(id); if (!got) map.set(id, got = make()); return got }
const openOf = id => remembered(opened, id, () => new Set())
// actions: details shown, long sections shown whole, steps of unfolded blocks, details inside a block folded again
const foldOf = id => remembered(folds, id, () => ({ details: new Set(), full: new Set(), runs: new Set(), tucked: new Set() }))
const newSession = (id, cache = remembered(fetched, id, () => ({ epoch: null, full: new Map(), details: new Map() }))) => ({
  id, steps: new Map(), epoch: null, first: 0, loading: false, loadFailed: false,
  view: null, lives: new Map(), local: [], unsent: unsent.read(id), cache, full: cache.full, details: cache.details, asked: new Set(), error: false,
  // what the action lines need
  actions: { base: `/api/session/${id}`, epoch: null, fold: foldOf(id), details: new Map() },
  keys: remembered(aliases, id, () => new Map()),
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

// the main agent column's steps: the conversation is made from them
function feed(id, message) {
  if (!here || id !== here.id) return
  if (message.lost) {
    here.flight.primed = false
    here.lost.steps = true
    return
  }
  here.lost.steps = false
  if (message.reset) here.flight.primed = false // history, however new it looks
  if (message.reset && message.epoch !== here.epoch) {
    forgetSteps(here.flight)
    if (here.epoch !== null) here.keys.clear() // step numbers mean other steps now
  }
  here.error = !!message.error
  if (message.error) return soon()
  const gap = message.reset && message.epoch === here.epoch && message.steps.length
    && message.steps[0].i > Math.max(-1, ...here.steps.keys()) + 1
  if ((message.reset && message.epoch !== here.epoch) || gap) {
    here.steps.clear()
    here.actions.details.clear()
    // step numbers of the same reading still mean the same steps
    if (here.cache.epoch !== message.epoch) {
      here.full.clear()
      here.details.clear()
    }
  }
  here.cache.epoch = message.epoch
  here.epoch = here.actions.epoch = message.epoch
  here.first = message.first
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

let actions
function loadOlder() {
  here.flight.primed = false
  limits.set(here.id, limit() + TURNS)
  if (yourCount() < limit()) loadEarlier()
  soon()
}

export function mount(context) {
  app = context
  chatPane = createPane({ label: '和 agent 的對話', onEarlier: loadOlder, onWidth: list => {
    for (const node of list.querySelectorAll('.msg')) measure(node)
    measureSections([...list.querySelectorAll('.sec')])
  } })
  $('L').append(chatPane.wrap)
  talkPane = createTalk({
    here: () => here,
    soon,
    isOpen: key => openOf(here.id).has(key),
    folding,
    measure: (list, fresh) => { for (const node of list.querySelectorAll(fresh ? '.msg:not([data-measured])' : '.msg')) measure(node) },
    onEarlier: loadOlder,
  })
  rightPanel.pane('talk').append(talkPane.pane.wrap)

  actions = createActionRows({
    alive: mine => here?.actions === mine,
    resize: (mine, node, change) => chatPane.holdAt(node, change),
    arrive: (mine, change) => chatPane.arrive(change),
    find: i => chatPane.list.querySelector(`.act[data-key="s${i}"]`),
    measure: measureSections,
  })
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
  })
  dock = createDock()
  composer.root.prepend(dock.root)
  input = $('talk')
  input.append(composer.root)
  // a button that moved must not take a press aimed at what was there before
  new ResizeObserver(() => settle()).observe(composer.root)
  $('view').addEventListener('scroll', () => settle(), { passive: true })

  mainAgent.onSteps(feed)
  flights = createFlights({ agents: () => subagent.current().list, large: () => subagent.current().large, changed: soon })
  // what came while the window was in the background does not fly afterwards
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || !here) return
    here.flight.primed = false
    soon()
  })
  told.onChange(soon)
  subagent.onChange(soon)
  addWriter(() => { for (const write of tickers) write() })
}

export function render() {
  const id = app.selected()?.id ?? null
  if (id !== (here?.id ?? null)) {
    if (here) places.set(here.id, talkPane.pane.place())
    here = id && newSession(id)
    flights.clear()
    chatPane.reset()
    talkPane.reset(places.get(id))
    dock.clear()
    tickers = []
    watch()
  }
  input.hidden = !id
  composer.show(id)
  soon()
}

function soon() {
  frame ||= requestAnimationFrame(() => { frame = 0; paint() })
}

const clock = t => { const d = new Date(t); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` }

function paint() {
  composer.update()
  if (!here) {
    chatPane.list.replaceChildren()
    talkPane.pane.list.replaceChildren()
    tickers = []
    for (const pane of [chatPane, talkPane.pane]) {
      pane.earlier.hidden = true
      setText(pane.note, app.data?.ready ? '還沒有對話' : '讀取中…')
      pane.note.hidden = false
    }
    dock.clear()
    return
  }
  const view = here.view
  // twenty of your messages to begin with: fetch further back until they are here
  if (hasOlder() && yourCount() < limit() && !here.loadFailed) loadEarlier()
  // one line for one message: the answer to a send and the news of its state come in either order, and a failure says more
  const outbox = [...new Map([...(view?.outbox ?? []).filter(o => o.state !== 'failed'), ...here.local,
    ...here.unsent.failed.filter(o => !retrying.has(o.uuid))].map(o => [o.uuid, o])).values()]
  const steps = [...here.steps.values()]
  const fold = here.actions.fold
  pinSelected(fold)
  const { items, talk, more } = chatItems({ steps, outbox, notes: view?.notes ?? [], lives: [...here.lives.values()], agents: subagent.current().list,
    turns: limit(), live: isLive(app.selected()?.status), keys: here.keys,
    // an action you have open never gets folded away under you: its block opens, and stays open
    isRunOpen: run => {
      if (run.some(step => fold.details.has(step.i) && !fold.tucked.has(step.i))) for (const step of run) fold.runs.add(step.i)
      return run.some(step => fold.runs.has(step.i))
    } })
  // lights fly for everything, whichever tab is shown
  fly(flightItems({ items, talk }), steps)
  for (const [key, piece] of here.lives) if (liveWritten(steps, piece)) here.lives.delete(key)

  const at = chatPane.begin(forceBottom)
  forceBottom = false
  tickers = []
  const fresh = [] // detail sections to measure once they are on the page
  reconcile(chatPane.list, items, () => el('div', 'item'), (node, item) => update(node, item, fresh))
  for (const node of chatPane.list.querySelectorAll('.msg:not([data-measured])')) measure(node)
  measureSections(fresh)
  // what stands around a list: the button for older messages, and what an empty one says
  const trouble = here.error ? '讀不到這個 session 的紀錄' : '', waiting = !here.epoch ? '讀取中…' : ''
  const dress = (pane, listed, none) => {
    pane.earlier.hidden = !(more || hasOlder())
    setText(pane.note, trouble || (listed.length ? '' : waiting || none))
    pane.note.hidden = !pane.note.textContent
  }
  dress(chatPane, items, view?.can ? '還沒有對話，在下面輸入第一句話' : '還沒有對話')
  talkPane.paint(talk, () => dress(talkPane.pane, talk, '這個對話還沒有用到 subagent'))
  markFlying()
  // the cards wait above the message box, not in the list
  const session = here.id
  dock.paint(view?.cards ?? [], !!view?.waitingElsewhere, async body => (await act(session, 'answer', body)).error ?? '')
  // only something newer than all you have had is a new message; more of the process is not
  chatPane.end(at, items.reduce((most, i) => i.type === 'me' || i.type === 'reply' ? Math.max(most, i.t) : most, 0))
  settle()
}

// lines with selected words must not be folded away under you
function pinSelected(fold) {
  const picked = getSelection()
  if (picked.isCollapsed || !picked.getRangeAt(0).intersectsNode(chatPane.list)) return
  for (const node of chatPane.list.querySelectorAll('.rows > [data-key]')) {
    if (picked.getRangeAt(0).intersectsNode(node)) fold.runs.add(Number(node.dataset.key.slice(1)))
  }
}

function fly(items, steps) {
  const ready = !!here.epoch && !!here.view && !here.lost.steps && !here.lost.view
  flights.launch(flightsFor(here.flight, items, { steps, agents: subagent.current().list, ready, off: flights.off(), now: Date.now(),
    pressed: new Set(here.local.map(o => o.uuid)), active: flights.count() }))
}

// the bubble of a message on its way has a light border
function markFlying() {
  for (const node of [...chatPane.list.children, ...talkPane.pane.list.children]) node.classList.toggle('flying', flights.has(here.flight.ids.get(node.dataset.key)))
}

function update(node, item, fresh) {
  if (item.type === 'proc') return fillProcess(node, item, fresh)
  const sig = signature(item)
  if (node.sig === sig) return
  node.sig = sig
  node.className = `item ${item.type}${item.bad ? ' bad' : ''}${node.classList.contains('flying') ? ' flying' : ''}`
  if (item.type === 'date' || item.type === 'line') node.replaceChildren(el('p', '', item.text))
  else if (item.type === 'result') fillResult(node, item)
  else fillMessage(node, item)
}

function signature(item) {
  const whole = openOf(here.id).has(`${item.key}/full`)
  const shown = item.step?.img && [here.epoch, item.step.img]
  if (item.type === 'me') return JSON.stringify([item.text, item.to?.name, item.state, item.reason, whole, here.full.has(item.step?.i), shown])
  if (item.type === 'reply') return JSON.stringify([item.live?.text ?? item.step.text, !!item.live, item.t, whole, here.full.has(item.step?.i), shown])
  return JSON.stringify([item.text, item.bad, whole])
}

/* ---------- thinking and actions ---------- */

// one block of the process: a line that sums it up, and the actions that are shown
function fillProcess(node, item, fresh) {
  node.className = 'item proc'
  let head = node.querySelector(':scope > .run'), rows = node.querySelector(':scope > .rows')
  if (!rows) node.append(rows = el('div', 'rows'))
  if (!item.run) head?.remove()
  else {
    if (!head) {
      head = button('run', '')
      head.onclick = () => toggleRun(head)
      node.prepend(head)
    }
    const { run } = item, sig = `${run.open}\n${run.words}\n${run.ms}\n${run.failed}`
    head.steps = run.steps
    if (head.sig !== sig) {
      head.sig = sig
      const arrow = el('span', 'arrow', run.open ? '▾' : '▸'), words = el('span', 'col', `${run.words}・${span(run.ms / 1000)}`)
      arrow.setAttribute('aria-hidden', 'true')
      if (run.failed) words.append(el('span', 'failed', `・${run.failed} 個失敗`))
      head.replaceChildren(arrow, words)
      head.setAttribute('aria-expanded', run.open)
    }
  }
  const working = isLive(app.selected()?.status), mine = here.actions
  reconcile(rows, item.rows, entry => entry.step.k === 'tool' ? actions.create(mine) : newRow(), (box, entry) => {
    const action = entry.step.k === 'tool', row = action ? box.firstElementChild : box
    row.dataset.inner = entry.inner ? '1' : ''
    const write = () => {
      const data = stepRow(entry.step, Date.now(), working)
      fillRow(row, data)
      return data.running
    }
    const running = write()
    if (running) tickers.push(write)
    if (!action) return
    box.step = entry.step
    box.running = running
    box.classList.toggle('inner', !!entry.inner)
    actions.paint(mine, box, fresh)
  })
}

function toggleRun(head) {
  const fold = here.actions.fold, was = head.getAttribute('aria-expanded') === 'true'
  for (const step of head.steps) {
    // closing a block also tucks away the details inside it; they are still open when you come back
    if (was) { fold.runs.delete(step.i); if (fold.details.has(step.i)) fold.tucked.add(step.i) }
    else { fold.runs.add(step.i); fold.tucked.delete(step.i) }
  }
  chatPane.holdAt(head, paint)
}

/* ---------- messages ---------- */

// long words fold at 320px (`short`: 96px); `cut` ones are fetched whole when opened
function folding(pane, key, text, step, short = false) {
  const clip = el('div', short ? 'msg-clip short' : 'msg-clip'), body = el('div', 'md'), more = button('more-full', ''), id = `${key}/full`, open = openOf(here.id).has(id)
  const full = open && step ? here.full.get(step.i) : null
  renderMarkdown(body, full?.text ?? text)
  if (full?.over) body.append(el('p', 'log-note', '內容太長，後面沒有顯示'))
  clip.append(body)
  clip.classList.toggle('open', open)
  setText(more, open ? '收合內容' : '看完整內容')
  more.setAttribute('aria-expanded', open)
  more.onclick = async () => {
    const set = openOf(here.id), mine = here, node = more.closest('.item')
    pane.release()
    if (set.has(id)) set.delete(id)
    else {
      if (step?.cut && !mine.full.has(step.i)) {
        setText(more, '讀取中…')
        const res = await fetch(`/api/session/${mine.id}/step/${step.i}?epoch=${mine.epoch}`).catch(() => null)
        const got = res?.ok ? await res.json().catch(() => null) : null
        if (!got) return setText(more, '讀不到這則內容，按一下再試')
        mine.full.set(step.i, got)
      }
      set.add(id)
    }
    if (here !== mine || !node?.isConnected) return soon()
    pane.holdAt(node, paint)
  }
  more.dataset.always = step?.cut || open ? '1' : ''
  more.hidden = !more.dataset.always
  return [clip, more]
}

// the thumbnails of a message: kept while it is drawn again, so that they are not loaded again
function picturesOf(node, step) {
  const shown = step?.img ? `${here.epoch} ${step.i} ${JSON.stringify(step.img)}` : ''
  if (node.shown !== shown) {
    node.shown = shown
    node.pics = shown ? pictures({ base: `/api/session/${here.id}/step/${step.i}`, epoch: here.epoch, list: step.img }) : null
  }
  return node.pics
}

// long ones fade out and get the button
function measure(node) {
  const clip = node.querySelector('.msg-clip'), more = clip?.nextElementSibling
  if (!clip?.clientWidth) return
  const tall = clip.firstElementChild.offsetHeight > (clip.classList.contains('short') ? SHORT : TALL)
  clip.classList.toggle('tall', tall && !clip.classList.contains('open'))
  more.hidden = !(tall || more.dataset.always)
  node.dataset.measured = '1'
}
// the same for the parts of an action's detail; everything is measured before anything changes
function measureSections(nodes) {
  const tall = nodes.map(node => node.querySelector('.clip').firstElementChild.offsetHeight > SECTION)
  nodes.forEach((node, n) => {
    node.classList.toggle('tall', tall[n])
    node.querySelector(':scope > .more-full').hidden = !tall[n]
  })
}

function fillMessage(node, item) {
  const mine = item.type === 'me', bubble = el('div', 'bubble')
  delete node.dataset.measured
  node.classList.add('msg')
  if (mine && item.to) node.replaceChildren(el('p', 'who', `傳給 ${item.to.name}（請主 agent 轉達）`), bubble)
  else if (mine) node.replaceChildren(bubble)
  else node.replaceChildren(el('p', 'who', clock(item.t)), bubble)
  bubble.append(...folding(chatPane, item.key, mine ? item.text : item.live?.text ?? item.step.text, item.step))
  const pics = picturesOf(node, item.step)
  if (pics) {
    bubble.append(pics)
    pics.link(bubble.querySelector('.md'))
  }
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
  box.append(...folding(chatPane, item.key, item.text), el('p', 'result-only', '只在這裡顯示，不會存進對話'))
  node.replaceChildren(box)
}
