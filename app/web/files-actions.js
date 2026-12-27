// Keep, restore and undo, as the list and the detail screen both do them.
import { el, button } from './dom.js'
import { plain } from './told.js'
import { menuOpen } from './menu.js'

export const clean = plain
export const nameOf = item => clean(item.path.split('/').pop())
const GUARD = 500 // a confirm button does nothing this soon after it appears

export async function act(session, what, item, backup) {
  try {
    const res = await fetch(`/api/files/${what}`, { method: 'POST', body: JSON.stringify({ session, file: item.id, seen: item.seen, backup }) })
    return await res.json().catch(() => ({ error: '沒有做成，請再試一次' }))
  } catch { return { error: '和程式的連線中斷了，請看一下檔案有沒有變' } }
}

// One question on the screen at a time, wherever it was asked.
let asked = null // { key, node, drop }
export const dismiss = (refocus, where = '') => { if (asked?.key.startsWith(where)) asked.drop(refocus) }

// null when the same button was pressed again, which closes it. `back` is that button; `removed` tidies up.
export function question(key, lines, yes, run, { back, removed = () => {} }) {
  const again = asked?.key === key && asked.node.isConnected
  dismiss(again)
  if (again) return null
  const mine = { key }
  mine.drop = refocus => {
    if (asked !== mine) return
    asked = null
    mine.node.remove()
    removed(mine.node)
    if (refocus) back()?.focus({ preventScroll: true })
  }
  mine.node = confirmBox(lines, yes, () => { mine.drop(false); run() }, () => mine.drop(true))
  asked = mine
  return mine.node
}

// before the screen behind it hears it
globalThis.addEventListener?.('keydown', event => {
  if (event.key !== 'Escape' || !asked?.node.isConnected || menuOpen() || event.target.closest?.('.has-popup')) return
  event.preventDefault()
  event.stopImmediatePropagation()
  dismiss(true)
}, true)

// A question with 取消 (where the focus goes) and the button that does it.
function confirmBox(lines, yes, run, cancel) {
  const node = el('div', 'file-confirm'), no = button('', '取消'), sure = button('sure', yes), since = performance.now()
  node.setAttribute('role', 'group')
  for (const [text, cls] of lines) node.append(el('p', cls ?? '', text))
  no.onclick = cancel
  sure.onclick = event => { if (performance.now() - since > GUARD && event.detail < 2) run() }
  const row = el('div', 'file-confirm-row')
  row.append(no, sure)
  node.append(row)
  requestAnimationFrame(() => { node.scrollIntoView({ block: 'nearest' }); no.focus({ preventScroll: true }) })
  return node
}

// no number is written for lines that were not counted
export const counted = item => item.add !== null && item.del !== null

export function restoreLines(item) {
  const name = nameOf(item)
  const lines = counted(item) && item.add + item.del && item.kind === 'mod' ? `，新增的 ${item.add} 行會消失、刪掉的 ${item.del} 行會回來` : ''
  const words = item.kind === 'new' ? (item.kept ? `${name} 會從專案移走，回到你上次保留時的樣子，備份會留 30 天` : `${name} 會從專案移走，備份會留 30 天`)
    : item.kind === 'del' ? (item.kept ? `${name} 會回到你上次保留的版本，檔案會回到專案裡` : `${name} 會回到專案裡`)
    : `${name} 會回到${item.kept ? '你上次保留的版本' : '這個對話修改之前'}${lines}`
  const warn = text => [text, 'warn']
  return [[words],
    ...item.format ? [warn('文字會和原本相同，但換行或編碼的格式可能不一樣')] : [],
    ...item.unsure ? [warn('沒辦法確認後來有沒有別人改過，如果有，也會一起消失')] : [],
    ...item.other ? [warn('還有一些修改不知道是誰改的（可能是你、別的程式，或 agent 用指令改的），也會一起消失')] : []]
}
const BACKED = ['現在的內容會先備份，留 30 天', 'warn']
// what the button says, and what the content it brings back is called
const BEFORE = { restore: ['換回復原前的內容', '復原之前'], unrestore: ['換回復原後的內容', '復原之後'], back: ['換回之前的內容', '換回之前'] }
export const recoverLabel = item => (BEFORE[item.recover.what] ?? BEFORE.restore)[0]

export function recoverLines(item) {
  const name = nameOf(item), [, when] = BEFORE[item.recover.what] ?? BEFORE.restore
  return [[item.recover.gone ? `${name} 會從專案移走` : `${name} 現在的內容會換成${when}的版本`], ...item.gone ? [] : [BACKED]]
}

export const WHY_BACKED = { restore: '復原之前', unrestore: '取消復原之前', back: '換回之前', keep: '保留時' }
export function moment(t) {
  const d = new Date(t), two = n => String(n).padStart(2, '0')
  const day = d.toDateString() === new Date().toDateString() ? '今天' : `${d.getMonth() + 1}/${d.getDate()}`
  return `${day} ${two(d.getHours())}:${two(d.getMinutes())}`
}
export const backLines = (item, backup) => [[`${nameOf(item)} 現在的內容會換成${moment(backup.time)} 的版本`], ...item.gone ? [] : [BACKED]]

export const DAMAGED = '復原的紀錄有損壞，最後一次的保留或復原可能沒有記到，之前的內容在「這個檔案的備份」裡'
export const BACKUP_AT = '備份在這裡：'
export const HALF = '上次復原沒有完成，檔案可能不完整'
export const BROKEN = '復原的紀錄壞掉了，現在只能看，備份還在'
