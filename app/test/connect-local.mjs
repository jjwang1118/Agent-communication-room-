// Checks the real Claude Code on this computer: found, starts, signed in. Sends no message, so it uses no quota.
// Run it by hand: node app/test/connect-local.mjs
import { execFileSync } from 'node:child_process'
import { findClaude } from '../server/claude-path.mjs'

const fail = text => { console.error('✗ ' + text); process.exit(1) }
const claude = findClaude()
if (!claude) fail('找不到 Claude Code')
console.log('✓ 找到 Claude Code')
const run = (...args) => execFileSync(claude.command, [...claude.args, ...args], { encoding: 'utf8', timeout: 30000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
try { console.log('✓ 可以執行，版本 ' + run('--version').trim()) } catch { fail('找到了，但是不能執行') }
// the answer also holds account details: only the yes or no is used
let signedIn = false
try { signedIn = JSON.parse(run('auth', 'status')).loggedIn === true } catch {}
signedIn ? console.log('✓ 已登入') : fail('還沒有登入，或查不到登入狀態')
