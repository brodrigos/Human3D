/**
 * Prototype volume for smooth digging (voxels, option A).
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
 */
import { Color3 } from '@babylonjs/core';
import { groundY } from '../../shared/terrain.ts';
import { TILE_ROCK, TILE_SNOW } from '../../shared/types.ts';

/** Metres per cell / lattice step. */
export const VOX = 0.5;
/** Prototype island size in tiles (1 tile = 1 world unit). */
export const TILES = 80;
export const CELLS_X = TILES / VOX;
export const CELLS_Z = TILES / VOX;
export const Y0 = -3.5;
export const Y1 = 10.5;
export const CELLS_Y = Math.round((Y1 - Y0) / VOX);
/** Cells per chunk side: a 8 m cube at VOX = 0.5. */
export const CHUNK = 16;
export const NCX = CELLS_X / CHUNK;
export const NCY = Math.ceil(CELLS_Y / CHUNK);
export const NCZ = CELLS_Z / CHUNK;
/** Lattice dimensions (one more point than cells). */
export const LX = CELLS_X + 1;
export const LY = CELLS_Y + 1;
export const LZ = CELLS_Z + 1;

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
  readonly w: number;
  readonly h: number;
  /** Points of the natural tunnel (x, z, radius), to keep trees out of it. */
  cave: { x: number; z: number; r: number }[] = [];

  constructor(heights: number[], tiles: number[], w: number, h: number) {
    this.heights = heights;
    this.tiles = tiles;
    this.w = w;
    this.h = h;
    this.sdf = new Float32Array(LX * LY * LZ);
    this.mat = new Uint8Array(CELLS_X * CELLS_Y * CELLS_Z);
    this.buildField();
    this.buildMaterials();
  }

  /** Drawn original ground height at (x, z), with the island border sunk under the sea. */
  groundAt(x: number, z: number): number {
    const cx = Math.min(TILES - 0.001, Math.max(0.001, x));
    const cz = Math.min(TILES - 0.001, Math.max(0.001, z));
    const raw = groundY(this.heights, this.w, this.h, cx, cz);
    const d = Math.min(cx, cz, TILES - cx, TILES - cz);
    if (d >= EDGE) return raw;
    const k = 1 - smoothstep(EDGE_LOW, EDGE, d);
    return raw + (SEA_BED - raw) * k;
  }

  private buildField(): void {
    const sdf = this.sdf;
    for (let j = 0; j < LY; j++) {
      const y = Y0 + j * VOX;
      const jBase = j * LZ * LX;
      for (let k = 0; k < LZ; k++) {
        const z = k * VOX;
        const row = jBase + k * LX;
        for (let i = 0; i < LX; i++) {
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
    for (let k = 0; k < CELLS_Z; k++) {
      const zc = (k + 0.5) * VOX;
      const tz = Math.min(h - 1, Math.floor(zc));
      for (let i = 0; i < CELLS_X; i++) {
        const xc = (i + 0.5) * VOX;
        const tx = Math.min(w - 1, Math.floor(xc));
        const tile = tiles[tz * w + tx] ?? 2;
        const top = this.groundAt(xc, zc);
        const topBand = 0.4 + 0.26 * noise2(xc * 0.35, zc * 0.35, 3);
        const rocky = tile === TILE_ROCK || tile === TILE_SNOW;
        const soilEnd = topBand + (rocky ? 0 : 0.7 + 0.55 * noise2(xc * 0.21 + 9, zc * 0.21, 7));
        const clayRoll = noise2(xc * 0.16 + 31, zc * 0.16 + 17, 19);
        for (let j = 0; j < CELLS_Y; j++) {
          const yc = Y0 + (j + 0.5) * VOX;
          if (yc >= top) continue;
          const idx = (j * CELLS_Z + k) * CELLS_X + i;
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
    if (i < 0 || j < 0 || k < 0 || i >= CELLS_X || j >= CELLS_Y || k >= CELLS_Z) return 0;
    return this.mat[(j * CELLS_Z + k) * CELLS_X + i];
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
    let fx = x / VOX;
    let fy = (y - Y0) / VOX;
    let fz = z / VOX;
    if (fx < 0) fx = 0;
    else if (fx > CELLS_X) fx = CELLS_X;
    if (fy < 0) fy = 0;
    else if (fy > CELLS_Y) fy = CELLS_Y;
    if (fz < 0) fz = 0;
    else if (fz > CELLS_Z) fz = CELLS_Z;
    let i = Math.floor(fx);
    let j = Math.floor(fy);
    let k = Math.floor(fz);
    if (i >= CELLS_X) i = CELLS_X - 1;
    if (j >= CELLS_Y) j = CELLS_Y - 1;
    if (k >= CELLS_Z) k = CELLS_Z - 1;
    const tx = fx - i;
    const ty = fy - j;
    const tz = fz - k;
    const s = this.sdf;
    const a = (j * LZ + k) * LX + i;
    const b = a + LZ * LX;
    const a0 = s[a];
    const a1 = s[a + 1];
    const a2 = s[a + LX];
    const a3 = s[a + LX + 1];
    const b0 = s[b];
    const b1 = s[b + 1];
    const b2 = s[b + LX];
    const b3 = s[b + LX + 1];
    // Mix along x, then z, then y.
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
      cx1: Math.min(NCX - 1, Math.floor((i1 + 1) / CHUNK)),
      cy1: Math.min(NCY - 1, Math.floor((j1 + 1) / CHUNK)),
      cz1: Math.min(NCZ - 1, Math.floor((k1 + 1) / CHUNK)),
    };
  }

  /** Removes every solid point inside the sphere. Returns the chunks to remesh. */
  carveSphere(cx: number, cy: number, cz: number, r: number): ChunkRange {
    const ix0 = Math.max(0, Math.floor((cx - r) / VOX));
    const ix1 = Math.min(CELLS_X - 1, Math.floor((cx + r) / VOX));
    const iy0 = Math.max(0, Math.floor((cy - r - Y0) / VOX));
    const iy1 = Math.min(CELLS_Y - 1, Math.floor((cy + r - Y0) / VOX));
    const iz0 = Math.max(0, Math.floor((cz - r) / VOX));
    const iz1 = Math.min(CELLS_Z - 1, Math.floor((cz + r) / VOX));
    const r2 = r * r;
    const sdf = this.sdf;
    // Lattice points inside the sphere: field = max(field, r - dist).
    const lx0 = Math.max(0, Math.floor((cx - r) / VOX));
    const lx1 = Math.min(LX - 1, Math.ceil((cx + r) / VOX));
    const ly0 = Math.max(0, Math.floor((cy - r - Y0) / VOX));
    const ly1 = Math.min(LY - 1, Math.ceil((cy + r - Y0) / VOX));
    const lz0 = Math.max(0, Math.floor((cz - r) / VOX));
    const lz1 = Math.min(LZ - 1, Math.ceil((cz + r) / VOX));
    for (let j = ly0; j <= ly1; j++) {
      const dy = Y0 + j * VOX - cy;
      const dy2 = dy * dy;
      const jBase = j * LZ * LX;
      for (let k = lz0; k <= lz1; k++) {
        const dz = k * VOX - cz;
        const dz2 = dz * dz;
        const row = jBase + k * LX;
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
        const row = (j * CELLS_Z + k) * CELLS_X;
        for (let i = ix0; i <= ix1; i++) {
          const dx = (i + 0.5) * VOX - cx;
          if (dx * dx + dy2 + dz2 < r2) mat[row + i] = M_AIR;
        }
      }
    }
    return this.chunkRange(ix0, ix1, iy0, iy1, iz0, iz1);
  }

  /** Adds a ball of earth inside the sphere. Returns the chunks to remesh. */
  fillSphere(cx: number, cy: number, cz: number, r: number, m = M_SOIL): ChunkRange {
    const ix0 = Math.max(0, Math.floor((cx - r) / VOX));
    const ix1 = Math.min(CELLS_X - 1, Math.floor((cx + r) / VOX));
    const iy0 = Math.max(0, Math.floor((cy - r - Y0) / VOX));
    const iy1 = Math.min(CELLS_Y - 1, Math.floor((cy + r - Y0) / VOX));
    const iz0 = Math.max(0, Math.floor((cz - r) / VOX));
    const iz1 = Math.min(CELLS_Z - 1, Math.floor((cz + r) / VOX));
    const r2 = r * r;
    const sdf = this.sdf;
    const lx0 = Math.max(0, Math.floor((cx - r) / VOX));
    const lx1 = Math.min(LX - 1, Math.ceil((cx + r) / VOX));
    const ly0 = Math.max(0, Math.floor((cy - r - Y0) / VOX));
    const ly1 = Math.min(LY - 1, Math.ceil((cy + r - Y0) / VOX));
    const lz0 = Math.max(0, Math.floor((cz - r) / VOX));
    const lz1 = Math.min(LZ - 1, Math.ceil((cz + r) / VOX));
    for (let j = ly0; j <= ly1; j++) {
      const dy = Y0 + j * VOX - cy;
      const dy2 = dy * dy;
      const jBase = j * LZ * LX;
      for (let k = lz0; k <= lz1; k++) {
        const dz = k * VOX - cz;
        const dz2 = dz * dz;
        const row = jBase + k * LX;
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
        const row = (j * CELLS_Z + k) * CELLS_X;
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
   * Natural gully + tunnel into the hill west of the spawn. It starts as an
   * open cut in the slope and roofs over by itself where the hill rises.
   */
  carveCave(): void {
    this.cave = [];
    const n = 60;
    for (let s = 0; s <= n; s++) {
      const t = s / n;
      const x = 36.0 - 14.2 * t;
      const z = 41.3 + 1.9 * t + 0.9 * Math.sin(t * 2.8);
      const y = 2.86 - 0.14 * t + 0.16 * Math.sin(t * 6.3) * t;
      const r = 1.45 + 0.22 * t;
      this.carveSphere(x, y, z, r);
      this.cave.push({ x, z, r });
    }
    const ch = { x: 21.4, y: 3.2, z: 43.9, r: 2.35 };
    this.carveSphere(ch.x, ch.y, ch.z, ch.r);
    this.cave.push({ x: ch.x, z: ch.z, r: ch.r });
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
