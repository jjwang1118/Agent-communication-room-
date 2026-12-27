// A made-up session with real files to restore. The files live in a folder of their own under playground/,
// and the server is told not to write anywhere else.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createApp } from '../server/index.mjs'
import { uuid, tempDir, userRow, writeTranscript, line } from './fixture.mjs'

export const PLAYGROUND = fileURLToPath(new URL('../../playground/', import.meta.url))
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
export const playDir = () => {
  fs.mkdirSync(PLAYGROUND, { recursive: true })
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(PLAYGROUND, 'test-')))
  // git stops here, so a test project is a folder without git even though this program's own folder uses it
  fs.writeFileSync(path.join(dir, '.git'), 'not a repository')
  return dir
}

// A program that still stands in a folder (git, the virus scanner) can hold it for a moment: try until it is gone.
export async function remove(dir) {
  for (let tries = 0; tries < 50; tries++) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
    if (!fs.existsSync(dir)) return
    await sleep(100)
  }
  throw new Error(`left behind: ${dir}`)
}

export async function world({ controlOptions = {}, gitOptions = {}, editRoot, session = 1 } = {}) {
  const play = playDir(), claude = tempDir(), data = tempDir()
  const root = path.join(play, 'project'), outside = path.join(play, 'outside'), id = uuid(session)
  fs.mkdirSync(root)
  fs.mkdirSync(outside)
  let clock = Date.now() - 3600000, n = 0
  const stamp = () => new Date(clock += 1000).toISOString()
  const main = writeTranscript(claude, 'p', id, [userRow('整理報表', { cwd: root, timestamp: stamp(), origin: { kind: 'human' } })])

  const full = name => path.resolve(root, name)
  const put = (name, content) => {
    fs.mkdirSync(path.dirname(full(name)), { recursive: true })
    fs.writeFileSync(full(name), content)
  }
  const get = name => { try { return fs.readFileSync(full(name)) } catch { return null } }
  const result = (toolUseResult, extra = {}) => ({ type: 'user', uuid: `r${++n}`, cwd: root, timestamp: stamp(),
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${n}`, content: 'ok' }] }, toolUseResult, ...extra })
  const append = (row, file = main) => fs.appendFileSync(file, line(row))
  const edit = (name, old, next, original = null, more = {}) => result({ filePath: full(name), oldString: old, newString: next, originalFile: original, structuredPatch: [], replaceAll: false, ...more })
  const write = (name, content, original = null, type = original === null ? 'create' : 'update') =>
    result({ type, filePath: full(name), content, originalFile: original, structuredPatch: [] })
  const bash = files => result({ stdout: '', bashEditDiff: { files } })
  const backup = (entries, time = new Date(clock + 500).toISOString()) => {
    const tracked = {}
    for (const [name, content, version = 1] of entries) {
      let backupFileName = null
      if (content !== null) {
        backupFileName = `${++n}abc@v${version}`
        const folder = path.join(claude, 'file-history', id)
        fs.mkdirSync(folder, { recursive: true })
        if (content !== undefined) fs.writeFileSync(path.join(folder, backupFileName), content) // undefined: cleared away
      }
      tracked[name] = { backupFileName, version, backupTime: time }
    }
    append({ type: 'file-history-snapshot', messageId: 'm', snapshot: { messageId: 'm', trackedFileBackups: tracked, timestamp: time }, isSnapshotUpdate: false })
  }
  const agent = (agentId, description, rows) => {
    const folder = path.join(claude, 'projects', 'p', id, 'subagents')
    fs.mkdirSync(folder, { recursive: true })
    fs.writeFileSync(path.join(folder, `agent-${agentId}.meta.json`), JSON.stringify({ description, toolUseId: `call-${agentId}` }))
    fs.writeFileSync(path.join(folder, `agent-${agentId}.jsonl`), rows.map(r => line({ ...r, isSidechain: true, agentId })).join(''))
  }

  const start = () => createApp({ claudeDir: claude, dir: data, pollMs: 100, idleMs: 60000, editRoot: editRoot === undefined ? play : editRoot,
    storeOptions: { lookup: async () => new Map() }, controlOptions, gitOptions })
  let app = start(), port = await app.listen()
  await sleep(250)
  async function restart() {
    app.close()
    app = start()
    port = await app.listen()
    await sleep(250)
  }

  const url = p => `http://127.0.0.1:${port}${p}`
  const headers = () => ({ 'x-console-key': app.token, origin: url('') })
  const post = async (p, body, more = {}) => {
    const res = await fetch(url(p), { method: 'POST', body: JSON.stringify(body), headers: { ...headers(), ...more } })
    return { status: res.status, ...await res.json().catch(() => ({})) }
  }
  // the list as a window that is looking at the session receives it
  async function list(of = id) {
    const abort = new AbortController()
    const res = await fetch(url('/api/events'), { headers: headers(), signal: abort.signal })
    let text = '', conn = ''
    try {
      for await (const chunk of res.body) {
        text += Buffer.from(chunk).toString()
        if (!conn && (conn = /event: hello\ndata: (\S+)/.exec(text)?.[1] ?? '')) await post('/api/watch', { conn, id: of })
        const found = /event: files\ndata: (.*)\n\n/.exec(text)
        if (found) return JSON.parse(found[1])
      }
    } finally {
      abort.abort()
    }
  }
  const items = async () => {
    const got = await list()
    assert.ok(got.list, 'the list could be read')
    return Object.fromEntries(got.list.map(i => [i.path, i]))
  }
  const item = async name => (await items())[name]
  const act = (what, one, more) => post(`/api/files/${what}`, { session: id, file: one.id, seen: one.seen }, more)
  const diff = async one => (await fetch(url(`/api/files/diff?session=${id}&file=${one.id}`), { headers: headers() })).json()

  async function end() {
    app.close()
    await sleep(100)
    // only the folders made here; links in them are removed, never followed
    for (const d of [play, claude, data]) await remove(d)
  }
  return { get app() { return app }, restart, play, claude, data, root, outside, id, main, full, put, get, result, append, edit, write, bash, backup, agent, stamp, post, list, items, item, act, diff, url, headers, end }
}
