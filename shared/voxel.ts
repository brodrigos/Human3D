/**
 * Smooth voxel volume shared by the server and the client (option A).
 *
 * A signed distance field (negative = solid earth, positive = air) is stored
 * on a lattice of 0.5 m points. A material byte per cell says what the earth
 * is (topsoil, soil, clay, stone, deep rock, ore). The surface is extracted
 * with Surface Nets (see mesher.ts), so the ground, dug holes, natural caves
 * and tunnels are one continuous smooth skin: no cubes, no tile grid.
 *
 * Water is level 0: above it is positive, below it is negative. The earth
 * goes down to y = -200. The field starts as the game's own terrain with
 * natural cave systems carved out; ore veins sit in three depth layers.
 * A dig sphere of radius r removes every point inside it:
 * sdf = max(sdf, r - dist). A fill sphere adds earth back:
 * sdf = min(sdf, dist - r). A level disc flattens the surface inside it.
 */
import { Color3 } from '@babylonjs/core';
import { WORLD_BOTTOM } from './constants.ts';
import { groundY } from './terrain.ts';
import { TILE_ROCK, TILE_SNOW } from './types.ts';

/** Metres per cell / lattice step. */
export const VOX = 0.5;
/** Bottom of the voxel earth: the depth reaches -200 m. */
export const Y0 = WORLD_BOTTOM;
export const Y1 = 12.5;
export const CELLS_Y = Math.round((Y1 - Y0) / VOX);
/** Cells per chunk side: an 8 m cube at VOX = 0.5. */
export const CHUNK = 16;

/** The border of the island sinks under the sea, so the volume edge is hidden. */
const EDGE_LOW = 2;
const EDGE = 12;
/** The sea bed sits well above the bottom of the earth; rock and caves continue below it. */
export const SEA_BED = -3;

export const M_AIR = 0;
export const M_TOP = 1;
export const M_SOIL = 2;
export const M_CLAY = 3;
export const M_STONE = 4;
export const M_DEEP = 5;
export const M_COAL = 6;
export const M_COPPER = 7;
export const M_IRON = 8;

/** Ore layers in world y (water level = 0): coal shallow, copper middle, iron deep. */
export const COAL_LAYER_Y = -18;
export const COPPER_LAYER_Y = -90;
const DEEP_ROCK_Y = -42;

/** Natural cave field: two winding noise surfaces meet to form tunnels. */
const CAVE_FX = 0.032;
const CAVE_FY = 0.065;
const CAVE_RADIUS = 0.05;
const CAVE_SCALE = 42;
/** Rock far from any cave keeps this negative distance. */
const CAVE_SOLID = -8;
const CAVE_MAX = 6;
const CY0 = Math.floor(Y0);
const CY1 = Math.ceil(Y1);
const CN_Y = CY1 - CY0 + 1;

type RGB = [number, number, number];

function lin(hexes: string[]): RGB[] {
  return hexes.map((hex) => {
    const c = Color3.FromHexString(hex);
    return [c.r, c.g, c.b];
  });
}

/** Topsoil colour by tile type (same palette as the game's ground). */
const TOP_PAL: RGB[][] = [
  lin(['#8a7a5a', '#82724f', '#93825f', '#7c6c4b']), // water bed
  lin(['#d8c08c', '#cdb282', '#ddc697', '#d2b886']), // sand
  lin(['#6f8c46', '#69863f', '#76934c', '#64813b']), // grass
  lin(['#526d37', '#4b6631', '#59753d', '#46602d']), // forest
  lin(['#85847c', '#8d8c83', '#7d7c74', '#93928a']), // rock
  lin(['#7b8a4d', '#748346', '#829155', '#6d7c40']), // hill
  lin(['#cfb27e', '#c7aa76', '#d5b988', '#c2a26d']), // desert
  lin(['#eef4f6', '#e7eef1', '#f6fafb', '#e1e9ec']), // snow
];

const SOIL_PAL = lin(['#6f573c', '#765d40', '#685138', '#705939']);
const CLAY_PAL = lin(['#94765a', '#8c6f52', '#9b7d5f', '#876a4e']);
const STONE_PAL = lin(['#8a8980', '#807f77', '#93928a', '#7a7972']);
const DEEP_PAL = lin(['#6e7074', '#67696d', '#76787b', '#63656a']);
// Ore palettes carry more contrast than rock so each vein reads in torchlight.
const COAL_PAL = lin(['#23232b', '#3a3a48', '#191920', '#505062']);
const COPPER_PAL = lin(['#3f9a78', '#58b293', '#36886a', '#6fc2a2']);
const IRON_PAL = lin(['#a87349', '#bd8552', '#94623e', '#cf9962']);

const MAT_PAL: RGB[][] = [
  SOIL_PAL,
  SOIL_PAL,
  SOIL_PAL,
  CLAY_PAL,
  STONE_PAL,
  DEEP_PAL,
  COAL_PAL,
  COPPER_PAL,
  IRON_PAL,
];

function smooth(t: number): number {
  return t * t * (3 - 2 * t);
}

export function smoothstep(a: number, b: number, v: number): number {
  const t = Math.max(0, Math.min(1, (v - a) / (b - a || 1e-6)));
  return smooth(t);
}

function mix(h: number): number {
  h = Math.imul(h ^ (h >>> 15), 2246822519);
  h = Math.imul(h ^ (h >>> 13), 3266489917);
  return (h ^ (h >>> 16)) >>> 0;
}

/** 0..1 hash of three integers and a salt. */
export function hash3(x: number, y: number, z: number, salt = 0): number {
  return (
    mix(
      Math.imul(x | 0, 374761393) ^
        Math.imul(y | 0, 668265263) ^
        Math.imul(z | 0, 1274126177) ^
        Math.imul(salt | 0, 2246822519),
    ) / 4294967296
  );
}

/** A seed-derived salt, so each room has its own caves and ore veins. */
function seedSalt(seed: number, salt: number): number {
  return (Math.imul(seed | 0, 1640531527) + salt) | 0;
}

/** Smooth 3D value noise, 0..1. */
function noise3(x: number, y: number, z: number, salt: number): number {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const zi = Math.floor(z);
  const tx = smooth(x - xi);
  const ty = smooth(y - yi);
  const tz = smooth(z - zi);
  const c000 = hash3(xi, yi, zi, salt);
  const c100 = hash3(xi + 1, yi, zi, salt);
  const c010 = hash3(xi, yi + 1, zi, salt);
  const c110 = hash3(xi + 1, yi + 1, zi, salt);
  const c001 = hash3(xi, yi, zi + 1, salt);
  const c101 = hash3(xi + 1, yi, zi + 1, salt);
  const c011 = hash3(xi, yi + 1, zi + 1, salt);
  const c111 = hash3(xi + 1, yi + 1, zi + 1, salt);
  const a = c000 + (c100 - c000) * tx;
  const b = c010 + (c110 - c010) * tx;
  const c = c001 + (c101 - c001) * tx;
  const d = c011 + (c111 - c011) * tx;
  const e = a + (b - a) * ty;
  const f = c + (d - c) * ty;
  return e + (f - e) * tz;
}

function noise2(x: number, z: number, salt: number): number {
  return noise3(x, 0.37, z, salt);
}

export interface ChunkRange {
  cx0: number;
  cy0: number;
  cz0: number;
  cx1: number;
  cy1: number;
  cz1: number;
}

export interface RayHit {
  x: number;
  y: number;
  z: number;
  nx: number;
  ny: number;
  nz: number;
  dist: number;
}

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

interface CaveGrid {
  data: Float32Array;
  nx: number;
  nz: number;
}

export class Volume {
  readonly sdf: Float32Array;
  readonly mat: Uint8Array;
  readonly heights: number[];
  readonly tiles: number[];
  readonly seed: number;
  /** Map size in tiles. The volume covers exactly this rectangle. */
  readonly w: number;
  readonly h: number;
  readonly cellsX: number;
  readonly cellsZ: number;
  readonly cellsY = CELLS_Y;
  readonly lx: number;
  readonly lz: number;
  readonly ly = CELLS_Y + 1;
  readonly ncx: number;
  readonly ncy: number;
  readonly ncz: number;
  /** Chunks that can hold a surface: ground, an edit or a natural cave. */
  readonly chunkCandidates: number[] = [];
  private readonly chunkMask: Uint8Array;

  constructor(heights: number[], tiles: number[], w: number, h: number, seed = 0) {
    this.heights = heights;
    this.tiles = tiles;
    this.w = w;
    this.h = h;
    this.seed = seed | 0;
    this.cellsX = Math.round(w / VOX);
    this.cellsZ = Math.round(h / VOX);
    this.lx = this.cellsX + 1;
    this.lz = this.cellsZ + 1;
    this.ncx = Math.ceil(this.cellsX / CHUNK);
    this.ncy = Math.ceil(this.cellsY / CHUNK);
    this.ncz = Math.ceil(this.cellsZ / CHUNK);
    this.sdf = new Float32Array(this.lx * this.ly * this.lz);
    this.mat = new Uint8Array(this.cellsX * this.cellsY * this.cellsZ);
    this.chunkMask = new Uint8Array(this.ncx * this.ncy * this.ncz);
    const cave = this.buildField();
    this.buildMaterials(cave.data);
  }

  /** Drawn original ground height at (x, z), with the island border sunk under the sea. */
  groundAt(x: number, z: number): number {
    const cx = Math.min(this.w - 0.001, Math.max(0.001, x));
    const cz = Math.min(this.h - 0.001, Math.max(0.001, z));
    const raw = groundY(this.heights, this.w, this.h, cx, cz);
    const d = Math.min(cx, cz, this.w - cx, this.h - cz);
    let y = raw;
    if (d < EDGE) {
      const k = 1 - smoothstep(EDGE_LOW, EDGE, d);
      y = raw + (SEA_BED - raw) * k;
    }
    // The original sea bed stays solid above the deep rock; the earth continues below it.
    return y < SEA_BED ? SEA_BED : y;
  }

  private markChunk(cx: number, cy: number, cz: number): void {
    if (cx < 0 || cy < 0 || cz < 0 || cx >= this.ncx || cy >= this.ncy || cz >= this.ncz) return;
    const idx = cx + this.ncx * (cz + this.ncz * cy);
    if (this.chunkMask[idx]) return;
    this.chunkMask[idx] = 1;
    this.chunkCandidates.push(idx);
  }

  /** Marks every chunk box that touches the given world-space box. */
  private markChunkBox(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): void {
    const cw = CHUNK * VOX;
    const cx0 = Math.max(0, Math.min(this.ncx - 1, Math.floor(x0 / cw)));
    const cx1 = Math.max(0, Math.min(this.ncx - 1, Math.floor(x1 / cw)));
    const cy0 = Math.max(0, Math.min(this.ncy - 1, Math.floor((y0 - Y0) / cw)));
    const cy1 = Math.max(0, Math.min(this.ncy - 1, Math.floor((y1 - Y0) / cw)));
    const cz0 = Math.max(0, Math.min(this.ncz - 1, Math.floor(z0 / cw)));
    const cz1 = Math.max(0, Math.min(this.ncz - 1, Math.floor(z1 / cw)));
    for (let cy = cy0; cy <= cy1; cy++) {
      for (let cz = cz0; cz <= cz1; cz++) {
        for (let cx = cx0; cx <= cx1; cx++) this.markChunk(cx, cy, cz);
      }
    }
  }

  /**
   * Builds the coarse natural cave field and the fine signed distance field.
   * Water is y = 0 and the field reaches y = -200.
   */
  private buildField(): CaveGrid {
    const { lx, ly, lz, w, h, sdf } = this;
    const cnX = w + 1;
    const cnZ = h + 1;
    const cave = new Float32Array(cnX * CN_Y * cnZ);
    const groundCol = new Float32Array(cnX * cnZ);
    for (let cz = 0; cz < cnZ; cz++) {
      for (let cx = 0; cx < cnX; cx++) groundCol[cz * cnX + cx] = this.groundAt(cx, cz);
    }
    const seed = this.seed;
    const sU = seedSalt(seed, 101);
    const sV = seedSalt(seed, 211);
    const sMouth = seedSalt(seed, 307);
    for (let bz = 0; bz < cnZ; bz++) {
      const z = bz;
      for (let bx = 0; bx < cnX; bx++) {
        const x = bx;
        const ground = groundCol[bz * cnX + bx];
        const land = ground > 0.8;
        // Cave mouths open only through high ground and where a wide mask allows it.
        const mouth = ground > 1.4 && noise2(x * 0.045, z * 0.045, sMouth) > 0.6;
        const roof = mouth ? 0.25 : land ? 3.0 : 4.5;
        const maxY = ground - roof;
        for (let by = 0; by < CN_Y; by++) {
          const y = CY0 + by;
          let cd = CAVE_SOLID;
          if (y <= maxY) {
            const u = noise3(x * CAVE_FX, y * CAVE_FY + 3.7, z * CAVE_FX, sU);
            const v = noise3(x * CAVE_FX + 7.3, y * CAVE_FY + 11.9, z * CAVE_FX + 5.7, sV);
            const d = Math.max(Math.abs(u - 0.5), Math.abs(v - 0.5));
            const raw = (CAVE_RADIUS - d) * CAVE_SCALE;
            cd = raw < CAVE_SOLID ? CAVE_SOLID : raw > CAVE_MAX ? CAVE_MAX : raw;
          }
          cave[(by * cnZ + bz) * cnX + bx] = cd;
          if (cd > 0) this.markChunkBox(x - 2.5, y - 2.5, z - 2.5, x + 2.5, y + 2.5, z + 2.5);
        }
      }
    }

    // Ground height per fine column, reused for the field and the candidate chunks.
    const tops = new Float32Array(lx * lz);
    for (let k = 0; k < lz; k++) {
      const z = k * VOX;
      for (let i = 0; i < lx; i++) tops[k * lx + i] = this.groundAt(i * VOX, z);
    }
    const yBase0 = Y0 - CY0;
    for (let j = 0; j < ly; j++) {
      const y = Y0 + j * VOX;
      const gy = yBase0 + j * VOX;
      let by = Math.min(CN_Y - 2, Math.floor(gy));
      if (by < 0) by = 0;
      const ty = gy - by;
      const y0Base = by * cnZ * cnX;
      const y1Base = y0Base + cnZ * cnX;
      const jBase = j * lz * lx;
      for (let k = 0; k < lz; k++) {
        const fz = k * VOX;
        let bz = Math.min(cnZ - 2, Math.floor(fz));
        if (bz < 0) bz = 0;
        const tz = fz - bz;
        const z0 = bz * cnX;
        const z1 = z0 + cnX;
        const row = jBase + k * lx;
        for (let i = 0; i < lx; i++) {
          const fx = i * VOX;
          let bx = Math.min(cnX - 2, Math.floor(fx));
          if (bx < 0) bx = 0;
          const tx = fx - bx;
          const a0 = y0Base + z0 + bx;
          const b0 = y0Base + z1 + bx;
          const a1 = y1Base + z0 + bx;
          const b1 = y1Base + z1 + bx;
          const v00 = cave[a0] + (cave[a0 + 1] - cave[a0]) * tx;
          const v01 = cave[b0] + (cave[b0 + 1] - cave[b0]) * tx;
          const v10 = cave[a1] + (cave[a1 + 1] - cave[a1]) * tx;
          const v11 = cave[b1] + (cave[b1 + 1] - cave[b1]) * tx;
          const v0 = v00 + (v01 - v00) * tz;
          const v1 = v10 + (v11 - v10) * tz;
          const cv = v0 + (v1 - v0) * ty;
          const terrain = y - tops[k * lx + i];
          sdf[row + i] = cv > terrain ? cv : terrain;
        }
      }
    }

    // Surface chunks near the original ground.
    for (let k = 0; k < lz; k++) {
      const z = k * VOX;
      for (let i = 0; i < lx; i++) {
        const x = i * VOX;
        const top = tops[k * lx + i];
        this.markChunkBox(x - 0.5, top - 1, z - 0.5, x + 0.5, top + 1, z + 0.5);
      }
    }
    return { data: cave, nx: cnX, nz: cnZ };
  }

  /**
   * Builds the material cell grid. Rock is assigned on 1 m blocks with three
   * ore layers: coal shallow, copper in the middle and iron deep. Natural cave
   * air is left as M_AIR so digging and filling see it as open space.
   */
  private buildMaterials(cave: Float32Array): void {
    const { mat, w, h, tiles, cellsX, cellsZ, cellsY } = this;
    const cnX = w + 1;
    const cnZ = h + 1;
    const BLOCK_H = Math.ceil(Y1 - CY0);
    const rock = new Uint8Array(w * BLOCK_H * h);
    const seed = this.seed;
    const sDeep = seedSalt(seed, 401);
    const sLayer1 = seedSalt(seed, 409);
    const sLayer2 = seedSalt(seed, 419);
    const sCoal = seedSalt(seed, 431);
    const sCopper = seedSalt(seed, 433);
    const sIron = seedSalt(seed, 439);

    // 1) Rock and ore veins on 1 m blocks, divided by depth layer.
    for (let bz = 0; bz < h; bz++) {
      const z = bz + 0.5;
      for (let bx = 0; bx < w; bx++) {
        const x = bx + 0.5;
        const deepY = DEEP_ROCK_Y + (noise2(x * 0.028, z * 0.028, sDeep) - 0.5) * 18;
        const coalFloor = COAL_LAYER_Y + (noise2(x * 0.03, z * 0.03, sLayer1) - 0.5) * 10;
        const copperFloor = COPPER_LAYER_Y + (noise2(x * 0.026, z * 0.026, sLayer2) - 0.5) * 18;
        for (let by = 0; by < BLOCK_H; by++) {
          const y = CY0 + by + 0.5;
          let m = y < deepY ? M_DEEP : M_STONE;
          if (y > coalFloor) {
            if (noise3(x * 0.075, y * 0.11, z * 0.075, sCoal) > 0.83) m = M_COAL;
          } else if (y > copperFloor) {
            if (noise3(x * 0.075 + 3.7, y * 0.11 + 1.3, z * 0.075 + 8.1, sCopper) > 0.83) m = M_COPPER;
          } else {
            if (noise3(x * 0.075 + 6.2, y * 0.11 + 4.7, z * 0.075 + 2.9, sIron) > 0.83) m = M_IRON;
          }
          rock[(by * h + bz) * w + bx] = m;
        }
      }
    }

    // 2) Fine cells: topsoil, soil and clay near the surface, then the rock layers.
    for (let k = 0; k < cellsZ; k++) {
      const zc = (k + 0.5) * VOX;
      const bz = Math.min(h - 1, Math.floor(zc));
      for (let i = 0; i < cellsX; i++) {
        const xc = (i + 0.5) * VOX;
        const bx = Math.min(w - 1, Math.floor(xc));
        const tile = tiles[bz * w + bx] ?? 2;
        const top = this.groundAt(xc, zc);
        const topBand = 0.4 + 0.26 * noise2(xc * 0.35, zc * 0.35, 3);
        const rocky = tile === TILE_ROCK || tile === TILE_SNOW;
        const soilEnd = topBand + (rocky ? 0 : 0.7 + 0.55 * noise2(xc * 0.21 + 9, zc * 0.21, 7));
        const clayRoll = noise2(xc * 0.16 + 31, zc * 0.16 + 17, 19);
        const jEnd = Math.min(cellsY, Math.max(0, Math.ceil((top - Y0) / VOX)));
        for (let j = 0; j < jEnd; j++) {
          const yc = Y0 + (j + 0.5) * VOX;
          const by = Math.min(BLOCK_H - 1, Math.max(0, Math.floor(yc - CY0)));
          const idx = (j * cellsZ + k) * cellsX + i;
          // Open space of a natural cave has no material.
          if (cave[((by * cnZ + bz) * cnX + bx)] > 0) continue;
          const depth = top - yc;
          let m: number;
          if (depth < topBand) m = M_TOP;
          else if (depth < soilEnd) m = clayRoll > 0.52 ? M_CLAY : M_SOIL;
          else m = rock[(by * h + bz) * w + bx] || M_STONE;
          mat[idx] = m;
        }
      }
    }
  }

  /** Material of a cell; 0 outside the grid. */
  matCell(i: number, j: number, k: number): number {
    if (i < 0 || j < 0 || k < 0 || i >= this.cellsX || j >= this.cellsY || k >= this.cellsZ) return 0;
    return this.mat[(j * this.cellsZ + k) * this.cellsX + i];
  }

  /** Material for a surface vertex: the cell's own, or the nearest solid one around it. */
  matNear(i: number, j: number, k: number): number {
    const own = this.matCell(i, j, k);
    if (own) return own;
    let best = 0;
    let bestD = 99;
    for (let dj = -1; dj <= 1; dj++) {
      for (let dk = -1; dk <= 1; dk++) {
        for (let di = -1; di <= 1; di++) {
          if (!di && !dj && !dk) continue;
          const m = this.matCell(i + di, j + dj, k + dk);
          if (!m) continue;
          const d = di * di + dj * dj + dk * dk;
          if (d < bestD) {
            bestD = d;
            best = m;
          }
        }
      }
    }
    return best || M_SOIL;
  }

  tileAt(x: number, z: number): number {
    const tx = Math.min(this.w - 1, Math.max(0, Math.floor(x)));
    const tz = Math.min(this.h - 1, Math.max(0, Math.floor(z)));
    return this.tiles[tz * this.w + tx] ?? 2;
  }

  /** Trilinear value of the field at a world point (clamped to the volume). */
  sample(x: number, y: number, z: number): number {
    const { lx, lz, cellsX, cellsZ, cellsY } = this;
    let fx = x / VOX;
    let fy = (y - Y0) / VOX;
    let fz = z / VOX;
    if (fx < 0) fx = 0;
    else if (fx > cellsX) fx = cellsX;
    if (fy < 0) fy = 0;
    else if (fy > cellsY) fy = cellsY;
    if (fz < 0) fz = 0;
    else if (fz > cellsZ) fz = cellsZ;
    let i = Math.floor(fx);
    let j = Math.floor(fy);
    let k = Math.floor(fz);
    if (i >= cellsX) i = cellsX - 1;
    if (j >= cellsY) j = cellsY - 1;
    if (k >= cellsZ) k = cellsZ - 1;
    const tx = fx - i;
    const ty = fy - j;
    const tz = fz - k;
    const s = this.sdf;
    const a = (j * lz + k) * lx + i;
    const b = a + lz * lx;
    const a0 = s[a];
    const a1 = s[a + 1];
    const a2 = s[a + lx];
    const a3 = s[a + lx + 1];
    const b0 = s[b];
    const b1 = s[b + 1];
    const b2 = s[b + lx];
    const b3 = s[b + lx + 1];
    const l0 = a0 + (a1 - a0) * tx;
    const l1 = a2 + (a3 - a2) * tx;
    const l2 = b0 + (b1 - b0) * tx;
    const l3 = b2 + (b3 - b2) * tx;
    const z0 = l0 + (l1 - l0) * tz;
    const z1 = l2 + (l3 - l2) * tz;
    return z0 + (z1 - z0) * ty;
  }

  /** Unit normal of the surface at a point: the field grows toward the air. */
  gradient(x: number, y: number, z: number, out: Vec3): void {
    const h = VOX * 0.55;
    const gx = this.sample(x + h, y, z) - this.sample(x - h, y, z);
    const gy = this.sample(x, y + h, z) - this.sample(x, y - h, z);
    const gz = this.sample(x, y, z + h) - this.sample(x, y, z - h);
    const len = Math.hypot(gx, gy, gz);
    if (len < 1e-6) {
      out.x = 0;
      out.y = 1;
      out.z = 0;
      return;
    }
    out.x = gx / len;
    out.y = gy / len;
    out.z = gz / len;
  }

  /**
   * Signed distance in metres (negative inside the earth) and the unit normal
   * of the nearest surface. A carved wall makes the raw field steep, so the
   * value is divided by the gradient length (first-order distance estimate).
   * The body collision and reach tests use this, not the raw field.
   */
  distance(x: number, y: number, z: number, out: Vec3): number {
    const h = VOX * 0.55;
    const sx1 = this.sample(x + h, y, z);
    const sx0 = this.sample(x - h, y, z);
    const sy1 = this.sample(x, y + h, z);
    const sy0 = this.sample(x, y - h, z);
    const sz1 = this.sample(x, y, z + h);
    const sz0 = this.sample(x, y, z - h);
    const gx = (sx1 - sx0) / (2 * h);
    const gy = (sy1 - sy0) / (2 * h);
    const gz = (sz1 - sz0) / (2 * h);
    const gl = Math.hypot(gx, gy, gz);
    if (gl < 1e-6) {
      out.x = 0;
      out.y = 1;
      out.z = 0;
      return this.sample(x, y, z);
    }
    out.x = gx / gl;
    out.y = gy / gl;
    out.z = gz / gl;
    return this.sample(x, y, z) / Math.max(gl, 0.4);
  }

  /** True when solid earth sits above a point: a cave roof, a tunnel roof or an overhang. */
  roofed(x: number, y: number, z: number, maxUp = 14): boolean {
    const top = Math.min(Y1 - 0.2, y + maxUp);
    for (let t = Math.max(y + 0.15, Y0 + 0.2); t <= top; t += 0.5) {
      if (this.sample(x, t, z) < -0.02) return true;
    }
    return false;
  }

  /** Base colour of a surface vertex (material palette + baked sky shade). */
  vertexColor(wx: number, wy: number, wz: number, ci: number, cj: number, ck: number, out: RGB): void {
    const m = this.matNear(ci, cj, ck);
    const pal = m === M_TOP ? (TOP_PAL[this.tileAt(wx, wz)] ?? TOP_PAL[2]) : (MAT_PAL[m] ?? SOIL_PAL);
    const h = hash3(ci, cj, ck, m * 17 + 3);
    const c = pal[Math.min(pal.length - 1, Math.floor(h * pal.length))];
    // A roof just above the vertex puts it in the shade of the earth; deep
    // underground the shade is darker still. Open ground keeps full light.
    let roofed = false;
    for (let t = 0.35; t <= 3.5; t += 0.45) {
      if (this.sample(wx, wy + t, wz) < -0.03) {
        roofed = true;
        break;
      }
    }
    const ground = this.groundAt(wx, wz);
    if (!roofed && wy < ground - 1.2) roofed = true;
    let sky = 1;
    if (roofed) {
      const depth = Math.max(0, ground - wy);
      sky = 0.65 + 0.27 * (1 - smoothstep(0.5, 3.3, depth));
      // Deep caves get less sky light: the torch in the hand does the work.
      sky *= 1 - 0.16 * smoothstep(14, 90, depth);
    }
    // Roofed ore keeps a higher light floor so veins stay readable in dark
    // caves; copper and iron also get a small boost. Open ground is untouched.
    if (m >= M_COAL && m <= M_IRON) {
      if (roofed) sky = Math.max(sky, m === M_COAL ? 0.55 : 0.82);
      if (m !== M_COAL) sky *= 1.15;
    }
    out[0] = c[0] * sky;
    out[1] = c[1] * sky;
    out[2] = c[2] * sky;
  }

  private chunkRange(i0: number, i1: number, j0: number, j1: number, k0: number, k1: number): ChunkRange {
    const r = {
      cx0: Math.max(0, Math.floor(i0 / CHUNK)),
      cy0: Math.max(0, Math.floor(j0 / CHUNK)),
      cz0: Math.max(0, Math.floor(k0 / CHUNK)),
      cx1: Math.min(this.ncx - 1, Math.floor((i1 + 1) / CHUNK)),
      cy1: Math.min(this.ncy - 1, Math.floor((j1 + 1) / CHUNK)),
      cz1: Math.min(this.ncz - 1, Math.floor((k1 + 1) / CHUNK)),
    };
    // An edit can add a surface to chunks that were solid before.
    for (let cy = r.cy0; cy <= r.cy1; cy++) {
      for (let cz = r.cz0; cz <= r.cz1; cz++) {
        for (let cx = r.cx0; cx <= r.cx1; cx++) this.markChunk(cx, cy, cz);
      }
    }
    return r;
  }

  /**
   * Removes every solid point inside the sphere. Returns the chunks to
   * remesh. When `gain` is given, it counts the material cells removed
   * (index = material byte), so the server can give the player the earth.
   */
  carveSphere(cx: number, cy: number, cz: number, r: number, gain?: number[]): ChunkRange {
    const { cellsX, cellsY, cellsZ, lx, lz, ly } = this;
    const ix0 = Math.max(0, Math.floor((cx - r) / VOX));
    const ix1 = Math.min(cellsX - 1, Math.floor((cx + r) / VOX));
    const iy0 = Math.max(0, Math.floor((cy - r - Y0) / VOX));
    const iy1 = Math.min(cellsY - 1, Math.floor((cy + r - Y0) / VOX));
    const iz0 = Math.max(0, Math.floor((cz - r) / VOX));
    const iz1 = Math.min(cellsZ - 1, Math.floor((cz + r) / VOX));
    const r2 = r * r;
    const sdf = this.sdf;
    const lx0 = Math.max(0, Math.floor((cx - r) / VOX));
    const lx1 = Math.min(lx - 1, Math.ceil((cx + r) / VOX));
    const ly0 = Math.max(0, Math.floor((cy - r - Y0) / VOX));
    const ly1 = Math.min(ly - 1, Math.ceil((cy + r - Y0) / VOX));
    const lz0 = Math.max(0, Math.floor((cz - r) / VOX));
    const lz1 = Math.min(lz - 1, Math.ceil((cz + r) / VOX));
    for (let j = ly0; j <= ly1; j++) {
      const dy = Y0 + j * VOX - cy;
      const dy2 = dy * dy;
      const jBase = j * lz * lx;
      for (let k = lz0; k <= lz1; k++) {
        const dz = k * VOX - cz;
        const dz2 = dz * dz;
        const row = jBase + k * lx;
        for (let i = lx0; i <= lx1; i++) {
          const dx = i * VOX - cx;
          const d2 = dx * dx + dy2 + dz2;
          if (d2 >= r2) continue;
          const s = r - Math.sqrt(d2);
          const idx = row + i;
          if (s > sdf[idx]) sdf[idx] = s;
        }
      }
    }
    // Cells whose centre is inside the sphere lose their material.
    const mat = this.mat;
    for (let j = iy0; j <= iy1; j++) {
      const dy = Y0 + (j + 0.5) * VOX - cy;
      const dy2 = dy * dy;
      for (let k = iz0; k <= iz1; k++) {
        const dz = (k + 0.5) * VOX - cz;
        const dz2 = dz * dz;
        const row = (j * cellsZ + k) * cellsX;
        for (let i = ix0; i <= ix1; i++) {
          const dx = (i + 0.5) * VOX - cx;
          if (dx * dx + dy2 + dz2 < r2) {
            const m = mat[row + i];
            if (m !== M_AIR) {
              if (gain) gain[m] = (gain[m] ?? 0) + 1;
              mat[row + i] = M_AIR;
            }
          }
        }
      }
    }
    return this.chunkRange(ix0, ix1, iy0, iy1, iz0, iz1);
  }

  /** Adds a ball of earth inside the sphere. Returns the chunks to remesh. */
  fillSphere(cx: number, cy: number, cz: number, r: number, m = M_SOIL): ChunkRange {
    const { cellsX, cellsY, cellsZ, lx, lz, ly } = this;
    const ix0 = Math.max(0, Math.floor((cx - r) / VOX));
    const ix1 = Math.min(cellsX - 1, Math.floor((cx + r) / VOX));
    const iy0 = Math.max(0, Math.floor((cy - r - Y0) / VOX));
    const iy1 = Math.min(cellsY - 1, Math.floor((cy + r - Y0) / VOX));
    const iz0 = Math.max(0, Math.floor((cz - r) / VOX));
    const iz1 = Math.min(cellsZ - 1, Math.floor((cz + r) / VOX));
    const r2 = r * r;
    const sdf = this.sdf;
    const lx0 = Math.max(0, Math.floor((cx - r) / VOX));
    const lx1 = Math.min(lx - 1, Math.ceil((cx + r) / VOX));
    const ly0 = Math.max(0, Math.floor((cy - r - Y0) / VOX));
    const ly1 = Math.min(ly - 1, Math.ceil((cy + r - Y0) / VOX));
    const lz0 = Math.max(0, Math.floor((cz - r) / VOX));
    const lz1 = Math.min(lz - 1, Math.ceil((cz + r) / VOX));
    for (let j = ly0; j <= ly1; j++) {
      const dy = Y0 + j * VOX - cy;
      const dy2 = dy * dy;
      const jBase = j * lz * lx;
      for (let k = lz0; k <= lz1; k++) {
        const dz = k * VOX - cz;
        const dz2 = dz * dz;
        const row = jBase + k * lx;
        for (let i = lx0; i <= lx1; i++) {
          const dx = i * VOX - cx;
          const d2 = dx * dx + dy2 + dz2;
          if (d2 >= r2) continue;
          const s = Math.sqrt(d2) - r;
          const idx = row + i;
          if (s < sdf[idx]) sdf[idx] = s;
        }
      }
    }
    const mat = this.mat;
    for (let j = iy0; j <= iy1; j++) {
      const dy = Y0 + (j + 0.5) * VOX - cy;
      const dy2 = dy * dy;
      for (let k = iz0; k <= iz1; k++) {
        const dz = (k + 0.5) * VOX - cz;
        const dz2 = dz * dz;
        const row = (j * cellsZ + k) * cellsX;
        for (let i = ix0; i <= ix1; i++) {
          const dx = (i + 0.5) * VOX - cx;
          if (dx * dx + dy2 + dz2 < r2) {
            const idx = row + i;
            if (mat[idx] === M_AIR) mat[idx] = m;
          }
        }
      }
    }
    return this.chunkRange(ix0, ix1, iy0, iy1, iz0, iz1);
  }

  /**
   * Levels the ground inside a horizontal disc of radius r around (cx, cz) to
   * targetY. Each column moves the surface crossing nearest to targetY; near
   * the rim the target blends into the old surface. Earth above the target is
   * removed (counted in gain when given); holes below it are filled with soil
   * and a topsoil cap. Returns the chunks to remesh.
   */
  levelArea(cx: number, targetY: number, cz: number, r: number, gain?: number[]): ChunkRange {
    const { cellsX, cellsY, cellsZ, lx, lz, ly } = this;
    const sdf = this.sdf;
    const mat = this.mat;
    const strideY = lz * lx;
    const minI = Math.max(0, Math.floor((cx - r) / VOX));
    const maxI = Math.min(lx - 1, Math.ceil((cx + r) / VOX));
    const minK = Math.max(0, Math.floor((cz - r) / VOX));
    const maxK = Math.min(lz - 1, Math.ceil((cz + r) / VOX));
    const blendIn = r * 0.65;
    let jMin = cellsY;
    let jMax = 0;
    for (let k = minK; k <= maxK; k++) {
      const dz = k * VOX - cz;
      for (let i = minI; i <= maxI; i++) {
        const d = Math.hypot(i * VOX - cx, dz);
        if (d >= r) continue;
        const row = k * lx + i;
        // The surface crossing (solid below, air above) nearest to the aim height.
        let oldTop = NaN;
        let bestD = Infinity;
        for (let j = 0; j < ly - 1; j++) {
          const a = j * strideY + row;
          const s0 = sdf[a];
          const s1 = sdf[a + strideY];
          if (s0 >= 0 || s1 < 0) continue;
          let y = Y0 + j * VOX;
          if (s1 > 0) y += (s0 / (s0 - s1)) * VOX;
          const dist = Math.abs(y - targetY);
          if (dist < bestD) {
            bestD = dist;
            oldTop = y;
          }
        }
        if (Number.isNaN(oldTop)) continue;
        const t = d <= blendIn ? 0 : smoothstep(blendIn, r, d);
        const target = targetY + (oldTop - targetY) * t;
        if (Math.abs(target - oldTop) < 0.04) continue;
        const yA = Math.min(oldTop, target);
        const yB = Math.max(oldTop, target);
        const lo = Math.max(0, Math.floor((yA - Y0) / VOX));
        const hi = Math.min(ly - 1, Math.ceil((yB - Y0) / VOX));
        for (let j = lo; j <= hi; j++) sdf[j * strideY + row] = Y0 + j * VOX - target;
        if (lo < jMin) jMin = lo;
        if (hi > jMax) jMax = hi;
        if (i >= cellsX || k >= cellsZ) continue;
        const cLo = Math.max(0, Math.floor((yA - Y0) / VOX));
        const cHi = Math.min(cellsY - 1, Math.ceil((yB - Y0) / VOX));
        for (let j = cLo; j <= cHi; j++) {
          const yc = Y0 + (j + 0.5) * VOX;
          const idx = (j * cellsZ + k) * cellsX + i;
          if (target < oldTop) {
            if (yc > target && yc < oldTop) {
              const m = mat[idx];
              if (m !== M_AIR) {
                if (gain) gain[m] = (gain[m] ?? 0) + 1;
                mat[idx] = M_AIR;
              }
            }
          } else if (yc > oldTop && yc < target && mat[idx] === M_AIR) {
            mat[idx] = yc > target - 0.5 ? M_TOP : M_SOIL;
          }
        }
      }
    }
    if (jMin > jMax) {
      jMin = jMax = Math.max(0, Math.min(cellsY - 1, Math.floor((targetY - Y0) / VOX)));
    }
    const ix0 = Math.min(cellsX - 1, minI);
    const ix1 = Math.min(cellsX - 1, maxI);
    const iz0 = Math.min(cellsZ - 1, minK);
    const iz1 = Math.min(cellsZ - 1, maxK);
    return this.chunkRange(ix0, ix1, jMin, jMax, iz0, iz1);
  }

  /**
   * Top surface under (x, z) on the current field: height, unit normal and
   * material of the solid cell just below it. Null when no ground is found.
   */
  surfaceAt(x: number, z: number): { y: number; ny: number; mat: number } | null {
    const hit = this.rayCast(x, Y1 - 0.25, z, 0, -1, 0, Y1 - Y0 + 1);
    if (!hit) return null;
    const ci = Math.min(this.cellsX - 1, Math.max(0, Math.floor(x / VOX)));
    const ck = Math.min(this.cellsZ - 1, Math.max(0, Math.floor(z / VOX)));
    const cj = Math.max(0, Math.min(this.cellsY - 1, Math.floor((hit.y - Y0) / VOX - 0.5 - 1e-3)));
    return { y: hit.y, ny: hit.ny, mat: this.matNear(ci, cj, ck) };
  }

  /** First surface hit along a ray within maxDist, or null for the sky. */
  rayCast(
    ox: number,
    oy: number,
    oz: number,
    dx: number,
    dy: number,
    dz: number,
    maxDist: number,
  ): RayHit | null {
    let t = 0;
    const g: Vec3 = { x: 0, y: 1, z: 0 };
    // A downward ray may cross more than 200 m of deep shaft or cave, so the
    // step budget grows with maxDist.
    const maxSteps = Math.min(1400, Math.ceil(maxDist / 0.5) + 40);
    for (let i = 0; i < maxSteps && t < maxDist; i++) {
      const x = ox + dx * t;
      const y = oy + dy * t;
      const z = oz + dz * t;
      const d = this.sample(x, y, z);
      if (d < 0.03) {
        const back = Math.max(0, t - 0.04);
        const bx = ox + dx * back;
        const by = oy + dy * back;
        const bz = oz + dz * back;
        this.gradient(bx, by, bz, g);
        return { x: bx, y: by, z: bz, nx: g.x, ny: g.y, nz: g.z, dist: back };
      }
      // The field may be steeper than 1 m/m, so keep the step small.
      t += Math.max(0.06, Math.min(0.5, d * 0.5));
    }
    return null;
  }
}
