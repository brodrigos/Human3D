/**
 * Smooth voxel volume shared by the server and the client (option A).
 *
 * A signed distance field (negative = solid earth, positive = air) is stored
 * on a lattice of 0.5 m points. A material byte per cell says what the earth
 * is (topsoil, soil, clay, stone, ore). The surface is extracted with Surface
 * Nets (see mesher.ts), so the ground and the dug holes are one continuous
 * smooth skin: no cubes, no tile grid.
 *
 * The field starts as the game's own terrain: sdf = y - ground(x, z). A dig
 * sphere of radius r removes every point inside it: sdf = max(sdf, r - dist).
 * A fill sphere adds earth back: sdf = min(sdf, dist - r).
 * A level disc flattens the surface inside it to one height.
 */
import { Color3 } from '@babylonjs/core';
import { groundY } from './terrain.ts';
import { TILE_ROCK, TILE_SNOW } from './types.ts';

/** Metres per cell / lattice step. */
export const VOX = 0.5;
export const Y0 = -3.5;
export const Y1 = 12.5;
export const CELLS_Y = Math.round((Y1 - Y0) / VOX);
/** Cells per chunk side: an 8 m cube at VOX = 0.5. */
export const CHUNK = 16;

/** The border of the island sinks under the sea, so the volume edge is hidden. */
const EDGE_LOW = 2;
const EDGE = 12;
const SEA_BED = -1.8;

export const M_AIR = 0;
export const M_TOP = 1;
export const M_SOIL = 2;
export const M_CLAY = 3;
export const M_STONE = 4;
export const M_DEEP = 5;
export const M_COAL = 6;
export const M_COPPER = 7;
export const M_IRON = 8;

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
const COAL_PAL = lin(['#2f2f34', '#38383d', '#2a2a2e', '#3d3d42']);
const COPPER_PAL = lin(['#5f8f7e', '#67a08b', '#578474', '#6fa894']);
const IRON_PAL = lin(['#8f6b4c', '#99724f', '#856245', '#a07a55']);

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

export class Volume {
  readonly sdf: Float32Array;
  readonly mat: Uint8Array;
  readonly heights: number[];
  readonly tiles: number[];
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

  constructor(heights: number[], tiles: number[], w: number, h: number) {
    this.heights = heights;
    this.tiles = tiles;
    this.w = w;
    this.h = h;
    this.cellsX = Math.round(w / VOX);
    this.cellsZ = Math.round(h / VOX);
    this.lx = this.cellsX + 1;
    this.lz = this.cellsZ + 1;
    this.ncx = Math.ceil(this.cellsX / CHUNK);
    this.ncy = Math.ceil(this.cellsY / CHUNK);
    this.ncz = Math.ceil(this.cellsZ / CHUNK);
    this.sdf = new Float32Array(this.lx * this.ly * this.lz);
    this.mat = new Uint8Array(this.cellsX * this.cellsY * this.cellsZ);
    this.buildField();
    this.buildMaterials();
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
    // Deep ocean keeps a solid sea bed inside the volume, so the body never falls out.
    const bed = Y0 + 0.5;
    return y < bed ? bed : y;
  }

  private buildField(): void {
    const sdf = this.sdf;
    const { lx, lz, ly } = this;
    for (let j = 0; j < ly; j++) {
      const y = Y0 + j * VOX;
      const jBase = j * lz * lx;
      for (let k = 0; k < lz; k++) {
        const z = k * VOX;
        const row = jBase + k * lx;
        for (let i = 0; i < lx; i++) {
          sdf[row + i] = y - this.groundAt(i * VOX, z);
        }
      }
    }
  }

  private buildMaterials(): void {
    const mat = this.mat;
    const w = this.w;
    const h = this.h;
    const tiles = this.tiles;
    for (let k = 0; k < this.cellsZ; k++) {
      const zc = (k + 0.5) * VOX;
      const tz = Math.min(h - 1, Math.floor(zc));
      for (let i = 0; i < this.cellsX; i++) {
        const xc = (i + 0.5) * VOX;
        const tx = Math.min(w - 1, Math.floor(xc));
        const tile = tiles[tz * w + tx] ?? 2;
        const top = this.groundAt(xc, zc);
        const topBand = 0.4 + 0.26 * noise2(xc * 0.35, zc * 0.35, 3);
        const rocky = tile === TILE_ROCK || tile === TILE_SNOW;
        const soilEnd = topBand + (rocky ? 0 : 0.7 + 0.55 * noise2(xc * 0.21 + 9, zc * 0.21, 7));
        const clayRoll = noise2(xc * 0.16 + 31, zc * 0.16 + 17, 19);
        for (let j = 0; j < this.cellsY; j++) {
          const yc = Y0 + (j + 0.5) * VOX;
          if (yc >= top) continue;
          const idx = (j * this.cellsZ + k) * this.cellsX + i;
          const depth = top - yc;
          let m: number;
          if (depth < topBand) m = M_TOP;
          else if (depth < soilEnd) m = clayRoll > 0.52 ? M_CLAY : M_SOIL;
          else {
            const strata = noise2((xc + zc) * 0.05, yc * 0.42, 23);
            m = depth > 5.6 + 2.2 * strata ? M_DEEP : M_STONE;
            if (depth > soilEnd + 0.9) {
              const na = noise3(xc * 0.36, yc * 0.58, zc * 0.36, 61);
              if (na > 0.69 && depth < 6.4) m = M_COAL;
              else {
                const nb = noise3(xc * 0.36 + 13.7, yc * 0.58 + 4.1, zc * 0.36 + 8.3, 67);
                if (nb > 0.7 && depth > 1.9) m = M_COPPER;
                else if (nb < 0.3 && depth > 3.3) m = M_IRON;
              }
            }
          }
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
    let sky = 1;
    if (roofed) {
      const depth = Math.max(0, this.groundAt(wx, wz) - wy);
      sky = 0.46 + 0.32 * (1 - smoothstep(0.5, 3.3, depth));
    }
    out[0] = c[0] * sky;
    out[1] = c[1] * sky;
    out[2] = c[2] * sky;
  }

  private chunkRange(i0: number, i1: number, j0: number, j1: number, k0: number, k1: number): ChunkRange {
    return {
      cx0: Math.max(0, Math.floor(i0 / CHUNK)),
      cy0: Math.max(0, Math.floor(j0 / CHUNK)),
      cz0: Math.max(0, Math.floor(k0 / CHUNK)),
      cx1: Math.min(this.ncx - 1, Math.floor((i1 + 1) / CHUNK)),
      cy1: Math.min(this.ncy - 1, Math.floor((j1 + 1) / CHUNK)),
      cz1: Math.min(this.ncz - 1, Math.floor((k1 + 1) / CHUNK)),
    };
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
    for (let i = 0; i < 180 && t < maxDist; i++) {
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
