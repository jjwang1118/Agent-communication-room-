// Small DOM helpers. All data goes through textContent.
export const $ = id => document.getElementById(id)
export const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e }
export const button = (cls, text) => { const b = el('button', cls, text); b.type = 'button'; return b }
export const setText = (node, text) => { if (node.textContent !== text) node.textContent = text }
export const setAttr = (node, name, value) => { if (node.getAttribute(name) !== String(value)) node.setAttribute(name, value) }
export const setClass = (node, cls) => { if (node.className !== cls) node.className = cls }

export const lastFolder = path => path.split(/[\\/]/).filter(Boolean).pop() ?? path

export function ago(time) {
  const minutes = Math.max(0, Math.floor((Date.now() - time) / 60000))
  if (minutes < 1) return '剛剛'
  if (minutes < 60) return `${minutes} 分鐘前`
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} 小時前`
  const days = Math.floor(minutes / (24 * 60))
  return days < 2 ? '昨天' : `${days} 天前`
}

// Keeps existing nodes (matched by key) and only moves or changes what differs, so focus and scroll stay.
export function reconcile(box, items, create, update) {
  const old = new Map([...box.children].map(node => [node.dataset.key, node]))
  const held = box.contains(document.activeElement) ? document.activeElement : null, top = box.scrollTop
  let cursor = box.firstElementChild
  for (const item of items) {
    let node = old.get(item.key)
    if (node) old.delete(item.key)
    else { node = create(item); node.dataset.key = item.key }
    update(node, item)
    if (node === cursor) cursor = cursor.nextElementSibling
    else box.insertBefore(node, cursor)
  }
  for (const node of old.values()) node.remove()
  if (box.scrollTop !== top) box.scrollTop = top
  if (held?.isConnected && document.activeElement !== held) held.focus({ preventScroll: true })
}

// Heading plus the note for blocks that have no real data yet.
export function placeholder(root, title, headClass = 'head') {
  const head = el('div', headClass)
  head.append(el('h2', '', title))
  root.append(head, el('p', 'pending', '這部分還沒接上真實資料'))
}
