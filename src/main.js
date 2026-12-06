import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { Sky } from 'three/addons/objects/Sky.js';
import { CSS2DRenderer, CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { buildAircraft, buildGlassRoof } from './aircraft.js';
import { buildCabin, CLASSES } from './cabin.js';
import { CloudSea } from './clouds.js';
import { FLOOR_Y, CABIN_Z0, CABIN_Z1, CUT_HEIGHT, LENGTH } from './dims.js';

// ------------------------------------------------------------------ renderer
const app = document.getElementById('app');
const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 0.55;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.localClippingEnabled = true;
app.appendChild(renderer.domElement);

const labelRenderer = new CSS2DRenderer();
labelRenderer.setSize(window.innerWidth, window.innerHeight);
labelRenderer.domElement.className = 'labels';
app.appendChild(labelRenderer.domElement);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(42, window.innerWidth / window.innerHeight, 0.05, 14000);

// ------------------------------------------------------------------ sky + sun
const sunDir = new THREE.Vector3().setFromSphericalCoords(1, THREE.MathUtils.degToRad(90 - 38), THREE.MathUtils.degToRad(-130));
const sky = new Sky();
sky.scale.setScalar(12000);
const su = sky.material.uniforms;
su.turbidity.value = 1.6;
su.rayleigh.value = 1.1;
su.mieCoefficient.value = 0.003;
su.mieDirectionalG.value = 0.82;
su.sunPosition.value.copy(sunDir);
scene.add(sky);

// image-based lighting from the same sky
const pmrem = new THREE.PMREMGenerator(renderer);
const envScene = new THREE.Scene();
const envSky = new Sky();
envSky.scale.setScalar(1000);
Object.assign(envSky.material.uniforms.sunPosition.value, sunDir);
for (const k of ['turbidity', 'rayleigh', 'mieCoefficient', 'mieDirectionalG']) envSky.material.uniforms[k].value = su[k].value;
envScene.add(envSky);
// a bright cloud floor in the environment so the belly picks up bounce light
const envFloor = new THREE.Mesh(new THREE.PlaneGeometry(4000, 4000), new THREE.MeshBasicMaterial({ color: 0xd8dfe8, side: THREE.DoubleSide }));
envFloor.rotation.x = -Math.PI / 2; envFloor.position.y = -60;
envScene.add(envFloor);
let envRT = pmrem.fromScene(envScene, 0.02);
scene.environment = envRT.texture;
scene.environmentIntensity = 0.9;

const sun = new THREE.DirectionalLight(0xfff4e6, 3.2);
sun.castShadow = true;
sun.shadow.mapSize.set(4096, 4096);
const sc = sun.shadow.camera;
sc.left = -42; sc.right = 42; sc.top = 42; sc.bottom = -42; sc.near = 1; sc.far = 260;
sun.shadow.bias = -0.0004;
sun.shadow.normalBias = 0.025;
scene.add(sun, sun.target);
const hemi = new THREE.HemisphereLight(0xcfe0ff, 0xe9edf2, 0.55);
scene.add(hemi);

// ------------------------------------------------------------------ aircraft
const aircraft = new THREE.Group();
aircraft.name = 'aircraft';
scene.add(aircraft);
const airframe = buildAircraft({ livery: new URLSearchParams(location.search).get('livery') || 'ana' });
const cabin = buildCabin();
aircraft.add(airframe.group, cabin.group);

// cutaway clipping: removes everything above the cut plane between the
// flight-deck bulkhead and the fin root (planes intersect -> clip only the box)
const cutPlane = new THREE.Plane(new THREE.Vector3(0, -1, 0), 1e4);
const clipPlanes = [
  cutPlane,
  new THREE.Plane(new THREE.Vector3(0, 0, 1), -CABIN_Z1), // negative (clipped) for z < CABIN_Z1
  new THREE.Plane(new THREE.Vector3(0, 0, -1), CABIN_Z0),  // negative (clipped) for z > CABIN_Z0
];
for (const m of [...airframe.clipMaterials, ...cabin.clipMaterials]) {
  m.clippingPlanes = clipPlanes;
  m.clipIntersection = true;
  m.clipShadows = true;
}

// clear glass roof over the cutaway, shown in the top-down view
const glassRoof = buildGlassRoof(CABIN_Z0, CABIN_Z1, FLOOR_Y + CUT_HEIGHT);
glassRoof.visible = false;
aircraft.add(glassRoof);

const clouds = new CloudSea(scene, sunDir);

// ambient occlusion for the top-down view (contact shadows between seats)
const composer = new EffectComposer(renderer);
composer.addPass(new RenderPass(scene, camera));
const gtao = new GTAOPass(scene, camera, window.innerWidth, window.innerHeight);
gtao.normalMaterial.clippingPlanes = clipPlanes;
gtao.normalMaterial.clipIntersection = true;
gtao.updateGtaoMaterial({ radius: 0.6, distanceExponent: 1.5, thickness: 2, scale: 1.2, samples: 16 });
gtao.blendIntensity = 0.9;
composer.addPass(gtao);
// The AO normal/depth pass draws everything with one override material, which
// turns the cloud wisps (sprites) into flat opaque rectangles and the cloud
// layers into solid planes. Keep the sky and clouds out of that pass.
{
  const aoOverride = gtao.renderOverride.bind(gtao);
  gtao.renderOverride = (...args) => {
    const c = clouds.group.visible, k = sky.visible;
    clouds.group.visible = false; sky.visible = false;
    aoOverride(...args);
    clouds.group.visible = c; sky.visible = k;
  };
}
// Guard the bloom chain: a single NaN/Inf pixel otherwise blooms into black
// squares on some GPUs. Clamp HDR too.
const sanitize = new ShaderPass({
  uniforms: { tDiffuse: { value: null } },
  vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
  fragmentShader: `uniform sampler2D tDiffuse; varying vec2 vUv;
    void main(){
      vec4 c = texture2D(tDiffuse, vUv);
      if (any(isnan(c)) || any(isinf(c))) c = vec4(0.0, 0.0, 0.0, 1.0);
      gl_FragColor = vec4(clamp(c.rgb, 0.0, 32.0), 1.0);
    }`,
});
composer.addPass(sanitize);
// glow on the brightest lights (windows, cabin lamps, nav lights); off by day
const bloom = new UnrealBloomPass(new THREE.Vector2(window.innerWidth, window.innerHeight), 0, 0.6, 0.7);
composer.addPass(bloom);
composer.addPass(new OutputPass());

// camera finish for the aerial view: slight lens fringing, vignette, a gentle
// grade (cool shadows, warm highlights) and fine film grain
const photoFinish = new ShaderPass({
  uniforms: { tDiffuse: { value: null }, uTime: { value: 0 }, uRes: { value: new THREE.Vector2(1, 1) } },
  vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
  fragmentShader: `
    uniform sampler2D tDiffuse; uniform float uTime; uniform vec2 uRes; varying vec2 vUv;
    float hash(vec2 p){ p = fract(p * vec2(443.897, 441.423)); p += dot(p, p.yx + 19.19); return fract((p.x + p.y) * p.x); }
    void main(){
      vec2 c = vUv - 0.5;
      vec2 aspect = vec2(uRes.x / uRes.y, 1.0);
      float r = length(c * aspect);
      vec2 off = c * 0.0016 * r;
      vec3 col;
      col.r = texture2D(tDiffuse, vUv - off).r;
      col.g = texture2D(tDiffuse, vUv).g;
      col.b = texture2D(tDiffuse, vUv + off).b;
      float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
      col = mix(col, col * vec3(0.96, 0.99, 1.05), 1.0 - smoothstep(0.0, 0.5, l));
      col = mix(col, col * vec3(1.03, 1.0, 0.96), smoothstep(0.55, 1.0, l));
      col = mix(vec3(l), col, 1.06);                       // a touch more saturation
      col = col * col * (3.0 - 2.0 * col) * 0.18 + col * 0.82; // soft S-curve
      col *= mix(1.0, smoothstep(1.05, 0.25, r), 0.28);   // vignette
      float g = hash(vUv * uRes + fract(uTime) * 91.7) - 0.5;
      col += g * 0.028 * (1.0 - l * 0.6);                  // grain, stronger in shadows
      gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
    }`,
});
composer.addPass(photoFinish);
photoFinish.uniforms.uRes.value.set(window.innerWidth * renderer.getPixelRatio(), window.innerHeight * renderer.getPixelRatio());

// ------------------------------------------------------------------ labels
const labelObjects = [];
for (const l of cabin.labels) {
  const el = document.createElement('div');
  el.className = 'zone-label' + (l.small ? ' small' : '');
  if (l.cls) el.style.setProperty('--accent', CLASSES[l.cls].accent);
  el.textContent = l.text;
  const o = new CSS2DObject(el);
  o.position.copy(l.pos);
  o.visible = false;
  aircraft.add(o);
  labelObjects.push(o);
}

// ------------------------------------------------------------------ controls
const controls = new OrbitControls(camera, labelRenderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.maxDistance = 600;

const VIEWS = {
  exterior: { pos: new THREE.Vector3(-58, 9, -30), target: new THREE.Vector3(0, -0.5, 33) },
  cabin: { pos: new THREE.Vector3(17, 21, -2), target: new THREE.Vector3(0, FLOOR_Y, 24) },
};
camera.position.copy(VIEWS.exterior.pos);
controls.target.copy(VIEWS.exterior.target);

let mode = 'exterior';
let cutTarget = 1e4;      // where the cut plane is heading
let cutCurrent = 40;      // animated value (absolute y)
let swayAmt = 1;          // aircraft sway, faded out while inside
let tween = null;

function flyTo(pos, target, dur = 1.4) {
  tween = {
    p0: camera.position.clone(), t0: controls.target.clone(),
    p1: pos.clone(), t1: target.clone(), t: 0, dur,
  };
}

function setMode(m, opts = {}) {
  mode = m;
  document.body.dataset.mode = m;
  for (const b of document.querySelectorAll('[data-view]')) b.setAttribute('aria-pressed', String(b.dataset.view === m));
  const cut = m === 'cabin' || m === 'photo' || m === 'film';
  cutTarget = cut ? FLOOR_Y + CUT_HEIGHT : 1e4;
  if (cut && cutCurrent > 30) cutCurrent = 8;
  if (m === 'photo') cutCurrent = cutTarget;
  glassRoof.visible = m === 'photo' || m === 'film';
  gtao.enabled = m !== 'exterior'; // contact shadows only matter in the cabin views
  clouds.setAerial(m === 'photo' ? true : m === 'film' ? 4 : false);
  camera.near = m === 'photo' ? 20 : m === 'film' ? 0.1 : 0.05;
  for (const o of labelObjects) o.visible = m === 'cabin';
  controls.enabled = m !== 'photo' && m !== 'film';
  camera.up.set(0, 1, 0);
  if (m === 'photo') { tween = null; framePhoto(); }
  controls.minDistance = m === 'seat' ? 0.01 : 4;
  controls.enablePan = m !== 'seat';
  controls.rotateSpeed = m === 'seat' ? -0.35 : 1;
  controls.enableZoom = m !== 'seat';
  camera.fov = m === 'seat' ? 68 : m === 'photo' ? 14 : 42;
  camera.updateProjectionMatrix();
  if (m === 'photo') framePhoto();
  if (!opts.keepCamera) {
    if (m === 'exterior') flyTo(VIEWS.exterior.pos, VIEWS.exterior.target, 1.8);
    if (m === 'cabin') flyTo(VIEWS.cabin.pos, VIEWS.cabin.target, 1.8);
  }
}

/** Straight-down aerial framing, nose at the top, whole aircraft in frame. */
function framePhoto() {
  const zc = LENGTH / 2;
  const halfLen = LENGTH / 2 + 1.5;
  const halfFov = THREE.MathUtils.degToRad(camera.fov / 2);
  const dist = halfLen / Math.tan(halfFov);
  camera.up.set(0, 0, -1);
  camera.position.set(0, dist, zc);
  camera.lookAt(0, 0, zc);
  controls.target.set(0, 0, zc);
}

// ------------------------------------------------------------------ seats API
const seats = cabin.seats;
const byId = new Map(seats.map((s) => [s.id, s]));
const WHITE = new THREE.Color(1, 1, 1);
const HILITE = new THREE.Color(1.9, 1.45, 0.55);
const HOVER = new THREE.Color(1.35, 1.35, 1.6);
let selected = null;
let hovered = null;

function paintSeat(seat, color) {
  seat.mesh.setColorAt(seat.instanceId, color);
  seat.mesh.instanceColor.needsUpdate = true;
}

function selectSeat(seat, { focus = true } = {}) {
  if (selected && selected !== seat) paintSeat(selected, WHITE);
  selected = seat;
  if (!seat) { renderInfo(null); return; }
  paintSeat(seat, HILITE);
  renderInfo(seat);
  if (focus) {
    if (mode !== 'cabin') setMode('cabin', { keepCamera: true });
    const t = seat.floor.clone();
    t.y += 0.6;
    const offset = new THREE.Vector3(5.5, 7.5, -6.5);
    if (seat.floor.x > 0.3) offset.x *= 1; else if (seat.floor.x < -0.3) offset.x *= -1;
    flyTo(t.clone().add(offset), t, 1.3);
  }
}

function sitIn(seat) {
  if (!seat) return;
  selectSeat(seat, { focus: false });
  setMode('seat', { keepCamera: true });
  const eye = seat.eye();
  const look = eye.clone().addScaledVector(seat.facing(), 0.05);
  look.y += 0.004; // look very slightly up, over the seat ahead
  flyTo(eye, look, 1.6);
}

function findSeat(query) {
  const q = String(query).trim().toUpperCase().replace(/\s+/g, '');
  return byId.get(q) || null;
}

// public, for the console and for tests
window.cabin = {
  seats,
  findSeat,
  select: (id) => { const s = findSeat(id); if (s) selectSeat(s); return s; },
  sit: (id) => { const s = findSeat(id); if (s) sitIn(s); return s; },
  view: (m) => setMode(m),
  summary: () => Object.fromEntries(Object.keys(CLASSES).map((c) => [c, seats.filter((s) => s.cabin === c).length])),
};

// ------------------------------------------------------------------ UI
const info = document.getElementById('seat-info');
const tooltip = document.getElementById('tooltip');

function describe(seat) {
  const label = CLASSES[seat.cabin].label;
  const p = seat.position === 'sofa' ? 'sofa seat' : `${seat.position} seat`;
  const pos = p[0].toUpperCase() + p.slice(1);
  return { label, pos };
}

// Luxury copy for each cabin: the card text and what the seat card lists.
const CABIN_COPY = {
  First: {
    name: 'First', layout: '1-2-1 · The Suite', accent: '#e8d3a6',
    note: 'A private suite with a sliding door, a 43-inch screen and a bed that unfolds over the ottoman.',
    features: ['Private suite with a closing door', '43-inch screen in a dark-wood surround', 'Fully flat bed with ottoman', 'Window-side console and controls'],
  },
  Business: {
    name: 'Business', layout: '1-2-1 · The Room', accent: '#c9a77a',
    note: 'A wide, fully flat seat in its own room, alternating forward- and rear-facing.',
    features: ['Wide bench seat that becomes a flat bed', '24-inch screen above the ottoman', 'Console with a wood-grain top'],
  },
  Premium: {
    name: 'Premium Economy', layout: '2-4-2', accent: '#b8bcc4',
    note: 'Extra width, a fold-down leg rest and a 13-inch screen, with a metre between rows.',
    features: ['Fold-down leg rest', 'Winged headrest', '13-inch seatback screen'],
  },
  Economy: {
    name: 'Economy', layout: '3-4-3', accent: '#7f9ad1',
    note: 'A supportive seat with 0.87 m of pitch, a winged headrest and a 13-inch screen.',
    features: ['Winged headrest with leather flap', '13-inch seatback screen', 'Pillow at every seat'],
  },
};

function renderInfo(seat) {
  if (!seat) {
    info.hidden = true;
    setActiveCabin(null);
    return;
  }
  const { label, pos } = describe(seat);
  const copy = CABIN_COPY[seat.cabin];
  info.hidden = false;
  info.style.setProperty('--accent', copy.accent);
  info.querySelector('.si-id').textContent = seat.id;
  info.querySelector('.si-class').textContent = copy.name || label;
  info.querySelector('.si-row').textContent = seat.row;
  info.querySelector('.si-letter').textContent = seat.letter;
  info.querySelector('.si-pos').textContent = pos.replace(/ seat$/i, '');
  const feats = [...copy.features];
  if (seat.cabin === 'Business') feats.unshift(seat.yaw ? 'Faces the tail, in a nested pair' : 'Faces forward, in a nested pair');
  info.querySelector('.si-features').innerHTML = feats.map((f) => `<li>${f}</li>`).join('');
  info.querySelector('.si-zone').textContent = seat.zone.replace(/, (rear|forward)-facing$/, '');
  info.querySelector('.si-pitch').textContent = seat.cabin === 'First'
    ? `${seat.pitch.toFixed(2)} m suite` : seat.cabin === 'Business' ? `${seat.pitch.toFixed(2)} m room` : `${seat.pitch.toFixed(2)} m pitch`;
  info.querySelector('.si-width').textContent = `${seat.width.toFixed(2)} m`;
  info.querySelector('.si-station').textContent = `${seat.floor.z.toFixed(1)} m`;
  info.querySelector('.si-instance').textContent = `${seat.mesh.name} #${seat.instanceId}`;
  setActiveCabin(seat.cabin);
}

// cabin cards: choose a cabin, the camera flies to it
const cabinList = document.getElementById('cabins');
const counts = window.cabin.summary();
const cabinCards = {};
for (const k of Object.keys(CLASSES)) {
  const copy = CABIN_COPY[k];
  const li = document.createElement('li');
  li.innerHTML = `<button type="button" class="cabin" aria-pressed="false" style="--cabin-accent:${copy.accent}">
    <span class="cabin-name">${copy.name}</span><span class="cabin-count">${counts[k]} seats</span>
    <span class="cabin-layout">${copy.layout}</span></button>`;
  const btn = li.firstElementChild;
  btn.addEventListener('click', () => focusCabin(k));
  cabinList?.appendChild(li);
  cabinCards[k] = btn;
}
function setActiveCabin(k) {
  for (const [name, b] of Object.entries(cabinCards)) b.setAttribute('aria-pressed', String(name === k));
}
function focusCabin(k) {
  const list = seats.filter((s) => s.cabin === k);
  const z0 = Math.min(...list.map((s) => s.floor.z)), z1 = Math.max(...list.map((s) => s.floor.z));
  const zc = (z0 + z1) / 2, span = z1 - z0 + 4;
  if (mode !== 'cabin') setMode('cabin', { keepCamera: true });
  setActiveCabin(k);
  const target = new THREE.Vector3(0, FLOOR_Y, zc);
  flyTo(new THREE.Vector3(7 + span * 0.12, 6 + span * 0.42, zc - 3 - span * 0.35), target, 1.6);
}
document.getElementById('total').textContent = seats.length;

// hold a seat, then confirm (a concept flow: nothing is booked)
const tray = document.getElementById('tray');
const toast = document.getElementById('toast');
let held = null, toastTimer = 0;
function showToast(html) {
  toast.innerHTML = html;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 4200);
}
document.getElementById('hold').addEventListener('click', () => {
  if (!selected) return;
  held = selected;
  const { pos } = describe(held);
  document.getElementById('tray-id').textContent = held.id;
  document.getElementById('tray-desc').textContent = `${CABIN_COPY[held.cabin].name} · ${pos.replace(/ seat$/i, '')}`;
  tray.hidden = false;
});
document.getElementById('tray-release').addEventListener('click', () => { held = null; tray.hidden = true; });
document.getElementById('tray-confirm').addEventListener('click', () => {
  if (!held) return;
  showToast(`Seat ${held.id} is reserved for you<small>Concept preview · no booking is made</small>`);
  tray.hidden = true;
});

for (const b of document.querySelectorAll('[data-view]')) {
  b.addEventListener('click', () => {
    if (b.dataset.view === 'seat') sitIn(selected || findSeat('1A'));
    else setMode(b.dataset.view);
  });
}
document.getElementById('sit').addEventListener('click', () => sitIn(selected));
document.getElementById('close-info').addEventListener('click', () => {
  if (selected) paintSeat(selected, WHITE);
  selected = null;
  renderInfo(null);
});

const form = document.getElementById('finder');
const input = document.getElementById('seat-query');
const msg = document.getElementById('finder-msg');
form?.addEventListener('submit', (e) => {
  e.preventDefault();
  const s = findSeat(input.value);
  if (s) { msg.textContent = ''; selectSeat(s); }
  else msg.textContent = `No seat “${input.value.trim()}”. Try 1A, 7E, 26D or 34K.`;
});

// ------------------------------------------------------------------ picking
const raycaster = new THREE.Raycaster();
const pointer = new THREE.Vector2();
let pointerDown = null;

function pick(ev) {
  if (mode === 'exterior') return null;
  const r = renderer.domElement.getBoundingClientRect();
  pointer.set(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
  raycaster.setFromCamera(pointer, camera);
  const hits = raycaster.intersectObjects(cabin.proxies, false);
  for (const h of hits) {
    // honour the cutaway: ignore hits that are above the cut plane
    if (mode === 'cabin' && h.point.y > cutCurrent + 0.6) continue;
    const s = h.object.userData.seats[h.instanceId];
    if (mode === 'seat' && s === selected) continue;
    return s;
  }
  return null;
}

labelRenderer.domElement.addEventListener('pointermove', (ev) => {
  if (ev.pointerType === 'touch') return;
  const s = pick(ev);
  if (hovered && hovered !== selected) paintSeat(hovered, WHITE);
  hovered = s;
  if (s && s !== selected) paintSeat(s, HOVER);
  if (s) {
    const { label, pos } = describe(s);
    tooltip.hidden = false;
    tooltip.style.setProperty('--accent', CLASSES[s.cabin].accent);
    tooltip.innerHTML = `<b>${s.id}</b><em>${CABIN_COPY[s.cabin].name}</em> · ${pos.replace(/ seat$/i, '')}`;
    const x = Math.min(ev.clientX + 14, window.innerWidth - tooltip.offsetWidth - 8);
    tooltip.style.transform = `translate(${x}px, ${ev.clientY + 16}px)`;
    labelRenderer.domElement.style.cursor = 'pointer';
  } else {
    tooltip.hidden = true;
    labelRenderer.domElement.style.cursor = '';
  }
});
labelRenderer.domElement.addEventListener('pointerdown', (ev) => { pointerDown = [ev.clientX, ev.clientY]; });
labelRenderer.domElement.addEventListener('pointerup', (ev) => {
  if (!pointerDown) return;
  const moved = Math.hypot(ev.clientX - pointerDown[0], ev.clientY - pointerDown[1]);
  pointerDown = null;
  if (moved > 5) return;
  const s = pick(ev);
  if (s) selectSeat(s, { focus: mode === 'cabin' });
});
labelRenderer.domElement.addEventListener('dblclick', (ev) => {
  const s = pick(ev);
  if (s) sitIn(s);
});

// ------------------------------------------------------------------ dusk look
// Blue hour: sun just above the horizon, orange sky low and deep blue above,
// clouds lit pink and orange, the cabin glowing warm through the glass.
let look = 'day';
const cabinLamps = [];
function applyDusk() {
  look = 'dusk';
  sunDir.set(-0.3, 0.03, 0.95).normalize();
  su.turbidity.value = 9;
  su.rayleigh.value = 3.6;
  su.mieCoefficient.value = 0.008;
  su.mieDirectionalG.value = 0.92;
  su.sunPosition.value.copy(sunDir);
  const eu = envSky.material.uniforms;
  for (const k of ['turbidity', 'rayleigh', 'mieCoefficient', 'mieDirectionalG']) eu[k].value = su[k].value;
  eu.sunPosition.value.copy(sunDir);
  envFloor.material.color.set(0x4c4560);
  envRT.dispose();
  envRT = pmrem.fromScene(envScene, 0.02);
  scene.environment = envRT.texture;
  scene.environmentIntensity = 0.7;
  renderer.toneMappingExposure = 0.5;

  sun.color.set(0xffa25e);
  sun.intensity = 2.4;
  hemi.color.set(0x5d77b0);
  hemi.groundColor.set(0x4a3f58);
  hemi.intensity = 0.5;

  clouds.setPalette({
    lit: new THREE.Color(1.0, 0.56, 0.38),
    shade: new THREE.Color(0.15, 0.18, 0.32),
    haze: new THREE.Color(0.62, 0.42, 0.42),
    bright: 0.42,
    sunDir,
  });

  // warm cabin light: a row of lamps along the cabin, glowing windows
  for (let z = 9; z <= 63; z += 6) {
    const l = new THREE.PointLight(0xffb870, 22, 9, 1.6);
    l.position.set(0, FLOOR_Y + 1.75, z);
    aircraft.add(l);
    cabinLamps.push(l);
  }
  const glass = airframe.clipMaterials[1];
  glass.emissive = new THREE.Color(0xffb066);
  glass.emissiveIntensity = 3.2;
  cabin.group.traverse((o) => {
    if (o.isMesh && o.material?.isMeshBasicMaterial && o.material.color.getHex() === 0xa9c0ff) o.material.color.set(0xffc27a);
  });
  bloom.strength = 0.45;
  bloom.threshold = 1.6;
  bloom.radius = 0.35;
}

// ------------------------------------------------------------------ film
// One continuous drone-style shot (8 s): wide on the airliner against the
// dusk sky, push in over the glowing First and Business cabins, then rise in
// a turning diagonal to the straight-down view.
const FILM = { duration: 8, fps: 24 };
const filmPos = new THREE.CatmullRomCurve3([
  new THREE.Vector3(-62, -6, 4),
  new THREE.Vector3(-13, 4.6, 12.5),
  new THREE.Vector3(-4.4, 2.5, 17.0),
  new THREE.Vector3(-11, 22, 25),
  new THREE.Vector3(0, 101, LENGTH / 2),
]);
const filmTgt = new THREE.CatmullRomCurve3([
  new THREE.Vector3(0, -0.5, 34),
  new THREE.Vector3(0, -0.8, 19),
  new THREE.Vector3(0.6, -1.0, 21.5),
  new THREE.Vector3(0, -1, 31),
  new THREE.Vector3(0, 0, LENGTH / 2),
]);
const filmFov = [38, 40, 46, 42, 42];
function filmCamera(t) {
  const x = Math.min(1, Math.max(0, t / FILM.duration));
  const u = x * x * (3 - 2 * x) * 0.6 + x * 0.4; // gentle ease in and out
  camera.position.copy(filmPos.getPoint(u));
  const tgt = filmTgt.getPoint(u);
  const k = THREE.MathUtils.smoothstep(u, 0.7, 1);
  camera.up.set(0, 1 - k, -k).normalize();
  camera.lookAt(tgt);
  const seg = u * (filmFov.length - 1), i = Math.min(filmFov.length - 2, Math.floor(seg)), f = seg - i;
  camera.fov = THREE.MathUtils.lerp(filmFov[i], filmFov[i + 1], f * f * (3 - 2 * f));
  camera.updateProjectionMatrix();
}

// ------------------------------------------------------------------ loop
const clock = new THREE.Clock();
let elapsed = 0;
const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

const veil = document.getElementById('veil');
function frame() {
  step(Math.min(clock.getDelta(), 0.05));
  // lift the intro veil shortly after the first frame, whatever the frame rate
  if (veil && !veil.dataset.lifting) {
    veil.dataset.lifting = '1';
    setTimeout(() => veil.classList.add('lifted'), 600);
  }
  requestAnimationFrame(frame);
}

function step(dt) {
  elapsed += dt;

  // gentle flight motion outside; perfectly still in the cabin so the
  // cutaway and the seat view stay steady
  swayAmt += ((mode === 'exterior' ? 1 : 0) - swayAmt) * Math.min(1, dt * 2);
  if (mode === 'photo' || mode === 'film') swayAmt = 0;
  aircraft.rotation.z = Math.sin(elapsed * 0.31) * 0.012 * swayAmt;
  aircraft.rotation.x = Math.sin(elapsed * 0.23 + 1) * 0.006 * swayAmt;
  aircraft.position.y = Math.sin(elapsed * 0.4) * 0.35 * swayAmt;
  const bob = Math.sin(elapsed * 0.17) * 3;

  // cut plane animation
  cutCurrent += (Math.min(cutTarget, 40) - cutCurrent) * Math.min(1, dt * 2.5);
  cutPlane.constant = cutTarget > 1e3 && cutCurrent > 39 ? 1e4 : cutCurrent;

  for (const f of airframe.fans) f.rotation.z += dt * 9;
  for (const l of airframe.lights) {
    if (l.userData.blink === 'strobe') l.visible = (elapsed % 1.2) < 0.06;
    if (l.userData.blink === 'beacon') l.visible = (elapsed % 1.0) < 0.12;
  }

  if (tween) {
    tween.t += dt / tween.dur;
    const k = ease(Math.min(1, tween.t));
    camera.position.lerpVectors(tween.p0, tween.p1, k);
    controls.target.lerpVectors(tween.t0, tween.t1, k);
    if (tween.t >= 1) tween = null;
  }
  if (mode === 'film') filmCamera(elapsed);
  else if (mode !== 'photo') controls.update();

  // the sun's shadow camera tracks the aircraft
  const c = new THREE.Vector3(0, 0, LENGTH / 2);
  sun.position.copy(c).addScaledVector(sunDir, 120);
  sun.target.position.copy(c);

  clouds.update(dt, camera, bob);
  photoFinish.uniforms.uTime.value = elapsed;
  if (mode === 'photo' || mode === 'film' || look === 'dusk') composer.render(dt);
  else renderer.render(scene, camera);
  labelRenderer.render(scene, camera);
}

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
  labelRenderer.setSize(window.innerWidth, window.innerHeight);
  composer.setSize(window.innerWidth, window.innerHeight);
  photoFinish.uniforms.uRes.value.set(window.innerWidth * renderer.getPixelRatio(), window.innerHeight * renderer.getPixelRatio());
  if (mode === 'photo') framePhoto();
});

setMode('exterior', { keepCamera: true });
const deep = new URLSearchParams(location.search);
if (deep.has('clean')) document.body.classList.add('clean');
if (deep.get('view')) setMode(deep.get('view'));
if (deep.get('seat')) {
  const s = findSeat(deep.get('seat'));
  if (s) (deep.get('view') === 'seat' ? sitIn(s) : selectSeat(s));
}
if (deep.get('cam')) {
  const v = deep.get('cam').split(',').map(Number);
  tween = null;
  camera.position.set(v[0], v[1], v[2]);
  controls.target.set(v[3], v[4], v[5]);
}
// the dusk look (the fly-through style) is the default; ?look=day for daylight
if ((deep.get('look') || 'dusk') === 'dusk') applyDusk();
document.body.classList.toggle('dusk', look === 'dusk');
for (const a of document.querySelectorAll('[data-look]')) {
  a.setAttribute('aria-current', String(a.dataset.look === look));
}
if (deep.has('instant')) { tween && (tween.t = 1); cutCurrent = cutTarget > 1e3 ? 40 : cutTarget; }

if (deep.has('film')) {
  // deterministic frame-by-frame render for exporting the shot
  setMode('film');
  cutCurrent = cutTarget;
  window.film = {
    ...FILM,
    frames: Math.round(FILM.duration * FILM.fps),
    // call with i = 0, 1, 2 … in order; each call advances one frame
    render(i) {
      elapsed = (i - 1) / FILM.fps;
      step(1 / FILM.fps);
      return renderer.domElement.toDataURL('image/jpeg', 0.95);
    },
  };
} else {
  frame();
}
