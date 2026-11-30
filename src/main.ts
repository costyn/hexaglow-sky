import { Program, createTarget, deleteTarget, type Target } from './gl';
import { BLUR_FS, COMPOSITE_FS, DOWNSAMPLE_FS, DOWNSAMPLE_MIX_FS } from './post';
import { ALL_IDS, CURATED, getPalette, paletteFromColors, paletteName, resolveWledId, type Palette } from './palettes';
import { WledSync } from './wled';
import common from './shaders/common.glsl?raw';
import latticeBloom from './shaders/latticeBloom.glsl?raw';
import chevronCascade from './shaders/chevronCascade.glsl?raw';
import sacredTunnel from './shaders/sacredTunnel.glsl?raw';
import triangleDrift from './shaders/triangleDrift.glsl?raw';
import kaleidoLattice from './shaders/kaleidoLattice.glsl?raw';
import hexagramMandala from './shaders/hexagramMandala.glsl?raw';
import hexGate from './shaders/hexGate.glsl?raw';
import octagrams from './shaders/octagrams.glsl?raw';
import shaderArt from './shaders/shaderArt.glsl?raw';
import latticeCurrent from './shaders/latticeCurrent.glsl?raw';
import universeWithin from './shaders/universeWithin.glsl?raw';
import voronoiDistances from './shaders/voronoiDistances.glsl?raw';
import moireLattice from './shaders/moireLattice.glsl?raw';
import hextile from './shaders/hextile.glsl?raw';
import ledWall from './shaders/ledWall.glsl?raw';
import calibration from './shaders/calibration.glsl?raw';
import { DEFAULT_QUAD, KeystoneEditor, warpMatrix, type Quad } from './keystone';

// speed: per-scene time multiplier (default 1.5); bloom: per-scene bloom amount (default 1)
const SCENES: { name: string; src: string; speed?: number; bloom?: number }[] = [
  { name: 'Lattice Bloom', src: latticeBloom },
  { name: 'Chevron Cascade', src: chevronCascade },
  { name: 'Sacred Tunnel', src: sacredTunnel },
  { name: 'Triangle Drift', src: triangleDrift },
  { name: 'Kaleido Lattice', src: kaleidoLattice },
  { name: 'Hexagram Mandala', src: hexagramMandala },
  { name: 'Hex Gate', src: hexGate },
  // Shadertoy ports: their look relies on plain clamping, so no bloom
  { name: 'Octagrams', src: octagrams, speed: 0.5, bloom: 0 },
  { name: 'Shader Art', src: shaderArt, speed: 1, bloom: 0 },
  { name: 'Lattice Current', src: latticeCurrent },
  { name: 'The Universe Within', src: universeWithin, speed: 1, bloom: 0 },
  { name: 'Voronoi Distances', src: voronoiDistances, speed: 1, bloom: 0 },
  { name: 'Moiré Lattice', src: moireLattice },
  { name: 'Hextile', src: hextile, speed: 0.5, bloom: 0 },
  { name: 'LED Wall', src: ledWall },
];

// ---------- settings (persisted) ----------
const DEFAULTS = {
  speed: 1, bright: 1, bloom: true, bloomLevel: 1, flipX: false, flipY: false, auto: true,
  sceneSecs: 50, sceneFade: 7, paletteSecs: 90, paletteFade: 8, wled: '', renderScale: 1,
  quad: DEFAULT_QUAD.map((p) => [...p]) as Quad, zoom: 1,
};
type Settings = typeof DEFAULTS;
const settings: Settings = { ...DEFAULTS, ...JSON.parse(localStorage.getItem('ceiling-settings') || '{}') };
const params = new URLSearchParams(location.search);
if (params.has('wled')) settings.wled = params.get('wled')!;
if (params.has('speed')) settings.speed = +params.get('speed')!;
if (params.has('scale')) settings.renderScale = +params.get('scale')!;
const save = () => localStorage.setItem('ceiling-settings', JSON.stringify(settings));

// ---------- GL setup ----------
const canvas = document.getElementById('c') as HTMLCanvasElement;
const gl = canvas.getContext('webgl2', { antialias: false, alpha: false, powerPreference: 'high-performance' })!;
if (!gl) throw new Error('WebGL2 not available');
const hdr = !!gl.getExtension('EXT_color_buffer_float');
gl.getExtension('OES_texture_float_linear');

// Every scene is evaluated in "ceiling space": projector pixel -> keystone homography -> p.
const sceneFS = (src: string) => `#version 300 es
precision highp float;
out vec4 outColor;
uniform mat3 uWarp;
uniform vec2 uFlip;
uniform float uZoom;
${common}
${src}
void main() {
  vec3 h = uWarp * vec3(gl_FragCoord.xy / uRes, 1.0);
  if (h.z <= 1e-5) { outColor = vec4(0.0, 0.0, 0.0, 1.0); return; } // beyond the horizon
  vec2 p = h.xy / h.z;
  p = mix(p, -p, uFlip) * uZoom;
  vec2 fw = fwidth(p);
  PX = max(0.70710678 * length(fw), 1e-6);
  vec3 col = scene(p, uTime) * (1.0 - smoothstep(4.0, 8.0, length(p)));
  outColor = vec4(max(col, 0.0), 1.0);
}`;
const sceneProgs = SCENES.map((s) => new Program(gl, sceneFS(s.src), s.name));
const calibProg = new Program(gl, sceneFS(calibration), 'calibration');
const downMix = new Program(gl, DOWNSAMPLE_MIX_FS, 'downsample-mix');
const down = new Program(gl, DOWNSAMPLE_FS, 'downsample');
const blur = new Program(gl, BLUR_FS, 'blur');
const composite = new Program(gl, COMPOSITE_FS, 'composite');

const paletteTex = (() => {
  const t = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return t;
})();

let W = 0, H = 0;
let sceneA: Target, sceneB: Target, b1: Target, b1t: Target, b2: Target, b2t: Target;
function resize() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.round(canvas.clientWidth * dpr), h = Math.round(canvas.clientHeight * dpr);
  // cap total pixels around 1080p for steady frame rates
  const cap = Math.min(1, Math.sqrt((1920 * 1200) / (w * h))) * settings.renderScale;
  const nw = Math.max(2, Math.round(w * cap)), nh = Math.max(2, Math.round(h * cap));
  if (nw === W && nh === H) return;
  W = nw; H = nh;
  canvas.width = W; canvas.height = H;
  [sceneA, sceneB, b1, b1t, b2, b2t].forEach((t) => deleteTarget(gl, t));
  sceneA = createTarget(gl, W, H, hdr);
  sceneB = createTarget(gl, W, H, hdr);
  const w1 = Math.ceil(W / 4), h1 = Math.ceil(H / 4);
  b1 = createTarget(gl, w1, h1, hdr); b1t = createTarget(gl, w1, h1, hdr);
  const w2 = Math.ceil(w1 / 4), h2 = Math.ceil(h1 / 4);
  b2 = createTarget(gl, w2, h2, hdr); b2t = createTarget(gl, w2, h2, hdr);
}
window.addEventListener('resize', resize);
resize();

// ---------- HUD ----------
const hud = document.getElementById('hud')!;
const help = document.getElementById('help')!;
let hudTimer = 0;
const barMsg = document.getElementById('barmsg')!;
function show(msg: string) {
  hud.textContent = msg;
  barMsg.textContent = msg; // the touch bar's status line
  hud.classList.add('show');
  clearTimeout(hudTimer);
  hudTimer = window.setTimeout(() => { if (!keystone.active) hud.classList.remove('show'); }, 3500);
}
// ---------- palette state (crossfades on the CPU, like WLED's palette blending) ----------
const palNow = new Float32Array(256 * 3);
let palFrom = new Float32Array(256 * 3);
let palTo: Palette;
let palT = 1, palDur = 1;
let palIdx = 0; // index into ALL_IDS for manual stepping
const palBytes = new Uint8Array(256 * 4);

function setPalette(p: Palette, fadeSecs: number) {
  palFrom = palNow.slice();
  palTo = p;
  palT = 0;
  palDur = Math.max(0.01, fadeSecs);
  const i = ALL_IDS.indexOf(p.id);
  if (i >= 0) palIdx = i;
  show(`palette  ${p.id} · ${p.name}`);
}
function updatePalette(dt: number) {
  if (palT >= 1 && palBytes[3] === 255) return;
  palT = Math.min(1, palT + dt / palDur);
  const e = palT * palT * (3 - 2 * palT);
  for (let i = 0; i < 256 * 3; i++) palNow[i] = palFrom[i] + (palTo.lut[i] - palFrom[i]) * e;
  for (let i = 0; i < 256; i++) {
    palBytes[i * 4] = palNow[i * 3] * 255;
    palBytes[i * 4 + 1] = palNow[i * 3 + 1] * 255;
    palBytes[i * 4 + 2] = palNow[i * 3 + 2] * 255;
    palBytes[i * 4 + 3] = 255;
  }
  gl.bindTexture(gl.TEXTURE_2D, paletteTex);
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, 1, gl.RGBA, gl.UNSIGNED_BYTE, palBytes);
}
const randomPalette = () => {
  let id: number;
  do id = CURATED[Math.floor(Math.random() * CURATED.length)];
  while (palTo && id === palTo.id);
  return getPalette(id)!;
};
{
  const first = getPalette(18)!; // Analogous: the blue→red of the booth
  palNow.set(first.lut);
  palTo = first;
  palT = 0; palDur = 0.01;
}

// ---------- scene state ----------
let cur = Number(params.get('scene') ?? Math.floor(Math.random() * SCENES.length)) % SCENES.length;
let next = -1;
let curSeed = Math.random() * 10, nextSeed = 0;
let sceneT = 0, mixT = 0;
// Manual skips fade quickly; the slow fade is for the auto-cycle.
const MANUAL_FADE = 0.8;
let fadeSecs = 1;
function goScene(i: number, fade = MANUAL_FADE) {
  i = ((i % SCENES.length) + SCENES.length) % SCENES.length;
  if (next >= 0) { // interrupting a fade: keep whichever scene is mostly visible
    if (mixT >= 0.5) { cur = next; curSeed = nextSeed; }
    next = -1;
  }
  if (i === cur) return;
  next = i; nextSeed = Math.random() * 10; mixT = 0; sceneT = 0; fadeSecs = fade;
  show(`scene  ${i + 1} · ${SCENES[i].name}`);
}

// ---------- WLED sync ----------
const wled = new WledSync(
  (e) => {
    const id = resolveWledId(e.pal);
    const p = id >= 2 && id <= 5 ? paletteFromColors(id, e.cols) : getPalette(id);
    if (p) setPalette(p, Math.max(e.transitionMs / 1000, 1.5));
    else show(`WLED palette ${e.pal} (${paletteName(e.pal)}) not available here`);
  },
  (s, host) => show(`WLED ${host}: ${s}`),
);
if (settings.wled) wled.connect(settings.wled);
const wledActive = () => wled.status !== 'off';

let idleTimer = 0;
window.addEventListener('mousemove', () => {
  document.body.classList.remove('idle');
  clearTimeout(idleTimer);
  idleTimer = window.setTimeout(() => document.body.classList.add('idle'), 2000);
});

// ---------- controls ----------
let blackout = false, master = 1;
const keystone = new KeystoneEditor(settings.quad, () => { save(); showZoom(); }, {
  get: () => settings.zoom,
  set: (v) => { settings.zoom = v; },
});
const showZoom = () => { if (keystone.active) show(`${KEYSTONE_HELP}\npattern size ×${(1 / settings.zoom).toFixed(2)}`); };
const KEYSTONE_HELP = 'KEYSTONE  drag the 4 corners until squares look square & the circle round on the ceiling'
  + (matchMedia('(pointer: coarse)').matches
    ? '\ndrag anywhere: moves the nearest corner · pinch: pattern size'
    : '\nTab: next corner · arrows: nudge (Shift = more) · +/−: pattern size · R: reset · K/Esc/Enter: done');
function keystoneKey(k: string, shift = false): boolean {
  const step = shift ? 0.01 : 0.002;
  if (k === 'k' || k === 'Escape' || k === 'Enter') { keystone.toggle(false); show('keystone saved'); }
  else if (k === 'Tab') { keystone.selected = (keystone.selected + 1) % 4; keystone.render(); }
  else if (k === 'ArrowLeft') keystone.nudge(-step, 0);
  else if (k === 'ArrowRight') keystone.nudge(step, 0);
  else if (k === 'ArrowUp') keystone.nudge(0, step);
  else if (k === 'ArrowDown') keystone.nudge(0, -step);
  else if (k === '+' || k === '=') settings.zoom = Math.max(0.3, settings.zoom / 1.05);
  else if (k === '-' || k === '_') settings.zoom = Math.min(3, settings.zoom * 1.05);
  else if (k === 'r') { settings.quad = DEFAULT_QUAD.map((p) => [...p]) as Quad; settings.zoom = 1; keystone.setQuad(settings.quad); }
  else return false;
  if (keystone.active) show(`${KEYSTONE_HELP}\npattern size ×${(1 / settings.zoom).toFixed(2)}`);
  return true;
}
// Every control is a key; the touch bar sends the same keys. Returns true if handled.
function doKey(k: string, shift = false): boolean {
  if (keystone.active) { const done = keystoneKey(k, shift); if (done) save(); return done; }
  if (k === 'k') { help.classList.remove('show'); keystone.toggle(true); show(KEYSTONE_HELP); return true; }
  if (k === ' ' || k === 'ArrowRight') goScene((next >= 0 ? next : cur) + 1);
  else if (k === 'ArrowLeft') goScene((next >= 0 ? next : cur) - 1);
  else if (/^[0-9]$/.test(k)) { const n = k === '0' ? 10 : +k; if (n <= SCENES.length) goScene(n - 1); }
  else if (k === 'p' || k === ']') setPalette(getPalette(ALL_IDS[(palIdx + 1) % ALL_IDS.length])!, 2);
  else if (k === '[') setPalette(getPalette(ALL_IDS[(palIdx - 1 + ALL_IDS.length) % ALL_IDS.length])!, 2);
  else if (k === 'a') { settings.auto = !settings.auto; show(`auto-cycle ${settings.auto ? 'on' : 'off'}`); }
  else if (k === 'ArrowUp') { settings.speed = Math.min(4, +(settings.speed * 1.15).toFixed(3)); show(`speed ×${settings.speed.toFixed(2)}`); }
  else if (k === 'ArrowDown') { settings.speed = Math.max(0.1, +(settings.speed / 1.15).toFixed(3)); show(`speed ×${settings.speed.toFixed(2)}`); }
  else if (k === '+' || k === '=') { settings.bright = Math.min(3, settings.bright + 0.1); show(`brightness ${settings.bright.toFixed(1)}`); }
  else if (k === '-' || k === '_') { settings.bright = Math.max(0.1, settings.bright - 0.1); show(`brightness ${settings.bright.toFixed(1)}`); }
  else if (k === 'b') { blackout = !blackout; show(blackout ? 'blackout' : 'lights up'); }
  else if (k === 'f') {
    if (!document.fullscreenEnabled) show('fullscreen not available here — on iPhone: Share → Add to Home Screen');
    else if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen();
  }
  else if (k === 'q') {
    settings.renderScale = settings.renderScale > 0.9 ? 0.75 : settings.renderScale > 0.6 ? 0.5 : 1;
    show(`quality ${Math.round(settings.renderScale * 100)}%`);
  }
  else if (k === 'x') { settings.flipX = !settings.flipX; show(`mirror X ${settings.flipX ? 'on' : 'off'}`); }
  else if (k === 'y') { settings.flipY = !settings.flipY; show(`mirror Y ${settings.flipY ? 'on' : 'off'}`); }
  else if (k === 'l') { settings.bloom = !settings.bloom; show(`bloom ${settings.bloom ? `on ${Math.round(settings.bloomLevel * 100)}%` : 'off'}`); }
  else if (k === ',' || k === '<' || k === '.' || k === '>') {
    const up = k === '.' || k === '>';
    settings.bloomLevel = Math.round(Math.min(2, Math.max(0, settings.bloomLevel + (up ? 0.1 : -0.1))) * 10) / 10;
    settings.bloom = true;
    show(`bloom ${Math.round(settings.bloomLevel * 100)}%`);
  }
  else if (k === 'h' || k === '?') help.classList.toggle('show');
  else if (k === 'Escape') help.classList.remove('show');
  else if (k === 'w') {
    const v = prompt('WLED IP / hostname for palette sync (empty = off)', settings.wled);
    if (v !== null) { settings.wled = v.trim(); settings.wled ? wled.connect(settings.wled) : wled.disconnect(); }
  } else return false;
  save();
  return true;
}
window.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (doKey(e.key, e.shiftKey) && ['Tab', ' ', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) e.preventDefault();
});

// ---------- touch controls (phones/tablets, or a mouse click) ----------
const bar = document.getElementById('bar')!;
const kbar = document.getElementById('kbar')!;
let barTimer = 0;
function showBar(on: boolean) {
  document.body.classList.toggle('ui', on);
  clearTimeout(barTimer);
  if (on) barTimer = window.setTimeout(() => showBar(false), 6000);
}
canvas.addEventListener('click', () => showBar(!document.body.classList.contains('ui')));
function pressButton(b: HTMLButtonElement) {
  doKey(b.dataset.k!);
  if (!keystone.active) showBar(true); // keep the bar up while using it
  syncKeystoneBar();
}
for (const b of document.querySelectorAll<HTMLButtonElement>('#bar button, #kbar button')) {
  if (b.hasAttribute('data-repeat')) {
    // ± buttons repeat while held
    let t = 0;
    const stop = () => { clearTimeout(t); clearInterval(t); t = 0; };
    b.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      stop();
      pressButton(b);
      t = window.setTimeout(() => { t = window.setInterval(() => pressButton(b), 80); }, 400);
    });
    for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) b.addEventListener(ev, stop);
    b.addEventListener('click', (e) => e.stopPropagation());
  } else {
    b.addEventListener('click', (e) => { e.stopPropagation(); pressButton(b); });
  }
}
function syncKeystoneBar() {
  kbar.classList.toggle('show', keystone.active);
  if (keystone.active) showBar(false);
}
window.addEventListener('keydown', syncKeystoneBar);

// ---------- keep the screen awake (phones, and laptops driving a projector) ----------
let wakeLock: { release(): Promise<void>; addEventListener(t: string, f: () => void): void } | null = null;
async function keepAwake() {
  const wl = (navigator as unknown as { wakeLock?: { request(t: 'screen'): Promise<typeof wakeLock> } }).wakeLock;
  if (!wl || wakeLock || document.visibilityState !== 'visible') return;
  try {
    wakeLock = await wl.request('screen');
    wakeLock?.addEventListener('release', () => { wakeLock = null; });
  } catch { /* not allowed until a user gesture; retried on the next tap */ }
}
document.addEventListener('pointerdown', keepAwake);
document.addEventListener('visibilitychange', keepAwake);
keepAwake();

// ---------- render loop ----------
let time = Math.random() * 1000;
let palClock = 0;
let last = performance.now();

function drawScene(i: number, seed: number, target: Target) {
  gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
  gl.viewport(0, 0, target.w, target.h);
  const prog = i < 0 ? calibProg : sceneProgs[i];
  prog.use().f('uTime', i < 0 ? time : time * (SCENES[i].speed ?? 1.5)).f('uRes', target.w, target.h).f('uSeed', seed).tex('uPalette', 0, paletteTex)
    .m3('uWarp', warpMatrix(settings.quad, W / H)).f('uZoom', settings.zoom)
    .f('uFlip', settings.flipX ? 1 : 0, settings.flipY ? 1 : 0);
  if (i < 0) prog.f('uAspect', W / H);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
}
function pass(p: Program, out: Target | null, w: number, h: number) {
  gl.bindFramebuffer(gl.FRAMEBUFFER, out ? out.fbo : null);
  gl.viewport(0, 0, w, h);
  p.f('uOutRes', w, h);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
}

function frame(now: number) {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  time += dt * settings.speed;
  resize();

  // director (paused while calibrating, so nothing fades over the keystone grid)
  const calib = keystone.active;
  if (!calib) sceneT += dt;
  if (settings.auto && next < 0 && sceneT > settings.sceneSecs) {
    let n: number;
    do n = Math.floor(Math.random() * SCENES.length); while (n === cur);
    goScene(n, settings.sceneFade);
  }
  if (next >= 0 && !calib) {
    mixT += dt / fadeSecs;
    if (mixT >= 1) { cur = next; curSeed = nextSeed; next = -1; mixT = 0; }
  }
  if (!calib) palClock += dt;
  if (settings.auto && !calib && !wledActive() && palClock > settings.paletteSecs) {
    palClock = 0;
    setPalette(randomPalette(), settings.paletteFade);
  }
  updatePalette(dt);
  master += ((blackout ? 0 : 1) - master) * Math.min(1, dt * 1.5);

  const mix = next >= 0 && !calib ? mixT * mixT * (3 - 2 * mixT) : 0;
  if (calib) drawScene(-1, 0, sceneA);
  else drawScene(cur, curSeed, sceneA);
  if (next >= 0 && !calib) drawScene(next, nextSeed, sceneB);

  // per-scene bloom amount, crossfaded along with the scenes
  const sceneBloom = (i: number) => (calib ? 1 : SCENES[i].bloom ?? 1);
  const bloomLevel = settings.bloom ? settings.bloomLevel : 0;
  // Scenes made for bloom look dim without it, so they get up to a 3x boost as bloom goes
  // from 100% down to off (no boost at 100% and above).
  const sceneGain = (i: number) => (!calib && sceneBloom(i) > 0 ? 1 + 2 * (1 - Math.min(1, bloomLevel)) : 1);
  const mixed = (f: (i: number) => number) => (next >= 0 ? f(cur) + (f(next) - f(cur)) * mix : f(cur));
  const bloomAmt = 0.9 * bloomLevel * mixed(sceneBloom);
  const gain = mixed(sceneGain);
  if (bloomAmt > 0) {
    downMix.use().tex('uA', 0, sceneA.tex).tex('uB', 1, sceneB.tex).f('uMix', mix).f('uTexel', 1 / W, 1 / H);
    pass(downMix, b1, b1.w, b1.h);
    blur.use().tex('uSrc', 0, b1.tex).f('uDir', 1 / b1.w, 0); pass(blur, b1t, b1.w, b1.h);
    blur.use().tex('uSrc', 0, b1t.tex).f('uDir', 0, 1 / b1.h); pass(blur, b1, b1.w, b1.h);
    down.use().tex('uSrc', 0, b1.tex).f('uTexel', 1 / b1.w, 1 / b1.h); pass(down, b2, b2.w, b2.h);
    for (let i = 0; i < 2; i++) {
      blur.use().tex('uSrc', 0, b2.tex).f('uDir', (1 + i) / b2.w, 0); pass(blur, b2t, b2.w, b2.h);
      blur.use().tex('uSrc', 0, b2t.tex).f('uDir', 0, (1 + i) / b2.h); pass(blur, b2, b2.w, b2.h);
    }
  }
  composite.use()
    .tex('uA', 0, sceneA.tex).tex('uB', 1, sceneB.tex).tex('uBloom1', 2, b1.tex).tex('uBloom2', 3, b2.tex)
    .f('uMix', mix).f('uBloom', bloomAmt).f('uBright', settings.bright * gain).f('uMaster', master)
    .f('uEdge', 0.03);
  pass(composite, null, W, H);

  requestAnimationFrame(frame);
}
show(`scene  ${cur + 1} · ${SCENES[cur].name}     (${matchMedia('(pointer: coarse)').matches ? 'tap for controls' : 'H for help · click for controls'})`);
requestAnimationFrame(frame);

// expose for debugging in the console
(window as any).ceiling = { settings, goScene, wled };
