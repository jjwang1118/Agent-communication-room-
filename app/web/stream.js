// The logs of the main agent and of the subagents travel on the window's one events connection.
// `openStream` behaves like an EventSource, so that the blocks use it as one.
const open = new Map() // id of the subscription -> source
let conn = '', turn = Promise.resolve(), count = 0

// one request after the other, so that they arrive in the order they were meant
function post(what, body) {
  const sent = turn.then(() => fetch(`/api/stream/${what}`, { method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(5000) }))
  turn = sent.catch(() => {})
  return sent
}

function start(source) {
  const at = conn, { channel, session, show } = source
  if (!at) return // asked for when the connection is there
  const refused = () => {
    if (conn !== at || !open.has(source.sub)) return
    source.close()
    source.onerror?.()
  }
  // 409: that connection is gone already; the next one asks again
  post('open', { conn: at, channel, sub: source.sub, session, show, after: source.lastEventId || source.after })
    .then(res => { if (!res.ok && res.status !== 409) refused() }, refused)
}

export function openStream(channel, session, { show = '', after = '' } = {}) {
  const source = {
    channel, session, show, after, sub: `s${Date.now().toString(36)}-${++count}`,
    lastEventId: '', readyState: EventSource.CONNECTING, onmessage: null, onerror: null,
    close() {
      source.readyState = EventSource.CLOSED
      if (open.delete(source.sub) && conn) post('close', { conn, channel, sub: source.sub }).catch(() => {})
    },
  }
  open.set(source.sub, source)
  start(source)
  return source
}

export function connected(id) {
  conn = id
  for (const source of open.values()) start(source)
}
export function disconnected() {
  if (!conn) return
  conn = ''
  for (const source of [...open.values()]) {
    source.readyState = EventSource.CONNECTING
    source.onerror?.()
  }
}
export function message({ sub, id, data, lost }) {
  const source = open.get(sub)
  if (!source) return // left over from an earlier choice
  if (lost) {
    source.readyState = EventSource.CONNECTING
    source.onerror?.()
    if (open.has(sub)) setTimeout(() => { if (open.has(sub)) start(source) }, 1000)
    return
  }
  source.readyState = EventSource.OPEN
  if (id) source.lastEventId = id
  source.onmessage?.({ data, lastEventId: source.lastEventId })
}
