// Cards for what waits for you: allow an action, or answer a question. Nothing is allowed without a press.
import { el, button, setText, reconcile } from './dom.js'
import { reveal } from './card-checks.js'

const GUARD = 500 // ms: nothing on a card counts this soon after it appeared or anything about the cards changed
// what you have typed, picked or read on a card, kept while you look elsewhere
const drafts = new Map()
let movedAt = 0, layout = ''

export function forget(open) {
  for (const id of drafts.keys()) if (!open.has(id)) drafts.delete(id)
}

const rearm = () => { movedAt = performance.now() }
// Called whenever the chat may have changed: a button that is now somewhere else must not take a press aimed before.
export function settle() {
  const now = [...document.querySelectorAll('.ask-card button')].map(b => {
    const r = b.getBoundingClientRect()
    return `${b.closest('.ask-card').dataset.card}:${Math.round(r.left)},${Math.round(r.top)}`
  }).join(';')
  if (now === layout) return
  layout = now
  rearm()
}

// `reply(body)` sends the answer and resolves to '' or the reason it failed
export function createCard(card, reply) {
  let draft = drafts.get(card.id)
  if (!draft) drafts.set(card.id, draft = { denying: false, note: '', open: false, picked: new Map(), own: new Map(), read: new Set(), sending: false })
  const appeared = performance.now()
  const node = el('div', `ask-card ${card.kind}`), error = el('p', 'ask-error')
  node.dataset.card = card.id
  error.setAttribute('role', 'alert')
  const press = (btn, work) => {
    btn.onclick = () => {
      settle()
      const early = performance.now() - Math.max(appeared, movedAt) < GUARD
      if (early) return rearm() // someone still tapping: the wait starts over until they pause
      if (!draft.sending) work()
    }
  }

  // words from the agent, with what cannot be seen written out and pointed at
  let unseen = false
  const shown = value => {
    const { text, hidden } = reveal(value)
    unseen ||= hidden
    return text
  }

  // what has to be read to the end before anything can be allowed
  const regions = []
  const watcher = new ResizeObserver(() => check())
  function region(box, key) {
    box.tabIndex = 0
    box.addEventListener('scroll', () => check(), { passive: true })
    watcher.observe(box)
    regions.push([box, key])
    return box
  }
  function unread() {
    let left = false
    for (const [box, key] of regions) {
      const over = box.scrollHeight - box.clientHeight
      if (box.clientHeight && over > 2 && box.scrollTop >= over - 2) draft.read.add(key)
      if (!box.clientHeight || (over > 2 && !draft.read.has(key))) left = true
    }
    return left
  }

  async function submit(body) {
    draft.sending = true
    rearm()
    node.classList.add('sending')
    for (const b of node.querySelectorAll('button,input,textarea')) b.disabled = true
    setText(error, '')
    const failed = await reply({ card: card.id, ...body })
    if (!failed) return // the card goes away with the next update
    draft.sending = false
    node.classList.remove('sending')
    for (const b of node.querySelectorAll('button,input,textarea')) b.disabled = false
    setText(error, failed)
    check()
  }

  let check = () => {}
  node.append(el('div', 'ask-head', card.kind === 'ask' ? '問你問題' : '要你允許'))
  const warned = el('p', 'ask-warning', '內容裡有看不見的字元')
  if (card.kind === 'allow') allow()
  else ask()
  node.append(error)
  if (unseen) node.firstChild.after(warned)
  return node

  function allow() {
    node.append(el('p', 'ask-title', `${card.who ? `「${shown(card.who.replace(/[「」\s]+/g, ' ').trim()).slice(0, 80)}」` : ''}想要${card.command === undefined ? ' ' : ''}${shown(card.title)}`))
    if (card.file) node.append(el('p', 'ask-file', shown(card.file)))
    if (card.warning) node.append(el('p', 'ask-warning', card.warning))
    for (const text of card.cautions ?? []) node.append(el('p', 'ask-caution', text))
    if (card.command !== undefined) node.append(region(el('pre', 'ask-command', shown(card.command)), 'command'))
    if (card.description) node.append(el('p', 'ask-said', `agent 的說明：${shown(card.description)}`))
    if (card.replaceAll) node.append(el('p', 'ask-caution', '會換掉所有相同的地方'))
    if (card.params !== undefined) node.append(el('p', 'ask-label2', card.command === undefined ? '參數' : '其他參數'), region(el('pre', 'ask-detail', shown(card.params)), 'params'))

    let size = ''
    if (card.diff) {
      const toggle = button('ask-toggle', ''), body = el('div', 'ask-detail')
      for (const [sign, text] of card.diff) body.append(el('div', sign === '+' ? 'add' : 'gone', `${sign === '-' ? '−' : sign} ${shown(text)}`))
      const length = card.diff.reduce((sum, line) => sum + line[1].length, 0)
      size = `共 ${card.diff.length} 行${length > 2000 ? `、${length.toLocaleString('en-US')} 字` : ''}`
      const show = () => {
        body.hidden = !draft.open
        setText(toggle, `${draft.open ? '▾' : '▸'} 看詳細內容`)
        toggle.setAttribute('aria-expanded', draft.open)
      }
      toggle.onclick = () => { draft.open = !draft.open; show(); check() }
      show()
      node.append(toggle, body)
    }

    const row = el('div', 'ask-row'), yes = button('ask-yes', '允許這一次'), no = button('ask-no', '不允許'), hint = el('p', 'ask-hint')
    const why = el('textarea', 'ask-note'), send = button('ask-no ask-send', '送出不允許')
    why.rows = 2
    why.placeholder = '要它怎麼做（可不填）'
    why.setAttribute('aria-label', why.placeholder)
    why.value = draft.note
    why.oninput = () => { draft.note = why.value }
    const show = () => { why.hidden = send.hidden = !draft.denying; no.hidden = draft.denying }
    press(no, () => { draft.denying = true; show(); settle() })
    press(send, () => submit({ allow: false, note: draft.note }))
    show()
    if (card.blocked) {
      node.append(el('p', 'ask-warning', card.blocked))
      row.append(no)
    } else {
      press(yes, () => { if (!unread()) submit({ allow: true }) })
      row.append(yes, no, hint)
      // its room is kept when there is nothing to say, so the buttons do not move
      check = () => {
        const left = unread(), words = left ? '先看完全部內容' : !draft.open ? size : ''
        yes.disabled = draft.sending || left
        setText(hint, words || '　')
      }
      check()
    }
    node.append(row, why, send)
  }

  function ask() {
    const send = button('ask-yes ask-answer', '送出回答'), hint = el('p', 'ask-hint')
    const answers = () => Object.fromEntries(card.questions.map(q => {
      const own = (draft.own.get(q.question) ?? '').trim(), picked = [...draft.picked.get(q.question) ?? []]
      return [q.question, q.multi ? [...picked, ...(own ? [own] : [])] : own || picked[0] || '']
    }))
    const complete = () => Object.values(answers()).every(v => v.length)
    check = () => {
      const left = unread()
      send.disabled = draft.sending || left || !complete()
      hint.hidden = !left
      setText(hint, '先看完全部內容')
    }
    for (const q of card.questions) {
      const group = el('fieldset', `ask-question${q.multi ? ' multi' : ''}`), options = []
      group.append(el('legend', '', shown(q.question)))
      const paint = () => { for (const [o, label] of options) o.setAttribute('aria-pressed', !!draft.picked.get(q.question)?.has(label)) }
      for (const option of q.options) {
        const pick = button('ask-option', '')
        pick.append(el('span', 'ask-mark'), el('span', 'ask-label', shown(option.label)))
        if (option.description) pick.append(el('span', 'ask-desc', shown(option.description)))
        press(pick, () => {
          let set = draft.picked.get(q.question)
          if (!set) draft.picked.set(q.question, set = new Set())
          if (q.multi) { if (!set.delete(option.label)) set.add(option.label) }
          else {
            set.clear()
            set.add(option.label)
            draft.own.delete(q.question)
            own.value = ''
          }
          paint()
          check()
          // one question, one choice: pressing it is the answer
          if (!q.multi && card.questions.length === 1 && !unread()) submit({ allow: true, answers: answers() })
        })
        options.push([pick, option.label])
        group.append(pick)
      }
      const own = el('input', 'ask-own')
      own.placeholder = '自己寫'
      own.setAttribute('aria-label', `自己寫：${reveal(q.question).text}`)
      own.value = draft.own.get(q.question) ?? ''
      own.oninput = () => {
        draft.own.set(q.question, own.value)
        if (!q.multi && own.value.trim()) { draft.picked.get(q.question)?.clear(); paint() }
        check()
      }
      paint()
      group.append(own)
      node.append(group)
    }
    if (card.extra !== undefined) node.append(el('p', 'ask-label2', '其他內容'), region(el('pre', 'ask-detail', shown(card.extra)), 'extra'))
    press(send, () => { if (complete() && !unread()) submit({ allow: true, answers: answers() }) })
    check()
    node.append(send, hint)
  }
}

// What waits for you, in one place above the message box, in the order it was asked.
export function createDock() {
  const root = el('div', 'dock'), count = el('p', 'dock-count'), list = el('div', 'dock-list')
  root.setAttribute('role', 'region')
  root.setAttribute('aria-label', '等你處理的事')
  root.append(count, list)
  root.hidden = true
  root.addEventListener('scroll', () => settle(), { passive: true })
  return {
    root,
    // `elsewhere`: another window holds the session and waits for you there
    paint(cards, elsewhere, reply) {
      const items = cards.map(card => ({ key: `c${card.id}`, card }))
      if (elsewhere) items.push({ key: 'elsewhere' })
      reconcile(list, items, ({ card }) => card ? createCard(card, reply) : el('div', 'ask-card elsewhere-card', '它在另一個視窗等你回應，請到那邊處理'), () => {})
      count.hidden = cards.length < 2
      setText(count, `有 ${cards.length} 件事等你處理`)
      root.hidden = !items.length
    },
    clear() {
      list.replaceChildren()
      root.hidden = true
    },
  }
}
