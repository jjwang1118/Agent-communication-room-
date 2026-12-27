// Builds a made-up Claude data folder for the tests.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
export const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ac-test-'))
export const line = object => JSON.stringify(object) + '\n'
export const userRow = (content, extra = {}) => ({ parentUuid: null, type: 'user', message: { role: 'user', content }, ...extra })

export function writeTranscript(claude, project, id, rows) {
  const file = path.join(claude, 'projects', project, `${id}.jsonl`)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, rows.map(r => typeof r === 'string' ? r : line(r)).join(''))
  return file
}

export function writeLive(claude, pid, json) {
  fs.mkdirSync(path.join(claude, 'sessions'), { recursive: true })
  fs.writeFileSync(path.join(claude, 'sessions', `${pid}.json`), JSON.stringify({ pid, ...json }))
}

export function writeMeta(claude, project, id, name, meta) {
  const dir = path.join(claude, 'projects', project, id, 'subagents')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, `${name}.meta.json`), JSON.stringify(meta))
}
