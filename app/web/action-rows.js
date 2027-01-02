// One action as a line you can press, with its detail below. Used by the action logs and by the main
// agent's conversation.
import { el, button, setText, setAttr, setClass } from './dom.js'
import { render as renderMarkdown } from './markdown.js'
import { pictures } from './images.js'

const NO_DETAIL = '讀不到這個動作的細節'

export function fillRow(row, data) {
  const [left, right] = row.children
  setClass(row, `step${data.cls ? ' ' + data.cls : ''}${data.bad ? ' bad' : ''}${row.dataset.inner ? ' inner' : ''}`)
  setText(left, data.left)
  setText(right, data.right)
  if (data.title && row.title !== data.title) row.title = data.title
}

export function newRow() {
  const row = el('div', 'step')
  row.append(el('span'), el('span'))
  return row
}

// a long part shown whole, or folded again
export function setFull(node, open) {
  const more = node.querySelector(':scope > .more-full')
  node.classList.toggle('full', open)
  setText(more, open ? '收合內容' : '看完整內容')
  more.setAttribute('aria-expanded', open)
}

// `mine` is the owner's data: { base, epoch, fold: { details, full, tucked }, details: Map }. The owner keeps
// the place on screen: resize() for what you press, arrive() for what was asked for.
export function createActionRows({ alive, resize, arrive, find, measure, toggled = () => {} }) {
  // a line you can press, with its detail below (not a button, so its words can be selected)
  function create(mine, row = newRow()) {
    const box = el('div', 'act')
    row.setAttribute('role', 'button')
    row.tabIndex = 0
    row.onclick = () => toggle(mine, box)
    row.onkeydown = event => {
      if (event.key !== 'Enter' && event.key !== ' ') return
      event.preventDefault()
      if (!event.repeat) toggle(mine, box, true)
    }
    box.append(row)
    return box
  }

  function toggle(mine, box, byKey) {
    if (!alive(mine)) return
    const row = box.firstElementChild, picked = getSelection()
    // selecting words is not pressing
    if (!byKey && !picked.isCollapsed && picked.containsNode(row, true)) return
    const { details, tucked } = mine.fold, i = box.step.i, fresh = []
    resize(mine, box, () => {
      tucked.delete(i)
      if (details.has(i)) {
        details.delete(i)
        mine.details.delete(i)
        toggled(mine, i, false)
      } else {
        details.add(i)
        toggled(mine, i, true)
      }
      paint(mine, box, fresh)
      measure(fresh)
    })
  }

  // Asks the server; what is already shown stays until the answer is here.
  async function load(mine, i, finished) {
    const held = mine.details.get(i)
    const entry = { data: held?.data, loading: true, finished }
    mine.details.set(i, entry)
    let got = null
    try {
      const res = await fetch(`${mine.base}/step/${i}/detail?epoch=${mine.epoch}`)
      if (res.ok) got = await res.json()
    } catch {}
    // closed, asked again, or another session in the meantime
    if (!alive(mine) || mine.details.get(i) !== entry) return
    entry.loading = false
    entry.data = got
    const box = find(i)
    if (box) arrive(mine, () => {
      const fresh = []
      paint(mine, box, fresh)
      measure(fresh)
    })
  }

  function createSection(mine, i, at, section, waiting) {
    const node = el('div', `sec${section.bad ? ' bad' : ''}`), clip = el('div', 'clip'), more = button('more-full', '')
    const body = el('div', 'sec-body'), key = `${i}:${at}`
    if (section.pending || section.empty) {
      body.classList.add('quiet')
      body.textContent = section.pending ? waiting : section.text
    } else if (section.kind === 'diff') {
      for (const [sign, text] of section.lines) body.append(el('div', sign === '+' ? 'add' : sign === '-' ? 'gone' : 'same', `${sign === '-' ? '−' : sign} ${text}`))
      if (section.over) body.append(el('div', 'same', section.over))
    } else if (section.kind === 'md') {
      body.classList.add('md')
      renderMarkdown(body, section.text)
    } else body.textContent = section.text
    clip.append(body)
    clip.hidden = !!section.images && !section.text // only pictures came back
    more.onclick = () => {
      const open = !mine.fold.full.has(key)
      if (open) mine.fold.full.add(key)
      else mine.fold.full.delete(key)
      resize(mine, node, () => setFull(node, open))
    }
    node.append(el('div', 'sec-name', section.label), clip, more)
    if (section.images) node.append(pictures({ base: `${mine.base}/step/${i}`, epoch: mine.epoch, count: section.images }))
    setFull(node, mine.fold.full.has(key))
    return node
  }

  // Brings the part below an action up to date. Sections that did not change are left alone.
  function paint(mine, box, fresh) {
    const step = box.step, i = step.i, open = mine.fold.details.has(i)
    setAttr(box.firstElementChild, 'aria-expanded', open)
    box.classList.toggle('on', open)
    let panel = box.children[1]
    if (!open) return void panel?.remove()
    if (!panel) box.append(panel = el('div', 'detail'))

    let entry = mine.details.get(i)
    const finished = !!step.res
    // not read yet, or read while it was still running and it has finished since
    if (!entry || (!entry.loading && entry.data?.pending && finished && !entry.finished)) {
      load(mine, i, finished)
      entry = mine.details.get(i)
    }
    if (!entry.data) {
      const state = entry.loading ? 'loading' : 'failed'
      if (panel.state === state) return
      panel.state = state
      if (entry.loading) return panel.replaceChildren(el('p', 'log-note', '讀取中…'))
      const retry = button('retry', NO_DETAIL)
      retry.onclick = () => resize(mine, box, () => { mine.details.delete(i); paint(mine, box, []) })
      return panel.replaceChildren(retry)
    }
    if (panel.state !== 'ok') panel.replaceChildren()
    panel.state = 'ok'
    const waiting = box.running ? '還在執行…' : step.res?.k === 'int' ? '中斷' : '沒有完成'
    entry.data.sections.forEach((section, at) => {
      // pictures are asked for by epoch, so a new one draws them again
      const current = panel.children[at], sig = JSON.stringify(section) + (section.pending ? waiting : '') + (section.images ? mine.epoch : '')
      if (current?.sig === sig) return
      const node = createSection(mine, i, at, section, waiting)
      node.sig = sig
      if (current) current.replaceWith(node)
      else panel.append(node)
      fresh.push(node)
    })
    while (panel.children.length > entry.data.sections.length) panel.lastElementChild.remove()
  }

  return { create, paint }
}
