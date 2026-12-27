// Main agent column: the selected session's state, thinking orb, turn times and live action log.
import { $, el, button, setText, setAttr } from './dom.js'
import { BIG } from './orb.js'
import { agentState, glimpse, turnTimes, span } from './plain-tool.js'
import { createLog } from './log-view.js'
import { addBall, addWriter } from './orbs.js'

const NO_LOG = '讀不到這個 session 的紀錄'
// the chat is made from the same steps: it is handed what arrives here
let listener = () => {}
export const onSteps = next => { listener = next }
let app, ball, line, times, parts, log, look, writer
let view = null // the session on screen: replaced as a whole when the selection changes
// 中斷 does what the one by the message box does, which says when
let pause, interrupt = () => {}
export function setPause(on, run) {
  interrupt = run
  if (!pause) return
  pause.disabled = !on
  pause.title = on ? '' : '目前沒有在工作'
}

export function mount(context) {
  app = context
  const root = $('L'), head = el('div', 'head')
  log = createLog({ label: '主 agent的動作紀錄', status: () => app.selected()?.status, onChange: () => writer?.soon(), errorText: NO_LOG })
  head.append(el('h2', '', '主 agent'), log.foldAll)
  ball = el('div', 'ball')
  const info = el('div', 'info'), text = el('div'), stop = button('stop', '停止')
  pause = button('pause', '中斷')
  stop.disabled = true
  stop.title = '之後才會開放'
  pause.disabled = true
  pause.onclick = () => interrupt()
  line = el('i')
  text.append(el('b', '', '主 agent'), line)
  times = el('div', 'sum')
  const words = el('p'), bar = el('div', 'bar')
  words.append(el('span'), el('span'))
  bar.append(el('span'), el('span'))
  times.append(words, bar)
  parts = { info, words, bar }
  info.append(text, pause, stop, times)
  root.append(head, ball, info, log.wrap)

  look = addBall({ el: ball, pts: BIG, radius: r => Math.min(r * .82, 170),
    get: () => {
      if (!view) return null
      const { ball: state, kind } = agentState(app.selected()?.status, log.info)
      const quick = glimpse(state, log.quick, performance.now())
      return { id: view.id, state: quick ? 'tool' : state, kind: quick ?? kind, pal: -1, ready: !!log.info }
    } })
  writer = addWriter(paintText)
}

export function render() {
  const session = app.selected(), id = session?.id ?? null
  if (id === (view?.id ?? null)) { if (view) writer.soon(); return }
  view?.source?.close()
  clearTimeout(view?.retry)
  view = id && { id, source: null, after: '', retry: 0 }
  log.show(id, `/api/session/${id}`)
  look.reset()
  setText(line, '')
  line.title = ''
  for (const node of [...parts.words.children]) setText(node, '')
  for (const node of parts.bar.children) node.style.width = '0'
  setAttr(parts.info, 'data-s', '')
  writer.soon()
  if (view) {
    connect(view)
    paintText()
  }
}

function connect(mine) {
  const source = new EventSource(`/api/session/${mine.id}/events${mine.after && `?after=${mine.after}`}`)
  mine.source = source
  source.onmessage = event => {
    if (view !== mine || mine.source !== source) return // left over from another session
    mine.after = event.lastEventId || mine.after
    const message = JSON.parse(event.data)
    log.receive(message)
    listener(mine.id, message)
  }
  // the browser retries by itself unless the server refused; then try again shortly
  source.onerror = () => {
    if (view !== mine) return
    listener(mine.id, { lost: true }) // what comes back after this is not news
    if (source.readyState !== EventSource.CLOSED) return
    if (!log.info) { log.error = true; writer.soon() }
    clearTimeout(mine.retry)
    mine.retry = setTimeout(() => { if (view === mine) connect(mine) }, 2000)
  }
}

function paintText() {
  if (!view) return
  log.update()
  const status = app.selected()?.status, info = log.info
  if (!info) {
    setText(line, log.error ? NO_LOG : '讀取中…')
    return
  }
  const now = Date.now(), state = agentState(status, info)
  setText(line, state.since ? `${state.label}　${span((now - state.since) / 1000)}` : state.label)
  const hint = state.title ?? state.label
  if (line.title !== hint) line.title = hint
  setAttr(parts.info, 'data-s', state.tone || state.state)
  if (!info.start) return
  const { total, think, tool } = turnTimes(status, info, now)
  setText(parts.words.firstChild, `這一輪 ${span(total)}`)
  setText(parts.words.lastChild, `思考 ${span(think)}・工具 ${span(tool)}`)
  parts.bar.firstChild.style.width = (think / total * 100).toFixed(2) + '%'
  parts.bar.lastChild.style.width = (tool / total * 100).toFixed(2) + '%'
}
