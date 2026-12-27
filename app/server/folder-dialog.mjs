// The Windows folder picker, run by PowerShell so that no package is needed.
import { execFile } from 'node:child_process'

export const DIALOG_SCRIPT = `
Add-Type -AssemblyName System.Windows.Forms
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.ShowInTaskbar = $false
$owner.FormBorderStyle = 'None'
$owner.StartPosition = 'CenterScreen'
$owner.Size = New-Object System.Drawing.Size(1, 1)
$owner.Opacity = 0
$owner.Show()
$owner.Activate()
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = '選擇專案資料夾'
$dialog.ShowNewFolderButton = $true
if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write('PICKED:' + $dialog.SelectedPath) }
$owner.Dispose()
`

export const dialogArgs = (script = DIALOG_SCRIPT) =>
  ['-NoProfile', '-STA', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')]

export function parseDialogOutput(stdout) {
  const match = /PICKED:([^\r\n]+)/.exec(String(stdout))
  return match ? match[1] : null
}

export function pickFolder(script) {
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', dialogArgs(script), { windowsHide: true, encoding: 'utf8' },
      (error, stdout) => error ? reject(new Error('dialog failed')) : resolve(parseDialogOutput(stdout)))
  })
}
