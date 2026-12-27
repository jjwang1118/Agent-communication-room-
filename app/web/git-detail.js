// The detail screen over the agent columns: a branch's commits, or one file's changes.
import { $, el, button, setText, ago } from './dom.js'
import { reveal } from './card-checks.js'
import { menuOpen } from './menu.js'
import { WORD } from './git.js'

const NOTE = { binary: '不是文字檔，沒辦法顯示內容', submodule: '這是另一個 git 專案，這裡不顯示內容', link: '這是捷徑，這裡不顯示內容' }
const clean = value => reveal(value).text

let of = '', opened = null // { key, opener, log?, file?, tools?, gone? }
const marks = [] // the lists that frame the row they opened
let box, title, backButton, tools, closeButton, body

const marked = key => { for (const mark of marks) mark(key) }
export const onMark = mark => marks.push(mark)

export function mount(mark) {
  onMark(mark)
  box = $('gitDetail')
  const head = el('div', 'git-head')
  title = el('h2')
  backButton = button('', '返回')
  closeButton = button('', '關閉')
  backButton.onclick = back
  closeButton.onclick = () => close()
  tools = el('div', 'git-tools')
  head.append(title, backButton, tools, closeButton)
  body = el('div', 'git-body')
  box.append(head, body)
  // before the enlarged subagent hears it; a menu that is open closes first
  addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !opened || menuOpen() || event.target.closest?.('.has-popup')) return
    event.preventDefault()
    close()
  }, true)
  setInterval(refreshFile, 1000)
}

export const openKey = () => opened?.key ?? ''

export function setSource(next) {
  of = next
  close(false)
}

const get = async (what, params) => {
  const res = await fetch(`/api/git/${what}?${new URLSearchParams({ of, ...params })}`)
  if (!res.ok) throw Object.assign(new Error(), { status: res.status })
  return res.json()
}

// Opening the row that is already open closes it; any other row replaces the content.
function open(key, opener, content) {
  if (opened?.key === key) return close()
  opened?.gone?.()
  opened = { key, opener, ...content }
  tools.replaceChildren(...content.tools ?? [])
  box.hidden = false
  $('agents').inert = $('start').inert = true
  $('view').scrollTop = 0 // in a narrow window the covered area is at the top
  marked(key)
}

// The same screen for another block: it fills the body itself. null when this closed it.
export function openScreen(key, opener, name, content) {
  if (opened?.key === key) { close(); return null }
  open(key, opener, content)
  setText(title, name)
  title.title = name
  backButton.hidden = true
  body.replaceChildren(note('讀取中…'))
  body.scrollTop = 0
  closeButton.focus({ preventScroll: true })
  return body
}

export function openLog(branch, opener) {
  const key = opener.dataset.key
  if (opened?.key === key) return close()
  const log = { branch, list: el('div', 'log-list'), commits: null, more: false, open: null, details: new Map(), scroll: 0, pending: null, gone: false }
  open(key, opener, { log })
  showLog()
  closeButton.focus({ preventScroll: true })
  loadLog(log)
}

export function openDiff(path, opener) {
  const key = opener.dataset.key
  if (opened?.key === key) return close()
  open(key, opener, {})
  showFile({ path, id: '' })
  closeButton.focus({ preventScroll: true })
}

export function close(refocus = true) {
  if (!opened) return
  const { key, opener, gone } = opened
  opened = null
  gone?.()
  tools.replaceChildren()
  box.hidden = true
  body.replaceChildren()
  $('agents').inert = !$('start').hidden
  $('start').inert = false
  marked('')
  if (!refocus) return
  // the opener may be gone or hidden by now
  const visible = node => node?.isConnected && node.offsetParent
  const same = [...document.querySelectorAll('#git [data-key], #files [data-key]')].find(node => node.dataset.key === key && visible(node))
  ;(visible(opener) ? opener : same ?? [$('gitButton'), $('collapse')].find(node => visible(node) && !node.disabled))?.focus({ preventScroll: true })
}

/* ---------- commits ---------- */

const branchName = log => log.branch ? clean(log.branch) : '不在分支上'

function showLog() {
  const { log } = opened
  setText(title, branchName(log))
  title.title = branchName(log)
  backButton.hidden = true
  body.replaceChildren(log.list)
  body.scrollTop = log.scroll
  drawLog(log)
}

const retry = again => {
  const node = button('', '再試一次')
  node.onclick = again
  return node
}
const note = words => el('p', 'git-note', words)

async function loadLog(log) {
  log.failed = false
  drawLog(log)
  try {
    const page = await get('log', { branch: log.branch, skip: 0 })
    Object.assign(log, { commits: page.commits, more: page.more, pending: null, gone: false })
  } catch (error) {
    if (error.status === 404) log.gone = true
    else log.failed = true
  }
  drawLog(log)
}

async function loadOlder(log, node) {
  node.disabled = true
  try {
    const page = await get('log', { branch: log.branch, skip: log.commits.length })
    const known = new Set(log.commits.map(c => c.id))
    log.commits.push(...page.commits.filter(c => !known.has(c.id)))
    log.more = page.more
    log.olderFailed = false
  } catch (error) {
    if (error.status === 404) log.gone = true
    else log.olderFailed = true
  }
  drawLog(log)
}

// new data about the folder: see whether the branch on screen moved
export async function update(data) {
  const log = opened?.log
  if (!log?.commits || log.checking) return
  const tip = data.state === 'ok' && data.branches.find(b => b.name === log.branch)?.tip
  if (tip && tip === (log.pending?.tip ?? log.commits[0]?.id)) return
  log.checking = true
  try {
    const page = await get('log', { branch: log.branch, skip: 0 })
    const known = new Set(log.commits.map(c => c.id)), last = page.commits.findLastIndex(c => known.has(c.id))
    // 0: rewritten, so there is no number to give. What comes after the last known one is only further back.
    const fresh = !log.commits.length ? page.commits.length
      : known.size && page.commits.some(c => c.id === log.commits[0].id) ? page.commits.slice(0, last).filter(c => !known.has(c.id)).length
      : last < 0 && page.more ? 51 : 0
    const top = page.commits[0]?.id
    if (top === log.commits[0]?.id) { log.pending = null; log.gone = false }
    else log.pending = { page, tip: top, fresh }
  } catch (error) {
    if (error.status === 404) log.gone = true
  }
  log.checking = false
  if (opened?.log === log) drawLog(log)
}

function dayName(time) {
  const day = new Date(time), now = new Date()
  const days = Math.round((new Date(now.getFullYear(), now.getMonth(), now.getDate()) - new Date(day.getFullYear(), day.getMonth(), day.getDate())) / 86400000)
  if (days === 0) return '今天'
  if (days === 1) return '昨天'
  return `${day.getFullYear() === now.getFullYear() ? '' : day.getFullYear() + '年'}${day.getMonth() + 1}月${day.getDate()}日`
}

function timeNode(time) {
  const node = el('span', 'ago', ago(time))
  node.dataset.time = time
  node.title = new Date(time).toLocaleString('zh-TW')
  return node
}

// Rebuilt as a whole, only after you did something or asked for it; the scroll position and focus stay.
function drawLog(log) {
  if (opened?.log !== log || opened.file) return
  const top = body.scrollTop, held = log.list.contains(document.activeElement) ? document.activeElement.dataset.id : null
  const nodes = []
  if (log.gone) nodes.push(note(log.branch ? '這個分支已經不在了' : '現在已經在分支上了'))
  else if (log.pending) {
    const bar = button('git-news', !log.pending.fresh ? '提交紀錄有更新' : log.pending.fresh > 50 ? '有 50 個以上的新提交' : `有 ${log.pending.fresh} 個新的提交`)
    bar.dataset.id = 'news'
    bar.onclick = () => {
      Object.assign(log, { commits: log.pending.page.commits, more: log.pending.page.more, pending: null })
      drawLog(log)
      body.scrollTop = 0
    }
    nodes.push(bar)
  }
  if (!log.commits) {
    if (log.failed) nodes.push(note('讀不到提交紀錄'), retry(() => loadLog(log)))
    else if (!log.gone) nodes.push(note('讀取中…'))
  } else if (!log.commits.length) nodes.push(note('這個分支還沒有提交'))
  let day = ''
  log.commits?.forEach((commit, i) => {
    if (dayName(commit.time) !== day) nodes.push(el('h3', 'day', day = dayName(commit.time)))
    nodes.push(commitNode(log, commit, i === 0))
  })
  if (log.more && !log.gone) {
    const older = button('older', '載入更早的提交')
    older.dataset.id = 'older'
    older.onclick = () => loadOlder(log, older)
    if (log.olderFailed) nodes.push(note('讀不到提交紀錄'))
    nodes.push(older)
  }
  log.list.replaceChildren(...nodes)
  body.scrollTop = top
  if (held) log.list.querySelector(`[data-id="${CSS.escape(held)}"]`)?.focus({ preventScroll: true })
}

function commitNode(log, commit, latest) {
  const item = el('div', 'commit' + (latest ? ' latest' : '')), row = button('commit-row')
  const meta = el('span', 'meta'), open = log.open === commit.id
  row.dataset.id = commit.id
  row.setAttribute('aria-expanded', open)
  row.append(el('span', 'subject', clean(commit.subject)))
  for (const ref of commit.refs.slice(0, 3)) row.append(el('span', 'tag', clean(ref)))
  if (commit.refs.length > 3) row.append(el('span', 'tag', `+${commit.refs.length - 3}`))
  if (commit.merge) row.append(el('span', 'tag', '合併'))
  meta.append(clean(commit.author), '・', timeNode(commit.time), '・', el('span', 'hash', commit.short))
  row.append(meta)
  row.onclick = () => {
    log.open = open ? null : commit.id
    drawLog(log)
    if (!open && !log.details.get(commit.id)?.data) loadCommit(log, commit.id)
  }
  item.append(row)
  if (open) item.append(commitDetail(log, commit.id))
  return item
}

async function loadCommit(log, id) {
  if (log.details.get(id)?.loading) return
  log.details.set(id, { loading: true })
  drawLog(log)
  try { log.details.set(id, { data: await get('commit', { id }) }) } catch { log.details.set(id, { failed: true }) }
  drawLog(log)
}

function commitDetail(log, id) {
  const node = el('div', 'commit-detail'), found = log.details.get(id)
  if (found?.failed) node.append(note('讀不到這個提交'), retry(() => loadCommit(log, id)))
  else if (!found?.data) node.append(note('讀取中…'))
  else {
    const { body: message, files, more, partial } = found.data
    node.append(el('p', 'commit-message', clean(message)))
    for (const file of files) {
      const row = button('commit-file'), [word, color] = WORD[file.status] ?? WORD.M
      row.dataset.id = `${id}:${file.path}`
      const counts = el('span', 'counts')
      if (file.binary) counts.textContent = '不是文字檔'
      else if (file.add !== undefined) counts.append(el('span', 'add', `+${file.add}`), ' ', el('span', 'del', `−${file.del}`))
      row.append(el('b', color, word), el('span', 'name', clean(file.path)), counts)
      if (file.from) row.title = `原本是 ${clean(file.from)}`
      row.onclick = () => {
        log.scroll = body.scrollTop
        log.from = row.dataset.id
        showFile({ path: file.path, id })
        closeButton.focus({ preventScroll: true })
      }
      node.append(row)
    }
    if (more) node.append(note(`還有 ${more} 個`))
    if (partial) node.append(note('清單太長，沒有全部讀完'))
  }
  return node
}

/* ---------- one file ---------- */

function back() {
  const { log } = opened
  opened.file = null
  showLog()
  log.list.querySelector(`[data-id="${CSS.escape(log.from)}"]`)?.focus({ preventScroll: true })
}

function showFile({ path, id }) {
  const file = opened.file = { path, id, shown: null, latest: null, next: 0, busy: false }
  const name = clean(path.split('/').pop())
  setText(title, name)
  title.title = name
  backButton.hidden = !opened.log
  body.replaceChildren(note('讀取中…'))
  body.scrollTop = 0
  loadFile(file)
}

async function loadFile(file) {
  if (file.busy) return
  file.busy = true
  const started = Date.now()
  let result
  try { result = await get('diff', { path: file.path, ...(file.id && { id: file.id }) }) }
  catch (error) { result = { error: error.status === 404 && !file.id ? '這個檔案現在沒有還沒提交的修改' : '' } }
  file.busy = false
  // a large project is asked less often
  const took = Date.now() - started
  file.next = Date.now() + (took > 1000 ? Math.min(60000, took * 10) : 3000)
  if (opened?.file !== file) return
  const json = JSON.stringify(result)
  if (json === file.shown) { file.latest = null; body.querySelector('.git-news')?.remove(); return }
  if (file.shown === null || file.failed || result.error) return drawFile(file, result, json)
  if (result.error === '') return // could not look this time
  file.latest = { result, json }
  if (body.querySelector('.git-news')) return
  const news = button('git-news', '內容有更新')
  news.onclick = () => { drawFile(file, file.latest.result, file.latest.json); closeButton.focus({ preventScroll: true }) }
  body.prepend(news)
}

// an uncommitted file is looked at again while it is on screen
function refreshFile() {
  const file = opened?.file
  if (file && !file.id && !document.hidden && file.next && Date.now() >= file.next) loadFile(file)
}

function drawFile(file, result, json) {
  if (result.error === '') {
    // nothing to replace: say so; otherwise keep what is there
    if (file.shown !== null && !file.failed) return
    file.failed = true
    file.shown = json
    body.replaceChildren(note('讀不到這個檔案的修改'), retry(() => { file.shown = null; body.replaceChildren(note('讀取中…')); loadFile(file) }))
    return
  }
  file.failed = false
  file.shown = json
  file.latest = null
  const top = body.scrollTop
  if (result.error) return body.replaceChildren(note(result.error))
  const summary = [(WORD[result.status] ?? WORD.M)[0], result.note ? null : `新增 ${result.added} 行、刪除 ${result.removed} 行`, result.uncommitted && '還沒提交', result.status === 'U' && '和上次提交相比']
  const nodes = [el('p', 'summary', summary.filter(Boolean).join('・')), el('p', 'full-path', clean(result.path))]
  if (result.from) nodes.push(el('p', 'full-path', `原本是 ${clean(result.from)}`))
  if (result.status === 'U') nodes.push(note('兩邊改了同一個地方，要決定用哪一邊。<<<<<<< 到 >>>>>>> 之間就是兩邊的內容；可以請 Claude 幫你處理。'))
  if (result.parts.some(p => p.hunks.some(h => h.lines.some(l => l.includes('\uFFFD'))))) nodes.push(note('這個檔案用了較舊的文字編碼，有些字會顯示不正確'))
  const changed = result.parts.some(p => p.hunks.length || p.binary)
  if (result.note) nodes.push(note(NOTE[result.note]))
  else if (!changed && !result.over) nodes.push(note('內容沒有改變'))
  else nodes.push(...partNodes(result.parts, result.over))
  if (result.over) nodes.push(note('內容太長，後面沒有顯示'))
  body.replaceChildren(...nodes)
  body.scrollTop = top
}

// changed lines, one block for each part
export function partNodes(parts, over) {
  const nodes = []
  for (const part of parts) {
    if (part.label) nodes.push(el('h3', 'part', part.label))
    if (part.binary) nodes.push(note(NOTE.binary))
    else if (!part.hunks.length && !over) nodes.push(note('內容沒有改變'))
    const code = el('div', 'code')
    part.hunks.forEach((hunk, i) => {
      if (i) code.append(el('div', 'gap', `第 ${hunk.at} 行附近`))
      for (const line of hunk.lines) {
        // a mark some editors put at the very start of a file
        const sign = line[0], words = hunk.at === 1 ? line.slice(1).replace(/^\uFEFF/, '') : line.slice(1)
        code.append(el('div', sign === '+' ? 'line plus' : sign === '-' ? 'line minus' : 'line', `${sign === '-' ? '−' : sign} ${clean(words)}`))
      }
    })
    nodes.push(code)
  }
  return nodes
}

// times like "3 分鐘前" move on without new data
export function tick() {
  for (const node of box.querySelectorAll('.ago')) setText(node, ago(Number(node.dataset.time)))
}
