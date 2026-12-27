// Line by line comparison (Myers, in linear space). No packages, no git.
export const DIFF_MS = 1000, SLICE_MS = 25, DIFF_BYTES = 1024 * 1024, DIFF_LINES = 20000
const CONTEXT = 3
const TOO_LONG = Symbol('too long')

export const splitLines = text => {
  const lines = text.split(/\r?\n/)
  if (lines.at(-1) === '') lines.pop()
  return lines
}

const run = steps => { for (;;) { const step = steps.next(); if (step.done) return step.value } }
// the same work, letting the rest of the program in between two slices
export async function inSlices(steps) {
  for (;;) {
    const step = steps.next()
    if (step.done) return step.value
    await new Promise(setImmediate)
  }
}

// Which lines of `a` were removed and which of `b` were added; null when it takes too long.
// It yields every SLICE_MS; only the time spent working counts towards `ms`.
function* compareSteps(a, b, ms) {
  const ids = new Map(), id = line => ids.get(line) ?? ids.set(line, ids.size).size - 1
  const x = Int32Array.from(a, id), y = Int32Array.from(b, id)
  const gone = new Uint8Array(a.length), came = new Uint8Array(b.length)
  const size = a.length + b.length + 3, down = new Int32Array(2 * size), up = new Int32Array(2 * size)
  let spent = 0, since = performance.now()

  // the snake in the middle of a shortest path through x[a0..a1) and y[b0..b1)
  function* middle(a0, a1, b0, b1) {
    const n = a1 - a0, m = b1 - b0, delta = n - m, odd = (delta & 1) !== 0
    down[size + 1] = 0
    up[size + 1] = 0
    for (let d = 0; ; d++) {
      const slice = performance.now() - since
      if (spent + slice > ms) throw TOO_LONG
      if (slice > SLICE_MS) {
        spent += slice
        yield
        since = performance.now()
      }
      for (let k = -d; k <= d; k += 2) {
        let i = k === -d || (k !== d && down[size + k - 1] < down[size + k + 1]) ? down[size + k + 1] : down[size + k - 1] + 1
        const from = i
        while (i < n && i - k < m && x[a0 + i] === y[b0 + i - k]) i++
        down[size + k] = i
        const other = delta - k
        if (odd && other > -d && other < d && i + up[size + other] >= n) return [a0 + from, b0 + from - k, a0 + i, b0 + i - k]
      }
      for (let k = -d; k <= d; k += 2) {
        let i = k === -d || (k !== d && up[size + k - 1] < up[size + k + 1]) ? up[size + k + 1] : up[size + k - 1] + 1
        const from = i
        while (i < n && i - k < m && x[a1 - 1 - i] === y[b1 - 1 - i + k]) i++
        up[size + k] = i
        const other = delta - k
        if (!odd && other >= -d && other <= d && i + down[size + other] >= n) return [a1 - i, b1 - i + k, a1 - from, b1 - from + k]
      }
    }
  }
  function* walk(a0, a1, b0, b1) {
    while (a0 < a1 && b0 < b1 && x[a0] === y[b0]) { a0++; b0++ }
    while (a0 < a1 && b0 < b1 && x[a1 - 1] === y[b1 - 1]) { a1--; b1-- }
    if (a0 === a1) return void came.fill(1, b0, b1)
    if (b0 === b1) return void gone.fill(1, a0, a1)
    const [i, j, u, v] = yield* middle(a0, a1, b0, b1)
    yield* walk(a0, i, b0, j)
    yield* walk(u, a1, v, b1)
  }
  try { yield* walk(0, a.length, 0, b.length) } catch (error) {
    if (error === TOO_LONG) return null
    throw error
  }
  return { gone, came }
}

export const compare = (a, b, ms = DIFF_MS) => run(compareSteps(a, b, ms))

// { added, removed, hunks: [{ at, from, lines }] } in the shape the page draws; null when it takes too long.
export const diffLines = (a, b, ms) => run(diffSteps(a, b, ms))
export function* diffSteps(a, b, ms = DIFF_MS) {
  const found = yield* compareSteps(a, b, ms)
  if (!found) return null
  const { gone, came } = found, rows = []
  let added = 0, removed = 0
  for (let i = 0, j = 0; i < a.length || j < b.length;) {
    if (i < a.length && gone[i]) { rows.push(['-', a[i], i, j]); i++; removed++ }
    else if (j < b.length && came[j]) { rows.push(['+', b[j], i, j]); j++; added++ }
    else { rows.push([' ', b[j], i, j]); i++; j++ }
  }
  const hunks = []
  let end = -1
  for (let r = 0; r < rows.length; r++) {
    if (rows[r][0] === ' ') continue
    const start = Math.max(0, r - CONTEXT), stop = Math.min(rows.length, r + CONTEXT + 1)
    if (start > end) hunks.push({ at: rows[start][3] + 1, from: rows[start][2] + 1, start })
    end = Math.max(end, stop)
    hunks.at(-1).end = end
  }
  return { added, removed, hunks: hunks.map(({ at, from, start, end }) => ({ at, from, lines: rows.slice(start, end).map(row => row[0] + row[1]) })) }
}
