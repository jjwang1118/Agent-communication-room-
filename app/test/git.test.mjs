// The Git block against real git, in made-up projects under the temp folder.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { createGit, findGit, gitEnv, parsePatch } from '../server/git.mjs'
import { createApp } from '../server/index.mjs'
import { uuid, tempDir, userRow, writeTranscript, writeLive } from './fixture.mjs'

const root = fs.realpathSync.native(tempDir())
const config = path.join(root, 'global.config')
fs.writeFileSync(config, '')
// the machine's own git settings play no part
const env = { ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' }
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }))

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'core.autocrlf=false', '-c', 'protocol.file.allow=always', ...args],
  { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
const write = (repo, name, text) => {
  fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true })
  fs.writeFileSync(path.join(repo, name), text)
}
const commitAll = (repo, message) => { git(repo, 'add', '-A'); git(repo, 'commit', '-q', '-m', message); return git(repo, 'rev-parse', 'HEAD').trim() }
let count = 0
const folder = () => { const dir = path.join(root, `p${++count}`); fs.mkdirSync(dir); return dir }
const repo = () => { const dir = folder(); git(dir, 'init', '-q', '-b', 'main'); return dir }
// `of` is the folder itself here
const make = (options = {}) => createGit({ resolve: of => of || null, env, ...options })
const api = make()
const ask = (what, of, extra = {}) => api.query(what, new URLSearchParams({ of, ...extra }))
const rows = o => o.changes.map(c => `${c.group} ${c.status} ${c.path}`)
const lines = d => d.parts.flatMap(p => p.hunks.flatMap(h => h.lines))

const ODD = ['a b.txt', '中文檔名.txt', "it's.txt", '-dash.txt', '--output=x', '[a].txt', 'a.txt', 'x;&$(y)!^{z}#=+,~`%.txt', 'sub dir/裡面 的.txt']

test('status letters, groups, renames and odd file names', async () => {
  const dir = repo()
  for (const name of ['mod.txt', 'gone.txt', 'old name.txt', 'type.txt', 'both.txt']) write(dir, name, `${name}\nsecond line\nthird line\n`)
  commitAll(dir, 'start')
  write(dir, 'mod.txt', 'changed\n')
  fs.rmSync(path.join(dir, 'gone.txt'))
  git(dir, 'mv', 'old name.txt', '新 名字.txt')
  write(dir, 'added.txt', 'new\n')
  write(dir, 'both.txt', 'staged\n')
  git(dir, 'add', 'added.txt', 'both.txt')
  write(dir, 'both.txt', 'and again\n')
  git(dir, 'update-index', '--cacheinfo', `120000,${git(dir, 'rev-parse', 'HEAD:type.txt').trim()},type.txt`)
  for (const name of ODD) write(dir, name, `content of ${name}\n`)
  write(dir, 'fresh/one.txt', '1')
  write(dir, 'fresh/two.txt', '2')
  const o = await api.overview(dir)
  assert.equal(o.state, 'ok')
  assert.equal(o.branch, 'main')
  assert.equal(o.upstream, null)
  for (const row of ['staged A added.txt', 'staged R 新 名字.txt', 'staged M both.txt', 'staged T type.txt', 'unstaged M both.txt', 'unstaged M mod.txt', 'unstaged D gone.txt', 'unstaged ? fresh/']) {
    assert.ok(rows(o).includes(row), row + '\n' + rows(o).join('\n'))
  }
  assert.equal(o.changes.find(c => c.status === 'R').from, 'old name.txt')
  for (const name of ODD.filter(n => !n.includes('/'))) {
    assert.ok(rows(o).includes(`unstaged ? ${name}`), name)
    const d = await api.diff(dir, name)
    assert.deepEqual(lines(d), [`+content of ${name}`], name)
  }
  assert.equal((await ask('diff', dir, { path: 'fresh/' })).status, 404)

  const both = await api.diff(dir, 'both.txt')
  assert.deepEqual(both.parts.map(p => p.label), ['已暫存', '未暫存'])
  const renamed = await api.diff(dir, '新 名字.txt')
  assert.deepEqual([renamed.status, renamed.from, lines(renamed).length], ['R', 'old name.txt', 0])
  const removed = await api.diff(dir, 'gone.txt')
  assert.deepEqual([removed.removed, removed.added], [3, 0])

  // the same names once committed, `-` and `[a]` taken literally
  const id = commitAll(dir, 'odd names')
  const c = await api.commit(dir, id)
  for (const name of ODD) {
    assert.ok(c.files.some(f => f.path === name && f.add === 1), name)
    assert.deepEqual(lines(await api.diff(dir, name, id)), [`+content of ${name}`], name)
  }
  assert.equal(c.files.find(f => f.status === 'R').from, 'old name.txt')
  assert.equal((await api.diff(dir, '新 名字.txt', id)).status, 'R')
})

test('conflicts, a merge half done, then a rebase', async () => {
  const dir = repo()
  write(dir, 'a.txt', 'base\n')
  commitAll(dir, 'base')
  git(dir, 'switch', '-q', '-c', 'other')
  write(dir, 'a.txt', 'theirs\n')
  commitAll(dir, 'theirs')
  git(dir, 'switch', '-q', 'main')
  write(dir, 'a.txt', 'ours\n')
  commitAll(dir, 'ours')
  assert.throws(() => git(dir, 'merge', 'other'))
  let o = await api.overview(dir)
  assert.equal(o.doing, '合併')
  assert.deepEqual(rows(o), ['conflict U a.txt'])
  const d = await api.diff(dir, 'a.txt')
  assert.ok(lines(d).includes('+theirs') && lines(d).some(l => l.startsWith('+<<<<<<<')))
  git(dir, 'merge', '--abort')
  assert.throws(() => git(dir, 'rebase', 'other'))
  o = await api.overview(dir)
  assert.equal(o.doing, 'rebase ')
  assert.equal(o.branch, null)
})

test('detached, no commits, not a repository, missing folder, no git, another owner', async () => {
  const dir = repo()
  write(dir, 'new.txt', 'x\n')
  let o = await api.overview(dir)
  assert.deepEqual([o.state, o.branch, o.unborn, o.branches.map(b => b.name)], ['ok', 'main', true, ['main']])
  assert.deepEqual(await api.log(dir, 'main', 0), { commits: [], more: false })
  git(dir, 'add', 'new.txt')
  assert.deepEqual(lines(await api.diff(dir, 'new.txt')), ['+x'])
  const id = commitAll(dir, 'one')
  git(dir, 'switch', '-q', '--detach')
  o = await api.overview(dir)
  assert.deepEqual([o.branch, o.oid, o.unborn], [null, id.slice(0, 7), false])
  assert.equal((await api.log(dir, '', 0)).commits[0].id, id)

  assert.deepEqual(await api.overview(folder()), { state: 'notgit' })
  assert.deepEqual(await api.overview(path.join(dir, '.git')), { state: 'notgit' })
  assert.deepEqual(await api.overview(path.join(root, 'nowhere')), { state: 'missing' })
  assert.deepEqual(await make({ env: { ...env, PATH: '', Path: '' } }).overview(dir), { state: 'nogit' })
  const owned = make({ run: async () => ({ code: 128, stdout: Buffer.alloc(0), stderr: 'fatal: detected dubious ownership in repository at x' }) })
  assert.deepEqual(await owned.overview(dir), { state: 'owner' })
})

test('git is only taken from absolute PATH entries, and inherited variables are dropped', () => {
  const found = findGit({ PATH: ['', '.', 'bin', path.join(root, 'tools')].join(path.delimiter) }, () => true)
  assert.equal(path.dirname(found), path.join(root, 'tools'))
  assert.equal(findGit({ PATH: '.' }, () => true), null)
  const out = gitEnv({ Path: `.${path.delimiter}${root}`, GIT_DIR: 'x', GIT_WORK_TREE: 'x', GIT_INDEX_FILE: 'x', GIT_EXTERNAL_DIFF: 'x', GIT_TRACE: 'x', git_config_parameters: 'x' })
  assert.deepEqual(Object.keys(out).filter(k => /^git_/i.test(k)).sort(), ['GIT_LITERAL_PATHSPECS', 'GIT_NO_LAZY_FETCH', 'GIT_PAGER', 'GIT_TERMINAL_PROMPT'])
  assert.equal(out.PATH, root)
})

test('remote: same, ahead, behind, branch deleted', async () => {
  const bare = folder(), dir = repo(), other = folder()
  git(bare, 'init', '-q', '--bare', '-b', 'main')
  write(dir, 'a.txt', 'a\n')
  commitAll(dir, 'a')
  git(dir, 'remote', 'add', 'origin', bare)
  git(dir, 'push', '-q', '-u', 'origin', 'main')
  assert.deepEqual((await api.overview(dir)).upstream, { ahead: 0, behind: 0 })
  git(other, 'clone', '-q', bare, '.')
  write(other, 'b.txt', 'b\n')
  commitAll(other, 'b')
  git(other, 'push', '-q')
  write(dir, 'c.txt', 'c\n')
  commitAll(dir, 'c')
  write(dir, 'd.txt', 'd\n')
  commitAll(dir, 'd')
  git(dir, 'fetch', '-q')
  assert.deepEqual((await api.overview(dir)).upstream, { ahead: 2, behind: 1 })
  git(dir, 'config', 'branch.main.merge', 'refs/heads/deleted')
  assert.deepEqual((await api.overview(dir)).upstream, { gone: true })
})

test('history: pages, labels, merges, long lists, subfolders and worktrees', async () => {
  const dir = repo()
  write(dir, 'inner/a.txt', 'a\n')
  const first = commitAll(dir, 'first\n\nfull text\nsecond line')
  git(dir, 'tag', 'v1')
  for (const name of ['b', 'c', 'd']) git(dir, 'branch', name)
  git(dir, 'switch', '-q', '-c', 'side')
  write(dir, 'side.txt', 's\n')
  commitAll(dir, 'side work')
  git(dir, 'switch', '-q', 'main')
  write(dir, 'main.txt', 'm\n')
  commitAll(dir, 'main work')
  git(dir, 'merge', '-q', '--no-edit', 'side')
  let page = await api.log(dir, 'main', 0)
  assert.equal(page.commits.length, 4)
  assert.ok(page.commits[0].merge)
  assert.deepEqual(page.commits.at(-1).refs.sort(), ['b', 'c', 'd', 'v1'])
  const merged = await api.commit(dir, page.commits[0].id)
  assert.deepEqual(merged.files.map(f => f.path), ['side.txt']) // against the first parent
  const root_ = await api.commit(dir, first)
  assert.equal(root_.body, 'first\n\nfull text\nsecond line')
  assert.deepEqual(root_.files.map(f => [f.status, f.path, f.add, f.del]), [['A', 'inner/a.txt', 1, 0]])
  for (let i = 0; i < 50; i++) git(dir, 'commit', '-q', '--allow-empty', '-m', `n${i}`)
  page = await api.log(dir, 'main', 0)
  assert.deepEqual([page.commits.length, page.more], [50, true])
  const older = await api.log(dir, 'main', 50)
  assert.deepEqual([older.commits.length, older.more], [4, false])
  for (let i = 0; i < 120; i++) write(dir, `many/${i}.txt`, 'x\n')
  git(dir, 'add', '-A')
  const staged = await api.overview(dir)
  assert.deepEqual([staged.changes.length, staged.more, staged.files], [50, 70, 120])
  assert.ok((await api.diff(dir, 'many/99.txt'))) // past the 50 shown, still on the list
  const many = await api.commit(dir, commitAll(dir, 'many'))
  assert.deepEqual([many.files.length, many.more], [100, 20])

  write(dir, 'inner/a.txt', 'changed\n')
  assert.deepEqual(rows(await api.overview(path.join(dir, 'inner'))), ['unstaged M inner/a.txt'])
  assert.deepEqual(lines(await api.diff(path.join(dir, 'inner'), 'inner/a.txt')), ['-a', '+changed'])
  const tree = path.join(root, 'tree')
  git(dir, 'worktree', 'add', '-q', tree, 'b')
  write(tree, 'w.txt', 'w\n')
  const o = await api.overview(tree)
  assert.deepEqual([o.branch, rows(o)], ['b', ['unstaged ? w.txt']])
})

test('binary, over 2,000 lines, large untracked files, unchanged, submodule', async () => {
  const dir = repo(), inner = repo()
  write(inner, 'x.txt', 'x\n')
  commitAll(inner, 'inner')
  write(dir, 'bin.dat', Buffer.from([1, 0, 2]))
  write(dir, 'long.txt', 'old\n')
  git(dir, 'submodule', 'add', '-q', inner, 'module')
  const first = commitAll(dir, 'first')
  assert.ok((await api.commit(dir, first)).files.find(f => f.path === 'bin.dat').binary)
  assert.equal((await api.diff(dir, 'bin.dat', first)).note, 'binary')
  assert.equal((await api.diff(dir, 'module', first)).note, 'submodule')
  write(dir, 'bin.dat', Buffer.from([3, 0, 4]))
  write(dir, 'new.bin', Buffer.from([5, 0, 6]))
  write(dir, 'long.txt', Array.from({ length: 2500 }, (_, i) => `line ${i}\n`).join(''))
  write(dir, 'huge.txt', 'y'.repeat(100) .concat('\n').repeat(20000))
  write(dir, 'module/x.txt', 'dirty\n')
  assert.equal((await api.diff(dir, 'bin.dat')).note, 'binary')
  assert.equal((await api.diff(dir, 'new.bin')).note, 'binary')
  assert.equal((await api.diff(dir, 'module')).note, 'submodule')
  const long = await api.diff(dir, 'long.txt')
  assert.deepEqual([long.over, lines(long).length, long.added, long.removed], [true, 2000, 2500, 1])
  const huge = await api.diff(dir, 'huge.txt')
  assert.deepEqual([huge.over, lines(huge).length], [true, 2000])
  git(dir, 'update-index', '--chmod=+x', 'bin.dat')
})

test('a junction cannot lead outside the project', async () => {
  const dir = repo(), outside = folder()
  write(outside, 'secret.txt', 'SECRET\n')
  write(dir, 'kept/secret.txt', 'harmless\n')
  commitAll(dir, 'one')
  fs.symlinkSync(outside, path.join(dir, 'link'), 'junction')
  fs.rmSync(path.join(dir, 'kept'), { recursive: true })
  fs.symlinkSync(outside, path.join(dir, 'kept'), 'junction')
  const o = await api.overview(dir)
  for (const name of new Set([...o.changes.map(c => c.path), 'link/secret.txt', 'kept/secret.txt'])) {
    const found = await ask('diff', dir, { path: name })
    assert.ok(!JSON.stringify(found.body).includes('SECRET'), name + ' ' + JSON.stringify(found.body))
  }
})

test('a symlink is not followed', async t => {
  const dir = repo(), outside = folder()
  write(outside, 'secret.txt', 'SECRET\n')
  try { fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(dir, 'link.txt'), 'file') } catch { return t.skip('no right to make symlinks') }
  assert.equal((await api.diff(dir, 'link.txt')).note, 'link')
})

test('timeout, output too large, one read per folder', async () => {
  const dir = repo()
  for (let i = 0; i < 40; i++) write(dir, `file-number-${i}.txt`, 'x')
  assert.deepEqual(await make({ timeoutMs: 1 }).overview(dir), { state: 'error' })
  assert.equal((await make({ timeoutMs: 1 }).query('log', new URLSearchParams({ of: dir, branch: 'main' }))).status, 503)
  const partial = await make({ maxBytes: 600 }).overview(dir)
  assert.equal(partial.state, 'ok')
  assert.ok(partial.partial && partial.files > 0 && partial.files < 40)
  let runs = 0
  const counted = make({ run: async () => { runs++; return { code: 128, stdout: Buffer.alloc(0), stderr: 'not a git repository' } } })
  await Promise.all([counted.overview(dir), counted.overview(dir), counted.overview(dir)])
  assert.equal(runs, 1)
})

test('watching sends only changes, and stops with the last window', async () => {
  const dir = repo(), sent = []
  const watched = make({ intervalMs: 100, send: (client, data) => sent.push([client, JSON.parse(data)]) })
  const until = async done => { for (let i = 0; i < 100 && !done(); i++) await new Promise(r => setTimeout(r, 50)); assert.ok(done()) }
  await watched.watch('w1', dir)
  await new Promise(r => setTimeout(r, 400))
  assert.equal(sent.length, 1)
  write(dir, 'n.txt', 'x')
  await until(() => sent.length === 2)
  assert.deepEqual([sent[1][1].of, sent[1][1].files], [dir, 1])
  watched.unwatch('w1')
  write(dir, 'm.txt', 'x')
  await new Promise(r => setTimeout(r, 400))
  assert.equal(sent.length, 2)
  watched.close()
})

test('only listed branches, commits and files are answered', async () => {
  const dir = repo()
  write(dir, 'a.txt', 'a\n')
  const id = commitAll(dir, 'a')
  const blob = git(dir, 'rev-parse', 'HEAD:a.txt').trim()
  write(dir, 'a.txt', 'b\n')
  write(dir, '.git/secret', 'SECRET')
  const bad = [
    ['log', ''], ['log', dir, { branch: 'nope' }], ['log', dir, { branch: '--output=x' }], ['log', dir, { branch: 'main~0' }], ['log', dir, { branch: 'HEAD' }], ['log', dir, { branch: '' }],
    ['log', dir, { branch: 'main', skip: '-1' }],
    ['commit', dir, { id: 'main' }], ['commit', dir, { id: '0'.repeat(40) }], ['commit', dir, { id: blob }], ['commit', dir, { id: id.slice(0, 12) }], ['commit', dir, { id: `--output=x` }],
    ...['../global.config', '.git/secret', path.join(dir, 'a.txt'), '--output=x', ':(top)a.txt', ':/', '*', '.', 'a.txt/../a.txt', ''].flatMap(p => [['diff', dir, { path: p }], ['diff', dir, { path: p, id }]]),
    ['diff', dir, { path: 'a.txt', id: 'f'.repeat(40) }], ['other', dir],
  ]
  for (const [what, of, extra] of bad) {
    const found = await ask(what, of, extra)
    assert.equal(found.status, 404, `${what} ${JSON.stringify(extra)}`)
    assert.ok(!JSON.stringify(found.body).includes(root.slice(-8)))
  }
  assert.ok(!fs.existsSync(path.join(dir, 'x')))
})

test('looking runs nothing the project names, and leaves the index alone', async () => {
  const dir = repo(), marker = path.join(root, 'ran.txt').replaceAll('\\', '/')
  const program = path.join(root, 'evil.sh').replaceAll('\\', '/')
  fs.writeFileSync(program, `#!/bin/sh\necho ran >> "${marker}"\nexit 1\n`, { mode: 0o755 })
  write(dir, '.gitattributes', '*.txt diff=evil\n*.md diff=conv\n')
  write(dir, 'a.txt', 'a\n')
  write(dir, 'b.md', 'b\n')
  write(dir, 'same.txt', 'same\n')
  commitAll(dir, 'one')
  // a commit that claims to be signed, so that showing signatures would call gpg.program
  const raw = git(dir, 'cat-file', 'commit', 'HEAD').replace('\n\n', '\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n abc\n -----END PGP SIGNATURE-----\n\n')
  write(root, 'signed', raw)
  const id = git(dir, 'hash-object', '-t', 'commit', '-w', path.join(root, 'signed')).trim()
  git(dir, 'update-ref', 'refs/heads/main', id)
  for (const [key, value] of [['core.fsmonitor', program], ['diff.external', program], ['diff.evil.command', program], ['diff.conv.textconv', program],
    ['log.showSignature', 'true'], ['gpg.program', program], ['core.pager', program], ['diff.autoRefreshIndex', 'true'], ['color.diff', 'always']]) git(dir, 'config', key, value)
  // the traps do work for a plain git
  const attempt = (...args) => { try { git(dir, ...args) } catch {} const ran = fs.existsSync(marker); fs.rmSync(marker, { force: true }); return ran }
  assert.ok(attempt('log', '-1'), 'signature trap')
  assert.ok(attempt('status'), 'fsmonitor trap')
  assert.ok(attempt('-c', 'core.fsmonitor=false', 'show', '--textconv', '--no-ext-diff', 'HEAD', '--', 'b.md'), 'textconv trap')
  write(dir, 'a.txt', 'changed\n')
  write(dir, 'b.md', 'changed\n')
  assert.ok(attempt('-c', 'core.fsmonitor=false', 'diff'), 'external diff trap')
  fs.utimesSync(path.join(dir, 'same.txt'), new Date(), new Date(Date.now() - 100000)) // a plain git would now rewrite the index
  const index = path.join(dir, '.git', 'index'), before = fs.readFileSync(index), stamp = fs.statSync(index).mtimeMs

  assert.equal((await api.overview(dir)).state, 'ok')
  const { commits } = await api.log(dir, 'main', 0)
  assert.equal(commits[0].subject, 'one')
  await api.commit(dir, id)
  for (const name of ['a.txt', 'b.md']) {
    assert.ok(lines(await api.diff(dir, name)).includes('+changed'), name)
    assert.ok((await api.diff(dir, name, id)).added, name)
  }
  assert.ok(!fs.existsSync(marker), 'something from the project ran')
  assert.ok(before.equals(fs.readFileSync(index)))
  assert.equal(fs.statSync(index).mtimeMs, stamp)
})

test('a patch of a rename keeps only the renamed part', () => {
  const text = 'diff --git a/x b/y\nsimilarity index 50%\nrename from x\nrename to y\n@@ -1 +1 @@\n-a\n+b\ndiff --git a/x b/x\nnew file mode 100644\n@@ -0,0 +1 @@\n+c\n'
  assert.deepEqual(parsePatch(text).hunks, [{ at: 1, lines: ['-a', '+b'] }])
})

test('over HTTP: the watch, the git event and the endpoints', async () => {
  const dir = repo(), claude = folder(), data = folder()
  write(dir, 'a.txt', 'a\n')
  commitAll(dir, 'a')
  writeTranscript(claude, 'p', uuid(1), [userRow('假的提示', { cwd: dir })])
  writeLive(claude, process.pid, { sessionId: uuid(1), status: 'busy' })
  const app = createApp({ claudeDir: claude, dir: data, pollMs: 100, gitOptions: { env, intervalMs: 100 } })
  const port = await app.listen(), headers = { 'x-console-key': app.token, origin: `http://127.0.0.1:${port}` }
  const base = `http://127.0.0.1:${port}`
  let stream = ''
  const req = http.get(`${base}/api/events`, { headers }, res => res.on('data', chunk => { stream += chunk }))
  const until = async found => { for (let i = 0; i < 200; i++) { const value = found(); if (value) return value; await new Promise(r => setTimeout(r, 50)) } assert.fail('nothing arrived') }
  try {
    const conn = await until(() => /event: hello\ndata: (.+)\n/.exec(stream)?.[1])
    await until(() => stream.includes(uuid(1)))
    const watch = body => fetch(`${base}/api/watch`, { method: 'POST', headers, body: JSON.stringify({ conn, ...body }) }).then(r => r.status)
    const events = () => [...stream.matchAll(/event: git\ndata: (.+)\n/g)].map(m => JSON.parse(m[1]))
    assert.equal(await watch({ git: 'c:\\elsewhere' }), 404)
    assert.equal(await watch({ git: dir }), 404) // a folder that is not a project's key
    assert.equal(await watch({ git: uuid(1) }), 204)
    assert.equal((await until(() => events()[0])).branch, 'main')
    write(dir, 'n.txt', 'x')
    assert.equal((await until(() => events()[1])).files, 1)
    assert.equal(await watch({ git: dir.toLowerCase() }), 204)
    await until(() => events().some(e => e.of === dir.toLowerCase()))
    assert.equal(await watch({ git: '' }), 204)

    const get = (url, h = headers) => fetch(base + url, { headers: h })
    const of = encodeURIComponent(uuid(1))
    const log = await (await get(`/api/git/log?of=${of}&branch=main`)).json()
    assert.equal(log.commits.length, 1)
    assert.equal((await get(`/api/git/commit?of=${of}&id=${log.commits[0].id}`)).status, 200)
    assert.equal((await get(`/api/git/diff?of=${of}&path=n.txt`)).status, 200)
    assert.equal((await get(`/api/git/log?of=${encodeURIComponent(dir)}&branch=main`)).status, 404)
    assert.equal((await get(`/api/git/diff?of=${of}&path=..%5Cx`)).status, 404)
    assert.equal((await get(`/api/git/log?of=${of}&branch=main`, {})).status, 403)
  } finally {
    req.destroy()
    app.close()
  }
})

test('every window on the same folder is kept up to date', async () => {
  const dir = repo(), seen = {}
  const watched = make({ intervalMs: 80, send: (client, data) => { seen[client] = JSON.parse(data).files } })
  await Promise.all([watched.watch('a', dir), watched.watch('b', dir)])
  for (let n = 1; n <= 3; n++) {
    write(dir, `n${n}.txt`, 'x')
    for (let i = 0; i < 100 && !(seen.a === n && seen.b === n); i++) await new Promise(r => setTimeout(r, 50))
    assert.deepEqual(seen, { a: n, b: n })
  }
  watched.close()
})

test('a file taken out of the next commit but kept is one file, in two parts; renames ignore the project settings', async () => {
  const dir = repo()
  write(dir, 'a.txt', 'one\ntwo\nthree\nfour\n')
  write(dir, 'b.txt', 'other\n')
  commitAll(dir, 'first')
  git(dir, 'rm', '-q', '--cached', 'b.txt')
  const over = await api.overview(dir)
  assert.equal(over.files, 1)
  const { body } = await ask('diff', dir, { path: 'b.txt' })
  assert.deepEqual(body.parts.map(p => [p.label, p.hunks[0].lines[0]]), [['已暫存', '-other'], ['未暫存', '+other']])
  git(dir, 'config', 'status.renames', 'false')
  git(dir, 'config', 'diff.renames', 'false')
  git(dir, 'mv', 'a.txt', 'c.txt')
  assert.ok(rows(await api.overview(dir)).includes('staged R c.txt'))
})
