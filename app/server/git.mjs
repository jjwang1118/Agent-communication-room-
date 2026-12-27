// Git data for the Git block (read only). The page names a session or project; the folder is looked up here.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { folderKey } from './sessions.mjs'

const BRANCH_MAX = 200, CHANGE_MAX = 50, FILE_MAX = 100, PAGE = 50, LINE_MAX = 2000, UNTRACKED_MAX = 1024 * 1024
const HEX = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
// nothing in a project's own settings may turn looking into running or writing
const SAFE = ['--no-optional-locks', ...['core.fsmonitor=false', 'core.quotepath=false', 'log.showSignature=false', 'color.ui=false',
  'diff.autoRefreshIndex=false', 'diff.suppressBlankEmpty=false', 'diff.renames=true', 'status.renames=true'].flatMap(c => ['-c', c])]
const PLAIN = ['--no-ext-diff', '--no-textconv', '--no-color']
const PATCH = [...PLAIN, '-M', '-U3', '--inter-hunk-context=0', '--submodule=short']
const MESSAGE = { 404: '找不到這筆資料', 503: '讀不到最新的狀態，稍後再試' }

class Problem extends Error {
  constructor(state) { super(state); this.state = state }
}
const notFound = () => new Problem('unknown')

const searchPath = env => String(env.PATH ?? env.Path ?? '').split(path.delimiter)
  .map(p => p.replace(/^"|"$/g, '')).filter(p => p && path.isAbsolute(p))

export function findGit(env = process.env, exists = fs.existsSync) {
  const name = process.platform === 'win32' ? 'git.exe' : 'git'
  return searchPath(env).map(folder => path.join(folder, name)).find(file => exists(file)) ?? null
}

// the environment git runs in: nothing inherited can point it elsewhere
export function gitEnv(env) {
  const out = {}
  for (const [name, value] of Object.entries(env)) {
    if (/^path$/i.test(name) || (/^git_/i.test(name) && !/^git_(config_global|config_system|config_nosystem|exec_path)$/i.test(name))) continue
    out[name] = value
  }
  return { ...out, PATH: searchPath(env).join(path.delimiter), GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_PAGER: 'cat', GIT_LITERAL_PATHSPECS: '1', LC_ALL: 'C' }
}

function killTree(child) {
  if (process.platform !== 'win32' || !child.pid) return child.kill('SIGKILL')
  const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
  spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill())
}

export function runProcess(command, args, { cwd, env, timeoutMs, maxBytes }) {
  return new Promise(resolve => {
    const out = [], result = { code: null, timedOut: false, over: false, stderr: '' }
    let size = 0, child
    const done = code => {
      clearTimeout(timer)
      resolve({ ...result, code, stdout: Buffer.concat(out) })
    }
    try { child = spawn(command, args, { cwd, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }) }
    catch { return resolve({ ...result, stdout: Buffer.alloc(0) }) }
    const timer = setTimeout(() => { result.timedOut = true; killTree(child) }, timeoutMs)
    child.stdout.on('data', chunk => {
      if (result.over) return
      out.push(chunk.subarray(0, maxBytes - size))
      size += chunk.length
      if (size > maxBytes) { result.over = true; killTree(child) }
    })
    child.stderr.on('data', chunk => { if (result.stderr.length < 4000) result.stderr += chunk })
    child.on('error', () => done(null))
    child.on('close', done)
  })
}

export function parseStatus(text) {
  const head = {}, entries = []
  const parts = text.split('\0')
  const fields = (line, n) => {
    const all = line.split(' ')
    return [...all.slice(0, n), all.slice(n).join(' ')]
  }
  for (let i = 0; i < parts.length; i++) {
    const line = parts[i]
    if (line.startsWith('# branch.')) {
      const space = line.indexOf(' ', 9)
      head[line.slice(9, space)] = line.slice(space + 1)
    } else if (line[0] === '1') {
      const [, xy, sub, mh, mi, mw, , , file] = fields(line, 8)
      entries.push({ x: xy[0], y: xy[1], sub: sub[0] === 'S' || [mh, mi, mw].includes('160000'), path: file })
    } else if (line[0] === '2') {
      const [, xy, sub, , , , , , , file] = fields(line, 9)
      entries.push({ x: xy[0], y: xy[1], sub: sub[0] === 'S', path: file, from: parts[++i] })
    } else if (line[0] === 'u') {
      const [, , sub, , , , , , , , file] = fields(line, 10)
      entries.push({ conflict: true, sub: sub[0] === 'S', path: file })
    } else if (line[0] === '?') entries.push({ untracked: true, path: line.slice(2) })
  }
  return { head, entries }
}

// conflicts first, then what the next commit holds, then the rest
export function changeRows(entries) {
  const row = (group, status, e, from) => ({ group, status, path: e.path, ...(from && { from }) })
  const origin = (letter, e) => letter === 'R' || letter === 'C' ? e.from : undefined
  return [
    ...entries.filter(e => e.conflict).map(e => row('conflict', 'U', e)),
    ...entries.filter(e => e.x && e.x !== '.').map(e => row('staged', e.x, e, origin(e.x, e))),
    ...entries.filter(e => e.y && e.y !== '.' || e.untracked).map(e => row('unstaged', e.untracked ? '?' : e.y, e, origin(e.y, e))),
  ]
}

// the hunks of a patch; the part for a moved file wins over what else its two names matched
export function parsePatch(text) {
  const sections = []
  let section, hunk
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --')) { sections.push(section = { hunks: [], moved: false, binary: false }); hunk = null; continue }
    if (!section) continue
    const head = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line)
    if (head) section.hunks.push(hunk = { at: Number(head[2]) || Number(head[1]), lines: [] })
    else if (hunk) { if (line[0] === ' ' || line[0] === '+' || line[0] === '-') hunk.lines.push(line.replace(/\r$/, '')) }
    else if (line.startsWith('similarity index ')) section.moved = true
    else if (line.startsWith('Binary files ')) section.binary = true
  }
  const picked = sections.some(s => s.moved) ? sections.filter(s => s.moved) : sections
  return { hunks: picked.flatMap(s => s.hunks), binary: picked.some(s => s.binary) }
}

// totals over everything, then at most LINE_MAX lines are kept
function finish(info, parts, cut = false) {
  let added = 0, removed = 0, room = LINE_MAX, over = cut
  for (const part of parts) {
    const hunks = []
    for (const { at, lines } of part.hunks ?? []) {
      for (const line of lines) { if (line[0] === '+') added++; else if (line[0] === '-') removed++ }
      if (lines.length > room) over = true
      if (room > 0) hunks.push({ at, lines: lines.slice(0, room) })
      room -= lines.length
    }
    part.hunks = hunks
  }
  return { ...info, added, removed, parts, over }
}

// --raw and --numstat together, both NUL separated
export function parseTree(text) {
  const parts = text.split('\0'), files = [], byPath = new Map()
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]
    if (part[0] === ':') {
      const [oldMode, mode, , , letter] = part.slice(1).split(' ')
      const file = { status: letter[0], path: parts[++i], submodule: oldMode === '160000' || mode === '160000' }
      if (file.status === 'R' || file.status === 'C') Object.assign(file, { from: file.path, path: parts[++i] })
      files.push(file)
      byPath.set(file.path, file)
      continue
    }
    const count = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(part)
    if (!count) continue
    let name = count[3]
    if (!name) { i += 2; name = parts[i] }
    const file = byPath.get(name)
    if (file) Object.assign(file, count[1] === '-' ? { binary: true } : { add: Number(count[1]), del: Number(count[2]) })
  }
  return files
}

// An ordinary file reached without any shortcut, or null.
async function within(top, relative) {
  const full = path.join(top, relative)
  try {
    const expected = path.join(await fsp.realpath(top), relative), real = await fsp.realpath(full)
    const fold = p => process.platform === 'win32' ? p.toLowerCase() : p
    return fold(real) === fold(expected) ? full : null
  } catch { return null }
}

async function untracked(top, relative) {
  const full = await within(top, relative)
  if (!full || !(await fsp.lstat(full)).isFile()) return { note: 'link', parts: [] }
  const handle = await fsp.open(full, 'r')
  try {
    const buffer = Buffer.alloc(UNTRACKED_MAX + 1)
    let size = 0
    for (let read; size < buffer.length && (read = (await handle.read(buffer, size, buffer.length - size, size)).bytesRead);) size += read
    const data = buffer.subarray(0, Math.min(size, UNTRACKED_MAX))
    if (data.subarray(0, 8000).includes(0)) return { note: 'binary', parts: [] }
    const lines = data.toString('utf8').split('\n')
    if (lines.at(-1) === '') lines.pop()
    return { cut: size > UNTRACKED_MAX, parts: [{ hunks: lines.length ? [{ at: 1, lines: lines.map(l => '+' + l.replace(/\r$/, '')) }] : [] }] }
  } finally {
    await handle.close()
  }
}

export function createGit({ resolve, env = process.env, run = runProcess, send = () => {}, intervalMs = 3000, timeoutMs = 10000, maxBytes = 8 * 1024 * 1024 }) {
  const running = new Map() // folder key -> the overview being read
  const due = new Map() // folder key -> not before this time (large projects)
  const watching = new Map() // window -> { of, sent }
  let timer = null

  async function git(cwd, args, { allow = false } = {}) {
    const exe = findGit(env)
    if (!exe) throw new Problem('nogit')
    const result = await run(exe, [...SAFE, ...args], { cwd, env: gitEnv(env), timeoutMs, maxBytes })
    if (result.timedOut) throw new Problem('error')
    if (result.code !== 0 && !result.over && !allow) {
      if (/detected dubious ownership/.test(result.stderr)) throw new Problem('owner')
      if (/not a git repository|must be run in a work tree/.test(result.stderr)) throw new Problem('notgit')
      throw new Problem('error')
    }
    return { text: result.stdout.toString('utf8'), ok: result.code === 0, over: result.over }
  }

  async function repository(folder) {
    // a session on another machine has a folder that does not exist here
    if (process.platform === 'win32' && folder.startsWith('/')) throw new Problem('missing')
    if (!await fsp.stat(folder).then(s => s.isDirectory(), () => false)) throw new Problem('missing')
    const [top, dir] = (await git(folder, ['rev-parse', '--show-toplevel', '--absolute-git-dir'])).text.split('\n')
    if (!top || !dir) throw new Problem('notgit')
    return { top: path.resolve(top), dir: path.resolve(dir) }
  }

  const status = async top => {
    const out = await git(top, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=normal'])
    // a cut-off list ends at its last whole entry
    const whole = out.over ? out.text.slice(0, out.text.lastIndexOf('\0') + 1) : out.text
    return { ...parseStatus(whole), partial: out.over }
  }

  async function branchList(top) {
    const out = await git(top, ['for-each-ref', '--sort=-committerdate', '--format=%(refname)%00%(committerdate:unix)%00%(objectname)%00', 'refs/heads'])
    const parts = out.text.split('\0'), found = []
    for (let i = 0; i + 2 < parts.length; i += 3) {
      found.push({ name: parts[i].replace(/^\n?refs\/heads\//, ''), time: Number(parts[i + 1]) * 1000, tip: parts[i + 2] })
    }
    return found
  }

  const doing = dir => [['MERGE_HEAD', '合併'], ['rebase-merge', 'rebase '], ['rebase-apply', 'rebase '], ['CHERRY_PICK_HEAD', 'cherry-pick '],
    ['REVERT_HEAD', 'revert '], ['BISECT_LOG', 'bisect ']].find(([name]) => fs.existsSync(path.join(dir, name)))?.[1] ?? null

  async function readOverview(folder) {
    try {
      const { top, dir } = await repository(folder)
      const { head, entries, partial } = await status(top)
      const branches = await branchList(top)
      const branch = head.head === '(detached)' ? null : head.head, unborn = head.oid === '(initial)'
      const ab = /^\+(\d+) -(\d+)$/.exec(head.ab ?? '')
      const current = branches.find(b => b.name === branch) ?? (branch ? { name: branch, time: null, tip: null } : null)
      const listed = [...(current ? [current] : []), ...branches.filter(b => b !== current)].slice(0, BRANCH_MAX)
      const rows = changeRows(entries)
      return {
        state: 'ok', branch, unborn, oid: unborn ? null : head.oid?.slice(0, 7),
        upstream: !head.upstream ? null : ab ? { ahead: Number(ab[1]), behind: Number(ab[2]) } : { gone: true },
        doing: doing(dir), changes: rows.slice(0, CHANGE_MAX), more: Math.max(0, rows.length - CHANGE_MAX), files: new Set(entries.map(e => e.path)).size, partial,
        branches: listed,
      }
    } catch (error) {
      return { state: error instanceof Problem ? error.state : 'error' }
    }
  }

  // one read per folder at a time, shared by every window
  function overview(folder) {
    const key = folderKey(folder)
    let reading = running.get(key)
    if (!reading) {
      const started = Date.now()
      running.set(key, reading = readOverview(folder).finally(() => {
        running.delete(key)
        const took = Date.now() - started
        due.set(key, took > 1000 ? started + Math.min(60000, took * 10) : 0)
      }))
    }
    return reading
  }

  async function deliver(client) {
    const wanted = watching.get(client)
    const folder = wanted && resolve(wanted.of)
    if (!wanted) return
    const data = folder ? await overview(folder) : { state: 'missing' }
    // the window looks elsewhere by now
    if (watching.get(client) !== wanted) return
    const next = JSON.stringify({ of: wanted.of, ...data })
    if (next === wanted.sent) return
    wanted.sent = next
    send(client, next)
  }

  function tick() {
    // decided for all before the first one starts reading, so that windows on the same folder share it
    const ready = [...watching].filter(([, { of }]) => {
      const folder = resolve(of)
      return !folder || !(running.has(folderKey(folder)) || Date.now() < due.get(folderKey(folder)))
    })
    for (const [client] of ready) deliver(client).catch(() => {})
  }

  function watch(client, of) {
    watching.set(client, { of, sent: '' })
    timer ??= setInterval(tick, intervalMs)
    return deliver(client).catch(() => {})
  }
  function unwatch(client) {
    watching.delete(client)
    if (watching.size) return
    clearInterval(timer)
    timer = null
  }

  async function log(folder, branch, skip) {
    const { top } = await repository(folder)
    const { head } = await status(top)
    const current = head.head === '(detached)' ? '' : head.head
    let ref
    if (branch === '' && current === '') ref = 'HEAD'
    else if ((await branchList(top)).some(b => b.name === branch)) ref = `refs/heads/${branch}`
    else if (branch && branch === current && head.oid === '(initial)') return { commits: [], more: false }
    else throw notFound()
    const out = await git(top, ['log', ...PLAIN, '--encoding=UTF-8', '-z', '--decorate=full', '--decorate-refs=refs/heads/', '--decorate-refs=refs/remotes/', '--decorate-refs=refs/tags/',
      '--format=%H%x00%h%x00%an%x00%ct%x00%P%x00%D%x00%s', `--max-count=${PAGE + 1}`, `--skip=${skip}`, '--end-of-options', ref, '--'])
    const parts = out.text.split('\0'), commits = []
    for (let i = 0; i + 6 < parts.length; i += 7) {
      const [id, short, author, time, parents, refs, subject] = parts.slice(i, i + 7)
      const names = refs.split(', ').map(r => r.replace(/^HEAD -> /, '').replace(/^tag: /, '')).filter(r => r.startsWith('refs/') && !/^refs\/remotes\/[^/]+\/HEAD$/.test(r))
      commits.push({ id, short, author, time: Number(time) * 1000, merge: parents.includes(' '), refs: names.map(r => r.replace(/^refs\/(heads|remotes|tags)\//, '')), subject })
    }
    return { commits: commits.slice(0, PAGE), more: commits.length > PAGE }
  }

  // the commit with this id, its message and the files it changed against its first parent
  async function readCommit(top, id) {
    if (!HEX.test(id)) throw notFound()
    const found = await git(top, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${id}^{commit}`], { allow: true })
    if (!found.ok || found.text.trim() !== id) throw notFound()
    const [parents, body] = (await git(top, ['log', ...PLAIN, '--encoding=UTF-8', '--max-count=1', '--format=%P%x00%B', '--end-of-options', id, '--'])).text.split('\0')
    const parent = parents.split(' ')[0]
    const trees = parent ? [parent, id] : [id]
    const tree = await git(top, ['diff-tree', ...PLAIN, '-r', '-M', '-z', '--root', '--no-commit-id', '--raw', '--numstat', '--end-of-options', ...trees, '--'])
    return { trees, body: body.trimEnd(), files: parseTree(tree.text), partial: tree.over }
  }

  async function commit(folder, id) {
    const { top } = await repository(folder)
    const { body, files, partial } = await readCommit(top, id)
    return { body, files: files.slice(0, FILE_MAX), more: Math.max(0, files.length - FILE_MAX), partial }
  }

  async function commitDiff(top, file, id) {
    const { trees, files } = await readCommit(top, id)
    const found = files.find(f => f.path === file)
    if (!found) throw notFound()
    const info = { status: found.status, path: found.path, from: found.from }
    if (found.submodule) return finish({ ...info, note: 'submodule' }, [])
    const out = await git(top, ['diff-tree', ...PATCH, '-r', '-p', '--root', '--no-commit-id', '--end-of-options', ...trees, '--', ...(found.from ? [found.from] : []), found.path])
    const patch = parsePatch(out.text)
    if (patch.binary) return finish({ ...info, note: 'binary' }, [])
    return finish(info, [{ hunks: patch.hunks }], out.over)
  }

  async function workDiff(top, file) {
    const { entries } = await status(top)
    const found = entries.find(e => e.path === file)
    // a whole new folder is one row and cannot be opened
    if (!found || file.endsWith('/')) throw notFound()
    const letter = found.conflict ? 'U' : found.untracked ? '?' : found.x !== '.' ? found.x : found.y
    const info = { status: letter, path: found.path, from: found.from, uncommitted: true }
    if (found.sub) return finish({ ...info, note: 'submodule' }, [])
    if (found.untracked) {
      const { note, parts, cut } = await untracked(top, file)
      return finish({ ...info, note }, parts, cut)
    }
    // taken out of the next commit, but still in the folder
    if (entries.some(e => e.untracked && e.path === file)) {
      const gone = await git(top, ['diff', ...PATCH, '--cached', '--', found.path]), patch = parsePatch(gone.text)
      const { note, parts, cut } = await untracked(top, file)
      return finish({ ...info, note }, note ? [] : [{ label: '已暫存', hunks: patch.hunks, ...(patch.binary && { binary: true }) }, ...parts.map(p => ({ ...p, label: '未暫存' }))], gone.over || cut)
    }
    // a folder swapped for a shortcut would lead git outside the project
    if (found.conflict || found.y !== 'D' && found.y !== '.') {
      const parent = path.dirname(file)
      if (fs.existsSync(path.join(top, parent)) && !await within(top, parent)) return finish({ ...info, note: 'link' }, [])
    }
    const paths = ['--', ...(found.from ? [found.from] : []), found.path]
    const wanted = found.conflict ? [[null, ['--end-of-options', 'HEAD']]]
      : [found.x !== '.' && ['已暫存', ['--cached']], found.y !== '.' && ['未暫存', []]].filter(Boolean)
    const parts = []
    let cut = false
    for (const [label, extra] of wanted) {
      const out = await git(top, ['diff', ...PATCH, ...extra, ...paths])
      const patch = parsePatch(out.text)
      cut ||= out.over
      parts.push({ label: wanted.length > 1 ? label : null, hunks: patch.hunks, ...(patch.binary && { binary: true }) })
    }
    if (parts.every(p => p.binary)) return finish({ ...info, note: 'binary' }, [])
    return finish(info, parts, cut)
  }

  const diff = async (folder, file, id) => {
    const { top } = await repository(folder)
    return id ? commitDiff(top, file, id) : workDiff(top, file)
  }

  // GET /api/git/<what>: a status code and what to answer
  async function query(what, params) {
    const folder = resolve(params.get('of') ?? '')
    const skip = params.get('skip') || '0'
    try {
      if (!folder || !/^\d{1,7}$/.test(skip)) throw notFound()
      if (what === 'log') return { status: 200, body: await log(folder, params.get('branch') ?? '', Number(skip)) }
      if (what === 'commit') return { status: 200, body: await commit(folder, params.get('id') ?? '') }
      if (what === 'diff') return { status: 200, body: await diff(folder, params.get('path') ?? '', params.get('id') ?? '') }
      throw notFound()
    } catch (error) {
      // nothing from git or about the disk goes into the answer
      const status = error instanceof Problem && ['unknown', 'notgit', 'missing'].includes(error.state) ? 404 : 503
      return { status, body: { error: MESSAGE[status] } }
    }
  }

  // the top of the project a folder is in; null without git
  const top = folder => repository(folder).then(r => r.top, () => null)

  return { top, overview, log, commit, diff, query, watch, unwatch, close: () => { watching.clear(); clearInterval(timer) } }
}
