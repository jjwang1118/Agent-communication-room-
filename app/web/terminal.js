// Terminal block: not connected to real data yet; it can only be shown or hidden.
import { $, button, placeholder } from './dom.js'

let app

export function mount(context) {
  app = context
  placeholder($('term'), '終端機', 'term-head')
  const close = button('', '收合')
  close.onclick = () => { app.save({ terminal: false }); app.render(); $('termToggle').focus() }
  $('term').firstElementChild.append(close)
  addEventListener('keydown', event => {
    if (!event.ctrlKey || event.code !== 'Backquote') return
    event.preventDefault()
    app.save({ terminal: !app.settings.terminal })
    app.render()
  })
}

export function render() {
  $('term').hidden = !app.settings.terminal
}
