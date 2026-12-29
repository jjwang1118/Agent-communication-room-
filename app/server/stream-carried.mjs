// A log stream carried on a window's events connection, for code that writes to a response of its own.
// The browser allows only 6 connections to one address, for all windows together: each window keeps one.
export function carried(res, sub) {
  const closing = []
  let over = false
  const send = value => { if (!over && !res.writableEnded && !res.destroyed) res.write(`event: stream\ndata: ${JSON.stringify({ sub, ...value })}\n\n`) }
  function end() {
    if (over) return
    over = true
    for (const done of closing) done()
  }
  return {
    sub,
    writeHead() {},
    // each write is whole blocks; comments and `retry` are for a connection of its own
    write(chunk) {
      for (const block of chunk.split('\n\n')) {
        const data = /^data: (.*)$/m.exec(block)?.[1]
        if (data !== undefined) send({ id: /^id: (.*)$/m.exec(block)?.[1], data })
      }
    },
    on(event, done) { if (event === 'close') closing.push(done) },
    end,
    // cut off from this side: the window asks again
    destroy() { send({ lost: true }); end() },
  }
}
