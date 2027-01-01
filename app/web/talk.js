// What goes between the main agent and its subagents, as bubbles in the right column.
import { el, button, reconcile } from './dom.js'
import { createPane } from './scroll-pane.js'

const LOADS = 4, NEAR = 400 // contents fetched at once, and how close to the view a bubble must be
const ENDED = { completed: '完成了，沒有留下內容', failed: '失敗，沒有完成', killed: '被停止了' }

const clock = t => { const d = new Date(t); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` }

// host: here() the session on screen, soon(), isOpen(key), folding(pane, key, text, step, short), measure(list), onEarlier()
export function createTalk(host) {
  const pane = createPane({ label: '主 agent 和 subagent 的往來', onEarlier: host.onEarlier, onWidth: host.measure })
  pane.wrap.classList.add('talk-wrap')
  const near = new Set() // bubbles close to the view whose content is still to be fetched
  let loading = 0
  const watcher = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) near[isIntersecting ? 'add' : 'delete'](target)
    pump()
  }, { root: pane.scroll, rootMargin: `${NEAR}px 0px` })

  function signature(item) {
    const here = host.here()
    if (item.type !== 'entry') return item.text
    const got = here.details.get(item.key)
    return JSON.stringify([here.epoch, item.who, item.t, item.text, item.status, !!item.need,
      got && (got.failed ? 'failed' : 'got'), host.isOpen(`${item.key}/full`), here.full.has(item.step.i)])
  }

  // the same bubble as the main agent's reply; a subagent's only differs in colour
  function update(node, item) {
    const sig = signature(item)
    if (node.sig === sig) return
    node.sig = sig
    node.className = `item ${item.type}${item.type === 'entry' ? ' msg' : ''}${node.classList.contains('flying') ? ' flying' : ''}`
    watcher.unobserve(node)
    near.delete(node)
    if (item.type !== 'entry') return node.replaceChildren(el('p', '', item.text))
    const here = host.here(), bubble = el('div', item.from === 'sub' ? 'bubble sub' : 'bubble')
    delete node.dataset.measured
    node.replaceChildren(el('p', 'who', `${item.who}・${clock(item.t)}`), bubble)
    const bad = item.status === 'failed' || item.status === 'killed'
    const none = () => bubble.append(el('p', bad ? 'bubble-note bad' : 'bubble-note', ENDED[item.status] ?? '（沒有內容）'))
    const folded = (text, step) => bubble.append(...host.folding(pane, item.key, text, step, item.from === 'main'))
    if (!item.need) return item.text ? folded(item.text, item.step) : none()
    const got = here.details.get(item.key)
    node.need = { key: item.key, i: item.step.i, detail: !item.need.content }
    if (!got) {
      bubble.append(el('p', 'bubble-note', '讀取中…'))
      watcher.observe(node) // observing afresh reports where it is now
      return
    }
    if (got.failed) {
      const again = button('more-full', '再試一次')
      again.onclick = () => {
        here.details.delete(item.key)
        near.add(node)
        pump()
        host.soon()
      }
      bubble.append(el('p', 'bubble-note', '讀不到內容'), again)
      return
    }
    const found = item.need.content ? got : got.sections.find(s => s.label === item.need.detail && !s.empty && !s.pending)
    if (!found?.text) return none()
    folded(found.text, null)
    if (found.over) bubble.append(el('p', 'log-note', '內容太長，後面沒有顯示'))
  }

  // fetches for the bubbles near the view, a few at a time; none while the list is not shown
  function pump() {
    const here = host.here()
    for (const node of near) {
      if (loading >= LOADS) return
      if (!pane.scroll.clientHeight) return
      const { key } = node.need
      if (node.isConnected && here.asked.has(key)) continue // on its way
      near.delete(node)
      if (node.isConnected && !here.details.has(key)) load(here, node.need)
    }
  }

  // a subagent's report, or what was sent along with a dispatch or a message
  async function load(mine, { key, i, detail }) {
    const epoch = mine.epoch
    loading++
    mine.asked.add(key)
    const res = await fetch(`/api/session/${mine.id}/step/${i}${detail ? '/detail' : ''}?epoch=${epoch}`).catch(() => null)
    const got = res?.ok ? await res.json().catch(() => null) : null
    loading--
    mine.asked.delete(key)
    if (mine.epoch === epoch) mine.details.set(key, got ?? { failed: true })
    if (host.here() === mine) {
      pane.grew()
      host.soon()
      pump()
    } else if (host.here()) pump()
  }

  return {
    pane,
    reset(place) {
      watcher.disconnect()
      near.clear()
      pane.reset(place)
    },
    // `dress` sets what is around the list: it changes heights, so it comes before the position is settled
    paint(items, dress) {
      const at = pane.begin(false)
      reconcile(pane.list, items, () => el('div', 'item'), update)
      host.measure(pane.list, true)
      dress()
      pane.end(at, items.reduce((most, i) => i.type === 'entry' ? Math.max(most, i.t) : most, 0))
    },
  }
}
