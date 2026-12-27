// The list a block's 「換」 opens: the subagents that are not on screen.
import { el, button, setText, setAttr, reconcile } from './dom.js'
import { createMenu } from './menu.js'
import { statusOf, modelName, lampOf } from './subagent-pick.js'

const SEARCH_OVER = 8

export function createSwapMenu() {
  const shade = el('div', 'menu-shade'), panel = el('div', 'swap-menu'), search = el('input'), list = el('div'), none = el('p', 'menu-title', '找不到符合的 subagent')
  shade.hidden = panel.hidden = true
  search.type = 'search'
  search.autocomplete = 'off'
  search.placeholder = '搜尋 subagent'
  search.setAttribute('aria-label', '搜尋 subagent')
  list.setAttribute('role', 'menu')
  list.setAttribute('aria-label', '換成哪一個 subagent')
  panel.append(search, list, none)
  document.body.append(shade, panel)
  // what was typed is not left behind in a hidden box (it would look like unsent typing)
  const menu = createMenu({ panel, shade, closed: () => { search.value = ''; list.replaceChildren() } })
  let target = null, choices = null // the block being changed; { candidates(text), pick(id) }

  const shown = () => !panel.hidden

  function create() {
    const item = button('menu-item', '')
    item.setAttribute('role', 'menuitem')
    item.tabIndex = -1
    item.append(el('span', 'agent-dot'), el('span', 'name ellipsis'), el('span', 'path ellipsis'))
    return item
  }

  function update(item, { agent }) {
    const state = agent.state === 'tool' ? '使用工具中' : statusOf(agent).label
    setAttr(item, 'data-lamp', lampOf(agent.state))
    setText(item.children[1], agent.name)
    setText(item.children[2], [state, modelName(agent.model)].filter(Boolean).join('・'))
    setAttr(item, 'title', agent.name)
    item.onclick = () => {
      menu.close(false)
      choices.pick(agent.id)
    }
  }

  function fill() {
    search.hidden = choices.candidates('').length <= SEARCH_OVER
    const found = choices.candidates(search.hidden ? '' : search.value)
    reconcile(list, found.map(agent => ({ key: agent.id, agent })), create, update)
    none.hidden = !!found.length
  }
  const first = () => search.hidden ? list.firstChild : search
  function draw() {
    if (!shown()) return
    fill()
    // the one that had the focus is no longer in the list
    if (!panel.contains(document.activeElement)) first()?.focus()
  }
  search.oninput = draw

  return {
    get target() { return shown() ? target : null },
    open(anchor, id, from) {
      menu.close(false)
      target = id
      choices = from
      fill()
      menu.open(anchor, first)
    },
    draw,
    close: () => menu.close(false),
  }
}
