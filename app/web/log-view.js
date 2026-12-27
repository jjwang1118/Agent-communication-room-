// The action log: turns, folding, markdown, details, scrolling, "load earlier" and "new actions".
// Every instance keeps its own data and state, so several can live side by side.
import { el, button, setText, setAttr, setClass } from './dom.js'
import { stepRow, span, isLive, yourWords } from './plain-tool.js'
import { groupTurns, buildEntries, turnSpan, clockLabel } from './log-groups.js'
import { render as renderMarkdown, plainText, firstText } from './markdown.js'

const KEEP = 2000, TALL = 260
const TOO_LONG = '內容太長，後面沒有顯示'
const NO_DETAIL = '讀不到這個動作的細節'

// what is folded, remembered per log until the page is reloaded
const folds = new Map()
function foldOf(id) {
  let fold = folds.get(id)
  // manual: your choice per turn; held: left open because you were reading; runs: steps of opened runs
  // full: messages and detail sections shown whole; details: actions shown with their detail
  // tucked: details inside a run you closed again; kept: details opened on a row of a closed turn
  if (!fold) folds.set(id, fold = { manual: new Map(), held: new Set(), runs: new Set(), full: new Set(),
    details: new Set(), tucked: new Set(), kept: new Set(), latest: undefined })
  return fold
}
const isOpen = (fold, turn) => turn.untitled || (fold.manual.get(turn.key) ?? (turn.key === fold.latest || fold.held.has(turn.key)))

// status() is the agent's: 'busy' or 'waiting' while something can still be running.
// onChange() asks the owner to call update() soon.
// `sub` is a subagent: once it has ended the log rests at the start of its report, shown whole,
// until you scroll. `compact` is its small block.
export function createLog({ label, status, onChange, sub = false, foldable = true, messageTall = TALL, errorText, compact = false }) {
  // everything known about the agent on screen; replaced as a whole by show()
  let data = null, holding = false, userAt = -1e9
  const newData = (key, base) => ({ base, info: null, epoch: null, first: 0, error: false, steps: new Map(),
    full: new Map(), // step -> whole text of long messages you opened
    details: new Map(), // step -> what was read for an opened action
    turns: [], tickers: [], stale: true, newest: -1, rebuild: false, settled: false, loading: false,
    released: false, // you opened or closed something: stay put until you scroll to the bottom yourself
    rest: null, // a subagent that ended: true while resting at the last reply, false once you took over
    reply: '', // key of that reply's row
    speaker: sub ? '交代：' : '你：', fold: foldOf(key) })

  const stop = new AbortController()
  const foldAll = button('fold-all', '全部展開')
  foldAll.hidden = true
  foldAll.onclick = () => toggleAll()
  const wrap = el('div', 'log-wrap'), log = el('div', 'log')
  log.tabIndex = 0
  log.setAttribute('aria-label', label)
  const earlier = el('div', 'earlier'), earlierButton = button('', '載入更早的紀錄')
  earlierButton.onclick = () => loadEarlier()
  const note = el('p', 'log-note'), list = el('div', 'turns')
  const pad = el('div') // room that lets a clicked line stay where it was
  log.append(earlier, note, list, pad)
  const pill = button('new', '↓ 新動作')
  pill.hidden = true
  pill.onclick = () => { takeOver(); follows(); toBottom(); pill.hidden = true; log.focus({ preventScroll: true }) }
  log.addEventListener('scroll', () => {
    if (!atBottom()) return
    pill.hidden = true
    if (performance.now() - userAt < 1000) follows()
  }, { passive: true })
  // scrolling done by you, not by the page: wheel, scrollbar, keys, touch
  const byYou = () => { userAt = performance.now(); if (atBottom()) follows() }
  log.addEventListener('wheel', event => { if (event.deltaY > 0) byYou() }, { passive: true })
  log.addEventListener('touchmove', byYou, { passive: true })
  log.addEventListener('keydown', event => { if (['End', 'PageDown', 'ArrowDown'].includes(event.key) || (event.key === ' ' && event.target === log)) userAt = performance.now() })
  log.addEventListener('pointerdown', event => { if (event.target === log) userAt = 1e12 }) // on the scrollbar, until let go
  addEventListener('pointerup', () => { if (userAt === 1e12) userAt = performance.now() }, { signal: stop.signal })
  log.addEventListener('pointerdown', () => { holding = true })
  // a resting log is yours as soon as you scroll it
  const takeOver = () => {
    if (!data) return
    if (data.rest) data.rest = false
    data.scrolled = true
    data.folded = false
  }
  const canScroll = down => down ? log.scrollTop + log.clientHeight < log.scrollHeight - 1 : log.scrollTop > 0
  log.addEventListener('wheel', event => { if (event.deltaY && canScroll(event.deltaY > 0)) takeOver() }, { passive: true })
  log.addEventListener('touchmove', takeOver, { passive: true })
  log.addEventListener('keydown', event => { if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(event.key) || (event.key === ' ' && event.target === log)) takeOver() })
  log.addEventListener('pointerdown', event => { if (event.target === log && event.offsetX >= log.clientWidth) takeOver() }) // the scrollbar
  addEventListener('pointerup', () => { holding = false }, { signal: stop.signal })
  addEventListener('pointercancel', () => { holding = false }, { signal: stop.signal })
  wrap.append(log, pill)
  // a smaller column must not leave a following log behind its end
  let followed = true
  // between a change of size and the observer's turn, where the log is says nothing about following
  let size = ''
  const resized = () => `${log.clientWidth}x${log.clientHeight}` !== size
  const atEnd = () => resized() ? followed : atBottom()
  log.addEventListener('scroll', () => { if (!resized()) followed = atBottom() }, { passive: true })
  const observer = new ResizeObserver(() => {
    size = `${log.clientWidth}x${log.clientHeight}`
    measureTall([...list.querySelectorAll('.msg-row, .sec')])
    if (data?.rest) settle()
    else if (followed && !data?.released) toBottom()
  })
  observer.observe(log)
  // text can change height on its own (long parts laid out late, fonts): a resting log stays on its line
  if (sub) observer.observe(list)

  const atBottom = () => log.scrollTop + log.clientHeight >= log.scrollHeight - 14
  const toBottom = () => { log.scrollTop = 1e9 }
  const follows = () => { if (data) data.released = false }
  // only as much room below as the position needs
  const trimPad = () => { pad.style.height = `${Math.max(0, log.clientHeight - (log.scrollHeight - log.clientHeight - log.scrollTop))}px` }
  const selecting = () => { const s = getSelection(); return !s.isCollapsed && s.getRangeAt(0).intersectsNode(list) }

  // rows with selected words must not be folded away under you
  function pinSelected(fold) {
    const range = getSelection().getRangeAt(0)
    for (const node of list.children) {
      if (node.dataset.key[0] === 's' && range.intersectsNode(node)) fold.runs.add(Number(node.dataset.key.slice(1)))
    }
  }

  // puts the start of the last reply at the top; without one, the end
  function settle() {
    if (!data?.rest || selecting() || !log.clientHeight) return
    const node = data.reply && list.querySelector(`:scope > [data-key="${data.reply}"]`)
    if (!node) { pad.style.height = ''; return toBottom() }
    pad.style.height = `${log.clientHeight}px`
    log.scrollTop += node.getBoundingClientRect().top - log.getBoundingClientRect().top - log.clientTop
    trimPad()
    pill.hidden = true
  }

  // where the page itself puts a log: at its end, or at the start of the report
  function atHome() {
    if (atBottom()) return true
    const node = data.reply && list.querySelector(`:scope > [data-key="${data.reply}"]`)
    return !!node && Math.abs(node.getBoundingClientRect().top - log.getBoundingClientRect().top - log.clientTop) <= 4
  }

  // empties the log, and starts on another agent when there is one
  function show(key, base) {
    data = key == null ? null : newData(key, base)
    list.replaceChildren()
    pad.style.height = ''
    log.scrollTop = 0
    foldAll.hidden = true
    earlier.replaceChildren()
    pill.hidden = true
    setText(note, '')
  }

  // one update from the server: { epoch, reset, first, steps, now } or { error }
  function receive(message) {
    const mine = data
    if (!mine) return
    mine.error = !!message.error
    mine.stale = true
    onChange()
    if (message.error) return
    if (message.reset && message.epoch !== mine.epoch) {
      mine.steps.clear()
      mine.rebuild = true
    } else if (message.reset) {
      // too far behind: what lies between is gone, so start from the newest page
      if (message.steps.length && message.steps[0].i > Math.max(-1, ...mine.steps.keys()) + 1) {
        mine.steps.clear()
        mine.rebuild = true
      }
    }
    mine.epoch = message.epoch
    mine.first = message.first
    mine.info = message.now
    const oldest = mine.steps.size ? mine.steps.keys().next().value : 0
    for (const step of message.steps) {
      if (step.i < oldest) continue // an older step that was never loaded
      // over before anyone saw it run: the ball still gets to show it
      if (!message.reset && step.k === 'tool' && step.res && !mine.steps.has(step.i) && Date.now() - step.end < 3000) mine.quick = { name: step.name, at: performance.now() }
      mine.steps.set(step.i, step)
    }
  }

  async function loadEarlier() {
    const mine = data
    if (!mine?.steps.size || mine.loading) return
    mine.loading = mine.folded = true
    earlierButton.setAttribute('aria-disabled', true) // stays focusable
    try {
      const before = mine.steps.keys().next().value
      const res = await fetch(`${mine.base}/steps?before=${before}&epoch=${mine.epoch}`)
      if (!res.ok) throw new Error()
      const got = await res.json()
      if (data !== mine || got.epoch !== mine.epoch || !got.steps.length) return
      mine.first = got.first
      // the unfinished turn at the top may be joined to its beginning: keep it open if it was
      const head = mine.turns[0], wasOpen = head?.key === 'head' && isOpen(mine.fold, head), oldest = head?.steps[0]?.i
      mine.steps = new Map([...got.steps.map(s => [s.i, s]), ...mine.steps])
      if (wasOpen) {
        const joined = groupTurns([...mine.steps.values()]).find(t => t.steps.some(s => s.i === oldest))
        if (joined && joined.key !== 'head') mine.fold.manual.set(joined.key, true)
      }
      paintLog(mine, status(), { stay: true })
    } catch {} finally {
      mine.loading = false
      earlierButton.setAttribute('aria-disabled', false)
    }
  }

  function fill(row, data) {
    const [left, right] = row.children
    setClass(row, `step${data.cls ? ' ' + data.cls : ''}${data.bad ? ' bad' : ''}${row.dataset.inner ? ' inner' : ''}`)
    setText(left, data.left)
    setText(right, data.right)
    if (data.title && row.title !== data.title) row.title = data.title
  }

  const plains = new WeakMap() // step -> its words without markdown signs
  function plain(step) {
    if (!plains.has(step)) plains.set(step, plainText(step.k === 'you' ? yourWords(step.text) : step.text))
    return plains.get(step)
  }

  const openings = new WeakMap() // reply -> what it says first
  function opening(step) {
    if (!openings.has(step)) openings.set(step, firstText(step.text))
    return openings.get(step)
  }

  function createEntry(mine, entry) {
    if (entry.type === 'step') {
      const row = el('div', 'step')
      row.append(el('span'), el('span'))
      if (entry.step.k !== 'tool') return row
      // an action: a line you can press, with its detail below (not a button, so its words can be selected)
      const box = el('div', 'act')
      row.setAttribute('role', 'button')
      row.tabIndex = 0
      row.onclick = () => toggleDetail(mine, box)
      row.onkeydown = event => {
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        if (!event.repeat) toggleDetail(mine, box, true)
      }
      box.append(row)
      return box
    }
    if (entry.type === 'msg') return el('div', 'msg-row')
    if (entry.type === 'foot') return el('div', 'turn-foot')
    const node = button(entry.type === 'run' ? 'run' : 'turn-head', '')
    node.onclick = () => toggle(mine, node)
    return node
  }

  // the message itself; built again only when its words change
  function fillMessage(mine, node, entry) {
    const step = entry.step, data = stepRow(step, 0, false).message
    // under an open turn title the speaker is already named
    if (step.k === 'you') data.who = sub && mine.flat ? mine.speaker : ''
    const sig = `${data.who}\n${data.cut}\n${data.text}`
    if (node.sig === sig) return false
    node.sig = sig
    setClass(node, `msg-row ${step.k}`)
    const clip = el('div', 'clip'), body = el('div', 'md'), more = button('more-full', '')
    const kept = mine.full.get(step.i)
    clip.append(body)
    node.always = data.cut
    node.task = sub && step.k === 'you'
    more.onclick = () => toggleFull(mine, node, step, data.cut)
    node.replaceChildren(...data.who ? [el('div', 'who', data.who)] : [], clip, more)
    // the rest is not here (the page was reloaded in between): start folded
    if (data.cut && !kept) mine.fold.full.delete(step.i)
    node.words = data.text
    node.drawn = undefined
    showFull(node, mine.fold.full.has(step.i), kept)
    return true
  }

  // open: `kept` is the whole text of a cut message; closed: what came with the steps
  function showFull(node, open, kept) {
    const more = node.lastElementChild, text = open && kept ? (node.classList.contains('you') ? yourWords(kept.text) : kept.text) : node.words
    if (node.drawn !== text) {
      const body = node.querySelector('.md')
      renderMarkdown(body, text)
      if (open && kept?.over) body.append(el('p', 'log-note', TOO_LONG))
      node.drawn = text
    }
    node.classList.toggle('full', open)
    setText(more, open ? '收合內容' : '看完整內容')
    more.setAttribute('aria-expanded', open)
  }

  // Changes a message in place: its top stays where it is, or comes into view when it was above.
  function resize(mine, node, change) {
    mine.released = mine.folded = true
    if (mine.rest && node.dataset.key !== mine.reply) mine.rest = false
    const top = Math.max(node.getBoundingClientRect().top, log.getBoundingClientRect().top)
    change()
    pad.style.height = `${log.clientHeight}px`
    log.scrollTop += node.getBoundingClientRect().top - top
    trimPad()
  }

  async function toggleFull(mine, node, step, cut) {
    const { full } = mine.fold, more = node.lastElementChild
    if (node.busy) return
    if (full.has(step.i)) {
      full.delete(step.i)
      return resize(mine, node, () => showFull(node, false))
    }
    if (cut && !mine.full.has(step.i)) {
      node.busy = true
      setText(more, '讀取中…')
      let got = null
      try {
        const res = await fetch(`${mine.base}/step/${step.i}?epoch=${mine.epoch}`)
        if (res.ok) got = await res.json()
      } catch {}
      node.busy = false
      if (data !== mine || !node.isConnected) return
      if (!got) return setText(more, '讀不到這則內容，按一下再試')
      mine.full.set(step.i, got)
    }
    full.add(step.i)
    resize(mine, node, () => showFull(node, true, mine.full.get(step.i)))
  }

  /* ---------- the detail of an action ---------- */

  function toggleDetail(mine, box, byKey) {
    if (data !== mine) return
    const row = box.firstElementChild, picked = getSelection()
    // selecting words is not pressing
    if (!byKey && !picked.isCollapsed && picked.containsNode(row, true)) return
    const { details, tucked, kept } = mine.fold, i = box.step.i, fresh = []
    resize(mine, box, () => {
      tucked.delete(i)
      if (details.has(i)) {
        details.delete(i)
        mine.details.delete(i)
        if (kept.delete(i)) mine.stale = true
      } else {
        details.add(i)
        const turn = mine.turns.find(t => t.steps.some(s => s.i === i))
        if (turn && !isOpen(mine.fold, turn)) kept.add(i)
      }
      paintDetail(mine, box, fresh)
      measureTall(fresh)
    })
  }

  // Asks the server; what is already shown stays until the answer is here.
  async function loadDetail(mine, i, finished) {
    const held = mine.details.get(i)
    const entry = { data: held?.data, loading: true, finished }
    mine.details.set(i, entry)
    let got = null
    try {
      const res = await fetch(`${mine.base}/step/${i}/detail?epoch=${mine.epoch}`)
      if (res.ok) got = await res.json()
    } catch {}
    // closed, asked again, or another session in the meantime
    if (data !== mine || mine.details.get(i) !== entry) return
    entry.loading = false
    entry.data = got
    const box = list.querySelector(`[data-key="s${i}"]`)
    if (box) arrive(mine, () => {
      const fresh = []
      paintDetail(mine, box, fresh)
      measureTall(fresh)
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
    more.onclick = () => {
      const open = !mine.fold.full.has(key)
      if (open) mine.fold.full.add(key)
      else mine.fold.full.delete(key)
      resize(mine, node, () => showFull(node, open))
    }
    node.append(el('div', 'sec-name', section.label), clip, more)
    showFull(node, mine.fold.full.has(key))
    return node
  }

  // Brings the part below an action up to date. Sections that did not change are left alone.
  function paintDetail(mine, box, fresh) {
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
      loadDetail(mine, i, finished)
      entry = mine.details.get(i)
    }
    if (!entry.data) {
      const state = entry.loading ? 'loading' : 'failed'
      if (panel.state === state) return
      panel.state = state
      if (entry.loading) return panel.replaceChildren(el('p', 'log-note', '讀取中…'))
      const retry = button('retry', NO_DETAIL)
      retry.onclick = () => resize(mine, box, () => { mine.details.delete(i); paintDetail(mine, box, []) })
      return panel.replaceChildren(retry)
    }
    if (panel.state !== 'ok') panel.replaceChildren()
    panel.state = 'ok'
    const waiting = box.running ? '還在執行…' : step.res?.k === 'int' ? '中斷' : '沒有完成'
    entry.data.sections.forEach((section, at) => {
      const current = panel.children[at], sig = JSON.stringify(section) + (section.pending ? waiting : '')
      if (current?.sig === sig) return
      const node = createSection(mine, i, at, section, waiting)
      node.sig = sig
      if (current) current.replaceWith(node)
      else panel.append(node)
      fresh.push(node)
    })
    while (panel.children.length > entry.data.sections.length) panel.lastElementChild.remove()
  }

  // long ones fade out and get the button; everything is measured before anything changes
  function measureTall(nodes) {
    const tall = nodes.map(node => {
      const content = node.querySelector('.clip').firstElementChild
      // what a subagent was asked to do shows two lines until you ask for more
      if (node.classList.contains('whole')) return false
      const limit = node.task ? parseFloat(getComputedStyle(content).lineHeight) * 2 + 4 : node.classList.contains('sec') ? TALL : messageTall
      return content.offsetHeight > limit
    })
    nodes.forEach((node, i) => {
      node.classList.toggle('tall', tall[i])
      node.lastElementChild.hidden = !(node.always || tall[i])
    })
  }

  function fillHead(mine, node, entry, status) {
    const { turn, open } = entry, live = isLive(status)
    const said = turn.you ? plain(turn.you) : '更早開始的工作', speaker = mine.speaker
    const result = entry.result && (entry.result.text ?? opening(entry.result.reply))
    const sig = `${open}\n${entry.first}\n${said}\n${result}`
    if (node.sig !== sig) {
      node.sig = sig
      setClass(node, `turn-head${open ? ' open' : ''}${entry.first ? ' first' : ''}`)
      const arrow = el('span', 'arrow', open ? '▾' : '▸'), col = el('span', 'col')
      arrow.setAttribute('aria-hidden', 'true')
      col.append(el('span', open && turn.you ? 'who' : 'said', open && turn.you ? speaker : sub && turn.you ? speaker + said : said))
      if (result) col.append(el('span', 'result', result))
      if (!open) col.append(el('span', 'meta'))
      node.replaceChildren(arrow, col)
      node.setAttribute('aria-expanded', open)
      node.label = turn.you ? `${sub ? speaker : '你說：'}${said}` : said
    }
    node.turn = turn
    const meta = node.querySelector('.meta')
    const write = () => {
      const words = turnWords(entry, live)
      if (meta) setText(meta, words)
      setAttr(node, 'aria-label', [node.label, result && `結果：${result}`, !open && words].filter(Boolean).join('。'))
    }
    write()
    if (entry.latest && live) mine.tickers.push(write)
  }

  function turnWords({ turn, latest }, live) {
    const { from, to } = turnSpan(turn), now = Date.now()
    return `${clockLabel(from, now)}・${span(((latest && live ? Math.max(now, to) : to) - from) / 1000)}`
  }

  function fillEntry(mine, node, entry, status, fresh) {
    const live = isLive(status)
    if (entry.type === 'head') fillHead(mine, node, entry, status)
    else if (entry.type === 'msg') {
      const changed = fillMessage(mine, node, entry), whole = sub && entry.key === mine.reply
      if (changed || node.classList.contains('whole') !== whole) fresh.push(node)
      node.classList.toggle('whole', whole)
    }
    else if (entry.type === 'foot') {
      const write = () => setText(node, turnWords(entry, live))
      write()
      if (entry.latest && live) mine.tickers.push(write)
    } else if (entry.type === 'run') {
      const sig = `${entry.open}\n${entry.words}\n${entry.ms}\n${entry.failed}`
      node.run = entry.steps
      if (node.sig === sig) return
      node.sig = sig
      const arrow = el('span', 'arrow', entry.open ? '▾' : '▸'), words = el('span', 'col', `${entry.words}・${span(entry.ms / 1000)}`)
      arrow.setAttribute('aria-hidden', 'true')
      if (entry.failed) words.append(el('span', 'failed', `・${entry.failed} 個失敗`))
      node.replaceChildren(arrow, words)
      node.setAttribute('aria-expanded', entry.open)
    } else {
      const action = entry.step.k === 'tool', row = action ? node.firstElementChild : node
      row.dataset.inner = entry.inner ? '1' : ''
      const write = () => {
        const data = stepRow(entry.step, Date.now(), live)
        fill(row, data)
        return data.running
      }
      const running = write()
      if (running) mine.tickers.push(write)
      if (!action) return
      node.step = entry.step
      node.running = running
      node.classList.toggle('inner', !!entry.inner)
      paintDetail(mine, node, fresh)
    }
  }

  // Removes what is gone first, so that what stays is never moved (a selection survives).
  function sync(mine, entries, status) {
    const wanted = new Set(entries.map(e => e.key)), old = new Map(), fresh = []
    const held = list.contains(document.activeElement) ? document.activeElement : null
    for (const node of [...list.children]) {
      if (wanted.has(node.dataset.key)) old.set(node.dataset.key, node)
      else node.remove()
    }
    mine.tickers = []
    let cursor = list.firstElementChild
    for (const entry of entries) {
      let node = old.get(entry.key)
      if (!node) { node = createEntry(mine, entry); node.dataset.key = entry.key }
      fillEntry(mine, node, entry, status, fresh)
      if (node === cursor) cursor = cursor.nextElementSibling
      else list.insertBefore(node, cursor)
    }
    if (held && !held.isConnected) log.focus({ preventScroll: true })
    measureTall(fresh)
  }

  // the first lines on screen, to put them back where they were; an opened action on screen comes first
  function anchors() {
    const { top, bottom } = log.getBoundingClientRect(), found = []
    for (const node of list.querySelectorAll(':scope > .act.on')) {
      const at = node.getBoundingClientRect().top
      if (at >= top && at < bottom) { found.push([node, at]); break }
    }
    for (const node of list.children) {
      const box = node.getBoundingClientRect()
      if (box.bottom > top) found.push([node, box.top])
      if (found.length >= 6) break
    }
    return found
  }

  function toggle(mine, node) {
    if (data !== mine) return
    mine.released = mine.folded = true
    if (mine.rest) mine.rest = false
    const fold = mine.fold, was = node.getAttribute('aria-expanded') === 'true'
    if (node.run) for (const step of node.run) {
      // closing a run also tucks away the details inside it; they are still open when you come back
      if (was) { fold.runs.delete(step.i); if (fold.details.has(step.i)) fold.tucked.add(step.i) }
      else { fold.runs.add(step.i); fold.tucked.delete(step.i) }
    } else {
      fold.manual.set(node.turn.key, !was)
      for (const step of node.turn.steps) fold.kept.delete(step.i)
    }
    paintLog(mine, status(), { clicked: node })
  }

  function toggleAll() {
    const mine = data
    if (!mine?.turns.length) return
    const open = mine.turns.some(turn => !isOpen(mine.fold, turn))
    for (const turn of mine.turns) mine.fold.manual.set(turn.key, open)
    mine.fold.held.clear()
    mine.fold.kept.clear()
    mine.released = mine.folded = true
    paintLog(mine, status(), { stay: true })
  }

  function paintEarlier(mine) {
    const oldest = mine.steps.size ? mine.steps.keys().next().value : 0
    const want = oldest > mine.first ? earlierButton : mine.steps.size && mine.first > 0 ? '更早的紀錄沒有載入' : null
    const current = earlier.firstChild
    if (want === earlierButton) { if (current !== earlierButton) earlier.replaceChildren(earlierButton) }
    else if (want) { if (current?.textContent !== want) earlier.replaceChildren(el('p', 'log-note', want)) }
    else if (current) earlier.replaceChildren()
  }

  // puts the first of `before` that is still there back at its place on screen
  function restore(before) {
    pad.style.height = `${log.clientHeight}px`
    const kept = before.find(([node]) => node.isConnected)
    if (kept) log.scrollTop += kept[0].getBoundingClientRect().top - kept[1]
    trimPad()
  }

  // Something that was asked for has arrived: the end of the log keeps up, anything else stays put.
  function arrive(mine, change) {
    const follow = !mine.released && !selecting() && atEnd() && !holding
    const before = follow ? [] : anchors()
    change()
    if (follow) { pad.style.height = ''; toBottom() }
    else restore(before)
  }

  // Redraws the folded log. `clicked` stays at its place on screen; `stay` keeps the first lines there.
  function paintLog(mine, status, { clicked, stay } = {}) {
    const picked = selecting()
    const following = !mine.settled || (!mine.released && !picked && atEnd() && !holding)
    let woke = false
    if (sub) {
      // at the moment it ends, only a log that was following goes to the reply; called back, it follows again
      if (isLive(status)) { woke = mine.rest === true; mine.rest = null }
      else mine.rest ??= following
    }
    const follow = !clicked && !stay && !mine.rest && (woke || following)
    if (woke) mine.released = false
    if (picked && !clicked) pinSelected(mine.fold)
    if (mine.rebuild) {
      mine.rebuild = false
      mine.settled = false
      mine.scrolled = mine.folded = false
      mine.newest = -1
      mine.full.clear()
      mine.details.clear()
      list.replaceChildren()
    }
    const newest = [...mine.steps.keys()].at(-1) ?? -1
    const added = newest > mine.newest
    mine.newest = newest
    if (follow && added) {
      // at the end anyway: old steps can go without moving what is being read
      for (const i of mine.steps.keys()) {
        if (mine.steps.size <= KEEP) break
        mine.steps.delete(i)
      }
    }
    mine.turns = groupTurns([...mine.steps.values()])
    // a subagent with a single task needs no first level of folding
    mine.flat = sub && mine.turns.length === 1 && !!mine.turns[0].you
    const fold = mine.fold, latest = mine.turns.at(-1)?.key
    if (latest !== undefined) {
      // you said something new while reading further up: the turn you are in stays open
      if (fold.latest !== undefined && fold.latest !== latest && !follow) fold.held.add(fold.latest)
      fold.latest = latest
    }
    // the report; a reply after it does not take its place
    const said = sub && !isLive(status) ? mine.turns.at(-1)?.steps ?? [] : []
    const last = said.findLast(step => step.report) ?? said.findLast(step => step.k === 'reply')
    mine.reply = last ? `m${last.i}` : ''
    const before = clicked ? [[clicked, clicked.getBoundingClientRect().top]] : follow || mine.rest ? [] : anchors()
    if (clicked || follow) pad.style.height = ''
    setText(note, mine.error ? errorText : !mine.info ? '讀取中…' : mine.steps.size ? '' : '還沒有動作')
    note.hidden = !note.textContent
    let entries = buildEntries(mine.turns, {
      flat: mine.flat,
      live: isLive(status),
      isOpen: turn => isOpen(fold, turn),
      // an action you have open never gets folded away under you: its run opens, and stays open
      isRunOpen: run => {
        if (run.some(step => fold.details.has(step.i) && !fold.tucked.has(step.i))) for (const step of run) fold.runs.add(step.i)
        return run.some(step => fold.runs.has(step.i))
      },
      isKept: step => fold.kept.has(step.i),
    })
    // with one turn, the block's header already says when and how long
    if (compact && mine.turns.length === 1) entries = entries.filter(entry => entry.type !== 'foot')
    sync(mine, entries, status)
    paintEarlier(mine)
    foldAll.hidden = !foldable || mine.flat || mine.turns.every(turn => turn.untitled)
    setText(foldAll, mine.turns.some(turn => !isOpen(fold, turn)) ? '全部展開' : '全部收合')

    if (mine.rest) settle()
    else if (follow) toBottom()
    else {
      restore(before)
      if (added && !clicked && !stay && mine.settled) pill.hidden = false
    }
    if (mine.info) mine.settled = true
  }

  function update() {
    const mine = data
    if (!mine) return
    const now = status()
    if (mine.stale || mine.status !== now) {
      mine.stale = false
      mine.status = now
      paintLog(mine, now)
    } else for (const write of mine.tickers) write()
  }

  return {
    wrap, foldAll, show, receive, update,
    get info() { return data?.info ?? null },
    get quick() { return data?.quick ?? null },
    get error() { return !!data?.error },
    set error(value) { if (data) { data.error = value; data.stale = true } },
    // what another log needs to start from the same place
    snapshot: () => data && (data.info || data.error) ? { error: data.error, reset: true, epoch: data.epoch, first: data.first, now: data.info, steps: [...data.steps.values()] } : null,
    // you are selecting words here, or you scrolled away or folded something yourself
    busyReading: () => !!data && (selecting() || !!data.folded || (!!data.scrolled && !atHome())),
    destroy() {
      data = null
      stop.abort()
      observer.disconnect()
    },
  }
}
