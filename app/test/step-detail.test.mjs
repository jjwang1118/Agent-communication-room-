// The detail of one action: what each tool shows, long content, and the address that hands it out.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import { detailSections, findDetail, clean, SECTION_MAX, HEAD, TAIL, TOO_LONG } from '../server/step-detail.mjs'
import { buildEntries, groupTurns } from '../web/log-groups.js'
import { createApp } from '../server/index.mjs'
import { uuid, tempDir, line, writeTranscript, writeLive } from './fixture.mjs'

const result = (content, toolUseResult, extra = {}) => ({ block: { type: 'tool_result', content, ...extra }, row: { toolUseResult } })
const of = (name, input, res) => detailSections(name, input, res).sections
const shape = list => list.map(s => [s.label, s.text])

test('every kind of tool has its sections', () => {
  for (const name of ['Bash', 'PowerShell']) {
    assert.deepEqual(shape(of(name, { command: 'a\nb', description: 'd' }, result('x', { stdout: 'out\n', stderr: 'err' }))), [['指令', 'a\nb'], ['結果', 'out\nerr']])
  }
  assert.deepEqual(shape(of('Read', { file_path: 'C:\\a\\x.ts' }, result('SECRET', { file: { numLines: 3, content: 'SECRET' } }))), [['檔案', 'C:\\a\\x.ts']])
  assert.equal(of('Read', { file_path: 'x', offset: 10, limit: 50 }, result('', { file: { startLine: 10, numLines: 5 } }))[0].text, 'x\n第 10–14 行')
  assert.equal(of('Read', { file_path: 'x', offset: 10 }, null)[0].text, 'x\n第 10 行起')

  const patch = of('Edit', { file_path: 'x', old_string: 'no', new_string: 'no' }, result('ok', { structuredPatch: [{ lines: [' a', '-b', '+c'] }, { lines: ['+d', '\\ No newline at end of file'] }] }))
  assert.deepEqual(patch.map(s => s.label), ['檔案', '修改內容'])
  assert.deepEqual(patch[1].lines, [[' ', 'a'], ['-', 'b'], ['+', 'c'], [' ', '⋯'], ['+', 'd']])
  assert.deepEqual(of('Edit', { file_path: 'x', old_string: 'a\nb', new_string: 'c' }, null)[1].lines, [['-', 'a'], ['-', 'b'], ['+', 'c']])

  assert.deepEqual(shape(of('Write', { file_path: 'x', content: 'body' }, result('ok', {}))), [['檔案', 'x'], ['寫入的內容', 'body']])
  assert.deepEqual(shape(of('NotebookEdit', { notebook_path: 'n', new_source: 'cell' }, result('ok'))), [['檔案', 'n'], ['寫入的內容', 'cell']])
  assert.deepEqual(shape(of('Grep', { pattern: 'p', path: 'src', glob: '*.js' }, result('a.js'))), [['搜尋', 'p'], ['範圍', 'src\n*.js'], ['結果', 'a.js']])
  assert.deepEqual(shape(of('Glob', { pattern: '*' }, result('No files found'))), [['搜尋', '*'], ['結果', '沒有輸出']])
  for (const name of ['Agent', 'Task']) {
    const list = of(name, { prompt: '**do**' }, result('trailer', { content: [{ type: 'text', text: '# done' }] }))
    assert.deepEqual(list.map(s => [s.label, s.kind, s.text]), [['交代的內容', 'md', '**do**'], ['結果', 'md', '# done']])
  }
  assert.deepEqual(of('SendMessage', { to: 'main', message: 'hi' }, result('ok')).map(s => [s.label, s.kind, s.text]), [['傳給', 'text', 'main'], ['內容', 'md', 'hi']])
  assert.deepEqual(shape(of('WebFetch', { url: 'https://example.com/a', prompt: 'p' }, result('raw', { result: 'page' }))), [['網址', 'https://example.com/a'], ['結果', 'page']])
  assert.deepEqual(shape(of('WebSearch', { query: 'q' }, result('hits'))), [['關鍵字', 'q'], ['結果', 'hits']])
  assert.deepEqual(shape(of('mcp__s__t', { a: 'x', b: 2, c: [1] }, result([{ type: 'text', text: 'ok' }]))), [['內容', 'a：x\nb：2\nc：[1]'], ['結果', 'ok']])
})

test('failure, no output, still running, pictures and control codes', () => {
  const failed = of('Bash', { command: 'x' }, result('Exit code 1\n<tool_use_error>boom</tool_use_error>', 'Error', { is_error: true }))
  assert.deepEqual([failed[1].label, failed[1].bad, failed[1].text], ['失敗原因', true, 'Exit code 1\nboom'])
  // a failure shows its reason even where success has no result section
  for (const name of ['Read', 'Edit', 'Write', 'SendMessage']) assert.equal(of(name, {}, result('why', 'e', { is_error: true })).at(-1).label, '失敗原因', name)

  assert.deepEqual(shape(of('Bash', {}, result('(Bash completed with no output)', { stdout: '', stderr: '' })))[1], ['結果', '沒有輸出'])
  const pending = detailSections('Bash', { command: 'x' }, null)
  assert.deepEqual([pending.pending, pending.sections[1].pending], [true, true])

  assert.equal(of('Bash', {}, result('', { stdout: 'iVBOR', isImage: true }))[1].text, '〔圖片〕')
  const picture = of('mcp__s__shot', {}, result([{ type: 'text', text: 'a' }, { type: 'image', source: { data: 'BASE64DATA' } }]))
  assert.equal(picture.at(-1).text, 'a\n〔圖片〕')
  assert.doesNotMatch(JSON.stringify(picture), /BASE64DATA/)

  const colored = '\x1b[1;31mred\x1b[0m\x1b]0;title\x07 a\r\nb\rc\x00\x08\td'
  assert.equal(clean(colored), 'red a\nb\nc\td')
  assert.equal(of('Bash', { command: colored }, result('', { stdout: colored }))[1].text, 'red a\nb\nc\td')
  const start = performance.now()
  clean('\x1b['.repeat(200000) + '\x1b]'.repeat(200000))
  assert.ok(performance.now() - start < 500)
})

test('long content keeps the head, and a long result keeps both ends', () => {
  const long = 'a'.repeat(30000)
  assert.equal(of('Write', { content: long }, null)[1].text, `${'a'.repeat(SECTION_MAX)}\n${TOO_LONG}`)
  const out = 'h'.repeat(HEAD) + 'm'.repeat(1234) + 't'.repeat(TAIL)
  assert.equal(of('Bash', {}, result('', { stdout: out }))[1].text, `${'h'.repeat(HEAD)}\n…中間省略 1234 字…\n${'t'.repeat(TAIL)}`)
  assert.equal(of('Bash', {}, result('', { stdout: 'x'.repeat(SECTION_MAX) }))[1].text.length, SECTION_MAX)
  // no half characters at the cuts
  const wide = of('Bash', {}, result('', { stdout: '😀'.repeat(20000) + 'x' }))[1].text
  assert.ok(wide.isWellFormed())
  const diff = of('Edit', { old_string: 'o'.repeat(15000), new_string: 'n'.repeat(15000) }, null)[1]
  assert.equal(diff.over, TOO_LONG)
  assert.ok(diff.lines.reduce((sum, l) => sum + l[1].length, 0) <= SECTION_MAX)
})

test('an opened action stays on its row, and a closed turn keeps it while asked to', () => {
  const steps = [{ i: 0, k: 'you', t: 0 }, { i: 1, k: 'tool', t: 1, end: 2, name: 'Bash', res: { k: 'ok' } }]
  const list = isKept => buildEntries(groupTurns(steps), { isOpen: () => false, isRunOpen: () => false, isKept }).map(e => e.key)
  assert.deepEqual(list(), ['h0'])
  assert.deepEqual(list(step => step.i === 1), ['h0', 's1'])
})

const rows = [
  { type: 'user', uuid: 'u1', cwd: 'C:\\demo', origin: { kind: 'human' }, message: { role: 'user', content: 'go' } },
  { type: 'assistant', uuid: 'a1', message: { content: [{ type: 'tool_use', id: 'toolu_fake1', name: 'Bash', input: { command: 'echo FAKE-COMMAND\necho 2' } }] } },
  // mentions the id without being its result
  { type: 'user', uuid: 'u2', message: { role: 'user', content: 'about toolu_fake1' }, isMeta: true },
  '{"type":"api-request","id":"toolu_fake1"\n',
  { type: 'user', uuid: 'u3', toolUseResult: { stdout: 'FAKE-OUTPUT' }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_fake1', content: 'FAKE-OUTPUT' }] } },
  { type: 'assistant', uuid: 'a2', message: { content: [{ type: 'tool_use', id: 'toolu_fake2', name: 'Bash', input: { command: 'sleep' } }] } },
]

test('one call is found in the file', async () => {
  const claude = tempDir(), file = writeTranscript(claude, 'p', uuid(1), rows.map(r => typeof r === 'string' ? r : line(r)))
  assert.deepEqual((await findDetail(file, 'toolu_fake1')).sections.map(s => s.text), ['echo FAKE-COMMAND\necho 2', 'FAKE-OUTPUT'])
  assert.equal((await findDetail(file, 'toolu_fake2')).pending, true)
  assert.equal(await findDetail(file, 'toolu_none'), null)
  fs.rmSync(claude, { recursive: true, force: true })
})

test('the address for one detail: permissions, errors, and nothing of it in the updates', async () => {
  const claude = tempDir(), dir = tempDir(), id = uuid(11)
  const file = writeTranscript(claude, 'p', id, rows.map(r => typeof r === 'string' ? r : line(r)))
  writeLive(claude, process.pid, { sessionId: id, status: 'busy' })
  const app = createApp({ claudeDir: claude, dir, pollMs: 50 })
  const port = await app.listen()
  let updates = '', stream
  const get = (url, headers = { 'x-console-key': app.token }, method = 'GET') => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: url, headers, method }, res => {
      let body = ''
      if (res.headers['content-type']?.startsWith('text/event-stream')) {
        stream = req
        res.on('data', chunk => { updates += chunk; if (updates.includes('data: ')) resolve() })
        return
      }
      res.on('data', chunk => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode, body }))
    })
    req.on('error', reject)
    req.end()
  })
  const wait = () => new Promise(r => setTimeout(r, 200))
  try {
    await wait()
    await get(`/api/session/${id}/events`)
    const epoch = JSON.parse(/^data: (.*)$/m.exec(updates)[1]).epoch
    const url = `/api/session/${id}/step/1/detail?epoch=${epoch}`
    assert.equal((await get(url, {})).status, 403)
    assert.equal((await get(url, { 'x-console-key': app.token, host: 'evil.example' })).status, 403)
    assert.equal((await get(url, { 'x-console-key': app.token }, 'POST')).status, 403) // no Origin
    const got = await get(url)
    assert.equal(got.status, 200)
    assert.match(got.body, /FAKE-OUTPUT/)
    assert.equal((await get(`/api/session/${id}/step/1/detail?epoch=old`)).status, 409)
    assert.equal((await get(`/api/session/${id}/step/1/detail`)).status, 409)
    for (const bad of [`${id}/step/0/detail?epoch=${epoch}`, `${id}/step/99/detail?epoch=${epoch}`, `${id}/step/toolu_fake1/detail?epoch=${epoch}`,
      `${id}/step/1/detail/x`, `${id}/step/C%3A%5Cx/detail`, `${uuid(8)}/step/1/detail?epoch=${epoch}`]) {
      assert.ok([403, 404].includes((await get(`/api/session/${bad}`)).status), bad)
    }
    fs.appendFileSync(file, line({ type: 'user', uuid: 'u4', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_fake2', content: 'LATER-OUTPUT' }] } }))
    await wait()
    assert.match((await get(`/api/session/${id}/step/2/detail?epoch=${epoch}`)).body, /LATER-OUTPUT/)
    assert.match(updates, /"tool"/)
    assert.doesNotMatch(updates, /FAKE-OUTPUT|LATER-OUTPUT|echo 2/)
    fs.rmSync(file)
    assert.notEqual((await get(url)).status, 200)
  } finally {
    stream?.destroy()
    app.close()
    for (const d of [claude, dir]) fs.rmSync(d, { recursive: true, force: true })
  }
})

test('work started in the background says so in plain words', () => {
  const at = (name, toolUseResult) => detailSections(name, {}, { block: { content: 'INTERNAL' }, row: { toolUseResult } }).sections.at(-1).text
  assert.match(at('Agent', { status: 'async_launched', isAsync: true }), /^已在背景開始/)
  assert.match(at('Bash', { stdout: '', stderr: '', backgroundTaskId: 'b1' }), /^已在背景執行/)
})

test('not allowed and interrupted are said in plain words', () => {
  const last = (content, row, name = 'Edit') => detailSections(name, {}, { block: { content, is_error: true }, row }).sections.at(-1)
  const no = "The user doesn't want to proceed with this tool use. INTERNAL"
  assert.deepEqual([last(no, { toolDenialKind: 'user-rejected' }).label, last(no, { toolDenialKind: 'user-rejected' }).text], ['結果', '你沒有允許這個動作。'])
  assert.equal(last(`${no} To tell you how to proceed, the user said:\n先不要改\n\nNote: INTERNAL`, {}).text, '你沒有允許這個動作。\n你說：先不要改')
  assert.equal(last('Permission INTERNAL', { toolDenialKind: 'automode-blocked' }).text, '自動模式的安全檢查沒有允許這個動作。')
  assert.equal(last('Permission INTERNAL', { toolDenialKind: 'permission-rule' }, 'Bash').text, '權限設定不允許這個動作。')
  assert.equal(last('[Request interrupted by user]', {}).text, '你中斷了這個動作。')
  assert.equal(last('x', { toolUseResult: { interrupted: true, stdout: '做到一半\n' } }, 'Bash').text, '你中斷了這個動作。\n做到一半')
})

test('while there is no result every tool says so; no parameters, no empty box', () => {
  for (const name of ['Read', 'Edit', 'Write', 'NotebookEdit', 'SendMessage', 'Bash']) assert.equal(of(name, {}, null).at(-1).pending, true, name)
  assert.deepEqual(of('SomeTool', {}, result('好')).map(s => s.label), ['結果'])
})
