// Plain wording for tools, steps, state and times. Pure functions, also run by the tests.
import { parseRelay } from './chat.js'

// what you said; the wrapping added to pass it on to a subagent is left out
export function yourWords(text) {
  const relay = parseRelay(text)
  return relay ? `請主 agent 轉達給「${relay.to.name}」：${relay.text}` : text
}
const BASH_WORDS = [['npm test', '執行測試'], ['git log', '查看提交紀錄'], ['git status', '查看未提交的變更'],
  ['git diff', '比對修改內容'], ['npm install', '安裝套件'], ['npm outdated', '檢查套件更新']]

export function plainTool(name, args = {}) {
  const { file = '', pattern = '', command = '', description = '' } = args
  switch (name) {
    case 'Read': return `讀取 ${file}`.trim()
    case 'Edit': case 'NotebookEdit': return `修改 ${file}`.trim()
    case 'Write': return `建立 ${file}`.trim()
    case 'Grep': return `搜尋「${pattern}」`
    case 'Glob': return `找檔案 ${pattern}`.trim()
    case 'Bash': case 'PowerShell':
      return BASH_WORDS.find(([c]) => command === c || command.startsWith(c + ' '))?.[1] ?? (description || `執行指令 ${command}`.trim())
    case 'Agent': case 'Task': return description ? `派出 subagent：${description}` : '派出 subagent'
    case 'SendMessage': return `傳訊息給 ${args.to ?? ''}`.trim()
    case 'WebFetch': return `讀取網頁 ${args.domain ?? ''}`.trim()
    case 'WebSearch': return `搜尋網路「${args.query ?? ''}」`
    case 'AskUserQuestion': return '問你問題'
    case 'Skill': return `使用技能 ${args.skill ?? ''}`.trim()
    case 'ToolSearch': return '載入工具'
    case 'TaskStop': return '停止背景工作'
  }
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name)
  return mcp ? `使用 ${mcp[1]} 的 ${mcp[2]}` : name
}

// which shape the ball takes: by the tool's name alone, never by what a command does
const KIND = { Read: 'read', Grep: 'read', Glob: 'read', Edit: 'edit', Write: 'edit', NotebookEdit: 'edit', WebFetch: 'web', WebSearch: 'web' }
export const toolKind = name => Object.hasOwn(KIND, name) ? KIND[name] : 'other'

// A shape stays at least this long, so that a quick action can still be seen.
export const HOLD = 2.2
const HELD = new Set(['read', 'edit', 'web', 'other']), AT_ONCE = new Set(['wait', 'done', 'stopped'])
// `want` is a kind of action, 'tool' (a tool, not known which) or a state of the agent. `now` in seconds.
export function holdShape(held, want, now) {
  if (held?.shape === want) return held
  if (held && HELD.has(held.shape) && now - held.since < HOLD && !AT_ONCE.has(want)) return held
  return { shape: want, since: now }
}

// The kind of an action that began and ended between two readings of the transcript; null when there is none.
export const glimpse = (state, quick, now) => state === 'think' && quick && now - quick.at < 400 ? toolKind(quick.name) : null

// the original tool and what it was given, for the hover text
export const rawTool = (name, args = {}) => [name, ...Object.values(args)].join(' ').slice(0, 500)

export function span(seconds) {
  const n = Math.max(0, Math.floor(seconds) || 0)
  return n < 60 ? n + 's' : Math.floor(n / 60) + 'm ' + n % 60 + 's'
}

const RESULT = { ok: '完成', fail: '失敗', denied: '沒有允許', int: '中斷', none: '沒有完成' }
const resultWord = res => res.k === 'lines' ? `${res.n} 行` : res.k === 'diff' ? `+${res.a} −${res.d}`
  : res.k === 'hits' ? `${res.n} 筆` : RESULT[res.k] ?? '完成'

const ENDED = { completed: '完成了', failed: '失敗了', killed: '被停止了' }

const MESSAGE = { you: () => '你：', peer: step => `${step.name} 傳來：`, reply: step => step.report ? '回報：' : '' }

// One log row. `live` is false when the session is idle or over: nothing is still running then.
export function stepRow(step, now, live) {
  const row = { cls: 'm', left: '', right: '', title: '', running: false, bad: false }
  if (step.k === 'you') step = { ...step, text: yourWords(step.text) }
  // messages are shown formatted: who said it, and the text on its own lines below
  if (MESSAGE[step.k]) row.message = { who: MESSAGE[step.k](step), text: step.text, cut: !!step.cut }
  if (step.k === 'you') row.left = `你：${step.text}`
  else if (step.k === 'peer') row.left = `${step.name} 傳來：${step.text}`
  else if (step.k === 'done') row.left = `${step.name} ${ENDED[step.status]}`
  else if (step.k === 'reply') row.left = step.text
  else if (step.k === 'stop') row.left = '你中斷了'
  else if (step.k === 'compact') row.left = '對話太長，已整理成摘要'
  else if (step.k === 'think') Object.assign(row, { cls: 't', left: '思考', right: span(step.ms / 1000) })
  else {
    Object.assign(row, { cls: '', left: plainTool(step.name, step.args), title: rawTool(step.name, step.args) })
    if (!step.res && live) Object.assign(row, { running: true, right: span((now - step.t) / 1000) + '…' })
    else if (!step.res || step.res.k === 'none') row.right = RESULT.none
    else {
      row.bad = step.res.k === 'fail'
      row.right = `${resultWord(step.res)}・${span((step.end - step.t) / 1000)}`
    }
  }
  return row
}

export const isLive = status => status === 'busy' || status === 'waiting'

// Status line and ball, from the session's state in the list and the last steps (`info`, may be missing).
export function agentState(status, info) {
  if (status === 'ended') return { state: 'done', ball: 'done', label: '已結束', tone: '' }
  if (status === 'waiting') return { state: 'wait', ball: 'wait', label: '等你回應', tone: 'ask' }
  if (status !== 'busy') return { state: 'wait', ball: 'wait', label: '等你下指示', tone: '' }
  if (info?.running) {
    if (info.agentsOnly) return { state: 'wait', ball: 'wait', label: '等 subagent 回報', tone: '', since: info.since }
    const { name, args, t } = info.tool, more = info.running > 1 ? ` 等 ${info.running} 個` : ''
    return { state: 'tool', ball: 'tool', kind: toolKind(name), label: plainTool(name, args) + more, tone: '', since: t, title: rawTool(name, args) }
  }
  return { state: 'think', ball: 'think', label: '思考中', tone: '', since: info?.event || null }
}

// Times of the current turn, in seconds. Think plus tool never exceeds the total.
export function turnTimes(status, info, now) {
  const live = isLive(status)
  const end = live ? Math.max(now, info.start) : info.last
  const total = Math.max(.1, (end - info.start) / 1000)
  const thinking = status === 'busy' && !info.running && info.event ? Math.max(0, now - Math.max(info.event, info.start)) : 0
  const think = Math.min(total, (info.think + thinking) / 1000)
  const tool = live && info.from !== null ? info.before + Math.max(0, now - info.from) : info.closed
  return { total, think, tool: Math.min(total - think, tool / 1000) }
}
