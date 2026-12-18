/** Authoritative simulation of a room: the server decides everything. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { WebSocket } from 'ws';
import {
  DISCOVERIES,
  FUELS,
  ITEMS,
  NODES,
  SMELTS,
  TOOL_NAMES,
  buildDef,
  itemName,
  recipeById,
  toolTier,
} from '../shared/data.ts';
import {
  BOAT_Y,
  BUILD_RANGE,
  DIG_RANGE,
  GATHER_RANGE,
  GRAVITY,
  GROW_BAND,
  GROW_MARGIN,
  MAP_H,
  MAP_W,
  INTERACT_RANGE,
  JUMP_SPEED,
  PLAYER_COLORS,
  PLAYER_RUN_SPEED,
  PLAYER_SPEED,
  SAVE_INTERVAL_MS,
  TICK_MS,
} from '../shared/constants.ts';
import {
  TILE_FOREST,
  TILE_GRASS,
  TILE_HILL,
  TILE_WATER,
  type ChatMsg,
  type ClientMsg,
  type FurnaceInfo,
  type Inventory,
  type NodeInfo,
  type PlayerInfo,
  type TickMsg,
  type VoxelEdit,
  type WelcomeMsg,
  type WorldMsg,
} from '../shared/types.ts';
import { bufferedJump } from '../shared/jump.ts';
import { groundY } from '../shared/terrain.ts';
import { generateWorld, type World } from '../shared/worldgen.ts';
import {
  M_CLAY,
  M_COAL,
  M_COPPER,
  M_DEEP,
  M_IRON,
  M_SOIL,
  M_STONE,
  M_TOP,
  Y0,
  Volume,
  type Vec3,
} from '../shared/voxel.ts';

interface SNode {
  id: number;
  type: string;
  x: number;
  y: number;
  gone: boolean;
  regrowAt: number;
}

interface SStruct {
  id: number;
  kind: string;
  x: number;
  y: number;
  items?: Inventory;
  furnace?: FurnaceInfo;
}

interface Waypoint {
  x: number;
  y: number;
}

interface MoveIntent {
  dx: number;
  dy: number;
}

interface GatherJob {
  nodeId: number;
  progress: number;
}

export interface SP {
  id: string;
  token: string;
  name: string;
  color: string;
  x: number;
  y: number;
  dx: number;
  dy: number;
  move: MoveIntent | null;
  job: GatherJob | null;
  /** In the boat: moves only on water. */
  boat: boolean;
  /** Shift is held while walking. */
  sprint: boolean;
  /** Height of the feet in world units: the voxel ground or the boat deck. */
  alt: number;
  /** Upward speed while the body is in the air; 0 on the ground. */
  vz: number;
  /** Time of the last Space press, kept for a landing that comes soon. */
  jumpAt: number;
  /** Feet touch the voxel ground this tick. */
  grounded: boolean;
  inv: Inventory;
  dirtyInv: boolean;
  lastChat: number;
}

interface SavedPlayer {
  name: string;
  inv: Inventory;
  x: number;
  y: number;
  boat?: boolean;
  /** Feet height in world units, so a player saved underground wakes there. */
  alt?: number;
}

interface SaveFile {
  seed: number;
  /** Current world rectangle (the map grows). */
  ox?: number;
  oy?: number;
  w?: number;
  h?: number;
  spawnX?: number;
  spawnY?: number;
  /** Smooth voxel dig and fill edits, in order. */
  voxel?: VoxelEdit[];
  /** Trees planted from saplings: they grow again when the room loads. */
  planted?: { id: number; x: number; y: number }[];
  nodes: { id: number; gone: boolean; regrowAt: number }[];
  structures: SStruct[];
  tech: string[];
  crafted: string[];
  players: Record<string, SavedPlayer>;
  chat: ChatMsg[];
}

const DATA_DIR = resolve(process.env.DATA_DIR || join(process.cwd(), 'data'));
const SAVE_DIR = join(DATA_DIR, 'rooms');

export function clampName(name: unknown): string {
  const s = String(name ?? '')
    .replace(/[\u0000-\u001f<>]/g, '')
    .trim()
    .slice(0, 16);
  return s || 'Anonymous';
}

export function cleanRoom(id: string): string {
  return id
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '')
    .slice(0, 24);
}

export class Room {
  readonly id: string;
  seed: number;
  world: World;
  /** World corner in the current grid: changes when the map grows. */
  ox = 0;
  oy = 0;
  /** Spawn in world coordinates (does not change when it grows). */
  spawnX = Math.floor(MAP_W / 2);
  spawnY = Math.floor(MAP_H / 2);
  nodes = new Map<number, SNode>();
  /** Next resource id: planted trees come after the map ones. */
  private nextNodeId = 0;
  structures = new Map<number, SStruct>();
  players = new Map<string, SP>();
  tech = new Set<string>();
  crafted = new Set<string>();
  chat: ChatMsg[] = [];
  sockets = new Map<string, WebSocket>();
  dirtyNodes = new Set<number>();
  dirtyStructs = new Set<number>();
  dirtyMeta = false;
  nextStructId = 1;
  nextChatId = 1;
  savedPlayers: Record<string, SavedPlayer> = {};
  /** The map grew this tick: the client must rebuild the ground. */
  private dirtyWorld: WorldMsg | null = null;
  private saveTimer = 0;
  /** Free tile (1) or blocked (0): standing tree and solid building. */
  private walk = new Uint8Array(0);
  /** Smooth voxel terrain volume (authoritative). */
  voxel!: Volume;
  /** Every voxel edit in order, for the save and for joining clients. */
  voxelEdits: VoxelEdit[] = [];
  /** Voxel edits made since the last broadcast. */
  private dirtyVoxel: VoxelEdit[] = [];
  private readonly grad: Vec3 = { x: 0, y: 1, z: 0 };

  constructor(id: string) {
    this.id = cleanRoom(id) || 'colonia';
    const saved = this.load();
    this.seed = saved?.seed ?? Math.floor(Math.random() * 1_000_000_000);
    this.ox = saved?.ox ?? 0;
    this.oy = saved?.oy ?? 0;
    this.spawnX = saved?.spawnX ?? Math.floor(MAP_W / 2);
    this.spawnY = saved?.spawnY ?? Math.floor(MAP_H / 2);
    this.world = generateWorld(
      this.seed,
      saved?.w ?? MAP_W,
      saved?.h ?? MAP_H,
      this.ox,
      this.oy,
      this.spawnX,
      this.spawnY,
    );
    this.world.nodes.forEach((n) => {
      this.nodes.set(n.id, { id: n.id, type: n.type, x: n.x, y: n.y, gone: false, regrowAt: 0 });
    });
    if (saved) {
      for (const t of saved.planted ?? []) {
        // Planted trees use negative ids: they never collide with the map.
        const id = t.id < 0 ? t.id : this.nextNodeId--;
        this.nodes.set(id, { id, type: 'tree', x: t.x, y: t.y, gone: false, regrowAt: 0 });
        this.nextNodeId = Math.min(this.nextNodeId, id - 1);
      }
      for (const s of saved.nodes) {
        const n = this.nodes.get(s.id);
        if (n) {
          n.gone = s.gone;
          n.regrowAt = s.regrowAt;
        }
      }
      for (const st of saved.structures) {
        this.structures.set(st.id, st);
        this.nextStructId = Math.max(this.nextStructId, st.id + 1);
      }
      for (const t of saved.tech) this.tech.add(t);
      for (const c of saved.crafted) this.crafted.add(c);
      this.chat = saved.chat.slice(-40);
      this.nextChatId = this.chat.length + 1;
      this.savedPlayers = saved.players ?? {};
    }
    this.voxel = new Volume(this.world.heights, this.world.tiles, this.world.w, this.world.h, this.seed);
    this.voxelEdits = (saved?.voxel ?? [])
      .filter(
        (e) =>
          e &&
          Number.isFinite(e.x) &&
          Number.isFinite(e.y) &&
          Number.isFinite(e.z) &&
          Number.isFinite(e.r) &&
          e.r > 0,
      )
      .map((e) => ({ kind: e.kind === 'fill' || e.kind === 'level' ? e.kind : 'dig', x: e.x, y: e.y, z: e.z, r: e.r }));
    for (const e of this.voxelEdits) this.applyVoxelToVolume(e);
    this.buildWalk();
  }

  // ---------- collision ----------

  /** Builds the collision grid in one pass (checking tile by tile would cost
   *  on the tick: `walkable` runs several times per player per second). */
  private buildWalk(): void {
    const n = this.world.w * this.world.h;
    const walk = new Uint8Array(n).fill(1);
    // Water is walkable. A player can walk into it; sea floors are open too.
    for (const node of this.nodes.values()) {
      if (node.type === 'tree' && !node.gone) walk[node.y * this.world.w + node.x] = 0;
    }
    for (const st of this.structures.values()) {
      if (buildDef(st.kind)?.blocks) walk[st.y * this.world.w + st.x] = 0;
    }
    this.walk = walk;
  }

  /** Rebuilds the collision of one tile after a gather, growth or build. */
  private refreshWalk(tx: number, ty: number): void {
    if (tx < 0 || ty < 0 || tx >= this.world.w || ty >= this.world.h) return;
    let free = true;
    const st = this.structAt(tx, ty);
    if (st && buildDef(st.kind)?.blocks) free = false;
    if (free) {
      const node = this.nodeAt(tx, ty);
      if (node && !node.gone && node.type === 'tree') free = false;
    }
    this.walk[ty * this.world.w + tx] = free ? 1 : 0;
  }

  // ---------- persistence ----------

  private file(): string {
    return join(SAVE_DIR, `${this.id}.json`);
  }

  private load(): SaveFile | null {
    const f = this.file();
    if (!existsSync(f)) return null;
    try {
      const data = JSON.parse(readFileSync(f, 'utf8')) as SaveFile;
      if (!data || typeof data.seed !== 'number' || !Array.isArray(data.nodes)) return null;
      return data;
    } catch {
      return null;
    }
  }

  save(): void {
    const players: Record<string, SavedPlayer> = { ...this.savedPlayers };
    for (const p of this.players.values()) {
      players[p.token] = { name: p.name, inv: p.inv, x: p.x, y: p.y, boat: p.boat, alt: p.alt };
    }
    this.savedPlayers = players;
    const planted: { id: number; x: number; y: number }[] = [];
    for (const n of this.nodes.values()) {
      if (n.id < 0) planted.push({ id: n.id, x: n.x, y: n.y });
    }
    const payload: SaveFile = {
      seed: this.seed,
      ox: this.ox,
      oy: this.oy,
      w: this.world.w,
      h: this.world.h,
      spawnX: this.spawnX,
      spawnY: this.spawnY,
      voxel: this.voxelEdits.map((e) => ({ ...e })),
      planted,
      nodes: [...this.nodes.values()].map((n) => ({ id: n.id, gone: n.gone, regrowAt: n.regrowAt })),
      structures: [...this.structures.values()],
      tech: [...this.tech],
      crafted: [...this.crafted],
      players,
      chat: this.chat.slice(-40),
    };
    try {
      mkdirSync(dirname(this.file()), { recursive: true });
      writeFileSync(this.file(), JSON.stringify(payload));
    } catch (err) {
      console.error('failed to save room', this.id, err);
    }
  }

  // ---------- world ----------

  tileAt(x: number, y: number): number {
    const tx = Math.floor(x);
    const ty = Math.floor(y);
    if (tx < 0 || ty < 0 || tx >= this.world.w || ty >= this.world.h) return -1;
    return this.world.tiles[ty * this.world.w + tx];
  }

  nodeAt(tx: number, ty: number): SNode | undefined {
    for (const n of this.nodes.values()) {
      if (n.x === tx && n.y === ty) return n;
    }
    return undefined;
  }

  structAt(tx: number, ty: number): SStruct | undefined {
    for (const s of this.structures.values()) {
      if (s.x === tx && s.y === ty) return s;
    }
    return undefined;
  }

  walkable(x: number, y: number): boolean {
    return this.freeAt(x, y, false);
  }

  /** Height of the top solid voxel surface under a point (first hit from above). */
  private voxelSurface(x: number, z: number): number {
    return this.voxel.surfaceAt(x, z)?.y ?? Y0 + 0.5;
  }

  /** Applies one dig, fill or level edit to the server volume (no broadcast). */
  private applyVoxelToVolume(e: VoxelEdit): void {
    if (e.kind === 'fill') this.voxel.fillSphere(e.x, e.y, e.z, e.r);
    else if (e.kind === 'level') this.voxel.levelArea(e.x, e.y, e.z, e.r);
    else this.voxel.carveSphere(e.x, e.y, e.z, e.r);
  }

  /** Free passage for walking or boating. */
  private freeAt(x: number, y: number, boat: boolean): boolean {
    const tx = Math.floor(x);
    const ty = Math.floor(y);
    if (tx < 0 || ty < 0 || tx >= this.world.w || ty >= this.world.h) return false;
    const i = ty * this.world.w + tx;
    return boat ? this.world.tiles[i] === TILE_WATER : this.walk[i] === 1;
  }

  // ---------- path ----------

  /** Nearest free tile to (tx, ty), in rings of 1. It lets you
   *  click the water or a tree and still walk to the shore. */
  private nearestFree(tx: number, ty: number, boat: boolean, dry = false): Waypoint | null {
    const w = this.world.w;
    const h = this.world.h;
    for (let r = 0; r <= 6; r++) {
      let best: Waypoint | null = null;
      let bestD = Infinity;
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
          const x = tx + dx;
          const y = ty + dy;
          if (x < 0 || y < 0 || x >= w || y >= h) continue;
          if (!this.freeAt(x + 0.5, y + 0.5, boat)) continue;
          if (dry && this.world.tiles[y * w + x] === TILE_WATER) continue;
          const d = Math.abs(dx) + Math.abs(dy);
          if (d < bestD) {
            bestD = d;
            best = { x: x + 0.5, y: y + 0.5 };
          }
        }
      }
      if (best) return best;
    }
    return null;
  }

  // ---------- players ----------

  addPlayer(token: string, name: string, ws: WebSocket): SP {
    const existing = [...this.players.values()].find((p) => p.token === token);
    if (existing) {
      // Reconnect: resume the character.
      this.sockets.set(existing.id, ws);
      existing.name = name;
      existing.dirtyInv = true;
      this.dirtyMeta = true;
      return existing;
    }
    const saved = this.savedPlayers[token];
    const id = token;
    let x = this.world.spawn.x + 0.5;
    let y = this.world.spawn.y + 0.5;
    let boat = false;
    if (saved && Number.isFinite(saved.x) && this.freeAt(saved.x, saved.y, !!saved.boat)) {
      x = saved.x;
      y = saved.y;
      boat = !!saved.boat;
    }
    const colorIdx = Math.abs(hashString(token)) % PLAYER_COLORS.length;
    const startAlt =
      saved && saved.alt !== undefined && Number.isFinite(saved.alt)
        ? saved.alt
        : this.voxelSurface(x, y) + 0.04;
    const p: SP = {
      id,
      token,
      name,
      color: PLAYER_COLORS[colorIdx],
      x,
      y,
      dx: 0,
      dy: 1,
      move: null,
      job: null,
      boat,
      sprint: false,
      alt: boat ? BOAT_Y : startAlt,
      vz: 0,
      jumpAt: 0,
      grounded: !boat,
      inv: saved ? { ...saved.inv } : {},
      dirtyInv: true,
      lastChat: 0,
    };
    this.players.set(id, p);
    this.sockets.set(id, ws);
    this.dirtyMeta = true;
    this.systemChat(`${name} joined the colony.`);
    return p;
  }

  removeSocket(ws: WebSocket): void {
    for (const [id, s] of this.sockets) {
      if (s === ws) {
        this.sockets.delete(id);
        const p = this.players.get(id);
        if (p) {
          this.savedPlayers[p.token] = { name: p.name, inv: p.inv, x: p.x, y: p.y, boat: p.boat, alt: p.alt };
          this.save();
          this.systemChat(`${p.name} left.`);
          this.players.delete(id);
          this.dirtyMeta = true;
        }
        return;
      }
    }
  }

  socketFor(id: string): WebSocket | undefined {
    return this.sockets.get(id);
  }

  playerInfo(p: SP): PlayerInfo {
    const act = p.job
      ? { kind: 'gather' as const, nodeId: p.job.nodeId, progress: p.job.progress }
      : null;
    return {
      id: p.id,
      name: p.name,
      color: p.color,
      x: p.x,
      y: p.y,
      dx: p.dx,
      dy: p.dy,
      moving: !!p.move || !!p.job,
      boat: p.boat,
      running: p.sprint && !!p.move,
      alt: p.alt,
      act,
    };
  }

  welcomeFor(p: SP): WelcomeMsg {
    return {
      t: 'welcome',
      youId: p.id,
      roomId: this.id,
      seed: this.seed,
      w: this.world.w,
      h: this.world.h,
      ox: this.ox,
      oy: this.oy,
      spawnX: this.spawnX,
      spawnY: this.spawnY,
      tiles: this.world.tiles,
      heights: this.world.heights,
      voxelEdits: this.voxelEdits.map((e) => ({ ...e })),
      nodes: [...this.nodes.values()].map((n) => ({ ...n })),
      structures: [...this.structures.values()].map((s) => ({ ...s })),
      players: [...this.players.values()].map((q) => this.playerInfo(q)),
      inv: p.inv,
      tech: [...this.tech],
      era: this.era(),
      objective: this.objective(),
      chat: this.chat,
      serverTime: Date.now(),
    };
  }

  // ---------- progression ----------

  era(): number {
    let era = 0;
    for (const d of this.tech) era = Math.max(era, DISCOVERIES[d]?.era ?? 0);
    return era;
  }

  unlock(d: string, by?: SP): void {
    if (this.tech.has(d) || !DISCOVERIES[d]) return;
    this.tech.add(d);
    this.dirtyMeta = true;
    const label = DISCOVERIES[d].name;
    const who = by ? `${by.name} discovered` : 'Discovered';
    this.broadcastToast(`${who}: ${label}!`, 'good');
    this.systemChat(`${who} ${label}.`);
  }

  objective(): string {
    if (!this.tech.has('tools_stone')) {
      return 'Pick up stone, sticks and fiber. Press C and make a cord and a stone hatchet.';
    }
    if (!this.hasStructure('workbench')) {
      return 'Cut trees with the hatchet and build a workbench (B).';
    }
    if (!this.tech.has('fire')) {
      return 'Build a campfire (B): it makes charcoal.';
    }
    if (!this.tech.has('ceramics')) {
      return 'Gather 12 stones and 5 clay (from the water edge) and build a furnace (B).';
    }
    if (!this.tech.has('copper')) {
      return 'Dig underground to find copper: green ore lies in the middle rock layer, from -18 m to -90 m.';
    }
    return 'Copper mastered. Make wire and the hammer — iron and electricity are the next phase.';
  }

  hasStructure(kind: string): boolean {
    for (const s of this.structures.values()) if (s.kind === kind) return true;
    return false;
  }

  nearStation(p: SP, kind: string): boolean {
    for (const s of this.structures.values()) {
      if (s.kind !== kind) continue;
      if (Math.hypot(s.x + 0.5 - p.x, s.y + 0.5 - p.y) <= INTERACT_RANGE + 0.8) return true;
    }
    return false;
  }

  // ---------- inventory ----------

  addItem(p: SP, item: string, count: number): void {
    p.inv[item] = (p.inv[item] ?? 0) + count;
    p.dirtyInv = true;
  }

  has(p: SP, cost: Record<string, number>): boolean {
    return Object.entries(cost).every(([id, n]) => (p.inv[id] ?? 0) >= n);
  }

  pay(p: SP, cost: Record<string, number>): void {
    for (const [id, n] of Object.entries(cost)) {
      const left = (p.inv[id] ?? 0) - n;
      if (left > 0) p.inv[id] = left;
      else delete p.inv[id];
    }
    p.dirtyInv = true;
  }

  // ---------- actions ----------

  toast(p: SP, text: string, kind: 'good' | 'bad' | 'info' = 'info'): void {
    const ws = this.sockets.get(p.id);
    if (ws && ws.readyState === 1) ws.send(JSON.stringify({ t: 'toast', text, kind }));
  }

  broadcastToast(text: string, kind: 'good' | 'bad' | 'info' = 'info'): void {
    const msg = JSON.stringify({ t: 'toast', text, kind });
    for (const ws of this.sockets.values()) if (ws.readyState === 1) ws.send(msg);
  }

  systemChat(text: string): void {
    const entry: ChatMsg = { id: this.nextChatId++, from: '', color: '', text, ts: Date.now() };
    this.chat.push(entry);
    if (this.chat.length > 60) this.chat.shift();
    const payload = JSON.stringify({ t: 'chat', from: entry.from, color: entry.color, text: entry.text, ts: entry.ts });
    for (const ws of this.sockets.values()) if (ws.readyState === 1) ws.send(payload);
  }

  say(p: SP, text: string): void {
    const now = Date.now();
    if (now - p.lastChat < 600) return;
    p.lastChat = now;
    const clean = String(text ?? '')
      .replace(/[\u0000-\u001f]/g, ' ')
      .trim()
      .slice(0, 160);
    if (!clean) return;
    const entry: ChatMsg = {
      id: this.nextChatId++,
      from: p.name,
      color: p.color,
      text: clean,
      ts: now,
    };
    this.chat.push(entry);
    if (this.chat.length > 60) this.chat.shift();
    const payload = JSON.stringify({ t: 'chat', from: entry.from, color: entry.color, text: entry.text, ts: entry.ts });
    for (const ws of this.sockets.values()) if (ws.readyState === 1) ws.send(payload);
  }

  move(p: SP, dx: number, dy: number, run = false): void {
    const len = Math.hypot(dx, dy);
    if (!Number.isFinite(len)) return;
    if (len < 0.01) {
      p.sprint = false;
      p.move = null;
      return;
    }
    p.job = null;
    p.sprint = !!run;
    p.move = { dx: dx / len, dy: dy / len };
  }

  /**
   * A jump request. It starts at once on the ground. A press just before the
   * landing is kept and used at the landing.
   */
  jump(p: SP): void {
    if (p.boat) return;
    const now = Date.now();
    p.jumpAt = now;
    if (p.vz <= 0 && p.grounded) {
      p.vz = JUMP_SPEED;
      p.jumpAt = 0;
      p.grounded = false;
    }
  }

  /** Gets in or out of the boat. The boat stays in the inventory: it is not lost in the water. */
  toggleBoat(p: SP): void {
    this.stop(p);
    if (p.boat) {
      const spot = this.nearestFree(Math.floor(p.x), Math.floor(p.y), false, true);
      if (!spot || Math.hypot(spot.x - p.x, spot.y - p.y) > 3.2) {
        this.toast(p, 'You need dry land nearby to get out.', 'bad');
        return;
      }
      p.x = spot.x;
      p.y = spot.y;
      p.boat = false;
      p.alt = this.voxelSurface(p.x, p.y) + 0.05;
      p.vz = 0;
      p.grounded = true;
      this.toast(p, 'You got out of the boat.', 'good');
      return;
    }
    if ((p.inv.boat ?? 0) <= 0) {
      this.toast(p, 'You have no boat. Make one at the workbench.', 'bad');
      return;
    }
    const spot = this.nearestFree(Math.floor(p.x), Math.floor(p.y), true);
    if (!spot || Math.hypot(spot.x - p.x, spot.y - p.y) > 3.2) {
      this.toast(p, 'Get close to the water to get in the boat.', 'bad');
      return;
    }
    p.x = spot.x;
    p.y = spot.y;
    p.boat = true;
    p.alt = BOAT_Y;
    p.vz = 0;
    this.toast(p, 'Boat in the water. Sail the sea and press V to get out on an island.', 'good');
  }

  stop(p: SP): void {
    p.job = null;
    p.move = null;
    p.sprint = false;
  }

  gather(p: SP, nodeId: number): void {
    if (p.boat) {
      this.toast(p, 'Get out of the boat (V) to gather.', 'bad');
      return;
    }
    const node = this.nodes.get(nodeId);
    if (!node) return;
    if (node.gone) {
      this.toast(
        p,
        node.regrowAt > 0 ? 'That resource was gathered. It grows back.' : 'That never comes back.',
        'bad',
      );
      return;
    }
    const def = NODES[node.type];
    if (!def) return;
    // The hatchet for trees stays for the craft chain. Ore is dug from the
    // voxel terrain with bare hands while the game is being tested.
    if (def.tool) {
      const tier = toolTier(p.inv, def.tool);
      if (tier < def.tier) {
        this.toast(p, `You need ${toolLabel(def.tool, def.tier)}.`, 'bad');
        return;
      }
    }
    if (Math.hypot(node.x + 0.5 - p.x, node.y + 0.5 - p.y) > GATHER_RANGE) {
      this.toast(p, 'Walk closer with WASD or the arrow keys.', 'bad');
      return;
    }
    p.move = null;
    // No auto-walk: the player moves only with the keyboard.
    p.job = { nodeId, progress: 0 };
  }

  /** Plants a sapling: a new tree grows, or the stump grows back. */
  plant(p: SP, x: number, y: number): void {
    if (p.boat) {
      this.toast(p, 'Get out of the boat (V) to plant.', 'bad');
      return;
    }
    if (!Number.isInteger(x) || !Number.isInteger(y)) return;
    if (x < 0 || y < 0 || x >= this.world.w || y >= this.world.h) return;
    if ((p.inv.sapling ?? 0) <= 0) {
      this.toast(p, 'No sapling. Cut trees to get more.', 'bad');
      return;
    }
    if (Math.hypot(x + 0.5 - p.x, y + 0.5 - p.y) > DIG_RANGE) {
      this.toast(p, 'Get closer to the ground.', 'bad');
      return;
    }
    if (Math.abs(x + 0.5 - p.x) < 0.5 && Math.abs(y + 0.5 - p.y) < 0.5) {
      this.toast(p, 'Move off this tile.', 'bad');
      return;
    }
    const i = y * this.world.w + x;
    const base = this.world.tiles[i];
    if (base !== TILE_GRASS && base !== TILE_FOREST && base !== TILE_HILL) {
      this.toast(p, 'Trees only grow on grass, forest or hill.', 'bad');
      return;
    }
    const groundTop = groundY(this.world.heights, this.world.w, this.world.h, x + 0.5, y + 0.5);
    const surf = this.voxelSurface(x + 0.5, y + 0.5);
    if (surf < groundTop - 0.5) {
      this.toast(p, 'Fill the hole before you plant.', 'bad');
      return;
    }
    if (surf > groundTop + 0.5) {
      this.toast(p, 'Dig the ground there first.', 'bad');
      return;
    }
    if (this.structAt(x, y)) {
      this.toast(p, 'There is a building there.', 'bad');
      return;
    }
    const node = this.nodeAt(x, y);
    if (node && !node.gone) {
      this.toast(p, 'There is already a resource there.', 'bad');
      return;
    }
    if (node && node.type !== 'tree') {
      this.toast(p, 'This ground already gave stone and never comes back.', 'bad');
      return;
    }
    this.pay(p, { sapling: 1 });
    if (node) {
      node.gone = false;
      node.regrowAt = 0;
      this.dirtyNodes.add(node.id);
    } else {
      const id = this.nextNodeId++;
      this.nodes.set(id, { id, type: 'tree', x, y, gone: false, regrowAt: 0 });
      this.dirtyNodes.add(id);
    }
    this.refreshWalk(x, y);
    this.toast(p, 'Sapling planted. A tree grew.', 'good');
  }

  craft(p: SP, recipeId: string): void {
    const r = recipeById(recipeId);
    if (!r) return;
    if (r.requires && !r.requires.every((d) => this.tech.has(d))) {
      this.toast(p, 'That recipe is not discovered yet.', 'bad');
      return;
    }
    if (r.station && !this.nearStation(p, r.station)) {
      this.toast(p, `You need a ${stationName(r.station)} nearby.`, 'bad');
      return;
    }
    if (!this.has(p, r.cost)) {
      this.toast(p, 'Not enough materials.', 'bad');
      return;
    }
    this.pay(p, r.cost);
    this.addItem(p, r.out.item, r.out.count);
    this.crafted.add(r.out.item);
    if (r.unlock) this.unlock(r.unlock, p);
    if (r.out.item === 'copper_bar') this.unlock('copper', p);
    this.toast(p, `+${r.out.count} ${itemName(r.out.item)}`, 'good');
  }

  build(p: SP, kind: string, x: number, y: number): void {
    const def = buildDef(kind);
    if (!def) return;
    if (p.boat) {
      this.toast(p, 'Get out of the boat (V) to build.', 'bad');
      return;
    }
    if (!Number.isInteger(x) || !Number.isInteger(y)) return;
    if (def.requires && !def.requires.every((d) => this.tech.has(d))) {
      this.toast(p, 'You do not know how to build that yet.', 'bad');
      return;
    }
    if (Math.hypot(x + 0.5 - p.x, y + 0.5 - p.y) > BUILD_RANGE) {
      this.toast(p, 'Too far away to build there.', 'bad');
      return;
    }
    const t = this.tileAt(x, y);
    if (t < 0 || t === TILE_WATER) {
      this.toast(p, 'You cannot build on water.', 'bad');
      return;
    }
    if (this.structAt(x, y)) {
      this.toast(p, 'Something is already on that tile.', 'bad');
      return;
    }
    const node = this.nodeAt(x, y);
    if (node && !node.gone) {
      this.toast(p, 'There is a resource there. Gather it before you build.', 'bad');
      return;
    }
    if (Math.abs(x + 0.5 - p.x) < 0.5 && Math.abs(y + 0.5 - p.y) < 0.5) {
      this.toast(p, 'You are standing on that tile.', 'bad');
      return;
    }
    if (!this.has(p, def.cost)) {
      this.toast(p, `Not enough materials: ${costLabel(def.cost)}.`, 'bad');
      return;
    }
    this.pay(p, def.cost);
    const st: SStruct = { id: this.nextStructId++, kind, x, y };
    if (def.storage) st.items = {};
    if (def.furnace) {
      st.furnace = { input: null, inputN: 0, fuel: null, fuelN: 0, out: null, outN: 0, progress: 0 };
    }
    this.structures.set(st.id, st);
    this.dirtyStructs.add(st.id);
    this.refreshWalk(x, y);
    if (def.unlock) this.unlock(def.unlock, p);
    this.toast(p, `${def.name} built.`, 'good');
  }

  demolish(p: SP, sid: number): void {
    const st = this.structures.get(sid);
    if (!st) return;
    if (Math.hypot(st.x + 0.5 - p.x, st.y + 0.5 - p.y) > BUILD_RANGE) {
      this.toast(p, 'Too far away to demolish.', 'bad');
      return;
    }
    const def = buildDef(st.kind);
    if (!def) return;
    // Returns half of the materials.
    for (const [id, n] of Object.entries(def.cost)) this.addItem(p, id, Math.max(1, Math.floor(n / 2)));
    if (st.items) for (const [id, n] of Object.entries(st.items)) this.addItem(p, id, n);
    if (st.furnace) {
      if (st.furnace.input) this.addItem(p, st.furnace.input, st.furnace.inputN);
      if (st.furnace.fuel) this.addItem(p, st.furnace.fuel, st.furnace.fuelN);
      if (st.furnace.out) this.addItem(p, st.furnace.out, st.furnace.outN);
    }
    this.structures.delete(sid);
    this.dirtyStructs.add(sid);
    this.refreshWalk(st.x, st.y);
    this.toast(p, `${def.name} demolished; half of the materials came back.`);
  }

  furnaceAction(p: SP, sid: number, op: 'load' | 'take', item?: string): void {
    const st = this.structures.get(sid);
    if (!st?.furnace) return;
    const def = buildDef(st.kind);
    if (!def || Math.hypot(st.x + 0.5 - p.x, st.y + 0.5 - p.y) > INTERACT_RANGE + 0.8) return;
    const f = st.furnace;
    if (op === 'take') {
      if (!f.out || f.outN <= 0) return;
      this.addItem(p, f.out, f.outN);
      f.out = null;
      f.outN = 0;
      this.dirtyStructs.add(sid);
      return;
    }
    if (!item) return;
    if ((p.inv[item] ?? 0) <= 0) return;
    if (FUELS.has(item)) {
      if (f.fuel && f.fuel !== item && f.fuelN > 0) {
        this.toast(p, 'Empty the current fuel before you change it.', 'bad');
        return;
      }
      f.fuel = item;
      f.fuelN += 1;
    } else if (SMELTS[item]) {
      if (f.input && f.input !== item && f.inputN > 0) {
        this.toast(p, 'Finish the current batch before you change the ore.', 'bad');
        return;
      }
      f.input = item;
      f.inputN += 1;
    } else {
      this.toast(p, 'The furnace only takes copper ore, clay or fuel.', 'bad');
      return;
    }
    this.pay(p, { [item]: 1 });
    this.dirtyStructs.add(sid);
  }

  chestAction(p: SP, sid: number, op: 'deposit' | 'withdraw', item: string, count?: number): void {
    const st = this.structures.get(sid);
    if (!st?.items) return;
    const def = buildDef(st.kind);
    if (!def || Math.hypot(st.x + 0.5 - p.x, st.y + 0.5 - p.y) > INTERACT_RANGE + 0.8) return;
    const n = Math.max(1, Math.min(99, Math.floor(count ?? 1)));
    if (op === 'deposit') {
      const have = p.inv[item] ?? 0;
      if (have <= 0) return;
      const move = Math.min(n, have);
      this.pay(p, { [item]: move });
      st.items[item] = (st.items[item] ?? 0) + move;
    } else {
      const have = st.items[item] ?? 0;
      if (have <= 0) return;
      const move = Math.min(n, have);
      st.items[item] = have - move;
      if (st.items[item] <= 0) delete st.items[item];
      this.addItem(p, item, move);
    }
    this.dirtyStructs.add(sid);
  }

  // ---------- map growth ----------

  /** A player reached the edge: the world gains a new band on that side. */
  private maybeGrow(): void {
    let addL = 0;
    let addT = 0;
    let addR = 0;
    let addB = 0;
    for (const p of this.players.values()) {
      if (p.x < GROW_MARGIN) addL = GROW_BAND;
      if (p.y < GROW_MARGIN) addT = GROW_BAND;
      if (p.x > this.world.w - GROW_MARGIN) addR = GROW_BAND;
      if (p.y > this.world.h - GROW_MARGIN) addB = GROW_BAND;
    }
    if (!addL && !addT && !addR && !addB) return;
    this.grow(addL, addT, addR, addB);
  }

  /** Rebuilds the world in a bigger rectangle and moves everything to the new grid. */
  private grow(addL: number, addT: number, addR: number, addB: number): void {
    const ow = this.world.w;
    const oh = this.world.h;
    const nw = ow + addL + addR;
    const nh = oh + addT + addB;
    const ox = this.ox - addL;
    const oy = this.oy - addT;
    this.world = generateWorld(this.seed, nw, nh, ox, oy, this.spawnX, this.spawnY);
    this.ox = ox;
    this.oy = oy;
    // Old entities move with the grid...
    for (const n of this.nodes.values()) {
      n.x += addL;
      n.y += addT;
    }
    for (const s of this.structures.values()) {
      s.x += addL;
      s.y += addT;
    }
    for (const p of this.players.values()) {
      p.x += addL;
      p.y += addT;
    }
    // ...and the new band resources already come in the right grid.
    for (const n of this.world.nodes) {
      if (this.nodes.has(n.id)) continue;
      this.nodes.set(n.id, { id: n.id, type: n.type, x: n.x, y: n.y, gone: false, regrowAt: 0 });
    }
    // The voxel volume grows with the map: move the old edits and rebuild it.
    for (const e of this.voxelEdits) {
      e.x += addL;
      e.z += addT;
    }
    this.voxel = new Volume(this.world.heights, this.world.tiles, nw, nh, this.seed);
    for (const e of this.voxelEdits) this.applyVoxelToVolume(e);
    this.buildWalk();
    this.dirtyWorld = { w: nw, h: nh, ox, oy };
  }

  // ---------- tick ----------

  tick(dt: number): void {
    const now = Date.now();
    for (const p of this.players.values()) {
      if (p.job) this.tickJob(p, dt);
      this.tickVoxelPlayer(p, dt, now);
    }
    this.maybeGrow();
    for (const n of this.nodes.values()) {
      if (n.gone && n.regrowAt > 0 && now >= n.regrowAt) {
        n.gone = false;
        n.regrowAt = 0;
        this.dirtyNodes.add(n.id);
        this.refreshWalk(n.x, n.y);
      }
    }
    for (const s of this.structures.values()) {
      if (s.furnace) this.tickFurnace(s, dt);
    }
    this.saveTimer += dt * 1000;
    if (this.saveTimer >= SAVE_INTERVAL_MS) {
      this.saveTimer = 0;
      this.save();
    }
  }

  private tickFurnace(s: SStruct, dt: number): void {
    const f = s.furnace;
    if (!f) return;
    if (!f.input || f.inputN <= 0 || !f.fuel || f.fuelN <= 0) return;
    const recipe = SMELTS[f.input];
    if (!recipe) return;
    if (f.out && f.out !== recipe.out) return;
    if (f.outN >= 24) return;
    if (f.progress <= 0) f.progress = 0.0001;
    f.progress += dt / recipe.time;
    this.dirtyStructs.add(s.id);
    if (f.progress >= 1) {
      f.progress = 0;
      f.inputN -= 1;
      f.fuelN -= 1;
      f.out = recipe.out;
      f.outN += 1;
      if (f.inputN <= 0) f.input = null;
      if (f.fuelN <= 0) f.fuel = null;
      if (f.out === 'copper_bar') this.unlock('copper');
    }
  }

  private tickJob(p: SP, dt: number): void {
    const job = p.job;
    if (!job) return;
    const node = this.nodes.get(job.nodeId);
    if (!node || node.gone) {
      p.job = null;
      return;
    }
    const def = NODES[node.type];
    if (!def) {
      p.job = null;
      return;
    }
    const cx = node.x + 0.5;
    const cy = node.y + 0.5;
    const dist = Math.hypot(cx - p.x, cy - p.y);
    if (dist > GATHER_RANGE) {
      p.job = null;
      this.toast(p, 'Walk closer with WASD or the arrow keys.', 'bad');
      return;
    }
    // Gathering in progress.
    let rate = 1 / def.duration;
    if (def.tool && toolTier(p.inv, def.tool) > def.tier) rate *= 1.3;
    job.progress = Math.min(1, job.progress + dt * rate);
    p.dx = cx - p.x;
    p.dy = cy - p.y;
    if (job.progress >= 1) {
      for (const y of def.yields) this.addItem(p, y.item, y.count);
      node.gone = true;
      node.regrowAt = def.respawn > 0 ? Date.now() + def.respawn * 1000 : 0;
      this.dirtyNodes.add(node.id);
      this.refreshWalk(node.x, node.y);
      p.job = null;
      this.toast(p, `${def.yields.map((y) => `+${y.count} ${itemName(y.item)}`).join(' · ')}`, 'good');
      if (def.respawn <= 0) {
        this.toast(
          p,
          node.type === 'tree' ? 'Cut down. Plant a sapling to grow another.' : 'Never comes back.',
          'info',
        );
      }
    }
  }

  /** Moves the boat on the water: only water tiles are free. */
  private step(p: SP, dx: number, dy: number, dt: number, run = false): boolean {
    const len = Math.hypot(dx, dy);
    if (len < 1e-5) return false;
    p.dx = dx / len;
    p.dy = dy / len;
    const speed = PLAYER_SPEED * (run ? PLAYER_RUN_SPEED : 1);
    const dist = speed * dt;
    const vx = p.dx * dist;
    const vy = p.dy * dist;
    const free = (nx: number, ny: number): boolean => this.freeAt(nx, ny, p.boat);
    let moved = false;
    if (free(p.x + vx, p.y + vy)) {
      p.x += vx;
      p.y += vy;
      moved = true;
    } else if (free(p.x + vx, p.y)) {
      p.x += vx;
      moved = true;
    } else if (free(p.x, p.y + vy)) {
      p.y += vy;
      moved = true;
    }
    p.x = Math.max(0.2, Math.min(this.world.w - 0.2, p.x));
    p.y = Math.max(0.2, Math.min(this.world.h - 0.2, p.y));
    return moved;
  }

  /**
   * Smooth voxel player physics: walk, jump and fall on the signed distance
   * field. Three balls stacked along the body push out of the earth, so the
   * body climbs slopes, enters dug holes and tunnels, and stops at walls.
   */
  private tickVoxelPlayer(p: SP, dt: number, now: number): void {
    if (p.boat) {
      const m = p.move;
      if (m) this.step(p, m.dx, m.dy, dt, p.sprint);
      p.alt = BOAT_Y;
      p.vz = 0;
      p.grounded = true;
      return;
    }
    const m = p.move;
    let mx = m ? m.dx : 0;
    let mz = m ? m.dy : 0;
    const ml = Math.hypot(mx, mz);
    if (ml > 1) {
      mx /= ml;
      mz /= ml;
    }
    const speed = PLAYER_SPEED * (p.sprint ? PLAYER_RUN_SPEED : 1);
    const idle = ml <= 0.001 || !!p.job;
    if (!idle) {
      p.dx = mx;
      p.dy = mz;
      const nx = p.x + mx * speed * dt;
      const nz = p.y + mz * speed * dt;
      // Standing trees and solid buildings keep their tile; everything else is the field.
      if (this.freeAt(nx, nz, false)) {
        p.x = nx;
        p.y = nz;
      } else if (this.freeAt(nx, p.y, false)) {
        p.x = nx;
      } else if (this.freeAt(p.x, nz, false)) {
        p.y = nz;
      }
    }
    if (bufferedJump(p.jumpAt, now) && p.grounded) {
      p.vz = JUMP_SPEED;
      p.jumpAt = 0;
      p.grounded = false;
    }
    const prevAlt = p.alt;
    p.vz -= GRAVITY * dt;
    p.alt += p.vz * dt;
    if (idle) {
      // Standing still: never push sideways. Resolving a steep slope along
      // its normal every tick made an idle body slide downhill. Hold x and y
      // and rest the feet on the floor below, found by a downward ray.
      p.grounded = false;
      const floor = this.voxel.rayCast(p.x, Math.max(prevAlt, p.alt) + 0.55, p.y, 0, -1, 0, 8);
      if (floor && floor.ny >= 0.1) {
        const restAlt = floor.y + Math.min(0.32 / Math.max(floor.ny, 0.15), 0.4) - 0.41;
        if (p.alt <= restAlt) {
          p.alt = restAlt;
          if (p.vz < 0) p.vz = 0;
          p.grounded = true;
        }
      }
    } else {
      const g = this.grad;
      let grounded = false;
      for (let iter = 0; iter < 3; iter++) {
        for (let h = 0; h < 3; h++) {
          const sy = p.alt + (h === 0 ? 0.36 : h === 1 ? 0.95 : 1.5);
          const d = this.voxel.distance(p.x, sy, p.y, g);
          if (d >= 0.32) continue;
          const push = 0.32 - d;
          p.x += g.x * push;
          p.alt += g.y * push;
          p.y += g.z * push;
          if (g.y > 0.4) {
            grounded = true;
            if (p.vz < 0) p.vz = 0;
          } else if (g.y < -0.4 && p.vz > 0) {
            p.vz = 0;
          }
        }
      }
      p.grounded = grounded;
    }
    if (p.x < 0.3) p.x = 0.3;
    else if (p.x > this.world.w - 0.3) p.x = this.world.w - 0.3;
    if (p.y < 0.3) p.y = 0.3;
    else if (p.y > this.world.h - 0.3) p.y = this.world.h - 0.3;
    if (p.alt < Y0 + 0.02) {
      p.alt = Y0 + 0.02;
      p.vz = 0;
      p.grounded = true;
    }
  }

  /**
   * Smooth voxel dig or fill at an aimed point. Any material gives way without
   * a tool: earth gives soil, stone gives stone, and ore pockets give their
   * ore. The sphere edit goes to every player and stays in the save.
   */
  private sphereDig(
    p: SP,
    m: {
      x: number;
      y: number;
      z: number;
      nx: number;
      ny: number;
      nz: number;
      r: number;
      fill?: boolean;
      level?: boolean;
    },
  ): void {
    if (p.boat) {
      this.toast(p, 'Get out of the boat (V) to work the ground.', 'bad');
      return;
    }
    if (
      !Number.isFinite(m.x) ||
      !Number.isFinite(m.y) ||
      !Number.isFinite(m.z) ||
      !Number.isFinite(m.nx) ||
      !Number.isFinite(m.ny) ||
      !Number.isFinite(m.nz)
    ) {
      return;
    }
    const r = Math.max(0.3, Math.min(1.6, Number.isFinite(m.r) ? m.r : 0.85));
    const nl = Math.hypot(m.nx, m.ny, m.nz) || 1;
    const nx = m.nx / nl;
    const ny = m.ny / nl;
    const nz = m.nz / nl;
    const eyeY = p.alt + 1.62;
    if (Math.hypot(m.x - p.x, m.y - eyeY, m.z - p.y) > 11) {
      this.toast(p, 'Get closer to the ground.', 'bad');
      return;
    }
    p.job = null;
    p.move = null;
    p.sprint = false;
    if (m.fill) {
      const edit: VoxelEdit = {
        kind: 'fill',
        x: m.x + nx * r * 0.5,
        y: m.y + ny * r * 0.5,
        z: m.z + nz * r * 0.5,
        r,
      };
      this.voxel.fillSphere(edit.x, edit.y, edit.z, edit.r);
      this.pushVoxelEdit(edit);
      return;
    }
    const gain = new Array<number>(9).fill(0);
    if (m.level) {
      const edit: VoxelEdit = { kind: 'level', x: m.x, y: m.y, z: m.z, r };
      this.voxel.levelArea(edit.x, edit.y, edit.z, edit.r, gain);
      this.pushVoxelEdit(edit);
      this.grantDig(p, gain);
      return;
    }
    const edit: VoxelEdit = {
      kind: 'dig',
      x: m.x - nx * r * 0.4,
      y: m.y - ny * r * 0.4,
      z: m.z - nz * r * 0.4,
      r,
    };
    this.voxel.carveSphere(edit.x, edit.y, edit.z, edit.r, gain);
    this.pushVoxelEdit(edit);
    this.grantDig(p, gain);
  }

  /** Gives the player the materials removed by a dig or a level edit. */
  private grantDig(p: SP, gain: number[]): void {
    const parts: string[] = [];
    const grant = (item: string, cells: number, div: number): void => {
      if (cells <= 0) return;
      const n = Math.max(1, Math.round(cells / div));
      this.addItem(p, item, n);
      parts.push(`+${n} ${itemName(item)}`);
    };
    grant('soil', gain[M_TOP] + gain[M_SOIL] + gain[M_CLAY], 6);
    grant('stone', gain[M_STONE] + gain[M_DEEP], 5);
    grant('coal', gain[M_COAL], 3);
    grant('copper_ore', gain[M_COPPER], 3);
    grant('iron_ore', gain[M_IRON], 3);
    if (parts.length) this.toast(p, parts.join(' · '), 'good');
  }

  private pushVoxelEdit(e: VoxelEdit): void {
    this.voxelEdits.push(e);
    this.dirtyVoxel.push(e);
  }

  // ---------- messages ----------

  handle(p: SP, msg: ClientMsg): void {
    switch (msg.t) {
      case 'move':
        this.move(p, msg.dx, msg.dy, msg.run);
        break;
      case 'jump':
        this.jump(p);
        break;
      case 'gather':
        this.gather(p, msg.nodeId);
        break;
      case 'sphereDig':
        this.sphereDig(p, msg);
        break;
      case 'plant':
        this.plant(p, msg.x, msg.y);
        break;
      case 'boat':
        this.toggleBoat(p);
        break;
      case 'stop':
        this.stop(p);
        break;
      case 'craft':
        this.craft(p, msg.recipe);
        break;
      case 'build':
        this.build(p, msg.kind, msg.x, msg.y);
        break;
      case 'demolish':
        this.demolish(p, msg.sid);
        break;
      case 'furnace':
        this.furnaceAction(p, msg.sid, msg.op, msg.item);
        break;
      case 'chest':
        this.chestAction(p, msg.sid, msg.op, msg.item, msg.count);
        break;
      case 'chat':
        this.say(p, msg.text);
        break;
      default:
        break;
    }
  }

  // ---------- network ----------

  broadcastTick(): void {
    const players = [...this.players.values()].map((p) => this.playerInfo(p));
    const nodes = [...this.dirtyNodes].map((id) => {
      const n = this.nodes.get(id);
      return n ? ({ ...n } as NodeInfo) : null;
    });
    const structs = [...this.dirtyStructs]
      .map((id) => this.structures.get(id))
      .filter((s): s is SStruct => !!s);
    const goneStructs = [...this.dirtyStructs].filter((id) => !this.structures.has(id));
    const base: TickMsg = { t: 'tick', players };
    if (this.dirtyWorld) base.world = this.dirtyWorld;
    if (nodes.length) base.nodes = nodes.filter((n): n is NodeInfo => !!n);
    if (this.dirtyVoxel.length) {
      base.voxel = this.dirtyVoxel.map((e) => ({ ...e }));
    }
    if (structs.length) base.structures = structs.map((s) => ({ ...s }));
    if (goneStructs.length) base.removed = goneStructs;
    if (this.dirtyMeta) {
      base.tech = [...this.tech];
      base.era = this.era();
      base.objective = this.objective();
    }
    for (const [id, p] of this.players) {
      const ws = this.sockets.get(id);
      if (!ws || ws.readyState !== 1) continue;
      const msg: TickMsg = { ...base };
      if (p.dirtyInv) msg.inv = p.inv;
      ws.send(JSON.stringify(msg));
      p.dirtyInv = false;
    }
    this.dirtyNodes.clear();
    this.dirtyStructs.clear();
    this.dirtyVoxel.length = 0;
    this.dirtyMeta = false;
    this.dirtyWorld = null;
  }
}

function toolLabel(kind: 'axe' | 'pickaxe', tier: number): string {
  const names = TOOL_NAMES[kind];
  return names[Math.min(tier, names.length - 1)];
}

function stationName(station: string): string {
  if (station === 'workbench') return 'workbench';
  if (station === 'campfire') return 'campfire';
  if (station === 'furnace') return 'furnace';
  return station;
}

function costLabel(cost: Record<string, number>): string {
  return Object.entries(cost)
    .map(([id, n]) => `${n} ${ITEMS[id]?.name ?? id}`)
    .join(', ');
}

function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h | 0;
}

// Reexports for the server index.
export { TICK_MS };
