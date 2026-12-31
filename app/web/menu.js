// A menu that opens under its button: placing, closing and the keys. The project menu and a block's swap menu,
// and those of the message box, which go above their button when there is no room below.
const open = new Set()
export const menuOpen = () => open.size > 0

export function createMenu({ panel, shade, closed, above = false }) {
  let anchor = null

  function place() {
    const box = anchor.getBoundingClientRect()
    panel.style.left = Math.max(0, Math.min(box.left, innerWidth - panel.offsetWidth - 8)) + 'px'
    const under = box.bottom + 4, over = box.top - panel.offsetHeight - 4
    const top = above && under + panel.offsetHeight > innerHeight - 8 && over >= 0 ? over : Math.min(under, innerHeight - panel.offsetHeight - 8)
    panel.style.top = Math.max(0, top) + 'px'
  }

  function close(restoreFocus) {
    if (!anchor) return
    const button = anchor
    anchor = null
    open.delete(panel)
    panel.hidden = shade.hidden = true
    button.setAttribute('aria-expanded', false)
    closed?.()
    if (restoreFocus) button.focus({ preventScroll: true })
  }

  shade.onpointerdown = event => event.preventDefault()
  shade.onclick = () => close(true)
  panel.addEventListener('keydown', event => {
    if (event.key === 'Tab' || event.key === 'Escape') { event.preventDefault(); close(true); return }
    // a search box is part of the round; Home and End stay its own
    if (event.target.tagName === 'INPUT' && (event.key === 'Home' || event.key === 'End')) return
    const items = [...panel.querySelectorAll('input:not([hidden]),.menu-item:not(:disabled)')], at = items.indexOf(document.activeElement)
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: items.length - 1 }[event.key]
    if (to === undefined) return
    event.preventDefault()
    items[(to + items.length) % items.length].focus()
  })
  addEventListener('resize', () => { if (anchor) place() })
  addEventListener('keydown', event => { if (event.key === 'Escape') close(true) })

  return {
    close,
    // draw the contents first; `first()` is what gets the focus
    open(button, first) {
      close(false)
      anchor = button
      open.add(panel)
      panel.hidden = shade.hidden = false
      button.setAttribute('aria-expanded', true)
      place()
      panel.scrollTop = 0
      first()?.focus()
    },
  }
}
