// What one tool call was given and what came back, read from the transcript only when asked for.
// Read only; nothing is kept after the answer is sent.
import fsp from 'node:fs/promises'
import { imageData } from './images.mjs'
import { dropReminders, eachLine, isSkipped } from './sessions.mjs'
import { toolResult } from './transcript.mjs'

export const SECTION_MAX = 20000, HEAD = 5000, TAIL = SECTION_MAX - HEAD
export const TOO_LONG = '內容太長，後面沒有顯示'

// terminal escape sequences first, then whatever other control characters are left
const ESCAPES = /\x1b(?:\[[0-?]*[ -\/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[()][A-Za-z0-9]|[@-_=>78])?/g
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g
export const clean = value => String(value ?? '').replace(ESCAPES, '').replace(/\r\n?/g, '\n').replace(CONTROLS, '')

const str = value => typeof value === 'string' ? value : ''
const show = value => typeof value === 'string' ? value : value === undefined ? '' : JSON.stringify(value)
// cut positions that do not split a surrogate pair
const isHigh = code => code >= 0xd800 && code <= 0xdbff
const headEnd = (s, max) => isHigh(s.charCodeAt(max - 1)) ? max - 1 : max
const tailStart = (s, from) => isHigh(s.charCodeAt(from - 1)) ? from + 1 : from

const headOnly = s => s.length <= SECTION_MAX ? s : `${s.slice(0, headEnd(s, SECTION_MAX))}\n${TOO_LONG}`
// errors are usually at the end, so a long result keeps both ends
function bothEnds(s) {
  if (s.length <= SECTION_MAX) return s
  const a = headEnd(s, HEAD), b = tailStart(s, s.length - TAIL)
  return `${s.slice(0, a)}\n…中間省略 ${b - a} 字…\n${s.slice(b)}`
}

const part = (label, value, kind = 'text') => ({ label, kind, text: headOnly(clean(value)) })

// the text of a result's content; pictures are named, never loaded
function blockText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(b => b?.type === 'text' ? str(b.text) : b?.type === 'image' ? '〔圖片〕' : str(b?.tool_name)).filter(Boolean).join('\n')
}

function output(name, block, out) {
  // pictures the page shows are not named in words as well
  const pics = imageData(block.content).length
  const words = pics ? block.content.filter(b => !imageData([b]).length) : block.content
  const said = () => dropReminders(blockText(words)).replace(/<\/?tool_use_error>/g, '')
  if (block.is_error) return said() || str(out)
  // these answers are instructions for the model, not results
  if (out?.status === 'async_launched') return '已在背景開始。完成後，回報會出現在後面的紀錄裡。'
  if (out?.backgroundTaskId) return '已在背景執行。'
  if (name === 'Bash' || name === 'PowerShell') {
    if (out?.isImage) return pics ? '' : '〔圖片〕'
    if (typeof out?.stdout === 'string' && !out.backgroundTaskId) return [out.stdout, str(out.stderr)].map(s => s.replace(/\s+$/, '')).filter(Boolean).join('\n')
  }
  if ((name === 'Agent' || name === 'Task') && Array.isArray(out?.content)) return blockText(out.content)
  if (name === 'WebFetch' && typeof out?.result === 'string') return out.result
  const text = said()
  return (name === 'Grep' || name === 'Glob') && /^No (matches|files) found\s*$/.test(text) ? '' : text
}

// Not allowed, or interrupted: said in plain words, because the original is written for the model.
// What the user typed when refusing, and what a command printed before it stopped, are kept.
function halted(kind, block, row) {
  if (kind === 'int') return ['你中斷了這個動作。', str(row?.toolUseResult?.stdout).trimEnd()].filter(Boolean).join('\n')
  const said = dropReminders(blockText(block.content))
  if (said.startsWith("The user doesn't want to")) {
    const mark = 'the user said:', at = said.indexOf(mark)
    const words = at < 0 ? '' : said.slice(at + mark.length).split(/\n\s*Note: /)[0].trim()
    return words ? `你沒有允許這個動作。\n你說：${words}` : '你沒有允許這個動作。'
  }
  if (row?.toolDenialKind === 'automode-blocked') return '自動模式的安全檢查沒有允許這個動作。'
  if (row?.toolDenialKind === 'permission-rule') return '權限設定不允許這個動作。'
  return '你沒有允許這個動作。'
}

// Removed and added lines: from the patch in the result, else from what was asked for.
function changes(input, out) {
  const lines = []
  if (Array.isArray(out?.structuredPatch) && out.structuredPatch.length) {
    for (const hunk of out.structuredPatch) {
      if (lines.length) lines.push([' ', '⋯'])
      for (const l of hunk?.lines ?? []) if (typeof l === 'string' && l[0] !== '\\') lines.push([l[0] === '+' || l[0] === '-' ? l[0] : ' ', l.slice(1)])
    }
  } else {
    for (const [sign, value] of [['-', input.old_string], ['+', input.new_string]]) {
      if (str(value)) for (const l of value.replace(/\n$/, '').split('\n')) lines.push([sign, l])
    }
  }
  const kept = []
  let left = SECTION_MAX
  for (const [sign, value] of lines) {
    const text = clean(value)
    if (text.length > left) {
      if (left > 0) kept.push([sign, text.slice(0, headEnd(text, left))])
      return { label: '修改內容', kind: 'diff', lines: kept, over: TOO_LONG }
    }
    left -= text.length + 1
    kept.push([sign, text])
  }
  return { label: '修改內容', kind: 'diff', lines: kept }
}

function lineRange(input, out) {
  const offset = Number(input.offset) || 0, limit = Number(input.limit) || 0
  if (!offset && !limit) return ''
  const from = offset || 1, got = Number(out?.file?.numLines) || limit
  return got ? `\n第 ${from}–${from + got - 1} 行` : `\n第 ${from} 行起`
}

// `result` is { block, row } from the transcript, or null while there is none.
// A section marked `pending` is waiting for it; the page words that.
export function detailSections(name, input, result) {
  input = input && typeof input === 'object' ? input : {}
  const block = result?.block, out = result?.row?.toolUseResult, outcome = block && toolResult(name, block, result.row ?? {}).k
  const stopped = outcome === 'int' || outcome === 'denied', failed = !!block?.is_error && !stopped
  const file = () => part('檔案', str(input.file_path ?? input.notebook_path))
  let sections, wantsResult = true, kind = 'text'
  switch (name) {
    case 'Bash': case 'PowerShell': sections = [part('指令', str(input.command))]; break
    case 'Read': sections = [part('檔案', str(input.file_path) + lineRange(input, out))]; wantsResult = false; break
    case 'Edit': sections = [file(), changes(input, failed || stopped ? null : out)]; wantsResult = false; break
    case 'Write': sections = [file(), part('寫入的內容', str(input.content))]; wantsResult = false; break
    case 'NotebookEdit': sections = [file(), part('寫入的內容', str(input.new_source))]; wantsResult = false; break
    case 'Grep': case 'Glob':
      sections = [part('搜尋', str(input.pattern))]
      if (str(input.path) || str(input.glob)) sections.push(part('範圍', [input.path, input.glob].map(str).filter(Boolean).join('\n')))
      break
    case 'Agent': case 'Task': sections = [part('交代的內容', str(input.prompt), 'md')]; kind = 'md'; break
    case 'SendMessage': sections = [part('傳給', show(input.to ?? input.recipient)), part('內容', show(input.message ?? input.content), 'md')]; wantsResult = false; break
    case 'WebFetch': sections = [part('網址', str(input.url))]; break
    case 'WebSearch': sections = [part('關鍵字', str(input.query))]; break
    default: sections = !Object.keys(input).length ? [] : [part('內容', Object.entries(input).map(([key, value]) => `${key}：${show(value)}`).join('\n'))]
  }
  // how many pictures came back; they are shown under the result, whatever the tool
  const images = imageData(block?.content).length
  if (failed || stopped || wantsResult || images || !block) {
    const label = failed ? '失敗原因' : '結果'
    if (!block) sections.push({ label, kind: 'text', text: '', pending: true })
    else if (stopped) sections.push({ label, kind: 'text', text: bothEnds(clean(halted(outcome, block, result.row))), ...(images && { images }) })
    else {
      const text = clean(output(name, block, out))
      sections.push(text.trim() || images ? { label, kind: failed ? 'text' : kind, text: bothEnds(text), ...(failed && { bad: true }), ...(images && { images }) }
        : { label, kind: 'text', text: '沒有輸出', empty: true, ...(failed && { bad: true }) })
    }
  }
  return { sections, pending: !block }
}

// Streams the file and parses only the rows that mention this call. null when the call is not there.
export async function findDetail(file, id, { subagent = false } = {}) {
  const needle = Buffer.from(JSON.stringify(id).slice(1, -1))
  let use = null, result = null
  const take = line => {
    if ((use && result) || !line.includes(needle) || isSkipped(line)) return
    let row
    try { row = JSON.parse(line.toString('utf8')) } catch { return }
    if (!row || (row.isSidechain && !subagent) || !Array.isArray(row.message?.content)) return
    for (const block of row.message.content) {
      if (!use && row.type === 'assistant' && block?.type === 'tool_use' && block.id === id) use = block
      else if (!result && row.type === 'user' && block?.type === 'tool_result' && block.tool_use_id === id) result = { block, row }
    }
  }
  const handle = await fsp.open(file, 'r')
  try {
    await eachLine(handle, 0, (await handle.stat()).size, take)
  } finally {
    await handle.close()
  }
  return use && detailSections(String(use.name ?? ''), use.input, result)
}
