// A list that follows its end, stays put while you read further up, and says when something new came.
// Both the conversation and what goes between agents are one of these.
import { el, button } from './dom.js'

// onEarlier: you asked for older messages; onWidth: what is too long has to be judged again
export function createPane({ label, onEarlier, onWidth }) {
  const wrap = el('div', 'chat-wrap'), scroll = el('div', 'chat')
  scroll.tabIndex = 0
  scroll.setAttribute('aria-label', label)
  const earlier = button('chat-earlier', '載入更早的對話'), note = el('p', 'chat-note'), list = el('div', 'chat-list')
  const pad = el('div') // room that lets a pressed line stay where it was
  const pill = button('new chat-new', '↓ 新訊息')
  pill.hidden = true
  scroll.append(earlier, note, list, pad)
  wrap.append(scroll, pill)

  let stuck = true, released = false // released: you opened or closed something, stay until you go down yourself
  let userAt = -1e9, touchedAt = -1e9, width = 0, unseen = true, grown = false, latest = 0
  let mark = null // the first line in view and how far down it is
  let shape = '' // how large everything was when it was last put at the end
  let wanted = null // a position to go back to, once its line is listed again

  const following = () => stuck && !released
  const atBottom = () => scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - 14
  const measured = () => `${scroll.clientWidth} ${scroll.clientHeight} ${scroll.scrollHeight}`
  function toBottom() {
    stuck = true
    wanted = null
    pad.style.height = ''
    scroll.scrollTop = 1e9
    pill.hidden = true
    shape = measured()
  }
  // only as much room below as the position needs
  const trimPad = () => { pad.style.height = `${Math.max(0, scroll.clientHeight - (scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop))}px` }
  // the first lines in view, to put one of them back where it was
  function anchors() {
    const edge = scroll.getBoundingClientRect().top
    return [...list.children].map(n => [n, n.getBoundingClientRect()])
      .filter(([, r]) => r.bottom > edge + 1).map(([n, r]) => [n, r.top])
  }
  function restore(before) {
    const kept = before.find(([n]) => n.isConnected)
    if (!kept) return
    const by = kept[0].getBoundingClientRect().top - kept[1]
    if (by) scroll.scrollTop += by
  }
  function record() {
    if (unseen || wanted || !scroll.clientHeight) return
    const [first] = anchors()
    mark = first ? { key: first[0].dataset.key, top: first[1] - scroll.getBoundingClientRect().top } : null
  }
  function put(at) {
    const node = list.querySelector(`:scope > [data-key="${CSS.escape(at.key)}"]`)
    if (!node) return false
    pad.style.height = `${scroll.clientHeight}px`
    scroll.scrollTop += node.getBoundingClientRect().top - scroll.getBoundingClientRect().top - at.top
    trimPad()
    return true
  }
  const goBack = () => { if (wanted && put(wanted)) wanted = null }

  const byYou = () => { userAt = performance.now(); wanted = null; if (atBottom()) released = false }
  scroll.addEventListener('scroll', () => {
    if (unseen || !scroll.clientHeight) return
    // the column became narrower or its lines longer, not you going up: keep to the end
    if (following() && !atBottom() && measured() !== shape && performance.now() - touchedAt > 500) return toBottom()
    stuck = atBottom()
    if (stuck) {
      pill.hidden = true
      if (performance.now() - userAt < 1000) released = false
    }
    record()
  }, { passive: true })
  const touch = () => { touchedAt = performance.now() }
  for (const kind of ['wheel', 'touchmove', 'keydown']) scroll.addEventListener(kind, touch, { passive: true })
  scroll.addEventListener('wheel', event => { wanted = null; if (event.deltaY > 0) byYou() }, { passive: true })
  scroll.addEventListener('touchmove', byYou, { passive: true })
  scroll.addEventListener('keydown', event => { if (['End', 'PageDown', 'ArrowDown'].includes(event.key) || (event.key === ' ' && event.target === scroll)) byYou() })
  scroll.addEventListener('pointerdown', event => { if (event.target === scroll) { wanted = null; userAt = touchedAt = 1e12 } }) // on the scrollbar, until let go
  addEventListener('pointerup', () => { if (userAt === 1e12) userAt = touchedAt = performance.now() })
  pill.onclick = () => { released = false; toBottom(); scroll.focus({ preventScroll: true }) }
  earlier.onclick = () => { stuck = false; onEarlier() }

  new ResizeObserver(() => {
    if (!scroll.clientHeight) { unseen = true; return } // another tab, or folded away
    const again = unseen, rewrapped = again || scroll.clientWidth !== width
    width = scroll.clientWidth
    if (rewrapped) onWidth(list)
    unseen = false
    if (following()) toBottom()
    else if (wanted) goBack()
    else if (rewrapped && mark) put(mark)
    record()
  }).observe(scroll)

  return {
    wrap, scroll, list, earlier, note,
    // another session: `place` is where you were in it, from place()
    reset(place) {
      list.replaceChildren()
      pad.style.height = ''
      released = false
      stuck = place?.stuck ?? true
      mark = place?.mark ?? null
      wanted = stuck ? null : mark
      latest = place?.latest ?? 0
      pill.hidden = !place?.pill
    },
    place: () => ({ stuck: following(), mark: wanted ?? mark, latest, pill: !pill.hidden }),
    release() { released = true },
    // something that was asked for has arrived; the next paint holds the first line that starts in view
    grew() { grown = true },
    // Changes the list around the line you pressed: it stays where it is, or comes into view when it was above.
    holdAt(node, change) {
      released = true
      const top = Math.max(node.getBoundingClientRect().top, scroll.getBoundingClientRect().top)
      change()
      if (!node.isConnected) return
      pad.style.height = `${scroll.clientHeight}px`
      scroll.scrollTop += node.getBoundingClientRect().top - top
      trimPad()
      record()
    },
    // words arriving in a line: the end keeps up, anything else stays put
    arrive(change) {
      const follow = following() && getSelection().isCollapsed
      const before = follow ? [] : anchors()
      change()
      if (follow) toBottom()
      else restore(before)
      record()
    },
    // before the list is redrawn; `force`: go to the end whatever you were reading
    begin(force) {
      if (force) released = false
      const seen = !!scroll.clientHeight, follow = force || following()
      const before = follow || !seen ? [] : anchors()
      const edge = scroll.getBoundingClientRect().top
      // fetched words make a line grow downward: not the one cut off above
      if (grown) before.sort(([, a], [, b]) => (a < edge) - (b < edge))
      grown = false
      return { seen, follow, before }
    },
    // after it; `newest` is the time of the latest message listed
    end({ seen, follow, before }, newest) {
      const news = latest && newest > latest
      latest = Math.max(latest, newest)
      if (!seen) { if (news && !following()) pill.hidden = false; return }
      if (follow) toBottom()
      else {
        if (wanted) goBack()
        else restore(before)
        if (news) pill.hidden = false
      }
      record()
    },
  }
}
