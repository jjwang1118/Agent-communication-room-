// What the user chose, kept in the app's own data folder.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const dataDir = () => process.env.AGENT_CONSOLE_DATA_DIR
  || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'agent-console')

export const ensureDir = dir => fs.mkdirSync(dir, { recursive: true })

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(temp, JSON.stringify(value, null, 2))
  fs.renameSync(temp, file)
}

export function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

const SHELLS = ['cmd', 'powershell', 'bash']
const isTab = name => typeof name === 'string' && /^[a-z]{1,20}$/.test(name)

export function createSettings(dir) {
  const file = path.join(dir, 'settings.json'), saved = readJson(file) ?? {}
  const value = {
    opened: (Array.isArray(saved.opened) ? saved.opened : []).filter(o => typeof o?.folder === 'string' && Number.isFinite(o.at)),
    project: typeof saved.project === 'string' ? saved.project : null,
    all: saved.all === true,
    collapsed: saved.collapsed === true,
    // open unless the user has closed it; saved as `terminalOpen`, because earlier versions wrote
    // `terminal: false` on their own, which was nobody's choice
    terminal: saved.terminalOpen !== false,
    terminalHeight: Number.isFinite(saved.terminalHeight) ? saved.terminalHeight : 200,
    shell: SHELLS.includes(saved.shell) ? saved.shell : 'cmd',
    filesOpen: saved.filesOpen === true,
    // the right column: which tab, and whether it is folded away
    rightTab: isTab(saved.rightTab) ? saved.rightTab : 'talk',
    rightShut: saved.rightShut === true,
  }
  const save = () => {
    const { terminal, ...rest } = value
    try { writeJson(file, { ...rest, terminalOpen: terminal }) } catch {} // not being able to remember is not fatal
  }
  // only known fields of the right type are taken from the page
  function update(patch) {
    if (typeof patch?.project === 'string' && patch.project.length < 1000) value.project = patch.project
    for (const key of ['all', 'collapsed', 'terminal', 'filesOpen', 'rightShut']) if (typeof patch?.[key] === 'boolean') value[key] = patch[key]
    if (Number.isFinite(patch?.terminalHeight)) value.terminalHeight = Math.round(Math.max(140, Math.min(4000, patch.terminalHeight)))
    if (SHELLS.includes(patch?.shell)) value.shell = patch.shell
    if (isTab(patch?.rightTab)) value.rightTab = patch.rightTab
    save()
  }
  return { value, update, save }
}
