// Opens a web address in the system's own browser. No shell is involved: the address is one argument.
import { spawn } from 'node:child_process'
import path from 'node:path'

const LONGEST = 2000

// the address in its normal form, or null for anything but a web page
export function webAddress(value) {
  if (typeof value !== 'string' || value.length > LONGEST) return null
  try {
    const url = new URL(value)
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.href.length <= LONGEST ? url.href : null
  } catch { return null }
}

export function openInBrowser(address) {
  const program = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe')
  spawn(program, ['url.dll,FileProtocolHandler', address], { stdio: 'ignore' }).on('error', () => {}).unref()
}
