// The thinking orb, copied unchanged from prototype.html (values and colours are approved).
const TAU = Math.PI * 2
const STOPS = [0,.32,.55,.8,1]
const PAL = [
  [[62,42,112],[132,92,214],[188,146,255],[84,232,214],[238,255,252]],
  [[28,52,116],[58,112,220],[112,172,255],[134,240,255],[244,252,255]],
  [[96,34,96],[196,76,176],[246,136,206],[255,196,128],[255,248,230]],
  [[18,78,88],[34,152,154],[84,214,196],[196,170,255],[250,244,255]],
  [[92,30,44],[170,58,76],[255,133,148],[255,180,180],[255,230,230]]]
const mix=(a,b,f)=>a+(b-a)*f, clamp=x=>Math.min(1,Math.max(0,x)), smooth=x=>{x=clamp(x);return x*x*(3-2*x)}
const cache = new Map()
function shade(p,q,f,v){
  const n=Math.round(clamp(v)*40),m=Math.round(f*6),k=((p*8+q)*8+m)*64+n
  let c=cache.get(k)
  if(!c){const one=P=>{let i=1;while(i<4&&STOPS[i]<n/40)i++;const g=(n/40-STOPS[i-1])/(STOPS[i]-STOPS[i-1]);return P[i-1].map((x,j)=>mix(x,P[i][j],g))}
    const a=one(PAL[p]),b=one(PAL[q]);c=`rgb(${a.map((x,j)=>Math.round(mix(x,b[j],m/6)))})`;cache.set(k,c)}
  return c}
const fib=n=>Array.from({length:n},(_,i)=>{const y=1-2*(i+.5)/n,r=Math.sqrt(1-y*y),a=i*Math.PI*(3-Math.sqrt(5));return[r*Math.cos(a),y,r*Math.sin(a)]})
export const BIG = fib(1100), SMALL = fib(260)
const lightAt=(t,k)=>{const p=k*2.1,x=.62*Math.sin(t*(.83+k*.17)+p)+.2*Math.sin(t*2.1+p*3),y=.58*Math.sin(t*(.61+k*.23)+p*1.7)+.16*Math.cos(t*1.7+p),l=Math.min(1,.92/Math.hypot(x,y));return[x*l,y*l,Math.sqrt(1-(x*l)**2-(y*l)**2)]}
const swell=(x,y,z,t)=>.5*Math.sin(2.3*x+1.1*t+1.7*Math.sin(1.9*y-.7*t))+.5*Math.sin(2.9*y-.9*t+1.5*Math.sin(2.1*z+.8*t))
const THOUGHT=4.6,GATHER=1.1
// One shape for each kind of action, as approved in sample-motion.html. Each gives a dot's
// [x, y, brightness, growth, opacity]; i of n dots, (x, y, z) where the dot is on the sphere.
const frac = x => x - Math.floor(x)
const SHAPES = {
  // reading and searching: a band of light sweeping over the sphere
  read(i, n, x, y, z, t) {
    const at = .92 * Math.sin(t * 1.8), d = x - at, behind = -d * Math.sign(Math.cos(t * 1.8))
    const band = Math.max(Math.exp(-((d / .17) ** 2)), behind > 0 ? .55 * Math.exp(-behind / .28) : 0)
    return [x, y, .1 + .13 * Math.max(0, z) + .85 * band, .95 * band, z < 0 ? 0 : 1]
  },
  // changing files: slabs falling into a stack, the lowest one sinking away
  edit(i, n, x, y, z, t) {
    const s = t / 1.05, step = Math.floor(s), f = s - step, age = (((step - i % 6) % 6) + 6) % 6
    const j = Math.floor(i / 6), m = Math.ceil(n / 6), rows = n > 600 ? 5 : 2, cols = Math.ceil(m / rows)
    const col = Math.floor(j / rows), row = j % rows
    let level, alpha = 1
    if (age === 0) { level = 4 + 1.35 * (1 - smooth((f - .45) / .5)); alpha = smooth((f - .45) / .2) }
    else { level = 5 - age - smooth(f / .55); if (age === 5) alpha = 1 - smooth(f / .55) }
    const lit = age === 0 ? 1 : age === 1 ? mix(1, 0, smooth(f / .5)) : 0
    return [-.74 + 1.48 * col / (cols - 1), -.68 + level * .34 + (row - (rows - 1) / 2) * (rows === 2 ? .09 : .042),
      .42 + .05 * level + .38 * lit, .1 + .25 * lit, alpha]
  },
  // the web: nine bunches of dots going out and coming back
  web(i, n, x, y, z, t) {
    if (i % 4 === 0) return [x * .3, y * .3, .5 + .3 * Math.max(0, z), .1, 1]
    const k = Math.floor(frac(i * .6180339) * 9), j = frac(i * .4142135)
    const e = (1 - Math.cos((t / 3.2 - j * .09) * TAU)) / 2
    const a = k / 9 * TAU + t * .16, r = .35 + .76 * e * (1 - .42 * j), s = (rnd(i) - .5) * .11 * (1 - j * .5)
    return [Math.cos(a) * r - Math.sin(a) * s, Math.sin(a) * r + Math.cos(a) * s, .95 - .55 * j, .65 * (1 - j), 1]
  },
}
export const SHAPE_KEYS = Object.keys(SHAPES)

// life: 1 thinking .. 0 at rest; ring: 1 gathers the dots into a turning ring; burst: 1 lets them fall apart;
// read, edit, web: 1 gathers them into that shape
export function orb(g,cx,cy,R0,t,look){
  const{pts,pal,life,ring,dim,burst}=look
  const turn=Math.floor(t/THOUGHT),since=t-turn*THOUGHT-GATHER
  const gather=(since<0?smooth(since/GATHER+1):Math.exp(-since*5)*Math.cos(since*9))*life
  const R=R0*(1-.13*gather)*(1+.03*Math.sin(t*1.4)),strike=lightAt(turn*THOUGHT+GATHER,turn%2)
  const cyc=pal<0?[0,1,3]:[pal],now=cyc[turn%cyc.length],next=cyc[(turn+1)%cyc.length]
  const wave=since*1.5,fade=since<0?0:Math.exp(-since*.75)*life
  const yaw=t*.35,tilt=.38+.08*Math.sin(t*.4),sy=Math.sin(yaw),cy2=Math.cos(yaw),st=Math.sin(tilt),ct=Math.cos(tilt)
  const lights=[0,1].flatMap(k=>[[lightAt(t,k),life],[lightAt(t-.16,k),.6*life],[lightAt(t-.32,k),.3*life]])
  const dot=Math.max(1.15,R0/pts.length**.5*.4)
  const shaped=SHAPE_KEYS.filter(k=>look[k]>0),shape=shaped.reduce((m,k)=>Math.max(m,look[k]),0)
  for(let i=0;i<pts.length;i++){
    const[px,py,pz]=pts[i]
    let x=px*cy2+pz*sy,z1=pz*cy2-px*sy,y=py*ct-z1*st,z=py*st+z1*ct
    if(z<.03&&ring<.05&&shape<.05)continue
    let glow=0
    for(const[[lx,ly,lz],pw]of lights)glow=Math.max(glow,pw*Math.exp(-(1-Math.max(0,x*lx+y*ly+z*lz))/.035))
    const ang=Math.acos(Math.max(-1,Math.min(1,x*strike[0]+y*strike[1]+z*strike[2])))
    const crest=fade*Math.exp(-((ang-wave)**2)/.05)
    const lift=1+.085*swell(px,py,pz,t)*(.3+.7*life)+.1*glow+.17*crest
    glow=Math.max(glow,.75*crest)
    let v=.2+.42*Math.max(0,z)+.8*glow
    const x0=x,y0=y // on the sphere, before it swells
    let alpha=z<.03&&ring<.05?shape:1 // the far side fades in with a shape
    x*=lift;y*=lift
    if(ring>0){const a=i/pts.length*TAU*5+t*2.6,rr=.82+.17*rnd(i),head=((a/TAU)%1+1)%1
      x=mix(x,Math.cos(a)*rr,ring);y=mix(y,Math.sin(a)*rr*.94,ring);v=mix(v,.22+.62*(((a-t*5)%TAU+TAU)%TAU/TAU)**3,ring)}
    for(const k of shaped){const w=look[k],s=SHAPES[k](i,pts.length,x0,y0,z,t)
      x=mix(x,s[0],w);y=mix(y,s[1],w);v=mix(v,s[2],w);glow=mix(glow,s[3],w);alpha=mix(alpha,s[4],w)}
    if(burst>0){x*=1+burst*rnd(i)*.7;y*=1+burst*rnd(i+.4)*.7}
    if(alpha<=.01)continue
    g.globalAlpha=dim*alpha;g.fillStyle=shade(now,next,since<0?0:smooth((wave-ang)/.5+.5),v)
    g.beginPath();g.arc(cx+x*R,cy-y*R,dot*(1+.9*glow),0,TAU);g.fill()}
  const l=since/1.7
  if(l>0&&l<1&&life>.5)for(let k=0;k<9;k++){const s=turn*31+k,q=1+(.1+.2*rnd(s+.5))*Math.sin(Math.PI*l)*1.2,a=rnd(s)*TAU+(rnd(s+.3)-.5)*2.4*l
    g.globalAlpha=dim*(1-l*.7);g.fillStyle=shade(next,next,0,.85);g.beginPath();g.arc(cx+Math.cos(a)*R*q,cy-Math.sin(a)*R*q,dot*1.2,0,TAU);g.fill()}
  g.globalAlpha=1}

const rnd = n => { const h = Math.sin(n * 127.1 + 11.7) * 43758.5453; return h - Math.floor(h) }

// gives each agent its own moment in the cycle
export function phaseOf(id) {
  let h = 2166136261
  for (const c of id) h = Math.imul(h ^ c.charCodeAt(0), 16777619)
  return ((h >>> 0) % 18397) / 1000
}
