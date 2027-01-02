// Pictures in the conversation: the thumbnails under a message or a result, the paths in the words that
// open them, and the large view. File names are untrusted text: textContent and attributes only.
import { el, button } from './dom.js'
import { iconButton } from './icons.js'

const SHOWN = 6, TAIL = 10
const WHY = { 404: '找不到圖片', 413: '圖片太大，沒有顯示' }, BROKEN = '打不開這張圖片'

/* ---------- the large view ---------- */

let view = null // { box, from, url, behind }
let swallow = false // an Esc held down after it closed the picture is still ours

function open(url, name, from) {
  if (view) return
  const box = el('div', 'lightbox'), top = el('div', 'lightbox-top'), stage = el('div', 'lightbox-stage')
  const close = iconButton('lightbox-close', 'close', '關閉'), img = el('img')
  img.alt = name || '圖片'
  img.onerror = () => img.replaceWith(el('p', '', BROKEN))
  img.src = url
  box.setAttribute('role', 'dialog')
  box.setAttribute('aria-modal', 'true')
  box.setAttribute('aria-label', name || '圖片')
  top.append(el('span', 'lightbox-name', name), close)
  stage.append(img)
  box.append(top, stage)
  // anywhere but the picture closes it
  box.onclick = event => { if (event.target !== img) shut() }
  // nothing behind it can be reached meanwhile
  const behind = [...document.body.children].filter(n => !n.inert)
  for (const node of behind) node.inert = true
  document.body.append(box)
  view = { box, from, url, behind }
  close.focus()
}

function shut() {
  if (!view) return
  const { box, from, url, behind } = view
  view = null
  box.remove()
  for (const node of behind) node.inert = false
  // what was pressed may have been drawn again in the meantime
  const back = from.isConnected ? from : document.querySelector(`[data-picture="${CSS.escape(url)}"]`)
  back?.focus({ preventScroll: true })
}

// Registered when the program loads, before every other handler: Esc closes the picture and nothing else.
globalThis.addEventListener?.('keydown', event => {
  if (event.key !== 'Escape' || !(view || (swallow && event.repeat))) return
  event.preventDefault()
  event.stopImmediatePropagation()
  swallow = true
  shut()
}, true)
globalThis.addEventListener?.('keyup', event => { if (event.key === 'Escape') swallow = false }, true)

// paths in the words, marked once their picture is known to be there
const pressed = event => event.target.closest?.('.pic-link')
globalThis.addEventListener?.('click', event => {
  const link = pressed(event)
  if (!link || !getSelection().isCollapsed) return
  event.preventDefault()
  open(link.dataset.picture, link.dataset.name, link)
})
globalThis.addEventListener?.('keydown', event => {
  const link = (event.key === 'Enter' || event.key === ' ') && pressed(event)
  if (!link || event.target !== link) return
  event.preventDefault()
  if (!event.repeat) open(link.dataset.picture, link.dataset.name, link)
})

/* ---------- paths in the words ---------- */

function pressable(node, url, name) {
  node.classList.add('pic-link')
  node.dataset.picture = url
  node.dataset.name = name
  node.tabIndex = 0
  node.setAttribute('role', 'button')
}

// a path found inside a longer one is not the same file
const PART = /[A-Za-z0-9_\\/-]/
const inside = (text, at, end) => PART.test(text[at - 1] ?? '') || PART.test(text[end] ?? '')

function mark(body, { raw, url, name }) {
  for (const node of body.querySelectorAll('code, [data-file]')) {
    if (node.closest('pre, a, .pic-link')) continue
    if (raw.includes(node.dataset.file ?? node.textContent.trim())) pressable(node, url, name)
  }
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT), texts = []
  while (walker.nextNode()) if (!walker.currentNode.parentElement.closest('pre, a, .pic-link')) texts.push(walker.currentNode)
  const longest = [...raw].sort((a, b) => b.length - a.length)
  for (let text of texts) {
    for (let from = 0; ;) {
      let at = -1, word = ''
      for (const w of longest) {
        const found = text.data.indexOf(w, from)
        if (found >= 0 && (at < 0 || found < at)) { at = found; word = w }
      }
      if (at < 0) break
      if (inside(text.data, at, at + word.length)) { from = at + 1; continue }
      const hit = text.splitText(at), rest = hit.splitText(word.length), span = el('span')
      hit.replaceWith(span)
      span.append(hit)
      pressable(span, url, name)
      text = rest
      from = 0
    }
  }
}

/* ---------- thumbnails ---------- */

// Something above what you are reading got shorter: the lines you see stay, and an end stays the end.
function keepPlace(node, change) {
  const box = node.closest('.chat, .log')
  if (!box) return change()
  const atEnd = box.scrollTop + box.clientHeight >= box.scrollHeight - 14
  const above = node.getBoundingClientRect().top < box.getBoundingClientRect().top, height = box.scrollHeight, top = box.scrollTop
  change()
  if (atEnd) box.scrollTop = 1e9
  else if (above) box.scrollTop = top + box.scrollHeight - height
}

function fileName(name) {
  const cap = el('figcaption')
  cap.title = name
  // cut in the middle: the end of a name says the most
  const cut = name.length > TAIL * 2 ? name.length - TAIL : name.length
  cap.append(el('span', '', name.slice(0, cut)), el('span', '', name.slice(cut)))
  return cap
}

function thumbnail(url, name, ready) {
  const figure = el('figure', 'pic loading'), press = button('pic-open', ''), img = el('img')
  press.setAttribute('aria-label', `放大圖片 ${name}`.trim())
  press.dataset.picture = url
  press.onclick = () => open(url, name, press)
  img.alt = name || '圖片'
  img.loading = 'lazy'
  img.onload = () => { figure.classList.remove('loading'); ready() }
  img.onerror = async () => {
    // an <img> does not say why: ask once more
    let status = 0
    try { status = (await fetch(url)).status } catch {}
    // out of date: the message is about to be drawn again
    if (status === 409 || !figure.isConnected) return
    keepPlace(figure, () => {
      figure.className = 'pic bad'
      figure.replaceChildren(el('p', '', `${name ? `${name}：` : ''}${WHY[status] ?? BROKEN}`))
    })
  }
  img.src = url
  press.append(img)
  figure.append(press)
  if (name) figure.append(fileName(name))
  return figure
}

// The pictures of one step. `base` is the step's address, `list` one { name, raw } for each picture,
// or `count` when they have no names. Keep the node and put it back when its message is drawn again;
// link() marks the paths in the words drawn now.
export function pictures({ base, epoch, list, count = list.length }) {
  const node = el('div', 'pics'), loaded = [], known = new Set()
  let body = null, made = 0, asked = false
  // a picture is there: its path in the words can be pressed
  const found = (url, item) => {
    if (!item?.raw || known.has(url)) return
    known.add(url)
    const words = { raw: item.raw, url, name: item.name }
    loaded.push(words)
    if (body) mark(body, words)
  }
  const add = upTo => {
    for (; made < upTo; made++) {
      const url = `${base}/image/${made}?epoch=${epoch}`, item = list?.[made], name = item?.name ?? ''
      node.insertBefore(thumbnail(url, name, () => found(url, item)), more.parentNode === node ? more : null)
    }
  }
  const more = button('more-pics', `還有 ${count - SHOWN} 張`)
  node.append(more)
  more.onclick = () => {
    const first = made
    add(count)
    more.remove()
    node.children[first]?.querySelector('button')?.focus({ preventScroll: true })
  }
  add(Math.min(count, SHOWN))
  if (count <= SHOWN) more.remove()
  // the thumbnails may be far below the words, or not shown yet: when the words are near, ask which are there
  const near = list?.some(item => item.raw) && new IntersectionObserver(async entries => {
    if (!entries.some(e => e.isIntersecting)) return
    near.disconnect()
    asked = true
    try {
      const res = await fetch(`${base}/image/all?epoch=${epoch}`)
      if (res.ok) (await res.json()).forEach((status, i) => { if (status === 200) found(`${base}/image/${i}?epoch=${epoch}`, list[i]) })
    } catch { asked = false }
  }, { rootMargin: '200px' })
  node.link = next => {
    body = next
    for (const words of loaded) mark(next, words)
    if (!near || asked) return
    near.disconnect()
    near.observe(next)
  }
  return node
}
