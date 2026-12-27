import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { parse, plainText, firstText, safeUrl, render } from '../web/markdown.js'

const blocks = text => parse(text).blocks
// compact form of the inline tree
const show = list => list.map(n => typeof n === 'string' ? n : n.t === 'code' ? `code(${n.text})`
  : n.t === 'link' ? `link<${n.href}>(${show(n.c)})` : `${n.t}(${show(n.c)})`).join('')
const inline = text => show(blocks(text)[0].c)
const words = text => JSON.stringify(blocks(text))

test('headings, paragraphs, line breaks and rules', () => {
  const list = blocks('# 一\n## 二 ##\n第一行\n第二行\n\n另一段\n\n---\n***')
  assert.deepEqual(list.map(b => b.t), ['h', 'h', 'p', 'p', 'hr', 'hr'])
  assert.deepEqual([list[0].level, list[1].level, show(list[1].c)], [1, 2, '二'])
  assert.equal(show(list[2].c), '第一行\n第二行')
  assert.equal(show(blocks('# C#')[0].c), 'C#')
})

test('emphasis, code and escapes, also next to Chinese', () => {
  assert.equal(inline('**粗** *斜* _斜_ ~~刪~~ `a*b`'), 'strong(粗) em(斜) em(斜) del(刪) code(a*b)')
  assert.equal(inline('**注意：**之後'), 'strong(注意：)之後')
  assert.equal(inline('這是**「重點」**吧'), '這是strong(「重點」)吧')
  assert.equal(inline('***both***'), 'em(strong(both))')
  assert.equal(inline('a_b_c 3~5 天 2 * 3 * 4'), 'a_b_c 3~5 天 2 * 3 * 4')
  assert.equal(inline('\\*不是\\* C:\\Users\\me\\.claude'), '*不是* C:\\Users\\me\\.claude')
  assert.equal(inline('`` a`b ``'), 'code(a`b)')
})

test('lists: ordered, unordered, nested and tasks', () => {
  const [ul] = blocks('- a\n- b\n  - c\n    1. d\n- [ ] 未做\n- [x] 做了')
  assert.equal(ul.ordered, false)
  assert.deepEqual(ul.items.map(i => i.task), [null, null, false, true])
  const nested = ul.items[1].blocks[1]
  assert.equal(nested.t, 'list')
  assert.equal(nested.items[0].blocks[1].ordered, true)
  const [ol, p] = blocks('3. x\n4. y\n\n後面')
  assert.deepEqual([ol.start, ol.items.length, p.t], [3, 2, 'p'])
  assert.equal(blocks('1. a\n\n2. b')[0].items.length, 2)
  assert.deepEqual(blocks('說明：\n- a').map(b => b.t), ['p', 'list'])
  assert.equal(blocks('2026\n2025. 年')[0].t, 'p')
})

test('quotes and code blocks', () => {
  const [quote] = blocks('> 引用\n> - 清單')
  assert.deepEqual(quote.blocks.map(b => b.t), ['p', 'list'])
  const out = parse('```js\nconst a = "<b>"\n\n  | x |\n```\n後')
  assert.deepEqual([out.blocks[0].text, out.blocks[1].t, out.rich], ['const a = "<b>"\n\n  | x |', 'p', true])
})

test('tables: mixed Chinese and English, inline syntax, escaped bars and alignment', () => {
  const out = parse('| 名稱 name | 狀態 | n |\n|:---|:---:|--:|\n| **a** `x\\|y` | 完成 done | 1 |\n| b \\| c |\n| d | e | f | g |\n\n後面')
  const [table, after] = out.blocks
  assert.equal(out.rich, true)
  assert.deepEqual(table.align, ['', 'c', 'r'])
  assert.deepEqual(table.head.map(show), ['名稱 name', '狀態', 'n'])
  assert.deepEqual(table.rows.map(r => r.map(show)), [['strong(a) code(x|y)', '完成 done', '1'], ['b | c', '', ''], ['d', 'e', 'f | g']])
  assert.equal(show(after.c), '後面')
  assert.equal(blocks('a | b\n--- | ---\n1 | 2')[0].t, 'table')
})

test('unfinished or unknown syntax keeps every character', () => {
  for (const text of ['**沒寫完', '*a', '~~x', '`code', '[link](a', '[x]', '![img](', '| a | b |', '| a | b |\n|---|', '####### 七', '#沒空格', '<u>x</u>', 'a ](b)', '#']) {
    const list = blocks(text)
    assert.equal(list.map(b => show(b.c)).join('\n'), text, text)
  }
  const [code] = blocks('```py\n**x**')
  assert.deepEqual([code.t, code.text], ['code', '```py\n**x**'])
})

test('raw HTML is text, images are not loaded, only http links', () => {
  const html = '<img src=x onerror=alert(1)><script>alert(2)</script>'
  assert.equal(inline(html), html)
  assert.equal(inline('![貓](http://evil.example/a.png) ![](x.png)'), '〔圖片：貓〕 〔圖片〕')
  assert.equal(inline('[好](https://example.com/a?b=1 "t")'), 'link<https://example.com/a?b=1>(好)')
  for (const url of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,x', 'file:///c:/x', 'vbscript:x', '//evil.example', 'a/b.js']) {
    assert.equal(inline(`[壞](${url})`), '壞', url)
    assert.equal(safeUrl(url), null)
    assert.doesNotMatch(words(`<${url}> [x](<${url}>)`), /"t":"link"/)
  }
  assert.equal(inline('看 https://example.com/x). 好'), '看 link<https://example.com/x>(https://example.com/x)). 好')
  assert.equal(inline('https://example.com這裡'), 'link<https://example.com/>(https://example.com)這裡')
})

test('the source never builds HTML from a string', () => {
  for (const name of ['markdown.js', 'main-agent.js', 'log-groups.js']) {
    assert.doesNotMatch(fs.readFileSync(new URL(`../web/${name}`, import.meta.url), 'utf8'), /innerHTML|insertAdjacentHTML|outerHTML|document\.write/, name)
  }
})

test('plain text for a folded line', () => {
  assert.equal(plainText('## 結果\n\n- **完成** `a.js`\n- [看](http://x.example)\n\n| a | b |\n|-|-|\n| 1 | 2 |'), '結果 完成 a.js 看 a b 1 2')
  assert.equal(plainText('字'.repeat(1000)).length, 200)
})

const HOSTILE = ['http://:', 'http://a:', '[](<', '[a](<', '![a](b)', '|a|\n|-|\n', 'C:\\a ', 'C:\\a\\ b ', '\\\\s\\ ', '*', '**a', 'a*', '_a ', '~~', '`', '``a', '[', '](', '[a](', '![', '[](x', '<', '|', '> ', '- ', '  - ', '# ', '\\', 'http://', 'h', '*_~`[', '**[a](http://x.example)**', '| a ', '***a** ', ' ', '\u2028']
const shapes = size => {
  const fill = unit => unit.repeat(Math.ceil(size / unit.length)).slice(0, size)
  return [
    ...HOSTILE.map(fill), ...HOSTILE.map(u => fill(u + '\n')),
    fill('|a') .slice(0, size / 2) + '\n' + fill('|-').slice(0, size / 2),
    `${'|a'.repeat(60)}|\n${'|-'.repeat(60)}|\n` + fill('|\n'),
    Array.from({ length: 2000 }, (_, i) => ' '.repeat(i) + '- x').join('\n').slice(0, size),
    '*a '.repeat(size / 6) + 'a* '.repeat(size / 6), '('.repeat(size),
    '- x' + ' '.repeat(size) + '\u2028', '# ' + ' '.repeat(size - 4) + '#x', 'a' + ' #'.repeat(size / 2),
  ]
}

test('hostile input stays fast: 4,000 characters in 10 ms, 200,000 in 300 ms', () => {
  for (const [size, limit] of [[4000, 10], [200000, 300]]) {
    for (let i = 0; i < 20; i++) for (const s of shapes(4000)) parse(s) // warm up
    let worst = 0, which = ''
    for (const s of shapes(size)) {
      let ms = Infinity
      for (let i = 0; i < 2; i++) { const t = performance.now(); parse(s); ms = Math.min(ms, performance.now() - t) }
      if (ms > worst) { worst = ms; which = JSON.stringify(s.slice(0, 20)) }
    }
    console.log(`# worst ${size}: ${worst.toFixed(1)} ms ${which}`)
    assert.ok(worst < limit, `${size}: ${worst} ms for ${which}`)
  }
})

test('Windows paths are kept as written', () => {
  for (const path of ['C:\\x\\_tmp\\*.log', 'C:\\Program Files (x86)\\__a__\\b_c', '\\\\server\\share\\_new_\\*', 'D:\\[x]\\#1\\-y']) {
    assert.equal(inline(`在 ${path} 裡`), `在 ${path} 裡`)
  }
  assert.equal(inline('**C:\\logs\\a** 好'), 'strong(C:\\logs\\a) 好')
  assert.equal(inline('[看](http://a.example) C:\\a_b, **粗**'), 'link<http://a.example/>(看) C:\\a_b, strong(粗)')
  assert.equal(inline('\\*不是\\*'), '*不是*')
})

test('a bare address after an unclosed bracket; a lone marker is text', () => {
  assert.equal(inline('[註 https://example.com/a 沒關'), '[註 link<https://example.com/a>(https://example.com/a) 沒關')
  for (const text of ['-', '1)', '*', '1.', '- ']) assert.equal(blocks(text)[0].t, 'p', text)
  assert.deepEqual(blocks('- a\n-').map(b => b.t), ['list', 'p'])
})

test('past the limits the text is shown as written', () => {
  const wide = `${'|**a**'.repeat(65)}|\n${'|-'.repeat(65)}|`
  assert.equal(show(blocks(wide)[0].c), wide)
  const many = blocks('|a|\n|-|\n' + '|1|\n'.repeat(5000) + '\n|b|\n|-|')
  assert.deepEqual(many.map(b => b.t), ['table', 'p', 'p'])
  assert.equal(many[0].rows.length, 3999)
  assert.equal(many[1].c[0], Array(1001).fill('|1|').join('\n'))
  assert.equal(many[2].c[0], '|b|\n|-|')
})

test('what a reply says first', () => {
  assert.equal(firstText('## 標題\n\n<p>做完了。</p>\n\n- 甲'), '做完了。')
  assert.equal(firstText('| a |\n|-|\n| 1 |\n\n```\nx\n```\n\n後面的 `<T>` 段落'), '後面的 <T> 段落')
  assert.equal(firstText('## 標題\n\n- **甲**\n- 乙'), '甲')
  assert.equal(firstText('## 只有標題'), '只有標題')
  assert.equal(firstText('<br>\n\n<b>粗</b>字'), '粗 字')
})

test('a very long paragraph is only divided after a sentence, and keeps every word', async () => {
  const { pieces } = await import('../web/markdown.js')
  const flat = list => list.map(n => typeof n === 'string' ? n : n.c ? flat(n.c) : n.text).join('')
  const source = Array.from({ length: 1500 }, (_, i) => `第${i}句有**粗體${i}**和 \`碼\`。`).join('')
  const list = parse(source).blocks[0].c, parts = pieces(list)
  assert.ok(parts.length > 3)
  assert.equal(parts.map(flat).join(''), flat(list))
  for (const part of parts.slice(0, -1)) assert.ok(flat(part).endsWith('。'))
  for (const text of ['a'.repeat(9000), '😀'.repeat(5000), `**${'字'.repeat(9000)}**`, '`' + 'x'.repeat(9000) + '`']) {
    const inside = parse(text).blocks[0].c
    assert.equal(pieces(inside).map(flat).join(''), flat(inside))
  }
})

test('code that looks like a link or a tag keeps its words', async () => {
  const { firstText, plainText } = await import('../web/markdown.js')
  for (const text of ['handlers[0]()', 'funcs["a"](arg)']) assert.deepEqual(parse(text).blocks[0].c, [text])
  assert.equal(firstText('回傳 Promise<string>，a<b 且 c>d'), '回傳 Promise<string>，a<b 且 c>d')
  assert.equal(firstText('<div class="x">好</div>'), '好')
  assert.ok(!plainText('```js\n' + 'const x = 1\n'.repeat(120) + '```').includes('`'))
})

// just enough of a document for render()
function fakeDocument() {
  const element = tag => {
    const e = { tag, className: '', attrs: {}, children: [], style: {},
      classList: { add: name => { e.className = `${e.className} ${name}`.trim() } },
      setAttribute: (name, value) => { e.attrs[name] = String(value) },
      append: (...list) => e.children.push(...list),
      replaceChildren: (...list) => { e.children = list },
      set textContent(value) { e.children = [String(value)] },
      get textContent() { return e.children.map(c => typeof c === 'string' ? c : c.textContent).join('') } }
    return e
  }
  return { createElement: element, createDocumentFragment: () => element('#fragment') }
}
const all = (e, tag) => (e.children ?? []).flatMap(c => [...(c.tag === tag ? [c] : []), ...all(c, tag)])

test('tables are marked for cards: column names, roles, long words and the number of columns', t => {
  const before = globalThis.document
  globalThis.document = fakeDocument()
  t.after(() => { globalThis.document = before })
  const draw = text => { const box = document.createElement('div'); render(box, text); return box }
  const box = draw('| 項目 | **狀態** |  |\n|---|---|--:|\n| <b>x</b> | `"a"` | https://example.com/abcdefgh |')
  const [wrap] = all(box, 'div'), [th] = all(box, 'th'), cells = all(box, 'td')
  assert.equal(wrap.className, 'table-wrap fit-3')
  // the first cell is the title of its card, and a column without a name has no label
  assert.deepEqual(cells.map(c => c.attrs['data-label']), [undefined, '狀態', undefined])
  assert.deepEqual([all(box, 'table')[0].attrs.role, th.attrs.role, cells[0].attrs.role, all(box, 'tr')[0].attrs.role], ['table', 'columnheader', 'cell', 'row'])
  assert.deepEqual(cells.map(c => c.className), ['long', '', 'al-r long'])
  const cls = text => all(draw(text), 'div')[0].className
  const wide = n => `|${'a|'.repeat(n)}\n|${'-|'.repeat(n)}\n|${'1|'.repeat(n)}`
  assert.deepEqual([1, 2, 3, 5, 6, 30].map(n => cls(wide(n))), ['table-wrap', 'table-wrap fit-2', 'table-wrap fit-3', 'table-wrap fit-5', 'table-wrap fit-6', 'table-wrap fit-24'])
  const codes = text => all(draw('```\n' + text + '\n```'), 'code').map(c => c.textContent)
  assert.deepEqual(codes('x'.repeat(9000) + '\nend'), ['x'.repeat(9000) + '\nend'], 'a long line is not cut: it would be copied with line breaks')
  const lines = 'a line of code\n'.repeat(900).trimEnd()
  assert.ok(codes(lines).length > 1)
  assert.equal(codes(lines).join('\n'), lines)
  assert.equal(cls('a|b\n-|-'), 'table-wrap only-head', 'nothing to make cards from')
  assert.equal(all(draw('> ' + wide(6).replaceAll('\n', '\n> ')), 'div')[0].className, 'table-wrap fit-7')
})
