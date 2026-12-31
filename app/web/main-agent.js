// Main agent column, the title row: thinking orb, what it is doing and how long this turn has taken.
// The column's one connection lives here; communication.js draws the conversation from the same steps.
import { $, el, setText, setAttr } from './dom.js'
import { SMALL } from './orb.js'
import { agentState, glimpse, turnTimes, span } from './plain-tool.js'
import { openStream } from './stream.js'
import { addBall, addWriter } from './orbs.js'

const NO_LOG = '讀不到這個 session 的紀錄'
// the conversation is made from the same steps: it is handed what arrives here
let listener = () => {}
export const onSteps = next => { listener = next }
let app, ball, head, line, turn, look, writer
let view = null // the session on screen: replaced as a whole when the selection changes

export function mount(context) {
  app = context
  head = el('div', 'head main-head')
  ball = el('div', 'ball')
  const words = el('div', 'main-words')
  line = el('i')
  turn = el('small')
  words.append(el('h2', '', '主 agent'), line, turn)
  head.append(ball, words)
  $('L').append(head)

  look = addBall({ el: ball, pts: SMALL, radius: r => r * .86,
    get: () => {
      if (!view) return null
      const { ball: state, kind } = agentState(app.selected()?.status, view.info)
      const quick = glimpse(state, view.quick, performance.now())
      return { id: view.id, state: quick ? 'tool' : state, kind: quick ?? kind, pal: -1, ready: !!view.info }
    } })
  writer = addWriter(paintText)
}

export function render() {
  const id = app.selected()?.id ?? null
  if (id === (view?.id ?? null)) { if (view) writer.soon(); return }
  view?.source?.close()
  clearTimeout(view?.retry)
  // info: what is going on; seen: the steps that have arrived; quick: an action over before it was seen
  view = id && { id, source: null, after: '', retry: 0, info: null, error: false, epoch: null, seen: new Set(), quick: null }
  look.reset()
  for (const node of [line, turn]) { setText(node, ''); node.title = '' }
  setAttr(head, 'data-s', '')
  if (view) {
    connect(view)
    paintText()
  }
}

function connect(mine) {
  const source = openStream('main', mine.id, { after: mine.after })
  mine.source = source
  source.onmessage = event => {
    if (view !== mine || mine.source !== source) return // left over from another session
    mine.after = event.lastEventId || mine.after
    const message = JSON.parse(event.data)
    receive(mine, message)
    listener(mine.id, message)
  }
  // it goes on by itself unless the server refused; then try again shortly
  source.onerror = () => {
    if (view !== mine) return
    listener(mine.id, { lost: true }) // what comes back after this is not news
    if (source.readyState !== EventSource.CLOSED) return
    if (!mine.info) { mine.error = true; writer.soon() }
    clearTimeout(mine.retry)
    mine.retry = setTimeout(() => { if (view === mine) connect(mine) }, 2000)
  }
}

// one update from the server: { epoch, reset, first, steps, now } or { error }
function receive(mine, message) {
  mine.error = !!message.error
  writer.soon()
  if (message.error) return
  if (message.reset && message.epoch !== mine.epoch) mine.seen.clear()
  mine.epoch = message.epoch
  mine.info = message.now
  for (const step of message.steps) {
    // over before anyone saw it run: the ball still gets to show it
    if (!message.reset && step.k === 'tool' && step.res && !mine.seen.has(step.i) && Date.now() - step.end < 3000) mine.quick = { name: step.name, at: performance.now() }
    mine.seen.add(step.i)
  }
}

function paintText() {
  if (!view) return
  const status = app.selected()?.status, { info } = view
  if (!info) {
    setText(line, view.error ? NO_LOG : '讀取中…')
    return
  }
  const now = Date.now(), state = agentState(status, info)
  setText(line, state.since ? `${state.label}　${span((now - state.since) / 1000)}` : state.label)
  const hint = state.title ?? state.label
  if (line.title !== hint) line.title = hint
  setAttr(head, 'data-s', state.tone || state.state)
  if (!info.start) return
  const { total, think, tool } = turnTimes(status, info, now)
  setText(turn, `這一輪 ${span(total)}`)
  const parts = `思考 ${span(think)}・工具 ${span(tool)}`
  if (turn.title !== parts) turn.title = parts
}
