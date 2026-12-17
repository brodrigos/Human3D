/**
 * Smooth-voxel dig prototype (option A): a standalone page to see the look
 * and measure the speed of sphere digging on a phone.
 *
 * It uses the game's terrain generator (seed 2024, an 80×80 tile island),
 * the game's tree models and the same touch layout (joystick, Jump), but the
 * ground is a smooth voxel volume (see voxel.ts / mesher.ts). Dig removes a
 * ball of earth where you aim; Fill puts a ball of soil back. The overlay
 * shows FPS, triangles and how many milliseconds one dig takes.
 */
import {
  Color3,
  Color4,
  DirectionalLight,
  Engine,
  FreeCamera,
  HemisphericLight,
  Matrix,
  Mesh,
  MeshBuilder,
  PointLight,
  Quaternion,
  Scene,
  StandardMaterial,
  Vector3,
  VertexData,
} from '@babylonjs/core';
import { generateWorld } from '../../shared/worldgen.ts';
import { TILE_GRASS, TILE_SAND } from '../../shared/types.ts';
import { loadTreeModels, type TreeModels } from '../assets3d.ts';
import { instanceMatrix } from '../models3d.ts';
import { meshChunk } from './mesher.ts';
import { NCX, NCY, NCZ, TILES, Volume, type ChunkRange, type RayHit } from './voxel.ts';
import './proto.css';

const SEED = 2024;
/** World grid offset of the prototype map (world tile = local tile + 8). */
const OX = 8;
const OY = 8;
/** Same spawn world tile as the game's first map. */
const SPAWN_WX = 48;
const SPAWN_WY = 48;
const SPAWN_X = SPAWN_WX - OX;
const SPAWN_Z = SPAWN_WY - OY;
/** Where the player starts: the game's spawn tile, looking at the gully and the hill. */
const START_X = SPAWN_X + 0.5;
const START_Z = SPAWN_Z + 0.5;
/** Mouth of the natural gully, in volume tiles. */
const CAVE_X = 36.0;
const CAVE_Z = 41.3;

const EYE = 1.62;
const WALK = 3.9;
const RUN = 6.0;
const GRAVITY = 22;
const JUMP = 8.1;
const BODY_R = 0.32;
const REACH = 10;
/** Milliseconds between bites while Cavar / Encher is held. */
const DIG_EVERY = 170;
const MAX_WALK = 29;
const TREE_VIEW = 27;
const TREE_WIDTH = 2.15;
const TREE_HEIGHT = 3.15;

const GHOST_DIG = Color3.FromHexString('#ffc55a');
const GHOST_FILL = Color3.FromHexString('#8fd0ff');

function hashTile(x: number, y: number, salt = 0): number {
  let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(salt, 2246822519);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function span(id: string): HTMLElement | null {
  return document.getElementById(id);
}

class Proto {
  private canvas: HTMLCanvasElement;
  private engine: Engine;
  private scene: Scene;
  private cam: FreeCamera;
  private world = generateWorld(SEED, TILES, TILES, OX, OY, SPAWN_WX, SPAWN_WY);
  private vol!: Volume;
  private terrainMat!: StandardMaterial;
  private ghost!: Mesh;
  private ghostMat!: StandardMaterial;
  private readonly ghostQ = new Quaternion();
  private readonly upVec = new Vector3(0, 1, 0);
  private readonly normalVec = new Vector3();
  private torch!: PointLight;

  private chunks: (Mesh | undefined)[] = new Array(NCX * NCY * NCZ);
  private chunkTris: number[] = new Array(NCX * NCY * NCZ).fill(0);

  // player
  private px = SPAWN_X + 0.5;
  private pz = SPAWN_Z + 0.5;
  private py = 0;
  private vy = 0;
  private yaw = 0;
  private pitch = -0.1;
  private onGround = false;
  private lastGround = 0;
  private jumpQueued = false;
  private readonly viewDir = { x: 0, y: 0, z: -1 };
  private readonly camTarget = new Vector3();
  private readonly grad = { x: 0, y: 1, z: 0 };
  private aim: RayHit | null = null;

  // input
  private keys = new Set<string>();
  private stick = { id: -1, x: 0, y: 0, len: 0 };
  private digHeld = false;
  private fillHeld = false;
  private lastDigAt = 0;
  private lastFillAt = 0;
  private lookId = -1;
  private lookX = 0;
  private lookY = 0;
  private lookStartX = 0;
  private lookStartY = 0;
  private lookMoved = false;
  private lookStart = 0;
  private radius = 0.85;

  // measurements
  private fps = 0;
  private lastDigMs = 0;
  private avgDigMs = 0;
  private maxDigMs = 0;
  private buildMs = 0;
  private digs = 0;
  private lastFrame = performance.now();
  private lastStatAt = 0;
  private hintGone = false;

  constructor() {
    this.canvas = document.getElementById('p-canvas') as HTMLCanvasElement;
    this.engine = new Engine(
      this.canvas,
      true,
      { preserveDrawingBuffer: false, stencil: false, antialias: true, powerPreference: 'high-performance' },
      true,
    );
    this.engine.setHardwareScalingLevel(1 / Math.min(window.devicePixelRatio || 1, 2));
    this.scene = new Scene(this.engine);
    this.scene.useRightHandedSystem = true;
    this.scene.skipPointerMovePicking = true;
    this.scene.clearColor = new Color4(0.64, 0.78, 0.84, 1);
    this.scene.fogMode = Scene.FOGMODE_EXP2;
    this.scene.fogDensity = 0.011;
    this.scene.fogColor = new Color3(0.78, 0.87, 0.89);

    this.cam = new FreeCamera('cam', new Vector3(SPAWN_X + 0.5, 4, SPAWN_Z + 0.5), this.scene);
    this.cam.minZ = 0.07;
    this.cam.maxZ = 240;
    this.cam.fov = 0.95;
    this.scene.activeCamera = this.cam;

    this.setupMaterials();
    this.setupLights();
    this.setupWater();
    this.setupGhost();
    this.buildWorld();
    this.resetPlayer();
    this.bindUi();
    this.bindInput();

    this.engine.runRenderLoop(() => this.frame());
    window.addEventListener('resize', () => this.engine.resize());
    window.addEventListener('orientationchange', () => this.engine.resize());
    void this.loadTrees();
    span('p-loading')?.classList.add('hidden');
  }

  // ---------------------------------------------------------------- scene

  private setupMaterials(): void {
    this.terrainMat = new StandardMaterial('p-terrain', this.scene);
    this.terrainMat.diffuseColor = new Color3(1, 1, 1);
    this.terrainMat.specularColor = new Color3(0.03, 0.03, 0.03);
    this.terrainMat.ambientColor = Color3.Black();
    this.terrainMat.backFaceCulling = false;
    this.terrainMat.maxSimultaneousLights = 8;
  }

  private setupLights(): void {
    const hemi = new HemisphericLight('hemi', new Vector3(0.15, 1, -0.2), this.scene);
    hemi.intensity = 0.58;
    hemi.diffuse = Color3.FromHexString('#d6e6ee');
    hemi.groundColor = Color3.FromHexString('#6a5c48');
    hemi.specular = Color3.Black();
    const sun = new DirectionalLight('sun', new Vector3(-0.42, -0.84, -0.32), this.scene);
    sun.intensity = 1.45;
    sun.diffuse = Color3.FromHexString('#fff2da');
    sun.specular = Color3.Black();
    // The torch rides with the player: it lights the walls of a tunnel.
    this.torch = new PointLight('torch', new Vector3(SPAWN_X, 3, SPAWN_Z), this.scene);
    this.torch.diffuse = Color3.FromHexString('#ffd7a0');
    this.torch.specular = Color3.Black();
    this.torch.intensity = 26;
    this.torch.range = 26;
  }

  private setupWater(): void {
    const water = MeshBuilder.CreateGround('p-water', { width: 240, height: 240, subdivisions: 1 }, this.scene);
    water.position.set(TILES / 2, 0, TILES / 2);
    const m = new StandardMaterial('p-water-mat', this.scene);
    m.diffuseColor = Color3.FromHexString('#3f7f93');
    m.emissiveColor = new Color3(0.02, 0.06, 0.08);
    m.specularColor = new Color3(0.3, 0.38, 0.42);
    m.alpha = 0.78;
    m.backFaceCulling = false;
    water.material = m;
    water.isPickable = false;
  }

  /** A ring on the surface around the aim point: its size is the brush radius. */
  private setupGhost(): void {
    this.ghost = MeshBuilder.CreateTorus(
      'p-ghost',
      { diameter: 2, thickness: 0.085, tessellation: 40 },
      this.scene,
    );
    this.ghostMat = new StandardMaterial('p-ghost-mat', this.scene);
    this.ghostMat.emissiveColor = GHOST_DIG.clone();
    this.ghostMat.diffuseColor = Color3.Black();
    this.ghostMat.specularColor = Color3.Black();
    this.ghostMat.disableLighting = true;
    this.ghostMat.alpha = 0.92;
    this.ghostMat.backFaceCulling = false;
    this.ghost.material = this.ghostMat;
    this.ghost.rotationQuaternion = this.ghostQ;
    this.ghost.isPickable = false;
    this.ghost.setEnabled(false);
  }

  // ---------------------------------------------------------------- world

  /** Builds the volume (field, materials, natural tunnel) and all chunk meshes. */
  private buildWorld(): void {
    const t0 = performance.now();
    this.vol = new Volume(this.world.heights, this.world.tiles, this.world.w, this.world.h);
    this.vol.carveCave();
    for (let cy = 0; cy < NCY; cy++) {
      for (let cz = 0; cz < NCZ; cz++) {
        for (let cx = 0; cx < NCX; cx++) this.rebuildChunk(cx, cy, cz);
      }
    }
    this.buildMs = performance.now() - t0;
  }

  private rebuildChunk(cx: number, cy: number, cz: number): void {
    const idx = cx + NCX * (cz + NCZ * cy);
    const geom = meshChunk(this.vol, cx, cy, cz);
    let mesh = this.chunks[idx];
    if (!geom) {
      if (mesh) mesh.setEnabled(false);
      this.chunkTris[idx] = 0;
      return;
    }
    if (!mesh) {
      mesh = new Mesh(`p-chunk-${idx}`, this.scene);
      mesh.material = this.terrainMat;
      mesh.isPickable = false;
      this.chunks[idx] = mesh;
    }
    const vd = new VertexData();
    vd.positions = geom.positions;
    vd.normals = geom.normals;
    vd.colors = geom.colors;
    vd.indices = geom.indices;
    vd.applyToMesh(mesh, true);
    mesh.hasVertexAlpha = false;
    mesh.refreshBoundingInfo(true);
    mesh.setEnabled(true);
    this.chunkTris[idx] = geom.triangles;
  }

  private rebuildDirty(r: ChunkRange): void {
    for (let cy = r.cy0; cy <= r.cy1; cy++) {
      for (let cz = r.cz0; cz <= r.cz1; cz++) {
        for (let cx = r.cx0; cx <= r.cx1; cx++) this.rebuildChunk(cx, cy, cz);
      }
    }
  }

  private totalTris(): number {
    let n = 0;
    for (const t of this.chunkTris) n += t;
    return n;
  }

  private activeChunks(): number {
    let n = 0;
    for (const t of this.chunkTris) if (t > 0) n++;
    return n;
  }

  private async loadTrees(): Promise<void> {
    try {
      const models = await loadTreeModels(this.scene);
      this.placeTrees(models);
    } catch (error) {
      console.warn('[proto] tree models failed', error);
    }
  }

  private placeTrees(models: TreeModels): void {
    const per = new Map<Mesh, number[]>();
    for (const node of this.world.nodes) {
      if (node.type !== 'tree') continue;
      const cx = node.x + 0.5;
      const cz = node.y + 0.5;
      const d = Math.hypot(cx - SPAWN_X, cz - SPAWN_Z);
      if (d > TREE_VIEW || d < 3.6) continue;
      const g = this.vol.groundAt(cx, cz);
      if (g < 0.35) continue;
      // The natural gully and tunnel have no trees.
      let blocked = false;
      for (const c of this.vol.cave) {
        if (Math.hypot(cx - c.x, cz - c.z) < c.r + 1.0) {
          blocked = true;
          break;
        }
      }
      if (blocked) continue;
      if (this.vol.sample(cx, g - 0.25, cz) > -0.05) continue;
      const tile = this.world.tiles[node.y * this.world.w + node.x] ?? TILE_GRASS;
      const r = hashTile(node.id & 0xffff, (node.id / 65536) | 0, 3);
      const species = tile === TILE_SAND || (tile === TILE_GRASS && r < 0.12) ? 'palm' : r < 0.5 ? 'pine' : 'birch';
      const pineA = models.pine ?? models.pine2;
      const pineB = models.pine2 ?? models.pine;
      const mesh =
        species === 'pine'
          ? hashTile(node.id & 0xffff, (node.id / 65536) | 0, 7) < 0.5
            ? pineA
            : pineB
          : species === 'birch'
            ? models.birch
            : models.palm;
      if (!mesh) continue;
      const r2 = hashTile((node.id / 31) | 0, node.id & 0xffff, 5);
      const yaw = r2 * Math.PI * 2;
      const width =
        (species === 'pine' ? 1.15 + r * 0.25 : species === 'birch' ? 0.95 + r * 0.2 : 1.05 + r * 0.2) *
        TREE_WIDTH;
      const height = width * (TREE_HEIGHT / TREE_WIDTH);
      const m = instanceMatrix(cx, g - 0.04, cz, yaw, width, height, width);
      let arr = per.get(mesh);
      if (!arr) {
        arr = [];
        per.set(mesh, arr);
      }
      m.copyToArray(arr, arr.length);
    }
    for (const [mesh, arr] of per) {
      mesh.thinInstanceCount = 0;
      if (arr.length >= 16) {
        mesh.setEnabled(true);
        mesh.thinInstanceSetBuffer('matrix', new Float32Array(arr), 16, true);
        mesh.thinInstanceRefreshBoundingInfo(false);
      } else {
        mesh.setEnabled(false);
      }
      mesh.isPickable = false;
    }
  }

  // ---------------------------------------------------------------- player

  private resetPlayer(): void {
    this.px = START_X;
    this.pz = START_Z;
    this.py = this.vol.groundAt(this.px, this.pz) + 0.08;
    this.vy = 0;
    this.onGround = true;
    this.lastGround = performance.now();
    this.yaw = Math.atan2(CAVE_X - this.px, -(CAVE_Z - this.pz));
    this.pitch = -0.21;
    this.aim = null;
    this.ghost.setEnabled(false);
  }

  private updatePlayer(dt: number, now: number): void {
    let mx = 0;
    let mz = 0;
    if (this.keys.has('w') || this.keys.has('arrowup')) mz += 1;
    if (this.keys.has('s') || this.keys.has('arrowdown')) mz -= 1;
    if (this.keys.has('d') || this.keys.has('arrowright')) mx += 1;
    if (this.keys.has('a') || this.keys.has('arrowleft')) mx -= 1;
    const sl = Math.hypot(this.stick.x, this.stick.y);
    if (sl > 0.16) {
      mx += this.stick.x;
      mz -= this.stick.y;
    }
    const ml = Math.hypot(mx, mz);
    const speed = this.keys.has('shift') || (sl > 0.92 && ml > 0.16) ? RUN : WALK;
    if (ml > 1) {
      mx /= ml;
      mz /= ml;
    }
    // Forward and right on the ground plane, from the view yaw.
    const fx = Math.sin(this.yaw);
    const fz = -Math.cos(this.yaw);
    const rx = Math.cos(this.yaw);
    const rz = Math.sin(this.yaw);
    this.px += (fx * mz + rx * mx) * speed * dt;
    this.pz += (fz * mz + rz * mx) * speed * dt;

    if (this.jumpQueued && (this.onGround || now - this.lastGround < 120)) {
      this.vy = JUMP;
      this.onGround = false;
    }
    this.jumpQueued = false;
    this.vy -= GRAVITY * dt;
    this.py += this.vy * dt;

    // Collision: three balls stacked along the body push out of the field.
    let grounded = false;
    for (let iter = 0; iter < 3; iter++) {
      for (let h = 0; h < 3; h++) {
        const sy = this.py + (h === 0 ? 0.36 : h === 1 ? 0.95 : 1.5);
        // Distance in metres (the raw field is steep beside a carved wall).
        const d = this.vol.distance(this.px, sy, this.pz, this.grad);
        if (d >= BODY_R) continue;
        const push = BODY_R - d;
        this.px += this.grad.x * push;
        this.py += this.grad.y * push;
        this.pz += this.grad.z * push;
        if (this.grad.y > 0.4) {
          grounded = true;
          if (this.vy < 0) this.vy = 0;
        } else if (this.grad.y < -0.4 && this.vy > 0) {
          this.vy = 0;
        }
      }
    }
    this.onGround = grounded;
    if (grounded) this.lastGround = now;

    // Stay on the island.
    const dx = this.px - START_X;
    const dz = this.pz - START_Z;
    const dist = Math.hypot(dx, dz);
    if (dist > MAX_WALK) {
      this.px = START_X + (dx / dist) * MAX_WALK;
      this.pz = START_Z + (dz / dist) * MAX_WALK;
    }
  }

  private updateCamera(): void {
    const cp = Math.cos(this.pitch);
    const dx = Math.sin(this.yaw) * cp;
    const dy = Math.sin(this.pitch);
    const dz = -Math.cos(this.yaw) * cp;
    this.viewDir.x = dx;
    this.viewDir.y = dy;
    this.viewDir.z = dz;
    const ex = this.px;
    const ey = this.py + EYE;
    const ez = this.pz;
    this.cam.position.set(ex, ey, ez);
    this.camTarget.set(ex + dx, ey + dy, ez + dz);
    this.cam.setTarget(this.camTarget);
    this.torch.position.set(ex + dx * 0.5, ey - 0.25 + dy * 0.5, ez + dz * 0.5);
  }

  // ---------------------------------------------------------------- digging

  private updateAim(): void {
    const o = this.cam.position;
    const d = this.viewDir;
    const hit = this.vol.rayCast(o.x, o.y, o.z, d.x, d.y, d.z, REACH);
    this.aim = hit;
    if (!hit) {
      this.ghost.setEnabled(false);
      return;
    }
    this.normalVec.set(hit.nx, hit.ny, hit.nz);
    Quaternion.FromUnitVectorsToRef(this.upVec, this.normalVec, this.ghostQ);
    this.ghost.position.set(hit.x + hit.nx * 0.05, hit.y + hit.ny * 0.05, hit.z + hit.nz * 0.05);
    this.ghost.scaling.set(this.radius, this.radius, this.radius);
    const col = this.fillHeld ? GHOST_FILL : GHOST_DIG;
    this.ghostMat.emissiveColor.set(col.r, col.g, col.b);
    this.ghost.setEnabled(true);
  }

  private digAt(hit: RayHit, dx: number, dy: number, dz: number, r: number): void {
    const t0 = performance.now();
    const range = this.vol.carveSphere(hit.x + dx * r * 0.45, hit.y + dy * r * 0.45, hit.z + dz * r * 0.45, r);
    this.rebuildDirty(range);
    this.noteMs(performance.now() - t0);
    this.hideHint();
  }

  private fillAt(hit: RayHit, r: number): void {
    const t0 = performance.now();
    const range = this.vol.fillSphere(
      hit.x + hit.nx * r * 0.55,
      hit.y + hit.ny * r * 0.55,
      hit.z + hit.nz * r * 0.55,
      r,
    );
    this.rebuildDirty(range);
    this.noteMs(performance.now() - t0);
    this.hideHint();
  }

  private noteMs(ms: number): void {
    this.digs++;
    this.lastDigMs = ms;
    this.avgDigMs = this.avgDigMs ? this.avgDigMs * 0.8 + ms * 0.2 : ms;
    if (ms > this.maxDigMs) this.maxDigMs = ms;
  }

  /** A quick tap on the world digs at the tapped point (mouse or finger). */
  private tapDig(clientX: number, clientY: number): void {
    const rect = this.canvas.getBoundingClientRect();
    const ray = this.scene.createPickingRay(clientX - rect.left, clientY - rect.top, Matrix.Identity(), this.cam);
    const d = ray.direction.normalize();
    const o = ray.origin;
    const hit = this.vol.rayCast(o.x, o.y, o.z, d.x, d.y, d.z, REACH);
    if (!hit) return;
    this.digAt(hit, d.x, d.y, d.z, this.radius);
  }

  private handleHold(now: number): void {
    if (this.digHeld && now - this.lastDigAt >= DIG_EVERY) {
      this.lastDigAt = now;
      if (this.aim) this.digAt(this.aim, this.viewDir.x, this.viewDir.y, this.viewDir.z, this.radius);
    }
    if (this.fillHeld && now - this.lastFillAt >= DIG_EVERY) {
      this.lastFillAt = now;
      if (this.aim) this.fillAt(this.aim, this.radius);
    }
  }

  private hideHint(): void {
    if (this.hintGone) return;
    this.hintGone = true;
    span('p-hint')?.classList.add('hidden');
  }

  // ---------------------------------------------------------------- input

  private bindUi(): void {
    document.querySelectorAll<HTMLButtonElement>('#p-sizes button').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.radius = Number(btn.dataset.r) || 0.85;
        document.querySelectorAll('#p-sizes button').forEach((b) => b.classList.toggle('on', b === btn));
        const r = span('p-radius');
        if (r) r.textContent = this.radius.toFixed(2);
      });
    });
    span('p-reset')?.addEventListener('click', () => {
      this.buildWorld();
      this.resetPlayer();
      this.digs = 0;
      this.lastDigMs = 0;
      this.avgDigMs = 0;
      this.maxDigMs = 0;
      this.hideHint();
    });
    const hold = (el: HTMLElement | null, on: () => void, off: () => void): void => {
      if (!el) return;
      el.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        el.classList.add('on');
        try {
          el.setPointerCapture(e.pointerId);
        } catch {
          /* capture is optional */
        }
        on();
      });
      const end = (): void => {
        el.classList.remove('on');
        off();
      };
      el.addEventListener('pointerup', end);
      el.addEventListener('pointercancel', end);
      el.addEventListener('lostpointercapture', end);
      el.addEventListener('contextmenu', (e) => e.preventDefault());
    };
    hold(
      span('p-dig'),
      () => {
        this.digHeld = true;
        this.lastDigAt = 0;
      },
      () => {
        this.digHeld = false;
      },
    );
    hold(
      span('p-fill'),
      () => {
        this.fillHeld = true;
        this.lastFillAt = 0;
      },
      () => {
        this.fillHeld = false;
      },
    );
    hold(
      span('p-jump'),
      () => {
        this.jumpQueued = true;
      },
      () => undefined,
    );
  }

  private bindInput(): void {
    // Look: drag on the canvas. A short tap (no drag) digs at that point.
    this.canvas.addEventListener('pointerdown', (e) => {
      if (this.lookId !== -1) return;
      e.preventDefault();
      this.lookId = e.pointerId;
      this.lookX = e.clientX;
      this.lookY = e.clientY;
      this.lookStartX = e.clientX;
      this.lookStartY = e.clientY;
      this.lookMoved = false;
      this.lookStart = performance.now();
      try {
        this.canvas.setPointerCapture(e.pointerId);
      } catch {
        /* capture is optional */
      }
    });
    this.canvas.addEventListener('pointermove', (e) => {
      if (e.pointerId !== this.lookId) return;
      e.preventDefault();
      const dx = e.clientX - this.lookX;
      const dy = e.clientY - this.lookY;
      this.lookX = e.clientX;
      this.lookY = e.clientY;
      if (Math.hypot(e.clientX - this.lookStartX, e.clientY - this.lookStartY) > 8) this.lookMoved = true;
      const sens = e.pointerType === 'touch' ? 0.0052 : 0.0042;
      this.yaw += dx * sens;
      this.pitch -= dy * sens;
      if (this.pitch > 1.35) this.pitch = 1.35;
      else if (this.pitch < -1.35) this.pitch = -1.35;
    });
    const lookEnd = (e: PointerEvent): void => {
      if (e.pointerId !== this.lookId) return;
      this.lookId = -1;
      if (!this.lookMoved && e.type === 'pointerup' && performance.now() - this.lookStart < 350) {
        this.tapDig(e.clientX, e.clientY);
      }
    };
    this.canvas.addEventListener('pointerup', lookEnd);
    this.canvas.addEventListener('pointercancel', lookEnd);
    this.canvas.addEventListener('contextmenu', (e) => e.preventDefault());

    // Keyboard (desktop): WASD/arrows walk, Shift runs, Space jumps.
    window.addEventListener('keydown', (e) => {
      const k = e.key.toLowerCase();
      if (k === ' ' || k.startsWith('arrow')) e.preventDefault();
      if (e.repeat) return;
      if (k === ' ') {
        this.jumpQueued = true;
        return;
      }
      this.keys.add(k);
    });
    window.addEventListener('keyup', (e) => {
      this.keys.delete(e.key.toLowerCase());
    });
    window.addEventListener('blur', () => {
      this.keys.clear();
      this.releaseStick();
      this.digHeld = false;
      this.fillHeld = false;
    });

    this.bindStick();
    window.setTimeout(() => this.hideHint(), 15000);
  }

  /** The game's touch joystick, without the room check. */
  private bindStick(): void {
    const base = span('p-stick');
    const knob = span('p-knob');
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
      this.stick.id = -1;
      this.stick.x = 0;
      this.stick.y = 0;
      this.stick.len = 0;
      knob.style.transform = '';
      base.classList.remove('active', 'run');
    };
    this.releaseStick = (): void => release();
    base.addEventListener('pointerdown', (e) => {
      if (this.stick.id !== -1) return;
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
  }

  private releaseStick: () => void = () => undefined;

  // ---------------------------------------------------------------- loop

  private frame = (): void => {
    const now = performance.now();
    const rawDt = Math.min(0.25, (now - this.lastFrame) / 1000);
    this.lastFrame = now;
    const dt = Math.min(0.05, rawDt);
    if (rawDt > 0) this.fps = this.fps ? this.fps * 0.9 + (1 / rawDt) * 0.1 : 1 / rawDt;
    this.updatePlayer(dt, now);
    this.updateCamera();
    this.updateAim();
    this.handleHold(now);
    this.scene.render();
    if (now - this.lastStatAt > 250) {
      this.lastStatAt = now;
      this.updateStats();
    }
  };

  private updateStats(): void {
    const set = (id: string, text: string): void => {
      const el = span(id);
      if (el && el.textContent !== text) el.textContent = text;
    };
    set('p-fps', String(Math.round(this.fps)));
    set('p-tris', String(this.totalTris()));
    set('p-chunks', String(this.activeChunks()));
    set('p-st-dig', this.digs ? `${this.lastDigMs.toFixed(1)} ms` : '–');
    set('p-st-avg', this.digs ? `${this.avgDigMs.toFixed(1)} ms` : '–');
    set('p-st-max', this.digs ? `${this.maxDigMs.toFixed(1)} ms` : '–');
    set('p-st-build', `${Math.round(this.buildMs)} ms`);
  }
}

new Proto();
