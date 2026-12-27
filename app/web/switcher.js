// Project button and its menu.
import { $, el, button, setText, lastFolder, ago, reconcile } from './dom.js'
import { createMenu } from './menu.js'

let app, popup, picking = false
const menu = () => $('projectMenu')

export function mount(context) {
  app = context
  popup = createMenu({ panel: menu(), shade: $('menuShade') })
  $('projectButton').onclick = open
}

export function render() {
  const { all } = app.settings, project = app.project()
  const name = all ? '所有專案' : project ? lastFolder(project.folder) : app.data.ready ? '選擇專案' : '讀取中…'
  setText($('projectName'), name)
  setText($('projectInitial'), [...name][0])
  $('projectButton').title = all || !project ? name : project.folder
  $('projectAlert').hidden = all || !app.data.projects.some(p => p.waiting && p.key !== app.settings.project)
  // the collapsed button shows one letter and maybe a dot
  $('projectButton').setAttribute('aria-label', `專案：${name}${$('projectAlert').hidden ? '' : '，別的專案在等你回應'}`)
  if (!menu().hidden) draw()
}

function entries() {
  const { all, project } = app.settings
  return [
    { key: 'title', title: true },
    ...app.data.projects.map(p => ({ key: 'p:' + p.key, project: p, checked: !all && p.key === project })),
    { key: 'open', label: '打開資料夾…', checked: null },
    { key: 'all', label: '所有專案', checked: all },
  ]
}

function create(entry) {
  if (entry.title) return el('p', 'menu-title', '最近的專案')
  const item = button('menu-item' + (entry.project ? '' : ' plain'))
  item.setAttribute('role', entry.checked === null ? 'menuitem' : 'menuitemradio')
  item.tabIndex = -1
  item.append(el('span', 'check'))
  if (entry.project) item.append(el('span', 'name ellipsis'), el('span', 'state'), el('span', 'path ellipsis'))
  else item.append(el('span', 'name', entry.label))
  return item
}

function update(item, entry) {
  if (entry.title) return
  if (entry.checked !== null) item.setAttribute('aria-checked', entry.checked)
  setText(item.children[0], entry.checked ? '✓' : '')
  item.onclick = () => {
    popup.close(true)
    if (entry.project) app.showProject(entry.project.key)
    else if (entry.key === 'all') app.showAll()
    else openFolder()
  }
  if (entry.key === 'open') {
    item.disabled = picking
    item.title = picking ? '資料夾選擇視窗已經打開' : ''
  }
  const p = entry.project
  if (!p) return
  item.title = p.folder
  setText(item.children[1], lastFolder(p.folder))
  setText(item.children[3], p.folder)
  const kind = p.missing ? 'missing' : p.waiting ? 'waiting' : p.busy ? 'busy' : 'time'
  const label = { missing: '找不到資料夾', waiting: '等你回應', busy: `${p.busy} 個進行中`, time: ago(p.time) }[kind]
  const state = item.children[2]
  if (state.dataset.value === kind + label) return
  state.dataset.value = kind + label
  state.replaceChildren(...(kind === 'waiting' ? [el('span', 'dot waiting')] : kind === 'busy' ? [el('span', 'dot')] : []), label)
}

const draw = () => reconcile(menu(), entries(), create, update)

function open() {
  if (!app.data) return
  menu().replaceChildren()
  draw()
  popup.open($('projectButton'), () => menu().querySelector('[aria-checked=true]') ?? menu().querySelector('.menu-item'))
}

// The server shows the Windows folder dialog and answers once it is closed.
async function openFolder() {
  if (picking) return
  picking = true
  try {
    const res = await fetch('/api/open-folder', { method: 'POST' })
    if (!res.ok) throw new Error()
    const { key } = await res.json()
    if (key) app.showProject(key)
  } catch {
    $('note').textContent = '打不開資料夾選擇視窗。'
  } finally {
    picking = false
    if (!menu().hidden) draw()
  }
}
