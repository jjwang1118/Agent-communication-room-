// Markdown to DOM. parse() is pure (also run by the tests); render() only uses createElement and textContent.
// The input is untrusted text: raw HTML stays text, images are never loaded, links are http(s) only.
// A link or image that names a picture file is marked with its target, for images.js to make pressable.
const MAX_DEPTH = 20, MAX_NODES = 8000, MAX_COLS = 64, MAX_CELLS = 4000, URL_MAX = 2000
// a block longer than SPLIT is laid out in pieces of about PART (one huge block takes seconds)
const SPLIT = 6000, WHOLE = 100000, PART = 2000

/* ---------- inline ---------- */

const SPECIAL = /[\\`*_~[\]!h]/g
const PICTURE = /\.(?:png|jpe?g|gif|webp|bmp)$/i
const BARE = /https?:\/\/[!#-&(-;=?-_a-~]+/y // ASCII only, so text right after an address is not swallowed
const ESCAPABLE = '*_`[]#+-!|~<>'
const SPACE = /\s/, PUNCT = /[\p{P}\p{S}]/u, CJK = /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/, WORD = /[A-Za-z0-9]/

export function safeUrl(url) {
  // a host must follow; and throwing on each bad one is too slow for a page full of them
  return /^https?:\/\/[^\s/?#:*]/i.test(url) && URL.canParse(url) ? new URL(url).href : null
}

// "(url "title")" starting at s[i]; null when it is not complete
function destination(s, i) {
  if (s[i] !== '(') return null
  let j = i + 1
  const blanks = () => { while (s[j] === ' ' || s[j] === '\n') j++ }
  blanks()
  const from = j
  let url
  if (s[j] === '<') {
    while (j < s.length && s[j] !== '>' && s[j] !== '\n' && (s[j] !== '<' || j === from) && j - from <= URL_MAX) j++
    if (s[j] !== '>') return null
    url = s.slice(from + 1, j++)
  } else {
    for (let depth = 0; j < s.length && !SPACE.test(s[j]); j++) {
      if (s[j] === '(') { if (++depth > 3) return null }
      else if (s[j] === ')') { if (!depth--) break }
      if (j - from > URL_MAX) return null
    }
    url = s.slice(from, j)
  }
  blanks()
  if (s[j] === '"' || s[j] === "'") {
    const quote = s[j++], start = j
    while (j < s.length && s[j] !== quote && j - start <= 300) j++
    if (s[j++] !== quote) return null
    blanks()
  }
  return s[j] === ')' ? { url, end: j + 1 } : null
}

// { url } or, when it is not one, { skip: where to look again }
function bareUrl(s, i) {
  BARE.lastIndex = i
  const found = BARE.exec(s.slice(0, i + URL_MAX))?.[0]
  if (!found) return { skip: i + 1 }
  let open = 0, close = 0, end = found.length
  for (const c of found) { if (c === '(') open++; else if (c === ')') close++ }
  for (; end > 0; end--) {
    const c = found[end - 1]
    if (c === ')' && close > open) close--
    else if (!'.,:;!?*_~]'.includes(c)) break
  }
  const url = found.slice(0, end)
  return safeUrl(url) ? { url } : { skip: i + found.length }
}

// Windows paths (C:\… and \\server\…) are kept as written. Returns where the path that starts
// with the "\" at s[i] ends, or i when it is not one.
const PATH_STOP = /[\s`|<>"，。；：！？、「」『』]/
function pathEnd(s, i, inLink) {
  const drive = s[i - 1] === ':' && /[A-Za-z]/.test(s[i - 2] ?? '') && !/[A-Za-z0-9]/.test(s[i - 3] ?? '')
  const share = s[i + 1] === '\\' && /[\p{L}\p{N}_.?$]/u.test(s[i + 2] ?? '')
  if (!drive && !share) return i
  const chunk = from => { let j = from; while (j < s.length && !PATH_STOP.test(s[j]) && !(inLink && s[j] === ']')) j++; return j }
  let end = chunk(i)
  // "Program Files (x86)\x": a space belongs to the path when a "\" follows within three words
  for (let j = end, words = 0; s[j] === ' ' && words < 3; words++) {
    const next = chunk(j + 1)
    if (s.slice(j + 1, next).includes('\\')) { end = next; words = -1 }
    j = next
  }
  return end
}

// where each run of backticks starts, by its length
function tickRuns(s) {
  const runs = new Map()
  for (const m of s.matchAll(/`+/g)) {
    let list = runs.get(m[0].length)
    if (!list) runs.set(m[0].length, list = { at: [], next: 0 })
    list.at.push(m.index)
  }
  return runs
}

// Delimiter stacks, one pass: no backtracking, so hostile input stays linear.
function inline(s, ctx) {
  if (ctx.nodes > MAX_NODES) return [s]
  const out = [], brackets = [], stacks = { '*': [], _: [], '~': [] }
  let buf = '', i = 0, ticks = null, bareFrom = 0
  const flush = () => { if (buf) { out.push(buf); buf = '' } }
  const add = node => { flush(); out.push(node); ctx.nodes++ }
  // openers inside something that has just been closed can no longer match
  const drop = at => { for (const list of [brackets, stacks['*'], stacks._, stacks['~']]) while (list.length && list.at(-1).at >= at) list.pop() }
  const depthOf = kids => { let d = 0; for (const k of kids) if (k.d > d) d = k.d; return d + 1 }

  while (i < s.length) {
    if (ctx.nodes > MAX_NODES) { buf += s.slice(i); break }
    SPECIAL.lastIndex = i
    const m = SPECIAL.exec(s)
    if (!m) { buf += s.slice(i); break }
    buf += s.slice(i, m.index)
    i = m.index
    const c = s[i]

    if (c === '\\') {
      let end = pathEnd(s, i, brackets.length > 0)
      if (end > i) {
        // closing marks of formatting around the path are not part of it
        for (const mark of ['**', '__', '~~', '*', '_']) {
          if (stacks[mark[0]].length && s.slice(end - mark.length, end) === mark) { end -= mark.length; break }
        }
        buf += s.slice(i, end)
        i = end
      } else if (s[i + 1] && ESCAPABLE.includes(s[i + 1])) { buf += s[i + 1]; i += 2 }
      else { buf += c; i++ }
    } else if (c === '`') {
      let n = 1
      while (s[i + n] === '`') n++
      ticks ??= tickRuns(s)
      const list = ticks.get(n)
      while (list && list.next < list.at.length && list.at[list.next] < i + n) list.next++
      const close = list?.at[list.next]
      if (close === undefined) { buf += s.slice(i, i + n); i += n }
      else {
        let text = s.slice(i + n, close).replace(/\n/g, ' ')
        if (text.length > 2 && text[0] === ' ' && text.at(-1) === ' ' && text.trim()) text = text.slice(1, -1)
        add({ t: 'code', text })
        i = close + n
      }
    } else if (c === '!' && s[i + 1] === '[') {
      let j = i + 2
      while (j < s.length && j - i < 500 && s[j] !== ']' && s[j] !== '[' && s[j] !== '\n') j++
      const dest = s[j] === ']' ? destination(s, j + 1) : null
      if (dest) {
        const alt = s.slice(i + 2, j).trim()
        const words = alt ? `〔圖片：${alt}〕` : '〔圖片〕'
        if (ctx.files && PICTURE.test(dest.url) && !/^https?:/i.test(dest.url)) add({ t: 'file', url: dest.url, c: [words], d: 1 })
        else { buf += words; ctx.nodes++ }
        i = dest.end
      } else { buf += '!'; i++ }
    } else if (c === '[') {
      add('[')
      brackets.push({ at: out.length - 1, src: i })
      i++
    } else if (c === ']') {
      const open = brackets.pop()
      const dest = open && destination(s, i + 1)
      const href = dest && safeUrl(dest.url)
      // handlers[0]() and funcs["a"](arg) are code, not links
      if (!dest || (!href && (!dest.url || (open.src && /[A-Za-z0-9_$)\]]/.test(s[open.src - 1]))))) { buf += c; i++; continue }
      flush()
      const kids = out.slice(open.at + 1), d = depthOf(kids)
      out.length = open.at
      drop(open.at)
      brackets.length = 0 // no link inside a link
      if (href && d <= MAX_DEPTH) add({ t: 'link', href, c: kids.length ? kids : [dest.url], d })
      else if (ctx.files && !href && d <= MAX_DEPTH && PICTURE.test(dest.url)) add({ t: 'file', url: dest.url, c: kids, d })
      else for (const k of kids) out.push(k)
      i = dest.end
    } else if (c === 'h') {
      const at = i >= bareFrom && (i === 0 || !/[A-Za-z0-9="']/.test(s[i - 1])) && (s.startsWith('http://', i) || s.startsWith('https://', i))
      const found = at ? bareUrl(s, i) : null
      if (found?.url) { add({ t: 'link', href: safeUrl(found.url), c: [found.url], d: 1 }); i += found.url.length }
      else {
        if (found) bareFrom = found.skip
        buf += c
        i++
      }
    } else if (c === '*' || c === '_' || c === '~') {
      let n = 1
      while (s[i + n] === c) n++
      const prev = i ? s[i - 1] : ' ', next = s[i + n] ?? ' '
      // CommonMark's rule, relaxed next to Chinese: **注意：**之後 must still be bold
      let canOpen = !SPACE.test(next) && (!PUNCT.test(next) || SPACE.test(prev) || PUNCT.test(prev) || CJK.test(prev))
      let canClose = !SPACE.test(prev) && (!PUNCT.test(prev) || SPACE.test(next) || PUNCT.test(next) || CJK.test(next))
      if (c === '_') { canOpen &&= !WORD.test(prev); canClose &&= !WORD.test(next) }
      if (c === '~' && n !== 2) canOpen = canClose = false
      const stack = stacks[c]
      let len = n
      while (canClose && len && stack.length) {
        const open = stack.at(-1), use = c === '~' || (open.len >= 2 && len >= 2) ? 2 : 1
        flush()
        const kids = out.slice(open.at + 1), d = depthOf(kids)
        if (!kids.length) break
        if (d > MAX_DEPTH) { for (const list of Object.values(stacks)) list.length = 0; break }
        out.length = open.at + 1
        drop(open.at + 1)
        open.len -= use
        len -= use
        out[open.at] = c.repeat(open.len)
        if (!open.len) stack.pop()
        add({ t: c === '~' ? 'del' : use === 2 ? 'strong' : 'em', c: kids, d })
      }
      if (len && canOpen) {
        add(c.repeat(len))
        stack.push({ at: out.length - 1, len })
      } else buf += c.repeat(len)
      i += n
    } else { buf += c; i++ }
  }
  flush()
  const joined = []
  for (const node of out) {
    if (node === '') continue
    if (typeof node === 'string' && typeof joined.at(-1) === 'string') joined[joined.length - 1] += node
    else joined.push(node)
  }
  return joined
}

/* ---------- blocks ---------- */

const FENCE = /^ {0,3}(`{3,}|~{3,})([\s\S]*)$/
const HEADING = /^ {0,3}(#{1,6})[ \t]+([\s\S]*)$/
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/
const QUOTE = /^ {0,3}>[ ]?/
const MARKER = /^( *)([-*+]|\d{1,9}[.)])(?:( +|\t)([\s\S]*))?$/

const fence = line => {
  const m = FENCE.exec(line)
  return m && !(m[1][0] === '`' && m[2].includes('`')) ? m[1] : null
}
const closes = (line, mark) => {
  const t = line.trim()
  return t.length >= mark.length && t === mark[0].repeat(t.length) && line.length - line.trimStart().length < 4
}
const indentOf = line => { let n = 0; while (line[n] === ' ') n++; return n }

// cells of a table row; "\|" is a literal bar
function cells(line) {
  const out = []
  let cell = ''
  const text = line.trim()
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\' && text[i + 1] === '|') { cell += '|'; i++ }
    else if (text[i] === '|') { out.push(cell); cell = '' }
    else cell += text[i]
  }
  out.push(cell)
  if (out.length > 1 && text[0] === '|') out.shift()
  if (out.length > 1 && !out.at(-1).trim() && text.at(-1) === '|') out.pop()
  return out.map(c => c.trim())
}

function alignments(line) {
  if (line === undefined || !line.includes('|') || !line.includes('-')) return null
  const list = cells(line)
  if (!list.every(c => /^:?-+:?$/.test(c))) return null
  return list.map(c => c.endsWith(':') ? (c[0] === ':' ? 'c' : 'r') : '')
}

function tableStart(lines, i) {
  if (!lines[i].includes('|')) return null
  const align = alignments(lines[i + 1])
  return align && cells(lines[i]).length === align.length ? align : null
}

// does this line end the paragraph above it?
function startsBlock(lines, i) {
  const line = lines[i]
  if (fence(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line)) return true
  const item = MARKER.exec(line)
  if (item && item[4]?.trim() && item[1].length < 4 && (!/\d/.test(item[2]) || parseInt(item[2]) === 1)) return true
  return !!tableStart(lines, i)
}

function list(lines, i, ctx, depth) {
  const first = MARKER.exec(lines[i]), base = first[1].length, ordered = /\d/.test(first[2])
  const block = { t: 'list', ordered, start: ordered ? parseInt(first[2]) : 1, items: [] }
  const sibling = line => {
    const m = line !== undefined && MARKER.exec(line)
    return m && m[4]?.trim() && m[1].length <= base + 1 && m[1].length >= base && /\d/.test(m[2]) === ordered && !RULE.test(line) ? m : null
  }
  for (let m = first; m;) {
    let text = m[4] ?? ''
    const width = m[1].length + m[2].length + (m[3]?.length > 4 ? 1 : m[3]?.length ?? 1)
    const task = /^\[([ xX])\](?:[ \t]+|$)/.exec(text)
    if (task) text = text.slice(task[0].length)
    const body = [text]
    for (i++; i < lines.length; i++) {
      const line = lines[i]
      if (!line.trim()) {
        let j = i + 1
        while (j < lines.length && !lines[j].trim()) j++
        if (j < lines.length && indentOf(lines[j]) > base + 1) { for (; i < j; i++) body.push(''); i--; continue }
        i = j // blank lines end the item; a following sibling continues the list
        break
      }
      if (sibling(line) || indentOf(line) <= base) break
      body.push(line.slice(Math.min(indentOf(line), width)))
    }
    block.items.push({ task: task ? task[1] !== ' ' : null, blocks: blocks(body, ctx, depth + 1) })
    ctx.nodes++
    m = ctx.nodes <= MAX_NODES ? sibling(lines[i]) : null
  }
  return [block, i]
}

function blocks(lines, ctx, depth) {
  const out = []
  if (depth > MAX_DEPTH) return [{ t: 'p', c: [lines.join('\n')] }]
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) { i++; continue }
    if (ctx.nodes > MAX_NODES) { out.push({ t: 'p', c: [lines.slice(i).join('\n')] }); break }
    ctx.nodes++
    let m
    const mark = fence(line), align = tableStart(lines, i)
    if (mark) {
      let end = i + 1
      while (end < lines.length && !closes(lines[end], mark)) end++
      // never closed: keep everything as written, the opening line too
      const indent = indentOf(line)
      const body = end < lines.length ? lines.slice(i + 1, end).map(l => l.slice(Math.min(indentOf(l), indent))) : lines.slice(i)
      out.push({ t: 'code', text: body.join('\n') })
      ctx.rich = true
      i = end + 1
    } else if ((m = HEADING.exec(line)) && m[2].trim()) {
      let text = m[2].trimEnd(), end = text.length
      while (text[end - 1] === '#') end--
      if (end < text.length && (end === 0 || text[end - 1] === ' ')) text = text.slice(0, end).trimEnd() || text
      out.push({ t: 'h', level: m[1].length, c: inline(text, ctx) })
      i++
    } else if (RULE.test(line)) {
      out.push({ t: 'hr' })
      i++
    } else if (align && (align.length > MAX_COLS || ctx.cells + align.length > MAX_CELLS)) {
      // too big for a table: the lines as written
      const from = i
      for (i += 2; i < lines.length && lines[i].includes('|'); i++);
      out.push({ t: 'p', c: [lines.slice(from, i).join('\n')] })
    } else if (align) {
      const row = source => {
        const all = cells(source)
        // extra cells stay in the last column rather than vanish
        if (all.length > align.length) all.splice(align.length - 1, Infinity, all.slice(align.length - 1).join(' | '))
        while (all.length < align.length) all.push('')
        ctx.cells += align.length
        return all.map(c => inline(c, ctx))
      }
      const table = { t: 'table', align, head: row(line), rows: [] }
      const more = () => i < lines.length && lines[i].includes('|') && !fence(lines[i]) && !QUOTE.test(lines[i])
      for (i += 2; more() && ctx.cells + align.length <= MAX_CELLS && ctx.nodes <= MAX_NODES; i++) table.rows.push(row(lines[i]))
      out.push(table)
      ctx.rich = true
      const from = i
      while (more()) i++
      if (i > from) out.push({ t: 'p', c: [lines.slice(from, i).join('\n')] })
    } else if (QUOTE.test(line)) {
      const body = []
      for (; i < lines.length && QUOTE.test(lines[i]); i++) body.push(lines[i].replace(QUOTE, ''))
      out.push({ t: 'quote', blocks: blocks(body, ctx, depth + 1) })
    } else if ((m = MARKER.exec(line)) && m[1].length < 4 && m[4]?.trim()) {
      const [block, next] = list(lines, i, ctx, depth)
      out.push(block)
      i = next
    } else {
      const body = [line]
      for (i++; i < lines.length && lines[i].trim() && !startsBlock(lines, i); i++) body.push(lines[i])
      out.push({ t: 'p', c: inline(body.map(l => l.trimEnd()).join('\n'), ctx) })
    }
  }
  return out
}

// `rich` is true when there is a table or a code block
export function parse(text, { files = false } = {}) {
  const ctx = { nodes: 0, cells: 0, rich: false, files }
  const lines = String(text ?? '').replace(/\r\n?|[\u2028\u2029]/g, '\n').split('\n')
  return { blocks: blocks(lines, ctx, 0), rich: ctx.rich }
}

// the words without the markdown signs, on one line
export function plainText(text, max = 200) {
  let out = ''
  const spans = list => { for (const item of list) { if (out.length > max) return; if (typeof item === 'string') out += item; else if (item.c) spans(item.c); else out += item.text } }
  const walk = list => {
    for (const block of list) {
      if (out.length > max) return
      if (out) out += ' '
      if (block.t === 'code') out += block.text
      else if (block.t === 'table') [block.head, ...block.rows].forEach(row => row.forEach(cell => { spans(cell); out += ' ' }))
      else if (block.t === 'list') block.items.forEach(item => walk(item.blocks))
      else if (block.t === 'quote') walk(block.blocks)
      else if (block.c) spans(block.c)
    }
  }
  walk(parse(String(text ?? '').slice(0, 4000)).blocks)
  return out.replace(/\s+/g, ' ').trim().slice(0, max)
}

// What a reply says first: its first paragraph, or the first list item; headings, tables, code
// and HTML tags are left out. Only when there is neither, the opening words.
// known tags only: Promise<string> and a<b must stay
const TAGS = /<\/?(?:a|abbr|b|blockquote|br|button|center|code|dd|del|details|div|dl|dt|em|font|h[1-6]|hr|i|img|input|ins|kbd|li|mark|ol|p|pre|q|s|script|section|small|span|strong|style|sub|summary|sup|table|tbody|td|tfoot|th|thead|tr|u|ul|video)(?:\s+[\w:-]+(?:=(?:"[^"<>]*"|'[^'<>]*'|[^\s"'<>]+))?)*\s*\/?>|<!--[^<>]*-->/gi
export function firstText(text, max = 200) {
  const words = list => list.map(n => typeof n === 'string' ? n.replace(TAGS, ' ') : n.c ? words(n.c) : n.text).join('')
  const tidy = value => value.replace(/\s+/g, ' ').trim()
  const paragraph = list => {
    for (const block of list) {
      const found = block.t === 'p' ? tidy(words(block.c)) : block.t === 'quote' ? paragraph(block.blocks) : ''
      if (found) return found
    }
    return ''
  }
  const { blocks } = parse(text)
  const item = () => {
    for (const block of blocks) {
      if (block.t !== 'list') continue
      for (const entry of block.items) { const found = paragraph(entry.blocks); if (found) return found }
    }
    return ''
  }
  return (paragraph(blocks) || item() || tidy(plainText(text, max * 2).replace(TAGS, ' '))).slice(0, max)
}

/* ---------- DOM ---------- */

const node = (tag, cls) => { const e = document.createElement(tag); if (cls) e.className = cls; return e }
const textNode = (tag, text, cls) => { const e = node(tag, cls); e.textContent = text; return e }

function spans(box, list, linked) {
  for (const item of list) {
    if (typeof item === 'string') box.append(item)
    else if (item.t === 'code') box.append(textNode('code', item.text))
    else if (item.t === 'file') {
      const span = node('span')
      span.dataset.file = item.url
      box.append(spans(span, item.c, linked))
    }
    else if (item.t === 'link' && linked) spans(box, item.c, true)
    else if (item.t === 'link') {
      const a = node('a')
      a.href = item.href
      a.title = item.href
      a.target = '_blank'
      a.rel = 'noopener noreferrer'
      spans(a, item.c, true)
      box.append(a)
    } else {
      const e = node(item.t)
      spans(e, item.c, linked)
      box.append(e)
    }
  }
  return box
}

// Cuts inline content into pieces of about PART characters, after a line or a sentence.
// Only text without either for another PART characters is cut in the middle.
const END = /\n|[。！？；]|[.!?;](?=\s)/
export function pieces(list) {
  const out = [[]]
  let size = 0
  const next = () => { if (size) { out.push([]); size = 0 } }
  const put = (item, length) => { if (length) { out.at(-1).push(item); size += length } }
  const whole = (item, length, split) => {
    if (size + length > 2 * PART) next()
    if (length <= 2 * PART) return put(item, length)
    split().forEach((part, i) => { if (i) next(); put(part, lengthOf([part])) })
  }
  for (const item of list) {
    if (typeof item !== 'string') {
      whole(item, lengthOf([item]), () => item.t === 'code' ? pieces([item.text]).map(p => ({ t: 'code', text: p.join('') })) : pieces(item.c).map(c => ({ ...item, c })))
      continue
    }
    for (let from = 0; from < item.length;) {
      const soft = from + Math.max(0, PART - size), hard = from + Math.max(1, 2 * PART - size)
      if (item.length <= soft) { put(item.slice(from), item.length - from); break }
      const found = END.exec(item.slice(soft, hard))
      if (!found && item.length <= hard) { put(item.slice(from), item.length - from); break }
      let end = found ? soft + found.index + (found[0] === '\n' ? 0 : 1) : hard
      const code = item.charCodeAt(end - 1)
      if (!found && code >= 0xd800 && code <= 0xdbff) end++
      put(item.slice(from, end), end - from)
      next()
      from = end + (found?.[0] === '\n' ? 1 : 0)
    }
  }
  if (!out.at(-1).length && out.length > 1) out.pop()
  return out
}
const lengthOf = list => list.reduce((sum, n) => sum + (typeof n === 'string' ? n.length : n.c ? lengthOf(n.c) : n.text.length), 0)

function content(box, list) {
  if (lengthOf(list) <= SPLIT) return spans(box, list)
  for (const part of pieces(list)) box.append(spans(node('div', 'part'), part))
  return box
}

// A word this long may be cut when its column is squeezed; shorter ones and Chinese need no help.
const LONG_WORD = /[^\s\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]{7,}/

// The style sheet turns a table that does not fit its column into cards: `fit-n` says for how many columns.
// In a list or a quote there is a little less room, which matters only to wide tables.
function fitClass(columns, rows, nested) {
  if (!rows) return 'table-wrap only-head' // its names wrap like words
  if (columns < 2) return 'table-wrap'
  const n = columns + (nested && columns >= 5 ? 1 : 0)
  return `table-wrap fit-${Math.min(n, 24)}`
}

function table(block, nested) {
  const wrap = node('div', fitClass(block.align.length, block.rows.length, nested)), t = node('table'), head = node('thead'), body = node('tbody')
  // the roles keep it a table for screen readers when the cards change how it is laid out
  const roled = (e, role) => { e.setAttribute('role', role); return e }
  const names = []
  const row = (contents, tag) => {
    const tr = roled(node('tr'), 'row')
    contents.forEach((inside, i) => {
      const cell = roled(node(tag, block.align[i] && `al-${block.align[i]}`), tag === 'th' ? 'columnheader' : 'cell')
      const box = content(node('div'), inside)
      cell.append(box)
      if (LONG_WORD.test(box.textContent)) cell.classList.add('long')
      if (tag === 'th') names[i] = box.textContent.trim()
      else if (i && names[i]) cell.setAttribute('data-label', names[i])
      tr.append(cell)
    })
    return tr
  }
  roled(t, 'table')
  roled(head, 'rowgroup')
  roled(body, 'rowgroup')
  head.append(row(block.head, 'th'))
  for (const r of block.rows) body.append(row(r, 'td'))
  t.append(head, body)
  wrap.append(t)
  return wrap
}

function append(box, list, nested) {
  for (const block of list) {
    if (block.t === 'p') {
      // a <p> cannot hold blocks, so a long one is a <div> that looks the same
      box.append(content(node(lengthOf(block.c) > SPLIT ? 'div' : 'p', 'text'), block.c))
    } else if (block.t === 'h') box.append(content(node(`h${block.level}`), block.c))
    else if (block.t === 'hr') box.append(node('hr'))
    else if (block.t === 'code') {
      const pre = node('pre')
      const parts = block.text.length <= SPLIT ? [block.text] : pieces([block.text]).map(part => part.join(''))
      // a cut inside a line would be copied as a line break, so such code stays whole unless it is huge
      if (parts.length === 1 || (block.text.length <= WHOLE && parts.join('\n') !== block.text)) pre.append(textNode('code', block.text))
      else for (const part of parts) pre.append(textNode('code', part, 'part'))
      box.append(pre)
    } else if (block.t === 'table') box.append(table(block, nested))
    else if (block.t === 'quote') {
      const quote = node('blockquote')
      append(quote, block.blocks, true)
      box.append(quote)
    } else {
      const ul = node(block.ordered ? 'ol' : 'ul')
      if (block.ordered) {
        if (block.start !== 1) ul.start = block.start
        // room for the widest number
        ul.style.paddingLeft = `max(22px, ${String(block.start + block.items.length - 1).length + 1.5}ch)`
      }
      for (const item of block.items) {
        const li = node('li')
        if (item.task !== null) {
          li.className = 'task'
          const mark = textNode('span', item.task ? '☑' : '☐', 'mark')
          mark.setAttribute('role', 'img')
          mark.setAttribute('aria-label', item.task ? '已完成' : '未完成')
          li.append(mark)
        }
        append(li, item.blocks, true)
        ul.append(li)
      }
      box.append(ul)
    }
  }
}

// Fills `box` with the formatted text; true when it holds a table or a code block.
export function render(box, text) {
  const parsed = parse(text, { files: true }), out = document.createDocumentFragment()
  append(out, parsed.blocks)
  box.replaceChildren(out)
  return parsed.rich
}
