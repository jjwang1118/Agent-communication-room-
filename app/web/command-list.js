// Slash commands and the composer's keys. Pure functions, used by the page, the server and the tests.

export const COMMON = [
  { name: 'compact', label: '整理對話', description: '把太長的對話整理成摘要，接著繼續做', takesText: true },
  { name: 'context', label: '看對話用了多少空間', description: '不花額度' },
  { name: 'usage', label: '看方案用量', description: '不花額度' },
  { name: 'model', label: '換模型', description: '接下來的工作改用別的模型' },
]

// only usable in a terminal, or replaced by something in this program
const EXCLUDED = new Set(['clear', 'resume', 'permissions', 'exit', 'quit', 'login', 'logout', 'config', 'settings', 'vim', 'theme', 'color',
  'terminal-setup', 'ide', 'doctor', 'help', 'status', 'statusline', 'hooks', 'mcp', 'plugin', 'reload-plugins', 'reload-skills', 'agents', 'list-agents',
  'memory', 'add-dir', 'bug', 'feedback', 'export', 'rewind', 'rename', 'branch', 'fork', 'output-style', 'effort', 'fast', 'focus', 'sandbox',
  'heapdump', 'import', 'autocompact', 'auto-mode-setup', '__remote-workflow', 'workflow-launch-exec', 'usage-credits', 'extra-usage',
  'skill-doctor', 'team-onboarding', 'send-to-project', 'design-sync', 'run-skill-generator', 'advisor', 'ultrareview'])
// built in, but they only ask the agent to do something, so they work here
const BUILTIN_OK = new Set(['goal', 'code-review', 'loop', 'dataviz', 'update-config', 'verify', 'debug', 'simplify', 'batch', 'fewer-permission-prompts',
  'claude-approvals', 'schedule', 'eval-builder', 'claude-api', 'run', 'plugin-authoring', 'init', 'security-review', 'insights', 'recap'])

// what Claude Code reported, reduced to the ones that work from here (the four common ones are listed apart)
export function otherCommands(reported, terminalOnly = []) {
  const terminal = new Set(terminalOnly), common = new Set(COMMON.map(c => c.name)), seen = new Set(), out = []
  for (const c of Array.isArray(reported) ? reported : []) {
    const name = typeof c?.name === 'string' ? c.name : ''
    if (!/^[^\s/]{1,100}$/.test(name) || seen.has(name) || common.has(name) || EXCLUDED.has(name) || terminal.has(name)) continue
    if (c.builtin === true && !BUILTIN_OK.has(name)) continue
    seen.add(name)
    out.push({ name, description: String(c.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 200),
      aliases: (Array.isArray(c.aliases) ? c.aliases : []).filter(a => typeof a === 'string' && !EXCLUDED.has(a)).slice(0, 5) })
  }
  return out
}

// { name, args } when the text is a command; null when it is an ordinary message (a path such as /a/b is one)
export function parseCommand(text) {
  const all = String(text).trim()
  if (!all.startsWith('/')) return null
  const [first] = all.split(/\s/, 1)
  const name = first.slice(1)
  return name.includes('/') ? null : { name, args: all.slice(first.length).trim() }
}

export const knownCommand = (name, others) => COMMON.find(c => c.name === name)
  ?? others.find(c => c.name === name || c.aliases?.includes(name)) ?? null

// the menu for what has been typed: only while the first word is being written
export function filterCommands(text, others) {
  const typed = /^\/([^\s/]*)$/.exec(text)
  if (!typed) return null
  const word = typed[1].toLowerCase()
  const match = c => !word || [c.name, c.label, c.description, ...(c.aliases ?? [])].some(v => v?.toLowerCase().includes(word))
  return { common: COMMON.filter(match), others: others.filter(match), filtered: !!word }
}

// Enter sends; while an input method is choosing characters it does not
export const isSendKey = (event, composing = false) => event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.altKey
  && !composing && !event.isComposing && event.keyCode !== 229
