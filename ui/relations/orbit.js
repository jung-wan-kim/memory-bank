/* global THREE */

/** Of a movement so much happens in each frame, and as much less is left of it: it runs out softly. */
const DAMPING = 0.08;
const TURN_SPEED = 0.6;
/** How far the picture turns by itself in a frame, until somebody takes hold of it. */
const DRIFT = (2 * Math.PI / 3600) * 0.32;

/**
 * Moves a camera around the point it looks at. The left button, or one finger, turns; the right one moves the point, and
 * with Shift, Ctrl or Cmd they change places; the wheel and the middle button bring it nearer; two fingers do both.
 */
export class Orbit {
  target = new THREE.Vector3();
  isDrifting = true;
  #turn = { theta: 0, phi: 0 };
  #shift = new THREE.Vector3();
  #zoom = 1;
  #held = new Map();

  constructor(camera, element, { nearest, farthest }) {
    Object.assign(this, { camera, element, nearest, farthest });
    element.style.touchAction = 'none';
    element.addEventListener('contextmenu', (event) => event.preventDefault());
    element.addEventListener('wheel', (event) => {
      event.preventDefault();
      if (event.deltaY !== 0) this.#zoom *= event.deltaY < 0 ? 0.95 : 1 / 0.95;
    }, { passive: false });
    element.addEventListener('pointerdown', (event) => {
      element.setPointerCapture(event.pointerId);
      const isMove = (event.button === 2) !== (event.ctrlKey || event.metaKey || event.shiftKey);
      this.#held.set(event.pointerId, { x: event.clientX, y: event.clientY, does: event.button === 1 ? 'zoom' : isMove ? 'move' : 'turn' });
    });
    element.addEventListener('pointermove', (event) => this.#drag(event));
    for (const end of ['pointerup', 'pointercancel']) element.addEventListener(end, ({ pointerId }) => this.#held.delete(pointerId));
  }

  #drag({ pointerId, clientX: x, clientY: y }) {
    const hand = this.#held.get(pointerId);
    if (!hand) return;
    const other = [...this.#held.values()].find((held) => held !== hand);
    const [dx, dy] = [x - hand.x, y - hand.y];
    const apart = () => Math.hypot(hand.x - other.x, hand.y - other.y);
    const before = other && apart();
    Object.assign(hand, { x, y });
    if (other) {
      this.#zoom *= before / Math.max(1, apart());
      this.#move(dx / 2, dy / 2);
    } else if (hand.does === 'turn') {
      this.#turn.theta -= (2 * Math.PI * dx * TURN_SPEED) / this.element.clientHeight;
      this.#turn.phi -= (2 * Math.PI * dy * TURN_SPEED) / this.element.clientHeight;
    } else if (hand.does === 'move') this.#move(dx, dy);
    else if (dy !== 0) this.#zoom *= dy > 0 ? 1 / 0.95 : 0.95;
  }

  /** The point follows the pointer: as far as that has gone on the screen, seen at its distance. */
  #move(dx, dy) {
    const perPixel = (2 * this.camera.position.distanceTo(this.target) * Math.tan((this.camera.fov / 2) * (Math.PI / 180))) / this.element.clientHeight;
    const axis = (i) => new THREE.Vector3().setFromMatrixColumn(this.camera.matrix, i);
    this.#shift.addScaledVector(axis(0), -dx * perPixel).addScaledVector(axis(1), dy * perPixel);
  }

  /** To be called for every frame. */
  update() {
    const { camera, target } = this;
    const at = new THREE.Spherical().setFromVector3(new THREE.Vector3().subVectors(camera.position, target));
    if (this.isDrifting && this.#held.size === 0) this.#turn.theta -= DRIFT;
    at.theta += this.#turn.theta * DAMPING;
    at.phi += this.#turn.phi * DAMPING;
    at.makeSafe();
    at.radius = Math.min(this.farthest, Math.max(this.nearest, at.radius * this.#zoom));
    target.addScaledVector(this.#shift, DAMPING);
    camera.position.setFromSpherical(at).add(target);
    camera.lookAt(target);
    this.#turn.theta *= 1 - DAMPING;
    this.#turn.phi *= 1 - DAMPING;
    this.#shift.multiplyScalar(1 - DAMPING);
    this.#zoom = 1;
  }
}
