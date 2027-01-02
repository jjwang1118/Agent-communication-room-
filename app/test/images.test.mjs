import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import zlib from 'node:zlib'
import { IMAGE_MAX, createImages, findPaths, isLocal, mentioned, readImage, realFile, sniff } from '../server/images.mjs'
import { createParser, KEEP } from '../server/transcript.mjs'
import { detailSections } from '../server/step-detail.mjs'
import { createApp } from '../server/index.mjs'
import { parse } from '../web/markdown.js'
import { uuid, tempDir, writeTranscript, writeMeta, line } from './fixture.mjs'

// a real little PNG, one colour
function png(w = 4, h = 3) {
  const chunk = (type, data) => {
    const out = Buffer.alloc(data.length + 12)
    out.writeUInt32BE(data.length, 0)
    out.write(type, 4, 'latin1')
    data.copy(out, 8)
    out.writeUInt32BE(zlib.crc32(out.subarray(4, 8 + data.length)), 8 + data.length)
    return out
  }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(w, 0)
  head.writeUInt32BE(h, 4)
  head.set([8, 2], 8)
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(Buffer.alloc((w * 3 + 1) * h))), chunk('IEND', Buffer.alloc(0))])
}
const PNG = png(), B64 = PNG.toString('base64')
const picture = (data = B64) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data } })
const found = text => findPaths(text).map(p => p.path)
const feed = (rows, options) => {
  const p = createParser(options)
  for (const r of rows) p.take(Buffer.from(JSON.stringify(r)))
  return p
}
const at = '2026-01-01T00:00:00.000Z'
const reply = (text, extra = {}) => ({ type: 'assistant', uuid: `a${Math.random()}`, timestamp: at, message: { content: [{ type: 'text', text }] }, ...extra })

test('paths in words, inline code, links and markdown images', () => {
  assert.deepEqual(found('圖片存在 images/a.png。'), ['images/a.png'])
  assert.deepEqual(found('看 `shots\\b.JPG`、c.jpeg、d.gif，e.webp；f.bmp.'), ['shots\\b.JPG', 'c.jpeg', 'd.gif', 'e.webp', 'f.bmp'])
  assert.deepEqual(found('**圖：**C:\\tmp\\x.png（新的）和"q.png"'), ['C:\\tmp\\x.png', 'q.png'])
  assert.deepEqual(found('`my shot.png` ![x](out/two words.png) [看](<out/c d.png> "t") [e](a(1).png)'), ['my shot.png', 'out/two words.png', 'out/c d.png', 'a(1).png'])
  assert.deepEqual(found('![a](x%20y.png) file:///C:/t/%E5%9C%96.png'), ['x y.png', 'C:/t/圖.png'])
  assert.deepEqual(found('| a.png | b |\n- **c.png**\n> __d.png__'), ['a.png', 'c.png', 'd.png'])
  // a name with spaces in ordinary words is not one
  assert.deepEqual(found('檔案是 my shot.png'), ['shot.png'])
  assert.deepEqual(found('`node make.mjs out/z.png` 和 `cp a.png b.png`'), ['out/z.png', 'a.png', 'b.png'])
})

test('not pictures: code blocks, web addresses, svg, a bare extension, patterns', () => {
  assert.deepEqual(found('```\na.png\n```\n  ~~~~ sh\n`b.png`\n~~~\nc.png\n~~~~\n後面 d.png'), ['d.png'])
  assert.deepEqual(found('- 步驟\n      ```js\n      e.png\n      ```\n'), [])
  assert.deepEqual(found('```\nnever closed\nf.png'), [])
  assert.deepEqual(found('https://example.com/a.png ![b](http://x/b.png) data:x.png www.x.com/c.png'), [])
  assert.deepEqual(found('a.svg .png `.png` *.png a.pngx a.png.txt `a.png:x`'), [])
})

test('the same file once; the folder of the reply is kept with it', () => {
  const got = mentioned('images/a.png 和 `images/a.png`，還有 C:/proj/images/a.png、b.png', 'C:\\proj')
  assert.deepEqual(got.img.map(i => i.name), ['a.png', 'b.png'])
  assert.deepEqual(got.img[0].raw, ['images/a.png', 'C:/proj/images/a.png'])
  assert.deepEqual(got.src[1], { path: 'b.png', cwd: 'C:\\proj' })
  assert.deepEqual(mentioned('沒有圖', 'C:\\proj'), {})
  assert.equal(mentioned(Array.from({ length: 200 }, (_, i) => `${i}.png`).join(' '), '').img.length, 60)
})

test('paths that are refused before any file is touched', async () => {
  const bad = ['\\\\server\\share\\a.png', '//server/share/a.png', '\\/server/a.png', '\\\\?\\C:\\a.png', '\\\\.\\C:\\a.png', '\\??\\C:\\a.png',
    'a.png:x', 'C:\\t\\a.png:stream.png', 'C:a.png', 'a\u0001.png', 'C:\\t\\NUL.png', 'CON.png', 'file://server/share/a.png']
  const touched = []
  const io = new Proxy({}, { get: (_, name) => async () => { touched.push(name); throw new Error('touched') } })
  for (const file of bad) {
    const plain = file.startsWith('file:') ? findPaths(`\`${file}\``)[0].path : file
    assert.equal(isLocal(plain), false, file)
    assert.deepEqual(await readImage(plain, ['C:\\proj'], io), { status: 404 }, file)
  }
  // a folder that is not on this disk is not looked in either
  assert.deepEqual(await readImage('a.png', ['\\\\server\\share', '//server/x', ''], io), { status: 404 })
  assert.deepEqual(touched, [])
  for (const file of ['C:\\a b\\c.png', 'C:/x/y.png', 'images/a.png', '..\\a.png']) assert.ok(isLocal(file), file)
})

test('a link to somewhere else is not followed, and the real place is checked again', async () => {
  const asked = []
  const linked = to => ({
    lstat: async file => { asked.push(file); return { isSymbolicLink: () => path.basename(file) === 'link' } },
    readlink: async () => to,
    realpath: async file => file,
  })
  for (const to of ['\\\\server\\share', '\\\\?\\UNC\\server\\share', '\\\\?\\Volume{1}\\']) {
    asked.length = 0
    assert.equal(await realFile('C:\\p\\link\\a.png', linked(to)), null, to)
    assert.ok(!asked.some(f => f.includes('a.png') || f.includes('server')), to)
  }
  // a mapped drive shows what it is only in its real path
  const mapped = { lstat: async () => ({ isSymbolicLink: () => false }), realpath: async () => '\\\\server\\share\\a.png' }
  assert.equal(await realFile('Z:\\a.png', mapped), null)
})

test('reading: the folder of the reply first, then the project; kinds, sizes and what is not there', async () => {
  const cwd = tempDir(), project = tempDir()
  try {
    const write = (dir, name, data) => fs.writeFileSync(path.join(dir, name), data)
    write(cwd, 'a.png', png(1, 1))
    write(project, 'a.png', png(2, 2))
    write(project, 'b.png', PNG)
    write(cwd, 'text.png', 'not a picture')
    write(cwd, 'really-a.jpg', PNG)
    fs.mkdirSync(path.join(cwd, 'dir.png'))
    write(cwd, 'big.png', PNG)
    fs.truncateSync(path.join(cwd, 'big.png'), IMAGE_MAX + 1)
    const read = name => readImage(name, [cwd, project])
    assert.deepEqual((await read('a.png')).body, png(1, 1))
    assert.deepEqual((await read('b.png')).body, PNG)
    assert.equal((await read('really-a.jpg')).type, 'image/png')
    assert.equal((await read('text.png')).status, 415)
    assert.equal((await read('big.png')).status, 413)
    assert.equal((await read('dir.png')).status, 404)
    for (const [name, status] of [['a.png', 200], ['text.png', 415], ['big.png', 413], ['gone.png', 404]]) assert.equal((await readImage(name, [cwd, project], undefined, true)).status, status)
    assert.equal((await read('gone.png')).status, 404)
    assert.equal((await read(path.join(cwd, 'a.png'))).status, 200)
    // a folder that is a link to another folder on this disk is fine
    await fsp.symlink(project, path.join(cwd, 'to'), 'junction')
    assert.equal((await read('to/b.png')).status, 200)
  } finally {
    for (const d of [cwd, project]) fs.rmSync(d, { recursive: true, force: true })
  }
  assert.deepEqual(['\xff\xd8\xff\xe0', 'GIF89a..', 'RIFF....WEBP', 'BM'.padEnd(30, '.'), '<svg/>'].map(s => sniff(Buffer.from(s, 'latin1'))),
    ['image/jpeg', 'image/gif', 'image/webp', 'image/bmp', ''])
})

test('what the page is told: names and words for a reply, only a number for carried pictures', () => {
  const user = (content, extra = {}) => ({ type: 'user', uuid: `u${Math.random()}`, timestamp: at, origin: { kind: 'human' }, message: { role: 'user', content }, ...extra })
  const text = t => ({ type: 'text', text: t })
  const p = feed([
    reply('存到 out/a.png', { cwd: 'C:\\proj' }),
    user([picture()]),
    user([picture(), text('看這張')]),
    user([text('兩張'), picture(), picture()]),
    { type: 'attachment', uuid: 'q1', timestamp: at, attachment: { type: 'queued_command', commandMode: 'prompt', prompt: [picture(), text('排隊的')] } },
    { type: 'attachment', uuid: 'q2', timestamp: at, attachment: { type: 'queued_command', commandMode: 'prompt', prompt: [picture()] } },
    reply('x'.repeat(5000) + '\n\n最後 end.png'),
    reply('沒有圖'),
  ])
  const steps = p.latest(KEEP)
  assert.deepEqual(steps.map(s => [s.k, s.text.slice(0, 4), s.img?.length ?? 0]), [
    ['reply', '存到 o', 1], ['you', '', 1], ['you', '看這張', 1], ['you', '兩張', 2], ['you', '排隊的', 1], ['you', '', 1], ['reply', 'xxxx', 1], ['reply', '沒有圖', 0]])
  assert.deepEqual(steps[0].img, [{ name: 'a.png', raw: ['out/a.png'] }])
  assert.equal(steps[6].img[0].name, 'end.png') // from the whole reply, not the part that is sent
  assert.doesNotMatch(JSON.stringify(steps), /iVBOR|C:\\\\proj|"src"|"row"/)
  assert.deepEqual(p.picture(steps[1].i).row, p.picture(1).row)
  assert.equal(p.picture(steps[7].i), null)
  assert.equal(p.picture(999), null)
  // what a subagent hands back
  const sub = feed([{ type: 'assistant', uuid: 'h', timestamp: at, cwd: 'C:\\p', message: { content: [{ type: 'tool_use', id: 't', name: 'SubagentHandback', input: { message: '截圖 s.png' } }] } }], { subagent: true })
  assert.equal(sub.latest()[0].img[0].name, 's.png')
})

test('pictures of a result: under the result, also for a Read, and not named in words', () => {
  const result = (content, toolUseResult) => ({ block: { type: 'tool_result', content }, row: { toolUseResult } })
  const read = detailSections('Read', { file_path: 'a.png' }, result([picture()])).sections
  assert.deepEqual(read.map(s => [s.label, s.text, s.images ?? 0]), [['檔案', 'a.png', 0], ['結果', '', 1]])
  const shot = detailSections('Bash', { command: 'x' }, result([picture()], { isImage: true, stdout: 'iVBOR' })).sections.at(-1)
  assert.deepEqual([shot.text, shot.images, shot.empty], ['', 1, undefined])
  const both = detailSections('mcp__s__shot', {}, result([{ type: 'text', text: 'a' }, picture(), picture()])).sections.at(-1)
  assert.deepEqual([both.text, both.images], ['a', 2])
  assert.doesNotMatch(JSON.stringify([read, shot, both]), /iVBOR/)
})

test('one scan serves the pictures of a step, and is let go', async () => {
  let scans = 0
  const images = createImages({ keepMs: 30, search: async () => { scans++; return [B64, B64, 'aGVsbG8=', 'A'.repeat(Math.ceil(IMAGE_MAX / 3) * 4 + 8)] } })
  const from = n => images.load({ row: 'r' }, n, { file: 'f' })
  const got = await Promise.all([0, 1, 2, 3, 4].map(from))
  assert.deepEqual(got.map(g => g?.status ?? null), [200, 200, 415, 413, null])
  assert.equal(scans, 1)
  assert.equal(images.held, 1)
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(images.held, 0)
  const small = createImages({ keepMax: 10, search: async () => [B64] })
  await small.load({ row: 'r' }, 0, { file: 'f' })
  assert.equal(small.held, 0) // more than may be kept
})

test('marks for the words: only when drawing, only picture targets', () => {
  const text = '[看](out/a.png) ![圖](b.png) [別](c.js) ![網](http://x/d.png)'
  const marks = JSON.stringify(parse(text, { files: true }))
  assert.deepEqual([...marks.matchAll(/"t":"file","url":"([^"]+)"/g)].map(m => m[1]), ['out/a.png', 'b.png'])
  assert.doesNotMatch(JSON.stringify(parse(text)), /"file"/)
})

test('long and hostile text stays fast', () => {
  const cases = [
    'a.png '.repeat(100000), '`'.repeat(200000) + '.png', ('`a' + '.png ').repeat(40000), '](' .repeat(100000) + '.png',
    '](('.repeat(70000) + '.png', '](<'.repeat(70000) + '.png', ' '.repeat(200000) + 'a.png ' + ' '.repeat(200000),
    `\`${' -'.repeat(100000)}.png\``, '.png'.repeat(100000), '_'.repeat(200000) + '.png', '- '.repeat(100000) + '.png',
    '```\n'.repeat(50000) + '.png', `](${' '.repeat(1000)}a.png "`.repeat(500), '**'.repeat(100000) + '.png',
  ]
  for (const text of cases) {
    const start = performance.now()
    mentioned(text, 'C:\\p')
    const ms = performance.now() - start
    assert.ok(ms < 1000, `${JSON.stringify(text.slice(0, 20))} took ${Math.round(ms)} ms`)
  }
})

test('the addresses: a step and a number, with the key, the session and the epoch', async () => {
  const claude = tempDir(), dir = tempDir(), work = tempDir(), other = tempDir()
  fs.writeFileSync(path.join(work, 'a.png'), PNG)
  fs.writeFileSync(path.join(other, 'only-there.png'), png(2, 2))
  const id = uuid(1), row = (n, o) => ({ uuid: `r${n}`, timestamp: new Date(Date.now() - 60000 + n * 1000).toISOString(), cwd: work, ...o })
  const rows = [
    row(1, { type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: [picture(), { type: 'text', text: '看' }] } }),
    row(2, { type: 'assistant', message: { content: [{ type: 'text', text: '在 a.png 和 gone.png' }] } }),
    row(3, { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'shot1', name: 'Read', input: { file_path: 'x.png' } }] } }),
    row(4, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'shot1', content: [picture()] }] } }),
    // the folder of this reply has moved; the project folder still has the file
    row(5, { type: 'assistant', cwd: other, message: { content: [{ type: 'text', text: 'a.png only-there.png' }] } }),
  ]
  // named after the folder the session began in, as Claude does
  const project = fs.realpathSync.native(work).replace(/[^a-z0-9]/gi, '-')
  rows.forEach(r => { if (r.cwd === work) r.cwd = fs.realpathSync.native(work) })
  writeTranscript(claude, project, id, rows)
  writeMeta(claude, project, id, 'agent-sub1', { description: '甲' })
  fs.writeFileSync(path.join(claude, 'projects', project, id, 'subagents', 'agent-sub1.jsonl'), [row(6, { isSidechain: true, type: 'assistant', message: { content: [{ type: 'tool_use', id: 'shot2', name: 'Read', input: {} }] } }),
    row(7, { isSidechain: true, type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'shot2', content: [picture()] }] } }),
    row(8, { isSidechain: true, type: 'assistant', message: { content: [{ type: 'text', text: 'a.png' }] } })].map(line).join(''))
  const app = createApp({ claudeDir: claude, dir, pollMs: 100, idleMs: 600000, storeOptions: { lookup: async () => new Map() } })
  try {
    const port = await app.listen()
    const get = (url, headers = { 'x-console-key': app.token }) => new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: url, headers, agent: false }, res => {
        const chunks = []
        res.on('data', c => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
      }).on('error', reject)
    })
    // an events stream gives the epoch; it stays open, as the page's does
    const epochOf = url => new Promise((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port, path: url, headers: { 'x-console-key': app.token }, agent: false }, res => {
        let text = ''
        res.on('data', c => {
          text += c
          const m = /"epoch":"([^"]+)"/.exec(text)
          if (m) resolve(m[1])
        })
      }).on('error', reject)
    })
    for (let i = 0; i < 100 && (await get(`/api/session/${id}/steps?before=0&epoch=x`)).status === 404; i++) await new Promise(r => setTimeout(r, 50))
    const epoch = await epochOf(`/api/session/${id}/events`)
    const image = (i, n, e = epoch) => get(`/api/session/${id}/step/${i}/image/${n}?epoch=${e}`)
    const own = await image(0, 0)
    assert.deepEqual([own.status, own.headers['content-type'], own.headers['x-content-type-options']], [200, 'image/png', 'nosniff'])
    assert.deepEqual(own.body, PNG)
    assert.match(own.headers['content-security-policy'], /img-src 'self';/)
    assert.deepEqual((await image(1, 0)).body, PNG)
    assert.equal((await image(1, 1)).status, 404) // not there
    // which are there, without reading them
    assert.deepEqual(JSON.parse((await image(1, 'all')).body), [200, 404])
    assert.equal((await image(1, 'all', 'old')).status, 409)
    assert.equal((await image(99, 'all')).status, 404)
    assert.deepEqual((await image(2, 0)).body, PNG) // the result of the call
    assert.deepEqual((await image(3, 0)).body, PNG)
    assert.deepEqual((await image(3, 1)).body, png(2, 2))
    const detail = JSON.parse((await get(`/api/session/${id}/step/2/detail?epoch=${epoch}`)).body)
    assert.equal(detail.sections.at(-1).images, 1)
    for (const [i, n] of [[0, 1], [1, 2], [2, 9], [99, 0]]) assert.equal((await image(i, n)).status, 404, `${i}/${n}`)
    assert.equal((await image(0, 0, 'old')).status, 409)
    assert.equal((await get(`/api/session/${id}/step/0/image/0?epoch=${epoch}`, {})).status, 403)
    assert.equal((await get(`/api/session/${id}/step/0/image/0?epoch=${epoch}`, { 'x-console-key': app.token, host: 'evil.example' })).status, 403)
    assert.equal((await get(`/api/session/${uuid(9)}/step/0/image/0?epoch=${epoch}`)).status, 404)
    assert.equal((await get(`/api/session/${id}/step/0/image/a.png?epoch=${epoch}`)).status, 404)
    assert.equal((await get(`/api/session/${id}/step/0/image/..%2Fa?epoch=${epoch}`)).status, 403)

    const agent = `/api/session/${id}/agents/sub1`
    const subEpoch = await epochOf(`/api/session/${id}/agents/events?show=sub1`)
    assert.deepEqual((await get(`${agent}/step/0/image/0?epoch=${subEpoch}`)).body, PNG)
    assert.deepEqual((await get(`${agent}/step/1/image/0?epoch=${subEpoch}`)).body, PNG)
    assert.ok([404, 409].includes((await get(`/api/session/${id}/agents/nobody/step/0/image/0?epoch=${subEpoch}`)).status))
    assert.equal((await get(`${agent}/step/0/image/0?epoch=old`)).status, 409)
  } finally {
    app.close()
    for (const d of [claude, dir, work, other]) fs.rmSync(d, { recursive: true, force: true })
  }
})

test('Chinese right after a file name is not part of it', () => {
  assert.deepEqual(findPaths('圖在 images/a.png裡，還有 b.jpg和c').map(p => p.path), ['images/a.png', 'b.jpg'])
  assert.deepEqual(findPaths('看 圖/首頁.png').map(p => p.path), ['圖/首頁.png'])
})

test('the limits hold to the byte, and other ways to write one file are not kept without end', async () => {
  for (const [extra, status] of [[0, 200], [1, 413], [2, 413], [3, 413]]) {
    const body = Buffer.alloc(IMAGE_MAX + extra)
    PNG.copy(body)
    const images = createImages({ search: async () => [body.toString('base64')] })
    assert.equal((await images.load({ tool: `t${extra}` }, 0, { file: 'x' })).status, status, `+${extra}`)
  }
  const { img } = mentioned(Array.from({ length: 300 }, (_, i) => `${'./'.repeat(i)}a.png`).join(' '), 'C:/x')
  assert.equal(img.length, 1)
  assert.ok(img[0].raw.length <= 12)
})
