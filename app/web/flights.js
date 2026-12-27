// The lights that fly from who says something to who hears it. Endpoints are found again every frame.
import { $, el } from './dom.js'
import { FLY, WAIT, findAgent, isStopped } from './flight-rules.js'

const DOTS = 20, TAU = Math.PI * 2
const smooth = x => x * x * (3 - 2 * x)
const reducedMotion = matchMedia('(prefers-reduced-motion:reduce)')

// Where something is, stopped at the edge of whatever it has been scrolled out of.
function spot(node) {
  const box = node.getBoundingClientRect()
  let x = box.left + box.width / 2, y = box.top + box.height / 2
  const hold = (left, top, right, bottom) => { x = Math.max(left, Math.min(right, x)); y = Math.max(top, Math.min(bottom, y)) }
  for (let up = node.parentElement; up && up !== document.body; up = up.parentElement) {
    if (getComputedStyle(up).overflow === 'visible') continue
    const r = up.getBoundingClientRect()
    hold(r.left, r.top, r.right, r.bottom)
  }
  hold(0, 0, innerWidth, innerHeight)
  return [x, y]
}

// host: agents() the list, large() the enlarged id, changed() when a flight begins or ends
export function createFlights(host) {
  let list = [], frame = 0, lastStart = 0, canvas, g

  // nobody could see it, or does not want to
  const off = () => document.hidden || reducedMotion.matches || !$('start').hidden || !$('gitDetail').hidden

  function subSpot(id) {
    const column = $('M'), large = host.large()
    if (large) return spot(column.querySelector(large === id ? '.agent-detail .ball' : '.agent-detail .back'))
    const key = id && `[data-key="${CSS.escape(id)}"]`, chooser = column.querySelector('.chooser')
    const node = key && (column.querySelector(`.card${key} .card-ball`) ?? (chooser.hidden ? null : chooser.querySelector(`.pill${key}`)))
    return spot(node ?? column.querySelector('.cards'))
  }
  const place = (who, flight) => who === 'you' ? spot($('comm').querySelector('.composer'))
    : who === 'main' ? spot($('L').querySelector('.ball')) : subSpot(flight.agent.id)

  // false: it is not to fly after all
  function begin(flight, now) {
    if (flight.agent) {
      const found = findAgent(flight.agent, host.agents())
      if (isStopped(found)) return false
      // just dispatched and not listed yet: a moment's grace, then toward the block area
      if (!found && now - flight.born < WAIT) return true
      if (found) flight.agent.id = found.id
    }
    // those that start together follow each other, or they would look like one
    flight.t0 = Math.max(now, lastStart + 120)
    lastStart = flight.t0
    return true
  }

  function fit() {
    if (!canvas) {
      canvas = el('canvas', 'flights')
      canvas.setAttribute('aria-hidden', 'true')
      document.body.append(canvas)
      g = canvas.getContext('2d')
    }
    const d = Math.min(2, devicePixelRatio || 1), w = Math.round(canvas.clientWidth * d), h = Math.round(canvas.clientHeight * d)
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h }
    g.setTransform(d, 0, 0, d, 0, 0)
    g.clearRect(0, 0, canvas.clientWidth, canvas.clientHeight)
  }

  function draw(flight, now) {
    const q = (now - flight.t0) / (FLY * 1000)
    if (q < 0) return
    const a = place(flight.from, flight), b = place(flight.to, flight)
    const mx = (a[0] + b[0]) / 2, my = Math.min(a[1], b[1]) - $('agents').closest('main').clientHeight * .07
    for (let k = 0; k < DOTS; k++) {
      const u = smooth(Math.max(0, Math.min(1, q))) - k * .013
      if (u < 0) break
      g.globalAlpha = 1 - k / DOTS
      g.fillStyle = k < 3 ? '#eefffc' : '#68e2d6'
      g.beginPath()
      g.arc((1 - u) ** 2 * a[0] + 2 * u * (1 - u) * mx + u * u * b[0], (1 - u) ** 2 * a[1] + 2 * u * (1 - u) * my + u * u * b[1], 5.5 * (1 - k / 25), 0, TAU)
      g.fill()
    }
    g.globalAlpha = 1
  }

  function tick() {
    frame = 0
    if (off()) return clear()
    const now = performance.now(), before = list.length
    list = list.filter(f => (f.t0 !== null || begin(f, now)) && (f.t0 === null || now - f.t0 < FLY * 1000))
    fit()
    for (const flight of list) if (flight.t0 !== null) draw(flight, now)
    if (list.length !== before) host.changed()
    if (list.length) frame = requestAnimationFrame(tick)
  }

  function clear() {
    cancelAnimationFrame(frame)
    frame = 0
    if (!list.length) return
    list = []
    g?.clearRect(0, 0, canvas.clientWidth, canvas.clientHeight)
    host.changed()
  }
  // the frames stop in the background: what was on its way is gone when you come back
  document.addEventListener('visibilitychange', () => { if (document.hidden) clear() })

  return {
    off, clear,
    count: () => list.length,
    has: id => list.some(f => f.id === id),
    launch(news) {
      if (!news.length) return
      const born = performance.now()
      list.push(...news.map(f => ({ ...f, born, t0: null })))
      frame ||= requestAnimationFrame(tick)
    },
  }
}
