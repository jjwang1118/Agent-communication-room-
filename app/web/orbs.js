// One canvas and one frame loop for every thinking orb. Each frame measures first, then draws and writes.
import { $, el } from './dom.js'
import { orb, phaseOf, SHAPE_KEYS } from './orb.js'
import { holdShape } from './plain-tool.js'

const reducedMotion = matchMedia('(prefers-reduced-motion:reduce)')
export const EMPTY = { life: 1, ring: 0, dim: 0, size: 0, burst: 0, ...Object.fromEntries(SHAPE_KEYS.map(k => [k, 0])) }
// with reduced motion: the moment of each shape that says what it is
const STILL = { read: .25, edit: 3.8, web: 1.5 }
const balls = new Set(), writers = new Set()
let main, canvas, g, W = 0, H = 0, last = 0, painted = false

function setup() {
  if (canvas) return
  main = $('agents').closest('main')
  canvas = el('canvas', 'orbs')
  canvas.setAttribute('aria-hidden', 'true')
  main.append(canvas)
  g = canvas.getContext('2d')
  new ResizeObserver(fit).observe(main)
  requestAnimationFrame(tick)
}

function fit() {
  W = main.clientWidth
  H = main.clientHeight
  const d = Math.min(2, devicePixelRatio || 1)
  canvas.width = W * d
  canvas.height = H * d
  g.setTransform(d, 0, 0, d, 0, 0)
  painted = false
  draw(0, measure()) // resizing clears the canvas: paint again in the same frame
}

// spec: { el, pts, radius(r), clip?, get() -> null (no agent) | { id, state, kind?, pal, ready } }
export function addBall(spec) {
  setup()
  const ball = { ...spec, look: { ...EMPTY }, grown: false }
  balls.add(ball)
  return {
    remove: () => balls.delete(ball),
    // another agent takes this place: start again
    reset: () => { ball.look = { ...EMPTY }; ball.grown = false; ball.held = null },
  }
}

// write() runs at most four times a second; `soon` asks for it at the next chance
export function addWriter(write) {
  setup()
  const writer = { write, beat: -1, wrote: -250 }
  writers.add(writer)
  return { soon: () => { writer.beat = -1 }, remove: () => writers.delete(writer) }
}

function measure() {
  const found = []
  if (!balls.size || !$('start').hidden || !$('gitDetail').hidden) return found
  const origin = main.getBoundingClientRect(), area = $('agents'), top = area.offsetTop, height = area.clientHeight
  const clips = new Map()
  for (const ball of balls) {
    const box = ball.el.getBoundingClientRect()
    if (!box.width || !box.height || box.bottom <= 0 || box.top >= innerHeight) continue
    let from = top, to = top + height // never over the terminal
    if (ball.clip) {
      let clip = clips.get(ball.clip)
      if (!clip) clips.set(ball.clip, clip = ball.clip.getBoundingClientRect())
      if (box.bottom <= clip.top || box.top >= clip.bottom) continue
      from = Math.max(from, clip.top - origin.top)
      to = Math.min(to, clip.bottom - origin.top)
    }
    if (to <= from) continue
    found.push({ ball, x: box.left - origin.left + box.width / 2, y: box.top - origin.top + box.height / 2,
      r: Math.min(box.width, box.height) / 2, from, height: to - from })
  }
  return found
}

function draw(dt, spots) {
  if (painted) { g.clearRect(0, 0, W, H); painted = false }
  const at = new Map(spots.map(s => [s.ball, s]))
  for (const ball of balls) {
    const agent = ball.get()
    if (!agent) continue
    const look = ball.look
    // the ball may stay on a quick action a moment longer than the words do
    ball.held = holdShape(ball.held, agent.state === 'tool' ? agent.kind ?? 'tool' : agent.state, performance.now() / 1000)
    const shape = ball.held.shape, tool = shape === 'tool' || shape === 'other' || SHAPE_KEYS.includes(shape)
    const state = tool ? 'tool' : shape
    let step = dt
    // first view of an agent: start at rest, not mid fade-in
    if (!ball.grown && agent.ready) { step = 9; ball.grown = true }
    const e = 1 - Math.exp(-step * 4), go = (k, v) => { look[k] += (v - look[k]) * e }
    go('life', state === 'think' ? 1 : state === 'tool' ? .3 : 0)
    go('ring', shape === 'tool' || shape === 'other' ? 1 : 0)
    for (const key of SHAPE_KEYS) {
      go(key, shape === key ? 1 : 0)
      if (shape !== key && look[key] < .002) look[key] = 0 // gone for good: nothing of it is drawn
    }
    go('burst', state === 'stopped' ? .3 : 0)
    go('size', state === 'done' ? .7 : 1)
    go('dim', state === 'stopped' ? .45 : state === 'think' || state === 'tool' ? 1 : .62)
    const spot = at.get(ball)
    if (!spot || !agent.ready) continue
    const t = reducedMotion.matches && shape in STILL ? STILL[shape]
      : (reducedMotion.matches ? 2 : performance.now() / 1000 + 20) + phaseOf(agent.id)
    g.save()
    g.beginPath()
    g.rect(0, spot.from, W, spot.height)
    g.clip()
    orb(g, spot.x, spot.y, ball.radius(spot.r) * look.size, t, { ...look, pal: state === 'stopped' ? 4 : agent.pal, pts: ball.pts })
    g.restore()
    painted = true
  }
}

function tick(time) {
  requestAnimationFrame(tick)
  const dt = Math.min(.1, (time - last) / 1000 || 0)
  last = time
  if (document.hidden) return
  draw(dt, measure())
  const now = Math.floor(time / 250)
  for (const writer of writers) {
    if (writer.beat === -1 ? time - writer.wrote >= 250 : now !== writer.beat) {
      writer.beat = now
      writer.wrote = time
      writer.write()
    }
  }
}
