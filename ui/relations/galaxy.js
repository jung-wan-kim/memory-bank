/* global THREE */
import { esc } from './facts.js';
import { Orbit } from './orbit.js';

/** The picture: a point for each fact, near the others of its domain and category, and a line for each relation. */

/** Of the types of relations: supports, influences, supersedes, contradicts. */
export const COLORS = ['#4ade80', '#35e0c2', '#f5b74e', '#ff5c7f'];
const START = [0, 120, 920];
const HOVER_MS = 120;

/** Random numbers that are the same every time, so that a fact keeps its place. */
function numbers(seed) {
  let state = seed;
  return () => {
    state = (state + 0x6D2B79F5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The domains are on a sphere, the larger the farther out; around each are its categories, and around those the facts. */
function layout({ domains, rows }) {
  const next = numbers(42);
  const largest = domains[0]?.facts || 1;
  const middles = domains.map(({ facts }, i) => {
    const y = 1 - (i / Math.max(1, domains.length - 1)) * 2;
    const angle = Math.PI * (3 - Math.sqrt(5)) * i;
    const far = 420 * (0.62 + 0.5 * (facts / largest));
    const ring = Math.sqrt(Math.max(0, 1 - y * y)) * far;
    return { at: new THREE.Vector3(Math.cos(angle) * ring, y * far * 0.82, Math.sin(angle) * ring), radius: 34 + 66 * Math.sqrt(facts / largest) };
  });
  const cats = new Map();
  const places = rows.map(([domain, cat]) => {
    const { at, radius } = middles[domain];
    if (!cats.has(cat)) {
      const [a, b] = [next() * Math.PI * 2, next() * Math.PI];
      cats.set(cat, new THREE.Vector3(Math.cos(a) * Math.sin(b), Math.cos(b), Math.sin(a) * Math.sin(b)).multiplyScalar(radius * 0.5).add(at));
    }
    const near = () => (next() + next() + next() - 1.5) * radius * 0.42;
    return new THREE.Vector3(near(), near(), near()).add(cats.get(cat));
  });
  return { middles, places };
}

/** `aVisible` is 0 for a fact that is hidden, 0.08 for a ghost, 1 for one that is shown and 1.45 for one that was searched for. */
const POINTS = {
  transparent: true,
  depthWrite: false,
  vertexShader: `
    attribute float aSize;
    attribute float aVisible;
    attribute vec3 color;
    uniform float uScale;
    varying vec3 vColor;
    varying float vVisible;
    void main() {
      vColor = color;
      vVisible = aVisible;
      if (aVisible <= 0.001) {
        gl_PointSize = 0.0;
        gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
        return;
      }
      vec4 seen = modelViewMatrix * vec4(position, 1.0);
      float boost = aVisible > 1.1 ? 1.42 : (aVisible < 0.2 ? 0.72 : 1.0);
      gl_PointSize = min(aSize * boost * (uScale / -seen.z), 30.0);
      gl_Position = projectionMatrix * seen;
    }`,
  fragmentShader: `
    varying vec3 vColor;
    varying float vVisible;
    void main() {
      float d = length(gl_PointCoord - 0.5);
      if (vVisible <= 0.001 || d > 0.5) discard;
      float strength = vVisible < 0.2 ? 0.09 : (vVisible > 1.1 ? 1.0 : 0.92);
      float core = smoothstep(0.34, 0.0, d) * (vVisible > 1.1 ? 0.85 : 0.58);
      gl_FragColor = vec4(vColor + core, smoothstep(0.5, 0.12, d) * strength);
    }`,
};

const attribute = (values, size) => new THREE.BufferAttribute(new Float32Array(values), size);
const geometry = (attributes) => Object.entries(attributes).reduce((made, [name, value]) => made.setAttribute(name, value), new THREE.BufferGeometry());
const channels = (color) => new THREE.Color(color).toArray();

export class Galaxy {
  /** `onHover` is told of the fact under the pointer (-1: none) and where that is, `onPick` of the fact that was clicked. */
  constructor(stage, overlay, facts, { onHover, onPick }) {
    Object.assign(this, { stage, overlay, facts, onHover, ...layout(facts) });
    this.shown = new Uint8Array(facts.rows.length).fill(1);
    this.hovered = -1;
    this.pointer = { x: 0, y: 0, moved: false, asked: 0 };
    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.FogExp2(0x000000, 0.00052);
    this.camera = new THREE.PerspectiveCamera(58, 1, 1, 6000);
    this.camera.position.set(...START);
    const ratio = Math.min(devicePixelRatio, 2);
    this.renderer = new THREE.WebGLRenderer({ antialias: ratio <= 1.25, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(ratio);
    this.renderer.setClearColor(0x000000, 1);
    this.canvas = this.renderer.domElement;
    stage.append(this.canvas);
    this.orbit = new Orbit(this.camera, this.canvas, { nearest: 45, farthest: 2600 });
    this.raycaster = new THREE.Raycaster();
    this.raycaster.params.Points = { threshold: 6.5 };
    this.#build();
    this.#resize();
    addEventListener('resize', () => this.#resize());

    let pressed = { x: 0, y: 0 };
    this.canvas.addEventListener('pointerdown', ({ clientX: x, clientY: y }) => { pressed = { x, y }; });
    this.canvas.addEventListener('pointermove', ({ clientX: x, clientY: y }) => Object.assign(this.pointer, { x, y, moved: true }));
    this.canvas.addEventListener('click', ({ clientX, clientY }) => {
      if (Math.hypot(clientX - pressed.x, clientY - pressed.y) <= 5 && this.shown[this.hovered]) onPick(this.hovered); // else it was a turn
    });
    this.frames = { count: 0, time: 0, last: performance.now() };
    requestAnimationFrame(() => this.#draw());
  }

  #add(object) {
    object.frustumCulled = false;
    this.scene.add(object);
    return object;
  }

  #lines(attributes, look) {
    return this.#add(new THREE.LineSegments(geometry(attributes), new THREE.LineBasicMaterial({ transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, ...look })));
  }

  #build() {
    const { domains, rows, relations } = this.facts;
    const next = numbers(7);
    const stars = Array.from({ length: 1400 }, () => {
      const [r, theta, phi] = [2400 + next() * 2200, next() * Math.PI * 2, Math.acos(next() * 2 - 1)];
      return [r * Math.sin(phi) * Math.cos(theta), r * Math.sin(phi) * Math.sin(theta), r * Math.cos(phi)];
    });
    this.#add(new THREE.Points(geometry({ position: attribute(stars.flat(), 3) }), new THREE.PointsMaterial({ color: 0x5b6472, size: 1.4, sizeAttenuation: false, transparent: true, opacity: 0.45 })));

    const most = rows.reduce((max, row) => Math.max(max, row[3]), 1);
    const hues = domains.map(({ hue }) => channels(hue));
    this.points = this.#add(new THREE.Points(geometry({
      position: attribute(this.places.flatMap((place) => place.toArray()), 3),
      color: attribute(rows.flatMap(([domain]) => hues[domain]), 3),
      aSize: attribute(rows.map((row) => 3.2 + 7.5 * Math.sqrt(row[3] / most)), 1),
      aVisible: attribute(rows.map(() => 1), 1),
    }), new THREE.ShaderMaterial({ ...POINTS, uniforms: { uScale: { value: 1 } }, blending: THREE.AdditiveBlending })));
    this.edges = COLORS.map((color, type) => {
      const ends = relations.filter((relation) => relation[2] === type);
      const lines = this.#lines({ position: attribute(new Float32Array(ends.length * 6), 3) }, { color, opacity: type >= 2 ? 0.28 : 0.14 });
      return { ends, lines };
    });
    this.labels = domains.map(({ name, facts, hue }) => {
      const label = document.createElement('div');
      label.className = 'clabel';
      Object.assign(label.style, { fontSize: `${11.5 + 6.5 * Math.sqrt(facts / domains[0].facts)}px`, color: hue, textShadow: `0 0 20px ${hue}66, 0 0 46px ${hue}33` });
      label.innerHTML = `<span class="lnm">${esc(name)}</span><span class="cnt"></span>`;
      this.overlay.append(label);
      return label;
    });
  }

  /** Shows these facts, and of the relations those between them. Returns the number of these. */
  show(shown, { isSearch, hasGhosts, isFiltered }) {
    this.shown = shown;
    const visible = this.points.geometry.getAttribute('aVisible');
    visible.array.set(Array.from(shown, (isShown) => (isShown ? (isSearch ? 1.45 : 1) : hasGhosts ? 0.08 : 0)));
    visible.needsUpdate = true;
    this.isFiltered = isFiltered;
    this.left = this.facts.domains.map(() => 0);
    this.facts.rows.forEach(([domain], i) => { this.left[domain] += shown[i]; });
    this.labels.forEach((label, i) => {
      const all = this.facts.domains[i].facts.toLocaleString('en-US');
      label.lastChild.textContent = isFiltered ? `${this.left[i].toLocaleString('en-US')} / ${all}` : `${all} facts`;
    });
    return this.edges.reduce((total, { ends, lines }) => {
      const between = ends.filter(([from, to]) => shown[from] && shown[to]);
      const position = lines.geometry.getAttribute('position');
      between.forEach(([from, to], i) => position.array.set([...this.places[from].toArray(), ...this.places[to].toArray()], i * 6));
      position.needsUpdate = true;
      lines.geometry.setDrawRange(0, between.length * 2);
      return total + between.length;
    }, 0);
  }

  /** Which types of relations have their lines. */
  showEdges(isOn) {
    this.edges.forEach(({ lines }, type) => { lines.visible = isOn[type]; });
  }

  /** Draws the relations of one fact on top of all, or of none (-1). The picture then stands still, for it is looked at. */
  select(fact) {
    if (fact >= 0) this.orbit.isDrifting = false;
    if (this.selected) {
      this.scene.remove(this.selected);
      this.selected.geometry.dispose();
      this.selected.material.dispose();
      this.selected = null;
    }
    const links = this.facts.linksOf[fact] ?? [];
    if (links.length === 0) return;
    this.selected = this.#lines({
      position: attribute(links.flatMap(({ to }) => [...this.places[fact].toArray(), ...this.places[to].toArray()]), 3),
      color: attribute(links.flatMap(({ type }) => [...channels(COLORS[type]), ...channels(COLORS[type])]), 3),
    }, { vertexColors: true, opacity: 0.92 });
  }

  /** To the middle of these facts, as near as shows them all. */
  flyTo(facts) {
    if (facts.length === 0) return;
    const middle = facts.reduce((sum, i) => sum.add(this.places[i]), new THREE.Vector3()).divideScalar(facts.length);
    const radius = facts.reduce((max, i) => Math.max(max, middle.distanceTo(this.places[i])), 0);
    const distance = facts.length === 1 ? 175 : Math.min(1150, Math.max(190, radius * 1.65 + 140));
    const direction = new THREE.Vector3().subVectors(this.camera.position, this.orbit.target);
    if (direction.lengthSq() < 1e-4) direction.set(0, 0.15, 1);
    this.orbit.isDrifting = false;
    this.flight = {
      from: [this.orbit.target.clone(), this.camera.position.clone()], to: [middle, direction.setLength(distance).add(middle)], done: 0,
    };
  }

  goHome() {
    this.flight = null;
    this.camera.position.set(...START);
    this.orbit.target.set(0, 0, 0);
    this.orbit.isDrifting = true;
  }

  #resize() {
    const { clientWidth: width, clientHeight: height } = this.stage;
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height);
    this.points.material.uniforms.uScale.value = height * 0.5;
  }

  /** Looks for the fact under the pointer when that has moved, and now and then, for the picture moves too. */
  #hover(now) {
    const { pointer, canvas, raycaster } = this;
    if (!pointer.moved && now - pointer.asked < HOVER_MS) return;
    const box = canvas.getBoundingClientRect();
    raycaster.setFromCamera({ x: ((pointer.x - box.left) / box.width) * 2 - 1, y: 1 - ((pointer.y - box.top) / box.height) * 2 }, this.camera);
    const found = raycaster.intersectObject(this.points, false).find(({ index }) => this.shown[index])?.index ?? -1;
    if (found !== this.hovered || (found >= 0 && pointer.moved)) this.onHover(found, pointer);
    canvas.style.cursor = found < 0 ? '' : 'pointer';
    Object.assign(pointer, { moved: false, asked: now });
    this.hovered = found;
  }

  /** The names of the 16 largest domains, or with a filter of up to 18 that have something left. */
  #label() {
    const { clientWidth: width, clientHeight: height } = this.canvas;
    let count = 0;
    this.labels.forEach((label, i) => {
      const { at, radius } = this.middles[i];
      const place = new THREE.Vector3(at.x, at.y + radius * 0.9, at.z).project(this.camera);
      const isShown = (this.isFiltered ? this.left[i] > 0 && count < 18 : i < 16) && place.z <= 1;
      label.style.display = isShown ? '' : 'none';
      if (!isShown) return;
      count++;
      label.style.transform = `translate3d(${((place.x + 1) / 2 * width).toFixed(1)}px,${((1 - place.y) / 2 * height).toFixed(1)}px,0) translate(-50%,-50%)`;
      label.style.opacity = Math.max(0.18, 1 - Math.max(0, place.z - 0.9) * 8).toFixed(3);
    });
  }

  /** A computer that cannot keep up gets a coarser picture. */
  #spare(now) {
    const { frames } = this;
    frames.time += Math.min(now - frames.last, 100); // when it is longer nobody was looking
    frames.last = now;
    if (++frames.count < 90) return;
    const ratio = this.renderer.getPixelRatio();
    if (frames.time / frames.count > 28 && ratio > 1) {
      this.renderer.setPixelRatio(Math.max(1, ratio - 0.25));
      this.#resize();
    }
    Object.assign(frames, { count: 0, time: 0 });
  }

  #draw() {
    requestAnimationFrame(() => this.#draw());
    const now = performance.now();
    if (this.flight) {
      const { from, to } = this.flight;
      this.flight.done = Math.min(1, this.flight.done + 0.055);
      const part = 1 - (1 - this.flight.done) ** 3;
      this.orbit.target.lerpVectors(from[0], to[0], part);
      this.camera.position.lerpVectors(from[1], to[1], part);
      if (part >= 1) this.flight = null;
    }
    this.orbit.update();
    this.#hover(now);
    this.#label();
    this.renderer.render(this.scene, this.camera);
    this.#spare(now);
  }
}
