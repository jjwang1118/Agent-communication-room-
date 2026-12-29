// Updating in place: when app/version changes, a new process loads the new files and takes over the
// port and the key. Open windows reconnect by themselves and reload.
import { spawn } from 'node:child_process'
import fs from 'node:fs'

const FILE = new URL('../version', import.meta.url), WAIT = 15000

export function readVersion() {
  try { return fs.readFileSync(FILE, 'utf8').trim().slice(0, 40) } catch { return '' }
}

// `release` frees the port once the next process has loaded; resolves when that one is listening
export function startNext(script, identity, release) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, '--take-over'], { detached: true, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
    const failed = () => { clearTimeout(timer); child.kill(); reject(new Error('the new version did not start')) }
    const timer = setTimeout(failed, WAIT)
    child.on('error', failed)
    child.on('exit', failed)
    child.stdin.on('error', () => {})
    let said = '', loaded = false
    child.stdout.on('data', data => {
      said += data
      if (!loaded && said.includes('loaded\n')) {
        loaded = true
        release()
        child.stdin.end(`${JSON.stringify(identity)}\n`)
      }
      if (said.includes('listening\n')) { clearTimeout(timer); child.unref(); resolve() }
    })
  })
}

// in the new process: says it has loaded, and waits for the port and the key (not in arguments, which others can see)
export async function takeOver() {
  process.stdout.on('error', () => {})
  process.stdout.write('loaded\n')
  let text = ''
  for await (const data of process.stdin) text += data
  const { port, token, terminal } = JSON.parse(text)
  return { port, token, terminal, done: () => process.stdout.write('listening\n') }
}
