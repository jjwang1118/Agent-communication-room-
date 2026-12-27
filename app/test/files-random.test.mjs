// Hundreds of steps on one file, in any order, with a fixed seed. Under playground/ only.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { world } from './files-fixture.mjs'

const child = fileURLToPath(new URL('./files-crash-child.mjs', import.meta.url))
const BASE = 'base one\nbase two\n'
const SEED = Number(process.env.FILES_SEED ?? 20261226), STEPS = Number(process.env.FILES_STEPS ?? 240)

function dice(seed) {
  let a = seed >>> 0
  return () => {
    a = a + 0x6d2b79f5 >>> 0
    let x = Math.imul(a ^ a >>> 15, 1 | a)
    x = x + Math.imul(x ^ x >>> 7, 61 | x) ^ x
    return ((x ^ x >>> 14) >>> 0) / 4294967296
  }
}

test(`random steps on one file (seed ${SEED})`, async t => {
  // no git here: asking it about the folder is most of the time a step would take
  const w = await world({ gitOptions: { env: {} } })
  t.after(w.end)
  const roll = dice(SEED), pick = list => list[Math.floor(roll() * list.length)]
  const file = w.full('a.txt'), undo = path.join(w.data, 'undo'), index = path.join(undo, 'records.json'), previous = path.join(undo, 'records.prev.json')
  const read = () => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null
  w.backup([['a.txt', BASE]])
  w.put('a.txt', 'by the agent\n')
  w.append(w.write('a.txt', 'by the agent\n', BASE))

  const replaced = new Set(), heard = new Set(), steps = [], count = {}
  let n = 0
  const outside = () => pick([BASE, 'by the agent\n', 'by hand\n', `new ${++n}\nsecond\n`, `new ${++n}\n`])
  const record = () => { try { return Object.values(JSON.parse(fs.readFileSync(index, 'utf8')))[0] } catch { return null } }
  const blob = name => name ? fs.readFileSync(path.join(undo, name), 'utf8') : null

  // what the check after the last step saw is what the next one is pressed on
  let row, detail
  async function step() {
    const before = read()
    const kind = pick(['keep', 'keepnow', 'restore', 'restore', 'restore', 'unrestore', 'unrestore', 'recover', 'recover', 'back', 'back', 'write', 'delete', 'stop', 'stop', 'stop', 'restart', 'damage', 'older', 'told'])
    if (kind === 'write' || kind === 'delete') {
      if (kind === 'write') w.put('a.txt', outside())
      else fs.rmSync(file, { force: true })
      return steps.push(`${kind} ${JSON.stringify(read())}`)
    }
    if (kind === 'restart' || kind === 'damage' || kind === 'older') {
      if (kind === 'damage' && fs.existsSync(index) && fs.existsSync(previous)) fs.writeFileSync(index, '{half')
      if (kind === 'older' && fs.existsSync(previous)) fs.copyFileSync(previous, index)
      await w.restart()
      return steps.push(kind)
    }
    if (!row) return
    if (kind === 'told') {
      if (row.tell) assert.equal((await w.post('/api/files/told', { session: w.id, files: [{ id: row.id, at: row.tell }] })).ok, true), heard.add(row.tell)
      return steps.push('told')
    }
    const others = detail.backups.filter(b => !b.same)
    if (kind === 'stop') {
      const begun = record()?.restoring
      const can = [row.state === 'pending' && !row.why && 'restore', row.undo?.can && 'unrestore', row.state === 'interrupted' && row.recover.can && 'recover', row.state !== 'interrupted' && others.length && 'back'].filter(Boolean)
      if (!can.length) return
      const what = pick(can), stop = pick(['before', 'half', 'after']), backup = what === 'back' ? pick(others).id : ''
      const kept = record()?.kept
      const to = what === 'restore' ? (kept ? (kept.hash === 'none' ? null : blob(kept.blob)) : BASE) : null
      const ran = spawnSync(process.execPath, [child, w.data, w.id, file, to ?? '-', stop, what, backup], { env: { ...process.env, AGENT_CONSOLE_EDIT_ROOT: w.play } })
      assert.ok(ran.status === 7 || ran.status === 0, String(ran.stderr))
      if (before !== null && read() !== before) replaced.add(before)
      await w.restart()
      return steps.push(`stop ${what} ${stop} (${begun ? 'was interrupted' : row.state}) -> ${JSON.stringify(read())}`)
    }
    // sometimes the file changes between what you saw and the press: nothing may happen then
    let changed = null
    if (roll() < 0.12) {
      changed = `while you looked ${++n}\n`
      w.put('a.txt', changed)
    }
    const backup = kind === 'back' ? pick(detail.backups)?.id : undefined
    if (kind === 'back' && !backup) return
    const got = await w.post(`/api/files/${kind}`, { session: w.id, file: row.id, seen: row.seen, backup })
    steps.push(`${kind} on ${row.state}${changed ? ' after an outside change' : ''}: ${got.ok ? 'ok' : got.error} -> ${JSON.stringify(read())}`)
    if (changed !== null) {
      assert.equal(got.status, 409)
      assert.equal(read(), changed, 'replaced without having been seen')
      return
    }
    if (!got.ok) return assert.equal(read(), before, 'refused, yet the file changed')
    count[kind] = (count[kind] ?? 0) + 1
    if (kind === 'keep' || kind === 'keepnow') assert.equal(read(), before)
    else if (before !== null && read() !== before) replaced.add(before)
  }

  async function check() {
    row = await w.item('a.txt')
    detail = row && await w.diff(row)
    if (!row) return assert.equal(replaced.size, 0, 'the file left the list, and its backups with it')
    const { backups } = detail
    const held = new Set(backups.map(b => fs.readFileSync(path.join(undo, `${b.id}.bak`), 'utf8')))
    for (const content of replaced) assert.ok(held.has(content), `not among the backups: ${JSON.stringify(content)}`)
    // Claude is told of a file that is restored, also when it was changed by hand since, and once
    const restored = record()?.restored
    if (row.tell) {
      assert.equal(row.state, 'restored')
      assert.ok(!heard.has(row.tell), 'told twice')
    } else if (row.state === 'restored') assert.equal(restored?.told, true, 'a restore Claude has not heard of is not listed')
  }

  try {
    await check()
    for (let i = 0; i < STEPS; i++) {
      await step()
      // a record from the previous copy may not know that Claude heard
      if (['damage', 'older'].includes(steps.at(-1))) heard.clear()
      await check()
    }
  } catch (error) {
    t.diagnostic(steps.map((s, i) => `${i}: ${s}`).slice(-40).join('\n'))
    throw error
  }
  t.diagnostic(`${steps.length} steps, ${replaced.size} contents replaced, done: ${JSON.stringify(count)}`)
  assert.ok(replaced.size > 10, 'the steps did replace things')
})
