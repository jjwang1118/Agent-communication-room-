// Covers the agent columns when the current project has no session.
import { $, el } from './dom.js'

let app, where

export function mount(context) {
  app = context
  const box = el('div', 'start-box')
  where = el('p', 'start-where')
  box.append(el('h2', '', '這個專案還沒有工作'), where)
  $('start').append(box)
}

export function render() {
  const project = app.settings.all ? null : app.project()
  const empty = !!project && app.data.ready && !app.data.error && !app.listed().length
  $('start').hidden = !empty
  // the git detail covers the same columns
  $('agents').inert = empty || !$('gitDetail').hidden
  if (empty) where.textContent = project.folder
}
