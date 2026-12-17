/**
 * Surface Nets mesher for the smooth voxel volume.
 *
 * Each cell crossed by the surface gets one vertex, placed at the average of
 * the edge crossings inside the cell. Each lattice edge that crosses the
 * surface joins the four cells around it into a quad. The result is one
 * smooth skin with no cubes and no gaps, with normals from the field gradient.
 *
 * A chunk is meshed with one extra ring of cells below it, because quads that
 * belong to a chunk use the cells of the chunk just below. That is why an edit
 * also marks the next chunk in +x, +y and +z as dirty (see Volume.chunkRange).
 */
import { CHUNK, VOX, Y0, type Volume } from './voxel.ts';

export interface ChunkGeom {
  positions: Float32Array;
  normals: Float32Array;
  colors: Float32Array;
  indices: Uint16Array;
  triangles: number;
}

/** Corner numbering: bit 0 = x, bit 1 = y, bit 2 = z. */
const EDGES: readonly [number, number][] = [
  [0, 1],
  [2, 3],
  [4, 5],
  [6, 7],
  [0, 2],
  [1, 3],
  [4, 6],
  [5, 7],
  [0, 4],
  [1, 5],
  [2, 6],
  [3, 7],
];

export function meshChunk(vol: Volume, cx: number, cy: number, cz: number): ChunkGeom | null {
  const cellsX = vol.cellsX;
  const cellsY = vol.cellsY;
  const cellsZ = vol.cellsZ;
  const LX = vol.lx;
  const LZ = vol.lz;
  const i0 = cx * CHUNK;
  const j0 = cy * CHUNK;
  const k0 = cz * CHUNK;
  const ni = Math.min(CHUNK, cellsX - i0);
  const nj = Math.min(CHUNK, cellsY - j0);
  const nk = Math.min(CHUNK, cellsZ - k0);
  const S = CHUNK + 2;
  const cache = new Int32Array(S * S * S).fill(-1);
  const pos: number[] = [];
  const nor: number[] = [];
  const col: number[] = [];
  const ind: number[] = [];
  const sv = new Float32Array(8);
  const g = { x: 0, y: 1, z: 0 };
  const rgb: [number, number, number] = [0, 0, 0];
  const sdf = vol.sdf;
  const strideY = LZ * LX;
  const bi = i0 - 1;
  const bj = j0 - 1;
  const bk = k0 - 1;

  // 1) One vertex per crossed cell, for this chunk and the ring below it.
  const ja = Math.max(0, j0 - 1);
  const jb = Math.min(cellsY, j0 + nj);
  const ka = Math.max(0, k0 - 1);
  const kb = Math.min(cellsZ, k0 + nk);
  const ia = Math.max(0, i0 - 1);
  const ib = Math.min(cellsX, i0 + ni);
  for (let j = ja; j < jb; j++) {
    const gy = j - bj;
    const jBase = j * strideY;
    for (let k = ka; k < kb; k++) {
      const gz = k - bk;
      const row = jBase + k * LX;
      for (let i = ia; i < ib; i++) {
        const a = row + i;
        sv[0] = sdf[a];
        sv[1] = sdf[a + 1];
        sv[2] = sdf[a + strideY];
        sv[3] = sdf[a + strideY + 1];
        sv[4] = sdf[a + LX];
        sv[5] = sdf[a + LX + 1];
        sv[6] = sdf[a + strideY + LX];
        sv[7] = sdf[a + strideY + LX + 1];
        let mask = 0;
        for (let c = 0; c < 8; c++) if (sv[c] < 0) mask |= 1 << c;
        if (mask === 0 || mask === 255) continue;
        let px = 0;
        let py = 0;
        let pz = 0;
        let cnt = 0;
        for (let e = 0; e < 12; e++) {
          const ea = EDGES[e][0];
          const eb = EDGES[e][1];
          const sa = sv[ea];
          const sb = sv[eb];
          if ((sa < 0) === (sb < 0)) continue;
          const t = sa / (sa - sb);
          px += (ea & 1) + ((eb & 1) - (ea & 1)) * t;
          py += ((ea >> 1) & 1) + (((eb >> 1) & 1) - ((ea >> 1) & 1)) * t;
          pz += ((ea >> 2) & 1) + (((eb >> 2) & 1) - ((ea >> 2) & 1)) * t;
          cnt++;
        }
        const inv = 1 / cnt;
        const wx = (i + px * inv) * VOX;
        const wy = Y0 + (j + py * inv) * VOX;
        const wz = (k + pz * inv) * VOX;
        vol.gradient(wx, wy, wz, g);
        vol.vertexColor(wx, wy, wz, i, j, k, rgb);
        const vi = pos.length / 3;
        pos.push(wx, wy, wz);
        nor.push(g.x, g.y, g.z);
        col.push(rgb[0], rgb[1], rgb[2], 1);
        cache[i - bi + S * (gy + S * gz)] = vi;
      }
    }
  }
  if (!pos.length) return null;

  // 2) One quad per crossed lattice edge whose base point lies in this chunk.
  const get = (ci: number, cj: number, ck: number): number => {
    const x = ci - bi;
    const y = cj - bj;
    const z = ck - bk;
    if (x < 0 || y < 0 || z < 0 || x >= S || y >= S || z >= S) return -1;
    return cache[x + S * (y + S * z)];
  };
  const quad = (a: number, b: number, c: number, d: number, flip: boolean): void => {
    if (a < 0 || b < 0 || c < 0 || d < 0) return;
    if (flip) ind.push(a, d, c, a, c, b);
    else ind.push(a, b, c, a, c, d);
  };
  for (let j = j0; j < j0 + nj; j++) {
    const jBase = j * strideY;
    for (let k = k0; k < k0 + nk; k++) {
      const row = jBase + k * LX;
      for (let i = i0; i < i0 + ni; i++) {
        const s0 = sdf[row + i];
        const inside = s0 < 0;
        // Edge along x: cells (j-1..j, k-1..k).
        if ((sdf[row + i + 1] < 0) !== inside) {
          quad(get(i, j - 1, k - 1), get(i, j, k - 1), get(i, j, k), get(i, j - 1, k), inside);
        }
        // Edge along y: cells (i-1..i, k-1..k).
        if ((sdf[row + strideY + i] < 0) !== inside) {
          quad(get(i - 1, j, k - 1), get(i - 1, j, k), get(i, j, k), get(i, j, k - 1), inside);
        }
        // Edge along z: cells (i-1..i, j-1..j).
        if ((sdf[row + LX + i] < 0) !== inside) {
          quad(get(i - 1, j - 1, k), get(i, j - 1, k), get(i, j, k), get(i - 1, j, k), inside);
        }
      }
    }
  }
  if (!ind.length) return null;
  return {
    positions: new Float32Array(pos),
    normals: new Float32Array(nor),
    colors: new Float32Array(col),
    indices: new Uint16Array(ind),
    triangles: ind.length / 3,
  };
}
