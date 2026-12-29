// Puts the cursor on the row and column where the console has it, after a change of size.
// Run by the window and by the host's copy of the screen alike, so that both end up the same.
//
// Lines only move between the screen and what is above it; none is written over or thrown away.
// xterm has no call for that, but changing the number of rows does it: fewer rows push the top ones
// up, and more rows bring them back once xterm is not told that it is facing a Windows console.
export function align(term, row, col) {
  const view = term.buffer.active
  if (view.type !== 'normal') return
  const inner = term._core.buffer, { cols, rows } = term
  const down = inner.y - row // above 0: the cursor is too low
  if (down) {
    // rows under the cursor that hold something stay; only empty ones may be let go
    let last = rows - 1
    while (last > inner.y && !view.getLine(view.baseY + last)?.translateToString(true)) last--
    inner.y = last
    if (down > 0) term.resize(cols, last + 1 - down)
    else {
      const windows = term.options.windowsPty
      term.resize(cols, last + 1)
      term.options.windowsPty = {}
      term.resize(cols, Math.min(rows, last + 1 - down))
      term.options.windowsPty = windows
    }
    term.resize(cols, rows)
  }
  term._core.buffer.y = row
  term._core.buffer.x = Math.min(col, cols - 1)
  term.refresh?.(0, rows - 1) // the host's copy draws nothing
}
