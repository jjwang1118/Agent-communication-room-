// One terminal on screen: the xterm instance, its keys, pasting, copying, searching and links.
import { el, button } from './dom.js'

const nonce = document.querySelector('script[nonce]')?.nonce ?? ''
// xterm makes <style> elements when it opens; only for that moment do they get the number the page's security rules
// ask for. (Its `documentOverride` option cannot do this: 6.0.0 makes one of them on the window's own document.)
function openStyled(term, node) {
  const make = document.createElement
  document.createElement = (tag, options) => {
    const made = make.call(document, tag, options)
    if (tag === 'style') made.nonce = nonce
    return made
  }
  try { term.open(node) } finally { delete document.createElement }
  // It also gives characters `style` attributes (contrast, width of wide ones), which the same rules refuse.
  // The same text through the style object is allowed; the one function that writes them is replaced (6.0.0).
  const factory = term._core?._renderService?._renderer?.value?._rowFactory
  if (factory?._addStyle) factory._addStyle = (span, style) => { span.style.cssText += `${style};` }
}

let libs = null
// null when the packages are not installed
export function loadLibs() {
  libs ??= Promise.all(['xterm', 'addon-fit', 'addon-search', 'addon-web-links'].map(name => import(`/vendor/${name}.mjs`)))
    .then(([x, fit, search, links]) => ({ Terminal: x.Terminal, FitAddon: fit.FitAddon, SearchAddon: search.SearchAddon, WebLinksAddon: links.WebLinksAddon }))
    .catch(() => { libs = null; return null })
  return libs
}

const reducedMotion = matchMedia('(prefers-reduced-motion:reduce)')
const color = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim()

function theme() {
  const ink = color('--ink'), red = color('--red'), teal = color('--teal'), green = color('--green'), amber = color('--amber'), violet = color('--violet')
  return { background: color('--bg'), foreground: ink, cursor: ink, cursorAccent: color('--bg'), selectionBackground: '#3b3054',
    black: '#4a405f', red, green, yellow: amber, blue: '#7aa2f7', magenta: violet, cyan: teal, white: '#cfc8de',
    brightBlack: '#7d709c', brightRed: '#ffb0ba', brightGreen: '#a8ebc0', brightYellow: '#ffd999', brightBlue: '#a9c2ff', brightMagenta: '#d8bfff', brightCyan: '#a5f0e8', brightWhite: '#fff' }
}

// only web addresses, and only with Ctrl held; the program opens them in the system's own browser
function openLink(event, address, failed) {
  if (!event.ctrlKey || !/^https?:\/\//i.test(address)) return
  fetch('/api/open-link', { method: 'POST', body: JSON.stringify({ url: address }) })
    .then(res => { if (!res.ok) failed() }, failed)
}

// `host`: input(view, data, typed), confirm(lines), search(), note(text)
export function createView(libs, build, host) {
  const follow = (event, address) => openLink(event, address, () => host.note('這個網址打不開'))
  const term = new libs.Terminal({
    allowProposedApi: true, // search highlighting needs it
    fontFamily: color('--mono'), fontSize: 14, lineHeight: 1, // more would leave gaps in frames and block pictures
    reflowCursorLine: true, // the newer conpty does not redraw the line being typed after a change of width
    scrollback: 5000, cursorBlink: !reducedMotion.matches, cursorInactiveStyle: 'outline',
    minimumContrastRatio: 4.5, theme: theme(),
    linkHandler: { activate: follow },
    ...(build && { windowsPty: { backend: 'conpty', buildNumber: build } }),
  })
  const fit = new libs.FitAddon(), search = new libs.SearchAddon()
  term.loadAddon(fit)
  term.loadAddon(search)
  term.loadAddon(new libs.WebLinksAddon(follow))
  const node = el('div', 'term-view')
  const view = { term, fit, search, node, seq: 0, got: false, opened: false, ended: false, answering: false }

  // What a program asks the terminal is answered by one window only, and never for output that is replayed.
  const silent = () => !view.answering
  for (const id of [{ final: 'c' }, { prefix: '>', final: 'c' }, { prefix: '=', final: 'c' }, { final: 'n' }, { prefix: '?', final: 'n' },
    { intermediates: '$', final: 'p' }, { prefix: '?', intermediates: '$', final: 'p' }, { prefix: '>', final: 'q' }]) term.parser.registerCsiHandler(id, silent)
  term.parser.registerDcsHandler({ intermediates: '$', final: 'q' }, silent)
  for (const code of [4, 10, 11, 12]) term.parser.registerOscHandler(code, data => data.includes('?') && silent())

  term.onData(data => host.input(view, data))

  const copy = () => {
    navigator.clipboard.writeText(term.getSelection()).catch(() => host.note('複製不了：瀏覽器不允許使用剪貼簿'))
    term.clearSelection()
  }
  // several lines can each run something: asked first, unless the program inside takes a paste as one piece
  async function paste(text) {
    if (!text) return
    const lines = text.split(/\r\n|\r|\n/)
    if (lines.at(-1) === '') lines.pop()
    if (lines.length > 1 && !term.modes.bracketedPasteMode && !await host.confirm(lines.length)) return term.focus()
    term.paste(text)
    term.focus()
  }

  term.attachCustomKeyEventHandler(event => {
    if (event.ctrlKey && event.code === 'Backquote') return false // for the page
    // with the search open, Esc closes that and the program inside does not get it
    if (event.key === 'Escape' && host.searching()) {
      if (event.type === 'keydown') { event.preventDefault(); host.closeSearch() }
      return false
    }
    if (!event.ctrlKey || event.altKey || event.metaKey) return true
    const down = event.type === 'keydown'
    if (event.code === 'KeyF' && !event.shiftKey) {
      if (down) { event.preventDefault(); host.search() }
      return false
    }
    if (event.code === 'KeyC' && (term.hasSelection() || event.shiftKey)) {
      if (down) { event.preventDefault(); if (term.hasSelection()) copy() }
      return false
    }
    // left to the browser, which then pastes
    return event.code !== 'KeyV'
  })
  node.addEventListener('paste', event => {
    event.preventDefault()
    event.stopPropagation()
    paste(event.clipboardData.getData('text/plain'))
  }, true)
  node.addEventListener('contextmenu', event => {
    event.preventDefault()
    if (term.hasSelection()) return copy()
    navigator.clipboard.readText().then(paste, () => host.note('貼不上：瀏覽器不允許讀取剪貼簿，請改按 Ctrl+V'))
  })
  // Esc belongs to the program inside
  node.addEventListener('keydown', event => { if (event.key === 'Escape') event.stopPropagation() })

  view.show = () => {
    node.hidden = false
    if (view.opened || !node.isConnected || !node.clientHeight) return
    view.opened = true
    openStyled(term, node)
  }
  // how many columns and rows fit the space, or null while it cannot be measured
  view.room = () => {
    if (!view.opened || !node.clientHeight) return null
    const room = fit.proposeDimensions()
    return room && room.cols > 1 && room.rows > 0 ? { cols: Math.min(1000, room.cols), rows: Math.min(500, room.rows) } : null
  }
  view.resize = (cols, rows) => { if (cols !== term.cols || rows !== term.rows) term.resize(cols, rows) }
  view.dispose = () => { term.dispose(); node.remove() }
  return view
}

export function createSearch(current, closed) {
  const bar = el('div', 'term-search'), input = el('input'), count = el('span', 'term-count')
  const previous = button('', '↑'), next = button('', '↓'), close = button('', '×')
  input.type = 'search'
  input.placeholder = '搜尋輸出'
  input.setAttribute('aria-label', '搜尋輸出')
  previous.title = previous.ariaLabel = '上一個（Shift+Enter）'
  next.title = next.ariaLabel = '下一個（Enter）'
  close.title = close.ariaLabel = '關閉搜尋（Esc）'
  bar.append(input, count, previous, next, close)
  bar.hidden = true
  const decorations = { matchBackground: '#3b3054', activeMatchBackground: '#7a5c1e', matchOverviewRuler: '#bc92ff', activeMatchColorOverviewRuler: '#ffc46b' }
  let watched = null, view = null

  function find(back, incremental = false) {
    const now = current()
    if (!now) return
    if (now !== view) {
      watched?.dispose()
      view?.search.clearDecorations()
      view = now
      watched = view.search.onDidChangeResults(({ resultIndex, resultCount }) => {
        count.textContent = !input.value ? '' : resultCount ? `${resultIndex + 1 || '?'} / ${resultCount}` : '找不到'
      })
    }
    if (!input.value) { view.search.clearDecorations(); count.textContent = ''; return }
    view.search[back ? 'findPrevious' : 'findNext'](input.value, { decorations, incremental })
  }
  function hide() {
    if (bar.hidden) return
    bar.hidden = true
    view?.search.clearDecorations()
    view?.term.clearSelection()
    closed()
  }
  input.oninput = () => find(false, true)
  previous.onclick = () => find(true)
  next.onclick = () => find(false)
  close.onclick = hide
  bar.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); hide() }
    else if (event.key === 'Enter' && event.target === input && !event.isComposing) { event.preventDefault(); find(event.shiftKey) }
    else if (event.ctrlKey && event.code === 'KeyF') { event.preventDefault(); input.select() }
  })
  return { bar, hide, isOpen: () => !bar.hidden, open() { bar.hidden = false; input.focus(); input.select(); find(false, true) } }
}
