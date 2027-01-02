// Line icons for buttons. The name of the button stays as its tooltip and for screen readers.
import { button } from './dom.js'

const NS = 'http://www.w3.org/2000/svg'
const PATHS = {
  talk: ['M4 5h11v8H9l-3 3v-3H4z', 'M18 9h2v8h-2v3l-3-3h-4'],
  todo: ['M4 6l2 2 3-4', 'M4 16l2 2 3-4', 'M12 6h8', 'M12 16h8'],
  edit: ['M4 20l1-4L16 5l3 3L8 19z', 'M14 7l3 3'],
  check: ['M5 13l4 4 10-11'],
  send: ['M4 4l17 8-17 8 3-8z', 'M7 12h14'],
  interrupt: ['M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18z', 'M9 9h6v6H9z'],
  terminal: ['M3 5h18v14H3z', 'M7 9l3 3-3 3', 'M12.5 15H17'],
  plus: ['M12 5v14', 'M5 12h14'],
  down: ['M6 9l6 6 6-6'],
  clear: ['M8 19l-4.5-4.5L14 4l6 6-9 9z', 'M8.5 9.5l6 6', 'M8 19h12'],
  trash: ['M4 7h16', 'M9 7V4h6v3', 'M6 7l1 13h10l1-13', 'M10 11v5', 'M14 11v5'],
  tuck: ['M3 5h18v14H3z', 'M3 15h18', 'M9 8.5l3 3 3-3'],
  left: ['M12 6l-6 6 6 6', 'M18 6l-6 6 6 6'],
  right: ['M6 6l6 6-6 6', 'M12 6l6 6-6 6'],
  close: ['M6 6l12 12', 'M18 6L6 18'],
}

function icon(name) {
  const svg = document.createElementNS(NS, 'svg')
  svg.setAttribute('class', 'icon')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  svg.dataset.icon = name
  for (const d of PATHS[name]) {
    const path = document.createElementNS(NS, 'path')
    path.setAttribute('d', d)
    svg.append(path)
  }
  return svg
}

export function setIcon(node, name, label) {
  if (node.firstElementChild?.dataset.icon !== name) node.replaceChildren(icon(name))
  if (node.title !== label) node.title = label
  if (node.getAttribute('aria-label') !== label) node.setAttribute('aria-label', label)
}

export function iconButton(cls, name, label) {
  const node = button(`${cls} icon-button`.trim(), '')
  setIcon(node, name, label)
  return node
}
