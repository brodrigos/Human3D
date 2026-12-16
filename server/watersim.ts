/**
 * Cave water simulation.
 *
 * Every dug cave layer cell can hold water (0..1 of its height). Connected
 * cells form a basin: a flat water level is set from the water already in it
 * (volume conservation), and while a basin has a source (sea above or beside
 * it, or a water vein) its level rises at WATER_RISE_SPEED up to the source
 * head. The same pass records the inflow points so the client can draw the
 * waterfall or the side stream.
 *
 * Sea cells are implicit sources at y = 0. Water veins are deterministic
 * cells in the earth: a vein inside a dug cell, in the wall beside it or in
 * the ceiling above it feeds the basin.
 */
import {
  CELL_H,
  LAYER_COUNT,
  layerBottomY,
  layerDug,
  layerOfY,
  layerTopY,
} from '../shared/constants.ts';
import { TILE_WATER, type WaterEdit, type WaterFlowInfo } from '../shared/types.ts';
import {
  SEA_SURFACE_Y,
  WATER_RISE_SPEED,
  isSeaCell,
  seaWaterInLayer,
  tileGroundTop,
  waterCellKey,
  waterCellLayer,
  waterCellTile,
  waterVeinAt,
  type WaterWorld,
} from '../shared/water.ts';

export interface WaterHost {
  world: {
    w: number;
    h: number;
    heights: number[];
    tiles: number[];
  };
  cuts: number[];
  dug: number[];
  seed: number;
  ox: number;
  oy: number;
}

interface CompCell {
  key: number;
  i: number;
  k: number;
  tx: number;
  ty: number;
  /** Bottom and top of the layer cell. */
  b: number;
  t: number;
  /** Highest water surface the cell can hold (ground at a tunnel mouth caps it). */
  cap: number;
  /** Spill height where the cell opens to the sky on land; Infinity when buried. */
  spill: number;
}

interface RawFlow {
  x: number;
  y: number;
  z: number;
  dx: number;
  dy: number;
  dz: number;
  kind: 'top' | 'side' | 'vein';
  priority: number;
}

interface Comp {
  cells: CompCell[];
  level: number;
  target: number;
  active: boolean;
  flows: WaterFlowInfo[];
}

const MAX_COMP_FLOWS = 12;
/** Quantize small changes so tiny float drift is not sent over the network. */
const AMOUNT_EPS = 0.0008;

function cellAmount(c: CompCell, level: number): number {
  return Math.max(0, Math.min(1, (Math.min(level, c.cap) - c.b) / CELL_H));
}

function levelForVolume(cells: CompCell[], vol: number): number {
  let lo = Infinity;
  let hi = -Infinity;
  let total = 0;
  for (const c of cells) {
    if (c.b < lo) lo = c.b;
    if (c.cap > hi) hi = c.cap;
    total += Math.max(0, (c.cap - c.b) / CELL_H);
  }
  if (!Number.isFinite(lo)) return 0;
  if (vol <= 1e-5) return lo;
  if (vol >= total - 1e-5) return hi;
  for (let it = 0; it < 34; it++) {
    const mid = (lo + hi) / 2;
    let v = 0;
    for (const c of cells) v += cellAmount(c, mid);
    if (v < vol) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

function roundAmount(a: number): number {
  return Math.round(a * 10000) / 10000;
}

/** Adds a horizontal inflow on one side of a tile: 0 west, 1 east, 2 north, 3 south. */
function pushSideFlow(
  flows: RawFlow[],
  tx: number,
  ty: number,
  dir: number,
  y: number,
  kind: RawFlow['kind'],
  priority: number,
): void {
  if (dir === 0) flows.push({ x: tx, y, z: ty + 0.5, dx: 1, dy: 0, dz: 0, kind, priority });
  else if (dir === 1) flows.push({ x: tx + 1, y, z: ty + 0.5, dx: -1, dy: 0, dz: 0, kind, priority });
  else if (dir === 2) flows.push({ x: tx + 0.5, y, z: ty, dx: 0, dy: 0, dz: 1, kind, priority });
  else flows.push({ x: tx + 0.5, y, z: ty + 1, dx: 0, dy: 0, dz: -1, kind, priority });
}

export class WaterSim {
  private host: WaterHost;
  private comps: Comp[] = [];
  private nextFlowId = 1;
  /** Wet cave cells: cell key -> water amount 0..1. */
  private amt = new Map<number, number>();
  private dirty = new Set<number>();
  private veinCache = new Map<number, boolean>();
  /** Current active inflows, as sent to clients. */
  flows: WaterFlowInfo[] = [];
  flowsDirty = false;

  constructor(host: WaterHost) {
    this.host = host;
  }

  private veinAt(tx: number, ty: number, k: number): boolean {
    const w = this.host.world.w;
    const h = this.host.world.h;
    if (tx < 0 || ty < 0 || tx >= w || ty >= h) return false;
    if (k < 0 || k >= LAYER_COUNT) return false;
    const key = waterCellKey(ty * w + tx, k);
    let v = this.veinCache.get(key);
    if (v === undefined) {
      v = waterVeinAt(this.host.seed, this.host.ox + tx, this.host.oy + ty, k);
      this.veinCache.set(key, v);
    }
    return v;
  }

  /** True when a water vein exists in the solid earth of this layer cell. */
  private solidVein(tx: number, ty: number, k: number, tops: Float32Array): boolean {
    const w = this.host.world.w;
    const h = this.host.world.h;
    if (tx < 0 || ty < 0 || tx >= w || ty >= h) return false;
    if (k < 0 || k >= LAYER_COUNT) return false;
    const i = ty * w + tx;
    if (layerBottomY(k) >= tops[i] - 0.02) return false;
    return this.veinAt(tx, ty, k);
  }

  load(saved: WaterEdit[] | undefined): void {
    this.amt = new Map();
    this.comps = [];
    this.flows = [];
    this.flowsDirty = false;
    this.dirty.clear();
    this.veinCache.clear();
    const maxKey = this.host.world.w * this.host.world.h * LAYER_COUNT;
    const list = Array.isArray(saved) ? saved : [];
    for (const e of list) {
      if (!Array.isArray(e) || e.length !== 2) continue;
      const key = Number(e[0]);
      const a = Number(e[1]);
      if (!Number.isInteger(key) || key < 0 || key >= maxKey || !Number.isFinite(a) || a <= 0.0005) continue;
      this.amt.set(key, Math.max(0, Math.min(1, a)));
    }
    this.rebuildAll();
    this.dirty.clear();
    this.flowsDirty = false;
  }

  /** Wet cells for a new player. */
  welcome(): WaterEdit[] {
    const out: WaterEdit[] = [];
    for (const [key, a] of this.amt) if (a > 0.0005) out.push([key, roundAmount(a)]);
    return out;
  }

  /** Wet cells for the save file. */
  serialize(): WaterEdit[] {
    return this.welcome();
  }

  /** Water amount changes since the last tick, or null when unchanged. */
  takeDirty(): WaterEdit[] | null {
    if (!this.dirty.size) return null;
    const out: WaterEdit[] = [];
    for (const key of this.dirty) out.push([key, roundAmount(this.amt.get(key) ?? 0)]);
    this.dirty.clear();
    return out;
  }

  /** Full flow list when it changed, or null. */
  takeFlows(): WaterFlowInfo[] | null {
    if (!this.flowsDirty) return null;
    this.flowsDirty = false;
    return this.flows.map((f) => ({ ...f }));
  }

  /**
   * Remaps stored water to a grown map and rebuilds the basins. The caller
   * replaces host.world, host.cuts and host.dug first.
   */
  grow(oldW: number, addL: number, addT: number, newW: number): void {
    const mapped = new Map<number, number>();
    for (const [key, a] of this.amt) {
      const i = waterCellTile(key);
      const k = waterCellLayer(key);
      const x = i % oldW;
      const y = Math.floor(i / oldW);
      const ni = (y + addT) * newW + (x + addL);
      mapped.set(waterCellKey(ni, k), a);
    }
    this.amt = mapped;
    this.veinCache.clear();
    this.dirty.clear();
    this.rebuildAll();
    // The client drops its old water map with the world message and takes
    // this full refresh.
    for (const key of this.amt.keys()) this.dirty.add(key);
    this.flowsDirty = true;
  }

  /** Water depth around the body's feet inside a flooded cave cell. */
  submersion(x: number, y: number, alt: number): number {
    const w = this.host.world.w;
    const h = this.host.world.h;
    const tx = Math.floor(x);
    const ty = Math.floor(y);
    if (tx < 0 || ty < 0 || tx >= w || ty >= h) return 0;
    const k = layerOfY(alt + 0.02);
    if (k < 0 || k >= LAYER_COUNT) return 0;
    const i = ty * w + tx;
    if (!layerDug(this.host.dug[i] ?? 0, k)) return 0;
    const a = this.amt.get(waterCellKey(i, k)) ?? 0;
    if (a <= 0.002) return 0;
    const surface = layerBottomY(k) + Math.min(1, a) * CELL_H;
    return Math.max(0, surface - alt);
  }

  /**
   * Rebuilds every basin of cave cells from scratch. The water already stored
   * in the cells is the conserved volume; sources set the target level.
   */
  rebuildAll(): void {
    const world: WaterWorld = {
      w: this.host.world.w,
      h: this.host.world.h,
      heights: this.host.world.heights,
      tiles: this.host.world.tiles,
      cuts: this.host.cuts,
      dug: this.host.dug,
    };
    const w = world.w;
    const h = world.h;
    const tiles = world.tiles;
    const dug = world.dug;
    const n = w * h;
    const tops = new Float32Array(n);
    for (let ty = 0; ty < h; ty++) {
      for (let tx = 0; tx < w; tx++) {
        tops[ty * w + tx] = tileGroundTop(world, tx, ty);
      }
    }

    const cells: CompCell[] = [];
    const byKey = new Map<number, CompCell>();
    for (let i = 0; i < n; i++) {
      const mask = dug[i] ?? 0;
      if (!mask) continue;
      const tx = i % w;
      const ty = Math.floor(i / w);
      const tile = tiles[i];
      const top = tops[i];
      for (let k = 0; k < LAYER_COUNT; k++) {
        if (!layerDug(mask, k)) continue;
        if (isSeaCell(world, tx, ty, k, top)) continue;
        const b = layerBottomY(k);
        if (tile !== TILE_WATER && b >= top - 0.02) continue;
        const t = layerTopY(k);
        let cap = t;
        let spill = Infinity;
        if (tile !== TILE_WATER) {
          cap = Math.min(t, Math.max(b, top));
          if (cap < t - 1e-4) spill = cap;
        }
        const key = waterCellKey(i, k);
        const c: CompCell = { key, i, k, tx, ty, b, t, cap, spill };
        cells.push(c);
        byKey.set(key, c);
      }
    }

    const prevAmt = this.amt;
    const nextAmt = new Map<number, number>();
    const newComps: Comp[] = [];
    const newFlows: WaterFlowInfo[] = [];
    const visited = new Set<number>();

    // Water in a cell that was filled in (no longer a cave cell) is pushed
    // into the remaining cave cells next to it, so filling does not destroy it.
    const extraVol = new Map<number, number>();
    for (const [key, a] of prevAmt) {
      if (a <= 0.0005 || byKey.has(key)) continue;
      this.dirty.add(key);
      const i = waterCellTile(key);
      const k = waterCellLayer(key);
      if (i < 0 || i >= n || k < 0 || k >= LAYER_COUNT) continue;
      const tx = i % w;
      const ty = Math.floor(i / w);
      const neighbours: number[] = [];
      if (k > 0 && byKey.has(waterCellKey(i, k - 1))) neighbours.push(waterCellKey(i, k - 1));
      if (k + 1 < LAYER_COUNT && byKey.has(waterCellKey(i, k + 1))) neighbours.push(waterCellKey(i, k + 1));
      if (tx > 0 && byKey.has(waterCellKey(i - 1, k))) neighbours.push(waterCellKey(i - 1, k));
      if (tx + 1 < w && byKey.has(waterCellKey(i + 1, k))) neighbours.push(waterCellKey(i + 1, k));
      if (ty > 0 && byKey.has(waterCellKey(i - w, k))) neighbours.push(waterCellKey(i - w, k));
      if (ty + 1 < h && byKey.has(waterCellKey(i + w, k))) neighbours.push(waterCellKey(i + w, k));
      if (!neighbours.length) continue;
      const share = a / neighbours.length;
      for (const nk of neighbours) extraVol.set(nk, (extraVol.get(nk) ?? 0) + share);
    }

    const sideY = (b: number, cap: number): number =>
      Math.max(b + 0.08, Math.min(cap - 0.08, SEA_SURFACE_Y - 0.1));
    const veinY = (k: number, b: number, cap: number): number =>
      Math.max(b + 0.08, Math.min(cap, layerTopY(k)));

    const neighbourKeys = (c: CompCell): number[] => {
      const out: number[] = [];
      if (c.k > 0) out.push(waterCellKey(c.i, c.k - 1));
      if (c.k + 1 < LAYER_COUNT) out.push(waterCellKey(c.i, c.k + 1));
      if (c.tx > 0) out.push(waterCellKey(c.i - 1, c.k));
      if (c.tx + 1 < w) out.push(waterCellKey(c.i + 1, c.k));
      if (c.ty > 0) out.push(waterCellKey(c.i - w, c.k));
      if (c.ty + 1 < h) out.push(waterCellKey(c.i + w, c.k));
      return out;
    };

    for (const start of cells) {
      if (visited.has(start.key)) continue;
      const compCells: CompCell[] = [];
      const queue: CompCell[] = [start];
      visited.add(start.key);
      for (let head = 0; head < queue.length; head++) {
        const c = queue[head];
        compCells.push(c);
        for (const nk of neighbourKeys(c)) {
          if (visited.has(nk)) continue;
          const nc = byKey.get(nk);
          if (!nc) continue;
          visited.add(nk);
          queue.push(nc);
        }
      }
      const compKeys = new Set(compCells.map((c) => c.key));

      let sourceHead: number | null = null;
      let spillCrest = Infinity;
      let maxCap = -Infinity;
      let volOld = 0;
      const rawFlows: RawFlow[] = [];
      for (const c of compCells) {
        volOld += (prevAmt.get(c.key) ?? 0) + (extraVol.get(c.key) ?? 0);
        if (c.spill < spillCrest) spillCrest = c.spill;
        if (c.cap > maxCap) maxCap = c.cap;
        const above = c.k + 1 < LAYER_COUNT ? layerBottomY(c.k + 1) : Infinity;

        // --- sea beside or above the cell: source with head at y = 0 ---
        const seaCheck = (nx: number, ny: number, nk: number): void => {
          if (nx < 0 || ny < 0 || nx >= w || ny >= h || nk < 0 || nk >= LAYER_COUNT) return;
          const ni = ny * w + nx;
          if (compKeys.has(waterCellKey(ni, nk))) return;
          if (!seaWaterInLayer(world, nx, ny, nk, tops[ni])) return;
          sourceHead = sourceHead === null ? SEA_SURFACE_Y : Math.max(sourceHead, SEA_SURFACE_Y);
          if (nx === c.tx && ny === c.ty && nk === c.k + 1) {
            rawFlows.push({
              x: c.tx + 0.5,
              y: Math.min(above, c.cap),
              z: c.ty + 0.5,
              dx: 0,
              dy: -1,
              dz: 0,
              kind: 'top',
              priority: 0,
            });
          } else if (nx === c.tx && ny === c.ty && nk === c.k - 1) {
            rawFlows.push({
              x: c.tx + 0.5,
              y: c.b,
              z: c.ty + 0.5,
              dx: 0,
              dy: 1,
              dz: 0,
              kind: 'side',
              priority: 1,
            });
          } else if (nk === c.k) {
            const dir = nx < c.tx ? 0 : nx > c.tx ? 1 : ny < c.ty ? 2 : 3;
            pushSideFlow(rawFlows, c.tx, c.ty, dir, sideY(c.b, c.cap), 'side', 1);
          }
        };
        seaCheck(c.tx, c.ty, c.k + 1);
        seaCheck(c.tx, c.ty, c.k - 1);
        seaCheck(c.tx - 1, c.ty, c.k);
        seaCheck(c.tx + 1, c.ty, c.k);
        seaCheck(c.tx, c.ty - 1, c.k);
        seaCheck(c.tx, c.ty + 1, c.k);
        // A cave cell that straddles the sea floor is open to the sea above.
        if (tiles[c.i] === TILE_WATER && c.t > tops[c.i] + 0.02) {
          sourceHead = sourceHead === null ? SEA_SURFACE_Y : Math.max(sourceHead, SEA_SURFACE_Y);
          rawFlows.push({
            x: c.tx + 0.5,
            y: c.cap,
            z: c.ty + 0.5,
            dx: 0,
            dy: -1,
            dz: 0,
            kind: 'top',
            priority: 0,
          });
        }

        // --- water vein in the cell itself, in a wall or in the ceiling ---
        if (this.veinAt(c.tx, c.ty, c.k)) {
          const head = layerTopY(c.k);
          if (sourceHead === null || sourceHead < head) sourceHead = head;
          const y = veinY(c.k, c.b, c.cap);
          // The vein shows on a solid face of the cell. Prefer a wall that is
          // still rock (not an open cell of the same room), then the ceiling,
          // then a spring out of the floor.
          const solidSides: number[] = [];
          if (c.tx === 0 || !compKeys.has(waterCellKey(c.i - 1, c.k))) solidSides.push(0);
          if (c.tx + 1 === w || !compKeys.has(waterCellKey(c.i + 1, c.k))) solidSides.push(1);
          if (c.ty === 0 || !compKeys.has(waterCellKey(c.i - w, c.k))) solidSides.push(2);
          if (c.ty + 1 === h || !compKeys.has(waterCellKey(c.i + w, c.k))) solidSides.push(3);
          const hash = Math.abs(
            Math.imul(c.tx, 73856093) ^ Math.imul(c.ty, 19349663) ^ Math.imul(c.k, 83492791),
          );
          if (solidSides.length) {
            const side = solidSides[hash % solidSides.length];
            pushSideFlow(rawFlows, c.tx, c.ty, side, y, 'vein', 0);
          } else if (c.k + 1 < LAYER_COUNT && !compKeys.has(waterCellKey(c.i, c.k + 1))) {
            rawFlows.push({
              x: c.tx + 0.5,
              y: c.cap,
              z: c.ty + 0.5,
              dx: 0,
              dy: -1,
              dz: 0,
              kind: 'vein',
              priority: 0,
            });
          } else {
            // Interior of an open room: the vein weeps from the rock ceiling
            // above the dug column.
            let topK = c.k;
            while (topK + 1 < LAYER_COUNT && compKeys.has(waterCellKey(c.i, topK + 1))) topK++;
            const topCap = byKey.get(waterCellKey(c.i, topK))?.cap ?? layerTopY(topK);
            rawFlows.push({
              x: c.tx + 0.5,
              y: topCap,
              z: c.ty + 0.5,
              dx: 0,
              dy: -1,
              dz: 0,
              kind: 'vein',
              priority: 0,
            });
          }
        }
        const wallVein = (nx: number, ny: number, dir: number): void => {
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) return;
          const nk = waterCellKey(ny * w + nx, c.k);
          if (compKeys.has(nk)) return;
          if (!this.solidVein(nx, ny, c.k, tops)) return;
          const head = layerTopY(c.k);
          if (sourceHead === null || sourceHead < head) sourceHead = head;
          const y = veinY(c.k, c.b, c.cap);
          pushSideFlow(rawFlows, c.tx, c.ty, dir, y, 'vein', 0);
        };
        wallVein(c.tx - 1, c.ty, 0);
        wallVein(c.tx + 1, c.ty, 1);
        wallVein(c.tx, c.ty - 1, 2);
        wallVein(c.tx, c.ty + 1, 3);
        // Vein in the ceiling cell (the layer above, solid earth) drips in.
        if (c.k + 1 < LAYER_COUNT) {
          const aboveKey = waterCellKey(c.i, c.k + 1);
          if (!compKeys.has(aboveKey) && this.solidVein(c.tx, c.ty, c.k + 1, tops)) {
            const head = layerTopY(c.k + 1);
            if (sourceHead === null || sourceHead < head) sourceHead = head;
            rawFlows.push({
              x: c.tx + 0.5,
              y: c.cap,
              z: c.ty + 0.5,
              dx: 0,
              dy: -1,
              dz: 0,
              kind: 'vein',
              priority: 0,
            });
          }
        }
      }

      const level0 = levelForVolume(compCells, volOld);
      let level = level0;
      let target = level0;
      let active = false;
      if (sourceHead !== null) {
        target = Math.min(sourceHead, spillCrest, maxCap);
        if (target < level - 1e-4) level = target;
        active = level < target - 0.002;
      }

      if (active) {
        // Water spreading into cells that were dry before this change: the
        // stream enters from the wet neighbour tile through the opening.
        for (const c of compCells) {
          const oldC = prevAmt.get(c.key) ?? 0;
          if (oldC > 0.02) continue;
          // Side neighbours at the same layer.
          const sideSpread = (nx: number, ny: number, dir: number): void => {
            if (nx < 0 || ny < 0 || nx >= w || ny >= h) return;
            const nKey = waterCellKey(ny * w + nx, c.k);
            if (!compKeys.has(nKey)) return;
            const oldN = prevAmt.get(nKey) ?? 0;
            if (oldN <= 0.02) return;
            const nb = layerBottomY(c.k);
            const y = Math.max(c.b + 0.06, Math.min(c.cap - 0.06, nb + Math.min(1, oldN) * CELL_H));
            pushSideFlow(rawFlows, c.tx, c.ty, dir, y, 'side', 2);
          };
          sideSpread(c.tx - 1, c.ty, 0);
          sideSpread(c.tx + 1, c.ty, 1);
          sideSpread(c.tx, c.ty - 1, 2);
          sideSpread(c.tx, c.ty + 1, 3);
          // Water from the wet cell directly above falls in from the ceiling.
          if (c.k + 1 < LAYER_COUNT) {
            const nKey = waterCellKey(c.i, c.k + 1);
            if (compKeys.has(nKey) && (prevAmt.get(nKey) ?? 0) > 0.02) {
              rawFlows.push({
                x: c.tx + 0.5,
                y: c.cap,
                z: c.ty + 0.5,
                dx: 0,
                dy: -1,
                dz: 0,
                kind: 'top',
                priority: 2,
              });
            }
          }
          // Water from the wet cell directly below rises through the floor.
          if (c.k > 0) {
            const nKey = waterCellKey(c.i, c.k - 1);
            if (compKeys.has(nKey) && (prevAmt.get(nKey) ?? 0) > 0.02) {
              rawFlows.push({
                x: c.tx + 0.5,
                y: c.b,
                z: c.ty + 0.5,
                dx: 0,
                dy: 1,
                dz: 0,
                kind: 'side',
                priority: 2,
              });
            }
          }
        }
      }

      const comp: Comp = {
        cells: compCells,
        level,
        target,
        active,
        flows: [],
      };
      if (active && rawFlows.length) {
        rawFlows.sort((a, b) => a.priority - b.priority);
        const seen = new Set<string>();
        for (const f of rawFlows) {
          if (comp.flows.length >= MAX_COMP_FLOWS) break;
          const sig = `${f.x.toFixed(2)},${f.y.toFixed(2)},${f.z.toFixed(2)},${f.dx},${f.dy},${f.dz}`;
          if (seen.has(sig)) continue;
          seen.add(sig);
          comp.flows.push({
            id: this.nextFlowId++,
            x: f.x,
            y: f.y,
            z: f.z,
            dx: f.dx,
            dy: f.dy,
            dz: f.dz,
            kind: f.kind,
          });
        }
      }
      newComps.push(comp);
      for (const f of comp.flows) newFlows.push(f);

      for (const c of compCells) {
        const a = cellAmount(c, level);
        const old = prevAmt.get(c.key) ?? 0;
        if (a > 0.0005) nextAmt.set(c.key, a);
        else if (old > 0.0005) nextAmt.delete(c.key);
        if (Math.abs(a - old) > AMOUNT_EPS || (old > 0.0005 && a <= 0.0005)) {
          this.dirty.add(c.key);
        }
      }
    }

    this.comps = newComps;
    this.amt = nextAmt;
    if (newFlows.length || this.flows.length) {
      this.flows = newFlows;
      this.flowsDirty = true;
    } else {
      this.flows = [];
    }
  }

  /** Raises every filling basin by one tick and sends its cell changes. */
  tick(dt: number): void {
    if (!this.comps.length) return;
    let flowsChanged = false;
    for (const comp of this.comps) {
      if (!comp.active) continue;
      const oldLevel = comp.level;
      const level = Math.min(comp.target, oldLevel + WATER_RISE_SPEED * dt);
      comp.level = level;
      if (level <= oldLevel + 1e-7) continue;
      for (const c of comp.cells) {
        const old = this.amt.get(c.key) ?? 0;
        const a = cellAmount(c, level);
        if (a > 0.0005) this.amt.set(c.key, a);
        else if (old > 0.0005) this.amt.delete(c.key);
        if (Math.abs(a - old) > AMOUNT_EPS || (old > 0.0005 && a <= 0.0005)) {
          this.dirty.add(c.key);
        }
      }
      if (level >= comp.target - 1e-5) {
        comp.active = false;
        if (comp.flows.length) {
          comp.flows = [];
          flowsChanged = true;
        }
      }
    }
    if (flowsChanged) {
      this.flows = this.comps.flatMap((c) => (c.active ? c.flows : []));
      this.flowsDirty = true;
    }
  }
}


