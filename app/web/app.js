// Holds the state shared by the blocks and redraws them when data or choices change.
// first, so that its Esc is heard before anyone else's
import './images.js'
import { $, button } from './dom.js'
import * as switcher from './switcher.js'
import * as sessions from './sessions.js'
import * as header from './header.js'
import * as mainAgent from './main-agent.js'
import * as subagent from './subagent.js'
import * as rightPanel from './right-panel.js'
import * as todo from './todo.js'
import * as communication from './communication.js'
import * as files from './files.js'
import * as git from './git.js'
import * as usage from './usage.js'
import * as terminal from './terminal.js'
import * as streams from './stream.js'
import * as start from './start.js'

const BLOCKS = [switcher, sessions, header, mainAgent, subagent, rightPanel, todo, communication, files, git, usage, terminal, start]

function loadPicks() {
  try { return new Map(JSON.parse(sessionStorage.getItem('picks'))) } catch { return new Map() }
}

const app = {
  data: null, // latest snapshot from the server
  settings: { project: null, all: false, collapsed: false, terminal: false, terminalHeight: 200, shell: 'cmd', filesOpen: false, rightTab: 'talk', rightShut: false },
  chosen: false, // the project is settled and no longer follows the most recent one
  last: loadPicks(), // project key ('*' for all) -> session picked there; survives a reload

  project() { return this.data?.projects.find(p => p.key === this.settings.project) },
  // sessions of the current project, in list order
  listed() {
    if (!this.data) return []
    return this.settings.all ? this.data.sessions : this.data.sessions.filter(s => s.key === this.settings.project)
  },
  selected() {
    const id = this.last.get(this.settings.all ? '*' : this.settings.project)
    return this.listed().find(s => s.id === id) ?? this.listed()[0]
  },
  save(patch) {
    Object.assign(this.settings, patch)
    fetch('/api/settings', { method: 'POST', body: JSON.stringify(patch) }).catch(() => {})
  },
  select(id) {
    this.last.set(this.settings.all ? '*' : this.settings.project, id)
    // a pick made under "all projects" also counts for that session's project
    const session = this.settings.all && this.data.sessions.find(s => s.id === id)
    if (session) this.last.set(session.key, id)
    this.chosen = true
    this.render()
  },
  showProject(key) {
    this.chosen = true
    if (!this.settings.all && key === this.settings.project) return
    this.save({ project: key, all: false })
    sessions.reset()
    this.render()
  },
  showAll() {
    if (this.settings.all) return
    const current = this.selected()?.id
    this.save({ all: true })
    this.last.set('*', current) // the selection does not change
    sessions.reset()
    this.render()
  },
  render() {
    if (!this.data) return
    // keep what is on screen selected even when the order changes
    const slot = this.settings.all ? '*' : this.settings.project, shown = this.selected()
    if (shown && (this.chosen || this.data.ready)) {
      this.last.set(slot, shown.id)
      try { sessionStorage.setItem('picks', JSON.stringify([...this.last])) } catch {}
    }
    for (const block of BLOCKS) block.render?.()
  },
}

function receive(data) {
  const before = app.data
  app.data = data
  if (!before) {
    Object.assign(app.settings, data.settings)
    app.saved = data.settings.project
  }
  const known = key => data.projects.some(p => p.key === key)
  if (!app.chosen) {
    // last time's project if it shows up, else the most recently active one (provisional while scanning)
    if (known(app.saved)) { app.settings.project = app.saved; app.chosen = true }
    else if (data.projects.length) { app.settings.project = data.projects[0].key; app.chosen = data.ready }
  } else if (before?.projects.some(p => p.key === app.settings.project) && !known(app.settings.project) && data.projects.length) {
    app.settings.project = data.projects[0].key // the project is gone
  }
  app.render()
}

for (const block of BLOCKS) block.mount?.(app)

let events
function connect() {
  events = new EventSource('/api/events')
  events.onmessage = event => { $('note').textContent = ''; receive(JSON.parse(event.data)) }
  events.addEventListener('version', event => updated(event.data))
  events.addEventListener('hello', event => { streams.connected(event.data); communication.connected(event.data); git.connected(event.data); todo.connected(event.data); terminal.connected(event.data) })
  events.addEventListener('stream', event => streams.message(JSON.parse(event.data)))
  events.addEventListener('term', event => terminal.message(JSON.parse(event.data)))
  events.addEventListener('files', event => files.changed(JSON.parse(event.data)))
  events.addEventListener('git', event => git.overview(JSON.parse(event.data)))
  events.addEventListener('chat', event => { const view = JSON.parse(event.data); communication.chat(view); todo.chat(view) })
  events.addEventListener('tasks', event => todo.changed(JSON.parse(event.data)))
  events.addEventListener('live', event => communication.live(JSON.parse(event.data)))
  events.onopen = () => { $('note').textContent = '' }
  events.onerror = () => { streams.disconnected(); terminal.disconnected(); $('note').textContent = '和程式的連線中斷了。如果一直沒有恢復，請關閉視窗，再雙擊一次 start.cmd。' }
}
// The program was updated: show the new one in this same window, but never while you are typing or selecting.
// A search does not hold it back, nor a message left in the box: that one is still there afterwards.
let version, waiting = null
const busy = () => !getSelection().isCollapsed
  || [...document.querySelectorAll('.ask-note,.ask-own,.message:focus,.todo-input')].some(field => field.value.trim())
function updated(next) {
  version ??= next
  if (next === version || waiting) return
  if (!busy()) return location.reload()
  waiting = setInterval(() => { if (!busy()) location.reload() }, 1000)
  const now = button('update-now', '有新版本，按這裡更新')
  now.onclick = () => location.reload()
  document.body.append(now)
}
// the browser retries by itself unless it gave up (closed); then start over
function reconnect() {
  if (events.readyState === EventSource.CLOSED) connect()
}
connect()
setInterval(reconnect, 5000)
document.addEventListener('visibilitychange', () => { if (!document.hidden) reconnect() })
// times like "5 分鐘前" move on without new data
setInterval(() => app.render(), 15000)
