// The screen of one terminal as the windows see it, kept in the host: what a window gets when it
// asks again, and what keeps the windows in step with the console after a change of size.
//
// The console that comes with node-pty redraws nothing on a resize and has nothing above its screen,
// while a window pulls earlier lines back down when it gets wider or taller. Its cursor would then be
// on another row than the console's, and what is written next would cover old output. So a second
// screen with nothing above it follows the console, and after a resize the windows are scrolled
// until their cursor is where the console has it (web/terminal-align.js).
import { createRequire } from 'node:module'
import os from 'node:os'
import { align } from '../web/terminal-align.js'

const require = createRequire(import.meta.url)
export const LINES = 5000
const RECENT = 1000000 // of the raw output, for a window that only missed the last of it
const LEAVES = /\x1b\[\?(?:1049|1047|47)l/ // a full-screen program leaving

export function windowOptions() {
  return { scrollback: LINES, allowProposedApi: true, reflowCursorLine: true,
    windowsPty: { backend: 'conpty', buildNumber: Number(os.release().split('.')[2]) || 0 } }
}

// `send` gets, in the order it happened, everything a window has to do to stay the same
export function createMirror({ cols, rows, send }) {
  const { Terminal } = require('@xterm/headless'), { SerializeAddon } = require('@xterm/addon-serialize')
  const screen = new Terminal({ cols, rows, ...windowOptions() })
  const console_ = new Terminal({ cols, rows, ...windowOptions(), scrollback: 500 })
  const serialize = new SerializeAddon()
  screen.loadAddon(serialize)
  let seq = 0, floor = 0, recent = [], size = 0, stale = false, gone = false
  let chain = Promise.resolve()

  // one thing at a time, in the order asked
  const next = job => (chain = chain.then(() => gone ? undefined : job()).catch(() => {}))
  const put = (term, data) => new Promise(done => term.write(data, done))

  function output(data) {
    recent.push({ seq: ++seq, data })
    size += data.length
    while (recent.length > 1 && size > RECENT) size -= recent.shift().data.length
    send({ ev: 'data', seq, data })
  }
  // from here on a window cannot catch up from the raw output alone
  function mark() {
    floor = ++seq
    recent = []
    size = 0
    return seq
  }
  async function both(data) {
    await Promise.all([put(screen, data), put(console_, data)])
    output(data)
  }

  // the windows are told to put their cursor where the console has it, and the copy does the same
  function settle() {
    stale = false
    const { cursorY: row, cursorX: col } = console_.buffer.active
    align(screen, row, col)
    send({ ev: 'align', row, col, seq: mark() })
  }

  return {
    get seq() { return seq },
    write(data) {
      return next(async () => {
        // a full-screen program was running through a resize: aligned as it leaves
        const left = stale && LEAVES.exec(data)
        if (!left) return both(data)
        await both(data.slice(0, left.index + left[0].length))
        settle()
        if (data.length > left.index + left[0].length) await both(data.slice(left.index + left[0].length))
      })
    },
    resize(newCols, newRows) {
      return next(async () => {
        await put(console_, '\x1b[3J') // the console has nothing above its screen
        // where the cursor is in its line: xterm does not move the column when the line wraps elsewhere
        const buffer = console_.buffer.normal
        let y = buffer.baseY + buffer.cursorY, above = 0
        while (y > 0 && buffer.getLine(y)?.isWrapped) { y--; above++ }
        const offset = above * console_.cols + buffer.cursorX
        screen.resize(newCols, newRows)
        console_.resize(newCols, newRows)
        console_._core.buffers.normal.x = offset % newCols
        send({ ev: 'size', cols: newCols, rows: newRows, seq: mark() })
        if (console_.buffer.active.type === 'normal') settle()
        else stale = true // its turn comes when the full-screen program leaves
      })
    },
    // only the line being typed on stays
    clear() {
      return next(() => {
        screen.clear()
        console_.clear()
        send({ ev: 'clear', seq: mark() })
      })
    },
    // what a window that has everything up to `have` is missing; the whole screen when that cannot be told
    since(have, reply) {
      return next(() => {
        if (have > 0 && have >= floor && have <= seq && (have === seq || recent[0]?.seq <= have + 1)) {
          return reply({ reset: false, seq, data: recent.filter(p => p.seq > have).map(p => p.data).join('') })
        }
        // a hidden cursor is the one thing the copy leaves out
        const hidden = screen._core.coreService.isCursorHidden ? '\x1b[?25l' : ''
        reply({ reset: true, seq, data: serialize.serialize() + hidden })
      })
    },
    // once everything asked before has been done
    then: job => next(job),
    lines() {
      const buffer = screen.buffer.active, lines = []
      for (let i = 0; i < buffer.length; i++) {
        const line = buffer.getLine(i), text = line.translateToString(true)
        if (line.isWrapped && lines.length) lines[lines.length - 1] += text
        else lines.push(text)
      }
      return lines
    },
    dispose() {
      gone = true
      screen.dispose()
      console_.dispose()
    },
  }
}
