// The detail screen for one file: what changed since before this conversation, and why.
import { el, button, ago } from './dom.js'
import * as screen from './git-detail.js'
import { BACKUP_AT, BROKEN, HALF, act, clean, counted, dismiss, moment, nameOf, question, recoverLabel, recoverLines, restoreLines, backLines, WHY_BACKED } from './files-actions.js'

const KIND = { new: '新增', mod: '修改', del: '刪除' }
const WHY_SHOWN = 5
const NOTE = { binary: '不是文字檔，沒辦法顯示內容', large: '修改很多，沒有逐行比較', ends: '只有換行符號不同' }
let current = null // the file on screen

const note = (words, cls = '') => el('p', `git-note ${cls}`.trim(), words)
const clock = t => { const d = new Date(t); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` }

export function open(session, item, opener) {
  const keep = button('', '保留'), restore = button('', '復原')
  const file = { session, id: item.id, keep, restore, shown: null, listed: item.seen, all: false, error: '' }
  keep.disabled = restore.disabled = true
  restore.hidden = item.viewOnly
  keep.onclick = event => { if (event.detail < 2) run(file, 'keep', file.shown) }
  restore.onclick = event => { if (event.detail < 2) ask(file, restoreLines(file.shown), '確定復原', 'restore', () => file.restore) }
  const body = screen.openScreen(`file:${item.id}`, opener, nameOf(item), { tools: [keep, restore], gone: () => { dismiss(false, 'detail:'); if (current === file) current = null } })
  if (!body) return
  file.body = body
  current = file
  load(file)
}

async function load(file) {
  let got = null, status = 0
  file.listed = file.latest?.seen ?? file.listed
  try {
    const res = await fetch(`/api/files/diff?${new URLSearchParams({ session: file.session, file: file.id })}`)
    status = res.status
    if (res.ok) got = await res.json()
  } catch {}
  if (current !== file) return
  file.shown = got
  file.stale = false
  if (got) return draw(file)
  file.keep.disabled = file.restore.disabled = true
  if (status === 404) return file.body.replaceChildren(note('這個檔案現在沒有要看的修改'))
  const again = button('', '再試一次')
  again.onclick = () => load(file)
  file.body.replaceChildren(note('讀不到這個檔案的修改'), again)
}

// the list changed: what is on screen is only replaced when you ask, and is not acted on until then
export function listed(session, list) {
  const file = current
  if (!file?.shown || file.session !== session) return
  const item = list.find(i => i.id === file.id)
  file.latest = item
  if (item && (item.seen === file.shown.seen || item.seen === file.listed) && item.state === file.shown.state) return
  if (file.stale) return
  file.stale = true
  file.keep.disabled = file.restore.disabled = true
  for (const press of file.body.querySelectorAll('.file-act')) press.disabled = true
  dismiss(false, 'detail:')
  const news = button('git-news', '內容有更新')
  news.onclick = () => load(file)
  file.body.prepend(news)
}

function ask(file, lines, yes, what, back, backup, place) {
  if (file.stale) return
  const item = file.shown
  const box = question(`detail:${file.id}:${backup ?? ''}`, lines, yes, () => run(file, what, item, backup), { back })
  if (!box) return
  if (place) place.after(box)
  else file.body.prepend(box)
}

async function run(file, what, item, backup) {
  if (file.stale || file.busy) return
  file.busy = true
  const screenNow = file.body.parentNode, close = screenNow.querySelector('.git-head > button:last-child')
  // its buttons are off while this is under way
  close.focus({ preventScroll: true })
  file.keep.disabled = file.restore.disabled = true
  const got = await act(file.session, what, item, backup)
  file.busy = false
  file.error = got.error ?? ''
  if (current !== file) return
  await load(file)
  if (current !== file || (document.activeElement !== close && document.activeElement !== document.body)) return
  const next = [file.keep, file.restore, ...file.body.querySelectorAll('button.file-act')].find(b => !b.hidden && !b.disabled)
  ;(next ?? close).focus({ preventScroll: true })
}

function whyRows(file) {
  const { changes } = file.shown, box = el('div', 'why-list')
  box.append(el('h3', 'part', '為什麼改'))
  if (!changes.length) box.append(note('保留或復原之後，沒有新的修改'))
  for (const change of file.all ? changes : changes.slice(0, WHY_SHOWN)) {
    const row = el('div', 'why'), head = el('p')
    head.append(el('span', '', `${clock(change.time)}　${change.agent ? 'subagent' : clean(change.who)}　`))
    if (change.add || change.del) head.append(el('span', 'add', `+${change.add}`), ' ', el('span', 'del', `−${change.del}`))
    head.title = `${new Date(change.time).toLocaleString('zh-TW')}（${ago(change.time)}）`
    row.append(head)
    if (change.said) row.append(el('p', 'said', change.agent ? clean(change.said) : `你說：「${clean(change.said)}」`))
    box.append(row)
  }
  if (changes.length > WHY_SHOWN) {
    const more = button('why-more', file.all ? '收合' : `還有 ${changes.length - WHY_SHOWN} 次 ▸`)
    more.onclick = () => {
      file.all = !file.all
      const next = whyRows(file)
      box.replaceWith(next)
      next.querySelector('.why-more').focus()
    }
    box.append(more)
  }
  return box
}

// every content this program has seen or replaced in this file
function backupRows(file) {
  const item = file.shown, box = el('div', 'backups')
  const head = button('why-more', `這個檔案的備份 ${item.backups.length} 份 ${file.opened ? '▾' : '▸'}`)
  head.setAttribute('aria-expanded', !!file.opened)
  head.onclick = () => {
    file.opened = !file.opened
    dismiss(false, 'detail:')
    const next = backupRows(file)
    box.replaceWith(next)
    next.querySelector('.why-more').focus()
  }
  box.append(head)
  if (!file.opened) return box
  for (const backup of item.backups) {
    const row = el('div', 'backup')
    row.append(el('span', '', `${moment(backup.time)}　${WHY_BACKED[backup.why] ?? ''}　${size(backup.size)}`))
    if (backup.same) row.append(el('span', 'faint', '和現在一樣'))
    else {
      const press = button('file-act', '換回這一版')
      press.disabled = file.stale || !!item.broken || item.state === 'interrupted'
      press.onclick = event => { if (event.detail < 2) ask(file, backLines(item, backup), '確定換回', 'back', () => press, backup.id, row) }
      row.append(press)
    }
    box.append(row)
  }
  box.append(note(clean(item.folder), 'faint'))
  return box
}
const size = bytes => bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`

function draw(file) {
  const item = file.shown, pending = item.state === 'pending'
  file.keep.hidden = file.restore.hidden = !pending
  file.keep.disabled = !pending || !!item.broken
  file.restore.hidden = item.viewOnly
  file.restore.disabled = !pending || !!item.why
  file.restore.title = item.why
  dismiss(false, 'detail:')
  const nodes = []
  if (file.error) nodes.push(note(file.error, 'warn'))
  if (item.broken) nodes.push(note(`${BROKEN}（${item.broken}）`, 'warn'))
  const state = item.state === 'kept' ? '已保留' : item.state === 'restored' ? '已復原' : item.state === 'same' ? '和修改前一樣' : item.state === 'interrupted' ? '沒做完' : counted(item) ? `新增 ${item.add} 行、刪除 ${item.del} 行` : '修改很多'
  nodes.push(el('p', 'summary', `${KIND[item.kind]}・${state}`), el('p', 'full-path', clean(item.full)))
  if (pending && item.why && !item.broken && !item.viewOnly) nodes.push(note(item.why))
  const action = (label, what, lines, yes) => {
    const made = button('file-act', label)
    made.disabled = !!item.broken || (what === 'recover' && !item.recover.can)
    made.onclick = event => {
      if (event.detail > 1) return
      if (lines) ask(file, lines, yes, what, () => made)
      else run(file, what, item)
    }
    return made
  }
  const acts = el('div', 'file-acts')
  if (item.state === 'interrupted') {
    nodes.push(note(HALF, 'warn'))
    if (!item.recover.can) nodes.push(note('備份已經清掉了，沒辦法換回'))
    acts.append(action('保留現在的內容', 'keepnow'), action(recoverLabel(item), 'recover', recoverLines(item), '確定換回'))
  }
  if (acts.firstChild) nodes.push(acts)
  if (item.undo && !item.undo.can) {
    nodes.push(note(item.undo.why))
    if (item.undo.backup) nodes.push(note(BACKUP_AT + item.undo.backup))
  }
  nodes.push(whyRows(file))
  if (pending && item.other) nodes.push(note('裡面有一些修改不知道是誰改的（可能是你、別的程式，或 agent 用指令改的）', 'warn'))
  if (item.note) nodes.push(note(NOTE[item.note]))
  else if (pending) {
    if (!item.parts.some(p => p.hunks.length) && !item.over) nodes.push(note(item.why ? '紀錄裡沒有可以顯示的內容' : '內容沒有改變'))
    else {
      if (item.parts.some(p => p.hunks.some(h => h.lines.some(l => l.includes('\uFFFD'))))) nodes.push(note('這個檔案用了較舊的文字編碼，有些字會顯示不正確'))
      nodes.push(...screen.partNodes(item.parts, item.over))
    }
  }
  if (item.over) nodes.push(note('內容太長，後面沒有顯示'))
  if (item.backups.length && !item.viewOnly) nodes.push(backupRows(file))
  const top = file.body.scrollTop
  file.body.replaceChildren(...nodes)
  file.body.scrollTop = top
}
