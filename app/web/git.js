// Git block: branch, uncommitted changes and branches of the folder being looked at. Looking only.
import { $, el, button, setText, setAttr, setClass, ago, reconcile } from './dom.js'
import { reveal } from './card-checks.js'
import * as detail from './git-detail.js'

const FIRST = 8
const GROUP = { conflict: ['有衝突'], staged: ['已暫存', '下次提交會包含這些'], unstaged: ['未暫存'] }
// status letter -> word and colour
export const WORD = { A: ['新增', 'add'], '?': ['新增', 'add'], M: ['修改', 'mod'], T: ['修改', 'mod'], D: ['刪除', 'del'], R: ['改名', 'mod'], C: ['複製', 'mod'], U: ['衝突', 'del'] }
const SAY = { notgit: '這個資料夾沒有使用 git', missing: '找不到這個資料夾', nogit: '這台電腦沒有安裝 git', owner: 'git 不信任這個資料夾，因為擁有者不是你' }

let app, conn = '', of = '', sent = '', data = null, stale = false, all = false, allChanges = false

export function mount(context) {
  app = context
  const head = el('h2', '', 'Git'), body = el('div'), collapsed = button('', 'Git')
  body.id = 'gitBody'
  collapsed.id = 'gitButton'
  collapsed.dataset.key = 'git:button'
  collapsed.onclick = () => detail.openLog(data.branch ?? '', collapsed)
  $('git').append(head, body, collapsed)
  detail.mount(mark)
}

export function connected(next) {
  conn = next
  sent = ''
  render()
}

export function overview(next) {
  if (next.of !== of) return
  // a failed read keeps what was there
  if (next.state === 'error') stale = true
  else { data = next; stale = false; detail.update(data) }
  draw()
}

async function watch() {
  const key = `${conn}\n${of}`
  if (!conn || key === sent) return
  sent = key
  try {
    const res = await fetch('/api/watch', { method: 'POST', body: JSON.stringify({ conn, git: of }) })
    if (res.ok) return
  } catch {}
  // not listed yet, or the connection is just coming back
  setTimeout(() => { if (sent === key) { sent = ''; watch() } }, 2000)
}

export function render() {
  detail.tick()
  const next = app.selected()?.id ?? (app.settings.all ? '' : app.settings.project ?? '')
  if (next !== of) {
    of = next
    data = null
    stale = all = allChanges = false
    detail.setSource(of)
    $('git').scrollTop = 0
  }
  watch()
  draw()
}

const text = (key, cls, value, title = '') => ({ key, cls, text: value, title })

function sync(upstream) {
  if (!upstream) return '只在這台電腦'
  if (upstream.gone) return '遠端的分支已經刪除'
  const parts = [upstream.ahead && `有 ${upstream.ahead} 個提交還沒推送`, upstream.behind && `遠端有 ${upstream.behind} 個新提交`].filter(Boolean)
  return parts.join('・') || '和遠端相同'
}

function items() {
  if (!of) return [text('say', 'soft', '選一個 session 或專案')]
  const late = stale ? [text('stale', 'soft', '讀不到最新的狀態，稍後再試')] : []
  if (!data) return late.length ? late : [text('say', 'soft', '讀取中…')]
  if (data.state !== 'ok') return [...late, text('say', 'soft', SAY[data.state])]
  const name = data.branch === null ? '不在分支上' : reveal(data.branch).text
  const second = data.unborn ? '還沒有提交' : data.branch === null ? data.oid : sync(data.upstream)
  const out = [...late, text('t:branch', 'block-title', '目前分支'), text('name', 'branch-name ellipsis', name, name),
    text('sync', 'soft' + (data.branch === null && !data.unborn ? ' hash' : ''), second, data.upstream?.ahead !== undefined ? '以上次同步時為準' : '')]
  if (data.doing) out.push(text('doing', 'doing', `${data.doing}到一半`))
  // on no branch: none of the rows below leads to where you are
  if (data.branch === null && !data.unborn) out.push({ key: 'git:here', here: true })
  if (data.files) out.push(text('t:changes', 'block-title', `還沒提交・${data.files} 個檔案`))
  else out.push(text('clean', 'soft', '沒有還沒提交的修改'))
  let group = ''
  for (const change of allChanges ? data.changes : data.changes.slice(0, FIRST)) {
    if (change.group !== group) {
      group = change.group
      out.push(text('g:' + group, 'soft group-name', ...GROUP[group]))
    }
    out.push({ key: `git:change:${group}:${change.path}`, change })
  }
  if (data.changes.length > FIRST) out.push({ key: 'git:changes', expand: 'changes' })
  if (data.more && allChanges) out.push(text('more', 'soft', `還有 ${data.more} 個`))
  if (data.partial) out.push(text('partial', 'soft', '清單太長，沒有全部讀完'))
  if (data.branches.length) out.push(text('t:all', 'block-title', '所有分支'))
  for (const branch of all ? data.branches : data.branches.slice(0, FIRST)) out.push({ key: 'git:branch:' + branch.name, branch, current: branch.name === data.branch })
  if (data.branches.length > FIRST) out.push({ key: 'git:all', expand: 'branches' })
  return out
}

function create(item) {
  if (item.change) {
    const folder = item.change.path.endsWith('/')
    const row = el(folder ? 'div' : 'button', 'change-row')
    if (!folder) row.type = 'button'
    row.append(el('b'), el('span', 'file-name ellipsis'), el('small', 'ellipsis'))
    return row
  }
  if (item.branch) {
    const row = button('branch-row')
    row.append(el('span', 'tick'), el('span', 'ellipsis'), el('small'))
    return row
  }
  if (item.here) {
    const here = button('more', '看提交紀錄')
    here.onclick = () => detail.openLog('', here)
    return here
  }
  if (item.expand) {
    const more = button('more')
    more.onclick = () => {
      if (item.expand === 'changes') allChanges = !allChanges
      else all = !all
      draw()
    }
    return more
  }
  return el('p')
}

function update(node, item) {
  if (item.change) {
    const { path, status, from } = item.change
    const folder = path.endsWith('/'), clean = reveal(path).text
    const at = clean.lastIndexOf('/', clean.length - (folder ? 2 : 1))
    const [word, color] = WORD[status] ?? WORD.M
    setClass(node.children[0], color)
    setText(node.children[0], word)
    setText(node.children[1], clean.slice(at + 1))
    setText(node.children[2], clean.slice(0, Math.max(at, 0)))
    setAttr(node, 'title', from ? `${clean}\n原本是 ${reveal(from).text}` : clean)
    if (!folder) node.onclick = () => detail.openDiff(path, node)
  } else if (item.branch) {
    const { name, time } = item.branch, [tick, label, when] = node.children
    setText(tick, item.current ? '✓' : '')
    setAttr(tick, 'title', item.current ? '目前分支' : '')
    setText(label, reveal(name).text)
    setText(when, time ? ago(time) : '還沒有提交')
    setAttr(when, 'title', time ? new Date(time).toLocaleString('zh-TW') : '')
    setAttr(node, 'title', `${reveal(name).text}\n看這個分支的提交紀錄`)
    node.onclick = () => detail.openLog(name, node)
  } else if (item.here) {
    // always the same
  } else if (item.expand) {
    const changes = item.expand === 'changes', open = changes ? allChanges : all
    setText(node, open ? '收合' : `顯示全部 ${changes ? data.changes.length + data.more : data.branches.length} 個`)
    setAttr(node, 'aria-expanded', open)
  } else {
    setClass(node, item.cls)
    setText(node, item.text)
    setAttr(node, 'title', item.title)
  }
}

// only the row that opened the detail is framed
function mark(open) {
  for (const row of $('git').querySelectorAll('button[data-key]')) setAttr(row, 'aria-current', row.dataset.key === open)
}

function draw() {
  reconcile($('gitBody'), items(), create, update)
  const toggle = $('gitButton'), ok = data?.state === 'ok'
  toggle.disabled = !ok
  toggle.classList.toggle('dirty', ok && data.files > 0)
  toggle.title = ok ? '打開提交紀錄' + (data.files ? `（有 ${data.files} 個檔案還沒提交）` : '') : data ? SAY[data.state] : of ? '讀取中…' : '選一個 session 或專案'
  setAttr(toggle, 'aria-label', ok && data.files ? 'Git，有還沒提交的修改' : 'Git')
  mark(detail.openKey())
}
