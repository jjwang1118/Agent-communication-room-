// Changed files block: what this conversation changed, to be kept or restored.
import { $, el, button, setText, setAttr, setClass, ago, reconcile } from './dom.js'
import * as screen from './git-detail.js'
import * as detail from './files-detail.js'
import { told } from './told.js'
import { BROKEN, DAMAGED, HALF, act, clean, counted, dismiss, nameOf, question, recoverLabel, recoverLines, restoreLines } from './files-actions.js'

const FIRST = 20, QUIET = 500
const BUTTON = { keep: '保留', restore: '復原', unrestore: '取消復原', keepnow: '保留現在的內容' }
const KIND = { new: ['新增', 'add'], mod: ['修改', 'mod'], del: ['刪除', 'del'] }

let app, root, toggle, label, sum, arrow, body
let id = null, data = null
let all = false, done = false, confirm = null // { key, node }
let refocus = null // { id, was }: where the focus goes once that file has changed
let order = [], layout = '', quietUntil = 0
const errors = new Map(), working = new Set()

export function mount(context) {
  app = context
  root = $('files')
  const head = el('h2', 'files-head')
  toggle = button('')
  label = el('span', '', '修改檔案')
  sum = el('span', 'total')
  arrow = el('span', 'arrow')
  arrow.setAttribute('aria-hidden', true)
  toggle.append(label, sum, arrow)
  toggle.onclick = () => { dismiss(false, 'list:'); app.save({ filesOpen: !app.settings.filesOpen }); draw() }
  head.append(toggle)
  body = el('div', 'files-body')
  root.append(head, body)
  screen.onMark(mark)
  // once the pointer and the focus have left, the newest come first again
  body.addEventListener('mouseleave', () => draw())
}

export function changed(next) {
  if (next.id !== id) return
  data = next
  if (next.list && !next.computing) told.listed(id, next.list)
  draw()
  if (next.list && !next.computing) detail.listed(id, next.list)
}

export function render() {
  const next = app.selected()?.id ?? null
  if (next !== id) {
    id = next
    data = confirm = refocus = null
    dismiss(false)
    all = done = false
    order = []
    layout = ''
    errors.clear()
    root.scrollTop = 0
  }
  draw()
}

function mark(open) {
  for (const row of body.querySelectorAll('.file-open')) setAttr(row, 'aria-current', row.dataset.key === open)
}

// a row that has just moved under the pointer is not what you meant to press
const meant = event => performance.now() > quietUntil && event.detail < 2

const sigOf = item => item && `${item.state}|${item.seen}`
const rowOf = fileId => body.querySelector(`[data-key="f:${fileId}"],[data-key="d:${fileId}"]`)
// the focus is never left on nothing, and never taken from somewhere else
const ours = () => !document.activeElement || document.activeElement === document.body || root.contains(document.activeElement)

async function run(what, item) {
  if (working.has(item.id)) return
  const session = id, held = ours()
  working.add(item.id)
  errors.delete(item.id)
  draw()
  // its buttons are off while this is under way
  if (held) rowOf(item.id)?.querySelector('.file-open').focus({ preventScroll: true })
  const got = await act(session, what, item)
  working.delete(item.id)
  if (session !== id) return
  if (got.error) errors.set(item.id, got.error)
  // after an error nothing is going to change
  refocus = { id: item.id, was: got.error ? '' : sigOf(item) }
  draw()
}

function focusNext() {
  if (!refocus || sigOf(data?.list?.find(i => i.id === refocus.id)) === refocus.was) return
  const fileId = refocus.id
  refocus = null
  if (ours()) (rowOf(fileId)?.querySelector('.file-buttons button:not(:disabled)') ?? toggle).focus({ preventScroll: true })
}

function ask(key, lines, yes, work) {
  const node = question(`list:${key}`, lines, yes, work, {
    back: () => body.querySelector(`[data-key="${key}"] [data-ask]`),
    removed: gone => { if (confirm?.node === gone) { confirm = null; draw() } },
  })
  if (!node) return
  confirm = { key, node }
  draw()
}

function ordered(pending) {
  // while you are on the list, rows keep their places; new ones go to the end
  if (body.matches(':hover') || body.contains(document.activeElement)) {
    const at = new Map(order.map((key, i) => [key, i]))
    pending.sort((a, b) => (at.get(a.id) ?? 1e9) - (at.get(b.id) ?? 1e9))
  }
  order = pending.map(i => i.id)
  return pending
}

function draw() {
  const open = app.settings.filesOpen
  const waits = i => i.state === 'pending' || i.state === 'interrupted'
  const list = data?.list ?? [], pending = list.filter(waits), handled = list.filter(i => !waits(i))
  arrow.textContent = open ? '▾' : '▸'
  setAttr(toggle, 'aria-expanded', open)
  const numbered = pending.filter(counted), add = numbered.reduce((n, i) => n + i.add, 0), del = numbered.reduce((n, i) => n + i.del, 0)
  setClass(sum, pending.length && !open ? 'total gold-text' : 'total')
  const words = pending.length ? `${pending.length} 個待看　` : list.length && !data.computing ? '都看過了' : ''
  const sig = `${words}|${add}|${del}|${numbered.length > 0}`
  if (sum.dataset.sig !== sig) {
    sum.dataset.sig = sig
    sum.replaceChildren(words, ...numbered.length ? [el('span', 'add', `+${add}`), ' ', el('span', 'del', `−${del}`)] : [])
  }
  body.hidden = !open
  if (!open) return

  const items = []
  const say = !id ? '選一個 session' : !data ? '讀取中…' : data.error ? '讀不到這個對話改了哪些檔案' : !list.length && !data.computing ? '這個對話還沒有修改檔案' : ''
  if (say) items.push({ key: 'say', text: say })
  if (data?.broken) items.push({ key: 'broken', text: `${BROKEN}（${data.broken}）`, warn: true })
  if (data?.damaged) items.push({ key: 'damaged', text: DAMAGED, warn: true })
  const rows = ordered(pending)
  for (const file of all ? rows : rows.slice(0, FIRST)) items.push({ key: `f:${file.id}`, file })
  if (pending.length > FIRST) items.push({ key: 'more', press: all ? '收合' : `顯示全部 ${pending.length} 個`, run: () => { all = !all; draw() } })
  if (data?.computing) items.push({ key: 'computing', text: '讀取中…' })
  const keepable = pending.filter(i => i.state === 'pending')
  if (keepable.length > 1 && !data.computing && !data.broken) items.push({ key: 'keepall', press: '全部保留', ask: keepable })
  if (handled.length) items.push({ key: 'done', press: `已處理 ${handled.length} 個 ${done ? '▾' : '▸'}`, run: () => { done = !done; draw() }, expanded: done })
  if (done) for (const file of handled) items.push({ key: `d:${file.id}`, file })
  items.push({ key: 'hint', text: 'agent 用指令改的檔案可能沒有列出來' })

  const next = items.filter(i => i.file).map(i => i.key).join()
  // rows added at the end move nothing
  if (layout && !next.startsWith(layout)) quietUntil = performance.now() + QUIET
  layout = next
  if (confirm && !items.some(i => i.key === confirm.key)) {
    confirm = null
    dismiss(false, 'list:')
  }
  reconcile(body, items, create, update)
  mark(screen.openKey())
  focusNext()
}

function create(item) {
  if (item.file) {
    const row = el('div', 'file-row'), main = button('file-open'), second = el('div', 'file-second')
    main.dataset.key = `file:${item.file.id}`
    main.append(el('b'), el('span', 'fname ellipsis'), el('span', 'fdir ellipsis'))
    second.append(el('span', 'fwho'), el('span', 'file-buttons'))
    row.append(main, second, el('p', 'file-note'))
    return row
  }
  return item.press ? el('div', 'file-more') : el('p', item.warn ? 'file-say warn' : 'file-say')
}

function update(node, item) {
  if (item.file) return updateRow(node, item)
  if (!item.press) return setText(node, item.text)
  if (!node.firstChild) node.append(button(''))
  const press = node.firstChild
  setText(press, item.press)
  if (item.expanded !== undefined) setAttr(press, 'aria-expanded', item.expanded)
  press.dataset.ask = item.ask ? '1' : ''
  press.onclick = item.ask
    ? event => {
      if (!meant(event)) return
      const chosen = item.ask
      ask('keepall', [[`要把這 ${chosen.length} 個檔案都標成保留嗎？`]], '確定保留', async () => {
        for (const file of chosen) await run('keep', file)
        if (ours()) toggle.focus({ preventScroll: true })
      })
    }
    : item.run
  place(node, item.key)
}

const place = (node, key) => {
  if (confirm?.key === key) { if (confirm.node.parentNode !== node) node.append(confirm.node) }
  else node.querySelector('.file-confirm')?.remove()
}

function updateRow(node, { key, file }) {
  const [main, second, under] = node.children, [kind, name, dir] = main.children, [who, buttons] = second.children
  const shown = clean(file.path), at = shown.lastIndexOf('/'), [word, color] = KIND[file.kind]
  setClass(kind, color)
  setText(kind, word)
  setText(name, shown.slice(at + 1))
  setText(dir, shown.slice(0, Math.max(at, 0)))
  setAttr(main, 'title', shown)
  main.onclick = () => detail.open(id, file, main)

  const pending = file.state === 'pending', stuck = file.state === 'interrupted'
  const meta = stuck ? HALF : pending ? `${clean(file.who)}・${ago(file.time)}` : file.state === 'kept' ? '已保留' : file.state === 'same' ? '和修改前一樣' : '已復原'
  const sig = `${pending ? `${file.add}|${file.del}|` : ''}${meta}`
  if (who.dataset.sig !== sig) {
    who.dataset.sig = sig
    who.className = stuck ? 'fwho warn' : 'fwho'
    who.replaceChildren(...!pending ? [] : counted(file) ? [el('span', 'add', `+${file.add}`), ' ', el('span', 'del', `−${file.del}`), '・'] : ['修改很多・'], meta)
  }
  const wanted = [...stuck ? ['keepnow', 'recover'] : pending ? (file.viewOnly ? ['keep'] : ['keep', 'restore']) : file.undo?.can && !file.viewOnly ? ['unrestore'] : []]
  if (buttons.dataset.kind !== wanted.join()) {
    buttons.dataset.kind = wanted.join()
    buttons.replaceChildren(...wanted.map(what => {
      const made = button('', what === 'recover' ? recoverLabel(file) : BUTTON[what])
      if (what === 'restore' || what === 'recover') made.dataset.ask = '1'
      return made
    }))
  }
  wanted.forEach((what, i) => {
    const press = buttons.children[i]
    if (what === 'recover') setText(press, recoverLabel(file))
    press.disabled = working.has(file.id) || !!data.broken || (what === 'restore' && !!file.why) || (what === 'recover' && !file.recover.can)
    setAttr(press, 'title', what === 'restore' ? file.why : '')
    // the question is about what was on screen when you pressed; anything newer is refused by the server
    press.onclick = event => {
      if (!meant(event)) return
      if (what === 'restore') ask(key, restoreLines(file), '確定復原', () => run(what, file))
      else if (what === 'recover') ask(key, recoverLines(file), '確定換回', () => run(what, file))
      else run(what, file)
    }
  })
  // where the backups are is on the detail screen: the paths are long
  const undone = !pending && !stuck && file.undo && !file.undo.can ? file.undo.why : ''
  const lost = stuck && !file.recover.can ? '備份已經清掉了，沒辦法換回' : ''
  setText(under, errors.get(file.id) ?? (lost || undone))
  under.hidden = !under.textContent
  place(node, key)
  setAttr(node, 'aria-label', nameOf(file))
}
