// How much of the plan is used, and how much each model can hold. Asked of a short-lived `claude` that is
// sent control requests only, never a message. Of its answers only the numbers below are kept.
import { spawn as nodeSpawn } from 'node:child_process'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { findClaude } from './claude-path.mjs'
import { cleanEnv, killTree } from './control.mjs'
import { ensureDir, readJson, writeJson } from './settings.mjs'

// safe mode: none of the user's mods, hooks or MCP servers; signing in works as usual
export const usageArgs = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
  '--no-session-persistence', '--strict-mcp-config', '--safe-mode']
export const usageFolder = dir => path.join(dir, 'usage-cwd')

const DAY = 24 * 60 * 60000, OUTPUT_MAX = 4 * 1024 * 1024, WINDOWS = ['five_hour', 'seven_day'], NAMES = { five_hour: 'five', seven_day: 'seven' }
const MODEL = /^[\w.:[\]-]{1,100}$/

export function createUsage({ dir, claude, spawn = nodeSpawn, env = process.env, models = () => [], onChange = () => {},
  everyMs = 5 * 60000, maxMs = 60 * 60000, timeoutMs = 20000, reopenMs = 30000, killMs = 10000 }) {
  const file = path.join(dir, 'limits.json')
  const limits = new Map(Object.entries(readJson(file) ?? {}).filter(([, l]) => Number.isFinite(l?.max) && Number.isFinite(l.at)))
  const tried = new Map() // model -> when it was last asked about
  let state = 'loading', five = null, seven = null
  let windows = 0, timer = null, running = null, child = null, closed = false, sent = ''
  let fails = 0, started = 0, ended = 0, reopened = false

  function view() {
    // max 0: asked, and there is no answer for this model
    const known = [...limits].map(([model, l]) => [model, { max: l.max, ahead: l.ahead }])
    return { state, five, seven, limits: Object.fromEntries(known) }
  }
  function changed() {
    const next = JSON.stringify(view())
    if (next !== sent && !closed) { sent = next; onChange() }
  }

  const wanted = () => models().filter(model => MODEL.test(model) && !(Date.now() - limits.get(model)?.at < DAY))

  function due() {
    if (!started) return 0
    let next = ended + Math.min(everyMs * 2 ** fails, maxMs)
    if (fails) return next
    if (reopened) next = Math.min(next, ended + reopenMs)
    for (const window of [five, seven]) if (window?.resetsAt > started && window.resetsAt < next) next = window.resetsAt
    // a model nobody has asked about yet
    if (wanted().some(model => !(Date.now() - tried.get(model) < everyMs))) next = 0
    return next
  }

  function tick() {
    clearTimeout(timer)
    if (!windows || running || closed) return
    const wait = due() - Date.now()
    if (wait > 0) { timer = setTimeout(tick, wait); return }
    started = Date.now()
    reopened = false
    running = query().catch(() => false).then(ok => {
      running = null
      ended = Date.now()
      fails = ok ? 0 : fails + 1
      if (!ok && state === 'loading') state = 'failed'
      changed()
      tick()
    })
  }

  // one window's numbers, or null
  const window = (used, resetsAt) => Number.isFinite(used) && used >= 0 ? { used, resetsAt: Number.isFinite(resetsAt) ? resetsAt : null, at: Date.now() } : null

  function plan(answer) {
    if (answer?.rate_limits_available === false) { state = 'none'; five = seven = null; return true }
    const got = answer?.rate_limits
    if (!got || typeof got !== 'object') return false
    const read = name => window(got[name]?.utilization, Date.parse(got[name]?.resets_at))
    state = 'ok'
    five = read('five_hour')
    seven = read('seven_day')
    return true
  }

  // true when the plan's numbers were read
  async function query() {
    const program = claude === undefined ? findClaude({ env }) : claude
    if (!program) { state = 'missing'; five = seven = null; return false }
    const cwd = usageFolder(dir)
    ensureDir(cwd)
    const p = child = spawn(program.command, [...program.args, ...usageArgs], { cwd, env: cleanEnv(env), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
    const pending = new Map()
    let gone = false, count = 0, force = null
    let exit
    const exited = new Promise(resolve => { exit = resolve })
    const finish = () => {
      gone = true
      exit()
      clearTimeout(force)
      for (const done of pending.values()) done(null)
      pending.clear()
    }
    p.on('error', finish)
    p.on('close', finish)
    // something it started may keep its output open
    p.on('exit', () => setTimeout(() => { p.stdout.destroy(); finish() }, 250))
    p.stdin.on('error', () => {})
    const decoder = new StringDecoder('utf8')
    let buffer = '', size = 0
    p.stdout.on('data', data => {
      // far more than any answer: something is wrong with it
      if ((size += data.length) > OUTPUT_MAX) {
        p.stdout.destroy()
        killTree(p, spawn)
        return finish()
      }
      const text = decoder.write(data)
      buffer += text
      if (!text.includes('\n')) return
      for (let at; (at = buffer.indexOf('\n')) >= 0;) {
        let message = null
        try { message = JSON.parse(buffer.slice(0, at)) } catch {}
        buffer = buffer.slice(at + 1)
        if (message?.type === 'control_response') pending.get(message.response?.request_id)?.(message.response)
      }
    })
    // null: no answer in time, or the program is gone
    const ask = (subtype, extra) => new Promise(resolve => {
      if (gone) return resolve(null)
      const request_id = String(++count)
      const done = response => { clearTimeout(wait); pending.delete(request_id); resolve(response) }
      const wait = setTimeout(done, timeoutMs, null)
      pending.set(request_id, done)
      p.stdin.write(`${JSON.stringify({ type: 'control_request', request_id, request: { subtype, ...extra } })}\n`)
    })
    let ok = false, silent = false
    const call = async (subtype, extra) => {
      const response = await ask(subtype, extra)
      silent = !response
      return response
    }
    try {
      const asked = wanted()
      for (const model of asked) tried.set(model, Date.now())
      // the answer to this one holds the account: it is not looked at
      if ((await call('initialize'))?.subtype !== 'success') return false
      const got = await call('get_usage')
      if (got?.subtype === 'success') ok = plan(got.response)
      changed()
      for (const model of asked) {
        const set = silent ? null : await call('set_model', { model })
        if (!set) break
        // after a failed set_model the numbers would be the previous model's
        const context = set.subtype === 'success' ? await call('get_context_usage', { detail: 'summary' }) : set
        if (!context) break
        const { model: of, rawMaxTokens: max, autoWindowAhead: ahead } = context.response ?? {}
        const good = context.subtype === 'success' && of === model && Number.isFinite(max) && max > 0
        limits.set(model, { max: good ? max : 0, ahead: good && Number.isFinite(ahead) && ahead > 0 ? ahead : 0, at: Date.now() })
        try { writeJson(file, Object.fromEntries(limits)) } catch {}
        changed()
      }
      return ok
    } finally {
      // closing stdin lets it end by itself; one that does not answer is ended at once
      if (!gone) {
        if (silent) killTree(p, spawn)
        else {
          p.stdin.end()
          force = setTimeout(() => killTree(p, spawn), killMs)
        }
        await exited
      }
      child = null
    }
  }

  return {
    view, tick,
    windows(n) {
      if (n && !windows) reopened = true
      windows = n
      tick()
    },
    // from a session taken over here: fractions of 1, and seconds
    rateLimit(info) {
      for (const name of WINDOWS) {
        const got = info?.unifiedWindows?.[name]
        const next = window(Number.isFinite(got?.utilization) ? Math.round(got.utilization * 10000) / 100 : NaN, got?.resetsAt * 1000)
        if (!next) continue
        if (NAMES[name] === 'five') five = next
        else seven = next
        state = 'ok'
      }
      changed()
    },
    close() {
      closed = true
      clearTimeout(timer)
      if (child && child.exitCode === null) killTree(child, spawn)
    },
  }
}
