// The right column: one tab of content at a time above the changed files, and folding the column away.
// Another tab is one more line in TABS; its content goes into pane(id).
import { $, el } from './dom.js'
import { iconButton, setIcon } from './icons.js'

const TABS = [{ id: 'talk', name: '溝通', icon: 'talk' }, { id: 'todo', name: 'TO DO', icon: 'todo' }]
const narrow = matchMedia('(max-width:1000px)')
let app, column, row, shut, tabs = [], panes = new Map(), shown = ''

export const pane = id => panes.get(id)

// a number on a tab, such as what waits for you; also said in its name
export function badge(id, count, words) {
  const { tab } = tabs.find(t => t.id === id), name = TABS.find(t => t.id === id).name
  let mark = tab.querySelector('.badge')
  if (!count) mark?.remove()
  else {
    if (!mark) tab.append(mark = el('b', 'badge'))
    if (mark.textContent !== String(count)) mark.textContent = count
    mark.setAttribute('aria-hidden', 'true')
  }
  tab.setAttribute('aria-label', count ? `${name}，${words}` : name)
}

export function mount(context) {
  app = context
  column = $('right')
  row = el('div', 'tabrow')
  const list = el('div', 'tabs')
  list.setAttribute('role', 'tablist')
  list.setAttribute('aria-label', '右欄')
  shut = iconButton('fold', 'right', '收起右欄')
  shut.onclick = () => {
    app.save({ rightShut: !app.settings.rightShut })
    render()
    shut.focus()
  }
  tabs = TABS.map(({ id, name, icon }) => {
    const tab = iconButton('tab', icon, name), body = el('div', 'tab-pane')
    tab.id = `tab-${id}`
    tab.setAttribute('role', 'tab')
    tab.setAttribute('aria-controls', `pane-${id}`)
    tab.onclick = () => open(id)
    body.id = `pane-${id}`
    body.setAttribute('role', 'tabpanel')
    body.setAttribute('aria-labelledby', tab.id)
    panes.set(id, body)
    return { id, tab, body }
  })
  list.append(...tabs.map(t => t.tab))
  list.onkeydown = event => {
    const by = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
    if (!by) return
    event.preventDefault()
    const next = tabs[(tabs.findIndex(t => t.id === current()) + by + tabs.length) % tabs.length]
    open(next.id)
    next.tab.focus()
  }
  row.append(list, shut)
  column.prepend(row, ...tabs.map(t => t.body))
  narrow.addEventListener('change', render)
  render()
}

// a tab that is not there (yet) falls back to the first one
const current = () => TABS.some(t => t.id === app.settings.rightTab) ? app.settings.rightTab : TABS[0].id

function open(id) {
  if (id !== current() || app.settings.rightShut) app.save({ rightTab: id, rightShut: false })
  render()
}

export function render() {
  // in a narrow window the column lies below everything and is always open
  const closed = !narrow.matches && app.settings.rightShut, id = current()
  const state = `${closed} ${narrow.matches} ${id}`
  if (state === shown) return
  shown = state
  // what has the focus is about to be hidden
  const held = closed && column.contains(document.activeElement) && !row.contains(document.activeElement)
  column.closest('main').classList.toggle('shut', closed)
  shut.hidden = narrow.matches
  setIcon(shut, closed ? 'left' : 'right', closed ? '打開右欄' : '收起右欄')
  shut.setAttribute('aria-expanded', !closed)
  for (const tab of tabs) {
    const selected = tab.id === id
    tab.tab.setAttribute('aria-selected', selected)
    tab.tab.tabIndex = selected ? 0 : -1
    tab.body.hidden = !selected
  }
  if (held) shut.focus()
}
