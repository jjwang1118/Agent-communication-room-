// Terminal block: the terminals of the current project, one shown at a time.
import { $, el, button, setText, reconcile } from './dom.js'
import { createMenu } from './menu.js'
import { createSender } from './terminal-send.js'
import { align } from './terminal-align.js'
import { neighbour } from './terminal-next.js'
import { loadLibs, createView, createSearch } from './terminal-view.js'

const MIN = 140, STEP = 20, WAIT = 1000, SETTLED = 150, ENDED = '終端機已結束，按任意鍵關閉'
const OFFLINE = '和操作台的連線中斷了，連回後會自動接上'
const CRASHED = '終端機意外中止，裡面的程式已經結束'
const PROBLEM = {
  package: '終端機需要的套件還沒安裝',
  folder: '這個資料夾不在這台電腦上，不能開終端機',
}
const sender = createSender(() => say('剛才打的字沒有送出'))
const views = new Map() // terminal id -> its view
const lists = new Map() // project key -> what the server last said about it
const active = new Map(load()) // project key -> terminal id
let app, libs = null, loading = true
let watched = '', seen = null, shownId = '' // the project asked about; how many terminals it had
let closing = '', userOpened = false, wantFocus = false, pendingAdd = null, creating = false, failed = null, timer = null, fitting = null, renaming = '', listing = false
let fresh = null // the one just made here, until the server's list has it
let lost = false // was connected before, and is not now
let box, grip, name, plus, kindsButton, clearButton, closeButton, body, list, overlay, messageText, retry, note, search, menu, panel, dialog

function load() {
  try { return JSON.parse(sessionStorage.getItem('terminals')) ?? [] } catch { return [] }
}
// stays the same through a reload: whose width counts goes by it
const windowId = (() => {
  try {
    const id = sessionStorage.getItem('window') ?? crypto.randomUUID()
    sessionStorage.setItem('window', id)
    return id
  } catch { return '' }
})()
const projectKey = () => (app.settings.all ? app.selected()?.key : app.settings.project) ?? ''
const info = () => lists.get(watched)
const terms = () => info()?.terms ?? []
const current = () => terms().find(t => t.id === active.get(watched)) ?? terms().at(-1)
const currentView = () => views.get(current()?.id)

// kept for after a reload; no id: forgotten
function activate(id, project = watched) {
  if (id) active.set(project, id)
  else active.delete(project)
  try { sessionStorage.setItem('terminals', JSON.stringify([...active])) } catch {}
}

function say(text) {
  note.textContent = text
  note.hidden = false
  clearTimeout(note.timer)
  note.timer = setTimeout(() => { note.hidden = true }, 6000)
}

function confirmPaste(lines) {
  dialog.firstChild.textContent = `要貼上 ${lines} 行嗎？每一行都可能直接執行`
  dialog.returnValue = ''
  dialog.showModal()
  return new Promise(resolve => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'yes'), { once: true }))
}

const viewHost = {
  input(view, data) {
    const t = terms().find(t => views.get(t.id) === view)
    if (!t || !sender.online) return
    // reports of the terminal itself, such as gaining the focus, are not typing
    const report = /^\x1b(\[[?>]?[\d;]*[cnRIO]|\[\?[\d;]*\$y|P|\])/.test(data)
    // any key closes one that has ended
    if (t.status === 'dead') return void (report || sender.post('close', { id: t.id }).catch(() => {}))
    if (report) return sender.input(t.id, data, undefined, true)
    // the terminal changes size when the host says, in step with the output
    sender.input(t.id, data, view.room() ?? { cols: view.term.cols, rows: view.term.rows })
  },
  confirm: confirmPaste,
  search: () => search.open(),
  note: say,
  searching: () => search.isOpen(),
  closeSearch: () => search.hide(),
}

function viewOf(id) {
  let view = views.get(id)
  if (!view && libs) {
    view = createView(libs, info()?.build, viewHost)
    view.node.hidden = true
    body.append(view.node)
    views.set(id, view)
  }
  return view
}

// the space changed, or another terminal came to the front; a drag is one change, not dozens
function fit() {
  clearTimeout(fitting)
  fitting = setTimeout(askSize, SETTLED)
}
async function askSize() {
  const t = current(), view = currentView()
  const room = t && view?.room()
  if (!room || !sender.online || (t.cols === room.cols && t.rows === room.rows && view.term.cols === room.cols && view.term.rows === room.rows)) return
  try {
    // when another window typed last its width counts; what the size becomes is said in step with the output
    await sender.post('resize', { id: t.id, ...room })
  } catch {}
}
// after what is still being drawn, which was made for the size before
const resizeInStep = (view, { cols, rows }) => view.term.write('', () => view.resize(cols, rows))

async function create(kind, auto) {
  const project = watched
  if (!project || creating || !sender.online) return
  creating = true
  failed = null
  draw()
  const room = currentView()?.room() ?? { cols: 80, rows: 10 }
  try {
    const res = await sender.post('create', { project, kind, auto, ...room })
    const value = res.status === 204 ? {} : await res.json().catch(() => ({}))
    if (value.id) {
      activate(value.id, project)
      fresh = { project, id: value.id }
    }
    else if (!res.ok && !value.problem) failed = { project, kind, text: value.error ?? '和程式的連線有問題' }
  } catch { failed = { project, kind, text: '和程式的連線有問題' } }
  creating = false
  draw()
}

function open(focus) {
  if (!app.settings.terminal) { app.save({ terminal: true }); userOpened = true }
  if (focus) wantFocus = true
  app.render()
}
function toggle() {
  if (app.settings.terminal) {
    app.save({ terminal: false })
    app.render()
    $('termToggle').focus({ preventScroll: true })
  } else open(true)
}
// when it is gone the one that takes its place gets the focus
function close(id) {
  closing = id
  sender.post('close', { id }).catch(() => {})
}
// ＋ and Ctrl+Shift+`: one more, of the usual kind or the one chosen
function add(kind) {
  const was = app.settings.terminal
  // until the server has said what there is, the wish is kept
  if (!was || !info()) pendingAdd = { kind }
  open(false)
  userOpened = false
  if (was && info() && !info().problem) create(kind)
  wantFocus = true
}

function item(text, action, checked) {
  const node = button('menu-item plain', '')
  node.setAttribute('role', checked === undefined ? 'menuitem' : 'menuitemradio')
  if (checked !== undefined) node.setAttribute('aria-checked', checked)
  node.append(el('span', 'check', checked ? '✓' : ''), el('span', 'name', text))
  node.onclick = () => { menu.close(true); action() }
  return node
}
function showMenu(anchor, nodes) {
  panel.replaceChildren(...nodes)
  menu.open(anchor, () => panel.querySelector('.menu-item'))
}
function kindMenu() {
  const kinds = info()?.kinds ?? []
  showMenu(kindsButton, [el('p', 'menu-title', '新增終端機'), ...kinds.map(k => item(k.label, () => add(k.kind))),
    el('p', 'menu-title', '預設用哪一種'), ...kinds.map(k => item(k.label, () => app.save({ shell: k.kind }), app.settings.shell === k.kind))])
}

function rename(id) {
  renaming = id
  draw()
  const input = list.querySelector('input')
  input?.focus()
  input?.select()
}
function finishRename(input, keep, back) {
  if (!renaming) return
  const id = renaming, value = input.value.trim()
  renaming = ''
  if (keep && value) sender.post('rename', { id, name: value }).catch(() => {})
  draw()
  // not when the user went somewhere else: that is where the focus belongs
  if (back) currentView()?.term.focus()
}

function drawList() {
  const all = terms(), typing = list.querySelector('input'), focused = typing && document.activeElement === typing
  list.hidden = all.length < 2
  const left = all.some(t => t.id === renaming)
  if (renaming && (list.hidden || !left)) {
    // no row to type in any more: what was typed counts if the terminal is still there
    const id = renaming, value = typing?.value.trim()
    renaming = ''
    if (left && value) sender.post('rename', { id, name: value }).catch(() => {})
    if (focused) wantFocus = true
  }
  const at = focused && [typing.selectionStart, typing.selectionEnd]
  listing = true // moving or removing the field takes its focus, which is not the user leaving it
  const items = list.hidden ? [] : all.map(t => ({ key: t.id === renaming ? `${t.id}:name` : t.id, t }))
  reconcile(list, items, ({ t, key }) => {
    if (key !== t.id) {
      const input = el('input', 'term-rename')
      input.value = t.name
      input.maxLength = 40
      input.setAttribute('aria-label', '終端機的名稱')
      input.onkeydown = event => {
        if (event.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return
        event.preventDefault()
        event.stopPropagation()
        finishRename(input, event.key === 'Enter', true)
      }
      input.onblur = () => { if (!listing) finishRename(input, true, false) }
      return input
    }
    const row = button('term-row', '')
    row.onclick = () => { activate(t.id); wantFocus = true; draw() }
    row.oncontextmenu = event => {
      event.preventDefault()
      showMenu(row, [item('改名', () => rename(t.id)), item('關閉', () => close(t.id))])
    }
    return row
  }, (node, { t, key }) => {
    if (key !== t.id) return
    setText(node, t.name)
    node.title = t.name
    node.setAttribute('aria-current', t.id === current()?.id)
  })
  listing = false
  if (focused && typing.isConnected && document.activeElement !== typing) {
    typing.focus()
    typing.setSelectionRange(...at)
  }
}

// puts the block in step with what is known
function draw() {
  const open = app.settings.terminal
  box.hidden = !open
  if (!open) return
  applyHeight(app.settings.terminalHeight)
  const t = current(), view = t && viewOf(t.id), problem = info()?.problem
  // a new one that is on its way comes to the front, not the one before it
  const coming = creating || pendingAdd || (fresh?.project === watched && !terms().some(n => n.id === fresh.id))
  if (t && !coming && active.get(watched) !== t.id) activate(t.id)
  drawList()
  for (const [id, other] of views) if (other !== view) other.node.hidden = true
  if (view) {
    const changed = shownId !== t.id || !view.opened
    view.show()
    view.term.options.disableStdin = !sender.online
    if (changed && view.opened) { if (shownId !== t.id) search.hide(); shownId = t.id; fit() }
    if (wantFocus && !coming && view.opened) {
      wantFocus = false
      userOpened = false
      // in a narrow window the block may be below the fold
      if (innerWidth <= 1000) box.scrollIntoView({ block: 'nearest' })
      view.term.focus()
    }
  }
  setText(name, t?.name ?? '')
  name.title = name.textContent
  clearButton.disabled = closeButton.disabled = !t || !sender.online
  plus.disabled = kindsButton.disabled = !watched || !!problem || !sender.online

  const error = failed?.project === watched ? failed : null
  const crashed = !t && !creating && !problem && info()?.crashed
  const text = !projectKey() ? '先選一個專案，終端機會開在它的資料夾'
    : !t && problem ? PROBLEM[problem]
    : !loading && !libs ? PROBLEM.package
    : error ? `終端機打不開：${error.text}`
    : crashed ? CRASHED
    : lost && !t ? OFFLINE
    : creating || (t && t.status === 'running' && !view?.got) || (!t && !info()) ? '正在啟動…' : ''
  setText(messageText, text)
  retry.hidden = !error && !crashed
  setText(retry, crashed && !error ? '重新開啟' : '再試一次')
  overlay.hidden = !text
  overlay.classList.toggle('over', !!error && !!t)
  autoCreate()
}

// with no terminal yet: at once when the user has opened the block, else after staying a moment
function autoCreate() {
  const wanted = app.settings.terminal && watched && libs && sender.online && info() && !info().problem && !terms().length && !creating && !failed && !info().crashed
  if (!wanted) { clearTimeout(timer); timer = null; return }
  if (userOpened) { userOpened = false; clearTimeout(timer); timer = null; create(undefined, true); return }
  timer ??= setTimeout(() => { timer = null; if (app.settings.terminal && !terms().length) create(undefined, true) }, WAIT)
}

// asks the server about the project on screen, and only while the block is open
function watch() {
  const project = app.settings.terminal ? projectKey() : ''
  // cut off: what is known stays on screen, and is asked for again once connected
  if (lost && project !== watched) { watched = project; renaming = ''; search.hide() }
  // nothing may arrive before there is something to draw it with
  if (project === watched || !sender.online || loading) return
  if (watched && project) userOpened = false
  if (!project) pendingAdd = null
  watched = project
  seen = null
  failed = null
  renaming = ''
  clearTimeout(timer)
  timer = null
  search.hide()
  const have = {}
  for (const t of lists.get(project)?.terms ?? []) if (views.get(t.id)?.seq) have[t.id] = views.get(t.id).seq
  sender.post('watch', { project, have, window: windowId }).catch(() => {})
}

export function connected(id) {
  sender.connect(id)
  lost = false
  watched = ''
  if (app.data) { watch(); draw() }
}
export function disconnected() {
  sender.disconnect()
  lost = true
  if (app.data) draw()
}

function ended(t) {
  const view = views.get(t.id)
  if (t.status !== 'dead' || !view || view.ended || !view.got) return
  view.ended = true
  view.term.write(`\r\n${ENDED}\r\n`)
}

function write(view, data, reply, live) {
  view.term.write('', () => { view.answering = reply })
  view.term.write(data, () => { if (live) sender.drawn(data.length) })
}

export function message(msg) {
  if (msg.type === 'list') {
    const before = lists.get(msg.project)?.terms ?? []
    for (const t of before) {
      if (msg.terms.some(n => n.id === t.id)) continue
      // it had the focus: the one that takes its place gets it
      if (views.get(t.id)?.node.contains(document.activeElement)) wantFocus = true
      views.get(t.id)?.dispose()
      views.delete(t.id)
      if (active.get(msg.project) === t.id) activate(neighbour(before, msg.terms, t.id), msg.project)
      if (closing === t.id) { closing = ''; wantFocus = true }
    }
    if (fresh?.project === msg.project) fresh = null
    lists.set(msg.project, msg)
    if (msg.project !== watched) return
    msg.terms.forEach(ended)
    const gone = seen > 0 && !msg.terms.length && !msg.crashed
    seen = msg.terms.length
    if (msg.terms.length) userOpened = false
    if (pendingAdd && !msg.problem) create(pendingAdd.kind)
    pendingAdd = null
    // the last one is gone: the whole block folds away; not saved, as the user did not choose it
    if (gone && app.settings.terminal) { app.settings.terminal = wantFocus = false; return app.render() }
  } else {
    const view = viewOf(msg.id), t = terms().find(t => t.id === msg.id)
    if (!view) return
    if (msg.type === 'replay') {
      // as part of the stream, so that it stays in order with what is still being drawn
      if (msg.reset) { view.term.write('\x1bc'); view.ended = false }
      resizeInStep(view, msg)
      write(view, msg.data, false, false)
      view.seq = msg.seq
      view.got ||= msg.seq > 0
      if (t) ended(t)
      if (t?.id === current()?.id) view.term.write('', fit)
    } else if (msg.type === 'data') {
      if (msg.seq <= view.seq) return
      view.seq = msg.seq
      view.got = true
      write(view, msg.data, msg.reply, true)
    } else if (msg.type === 'size') {
      view.seq = msg.seq
      resizeInStep(view, msg)
      if (t) Object.assign(t, { cols: msg.cols, rows: msg.rows })
      return
    } else if (msg.type === 'align') {
      view.seq = msg.seq
      view.term.write('', () => align(view.term, msg.row, msg.col))
      return
    } else if (msg.type === 'clear') {
      view.seq = msg.seq
      view.term.write('', () => view.term.clear())
      return
    }
    if (overlay.hidden) return
  }
  draw()
}

const highest = () => Math.max(MIN, Math.round(innerHeight * .6))
function applyHeight(height) {
  const value = Math.round(Math.max(MIN, Math.min(highest(), height)))
  box.style.height = `${value}px`
  grip.setAttribute('aria-valuemax', highest())
  grip.setAttribute('aria-valuenow', value)
  return value
}
const keepHeight = height => app.save({ terminalHeight: applyHeight(height) })

function build() {
  box = $('term')
  grip = el('div', 'term-grip')
  grip.tabIndex = 0
  grip.setAttribute('role', 'separator')
  grip.setAttribute('aria-orientation', 'horizontal')
  grip.setAttribute('aria-label', '調整終端機高度')
  grip.setAttribute('aria-valuemin', MIN)
  const head = el('div', 'term-head')
  name = el('span', 'term-name')
  plus = button('', '＋')
  plus.title = '新增終端機（Ctrl+Shift+`）'
  plus.setAttribute('aria-label', '新增終端機')
  kindsButton = button('', '⌄')
  kindsButton.title = '選擇種類'
  kindsButton.setAttribute('aria-label', '選擇種類')
  kindsButton.setAttribute('aria-haspopup', 'menu')
  clearButton = button('', '清除')
  closeButton = button('', '關閉這個終端機')
  const fold = button('', '收合')
  head.append(el('h2', '', '終端機'), name, plus, kindsButton, clearButton, closeButton, fold)

  const main = el('div', 'term-main')
  body = el('div', 'term-body')
  list = el('div', 'term-list')
  list.setAttribute('aria-label', '終端機清單')
  overlay = el('div', 'term-message')
  overlay.setAttribute('role', 'status')
  messageText = el('p')
  retry = button('', '再試一次')
  overlay.append(messageText, retry)
  note = el('p', 'term-note')
  note.setAttribute('role', 'alert')
  note.hidden = true
  search = createSearch(currentView, () => currentView()?.term.focus())
  body.append(overlay, search.bar, note)
  main.append(body, list)

  dialog = el('dialog', 'term-confirm')
  const form = el('form'), yes = el('button', '', '貼上'), no = el('button', '', '取消')
  form.method = 'dialog'
  yes.value = 'yes'
  no.value = ''
  form.append(yes, no)
  dialog.append(el('p'), form)
  box.append(grip, head, main, dialog)

  panel = el('div', 'swap-menu term-menu')
  panel.setAttribute('role', 'menu')
  panel.setAttribute('aria-label', '終端機')
  const shade = el('div', 'menu-shade')
  panel.hidden = shade.hidden = true
  document.body.append(shade, panel)
  menu = createMenu({ panel, shade })

  plus.onclick = () => add()
  kindsButton.onclick = kindMenu
  clearButton.onclick = () => { sender.post('clear', { id: current().id }).catch(() => {}); currentView()?.term.focus() }
  closeButton.onclick = () => close(current().id)
  fold.onclick = toggle
  retry.onclick = () => { const kind = failed?.kind; failed = null; wantFocus = true; create(kind) }
  // a click beside the text still means: type here
  body.onclick = event => { if (event.target === body || event.target.classList.contains('term-view')) currentView()?.term.focus() }

  grip.onpointerdown = event => {
    const from = event.clientY, height = box.offsetHeight
    event.preventDefault()
    grip.setPointerCapture(event.pointerId)
    grip.onpointermove = move => applyHeight(height + from - move.clientY)
    grip.onlostpointercapture = () => { grip.onpointermove = null; keepHeight(box.offsetHeight) }
  }
  grip.onkeydown = event => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    event.preventDefault()
    keepHeight(box.offsetHeight + (event.key === 'ArrowUp' ? STEP : -STEP))
  }
  addEventListener('resize', () => { if (!box.hidden) applyHeight(app.settings.terminalHeight) })
  new ResizeObserver(() => {
    if (box.hidden) return
    const view = currentView()
    if (view && !view.opened) draw()
    else fit()
  }).observe(body)
}

export function mount(context) {
  app = context
  build()
  // after the header's own handler has switched it
  $('termToggle').title = 'Ctrl+`'
  $('termToggle').addEventListener('click', () => {
    if (!app.settings.terminal) return
    userOpened = wantFocus = true
    watch()
    draw()
  })
  addEventListener('keydown', event => {
    if (!event.ctrlKey || event.altKey || event.code !== 'Backquote') return
    event.preventDefault()
    if (event.repeat) return
    if (event.shiftKey) add()
    else toggle()
  }, true)
  loadLibs().then(found => {
    libs = found
    loading = false
    if (app.data) render()
  })
}

export function render() {
  watch()
  draw()
}
