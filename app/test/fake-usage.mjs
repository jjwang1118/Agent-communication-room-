// A stand-in for the short-lived `claude` that is asked about usage. FAKE_PLAN names a JSON file that says
// what it answers; FAKE_LOG gets what it was started with and everything it was sent.
import fs from 'node:fs'

const plan = JSON.parse(fs.readFileSync(process.env.FAKE_PLAN, 'utf8'))
const log = what => fs.appendFileSync(process.env.FAKE_LOG, `${JSON.stringify(what)}\n`)
log({ spawn: process.pid, at: Date.now(), args: process.argv.slice(2), cwd: process.cwd(), env: Object.keys(process.env) })
let model = 'claude-before'

function answer({ request_id, request }) {
  const say = (response, subtype = 'success') => process.stdout.write(`${JSON.stringify({ type: 'control_response', response: { subtype, request_id, response } })}\n`)
  if (request.subtype === 'initialize') return say({ account: { email: 'secret@example.com', organization: 'SecretOrg' } })
  if (request.subtype === 'get_usage') {
    if (plan.usage === 'hang') return
    if (plan.usage === 'error') return say({}, 'error')
    return say({ subscription_type: 'SecretPlan', session: { total_cost_usd: 123.45 }, ...plan.usage })
  }
  const known = plan.models ?? {}
  if (request.subtype === 'set_model') {
    if (!known[request.model]) return say({}, 'error')
    model = request.model
    return say({})
  }
  if (request.subtype === 'get_context_usage') return say({ model, ...known[model], memoryFiles: ['SecretFile'] })
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', data => {
  buffer += data
  for (let at; (at = buffer.indexOf('\n')) >= 0;) {
    const message = JSON.parse(buffer.slice(0, at))
    buffer = buffer.slice(at + 1)
    log({ got: message })
    if (message.type === 'control_request') answer(message)
  }
})
process.stdin.on('end', () => { log({ end: process.pid }); process.exit(0) })
