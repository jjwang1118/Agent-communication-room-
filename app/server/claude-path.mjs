// Finds the real Claude Code program, so it can be started with a list of arguments and no shell.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// the file an npm shim (claude.cmd) points to
export function shimTarget(text) {
  const found = /"%(?:~dp0|dp0%)\\?([^"%]+\.(?:exe|js|mjs|cjs))"/i.exec(text)
  return found ? found[1] : ''
}

export function findClaude({ env = process.env, home = os.homedir(), exists = fs.existsSync, read = file => fs.readFileSync(file, 'utf8'), win = process.platform === 'win32' } = {}) {
  const paths = String(env.PATH ?? env.Path ?? '').split(win ? ';' : ':').map(p => p.replace(/^"|"$/g, '')).filter(p => p && path.isAbsolute(p))
  const folders = [...paths, path.join(home, '.local', 'bin'), ...(env.APPDATA ? [path.join(env.APPDATA, 'npm')] : [])]
  for (const folder of folders) {
    const direct = path.join(folder, win ? 'claude.exe' : 'claude')
    if (exists(direct)) return { command: direct, args: [] }
    const shim = path.join(folder, 'claude.cmd')
    if (!win || !exists(shim)) continue
    let target = ''
    try { target = shimTarget(read(shim)) } catch {}
    const file = target && path.join(folder, target)
    if (file && exists(file)) return /\.exe$/i.test(file) ? { command: file, args: [] } : { command: process.execPath, args: [file] }
  }
  return null
}
