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
  buildDef,
  itemName,
  recipeById,
  toolTier,
} from '../shared/data.ts';
import {
  BOAT_Y,
  BUILD_RANGE,
  CAVE_LAYERS,
  CELL_H,
  CELL_REACH,
  caveCellBits,
  caveTopLayer,
  cleanDug,
  DIG_RANGE,
  dugCellTop,
  LAYER_COUNT,
  PLAYER_HEIGHT,
  layerBottomY,
  layerDug,
  layerOfY,
  layerTopY,
  GATHER_RANGE,
  GRAVITY,
  GROW_BAND,
  GROW_MARGIN,
  MAP_H,
  MAP_W,
  digHeight,
  INTERACT_RANGE,
  JUMP_SPEED,
  MAX_CUT,
  MIN_MOUND,
  MOUND_LIFT,
  PLAYER_COLORS,
  PLAYER_RUN_SPEED,
  PLAYER_SPEED,
  SEA_LEVEL,
  STEP_UP,
  TICK_MS,
} from '../shared/constants.ts';
import {
  TILE_FOREST,
  TILE_GRASS,
  TILE_HILL,
  TILE_ROCK,
  TILE_SAND,
  TILE_WATER,
  type ChatMsg,
  type ClientMsg,
  type FurnaceInfo,
  type Inventory,
  type NodeInfo,
  type PlayerInfo,
  type TerrainEdit,
  type TickMsg,
  type WaterEdit,
  type WelcomeMsg,
  type WorldMsg,
} from '../shared/types.ts';
import {
  airStep,
  bodyHeight,
  canRise,
  dugTopAt,
  floorAt,
  solidInBand,
  terrainTop,
  topSolid,
  type BodyWorld,
} from '../shared/cavephys.ts';
import { bufferedJump, jumpCase } from '../shared/jump.ts';
import { elevationY, groundY } from '../shared/terrain.ts';
import { generateWorld, type World } from '../shared/worldgen.ts';
import { WaterSim } from './watersim.ts';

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

/** A dig cut or a fill in progress. */
interface DigJob {
  x: number;
  y: number;
  fill: boolean;
  progress: number;
  /** Cave layer to dig or fill; undefined = the old column cut or fill. */
  layer?: number;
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
  dig: DigJob | null;
  /** In the boat: moves only on water. */
  boat: boolean;
  /** Shift is held while walking. */
  sprint: boolean;
  /** Height of the feet in world units. The ground, a block top or the water. */
  alt: number;
  /** Upward speed while the body is in the air; 0 on the ground. */
  vz: number;
  /** Time of the last Space press, kept for a landing that comes soon. */
  jumpAt: number;
  /** Time the feet last stood on a surface, for the jump grace after an edge. */
  groundAt: number;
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
  /** Feet height in world units, so a player saved in a tunnel wakes there. */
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
  /** Dug tiles: [index, cuts]. */
  cuts?: [number, number][];
  /** Dug underground layers: [index, mask], one bit per layer. */
  dug?: [number, number][];
  /** Buried veins already found (indices), so they do not appear again. */
  veins?: number[];
  /** Cave water cells: [cell key, amount 0..1]. */
  water?: WaterEdit[];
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
  /** Dig cuts per tile (0 = original ground). */
  cuts: number[] = [];
  /** Dug underground layers per tile: one bit per layer. */
  dug: number[] = [];
  /** Original ground: filling never goes above it. */
  private baseTiles: number[] = [];
  private baseHeights: number[] = [];
  /** Hidden veins by tile index. */
  private buried = new Map<number, { type: string; depth: number; taken: boolean }>();
  /** Cave water: basins, levels and inflow streams. */
  private waterSim!: WaterSim;
  /** Ground tiles that changed since the last tick. */
  private dirtyTerrain = new Set<number>();
  /** The map grew this tick: the client must rebuild the ground. */
  private dirtyWorld: WorldMsg | null = null;
  private saveTimer = 0;
  /** Free tile (1) or blocked (0): standing tree and solid building. */
  private walk = new Uint8Array(0);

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
    this.baseTiles = this.world.tiles.slice();
    this.baseHeights = this.world.heights.slice();
    this.cuts = new Array<number>(this.world.w * this.world.h).fill(0);
    this.dug = new Array<number>(this.cuts.length).fill(0);
    for (const v of this.world.buried) {
      this.buried.set(v.y * this.world.w + v.x, { type: v.type, depth: v.depth, taken: false });
    }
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
      // Dug ground: the same cut math rebuilds height and pit.
      for (const [i, c] of saved.cuts ?? []) {
        if (!Number.isInteger(i) || i < 0 || i >= this.cuts.length) continue;
        const cut = Math.max(MIN_MOUND, Math.min(MAX_CUT, Math.floor(c)));
        if (!cut) continue;
        this.cuts[i] = cut;
        // A dirt pile lifts the ground, so a body stands on top of it.
        this.world.heights[i] = this.heightFor(i, cut);
        this.settleTile(i, cut);
      }
      // Dug underground cells. Saves without `dug` start with solid ground.
      for (const [i, mask] of saved.dug ?? []) {
        if (!Number.isInteger(i) || i < 0 || i >= this.dug.length) continue;
        const m = cleanDug(mask);
        if (m) this.dug[i] = m;
      }
      for (const i of saved.veins ?? []) {
        const v = this.buried.get(i);
        if (!v) continue;
        v.taken = true;
        this.world.tiles[i] = TILE_ROCK;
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
    this.waterSim = new WaterSim(this);
    this.waterSim.load(saved?.water);
    this.buildWalk();
  }

  // ---------- collision ----------

  /** Builds the collision grid in one pass (checking tile by tile would cost
   *  on the tick: `walkable` runs several times per player per second). */
  private buildWalk(): void {
    const n = this.world.w * this.world.h;
    const walk = new Uint8Array(n).fill(1);
    // Water is walkable. A player can wade or swim into it; sea floors are open too.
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
    const cuts: [number, number][] = [];
    const dug: [number, number][] = [];
    for (let i = 0; i < this.cuts.length; i++) {
      if (this.cuts[i] !== 0) cuts.push([i, this.cuts[i]]);
      if (this.dug[i] !== 0) dug.push([i, this.dug[i]]);
    }
    const veins: number[] = [];
    for (const [i, v] of this.buried) if (v.taken) veins.push(i);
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
      cuts,
      dug,
      veins,
      water: this.waterSim.serialize(),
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

  /** The world view shared with the cave collision math. */
  private body(): BodyWorld {
    return {
      w: this.world.w,
      h: this.world.h,
      heights: this.world.heights,
      tiles: this.world.tiles,
      cuts: this.cuts,
      dug: this.dug,
    };
  }

  /**
   * Ground height under a point at rest: a soil block top, a dug cave floor or
   * the water float, with the same rules as the body floor.
   */
  private playerSurface(x: number, y: number, boat: boolean): number {
    if (boat) return BOAT_Y;
    const body = this.body();
    return floorAt(body, x, y, terrainTop(body, x, y));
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
    const startAlt = saved && saved.alt !== undefined && Number.isFinite(saved.alt) ? saved.alt : this.playerSurface(x, y, false);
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
      dig: null,
      boat,
      sprint: false,
      alt: boat ? BOAT_Y : floorAt(this.body(), x, y, startAlt),
      vz: 0,
      jumpAt: 0,
      groundAt: 0,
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
    const act = p.dig
      ? {
          kind: 'dig' as const,
          nodeId: -1,
          progress: p.dig.progress,
          x: p.dig.x,
          y: p.dig.y,
          layer: p.dig.layer,
        }
      : p.job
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
      moving: !!p.move || !!p.job || !!p.dig,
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
      cuts: this.cuts,
      dug: this.dug,
      water: this.waterSim.welcome(),
      flows: this.waterSim.flows.map((f) => ({ ...f })),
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
      return 'Dig underground to find copper veins: look for signs while digging. Deep seams give more ore.';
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
    p.dig = null;
    p.sprint = !!run;
    p.move = { dx: dx / len, dy: dy / len };
  }

  /**
   * A jump request. It starts at once on the ground. A press just before the
   * landing is kept and used at the landing, and a press just after a block
   * edge still jumps (coyote time).
   */
  jump(p: SP): void {
    if (p.boat) return;
    const now = Date.now();
    p.jumpAt = now;
    if (this.tryJump(p, now)) p.jumpAt = 0;
  }

  /** True when the jump starts now: on the ground, or in the short edge grace. */
  private tryJump(p: SP, now: number): boolean {
    const body = this.body();
    const surface = floorAt(body, p.x, p.y, p.alt);
    if (jumpCase(p.alt, p.vz, surface, p.groundAt, now) === 'hold') return false;
    if (!canRise(body, p.x, p.y, p.alt)) return false;
    p.vz = this.jumpSpeed(p);
    return true;
  }

  /** Jump speed, reduced when the feet are in cave water. */
  private jumpSpeed(p: SP): number {
    const sub = this.waterSim.submersion(p.x, p.y, p.alt);
    return JUMP_SPEED * (sub > 0.7 ? 0.5 : sub > 0.15 ? 0.78 : 1);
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
      p.alt = this.playerSurface(p.x, p.y, false);
      p.vz = 0;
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
    p.alt = this.playerSurface(p.x, p.y, true);
    p.vz = 0;
    this.toast(p, 'Boat in the water. Sail the sea and press V to get out on an island.', 'good');
  }

  stop(p: SP): void {
    p.job = null;
    p.dig = null;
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
    p.dig = null;
    // No auto-walk: the player moves only with the keyboard.
    p.job = { nodeId, progress: 0 };
  }

  // ---------- terrain editing ----------

  /**
   * Top layer of the two-layer cave cell a layer action works on. In a dug
   * run it is the pair that holds the aimed layer. A wall at the height of
   * the cell the feet are in keeps that cell's top, so the new cell lines up
   * with the floor and ceiling of the tunnel.
   */
  private caveCellTop(p: SP, x: number, y: number, layer: number): number {
    const w = this.world.w;
    const mask = this.dug[y * w + x] ?? 0;
    if (layerDug(mask, layer)) return dugCellTop(mask, layer);
    const ptx = Math.floor(p.x);
    const pty = Math.floor(p.y);
    if (ptx >= 0 && pty >= 0 && ptx < w && pty < this.world.h) {
      const pm = this.dug[pty * w + ptx] ?? 0;
      const fk = layerOfY(p.alt + 1e-6);
      if (layerDug(pm, fk)) {
        const top = dugCellTop(pm, fk);
        if (layer >= top - 1 && layer <= top) return top;
      }
    }
    return caveTopLayer(layer);
  }

  /**
   * Starts a dig (or fill) on one tile, or on one cave layer of a tile when
   * `layer` is given. The change happens at the end of the strike.
   */
  private startTerrain(p: SP, x: number, y: number, fill: boolean, layer?: number): void {
    if (p.boat) {
      this.toast(p, 'Get out of the boat (V) to work the ground.', 'bad');
      return;
    }
    if (!Number.isInteger(x) || !Number.isInteger(y)) return;
    if (x < 0 || y < 0 || x >= this.world.w || y >= this.world.h) return;
    if (p.dig) return;
    const i = y * this.world.w + x;
    const tile = this.world.tiles[i];
    if (layer === undefined) {
      if (Math.hypot(x + 0.5 - p.x, y + 0.5 - p.y) > DIG_RANGE) {
        this.toast(p, 'Get closer to the ground.', 'bad');
        return;
      }
    }
    const node = this.nodeAt(x, y);
    if (node && !node.gone) {
      this.toast(p, 'There is a resource there. Gather it first.', 'bad');
      return;
    }
    if (this.structAt(x, y)) {
      this.toast(p, 'There is a building there.', 'bad');
      return;
    }
    // Cave cells: two layers of earth next to open air, so the body stands upright.
    if (layer !== undefined) {
      if (!Number.isInteger(layer) || layer < 0 || layer >= LAYER_COUNT) return;
      const top = this.caveCellTop(p, x, y, layer);
      const lo = top - 1;
      // Reach to the tile square itself, not to its centre: a cave wall is
      // worked from close by, even when the tile centre is farther away.
      const dx = Math.max(x - p.x, 0, p.x - (x + 1));
      const dy = Math.max(y - p.y, 0, p.y - (y + 1));
      if (Math.hypot(dx, dy) > DIG_RANGE) {
        this.toast(p, 'Get closer to the ground.', 'bad');
        return;
      }
      // The cell must be at body height (one layer of slack above or below).
      const yb = layerBottomY(lo);
      const yt = layerTopY(top);
      const gap = Math.max(0, yb - (p.alt + PLAYER_HEIGHT), p.alt - yt);
      if (gap > CELL_REACH + 0.01) {
        this.toast(p, 'That layer is out of reach.', 'bad');
        return;
      }
      if (fill) {
        if (!layerDug(this.dug[i], lo) || !layerDug(this.dug[i], top)) {
          this.toast(p, 'There is no open cell there.', 'bad');
          return;
        }
        if (this.playerInCell(x, y, lo) || this.playerInCell(x, y, top)) {
          this.toast(p, 'Someone is in the way.', 'bad');
          return;
        }
        if ((p.inv.soil ?? 0) < CAVE_LAYERS) {
          this.toast(p, 'No soil left. Dig soft ground to get more.', 'bad');
          return;
        }
        this.pay(p, { soil: CAVE_LAYERS });
      } else {
        if (!this.earthAt(x, y, lo) || !this.earthAt(x, y, top)) {
          this.toast(p, 'There is no ground in that cell.', 'bad');
          return;
        }
        if (!this.airNextTo(x, y, lo) && !this.airNextTo(x, y, top)) {
          this.toast(p, 'Dig next to open air to open a cell.', 'bad');
          return;
        }
        if (tile === TILE_ROCK && toolTier(p.inv, 'pickaxe') < 1) {
          this.toast(p, 'Rock needs a stone pickaxe.', 'bad');
          return;
        }
        const vein = this.veinAtCell(x, y, lo) ?? this.veinAtCell(x, y, top);
        if (vein && this.veinBlocked(p, vein)) return;
      }
      p.move = null;
      p.job = null;
      p.dig = { x, y, fill, progress: 0, layer: top };
      return;
    }
    const cut = this.cuts[i];
    if (fill) {
      // On flat ground the block goes above the tile: nobody may stand there.
      if (cut === 0 && this.playerOnTile(x, y)) {
        this.toast(p, 'Step off this tile to place a block.', 'bad');
        return;
      }
      if ((p.inv.soil ?? 0) <= 0) {
        this.toast(p, 'No soil left. Dig soft ground to get more.', 'bad');
        return;
      }
      this.pay(p, { soil: 1 });
    } else {
      if (cut >= MAX_CUT) {
        this.toast(p, 'The pit is already deep. Fill it to dig again.', 'bad');
        return;
      }
      if (tile === TILE_ROCK && toolTier(p.inv, 'pickaxe') < 1) {
        this.toast(p, 'Rock needs a stone pickaxe.', 'bad');
        return;
      }
      const vein = this.buried.get(i);
      if (vein && !vein.taken && cut + 1 === vein.depth) {
        if (this.veinBlocked(p, vein)) return;
      }
    }
    p.move = null;
    p.job = null;
    p.dig = { x, y, fill, progress: 0 };
  }

  /**
   * Drawn top of a tile in world units: the smooth ground at its centre, or
   * the top of a soil mound. Same rule as the client renderer.
   */
  private tileTopY(x: number, y: number): number {
    const w = this.world.w;
    const h = this.world.h;
    const i = y * w + x;
    if (this.cuts[i] < 0) return elevationY(this.world.heights[i]);
    return groundY(this.world.heights, w, h, x + 0.5, y + 0.5);
  }

  /** Earth in a layer of a tile: below the tile top and not dug. */
  private earthAt(x: number, y: number, k: number): boolean {
    if (x < 0 || y < 0 || x >= this.world.w || y >= this.world.h) return false;
    const i = y * this.world.w + x;
    if (!(layerBottomY(k) < this.tileTopY(x, y) - 0.02)) return false;
    return !layerDug(this.dug[i], k);
  }

  /**
   * Hidden vein of a tile that sits in cave layer `k`: one cut is one layer
   * high, so the vein is in the layer that holds its centre. A cave cell
   * checks both of its layers.
   */
  private veinAtCell(x: number, y: number, k: number): { type: string; depth: number; taken: boolean } | null {
    const vein = this.buried.get(y * this.world.w + x);
    if (!vein || vein.taken) return null;
    return this.veinLayer(x, y, vein) === k ? vein : null;
  }

  /** Cave layer that holds the hidden vein of a tile, or -1. */
  private veinLayer(x: number, y: number, vein: { depth: number }): number {
    const vy = this.tileTopY(x, y) - (vein.depth - 0.5) * CELL_H;
    const k = layerOfY(vy);
    return k >= 0 && k < LAYER_COUNT ? k : -1;
  }

  /** Pickaxe tier gate for an ore vein: true when the tool is too weak. */
  private veinBlocked(p: SP, vein: { type: string }): boolean {
    const tier = toolTier(p.inv, 'pickaxe');
    if (vein.type === 'iron' && tier < 3) {
      this.toast(p, 'Iron is too hard: you need a bronze pickaxe.', 'bad');
      return true;
    }
    if (tier < 1) {
      this.toast(p, 'You hit ore: you need a stone pickaxe.', 'bad');
      return true;
    }
    return false;
  }

  /** Marks a vein as taken and gives its ore (deep seams give more). */
  private takeVein(p: SP, vein: { type: string; depth: number; taken: boolean }): void {
    vein.taken = true;
    const def = NODES[vein.type];
    const drop = def?.yields[0];
    const bonus = vein.depth >= 6 ? 3 : vein.depth >= 3 ? 2 : 1;
    if (drop) {
      const count = drop.count * bonus;
      this.addItem(p, drop.item, count);
      this.toast(p, `Vein found: +${count} ${itemName(drop.item)}!`, 'good');
    }
    this.systemChat(`${p.name} found ${def?.name ?? vein.type} while digging.`);
  }

  /** Air in a layer of a tile: above the tile top, or already dug. */
  private airAt(x: number, y: number, k: number): boolean {
    if (x < 0 || y < 0 || x >= this.world.w || y >= this.world.h) return false;
    if (k < 0 || k >= LAYER_COUNT) return false;
    return !this.earthAt(x, y, k);
  }

  /**
   * A layer cell next to open air: above, on a side, below, or above a dug
   * cell. Only such a cell can be dug. Earth without support never falls.
   */
  private airNextTo(x: number, y: number, k: number): boolean {
    if (k + 1 >= LAYER_COUNT || this.airAt(x, y, k + 1)) return true;
    return (
      this.airAt(x - 1, y, k) ||
      this.airAt(x + 1, y, k) ||
      this.airAt(x, y - 1, k) ||
      this.airAt(x, y + 1, k) ||
      this.airAt(x, y, k - 1)
    );
  }

  /**
   * A body inside a hole or tunnel cell (it cannot be filled in). A player
   * standing on the ground above the cell is not in the way.
   */
  private playerInCell(x: number, y: number, k: number): boolean {
    const top = this.tileTopY(x, y);
    const yb = layerBottomY(k);
    const yt = layerTopY(k);
    for (const pl of this.players.values()) {
      if (pl.boat) continue;
      if (pl.x + 0.3 < x || pl.x - 0.3 > x + 1) continue;
      if (pl.y + 0.3 < y || pl.y - 0.3 > y + 1) continue;
      // Only a body that is below the ground top (in the hole) is trapped.
      if (pl.alt >= top - 0.25) continue;
      if (pl.alt < yt && pl.alt + PLAYER_HEIGHT > yb) return true;
    }
    return false;
  }

  /**
   * Ground height of a tile after its cuts. A pit goes down; a dirt pile lifts
   * the mesh, so the ground slopes up into the pile and a body can stand on it.
   */
  private heightFor(i: number, cut: number): number {
    if (cut < 0) return this.baseHeights[i] + MOUND_LIFT * -cut;
    return digHeight(this.baseHeights[i], cut);
  }

  /**
   * A soil block in the sea becomes a shore only after it rises above the
   * surface. Taking the block back turns the tile into water again.
   */
  private settleTile(i: number, cut: number): void {
    if (cut === 0) {
      this.world.tiles[i] = this.baseTiles[i];
      return;
    }
    if (this.baseTiles[i] === TILE_WATER) {
      this.world.tiles[i] = this.world.heights[i] >= SEA_LEVEL ? TILE_SAND : TILE_WATER;
    }
  }

  /** A player whose feet are on this tile. */
  private playerOnTile(x: number, y: number): boolean {
    for (const pl of this.players.values()) {
      if (Math.floor(pl.x) === x && Math.floor(pl.y) === y) return true;
    }
    return false;
  }

  dig(p: SP, x: number, y: number, layer?: number): void {
    this.startTerrain(p, x, y, false, layer);
  }

  fill(p: SP, x: number, y: number, layer?: number): void {
    this.startTerrain(p, x, y, true, layer);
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
    const base = this.baseTiles[i];
    if (base !== TILE_GRASS && base !== TILE_FOREST && base !== TILE_HILL) {
      this.toast(p, 'Trees only grow on grass, forest or hill.', 'bad');
      return;
    }
    if (this.cuts[i] > 0) {
      this.toast(p, 'Fill the pit before you plant.', 'bad');
      return;
    }
    if (this.cuts[i] < 0) {
      this.toast(p, 'There is a soil block there. Dig it first.', 'bad');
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

  private tickDig(p: SP, dt: number): void {
    const d = p.dig;
    if (!d) return;
    p.dx = d.x + 0.5 - p.x;
    p.dy = d.y + 0.5 - p.y;
    d.progress = Math.min(1, d.progress + dt * (d.fill ? 1.7 : 1.05));
    if (d.progress < 1) return;
    p.dig = null;
    if (d.fill) {
      if (d.layer === undefined) this.applyFill(p, d.x, d.y);
      else this.applyFillCell(p, d.x, d.y, d.layer);
    } else {
      if (d.layer === undefined) this.applyCut(p, d.x, d.y);
      else this.applyCutCell(p, d.x, d.y, d.layer);
    }
  }

  /**
   * One dug cave cell: both layers of earth leave the cell and soil or stone
   * comes out (one per layer). The earth above and beside the cell stays where
   * it is: nothing collapses.
   */
  private applyCutCell(p: SP, x: number, y: number, k: number): void {
    const i = y * this.world.w + x;
    const top = caveTopLayer(k);
    const lo = top - 1;
    if (!this.earthAt(x, y, lo) || !this.earthAt(x, y, top)) return;
    if (!this.airNextTo(x, y, lo) && !this.airNextTo(x, y, top)) return;
    const tile = this.world.tiles[i];
    if (tile === TILE_ROCK && toolTier(p.inv, 'pickaxe') < 1) return;
    this.dug[i] = cleanDug(this.dug[i] | caveCellBits(top));
    if (tile === TILE_ROCK) {
      this.addItem(p, 'stone', CAVE_LAYERS);
      this.toast(p, `+${CAVE_LAYERS} Stone`, 'good');
    } else {
      this.addItem(p, 'soil', CAVE_LAYERS);
      this.toast(p, `+${CAVE_LAYERS} Soil`, 'good');
    }
    // A seam in either layer of the cell can be mined straight from the cave.
    const vein = this.veinAtCell(x, y, lo) ?? this.veinAtCell(x, y, top);
    if (vein) this.takeVein(p, vein);
    this.dirtyTerrain.add(i);
    this.refreshWalk(x, y);
    this.waterSim.rebuildAll();
    if (
      this.waterSim.flows.some(
        (f) =>
          f.kind === 'vein' &&
          Math.abs(f.x - (x + 0.5)) <= 1.1 &&
          Math.abs(f.z - (y + 0.5)) <= 1.1,
      )
    ) {
      this.toast(p, 'Water vein! Water is pouring into the cave.', 'info');
    }
  }

  /** Fills one dug cave cell back with earth: 2 soil were paid at the start. */
  private applyFillCell(p: SP, x: number, y: number, k: number): void {
    const i = y * this.world.w + x;
    const top = caveTopLayer(k);
    const bits = caveCellBits(top);
    if ((this.dug[i] & bits) === 0) return;
    this.dug[i] = cleanDug(this.dug[i] & ~bits);
    this.dirtyTerrain.add(i);
    this.refreshWalk(x, y);
    this.waterSim.rebuildAll();
    this.toast(p, 'Cell filled.', 'good');
  }

  /** One cut: the ground goes down, soil or stone comes out, and a vein may show. */
  private applyCut(p: SP, x: number, y: number): void {
    const i = y * this.world.w + x;
    const cut = this.cuts[i];
    if (cut >= MAX_CUT) return;
    // A dirt pile comes off first: one layer up, and the soil goes back.
    if (cut < 0) {
      const next = cut + 1;
      this.cuts[i] = next;
      this.world.heights[i] = this.heightFor(i, next);
      this.settleTile(i, next);
      this.addItem(p, 'soil', 1);
      this.toast(p, '+1 Soil', 'good');
      this.dirtyTerrain.add(i);
      this.refreshWalk(x, y);
      this.waterSim.rebuildAll();
      return;
    }
    const tile = this.world.tiles[i];
    const vein = this.buried.get(i);
    const hitVein = !!vein && !vein.taken && cut + 1 === vein.depth;
    this.cuts[i] = cut + 1;
    this.world.heights[i] = digHeight(this.baseHeights[i], cut + 1);
    this.settleTile(i, cut + 1);
    if (tile === TILE_ROCK) this.addItem(p, 'stone', 1);
    else this.addItem(p, 'soil', 1);
    if (hitVein && vein) {
      this.world.tiles[i] = TILE_ROCK;
      this.takeVein(p, vein);
    } else if (tile === TILE_ROCK) {
      this.toast(p, '+1 Stone', 'good');
    } else {
      this.toast(p, '+1 Soil', 'good');
    }
    // Prospecting: on the first cut, it tells you if a hidden vein is nearby.
    // Without this the player digs blind and never learns where to look.
    if (!hitVein && cut === 0) {
      const near = this.nearbyVein(x, y);
      if (near) {
        const where = near.depth > 6 ? 'deep down' : 'nearby';
        const hint = near.dist === 0 ? 'Dig here.' : 'Dig around.';
        this.toast(p, `A sign of ${NODES[near.type]?.name ?? near.type} ${where}. ${hint}`, 'info');
      }
    }
    this.dirtyTerrain.add(i);
    this.refreshWalk(x, y);
    this.waterSim.rebuildAll();
  }

  /** Nearest hidden vein (up to 2 tiles away) and its depth. */
  private nearbyVein(x: number, y: number): { type: string; depth: number; dist: number } | null {
    let best: { type: string; depth: number; dist: number } | null = null;
    let bestD = 99;
    for (const [i, v] of this.buried) {
      if (v.taken) continue;
      const vx = i % this.world.w;
      const vy = (i / this.world.w) | 0;
      const d = Math.max(Math.abs(vx - x), Math.abs(vy - y));
      if (d > 2) continue;
      if (d < bestD) {
        bestD = d;
        best = { type: v.type, depth: v.depth, dist: d };
      }
    }
    return best;
  }

  /** Gives back one layer of soil: a hole rises, and grass gets a dirt pile. */
  private applyFill(p: SP, x: number, y: number): void {
    const i = y * this.world.w + x;
    const cut = this.cuts[i];
    const next = cut - 1;
    this.cuts[i] = next;
    this.world.heights[i] = this.heightFor(i, next);
    this.settleTile(i, next);
    this.dirtyTerrain.add(i);
    this.refreshWalk(x, y);
    this.waterSim.rebuildAll();
    this.toast(
      p,
      next === 0 ? 'Ground filled.' : next < 0 ? 'Soil block placed.' : 'One more layer of soil.',
      'good',
    );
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
    this.baseTiles = this.world.tiles.slice();
    this.baseHeights = this.world.heights.slice();
    const cuts = new Array<number>(nw * nh).fill(0);
    const dug = new Array<number>(nw * nh).fill(0);
    for (let y = 0; y < oh; y++) {
      for (let x = 0; x < ow; x++) {
        const oi = y * ow + x;
        const ni = (y + addT) * nw + (x + addL);
        cuts[ni] = this.cuts[oi];
        dug[ni] = this.dug[oi] ?? 0;
      }
    }
    this.cuts = cuts;
    this.dug = dug;
    const buried = new Map<number, { type: string; depth: number; taken: boolean }>();
    for (const [i, v] of this.buried) {
      const x = i % ow;
      const y = (i / ow) | 0;
      buried.set((y + addT) * nw + (x + addL), v);
    }
    // The new band brings its own hidden veins; the old area keeps its state.
    for (const v of this.world.buried) {
      const idx = v.y * nw + v.x;
      if (!buried.has(idx)) buried.set(idx, { type: v.type, depth: v.depth, taken: false });
    }
    this.buried = buried;
    // Open pits, dirt piles and veins stay on the new ground.
    for (let i = 0; i < cuts.length; i++) {
      if (cuts[i] === 0) continue;
      this.world.heights[i] = this.heightFor(i, cuts[i]);
      this.settleTile(i, cuts[i]);
      if (buried.get(i)?.taken) this.world.tiles[i] = TILE_ROCK;
    }
    this.waterSim.grow(ow, addL, addT, nw);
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
      if (p.dig) { p.dig.x += addL; p.dig.y += addT; }
      p.alt = p.boat ? BOAT_Y : floorAt(this.body(), p.x, p.y, p.alt);
      p.vz = 0;
    }
    // ...and the new band resources already come in the right grid.
    for (const n of this.world.nodes) {
      if (this.nodes.has(n.id)) continue;
      this.nodes.set(n.id, { id: n.id, type: n.type, x: n.x, y: n.y, gone: false, regrowAt: 0 });
    }
    this.buildWalk();
    this.dirtyWorld = { w: nw, h: nh, ox, oy };
  }

  // ---------- tick ----------

  tick(dt: number): void {
    const now = Date.now();
    for (const p of this.players.values()) {
      if (p.dig) this.tickDig(p, dt);
      else if (p.job) this.tickJob(p, dt);
      else this.tickIntent(p, dt);
      this.tickVertical(p, dt, now);
    }
    this.maybeGrow();
    this.waterSim.tick(dt);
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
    if (this.saveTimer >= 30_000) {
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

  private tickIntent(p: SP, dt: number): void {
    const m = p.move;
    if (!m) return;
    this.step(p, m.dx, m.dy, dt, p.sprint);
  }

  /**
   * Vertical movement: the feet follow the ground while walking, leave it on a
   * jump and land on the first surface below, including a soil block top.
   */
  private tickVertical(p: SP, dt: number, now: number): void {
    if (p.boat) {
      p.alt = BOAT_Y;
      p.vz = 0;
      return;
    }
    const body = this.body();
    const floor = floorAt(body, p.x, p.y, p.alt);
    if (p.vz <= 0 && p.alt <= floor + 0.02) {
      this.stand(p, floor, now);
      return;
    }
    const sub = this.waterSim.submersion(p.x, p.y, p.alt);
    const air = airStep(body, p.x, p.y, p.alt, p.vz, dt, GRAVITY * (sub > 0.15 ? 0.85 : 1));
    if (sub > 0.15 && air.vz < -2.4) air.vz = -2.4;
    p.alt = air.alt;
    p.vz = air.vz;
    if (p.alt <= floor) this.stand(p, floor, now);
  }

  /**
   * The feet touch a surface. A press kept in the buffer starts the next jump
   * at once, so Space just before the landing is not lost.
   */
  private stand(p: SP, surface: number, now: number): void {
    p.alt = surface;
    p.groundAt = now;
    if (!bufferedJump(p.jumpAt, now) || !canRise(this.body(), p.x, p.y, p.alt)) {
      p.vz = 0;
      return;
    }
    p.jumpAt = 0;
    p.vz = this.jumpSpeed(p);
  }

  /** A soil block is solid: a body only enters it from above. */
  private soilWall(p: SP, nx: number, ny: number): boolean {
    if (p.boat) return false;
    const tx = Math.floor(nx);
    const ty = Math.floor(ny);
    if (tx < 0 || ty < 0 || tx >= this.world.w || ty >= this.world.h) return false;
    const i = ty * this.world.w + tx;
    if (this.cuts[i] >= 0) return false;
    return elevationY(this.world.heights[i]) > p.alt + STEP_UP;
  }

  /**
   * True when a cave wall or a low ceiling blocks a step to (nx, ny). On the
   * open surface the old rules apply. Inside a dug cell the feet must stay in
   * air and the body must fit under the ceiling of the target.
   */
  private caveBlocked(p: SP, body: BodyWorld, nx: number, ny: number): boolean {
    if (p.boat) return false;
    if (p.alt >= terrainTop(body, p.x, p.y) - 0.05) return false;
    const top = terrainTop(body, nx, ny);
    if (p.alt >= top - 0.02) return false;
    const tx = Math.floor(nx);
    const ty = Math.floor(ny);
    const k = layerOfY(p.alt + 1e-6);
    if (!layerDug(body.dug[ty * body.w + tx] ?? 0, k)) {
      // A tunnel mouth opens on the surface: step up onto intact ground that
      // is not above the top of the cell the feet are in.
      return !(topSolid(body, nx, ny) === top && top <= dugTopAt(body, p.x, p.y, p.alt) + 0.02);
    }
    const h = bodyHeight(body, nx, ny, p.alt);
    return h <= 0.01 || solidInBand(body, nx, ny, p.alt, p.alt + h);
  }

  /** Slope (height per tile) in the step direction: >0 uphill, <0 downhill. */
  private slopeAt(x: number, y: number, dx: number, dy: number): number {
    const w = this.world.w;
    const h = this.world.h;
    const tx = Math.max(0, Math.min(w - 1, Math.floor(x)));
    const ty = Math.max(0, Math.min(h - 1, Math.floor(y)));
    const hs = this.world.heights;
    const l = hs[ty * w + Math.max(0, tx - 1)];
    const r = hs[ty * w + Math.min(w - 1, tx + 1)];
    const u = hs[Math.max(0, ty - 1) * w + tx];
    const d = hs[Math.min(h - 1, ty + 1) * w + tx];
    return ((r - l) * 0.5) * dx + ((d - u) * 0.5) * dy;
  }

  private step(p: SP, dx: number, dy: number, dt: number, run = false): boolean {
    const len = Math.hypot(dx, dy);
    if (len < 1e-5) return false;
    p.dx = dx / len;
    p.dy = dy / len;
    // Slower uphill, a bit faster downhill: the hill feels heavy.
    const rise = this.slopeAt(p.x, p.y, p.dx, p.dy);
    const pace = Math.max(0.72, Math.min(1.12, 1 - rise * 4.5));
    const speed = PLAYER_SPEED * (run ? PLAYER_RUN_SPEED : 1);
    const sub = p.boat ? 0 : this.waterSim.submersion(p.x, p.y, p.alt);
    const waterPace = sub > 0.9 ? 0.58 : sub > 0.15 ? 0.8 : 1;
    const dist = speed * dt * pace * waterPace;
    const vx = p.dx * dist;
    const vy = p.dy * dist;
    // A soil block taller than the feet blocks the step: jump to get on top.
    // A cave wall or a low ceiling also blocks the step.
    const body = this.body();
    const free = (nx: number, ny: number): boolean =>
      this.freeAt(nx, ny, p.boat) && !this.soilWall(p, nx, ny) && !this.caveBlocked(p, body, nx, ny);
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
      case 'dig':
        this.dig(p, msg.x, msg.y, msg.layer);
        break;
      case 'fill':
        this.fill(p, msg.x, msg.y, msg.layer);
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
    if (this.dirtyTerrain.size) {
      const terrain: TerrainEdit[] = [...this.dirtyTerrain].map((i) => ({
        i,
        h: this.world.heights[i],
        t: this.world.tiles[i],
        c: this.cuts[i],
        dug: this.dug[i] ?? 0,
      }));
      base.terrain = terrain;
    }
    const water = this.waterSim.takeDirty();
    if (water) base.water = water;
    const flows = this.waterSim.takeFlows();
    if (flows) base.flows = flows;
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
    this.dirtyTerrain.clear();
    this.dirtyMeta = false;
    this.dirtyWorld = null;
  }
}

function toolLabel(kind: 'axe' | 'pickaxe', tier: number): string {
  const names = kind === 'axe' ? ['hands', 'stone hatchet', 'copper axe', 'bronze axe'] : ['hands', 'stone pickaxe', 'copper pickaxe', 'bronze pickaxe'];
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
