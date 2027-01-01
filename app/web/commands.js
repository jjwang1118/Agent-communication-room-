// The list that opens above the message box: commands while you type "/", or the models to switch to.
import { el, button, setText } from './dom.js'
import { filterCommands } from './command-list.js'

export function createCommandMenu({ box, pick }) {
  const panel = el('div', 'cmd-menu')
  panel.hidden = true
  panel.setAttribute('role', 'listbox')
  box.append(panel)
  let items = [], at = 0, sig = '', expanded = false, models = false

  function paint() {
    items.forEach(([node], i) => node.setAttribute('aria-selected', i === at))
    items[at]?.[0].scrollIntoView({ block: 'nearest' })
  }
  function row(name, label, description, value, checked) {
    const node = button('cmd-item', '')
    node.setAttribute('role', 'option')
    node.tabIndex = -1
    node.append(el('span', 'cmd-name', name))
    if (label) node.append(el('span', 'cmd-label', label))
    if (description) node.append(el('span', 'cmd-desc', description))
    if (checked !== undefined) node.prepend(el('span', 'cmd-check', checked ? '✓' : ''))
    node.onpointerdown = event => event.preventDefault() // the message box keeps the focus
    node.onclick = () => pick(value)
    items.push([node, value])
    return node
  }
  function close() {
    panel.hidden = true
    box.classList.remove('has-popup')
    panel.replaceChildren()
    items = []
    sig = ''
    models = false
    expanded = false
  }
  // it opens upward: never past the top of the page's own area, where it would be cut off
  const opened = () => {
    panel.hidden = false
    box.classList.add('has-popup')
    panel.style.maxHeight = ''
    const room = box.getBoundingClientRect().top - (box.closest('#view')?.getBoundingClientRect().top ?? 0) - 10
    if (panel.offsetHeight > room) panel.style.maxHeight = `${Math.max(60, room)}px`
  }

  return {
    close,
    get open() { return !panel.hidden },
    get models() { return models },
    // follows what is in the message box
    update(text, others) {
      if (models) return
      const found = filterCommands(text, others)
      if (!found) return close()
      const next = JSON.stringify([text, others.length, expanded])
      if (next === sig) return
      if (sig && JSON.parse(sig)[0] !== text) at = 0
      sig = next
      items = []
      const nodes = found.common.map(c => row(`/${c.name}`, c.label, c.description, { command: c }))
      if (found.others.length) {
        if (found.filtered || expanded) {
          nodes.push(el('p', 'cmd-title', '更多指令'))
          nodes.push(...found.others.map(c => row(`/${c.name}`, '', c.description, { command: c })))
        } else {
          const more = button('cmd-item cmd-more', `▸ 更多指令（${found.others.length}）`)
          more.tabIndex = -1
          more.onpointerdown = event => event.preventDefault()
          more.onclick = () => { expanded = true; this.update(text, others) }
          items.push([more, { more: true }])
          nodes.push(more)
        }
      }
      if (!nodes.length) nodes.push(el('p', 'cmd-title', '沒有這個指令'))
      panel.replaceChildren(...nodes)
      at = Math.min(at, Math.max(0, items.length - 1))
      opened()
      paint()
    },
    // null: still opening the session
    showModels(list, current) {
      models = true
      sig = ''
      items = []
      const nodes = [el('p', 'cmd-title', list ? '換成哪個模型' : '正在開啟 session…')]
      for (const m of list ?? []) nodes.push(row(m.name, '', '', { model: m.value }, m.value === current))
      panel.replaceChildren(...nodes)
      at = Math.max(0, (list ?? []).findIndex(m => m.value === current))
      opened()
      paint()
    },
    // true when the key was used by the list
    key(event) {
      if (panel.hidden) return false
      if (event.key === 'Escape') { close(); return true }
      if (!items.length) return false
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        at = (at + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length
        paint()
        return true
      }
      if ((event.key === 'Enter' && !event.shiftKey) || (event.key === 'Tab' && !event.shiftKey)) {
        items[at][0].click()
        return true
      }
      return false
    },
  }
}
