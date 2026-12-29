// What this window sends about terminals. Keys go one request at a time, in order; what cannot be sent is dropped.
// keys that cannot go out in this long are given up, never kept to run later
const PIECE = 32000, ACK = 100000, LATEST = 3000

// `lost` is told when something typed did not get there
export function createSender(lost) {
  let conn = '', queue = [], sending = false, processed = 0

  const post = (what, body, signal) => fetch(`/api/term/${what}`, { method: 'POST', body: JSON.stringify({ conn, ...body }), signal })

  async function drain() {
    if (sending) return
    sending = true
    while (queue.length && conn) {
      const next = queue.shift(), on = conn, age = Date.now() - next.at
      let status = 408
      // waiting its turn counts: what is this old is not sent at all
      if (age < LATEST) {
        status = 0
        const { more, ...body } = next
        try { status = (await post('input', body, AbortSignal.timeout(Math.max(1000, LATEST - age)))).status } catch {}
      }
      if (status === 204) {
        // the rest of a large paste is on time as long as it keeps going through
        for (const piece of queue) if (piece.more) piece.at = Date.now()
        continue
      }
      queue = []
      // 404: that terminal has gone. A lost connection says so by itself.
      if (status !== 404 && conn === on) lost()
    }
    sending = false
  }

  return {
    get online() { return !!conn },
    connect(id) { conn = id; queue = []; processed = 0 },
    disconnect() { conn = ''; queue = [] },
    post,
    // `auto`: what the terminal answers by itself, which is not the user typing
    input(id, data, size, auto = false) {
      if (!conn) return
      const at = Date.now()
      for (let from = 0; from < data.length;) {
        let to = Math.min(data.length, from + PIECE)
        if (to < data.length && /[\ud800-\udbff]/.test(data[to - 1])) to-- // not in the middle of a character
        const piece = data.slice(from, to), last = queue.at(-1)
        // keys that are still waiting go together, as old as the first of them
        if (from === 0 && last && last.id === id && last.auto === auto && !last.more && last.data.length + piece.length <= PIECE) Object.assign(last, size, { data: last.data + piece })
        else queue.push({ id, data: piece, at, auto, more: from > 0, ...size })
        from = to
      }
      drain()
    },
    // tells the server how much has been drawn, so that it does not run far ahead
    drawn(length) {
      processed += length
      if (processed < ACK || !conn) return
      post('ack', { n: processed }).catch(() => {})
      processed = 0
    },
  }
}
