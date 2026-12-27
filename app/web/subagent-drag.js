// Dragging a chooser name or a block with the mouse or a pen: the tag, the target frame, auto scroll.
// What a drop does is decided by the owner (`action`), for the frame and for the release alike.
import { el, setText, setAttr } from './dom.js'
import { lampOf } from './subagent-pick.js'

const START = 6, EDGE = 40, SPEED = 600 // px, px, px per second
let press = null // the button held on something that can be dragged; `tag` is there once it is a drag

export const dragging = () => !!press?.tag
export const cancelDrag = () => press?.end()

// Registered as this module loads, so before every other Esc handler: it cancels the drag and nothing else,
// also while the key stays down and repeats.
let escaping = false
globalThis.addEventListener?.('keydown', event => {
  if (event.key !== 'Escape' || !(dragging() || (escaping && event.repeat))) return
  event.preventDefault()
  event.stopImmediatePropagation()
  escaping = true
  cancelDrag()
}, true)
globalThis.addEventListener?.('keyup', event => { if (event.key === 'Escape') escaping = false }, true)
globalThis.addEventListener?.('blur', () => { escaping = false })

// The click that follows a drag is not a press. `released`: the button is already up.
function swallowClick(released) {
  const off = () => {
    removeEventListener('click', stop, true)
    removeEventListener('pointerup', up, true)
    removeEventListener('pointerdown', off, true)
  }
  const stop = event => {
    if (!event.detail) return // from the keyboard
    event.preventDefault()
    event.stopImmediatePropagation()
  }
  const up = () => setTimeout(off)
  addEventListener('click', stop, true)
  if (released) return up()
  addEventListener('pointerup', up, true)
  addEventListener('pointerdown', off, true) // the release was never heard
}

// root holds the pointer; pills and cards are where things are grabbed.
// agent(id) -> what to show on the tag, or null when the dragged one is gone
// action(drag, over) -> null or { type, id? }; over is { id } (a block), {} (a gap) or null
export function createDrag({ root, pills, cards, agent, action, drop, started }) {
  const find = (box, id) => [...box.children].find(node => node.dataset.key === id)
  const source = drag => find(drag.from === 'pill' ? pills : cards, drag.id)

  // With one or two blocks they fill the area, so a strip at its bottom takes the ones to be added.
  // Its place on screen, or null when there is none.
  function zone(drag) {
    if (!cards.querySelector(':scope > .card') || action(drag, {})?.type !== 'append') return null
    const area = cards.getBoundingClientRect()
    const left = area.left + 12, width = cards.clientWidth - 24, top = area.bottom - 84, height = 72
    return { left, top, width, height }
  }

  function over(drag, x, y) {
    const hit = document.elementFromPoint(x, y)
    if (!hit || !cards.contains(hit)) return null
    const strip = zone(drag)
    if (strip && x >= strip.left && x <= strip.left + strip.width && y >= strip.top && y <= strip.top + strip.height) return {}
    const card = hit.closest('.card')
    return card ? { id: card.dataset.key } : {}
  }

  root.addEventListener('pointerdown', event => {
    if (press || event.button !== 0 || (event.pointerType !== 'mouse' && event.pointerType !== 'pen')) return
    const pill = event.target.closest('.pill'), card = event.target.closest('.card-open')?.closest('.card')
    // a single block has nowhere to go
    if (!pill && !(card && cards.querySelectorAll(':scope > .card').length > 1)) return
    begin(event, { from: pill ? 'pill' : 'block', id: (pill ?? card).dataset.key })
  })

  function begin(down, drag) {
    const stop = new AbortController(), signal = stop.signal, pointer = down.pointerId
    let x = down.clientX, y = down.clientY, frame = 0, last = 0, faded = null
    const mine = press = { tag: null, end }
    const own = event => event.pointerId === pointer

    function end(released = false) {
      if (press !== mine) return
      press = null
      stop.abort()
      cancelAnimationFrame(frame)
      if (!mine.tag) return
      swallowClick(released)
      if (root.hasPointerCapture(pointer)) root.releasePointerCapture(pointer)
      faded?.classList.remove('drag-source')
      mine.tag.remove()
      mine.target.remove()
      mine.zone.forEach(node => node.remove())
      document.body.classList.remove('dragging', 'drag-refused')
    }

    function start() {
      const tag = el('div', 'pill drag-tag'), target = el('div', 'drag-target')
      tag.append(el('span'))
      tag.setAttribute('aria-pressed', true)
      tag.setAttribute('aria-hidden', true)
      target.append(el('span'))
      target.hidden = true
      // the strip goes under the tag, its words over it
      const strip = el('div', 'drag-zone'), words = el('div', 'drag-zone-words')
      words.append(el('span', '', '加到這裡'))
      strip.hidden = words.hidden = true
      mine.tag = tag
      mine.target = target
      mine.zone = [strip, words]
      document.body.append(strip, target, words, tag)
      document.body.classList.add('dragging')
      try { root.setPointerCapture(pointer) } catch {}
      started()
    }

    // false when what is dragged is gone, and the drag with it
    function paint() {
      const found = agent(drag.id), node = source(drag)
      if (!found || !node) { end(); return false }
      if (faded !== node) faded?.classList.remove('drag-source')
      faded = node
      node.classList.add('drag-source')
      const { tag, target } = mine
      setText(tag.firstChild, found.name)
      setAttr(tag, 'data-lamp', lampOf(found.state))
      tag.style.left = Math.max(0, Math.min(x + 12, innerWidth - tag.offsetWidth)) + 'px'
      tag.style.top = Math.max(0, Math.min(y + 12, innerHeight - tag.offsetHeight)) + 'px'
      const at = over(drag, x, y), todo = action(drag, at), strip = zone(drag)
      document.body.classList.toggle('drag-refused', todo?.type === 'pinned')
      for (const node of mine.zone) {
        node.hidden = !strip
        if (!strip) continue
        for (const side of ['left', 'top', 'width', 'height']) node.style[side] = strip[side] + 'px'
        node.classList.toggle('on', todo?.type === 'append')
      }
      target.hidden = !todo || (todo.type === 'append' && !!strip)
      if (target.hidden) return true
      // the block, or the whole area for a gap; only the part that can be seen
      const area = cards.getBoundingClientRect()
      const box = todo.type === 'append' ? area : find(cards, at.id).getBoundingClientRect()
      const top = Math.max(box.top, area.top), bottom = Math.min(box.bottom, area.bottom)
      Object.assign(target.style, { left: box.left + 'px', top: top + 'px', width: box.width + 'px', height: Math.max(0, bottom - top) + 'px' })
      target.classList.toggle('refused', todo.type === 'pinned')
      setText(target.firstChild, todo.type === 'replace' ? `換成 ${found.name}` : todo.type === 'exchange' ? `和 ${found.name} 對調`
        : todo.type === 'append' ? '加到這裡' : '已固定，不能換掉')
      return true
    }

    function scroll(seconds) {
      const area = cards.getBoundingClientRect()
      if (x < area.left || x > area.right || y < area.top || y > area.bottom) return
      const way = y < area.top + EDGE ? -1 : y > area.bottom - EDGE ? 1 : 0
      if (way) cards.scrollTop += way * Math.max(1, Math.round(SPEED * seconds))
    }

    // the page goes on updating under a pointer that does not move
    function tick(time) {
      scroll(Math.min(.05, (time - (last || time)) / 1000))
      last = time
      if (paint()) frame = requestAnimationFrame(tick)
    }

    addEventListener('pointermove', event => {
      if (!own(event)) return
      if (!(event.buttons & 1)) return end() // let go where we could not hear it
      x = event.clientX
      y = event.clientY
      if (mine.tag) return void paint()
      if (Math.hypot(x - down.clientX, y - down.clientY) <= START) return
      start()
      if (paint()) frame = requestAnimationFrame(tick)
    }, { signal })
    addEventListener('pointerup', event => {
      if (!own(event) || event.button !== 0) return
      if (!mine.tag) return end()
      // decided by how things are now, not by what the frame last said
      const todo = agent(drag.id) && source(drag) && action(drag, over(drag, event.clientX, event.clientY))
      end(true)
      if (todo && todo.type !== 'pinned') drop(drag.id, todo)
    }, { signal })
    addEventListener('pointercancel', event => { if (own(event)) end() }, { signal })
    root.addEventListener('lostpointercapture', event => { if (own(event) && event.target === root) end() }, { signal })
    addEventListener('blur', () => end(), { signal })
    // no text is picked up on the way, and the browser does not start a drag of its own
    for (const type of ['selectstart', 'dragstart']) addEventListener(type, event => event.preventDefault(), { signal })
    // a pen would otherwise scroll the area instead
    if (down.pointerType === 'pen') addEventListener('touchmove', event => event.preventDefault(), { signal, passive: false })
  }
}
