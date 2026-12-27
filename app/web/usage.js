// The three rows at the bottom of the left column: the selected session's context, and the plan.
import { $, el, setText, setAttr, setClass, ago } from './dom.js'

const STALE = 15 * 60000

export const tokens = n => n < 10000 ? String(n) : `${Math.round(n / 1000) / 10} 萬`

// { text, percent (null: nothing to draw), title }
const row = (text, title = '', percent = null) => ({ text, title, percent })
const filled = (used, title) => row(`${Math.round(used)}%`, title, Math.round(used))

export function contextRow(context, usage) {
  if (!context) return row('—')
  const { used, model } = context
  if (used === null) return row('—', '剛整理過，下次回覆後更新')
  const limit = usage?.limits?.[model]
  // not asked yet: the answer follows in a moment
  if (!limit && (!usage || usage.state === 'loading' || usage.state === 'ok')) return row('…')
  if (!limit?.max) return row(tokens(used), '不知道這個模型的上限')
  // Claude Code tidies up around the lower one, when it has one
  const max = used <= limit.ahead ? limit.ahead : limit.max
  return filled(used / max * 100, `這個對話用了 ${tokens(used)}／${tokens(max)} token，快滿時 Claude 會自動整理`)
}

function resetText(time, now) {
  const at = new Date(time), clock = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
  const day = at.toDateString() === new Date(now).toDateString() ? '今天 ' : `${at.getMonth() + 1}月${at.getDate()}日 `
  return `${day}${clock} 重新計算`
}

export function planRow(usage, name, now = Date.now()) {
  const state = usage?.state ?? 'loading', window = usage?.[name]
  if (state === 'loading') return row('…')
  if (state === 'missing') return row('—', '找不到 Claude Code')
  if (state === 'none') return row('—', '這個帳號沒有方案用量')
  if (!window) return row('—', '讀不到用量')
  const updated = `${ago(window.at)}更新`
  // the old number says nothing about the new period
  if (window.resetsAt && window.resetsAt <= now) return row('—', updated)
  const shown = filled(window.used, [window.resetsAt && resetText(window.resetsAt, now), updated].filter(Boolean).join('，'))
  return { ...shown, stale: now - window.at > STALE }
}

const ROWS = [['context', 'Context', 'CTX'], ['five', '5 小時', '5h'], ['seven', '7 天', '7d']]
let app, nodes

export function mount(context) {
  app = context
  nodes = ROWS.map(([key, name, short]) => {
    const node = el('div', 'usage-row'), bar = el('span', 'usage-bar'), fill = el('span'), value = el('span', 'usage-value')
    bar.append(fill)
    node.append(el('span', 'usage-name', name), el('span', 'usage-short', short), bar, value)
    setAttr(node, 'role', 'meter')
    setAttr(node, 'aria-label', name)
    setAttr(node, 'aria-valuemin', 0)
    setAttr(node, 'aria-valuemax', 100)
    $('usage').append(node)
    return { key, node, fill, value }
  })
}

export function render() {
  if (!app.data) return
  const { usage } = app.data
  for (const { key, node, fill, value } of nodes) {
    const shown = key === 'context' ? contextRow(app.selected()?.context, usage) : planRow(usage, key)
    const { percent } = shown
    setClass(node, `usage-row${percent >= 95 ? ' full' : percent >= 80 ? ' high' : ''}${shown.stale ? ' stale' : ''}`)
    fill.style.width = `${Math.min(100, percent ?? 0)}%`
    setText(value, shown.text)
    setAttr(node, 'title', shown.title)
    setAttr(node, 'aria-valuenow', Math.min(100, percent ?? 0))
    setAttr(node, 'aria-valuetext', percent === null ? shown.title || shown.text : shown.text)
  }
}
