import './style.css';
import {
  BUILD_RANGE,
  DIG_RANGE,
  INTERACT_RANGE,
  LAYER_COUNT,
  TOKEN_RE,
  caveCellBits,
  caveTopLayer,
  layerOfY,
  layerTopY,
} from '../shared/constants.ts';
import { cornerY, groundY } from '../shared/terrain.ts';
import { NODES, buildDef, itemName, toolTier } from '../shared/data.ts';
import {
  TILE_GRASS,
  TILE_WATER,
  type ClientMsg,
  type NodeInfo,
  type StructureInfo,
  type TickMsg,
  type WelcomeMsg,
} from '../shared/types.ts';
import { createFpsMeter } from './fps.ts';
import { Net } from './net.ts';
import { Renderer3D } from './render3d.ts';
import { ClientState } from './state.ts';
import { UI, type GameRef, type PanelState } from './ui.ts';

const TOKEN_KEY = 'colonia.token';
const NAME_KEY = 'colonia.name';
/** How long a tap walk keeps trying before it gives up, in milliseconds. */
const WALK_GIVE_UP_MS = 3000;
/** How long the body presses on before it steps to the side. */
const WALK_BLOCK_MS = 200;
/** How far the body aims away from the straight line, in blocks. */
const WALK_AIM = 1.5;
/** How far that aim turns to the side, in radians (~50°). */
const WALK_TURN = Math.PI / 3.6;
/** How long the body walks at a side point before it tries the other side. */
const WALK_VIA_MS = 900;

/**
 * A new token for this browser. `crypto.randomUUID` only exists in a secure
 * context: a page opened from a LAN address over http does not have it, so the
 * token is built here from `getRandomValues`, which works everywhere.
 */
function newToken(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  const bytes = new Uint8Array(16);
  if (c && typeof c.getRandomValues === 'function') c.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  // Version 4 and variant bits, like a real UUID.
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function getToken(): string {
  let token = localStorage.getItem(TOKEN_KEY);
  if (!token || !TOKEN_RE.test(token)) {
    token = newToken();
    localStorage.setItem(TOKEN_KEY, token);
  }
  return token;
}

function sanitizeRoom(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '')
    .slice(0, 24);
}

class Game implements GameRef {
  state = new ClientState();
  net = new Net();
  renderer: Renderer3D;
  ui: UI;
  placement: string | null = null;
  digMode: 'dig' | 'fill' | 'plant' | null = null;
  panel: PanelState | null = null;

  private canvas: HTMLCanvasElement;
  private tooltip = document.getElementById('tooltip') as HTMLElement;
  private keys = new Set<string>();
  private lastSent = { x: 0, y: 0 };
  private lastRun = false;
  private moveSentAt = 0;
  /** Where a tap on the ground sends the body, in world units. */
  private walkTo: { x: number; y: number } | null = null;
  private walkBest = 0;
  private walkStuckAt = 0;
  /** Side step around a block: the point to aim at, its time, and the side. */
  private walkVia: { x: number; y: number; at: number } | null = null;
  private walkSide = 1;
  private mouse = { x: 0, y: 0 };
  private joined = false;
  private token = getToken();
  private last = performance.now();
  private touchPoints = new Map<number, { x: number; y: number }>();
  private touchStart: { id: number; x: number; y: number; t: number } | null = null;
  /** On-screen joystick: pointer id, screen direction and how far it is pushed (0..1). */
  private stick = { id: -1, x: 0, y: 0, len: 0 };
  private pinch: { dist: number; zoom: number } | null = null;
  /** Middle-mouse drag: last screen point of the drag. */
  private panning: { x: number; y: number } | null = null;
  /** The frame rate readout of `?fps=1`; null when the flag is off. */
  private fpsMeter: ((now: number) => void) | null = null;
  /** `?cave=test`: draw a test cave shape near the player (client only). */
  private caveTest = false;
  /** Resource under the pointer, from the last mouse ray pick. */
  private hoverNode: NodeInfo | null = null;
  /** Last tooltip contents, so mouse movement only moves the box. */
  private tooltipSig = '';
  /** Time of the last crosshair ray pick in first person. */
  private aimAt = 0;

  constructor() {
    this.canvas = document.getElementById('game') as HTMLCanvasElement;
    this.renderer = new Renderer3D(this.canvas, this.state);
    this.ui = new UI(this);
    this.caveTest = new URLSearchParams(location.search).get('cave') === 'test';

    this.net.onWelcome = (m) => this.onWelcome(m);
    this.net.onTick = (m) => this.onTick(m);
    this.net.onChat = (m) => {
      this.state.applyChat(m);
      this.ui.chat(m.from, m.color, m.text, !m.from);
    };
    this.net.onToast = (text, kind) => {
      const k = kind === 'good' || kind === 'bad' ? kind : 'info';
      this.ui.toast(text, k);
    };
    this.net.onStatus = (s) => this.onStatus(s);
    // `?fps=1`: the frame rate of this machine, also sent to the room chat.
    this.fpsMeter = createFpsMeter((text) => {
      if (!this.joined) return false;
      this.send({ t: 'chat', text });
      return true;
    });

    this.bindJoin();
    this.bindInput();
    this.loop();
    console.info('%cColony', 'color:#d9a441;font-weight:700', 'ready. Have fun!');
  }

  // ---------- GameRef ----------

  send(msg: ClientMsg): void {
    this.net.send(msg);
  }

  setPlacement(kind: string | null): void {
    this.placement = kind;
    if (kind) this.digMode = null;
    this.ui.applyPlacement();
    this.renderer.ghost = null;
    // In first person the hover pick is throttled without a ghost: refresh it
    // now so the ghost starts on the current crosshair tile, not an old one.
    if (kind && this.renderer.firstPerson) this.renderer.hover = this.renderer.centerTile();
    if (kind && this.renderer.hover) this.refreshGhost();
  }

  setDigMode(mode: 'dig' | 'fill' | 'plant' | null): void {
    const next = this.digMode === mode ? null : mode;
    this.digMode = next;
    if (next) this.placement = null;
    this.renderer.ghost = null;
    this.ui.applyPlacement();
    if (next === 'dig') this.toast('Dig mode: click the ground, or a slope face to open a cave cell.', 'info');
    else if (next === 'fill') this.toast('Fill mode: click a hole, open ground or a dug cave cell.', 'info');
    else if (next === 'plant') this.toast('Plant mode: click open ground. Uses 1 sapling.', 'info');
  }

  /** Enter or leave the boat. The server checks water, land and the item. */
  toggleBoat(): void {
    if (!this.joined) return;
    this.send({ t: 'boat' });
  }

  /** Turns the map view by 90°. It only changes the view, not the world. */
  rotateView(step = 1): void {
    if (!this.joined) return;
    this.renderer.rotate(step);
    this.ui.redrawMinimap();
  }

  /** View rotation in 90° steps (0..3). */
  viewRotation(): number {
    return this.renderer.rotation;
  }

  /** Switch between the third-person view and the eye-level view. */
  toggleFirstPerson(): void {
    if (!this.joined) return;
    const on = !this.renderer.firstPerson;
    this.renderer.setFirstPerson(on);
    this.ui.syncCamera();
    this.tooltip.classList.add('hidden');
    this.renderer.hover = null;
    this.renderer.ghost = null;
    if (on) {
      this.toast('First person. Look with the mouse, or drag the screen on touch. Press P for third person.', 'info');
    } else {
      this.toast('Third person. Press P for first person.', 'info');
    }
  }

  isFirstPerson(): boolean {
    return this.renderer.firstPerson;
  }

  /** Space: jump. A press just before the landing still counts. */
  private jump(): void {
    if (!this.joined) return;
    if (this.state.you()?.boat) return;
    this.renderer.jump();
    this.send({ t: 'jump' });
  }

  setPanel(panel: PanelState | null): void {
    this.digMode = null;
    if (panel) this.setPlacement(null);
    this.ui.applyPlacement();
    this.panel = panel;
    this.ui.renderPanel();
  }

  toast(text: string, kind: 'good' | 'bad' | 'info' = 'info'): void {
    this.ui.toast(text, kind);
  }

  // ---------- connection ----------

  private bindJoin(): void {
    const form = document.getElementById('join-form') as HTMLFormElement;
    const nameInput = document.getElementById('join-name') as HTMLInputElement;
    const roomInput = document.getElementById('join-room') as HTMLInputElement;
    const savedName = localStorage.getItem(NAME_KEY);
    if (savedName) nameInput.value = savedName;
    const fromUrl = sanitizeRoom(new URLSearchParams(location.search).get('sala') ?? '');
    if (fromUrl) roomInput.value = fromUrl;

    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const name = (nameInput.value.trim() || 'Anonymous').slice(0, 16);
      const room = sanitizeRoom(roomInput.value) || 'colonia';
      localStorage.setItem(NAME_KEY, name);
      // Keep the test flags (`?hora=22`, `?cave=test`) when the join rewrites the address.
      const params = new URLSearchParams(location.search);
      const hora = params.get('hora');
      const clock = hora === null ? '' : `&hora=${encodeURIComponent(hora)}`;
      const cave = params.get('cave');
      const caveArg = cave === null ? '' : `&cave=${encodeURIComponent(cave)}`;
      history.replaceState(null, '', `?sala=${encodeURIComponent(room)}${clock}${caveArg}`);
      this.token = getToken();
      document.getElementById('join')?.classList.add('hidden');
      document.getElementById('loading')?.classList.remove('hidden');
      const err = document.getElementById('join-error');
      if (err) err.textContent = '';
      this.net.connect(room, name, this.token);
    });

    if (!savedName) nameInput.focus();
  }

  private onStatus(status: string): void {
    this.ui.setConnection(status);
    if (!this.joined && (status === 'offline' || status === 'reconnecting')) {
      document.getElementById('loading')?.classList.add('hidden');
      document.getElementById('join')?.classList.remove('hidden');
      const err = document.getElementById('join-error');
      if (err) err.textContent = 'Server is offline. Run "npm run dev" and try again.';
    }
  }

  private onWelcome(m: WelcomeMsg): void {
    this.state.applyWelcome(m);
    this.joined = true;
    document.getElementById('join')?.classList.add('hidden');
    document.getElementById('loading')?.classList.add('hidden');
    this.ui.resetChat();
    for (const c of m.chat) this.ui.chat(c.from, c.color, c.text, !c.from);
    const you = this.state.you();
    if (you) this.renderer.focus(you.x, you.y);
    if (this.caveTest) this.applyCaveTest();
    this.toast('Welcome to the colony. The map belongs to everyone.', 'good');
  }

  /**
   * `?cave=test`: a two-layer tunnel, three tiles long, dug into the side of a
   * hill near the player. The search picks a slope where the tunnel mouth in
   * the terrain is tall and the hill covers the tunnel with a roof. Only this
   * client sees it: it checks the cave render and never reaches the server or
   * the save.
   */
  private applyCaveTest(): void {
    const s = this.state;
    const you = s.you();
    if (!you || !s.w || !s.h) return;
    const fanAt = (tx: number, ty: number): { y00: number; y10: number; y11: number; y01: number } | null => {
      if (tx < 0 || ty < 0 || tx >= s.w || ty >= s.h) return null;
      if (s.tiles[ty * s.w + tx] === TILE_WATER) return null;
      if ((s.cuts[ty * s.w + tx] ?? 0) < 0) return null;
      return {
        y00: cornerY(s.heights, s.w, s.h, tx, ty),
        y10: cornerY(s.heights, s.w, s.h, tx + 1, ty),
        y11: cornerY(s.heights, s.w, s.h, tx + 1, ty + 1),
        y01: cornerY(s.heights, s.w, s.h, tx, ty + 1),
      };
    };
    const centerY = (tx: number, ty: number): number =>
      groundY(s.heights, s.w, s.h, tx + 0.5, ty + 0.5);
    const px = Math.floor(you.x);
    const py = Math.floor(you.y);
    const dirs: [number, number][] = [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ];
    let best: { bx: number; by: number; dx: number; dy: number; k: number; score: number } | null = null;
    for (let ty = Math.max(0, py - 20); ty <= Math.min(s.h - 1, py + 20); ty++) {
      for (let tx = Math.max(0, px - 20); tx <= Math.min(s.w - 1, px + 20); tx++) {
        const dist = Math.hypot(tx - px, ty - py);
        if (dist > 20) continue;
        const f = fanAt(tx, ty);
        if (!f) continue;
        if (centerY(tx, ty) < 5) continue;
        for (const [dx, dy] of dirs) {
          // The tunnel enters the hill here and goes in (dx, dy); the mouth is
          // on the side that faces the open ground behind it.
          if (!fanAt(tx - dx, ty - dy)) continue;
          let e0: number;
          let e1: number;
          if (dx === 1) {
            e0 = f.y00;
            e1 = f.y01;
          } else if (dx === -1) {
            e0 = f.y10;
            e1 = f.y11;
          } else if (dy === 1) {
            e0 = f.y00;
            e1 = f.y10;
          } else {
            e0 = f.y01;
            e1 = f.y11;
          }
          const k = caveTopLayer(layerOfY(Math.min(e0, e1) - 0.001));
          if (k < 2 || k > LAYER_COUNT - 2) continue;
          const yt = layerTopY(k);
          // The mouth is the part of the face above the slope edge.
          const mouth = yt - Math.max(e0, e1);
          if (mouth < 0.2) continue;
          // The hill must cover all three tiles with a roof above the cell.
          let roof = Infinity;
          for (let t = 0; t < 3; t++) {
            const cx = tx + dx * t;
            const cy = ty + dy * t;
            if (!fanAt(cx, cy)) {
              roof = -Infinity;
              break;
            }
            roof = Math.min(roof, centerY(cx, cy) - yt);
          }
          if (roof < 0.05) continue;
          const score = mouth * 1.5 + roof * 0.5 - dist * 0.04;
          if (!best || score > best.score) best = { bx: tx, by: ty, dx, dy, k, score };
        }
      }
    }
    const digCell = (tx: number, ty: number, k: number): void => {
      if (tx < 0 || ty < 0 || tx >= s.w || ty >= s.h) return;
      if (!Number.isInteger(k) || k < 0 || k >= LAYER_COUNT) return;
      const top = caveTopLayer(k);
      const i = ty * s.w + tx;
      s.dug[i] = (s.dug[i] ?? 0) | caveCellBits(top);
    };
    if (best) {
      for (let t = 0; t < 3; t++) digCell(best.bx + best.dx * t, best.by + best.dy * t, best.k);
      s.terrainVer++;
      this.toast(`Cave test: tunnel mouth at tile ${best.bx}, ${best.by}.`, 'info');
      return;
    }
    // No hill nearby: a small shaft four cells deep on the tile beside the player.
    const bx = px + 2;
    const by = py;
    if (bx < 0 || by < 0 || bx >= s.w || by >= s.h) return;
    const top = caveTopLayer(layerOfY(centerY(bx, by) - 0.001));
    for (let d = 0; d < 4; d++) digCell(bx, by, top - d * 2);
    s.terrainVer++;
    this.toast(`Cave test: shaft at tile ${bx}, ${by}.`, 'info');
  }

  private onTick(m: TickMsg): void {
    const ox = this.state.ox;
    const oy = this.state.oy;
    this.state.applyTick(m);
    if (m.world) this.renderer.shift(ox - m.world.ox, oy - m.world.oy);
    if (this.panel?.kind === 'structure' && !this.state.structures.has(this.panel.sid)) {
      this.setPanel(null);
    }
    this.refreshGhost();
  }

  // ---------- input ----------

  private bindInput(): void {
    window.addEventListener('keydown', (e) => {
      if (!this.joined) return;
      if (this.ui.chatFocused()) return;
      const k = e.key.toLowerCase();
      if (['w', 'a', 's', 'd', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright'].includes(k)) {
        this.keys.add(k);
        e.preventDefault();
        return;
      }
      if (k === 'shift') {
        this.keys.add('shift');
        return;
      }
      if (k === ' ') {
        e.preventDefault();
        if (!e.repeat) this.jump();
        return;
      }
      if (k === 'c') {
        this.setPanel(this.panel?.kind === 'craft' ? null : { kind: 'craft' });
        this.setPlacement(null);
      } else if (k === 'b') {
        this.setPanel(this.panel?.kind === 'build' ? null : { kind: 'build' });
        this.setPlacement(null);
      } else if (k === 'e') {
        this.setDigMode('dig');
      } else if (k === 'r') {
        this.setDigMode('fill');
      } else if (k === 'p') {
        // P is the direct switch between the two camera views.
        this.toggleFirstPerson();
      } else if (k === 'v') {
        this.toggleBoat();
      } else if (k === 'q') {
        this.rotateView();
      } else if (k === 'escape') {
        if (!document.getElementById('help')?.classList.contains('hidden')) this.ui.toggleHelp(false);
        else if (this.digMode) this.setDigMode(null);
        else if (this.placement) this.setPlacement(null);
        else if (this.panel) this.setPanel(null);
      } else if (k === 'h' || k === '?') {
        this.ui.toggleHelp();
      } else if (k === 'enter') {
        e.preventDefault();
        this.ui.focusChat();
      }
    });

    window.addEventListener('keyup', (e) => {
      this.keys.delete(e.key.toLowerCase());
    });

    window.addEventListener('blur', () => {
      this.keys.clear();
      if (this.joined && (this.lastSent.x !== 0 || this.lastSent.y !== 0 || this.lastRun)) {
        this.lastSent = { x: 0, y: 0 };
        this.lastRun = false;
        this.send({ t: 'move', dx: 0, dy: 0, run: false });
      }
    });

    this.canvas.addEventListener('mousemove', (e) => {
      const rect = this.canvas.getBoundingClientRect();
      this.mouse = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      if (!this.joined) return;
      if (this.renderer.firstPerson) {
        this.renderer.look(e.movementX ?? 0, e.movementY ?? 0);
        this.tooltip.classList.add('hidden');
        return;
      }
      // A canopy belongs to its tree: hover the leaves and the tree lights up.
      // During build/dig the target tile wins, so the ghost stays on the map.
      if (this.digMode === 'dig' || this.digMode === 'fill') {
        const aim = this.renderer.aimTerrain(this.mouse.x, this.mouse.y, this.digMode === 'fill');
        this.renderer.hover = aim ? { x: aim.x, y: aim.y } : null;
        this.hoverNode = null;
      } else {
        const hit = this.renderer.pickTileAndNode(this.mouse.x, this.mouse.y);
        this.renderer.hover = hit ? hit.tile : null;
        this.hoverNode = hit ? hit.node : null;
      }
      this.refreshGhost();
      this.updateTooltip(this.hoverNode);
    });

    this.canvas.addEventListener('mouseleave', () => {
      this.renderer.hover = null;
      this.hoverNode = null;
      this.renderer.ghost = null;
      this.tooltip.classList.add('hidden');
    });

    this.canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    // A middle click must not start the browser's auto-scroll.
    this.canvas.addEventListener('mousedown', (e) => {
      if (e.button === 1) e.preventDefault();
    });

    this.canvas.addEventListener('pointerdown', (e) => {
      if (!this.joined) return;
      if (e.pointerType === 'touch') {
        e.preventDefault();
        this.touchPoints.set(e.pointerId, { x: e.clientX, y: e.clientY });
        try {
          this.canvas.setPointerCapture(e.pointerId);
        } catch {
          /* some older browsers do not support capture */
        }
        if (this.touchPoints.size >= 2) {
          this.touchStart = null;
          const pts = [...this.touchPoints.values()];
          this.pinch = {
            dist: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y),
            zoom: this.renderer.camera.zoom,
          };
        } else {
          this.touchStart = { id: e.pointerId, x: e.clientX, y: e.clientY, t: performance.now() };
        }
        return;
      }
      if (this.renderer.firstPerson) {
        // The mouse looks around; actions use the crosshair in the centre.
        if (e.button !== 0) return;
        const rect = this.canvas.getBoundingClientRect();
        this.pointerAction(rect.left + rect.width / 2, rect.top + rect.height / 2);
        return;
      }
      if (e.button === 1) {
        e.preventDefault();
        this.panning = { x: e.clientX, y: e.clientY };
        this.canvas.classList.add('panning');
        try {
          this.canvas.setPointerCapture(e.pointerId);
        } catch {
          /* capture is optional */
        }
        return;
      }
      if (e.button !== 0) return;
      this.pointerAction(e.clientX, e.clientY);
    });

    const endPan = (): void => {
      if (!this.panning) return;
      this.panning = null;
      this.canvas.classList.remove('panning');
    };
    this.canvas.addEventListener('pointerup', endPan);
    this.canvas.addEventListener('pointercancel', endPan);
    window.addEventListener('blur', endPan);

    this.canvas.addEventListener('pointermove', (e) => {
      if (this.panning) {
        this.renderer.panBy(e.clientX - this.panning.x, e.clientY - this.panning.y);
        this.panning = { x: e.clientX, y: e.clientY };
        return;
      }
      if (this.renderer.firstPerson && e.pointerType === 'touch') {
        const prev = this.touchPoints.get(e.pointerId);
        if (prev && this.touchPoints.size === 1) {
          this.renderer.look(e.clientX - prev.x, e.clientY - prev.y);
        }
      }
      if (e.pointerType !== 'touch') return;
      if (!this.touchPoints.has(e.pointerId)) return;
      this.touchPoints.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this.touchPoints.size >= 2 && this.pinch) {
        const pts = [...this.touchPoints.values()];
        const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
        if (this.pinch.dist > 8) {
          const zoom = this.pinch.zoom * (dist / this.pinch.dist);
          this.renderer.camera.zoom = Math.max(0.7, Math.min(1.9, zoom));
        }
        e.preventDefault();
      }
    });

    const endTouch = (e: PointerEvent): void => {
      if (e.pointerType !== 'touch') return;
      const wasPinch = !!this.pinch;
      const start = this.touchStart;
      this.touchPoints.delete(e.pointerId);
      if (this.touchPoints.size < 2) this.pinch = null;
      this.touchStart = null;
      if (wasPinch) return;
      if (!start || start.id !== e.pointerId) return;
      const moved = Math.hypot(e.clientX - start.x, e.clientY - start.y);
      if (moved < 14 && performance.now() - start.t < 550) this.pointerAction(e.clientX, e.clientY);
    };
    this.canvas.addEventListener('pointerup', endTouch);
    this.canvas.addEventListener('pointercancel', (e) => {
      this.touchPoints.delete(e.pointerId);
      this.touchStart = null;
      this.pinch = null;
    });

    this.canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        this.renderer.zoomBy(-e.deltaY * 0.0013);
      },
      { passive: false },
    );

    this.bindTouchStick();
  }

  /** On-screen joystick (walk, push to the edge to run) and Jump for touch screens. */
  private bindTouchStick(): void {
    const base = document.getElementById('touch-stick');
    const knob = document.getElementById('touch-stick-knob');
    const jumpBtn = document.getElementById('touch-jump');
    if (!base || !knob) return;
    const maxR = 38;
    const moveKnob = (clientX: number, clientY: number): void => {
      const rect = base.getBoundingClientRect();
      const dx = clientX - (rect.left + rect.width / 2);
      const dy = clientY - (rect.top + rect.height / 2);
      const dist = Math.hypot(dx, dy);
      const mag = Math.min(1, dist / maxR);
      const k = dist > maxR ? maxR / dist : 1;
      knob.style.transform = `translate(${dx * k}px, ${dy * k}px)`;
      this.stick.x = dist > 0 ? (dx / dist) * mag : 0;
      this.stick.y = dist > 0 ? (dy / dist) * mag : 0;
      this.stick.len = mag;
      base.classList.toggle('run', mag > 0.92);
    };
    const release = (e?: PointerEvent): void => {
      if (e && e.pointerId !== this.stick.id) return;
      this.stick = { id: -1, x: 0, y: 0, len: 0 };
      knob.style.transform = '';
      base.classList.remove('active', 'run');
    };
    base.addEventListener('pointerdown', (e) => {
      if (!this.joined || this.stick.id !== -1) return;
      e.preventDefault();
      this.stick.id = e.pointerId;
      base.classList.add('active');
      try {
        base.setPointerCapture(e.pointerId);
      } catch {
        /* capture is optional */
      }
      moveKnob(e.clientX, e.clientY);
    });
    base.addEventListener('pointermove', (e) => {
      if (e.pointerId !== this.stick.id) return;
      e.preventDefault();
      moveKnob(e.clientX, e.clientY);
    });
    base.addEventListener('pointerup', release);
    base.addEventListener('pointercancel', release);
    base.addEventListener('lostpointercapture', release);
    window.addEventListener('blur', () => release());
    jumpBtn?.addEventListener('pointerdown', (e) => {
      if (!this.joined) return;
      e.preventDefault();
      jumpBtn.classList.add('active');
      this.jump();
    });
    const endJump = (): void => jumpBtn?.classList.remove('active');
    jumpBtn?.addEventListener('pointerup', endJump);
    jumpBtn?.addEventListener('pointercancel', endJump);
    jumpBtn?.addEventListener('pointerleave', endJump);
  }

  private pointerAction(clientX: number, clientY: number): void {
    const rect = this.canvas.getBoundingClientRect();
    if (this.digMode === 'dig' || this.digMode === 'fill') {
      const aim = this.renderer.aimTerrain(
        clientX - rect.left,
        clientY - rect.top,
        this.digMode === 'fill',
      );
      if (aim) this.tryTerrain(aim);
      return;
    }
    const tile = this.tileAtClient(clientX, clientY);
    if (this.placement) {
      if (tile) this.tryBuild(tile.x, tile.y);
      return;
    }
    if (this.digMode) {
      if (tile) this.tryTerrain({ x: tile.x, y: tile.y });
      return;
    }
    const tree = this.renderer.pickTree(clientX - rect.left, clientY - rect.top);
    const node = tree ?? (tile ? this.state.nodeAt(tile.x, tile.y) : undefined);
    if (node) {
      this.send({ t: 'gather', nodeId: node.id });
      return;
    }
    if (!tile) return;
    const st = this.state.structureAt(tile.x, tile.y);
    if (st) {
      this.tryOpen(st);
      return;
    }
    // A tap on open ground walks there. Touch screens have no keys, and a
    // click does the same on a computer.
    if (this.renderer.firstPerson) return;
    this.walkTo = { x: tile.x + 0.5, y: tile.y + 0.5 };
    this.walkBest = Infinity;
    this.walkStuckAt = performance.now();
    this.walkVia = null;
    this.walkSide = 1;
  }

  /** Dig or fill: close by, send the action (with its cave layer when there is one). */
  private tryTerrain(target: { x: number; y: number; layer?: number }): void {
    const you = this.state.you();
    if (!you) return;
    const { x: tx, y: ty, layer } = target;
    // A cave layer is worked from the tile edge: measure to the tile square.
    const reach =
      layer !== undefined
        ? Math.hypot(
            Math.max(tx - you.x, 0, you.x - (tx + 1)),
            Math.max(ty - you.y, 0, you.y - (ty + 1)),
          )
        : Math.hypot(tx + 0.5 - you.x, ty + 0.5 - you.y);
    if (reach > DIG_RANGE) {
      this.toast('Get closer with WASD, the arrow keys or the joystick.', 'bad');
      return;
    }
    if (this.digMode === 'plant') {
      this.send({ t: 'plant', x: tx, y: ty });
      return;
    }
    const t = this.digMode === 'fill' ? 'fill' : 'dig';
    this.send({ t, x: tx, y: ty, layer });
  }

  private tileAtClient(clientX: number, clientY: number): { x: number; y: number } | null {
    const rect = this.canvas.getBoundingClientRect();
    const tile = this.renderer.screenToTile(clientX - rect.left, clientY - rect.top);
    if (tile.x < 0 || tile.y < 0 || tile.x >= this.state.w || tile.y >= this.state.h) return null;
    return tile;
  }

  private tryBuild(tx: number, ty: number): void {
    if (!this.placement) return;
    const def = buildDef(this.placement);
    if (!def) return;
    if (!this.canPlace(this.placement, tx, ty)) {
      this.toast(`You can't build ${def.name} there now.`, 'bad');
      return;
    }
    this.send({ t: 'build', kind: this.placement, x: tx, y: ty });
  }

  private tryOpen(st: StructureInfo): void {
    const you = this.state.you();
    if (!you) return;
    const cx = st.x + 0.5;
    const cy = st.y + 0.5;
    if (Math.hypot(cx - you.x, cy - you.y) > INTERACT_RANGE + 0.7) {
      this.toast('Walk closer with WASD, the arrow keys or the joystick.', 'bad');
      return;
    }
    this.setPanel({ kind: 'structure', sid: st.id });
  }

  private canPlace(kind: string, tx: number, ty: number): boolean {
    const def = buildDef(kind);
    const you = this.state.you();
    if (!def || !you) return false;
    if (def.requires && !def.requires.every((d) => this.state.hasTech(d))) return false;
    if (!Object.entries(def.cost).every(([id, n]) => (this.state.inv[id] ?? 0) >= n)) return false;
    if (Math.hypot(tx + 0.5 - you.x, ty + 0.5 - you.y) > BUILD_RANGE) return false;
    const tile = this.state.tiles[ty * this.state.w + tx];
    if (tile === undefined || tile === TILE_WATER) return false;
    if (this.state.structureAt(tx, ty)) return false;
    const node = this.state.nodeAt(tx, ty);
    if (node && !node.gone) return false;
    return true;
  }

  private refreshGhost(): void {
    if (!this.placement) {
      this.renderer.ghost = null;
      return;
    }
    const t = this.renderer.hover;
    if (!t) {
      this.renderer.ghost = null;
      return;
    }
    this.renderer.ghost = {
      kind: this.placement,
      x: t.x,
      y: t.y,
      valid: this.canPlace(this.placement, t.x, t.y),
    };
  }

  // ---------- tooltip ----------

  private updateTooltip(node: NodeInfo | null): void {
    const el = this.tooltip;
    const tile = this.renderer.hover;
    if (this.renderer.firstPerson || !tile || this.placement || this.digMode || this.ui.chatFocused()) {
      el.classList.add('hidden');
      return;
    }
    const st = this.state.structureAt(tile.x, tile.y);
    if (!node && !st) {
      el.classList.add('hidden');
      return;
    }
    const def = node ? NODES[node.type] : undefined;
    if (node && !def) {
      el.classList.add('hidden');
      return;
    }
    const tier = node && def?.tool ? toolTier(this.state.inv, def.tool) : 0;
    const you = this.state.you();
    const far = !!st && !!you && Math.hypot(st.x + 0.5 - you.x, st.y + 0.5 - you.y) > INTERACT_RANGE + 0.7;
    const regrowSec =
      node?.gone && node.regrowAt > 0 ? Math.max(0, Math.ceil((node.regrowAt - Date.now()) / 1000)) : 0;
    const total = st?.items ? Object.values(st.items).reduce((a, b) => a + b, 0) : 0;
    const furnaceState = st?.furnace
      ? st.furnace.progress > 0
        ? 2
        : st.furnace.input && st.furnace.fuel
          ? 1
          : 0
      : -1;
    const nodeTile = node ? (this.state.tiles[node.y * this.state.w + node.x] ?? TILE_GRASS) : -1;
    const sig = node
      ? `n|${node.id}|${node.type}|${node.x},${node.y}|${nodeTile}|${node.gone ? 1 : 0}|${node.regrowAt}|${regrowSec}|${tier}`
      : `s|${st!.id}|${st!.kind}|${far ? 1 : 0}|${furnaceState}|${st?.items ? 1 : 0}|${total}`;
    if (sig !== this.tooltipSig) {
      this.tooltipSig = sig;
      el.innerHTML = '';
      if (node && def) {
        const locked = !!def.tool && tier < def.tier;
        const title = document.createElement('div');
        title.className = 'tt-title';
        title.textContent = node.type === 'tree' ? this.renderer.treeLabel(node) : def.name;
        el.append(title);
        const sub = document.createElement('div');
        sub.className = locked ? 'tt-bad' : 'tt-sub';
        sub.textContent = node.gone
          ? node.regrowAt > 0
            ? `Grows back in ${regrowSec}s`
            : node.type === 'tree'
              ? 'Chopped down — plant a sapling'
              : 'Gone for good'
          : locked
            ? `Needs ${toolName(def.tool!, def.tier)}`
            : 'Click to gather';
        el.append(sub);
        const yields = document.createElement('div');
        yields.className = 'tt-good';
        yields.textContent = def.yields.map((y) => `+${y.count} ${itemName(y.item)}`).join(' · ');
        el.append(yields);
      } else if (st) {
        const build = buildDef(st.kind);
        const title = document.createElement('div');
        title.className = 'tt-title';
        title.textContent = build?.name ?? st.kind;
        el.append(title);
        const sub = document.createElement('div');
        sub.className = far ? 'tt-sub' : 'tt-good';
        sub.textContent = far ? 'Walk here to use it' : 'Click to open';
        el.append(sub);
        if (st.furnace) {
          const info = document.createElement('div');
          info.className = 'tt-sub';
          info.textContent =
            furnaceState === 2
              ? 'Furnace lit, smelting.'
              : furnaceState === 1
                ? 'Furnace ready to light.'
                : 'Furnace empty.';
          el.append(info);
        }
        if (st.items) {
          const info = document.createElement('div');
          info.className = 'tt-sub';
          info.textContent = `${total} items stored`;
          el.append(info);
        }
      }
    }
    el.classList.remove('hidden');
    const maxX = window.innerWidth - 250;
    const maxY = window.innerHeight - 120;
    el.style.left = `${Math.min(maxX, this.mouse.x + 20)}px`;
    el.style.top = `${Math.min(maxY, this.mouse.y + 16)}px`;
  }

  // ---------- loop ----------

  private frameError = '';

  private loop = (): void => {
    const now = performance.now();
    const dt = Math.min(0.05, (now - this.last) / 1000);
    this.last = now;
    // A draw error cannot kill the loop: without rAF the game freezes.
    try {
      this.renderer.draw(dt);
      if (this.joined) {
        this.aimFirstPerson(now);
        this.ui.sync(now);
        this.tickMove(now);
      }
    } catch (err) {
      const text = String((err as Error)?.message ?? err);
      if (text !== this.frameError) {
        this.frameError = text;
        console.error('failed to draw the frame', err);
      }
    }
    this.fpsMeter?.(now);
    requestAnimationFrame(this.loop);
  };

  /** In first person the crosshair is the selection: aim from the screen centre. */
  private aimFirstPerson(now: number): void {
    if (!this.renderer.firstPerson) return;
    // Without a placement the hover has no visible effect. With a ghost on
    // screen it must follow the camera every frame, as before.
    if (!this.placement && now - this.aimAt < 100) return;
    this.aimAt = now;
    this.renderer.hover = this.renderer.centerTile();
    this.refreshGhost();
    this.tooltip.classList.add('hidden');
  }

  private tickMove(now: number): void {
    let x = 0;
    let y = 0;
    let run = false;
    if (this.keys.has('w') || this.keys.has('arrowup')) y -= 1;
    if (this.keys.has('s') || this.keys.has('arrowdown')) y += 1;
    if (this.keys.has('a') || this.keys.has('arrowleft')) x -= 1;
    if (this.keys.has('d') || this.keys.has('arrowright')) x += 1;
    // The joystick moves in the screen direction too; its dead zone stops drift.
    const stickLen = Math.hypot(this.stick.x, this.stick.y);
    const stickOn = stickLen > 0.16;
    if (stickOn) {
      x += this.stick.x;
      y += this.stick.y;
    }
    const len = Math.hypot(x, y);
    if (len > 0) {
      // The keys and the joystick take over from a tap on the ground.
      this.walkTo = null;
      // The keys point at the screen, not at the map: W walks up the screen.
      const d = this.renderer.screenDir(x / len, y / len);
      x = d.x;
      y = d.y;
      run = this.keys.has('shift') || (stickOn && stickLen > 0.92);
    } else {
      const step = this.walkStep(now);
      if (step) {
        x = step.x;
        y = step.y;
      }
    }
    // Walking brings the view back to the character.
    if ((x !== 0 || y !== 0) && this.renderer.detached) this.renderer.recenter();
    if (x === this.lastSent.x && y === this.lastSent.y && run === this.lastRun) return;
    if (now - this.moveSentAt < 60) return;
    this.moveSentAt = now;
    this.lastSent = { x, y };
    this.lastRun = run;
    this.send({ t: 'move', dx: x, dy: y, run });
  }

  /** One step toward the tile of the last tap. Null when the walk is over. */
  private walkStep(now: number): { x: number; y: number } | null {
    if (!this.walkTo) return null;
    const you = this.state.you();
    if (!you) return null;
    const dx = this.walkTo.x - you.x;
    const dy = this.walkTo.y - you.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 0.25) {
      this.walkTo = null;
      return null;
    }
    if (dist < this.walkBest - 0.05) {
      this.walkBest = dist;
      this.walkStuckAt = now;
    }
    if (now - this.walkStuckAt > WALK_GIVE_UP_MS) {
      // The way stays shut: stop, so the body does not press on for ever.
      this.walkTo = null;
      return null;
    }
    // A tree or a stone in the way: aim at a point to the side of it, so the
    // body goes round it, and then go on toward the tile of the tap.
    if (this.walkVia) {
      const vx = this.walkVia.x - you.x;
      const vy = this.walkVia.y - you.y;
      const vd = Math.hypot(vx, vy);
      if (vd > 0.3 && now - this.walkVia.at < WALK_VIA_MS) return { x: vx / vd, y: vy / vd };
      // Reached; or late, so that side may be shut: try the other one next.
      if (vd > 0.3) this.walkSide = -this.walkSide;
      this.walkVia = null;
    }
    if (now - this.walkStuckAt > WALK_BLOCK_MS) {
      // The body presses on a block: aim at a point on the side, still closer
      // to the tile, so it turns away from the block and keeps its forward pace.
      const a = this.walkSide * WALK_TURN;
      const nx = dx / dist;
      const ny = dy / dist;
      const ax = nx * Math.cos(a) - ny * Math.sin(a);
      const ay = nx * Math.sin(a) + ny * Math.cos(a);
      this.walkVia = { x: you.x + ax * WALK_AIM, y: you.y + ay * WALK_AIM, at: now };
      return { x: ax, y: ay };
    }
    return { x: dx / dist, y: dy / dist };
  }
}

function toolName(kind: 'axe' | 'pickaxe', tier: number): string {
  return kind === 'axe'
    ? ['hands', 'hatchet', 'copper axe', 'bronze axe'][Math.min(3, tier)]
    : ['hands', 'stone pickaxe', 'copper pickaxe', 'bronze pickaxe'][Math.min(3, tier)];
}

// Start after the DOM is ready (the script is a module, run after the parse).
new Game();

