// Title, folder and branch of the selected session, plus the terminal switch.
import { $, el, setText, lastFolder } from './dom.js'
import { iconButton } from './icons.js'

let app, title, where, toggle

export function mount(context) {
  app = context
  const box = el('div', 'title'), end = el('div', 'header-end')
  title = el('h1')
  where = el('p')
  toggle = iconButton('', 'terminal', '終端機（Ctrl+`）')
  toggle.id = 'termToggle'
  toggle.onclick = () => { app.save({ terminal: !app.settings.terminal }); app.render() }
  box.append(title, where)
  end.append(toggle)
  $('header').append(box, end)
}

export function render() {
  const session = app.selected(), project = app.settings.all ? null : app.project()
  setText(title, session?.title ?? (project ? lastFolder(project.folder) : ''))
  title.title = title.textContent
  const place = session ? [session.folder, session.branch].filter(Boolean).join('・') : project?.folder ?? ''
  setText(where, place)
  where.title = place
  toggle.setAttribute('aria-pressed', app.settings.terminal)
}
