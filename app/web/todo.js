// The TO DO tab: what is being done now in this project, shared with the agent through plain files.
import { el, button, setText, setAttr, setClass, reconcile, ago } from './dom.js'
import { iconButton } from './icons.js'
import { isSendKey } from './command-list.js'
import * as rightPanel from './right-panel.js'

const NS = 'http://www.w3.org/2000/svg'
const GUARD = 500 // 可以 does nothing this soon after it appears
const DONE_SHOWN = 5
const SENDS = new Set(['start', 'continue', 'rework']) // these tell the main agent, which takes a while
const PARTS = [['what', '做什麼'], ['why', '為什麼'], ['how', '怎麼做']] // the explanation of a thing

let app, conn = '', watched = null, project = null, data = null, view = null
let ui, root, scroller, head, tail, why, sum, fill, count, waiting, removed, empty, list, more, add, addForm, addBox, addBody, addMore, said, undoBar, unread
let held = '' // the id being dragged

// open: id -> 'edit' or 'rework'; kept: rework boxes that stay while another one is opened, so what was typed is not lost
// sending: id -> what is being told; waiting: the other actions not answered yet, done one after another through `line`
const fresh = () => ({ adding: false, explaining: false, open: new Map(), kept: new Set(), ghosts: new Map(), expanded: new Set(), history: new Set(), all: false, undo: null, error: '',
  sending: new Map(), waiting: new Map(), line: Promise.resolve() })

const svg = (tag, attrs) => {
  const node = document.createElementNS(NS, tag)
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value)
  return node
}
const field = (tag, label, max) => {
  const node = el(tag, 'todo-input')
  node.maxLength = max
  node.setAttribute('aria-label', label)
  node.placeholder = label
  return node
}
// the three boxes of the explanation, each under its name
function bodyFields(values = {}) {
  const box = el('div'), fields = {}
  for (const [key, label] of PARTS) {
    const wrap = el('label', 'todo-label', label), input = field('textarea', label, 2000)
    input.placeholder = ''
    input.value = values[key] ?? ''
    wrap.append(input)
    box.append(wrap)
    fields[key] = input
  }
  return { box, fields }
}

// Enter does it (Ctrl+Enter where `many` lines can be written), Esc gives up; the keys of an input method
// choosing words are its own
function keys(node, done, cancel, many) {
  let composing = false
  node.addEventListener('compositionstart', () => { composing = true })
  node.addEventListener('compositionend', () => { composing = false })
  node.addEventListener('keydown', event => {
    if (composing || event.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancel() }
    else if (many ? event.key === 'Enter' && event.ctrlKey : isSendKey(event, composing)) { event.preventDefault(); if (!event.repeat) done() }
  })
}

export function mount(context) {
  app = context
  ui = fresh()
  root = el('div', 'todo')
  scroller = el('div', 'todo-scroll')
  why = el('p', 'todo-why')
  sum = el('div', 'sumup')
  const ring = svg('svg', { viewBox: '0 0 36 36', 'aria-hidden': 'true' })
  fill = svg('circle', { cx: 18, cy: 18, r: 15, pathLength: 100, class: 'ring-done' })
  ring.append(svg('circle', { cx: 18, cy: 18, r: 15 }), fill)
  const words = el('div')
  count = el('b')
  waiting = el('small')
  words.append(count, waiting)
  sum.append(ring, words)
  removed = el('ul', 'removed')
  empty = el('p', 'todo-empty', '還沒有要做的事')
  list = el('ul', 'tasks')
  more = button('see-all', '')
  more.onclick = () => { ui.all = !ui.all; paint() }
  add = button('plus', '＋ 新增一件事')
  add.onclick = () => { ui.adding = true; ui.error = ''; paint(); addBox.focus() }
  const giveUp = () => { closeAdd(); add.focus() }
  addForm = el('div', 'todo-add')
  addBox = field('input', '新增一件事', 200)
  keys(addBox, addOne, giveUp)
  addBody = bodyFields()
  for (const input of Object.values(addBody.fields)) keys(input, addOne, giveUp, true)
  addMore = button('', '加上說明')
  addMore.onclick = () => { ui.explaining = true; paint(); addBody.fields.what.focus({ preventScroll: true }); reveal(addForm) }
  const yes = button('yes', '加入'), no = button('', '取消'), acts = el('div', 'acts')
  yes.onclick = addOne
  no.onclick = giveUp
  acts.append(yes, addMore, no)
  addForm.append(addBox, addBody.box, acts)
  unread = el('p', 'todo-bad')
  const foot = el('div', 'todo-foot')
  said = el('p', 'todo-error')
  said.setAttribute('role', 'alert')
  undoBar = el('div', 'undo')
  const back = button('', '復原')
  back.onclick = () => run('undo', { token: ui.undo.token })
  undoBar.append(el('span'), back)
  foot.append(said, undoBar)
  head = el('div')
  tail = el('div')
  scroller.append(head, why, sum, removed, empty, list, more, add, addForm, unread, tail)
  root.append(scroller, foot)
  rightPanel.pane('todo').append(root)
  paint()
}

const addInputs = () => [addBox, ...Object.values(addBody.fields)]
function clearAdd() {
  for (const input of addInputs()) input.value = ''
}
function closeAdd() {
  ui.adding = ui.explaining = false
  clearAdd()
  paint()
}

/* ---------- talking to the program ---------- */

function watch() {
  if (!conn || watched === project) return
  const mine = watched = project
  fetch('/api/watch', { method: 'POST', body: JSON.stringify({ conn, tasks: mine }) })
    .then(res => { if (!res.ok && watched === mine) watched = null }, () => { if (watched === mine) watched = null })
}
export function connected(next) {
  conn = next
  watched = null
  if (app?.data) watch()
}
export function changed(next) {
  if (next.project !== project) return
  data = next
  paint()
}
export function chat(next) {
  view = next
  paint()
}

export function render() {
  const next = (app.settings.all ? app.selected()?.key : app.settings.project) ?? ''
  if (next !== project) {
    project = next
    data = null
    ui = fresh()
    clearAdd()
    list.replaceChildren()
    removed.replaceChildren()
  }
  watch()
  paint()
}

// One action of yours; the answer says why when it did not happen. Telling the agent locks that thing only;
// the rest wait for their turn, so that no press is lost.
function run(what, body = {}) {
  const mine = ui, of = project, sends = SENDS.has(what)
  const key = `${what}:${body.id ?? body.title ?? ''}`
  // the same press twice
  if (sends ? mine.sending.has(body.id) : mine.waiting.has(key)) return Promise.resolve(null)
  mine.error = ''
  if (what !== 'undo') mine.undo = null // only until the next thing you do
  const go = async () => {
    let got
    try {
      const res = await fetch(`/api/tasks/${what}`, { method: 'POST', body: JSON.stringify({ project: of, ...body }) })
      got = await res.json().catch(() => ({ error: '沒有做成，請再試一次' }))
    } catch { got = { error: '和程式的連線中斷了，請看一下清單有沒有變' } }
    // a 復原 that did not work can be pressed again; anything else that worked has used it up
    if (what === 'undo' ? !got.error || got.error === '已經不能復原了' : !got.error && !sends) mine.undo = null
    if (ui !== mine) return null // another project by now
    if (got.error && !got.noted) mine.error = got.error // noted: it is written under the thing
    paint()
    return got.error ? null : got
  }
  const map = sends ? mine.sending : mine.waiting, name = sends ? body.id : key
  const done = sends ? (map.set(name, what), go()) : mine.line.then(go)
  if (!sends) { map.set(name, what); mine.line = done.catch(() => {}) }
  paint()
  return done.finally(() => { map.delete(name); if (ui === mine) paint() })
}

async function addOne() {
  const title = addBox.value.trim(), mine = ui
  if (!title) return
  const typed = () => JSON.stringify(addInputs().map(input => input.value.trim())), was = typed()
  const body = Object.fromEntries(PARTS.map(([key]) => [key, addBody.fields[key].value]))
  // something else may have been typed by the time it is answered
  if (await run('add', { title, body }) && ui === mine && typed() === was) {
    closeAdd()
    add.focus()
  }
}

/* ---------- what you can do to one thing ---------- */

const session = () => app.selected()
const talking = () => view && view.id === session()?.id ? view : null
// sending needs a conversation that can be written to, the same as the message box
const sendable = () => ({ can: !!talking()?.can, reason: talking()?.reason ?? '' })
const atWork = () => app.data?.sessions.some(s => s.key === project && (s.status === 'busy' || s.status === 'waiting' || s.subagents > 0))

// the focus is on something that has nothing to do with this thing
const elsewhere = id => document.activeElement !== document.body && document.activeElement?.closest('[data-key]')?.dataset.key !== id

// `what` is 'confirm' (可以) or 'finish' (直接完成)
async function complete(what, item) {
  // the next one that waits for you, from where this one stood
  const waiting = data.items.filter(i => i.group === 'check').map(i => i.id), at = waiting.indexOf(item.id)
  const next = [...waiting.slice(at + 1), ...waiting.slice(0, Math.max(at, 0))]
  const was = document.activeElement
  const got = await run(what, { id: item.id })
  if (!got?.undo) return
  ui.undo = { token: got.undo, words: `完成了「${item.title}」` }
  paint()
  // not when you have gone on to something else meanwhile
  if (what !== 'confirm' || (document.activeElement !== was && elsewhere(item.id))) return
  const yes = next.filter(id => id !== item.id).map(id => list.querySelector(`[data-key="${id}"].check [data-act="ok"]`)).find(Boolean)
  ;(yes ?? undoBar.lastChild).focus()
}
async function remove(item) {
  const got = await run('delete', { id: item.id })
  if (got?.undo) {
    ui.undo = { token: got.undo, words: `刪除了「${item.title}」` }
    paint()
    if (document.activeElement === document.body) undoBar.lastChild.focus()
  }
}
const send = (what, item, extra) => run(what, { id: item.id, session: session()?.id, ...extra })

// telling the agent about it just now, from here or from anywhere: nothing else is done to it meanwhile
const locked = item => ui.sending.has(item.id) || item.sent === 'sending'

function startEdit(node, item) {
  const box = field('input', '名稱', 200), { box: parts, fields } = bodyFields(item.body)
  box.value = item.title
  const done = async () => {
    const mine = ui
    if (!box.value.trim()) return
    // only what you changed is sent: what the agent wrote meanwhile in the rest stays
    const body = Object.fromEntries(PARTS.map(([key]) => [key, fields[key].value]).filter(([key, value]) => value !== (item.body?.[key] ?? '')))
    const changed = { ...box.value !== item.title && { title: box.value }, ...Object.keys(body).length && { body } }
    if ((!Object.keys(changed).length || await run('edit', { id: item.id, ...changed })) && ui === mine) stopEdit(item.id, 'edit')
  }
  const cancelled = () => stopEdit(item.id, 'edit')
  keys(box, done, cancelled)
  for (const input of Object.values(fields)) keys(input, done, cancelled, true)
  const save = button('yes', '儲存'), cancel = button('', '取消')
  save.onclick = done
  cancel.onclick = cancelled
  editor(node, item.id, 'edit', [box, parts], [save, cancel])
}
function startRework(node, item) {
  const box = field('textarea', '哪裡要改', 2000)
  const done = async () => {
    const mine = ui
    if (!box.value.trim() || !sendable().can || locked(node.item) || node.item.sent) return
    box.readOnly = true
    ui.kept.add(item.id)
    const ok = await send('rework', item, { note: box.value })
    box.readOnly = false
    if (ok && ui === mine) stopEdit(item.id, 'rework')
  }
  keys(box, done, () => stopEdit(item.id, 'rework'))
  const go = button('yes go', '送出'), cancel = button('', '取消'), cannot = el('p', 'task-why')
  go.onclick = done
  cancel.onclick = () => stopEdit(item.id, 'rework')
  editor(node, item.id, 'rework', [box], [go, cancel], cannot)
}
const rowOf = id => list.querySelector(`[data-key="${id}"]`)
function shut(id) {
  ui.open.delete(id)
  ui.kept.delete(id)
  ui.ghosts.delete(id)
  rowOf(id)?.lastChild.replaceChildren()
}
function editor(node, id, mode, boxes, buttons, ...under) {
  for (const other of [...ui.open.keys()]) if (other !== id && !ui.kept.has(other)) shut(other)
  ui.open.set(id, mode)
  const row = el('div', 'acts')
  row.append(...buttons)
  node.lastChild.replaceChildren(...boxes, row, ...under)
  paint()
  boxes[0].focus({ preventScroll: true })
  reveal(node.lastChild)
}
// scrolls the box and its buttons into view
function reveal(node) {
  const area = scroller.getBoundingClientRect(), box = node.getBoundingClientRect()
  if (box.bottom > area.bottom) scroller.scrollTop += Math.min(box.bottom - area.bottom, box.top - area.top)
  else if (box.top < area.top) scroller.scrollTop -= area.top - box.top
}
function stopEdit(id, act) {
  const away = elsewhere(id)
  shut(id)
  paint()
  if (!away) rowOf(id)?.querySelector(`[data-act="${act}"]`)?.focus()
}

// before '' puts it last among what has not been started
const move = (id, before) => run('move', { id, before })
function step(item, by) {
  if (locked(item)) return
  const todo = data.items.filter(i => i.group === 'todo'), at = todo.findIndex(i => i.id === item.id), to = at + by
  if (at < 0 || to < 0 || to >= todo.length) return
  move(item.id, by < 0 ? todo[to].id : todo[to + 1]?.id ?? '')
}

/* ---------- drawing ---------- */

const who = by => by === 'you' ? '你' : 'Claude'
function hint(item) {
  const last = `${item.changedBy === item.by ? '' : `${who(item.changedBy)} `}${ago(item.time)}更新`
  return item.by ? `${who(item.by)} 新增・${last}` : last
}
const two = n => String(n).padStart(2, '0')
// 1 月 2 日 14:20, with the year when it is not this one or when asked for
function when(t, year) {
  const d = new Date(t)
  return `${year || d.getFullYear() !== new Date().getFullYear() ? `${d.getFullYear()} 年 ` : ''}${d.getMonth() + 1} 月 ${d.getDate()} 日 ${two(d.getHours())}:${two(d.getMinutes())}`
}
const timeOf = at => Date.parse(at.replace(' ', 'T'))
function stamp(item) {
  const first = item.records.find(r => r.at && /^(使用者)?新增\s*($|[，,。；;：:（(])/.test(r.text))
  const [label, t] = item.group === 'done' ? ['完成時間', item.date] : ['新增時間', first ? timeOf(first.at) : item.added]
  const node = el('small', 'task-time', `${label}：${when(t)}`)
  node.title = when(t, true)
  return node
}
const progress = item => `完成 ${item.steps.filter(s => s.done).length} 步，共 ${item.steps.length} 步`
const firstLine = item => item.body.what.split('\n')[0]
const hasDetail = item => PARTS.some(([key]) => item.body[key]) || item.steps.length > 0 || item.records.length > 0

// the name, and what is under it while it is shut; pressing it opens the rest
function heading(item, tag, ...under) {
  const open = ui.expanded.has(item.id), openable = hasDetail(item)
  const node = openable ? button('task-open', '') : el('div')
  node.append(el(tag, 'task-title', item.title))
  if (!open && item.body.what) node.append(el('span', 'task-first', firstLine(item)))
  node.append(...under)
  if (openable) {
    node.dataset.act = 'open'
    node.setAttribute('aria-expanded', open)
    node.onclick = () => { if (!ui.expanded.delete(item.id)) ui.expanded.add(item.id); paint() }
  }
  return node
}

// 做什麼, 為什麼, 怎麼做, every step, then the records with the newest on top
function detail(item) {
  const box = el('div', 'task-detail')
  for (const [key, label] of PARTS) {
    if (!item.body[key]) continue
    const part = el('div', 'task-part')
    part.append(el('b', '', label), el('p', '', item.body[key]))
    box.append(part)
  }
  if (item.steps.length) {
    const all = el('ol', 'task-all')
    all.append(...item.steps.map(s => el('li', s.done ? 'done' : '', s.text)))
    box.append(all)
  }
  if (item.records.length) {
    const every = ui.history.has(item.id), records = el('ul', 'task-records')
    records.append(...item.records.slice(every ? 0 : -1).reverse().map(r => {
      const line = el('li')
      if (r.at) {
        const time = el('small', '', when(timeOf(r.at)))
        time.title = when(timeOf(r.at), true)
        line.append(time, ' ')
      }
      line.append(r.text)
      return line
    }))
    box.append(records)
    if (item.records.length > 1) {
      box.append(act('task-history', 'history', every ? '只看最新一筆' : '看全部紀錄',
        () => { if (!ui.history.delete(item.id)) ui.history.add(item.id); paint() }))
    }
  }
  return box
}

function act(cls, name, words, run) {
  const node = button(cls, words)
  node.dataset.act = name
  node.onclick = run
  return node
}
function tool(name, icon, label, run) {
  const node = iconButton('task-tool', icon, label)
  node.dataset.act = name
  node.onclick = run
  return node
}

function proposal(item) {
  const { kind, text } = item.proposal
  const box = el('div', 'proposal')
  box.append(el('p', '', `Claude 提議${{ delete: '刪除', now: '現在做', back: '移回 PLAN' }[kind] ?? ''}：${text}`))
  const acts = el('div', 'acts')
  if (kind === 'delete') acts.append(act('', 'drop', '刪除', () => remove(item)))
  acts.append(act('', 'keep', '留著', () => run('keep', { id: item.id })))
  for (const b of acts.children) b.disabled = locked(item)
  box.append(acts)
  return box
}

// the steps as short bars, the one being done dimmed
function bars(item) {
  const at = item.steps.findIndex(s => !s.done)
  const box = el('span', 'steps')
  box.setAttribute('role', 'img')
  box.setAttribute('aria-label', `做到第 ${at < 0 ? item.steps.length : at + 1} 步，共 ${item.steps.length} 步`)
  box.append(...item.steps.map((s, i) => el('i', s.done ? 'done' : i === at ? 'cur' : '')))
  return box
}

function draw(node, item, mode) {
  const main = node.firstChild, { can, reason } = sendable(), group = item.group
  const busy = locked(item)
  const sendButton = (cls, name, words, run) => {
    const b = act(cls, name, busy ? '傳送中…' : item.sent ? '已傳送' : words, run)
    b.disabled = !can || busy || !!item.sent
    b.title = reason
    return b
  }
  const tools = el('div', 'task-tools')
  if (group === 'todo' || group === 'doing') tools.append(tool('finish', 'check', '直接完成', () => complete('finish', item)))
  tools.append(tool('edit', 'edit', '編輯', () => startEdit(node, item)), tool('delete', 'trash', '刪除', () => remove(item)))
  for (const b of tools.children) b.disabled = busy
  const body = el('div', 'task-body')
  const moved = item.moved ? el('small', 'task-note', 'agent 移過來的') : null
  const failed = item.error ? el('p', 'task-error', item.error) : null

  const open = ui.expanded.has(item.id)
  if (group === 'check') {
    body.append(el('p', 'cap', '等你確認'), heading(item, 'b'), stamp(item))
    if (item.steps.length) body.append(el('small', 'task-note', progress(item)))
    if (open) body.append(detail(item))
    if (item.result) body.append(el('p', 'task-result', item.result))
    if (moved) body.append(moved)
    if (item.proposal) body.append(proposal(item))
    if (failed) body.append(failed)
    if (mode !== 'rework') {
      const acts = el('div', 'acts')
      const yes = act('yes', 'ok', '可以', event => { if (performance.now() - node.since > GUARD && event.detail < 2) complete('confirm', item) })
      // the focus moves on to the next one: a key held down must not go down the list
      yes.onkeydown = event => { if (event.repeat) event.preventDefault() }
      yes.disabled = busy
      acts.append(yes, sendButton('', 'rework', '要改', () => startRework(node, item)))
      body.append(acts)
    }
    return main.replaceChildren(body, tools)
  }

  const circle = el('i', 'mark')
  circle.setAttribute('aria-hidden', 'true')
  const under = []
  if (group === 'doing') {
    const at = item.steps.findIndex(s => !s.done)
    const now = !node.stopped ? item.steps[at]?.text : item.steps.length ? `停在第 ${at < 0 ? item.steps.length : at + 1} 步` : '停住了'
    if (now) under.push(el('span', 'task-note', now))
  }
  if (group !== 'done' && item.steps.length) under.push(el('span', 'task-note', progress(item)))
  if (group === 'doing' && item.steps.length) under.push(bars(item))
  body.append(heading(item, 'span', ...under), stamp(item))
  if (open) body.append(detail(item))
  if (moved) body.append(moved)
  if (item.proposal) body.append(proposal(item))
  if (failed) body.append(failed)
  const side = []
  if (group === 'todo') side.push(sendButton('side', 'start', '開始做', () => send('start', item)))
  if (group === 'doing' && (node.stopped || item.sent || busy)) side.push(sendButton('side', 'continue', '接著做', () => send('continue', item)))
  main.replaceChildren(circle, body, tools, ...side)
}

function create(item) {
  const node = el('li', 'task')
  node.append(el('div', 'task-main'), el('div', 'task-editor'))
  node.addEventListener('keydown', event => {
    if (event.target !== node || !event.altKey || !['ArrowUp', 'ArrowDown'].includes(event.key)) return
    event.preventDefault()
    step(node.item, event.key === 'ArrowUp' ? -1 : 1)
  })
  const after = event => { const box = node.getBoundingClientRect(); return event.clientY > box.top + box.height / 2 }
  const unmark = () => node.classList.remove('before', 'after')
  node.addEventListener('dragstart', event => {
    held = node.item.id
    event.dataTransfer.setData('text/plain', node.item.title)
    event.dataTransfer.effectAllowed = 'move'
    node.classList.add('drag')
  })
  node.addEventListener('dragend', () => { held = ''; node.classList.remove('drag') })
  node.addEventListener('dragover', event => {
    if (!held || held === node.item.id || node.item.group !== 'todo') return
    event.preventDefault()
    node.classList.toggle('after', after(event))
    node.classList.toggle('before', !after(event))
  })
  node.addEventListener('dragleave', unmark)
  node.addEventListener('drop', event => {
    unmark()
    if (!held || held === node.item.id || node.item.group !== 'todo') return
    event.preventDefault()
    const todo = data.items.filter(i => i.group === 'todo' && i.id !== held), at = todo.findIndex(i => i.id === node.item.id)
    move(held, after(event) ? todo[at + 1]?.id ?? '' : node.item.id)
    held = ''
  })
  return node
}

function update(node, item) {
  node.item = item
  const mode = ui.open.get(item.id) ?? ''
  if (item.group === 'check' && node.group !== 'check') node.since = performance.now()
  node.group = item.group
  node.stopped = item.group === 'doing' && !atWork()
  const movable = item.group === 'todo' && !mode && !locked(item)
  setClass(node, ['task', item.group, node.stopped && 'stopped', mode, node.classList.contains('drag') && 'drag', ui.unread && 'unread'].filter(Boolean).join(' '))
  if (node.draggable !== movable) node.draggable = movable
  if (item.group === 'todo') { node.tabIndex = 0; setAttr(node, 'aria-label', `${item.title}，按 Alt 加上下鍵換順序`) }
  else { node.removeAttribute('tabindex'); node.removeAttribute('aria-label') }
  const tip = hint(item)
  if (node.firstChild.title !== tip) node.firstChild.title = tip
  const { can, reason } = sendable()
  const go = mode === 'rework' && node.lastChild.querySelector('.go')
  if (go) {
    // it may stop being possible after the box was opened; what you typed stays
    go.disabled = !can || locked(item) || !!item.sent
    setText(go, locked(item) ? '傳送中…' : '送出')
    go.title = reason
    const cannot = node.lastChild.querySelector('.task-why')
    cannot.hidden = can || !reason
    setText(cannot, reason)
  }
  const sign = JSON.stringify([item.sent, item.error, item.group, item.title, item.body, item.records, item.added, item.steps, item.result, item.proposal, item.moved, item.date,
    node.stopped, mode, can, reason, ui.sending.has(item.id), ui.expanded.has(item.id), ui.history.has(item.id)])
  if (node.sign === sign) return
  node.sign = sign
  const focused = node.firstChild.contains(document.activeElement) ? document.activeElement.dataset.act : ''
  draw(node, item, mode)
  if (focused) node.querySelector(`[data-act="${focused}"]`)?.focus({ preventScroll: true })
}

// like reconcile, but a box being typed in is never moved: the others move around it
function place(items) {
  const wanted = new Set(items.map(i => i.id))
  for (const node of [...list.children]) if (!wanted.has(node.dataset.key)) node.remove()
  const active = document.activeElement, anchor = active?.classList.contains('todo-input') && list.contains(active) ? active.closest('li.task') : null
  const keyed = items.map(item => ({ ...item, key: item.id }))
  if (!anchor) return reconcile(list, keyed, create, update)
  const old = new Map([...list.children].map(n => [n.dataset.key, n]))
  const nodes = keyed.map(item => {
    const node = old.get(item.key) ?? create(item)
    node.dataset.key = item.key
    update(node, item)
    return node
  })
  const at = nodes.indexOf(anchor)
  for (let i = at - 1; i >= 0; i--) if (nodes[i].nextSibling !== nodes[i + 1]) list.insertBefore(nodes[i], nodes[i + 1])
  for (let i = at + 1; i < nodes.length; i++) if (nodes[i - 1].nextSibling !== nodes[i]) list.insertBefore(nodes[i], nodes[i - 1].nextSibling)
}

// What should not move while the list changes around it: the box you are typing in, else the topmost thing in view.
function anchors() {
  const box = document.activeElement
  if (box?.classList.contains('todo-input') && scroller.contains(box)) return { typing: true, held: [{ node: box }] }
  if (!scroller.scrollTop && !head.offsetHeight) return { held: [] } // at the top stays at the top
  const edge = scroller.getBoundingClientRect().top
  const held = [...scroller.querySelectorAll('.removed>li,.tasks>li')].filter(n => n.getBoundingClientRect().bottom > edge)
  return { held: held.map(node => ({ node, group: node.group })) }
}
const topOf = node => node.getBoundingClientRect().top
function measure(kept) {
  for (const one of kept.held) one.top = topOf(one.node)
  return kept
}
// scrolls by as much as it moved; where there is nothing left to scroll, room is made while you type
function settle({ typing, held }) {
  // one that has gone to another part of the list is not followed there
  const one = held.find(o => o.node.isConnected && o.node.getClientRects().length && (typing || o.node.group === o.group))
  if (!typing) head.style.height = tail.style.height = ''
  if (!one) return
  let target = scroller.scrollTop + topOf(one.node) - one.top
  if (typing) {
    const room = head.offsetHeight
    if (target < 0) { head.style.height = `${room - target}px`; target = 0 }
    else if (room) { const less = Math.min(room, target); head.style.height = `${room - less}px`; target -= less }
  }
  scroller.scrollTop = target
  const short = target - scroller.scrollTop
  if (typing && short > 0.5) {
    tail.style.height = `${tail.offsetHeight + short}px`
    scroller.scrollTop = target
  }
}

function paint() {
  if (!root) return
  const kept = measure(anchors())
  const reason = !project ? '還沒有選專案' : !data ? '讀取中…' : data.reason ?? ''
  const all = reason ? [] : data.items
  // what you are typing about stays, even when the agent takes it away
  for (const id of ui.open.keys()) {
    const item = all.find(i => i.id === id)
    if (item) ui.ghosts.set(id, item)
  }
  const done = all.filter(i => i.group === 'done'), checking = all.filter(i => i.group === 'check').length
  const shown = new Set(done.slice(0, ui.all ? done.length : DONE_SHOWN).map(i => i.id))
  const items = all.filter(i => i.group !== 'done' || shown.has(i.id) || ui.open.has(i.id))
  // also when the list cannot be read for a moment: the row with the box stays, so does what is in it
  if (ui.unread && !reason) ui.error = '' // what was pressed meanwhile failed for that reason only
  ui.unread = !!reason
  for (const [id, ghost] of ui.ghosts) if (!items.some(i => i.id === id)) items.push(ghost)

  why.hidden = !reason
  setText(why, reason)
  sum.hidden = !!reason || !all.length
  setText(count, `完成 ${done.length} 件，共 ${all.length} 件`)
  waiting.hidden = !checking
  setText(waiting, `${checking} 件等你確認`)
  setAttr(fill, 'stroke-dasharray', `${all.length ? done.length / all.length * 100 : 0} 100`)
  setClass(sum, done.length ? 'sumup' : 'sumup none')
  empty.hidden = !!reason || !!all.length
  place(items)
  reconcile(removed, (reason ? [] : data.removed).map(r => ({ ...r, key: r.id })), () => {
    const node = el('li'), acts = el('div', 'acts')
    acts.append(button('back', '放回來'), button('fine', '沒關係'))
    node.append(el('p'), acts)
    return node
  }, (node, r) => {
    setText(node.firstChild, `agent ${r.later ? '把' : '拿掉了'}「${r.title}」${r.later ? '移到 PLAN 了' : ''}`)
    const [back, fine] = node.lastChild.children
    back.onclick = () => run('putback', { id: r.id })
    fine.onclick = () => run('dismiss', { id: r.id })
  })
  more.hidden = done.length <= DONE_SHOWN || !!reason
  setText(more, ui.all ? `只看最近 ${DONE_SHOWN} 件` : '看全部')
  add.hidden = !!reason || ui.adding
  addForm.hidden = !ui.adding
  addBody.box.hidden = !ui.explaining
  addMore.hidden = ui.explaining
  const bad = reason ? [] : data.bad
  unread.hidden = !bad.length
  setText(unread, `有 ${bad.length} 個檔案看不懂`)
  unread.title = bad.join('\n')
  said.hidden = !ui.error
  setText(said, ui.error)
  undoBar.hidden = !ui.undo
  setText(undoBar.firstChild, ui.undo?.words ?? '')
  settle(kept)
  rightPanel.badge('todo', checking, `${checking} 件等你確認`)
}
