// Parses every program file, without running it: node app/test/syntax.mjs
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const app = fileURLToPath(new URL('..', import.meta.url))
const files = fs.readdirSync(app, { recursive: true }).filter(f => /\.m?js$/.test(f) && !f.startsWith('node_modules'))
let bad = 0
for (const file of files) {
  // the page's .js files are modules too, so the type is given instead of guessed from the name
  const r = spawnSync(process.execPath, ['--input-type=module', '--check', '-'], { input: fs.readFileSync(path.join(app, file)), encoding: 'utf8' })
  if (r.status !== 0) { bad++; console.error(`✗ ${file}\n${r.stderr}`) }
}
console.log(`${files.length} 個檔案，${bad} 個有錯`)
process.exit(bad || !files.length ? 1 : 0)
