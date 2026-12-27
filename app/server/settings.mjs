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

export function createSettings(dir) {
  const file = path.join(dir, 'settings.json'), saved = readJson(file) ?? {}
  const value = {
    opened: (Array.isArray(saved.opened) ? saved.opened : []).filter(o => typeof o?.folder === 'string' && Number.isFinite(o.at)),
    project: typeof saved.project === 'string' ? saved.project : null,
    all: saved.all === true,
    collapsed: saved.collapsed === true,
    terminal: saved.terminal === true,
    filesOpen: saved.filesOpen === true,
  }
  const save = () => { try { writeJson(file, value) } catch {} } // not being able to remember is not fatal
  // only known fields of the right type are taken from the page
  function update(patch) {
    if (typeof patch?.project === 'string' && patch.project.length < 1000) value.project = patch.project
    for (const key of ['all', 'collapsed', 'terminal', 'filesOpen']) if (typeof patch?.[key] === 'boolean') value[key] = patch[key]
    save()
  }
  return { value, update, save }
}
