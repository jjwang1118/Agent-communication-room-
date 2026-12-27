// Start times of running processes, as Windows FILETIME strings (same form as procStart).
import { execFile } from 'node:child_process'

export function lookupStartTimes(pids) {
  const ids = pids.filter(pid => Number.isInteger(pid) && pid > 0)
  if (process.platform !== 'win32' || !ids.length) return Promise.resolve(new Map())
  const script = `Get-Process -Id ${ids.join(',')} -ErrorAction SilentlyContinue | ForEach-Object { if ($_.StartTime) { "$($_.Id) $($_.StartTime.ToFileTimeUtc())" } }`
  return new Promise(resolve => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 15000 }, (_, stdout) => {
      resolve(new Map(String(stdout || '').split(/\r?\n/).filter(Boolean).map(line => {
        const [pid, start] = line.trim().split(' ')
        return [Number(pid), start]
      })))
    })
  })
}
