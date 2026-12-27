// Session list, search box and sidebar collapse.
import { $, el, button, setText, setAttr, setClass, lastFolder, ago, reconcile } from './dom.js'
import { menuOpen } from './menu.js'

const PAGE = 20
const STATUS = { busy: '忙碌', waiting: '等你回應', idle: '閒置', ended: '已結束' }
// the same width as the other narrow rules would be in the style sheets
const narrow = matchMedia('(max-width:1200px)')
let app, shade, endedShown = PAGE, narrowExpanded = false

export function mount(context) {
  app = context
  $('search').oninput = render
  $('collapse').onclick = () => {
    if (narrow.matches) narrowExpanded = !narrowExpanded
    else app.save({ collapsed: !app.settings.collapsed })
    applyCollapsed()
  }
  narrow.addEventListener('change', () => { narrowExpanded = false; applyCollapsed() })
  // the opened list of a narrow window: a press beside it, or Esc, puts it away
  shade = el('div', 'side-shade')
  shade.onpointerdown = event => event.preventDefault()
  shade.onclick = putAway
  document.body.append(shade)
  // a Git view that opens would be behind it; the focus is that view's own
  $('git').addEventListener('click', () => {
    if (!overlaid() || $('gitDetail').hidden) return
    narrowExpanded = false
    applyCollapsed()
  })
  // before the screens behind it hear it; an open menu, and a drag, come first
  addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !overlaid() || menuOpen() || event.target.closest?.('.has-popup')) return
    event.preventDefault()
    event.stopImmediatePropagation()
    putAway()
  }, true)
  applyCollapsed()
}

const overlaid = () => narrow.matches && narrowExpanded
function putAway() {
  if (!overlaid()) return
  narrowExpanded = false
  applyCollapsed()
  $('collapse').focus()
}

// called when the project changes
export function reset() {
  $('search').value = ''
  endedShown = PAGE
  $('sessions').scrollTop = 0
}

function applyCollapsed() {
  const collapsed = narrow.matches ? !narrowExpanded : app.settings.collapsed, toggle = $('collapse')
  document.body.classList.toggle('collapsed', collapsed)
  document.body.classList.toggle('overlay', overlaid())
  shade.hidden = !overlaid()
  setText(toggle, collapsed ? '»' : '«')
  toggle.title = collapsed ? '展開清單' : '收合清單'
  toggle.setAttribute('aria-label', toggle.title)
  toggle.setAttribute('aria-expanded', !collapsed)
}

function entries() {
  const { data } = app
  if (data.error) return [{ key: 'note', note: `讀不到 Claude Code 的資料\n${data.dir}` }]
  const query = $('search').value.trim().toLowerCase(), mine = app.listed(), current = app.selected()?.id
  const matches = mine.filter(s => s.title.toLowerCase().includes(query) || lastFolder(s.folder).toLowerCase().includes(query))
  if (!matches.length) return [{ key: 'note', note: mine.length ? '找不到符合的 session' : data.ready ? '目前沒有 session' : '讀取中…' }]
  const active = matches.filter(s => s.status !== 'ended'), ended = matches.filter(s => s.status === 'ended')
  // a search looks through everything; otherwise old ones are paged, but never the selected one
  const visible = query ? ended : ended.filter((s, i) => i < endedShown || s.id === current)
  const row = s => ({ key: 's:' + s.id, session: s, current: s.id === current })
  return [
    ...(active.length ? [{ key: 'group:active', group: '進行中' }, ...active.map(row)] : []),
    ...(ended.length ? [{ key: 'group:ended', group: '已結束' }, ...visible.map(row)] : []),
    ...(visible.length < ended.length ? [{ key: 'more', more: true }] : []),
  ]
}

function create(entry) {
  if (entry.note !== undefined) return el('p', 'empty-note')
  if (entry.group) return el('p', 'group', entry.group)
  if (entry.more) {
    const more = button('more', '顯示更多')
    more.onclick = () => { endedShown += PAGE; render() }
    return more
  }
  const node = button('session'), text = el('div', 'text')
  text.append(el('span', 'name'), el('span', 'meta'))
  const dot = el('span', 'dot')
  dot.setAttribute('aria-hidden', 'true')
  node.append(dot, text, el('span', 'count'))
  node.onclick = () => { app.select(node.dataset.key.slice(2)); putAway() }
  return node
}

function update(node, entry) {
  if (entry.note !== undefined) return setText(node, entry.note)
  const s = entry.session
  if (!s) return
  setClass(node, 'session' + (s.status === 'ended' ? ' ended' : ''))
  const [dot, text, count] = node.children
  setClass(dot, 'dot ' + s.status)
  setText(text.children[0], s.title)
  const when = s.status === 'waiting' ? '等你回應' : ago(s.time)
  const meta = [app.settings.all && lastFolder(s.folder), s.remote && '遠端', when].filter(Boolean).join('・')
  setText(text.children[1], meta)
  setAttr(text.children[1], 'title', meta)
  // spelled out, because a collapsed sidebar shows only the dot
  setAttr(node, 'aria-label', [s.title, STATUS[s.status], meta, s.subagents && `${s.subagents} 個 subagent 進行中`].filter(Boolean).join('，'))
  setAttr(node, 'title', s.title)
  setAttr(node, 'aria-current', entry.current)
  setText(count, s.subagents ? String(s.subagents) : '')
  setAttr(count, 'title', s.subagents ? `${s.subagents} 個 subagent 進行中` : '')
}

export function render() {
  if (!app.data) return
  applyCollapsed()
  $('newWork').hidden = app.settings.all
  reconcile($('sessions'), entries(), create, update)
}
