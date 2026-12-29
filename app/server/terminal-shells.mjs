// The kinds of terminal this computer has. The page only ever names a kind, never a program.
import fs from 'node:fs'
import path from 'node:path'

export function findShells(env = process.env, exists = fs.existsSync) {
  const dirs = (env.Path || env.PATH || '').split(';').filter(Boolean)
  const programs = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs')].filter(Boolean)
  const system = path.join(env.SystemRoot || 'C:\\Windows', 'System32')
  const first = files => files.find(file => file && exists(file))
  const cmd = first([env.ComSpec, path.join(system, 'cmd.exe')])
  const powershell = first([...dirs.map(d => path.join(d, 'pwsh.exe')), env.ProgramFiles && path.join(env.ProgramFiles, 'PowerShell', '7', 'pwsh.exe'),
    path.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe')])
  // Git's own bash, found from where Git is; the bash.exe in System32 starts WSL and is never taken
  const git = dirs.filter(d => exists(path.join(d, 'git.exe'))).map(d => path.join(d, '..', 'bin', 'bash.exe'))
  const bash = first([...programs.map(base => path.join(base, 'Git', 'bin', 'bash.exe')), ...git]
    .filter(file => path.resolve(file).toLowerCase() !== path.resolve(system, 'bash.exe').toLowerCase()))
  return [
    cmd && { kind: 'cmd', label: 'cmd', file: cmd, args: [] },
    powershell && { kind: 'powershell', label: 'PowerShell', file: powershell, args: [] },
    // CHERE_INVOKING: a login shell would otherwise go to the home folder
    bash && { kind: 'bash', label: 'Git Bash', file: bash, args: ['--login', '-i'], env: { CHERE_INVOKING: '1' } },
  ].filter(Boolean)
}
