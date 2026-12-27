// Where you talk to the agent: who it goes to, the message box, send and interrupt.
import { el, button, setText, setAttr } from './dom.js'
import { createMenu } from './menu.js'
import { createCommandMenu } from './commands.js'
import { isSendKey, parseCommand, knownCommand } from './command-list.js'
import { isRunning } from './subagent-pick.js'

const LIMIT = 100000
const store = {
  get: id => { try { return sessionStorage.getItem(`draft:${id}`) ?? '' } catch { return '' } },
  set: (id, text) => { try { text ? sessionStorage.setItem(`draft:${id}`, text) : sessionStorage.removeItem(`draft:${id}`) } catch {} },
}

// `host` gives the state: view(), agents(), large(); and does the work: deliver(), openModels(), setModel(), interrupt(), toCards(), pausable(on)
export function createComposer(host) {
  const root = el('div', 'composer'), pending = button('pending-bar', ''), why = el('p', 'composer-why'), body = el('div', 'composer-body')
  const to = button('to-button', ''), box = el('textarea', 'message'), relay = el('p', 'relay', '會請主 agent 轉達')
  const said = el('p', 'composer-error'), row = el('div', 'composer-row'), stop = button('interrupt', '中斷'), send = button('send', '送出')
  // what Claude does not know about yet: files you restored
  const tell = el('div', 'tell'), telling = el('p'), skip = button('tell-skip', '✕')
  const confirm = el('div', 'confirm'), sure = button('interrupt', '中斷'), cancel = button('', '取消'), question = el('p')
  const shade = el('div', 'menu-shade'), targets = el('div', 'swap-menu to-menu')
  const chosen = new Map() // session id -> who you picked yourself
  let id = null, composing = false

  pending.onclick = () => host.toCards()
  pending.hidden = confirm.hidden = relay.hidden = said.hidden = true
  said.setAttribute('role', 'alert')
  box.rows = 1
  box.maxLength = LIMIT
  box.placeholder = '輸入訊息，打 / 看指令'
  box.setAttribute('aria-label', '要傳的訊息')
  to.setAttribute('aria-haspopup', 'menu')
  to.setAttribute('aria-expanded', false)
  shade.hidden = targets.hidden = true
  targets.setAttribute('role', 'menu')
  targets.setAttribute('aria-label', '傳給誰')
  document.body.append(shade, targets)
  const menu = createMenu({ panel: targets, shade })
  confirm.append(question, cancel, sure)
  row.append(stop, send)
  tell.hidden = true
  skip.setAttribute('aria-label', '不要告訴 Claude')
  skip.onclick = () => { host.skipRestored(); update(); box.focus() }
  tell.append(telling, skip)
  body.append(confirm, to, tell, box, relay, said, row)
  // outside the body: it also has to be read where nothing can be sent
  const elsewhere = el('p', 'tell-elsewhere')
  root.append(pending, why, elsewhere, body)
  const commands = createCommandMenu({ box: body, pick })

  const running = () => host.agents().filter(isRunning)
  // your own pick holds; otherwise the one enlarged on screen, while it is running
  function target() {
    const mine = chosen.get(id), wanted = mine !== undefined ? mine : host.large()
    return running().find(a => a.id === wanted) ?? null
  }
  to.onclick = () => {
    const current = target()?.id ?? ''
    const items = [{ id: '', name: '主 agent' }, ...running()].map(a => {
      const item = button('menu-item plain', '')
      item.setAttribute('role', 'menuitemradio')
      item.setAttribute('aria-checked', a.id === current)
      item.tabIndex = -1
      item.append(el('span', 'check', a.id === current ? '✓' : ''), el('span', 'name ellipsis', a.name))
      item.onclick = () => { chosen.set(id, a.id); menu.close(true); update() }
      return item
    })
    targets.replaceChildren(...items)
    menu.open(to, () => items.find(i => i.getAttribute('aria-checked') === 'true') ?? items[0])
  }

  function grow() {
    if (!box.offsetParent) return // hidden: nothing to measure yet
    box.style.height = 'auto'
    const line = parseFloat(getComputedStyle(box).lineHeight) || 22
    box.style.height = `${Math.min(box.scrollHeight + 2, line * 6 + 18)}px`
    box.style.overflowY = box.scrollHeight > line * 6 + 18 ? 'auto' : 'hidden'
  }
  const error = text => { setText(said, text); said.hidden = !text }
  function write(text) {
    box.value = text
    store.set(id, text)
    grow()
    send.disabled = !text.trim()
  }
  function typed() {
    error('')
    store.set(id, box.value)
    grow()
    send.disabled = !box.value.trim()
    if (commands.models) commands.close()
    commands.update(box.value, host.view()?.commands ?? [])
  }
  box.oninput = typed
  box.addEventListener('compositionstart', () => { composing = true })
  box.addEventListener('compositionend', () => { composing = false })
  box.addEventListener('blur', () => { composing = false; commands.close() })
  box.addEventListener('keydown', event => {
    if (composing || event.isComposing || event.keyCode === 229) return // the input method's own keys
    if (commands.key(event)) { event.preventDefault(); event.stopPropagation(); return }
    if (isSendKey(event, composing)) { event.preventDefault(); if (!event.repeat) submit() }
  })
  send.onclick = () => submit()

  async function models() {
    commands.showModels(host.view()?.models ?? null, host.view()?.model)
    if (host.view()?.models) return
    const mine = id, got = await host.openModels()
    if (id !== mine || !commands.models) return
    if (got.models) commands.showModels(got.models, got.model)
    else { commands.close(); error(got.error) }
  }

  async function pick(value) {
    if (value.more) return
    if (value.model) {
      commands.close()
      const failed = await host.setModel(value.model)
      return error(failed)
    }
    const { command } = value
    if (command.name === 'model') { write(''); commands.close(); return models() }
    if (command.name === 'context' || command.name === 'usage') { write(`/${command.name}`); commands.close(); return submit() }
    // may need something added: put it in the box and wait
    write(`/${command.name} `)
    commands.close()
    box.focus()
  }

  function submit() {
    const text = box.value
    if (!text.trim() || !id) return
    const command = parseCommand(text), agent = target()
    if (command) {
      const known = knownCommand(command.name, host.view()?.commands ?? [])
      if (!known) return error('沒有這個指令')
      if (command.name === 'model' && !command.args) { write(''); commands.close(); return models() }
      if (command.name !== 'model' && agent) return error('指令只能傳給主 agent，請先把對象換回主 agent')
      if (command.name === 'model') {
        write('')
        commands.close()
        return host.setModel(command.args).then(error)
      }
    }
    write('')
    commands.close()
    error('')
    host.deliver(text, command ? null : agent)
    update()
  }

  stop.onclick = () => {
    const n = running().length
    if (!n) return interrupt()
    setText(question, `會一起停掉 ${n} 個 subagent，要中斷嗎？`)
    confirm.hidden = false
  }
  cancel.onclick = () => { confirm.hidden = true }
  sure.onclick = () => interrupt()
  async function interrupt() {
    confirm.hidden = true
    stop.disabled = true
    pausable()
    error(await host.interrupt())
    stop.disabled = false
    pausable()
  }
  // the main agent column has the same button: on and off together
  const pausable = () => host.pausable(!body.hidden && !stop.hidden && !stop.disabled)

  function update() {
    const view = host.view()
    const can = !!view?.can
    body.hidden = !can
    why.hidden = can || !view?.reason
    setText(why, view?.reason ?? '')
    const agent = target()
    setText(to, `傳給 ${agent ? agent.name : '主 agent'} ▾`)
    to.title = agent?.name ?? '主 agent'
    relay.hidden = !agent
    const restored = host.restored(), names = restored.map(r => r.name).join('、')
    tell.hidden = !restored.length
    setText(telling, `${agent ? '下次傳給主 agent 時' : ''}會一起告訴 Claude：你復原了 ${names}`)
    elsewhere.hidden = can || !restored.length || !view
    setText(elsewhere, view?.elsewhere ? `這個 session 開在別的視窗，記得在那邊告訴 Claude 你復原了 ${names}` : `記得告訴 Claude 你復原了 ${names}`)
    stop.hidden = !(view?.held && (view.phase === 'busy' || view.phase === 'waiting'))
    if (stop.hidden) confirm.hidden = true
    pausable()
    if (!box.style.height) grow()
    send.disabled = !box.value.trim()
    if (commands.open && !commands.models) commands.update(box.value, view?.commands ?? [])
  }

  return {
    root, update,
    askInterrupt() {
      if (body.hidden || stop.hidden || stop.disabled) return
      stop.onclick()
      body.scrollIntoView({ block: 'nearest' })
    },
    show(next) {
      if (next === id) return update()
      id = next
      commands.close()
      menu.close(false)
      confirm.hidden = true
      error('')
      box.value = id ? store.get(id) : ''
      update()
      grow()
    },
    pendingCards(count) {
      pending.hidden = !count
      setText(pending, `有 ${count} 件事等你處理`)
    },
  }
}
