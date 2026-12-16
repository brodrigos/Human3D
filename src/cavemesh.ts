/**
 * Clipping math for the terrain surface and the dug cave layers.
 *
 * The drawn ground is a smooth surface y = S(x, z): four triangles per tile
 * (the centre and the four corners). A dug layer is an empty box below it.
 * The visible ground is S with the dug boxes cut out, and the cave is the part
 * of the box faces that touches earth. Both use the same S, so the ground, the
 * walls, the floor and the ceiling meet with no gaps, even on a slope.
 */

export interface Vertex {
  x: number;
  y: number;
  z: number;
  nx: number;
  ny: number;
  nz: number;
  r: number;
  g: number;
  b: number;
}

/** A convex polygon. */
export type Poly = Vertex[];

/** Half-space nx*x + ny*y + nz*z + d <= 0. */
export interface Plane {
  nx: number;
  ny: number;
  nz: number;
  d: number;
}

export interface Box {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  z0: number;
  z1: number;
}

export interface TileFan {
  y00: number;
  y10: number;
  y11: number;
  y01: number;
}

const AREA_EPS = 1e-8;
const BOX_EPS = 1e-6;

export function makeVertex(
  x: number,
  y: number,
  z: number,
  nx: number,
  ny: number,
  nz: number,
  r: number,
  g: number,
  b: number,
): Vertex {
  return { x, y, z, nx, ny, nz, r, g, b };
}

function lerpVertex(a: Vertex, b: Vertex, t: number): Vertex {
  const u = 1 - t;
  let nx = a.nx * u + b.nx * t;
  let ny = a.ny * u + b.ny * t;
  let nz = a.nz * u + b.nz * t;
  const len = Math.hypot(nx, ny, nz) || 1;
  nx /= len;
  ny /= len;
  nz /= len;
  return {
    x: a.x * u + b.x * t,
    y: a.y * u + b.y * t,
    z: a.z * u + b.z * t,
    nx,
    ny,
    nz,
    r: a.r * u + b.r * t,
    g: a.g * u + b.g * t,
    b: a.b * u + b.b * t,
  };
}

/** Area of a convex polygon. */
export function polyArea(poly: Poly): number {
  if (poly.length < 3) return 0;
  const o = poly[0];
  let x = 0;
  let y = 0;
  let z = 0;
  for (let i = 1; i + 1 < poly.length; i++) {
    const a = poly[i];
    const b = poly[i + 1];
    const ax = a.x - o.x;
    const ay = a.y - o.y;
    const az = a.z - o.z;
    const bx = b.x - o.x;
    const by = b.y - o.y;
    const bz = b.z - o.z;
    x += ay * bz - az * by;
    y += az * bx - ax * bz;
    z += ax * by - ay * bx;
  }
  return Math.hypot(x, y, z) / 2;
}

/** Keeps the part of a convex polygon where the plane value is <= 0. */
export function clipPoly(poly: Poly, plane: Plane): Poly {
  const n = poly.length;
  if (n < 3) return [];
  const val = (v: Vertex): number =>
    plane.nx * v.x + plane.ny * v.y + plane.nz * v.z + plane.d;
  const out: Poly = [];
  let a = poly[n - 1];
  let fa = val(a);
  for (let i = 0; i < n; i++) {
    const b = poly[i];
    const fb = val(b);
    if (fb <= 0) {
      if (fa > 0) out.push(lerpVertex(a, b, fa / (fa - fb)));
      out.push(b);
    } else if (fa <= 0) {
      out.push(lerpVertex(a, b, fa / (fa - fb)));
    }
    a = b;
    fa = fb;
  }
  return polyArea(out) > AREA_EPS ? out : [];
}

function negPlane(p: Plane): Plane {
  return { nx: -p.nx, ny: -p.ny, nz: -p.nz, d: -p.d };
}

/** Box faces as half-spaces that keep the inside (value <= 0). */
function boxPlanes(box: Box): Plane[] {
  return [
    { nx: -1, ny: 0, nz: 0, d: box.x0 },
    { nx: 1, ny: 0, nz: 0, d: -box.x1 },
    { nx: 0, ny: -1, nz: 0, d: box.y0 },
    { nx: 0, ny: 1, nz: 0, d: -box.y1 },
    { nx: 0, ny: 0, nz: -1, d: box.z0 },
    { nx: 0, ny: 0, nz: 1, d: -box.z1 },
  ];
}

function centroidInBox(poly: Poly, box: Box): boolean {
  let x = 0;
  let y = 0;
  let z = 0;
  for (const v of poly) {
    x += v.x;
    y += v.y;
    z += v.z;
  }
  const n = poly.length;
  x /= n;
  y /= n;
  z /= n;
  return (
    x >= box.x0 - BOX_EPS &&
    x <= box.x1 + BOX_EPS &&
    y >= box.y0 - BOX_EPS &&
    y <= box.y1 + BOX_EPS &&
    z >= box.z0 - BOX_EPS &&
    z <= box.z1 + BOX_EPS
  );
}

/**
 * Removes from a triangle the parts inside the boxes. The triangle is split
 * by the six box planes; pieces found inside the box are dropped.
 */
export function clipTriOutsideBoxes(tri: Poly, boxes: Box[]): Poly[] {
  let pieces: Poly[] = [tri];
  for (const box of boxes) {
    const planes = boxPlanes(box);
    const next: Poly[] = [];
    for (const piece of pieces) {
      let bx0 = Infinity;
      let bx1 = -Infinity;
      let by0 = Infinity;
      let by1 = -Infinity;
      let bz0 = Infinity;
      let bz1 = -Infinity;
      for (const v of piece) {
        if (v.x < bx0) bx0 = v.x;
        if (v.x > bx1) bx1 = v.x;
        if (v.y < by0) by0 = v.y;
        if (v.y > by1) by1 = v.y;
        if (v.z < bz0) bz0 = v.z;
        if (v.z > bz1) bz1 = v.z;
      }
      if (
        bx1 < box.x0 ||
        bx0 > box.x1 ||
        by1 < box.y0 ||
        by0 > box.y1 ||
        bz1 < box.z0 ||
        bz0 > box.z1
      ) {
        next.push(piece);
        continue;
      }
      let parts: Poly[] = [piece];
      for (const pl of planes) {
        const np: Poly[] = [];
        for (const q of parts) {
          const a = clipPoly(q, pl);
          const b = clipPoly(q, negPlane(pl));
          if (a.length) np.push(a);
          if (b.length) np.push(b);
        }
        parts = np;
      }
      for (const q of parts) {
        if (!centroidInBox(q, box)) next.push(q);
      }
    }
    pieces = next;
  }
  return pieces;
}

/** What the cave builder needs to know about the world around the chunk. */
export interface CaveSource {
  /** Terrain fan of a tile; null outside the map. */
  fan(tx: number, ty: number): TileFan | null;
  /** Dug layer mask of a tile; 0 outside the map. */
  mask(tx: number, ty: number): number;
  /** Base colour of the earth in a tile. */
  color(tx: number, ty: number): [number, number, number];
  /** 0..1 shade noise for a face of a cell. */
  noise(tx: number, ty: number, k: number, face: number): number;
}

export interface MeshBuffers {
  positions: number[];
  normals: number[];
  colors: number[];
  indices: number[];
}

type P3 = [number, number, number];

function quad(
  a: P3,
  b: P3,
  c: P3,
  d: P3,
  nx: number,
  ny: number,
  nz: number,
  cr: number,
  cg: number,
  cb: number,
): Poly {
  return [a, b, c, d].map(([x, y, z]) => makeVertex(x, y, z, nx, ny, nz, cr, cg, cb));
}

/**
 * Keeps the part of a horizontal polygon that has earth above it: y <= S on
 * the tile fan. The polygon is clipped inside each of the four fan triangles
 * (their xz footprint and their plane), so the cut follows the slope.
 */
export function clipByTerrain(poly: Poly, fan: TileFan, tx: number, ty: number): Poly[] {
  const yc = (fan.y00 + fan.y10 + fan.y11 + fan.y01) / 4;
  const P: P3[] = [
    [tx + 0.5, yc, ty + 0.5],
    [tx, fan.y00, ty],
    [tx + 1, fan.y10, ty],
    [tx + 1, fan.y11, ty + 1],
    [tx, fan.y01, ty + 1],
  ];
  const tris: [number, number, number][] = [
    [0, 1, 2],
    [0, 2, 3],
    [0, 3, 4],
    [0, 4, 1],
  ];
  const out: Poly[] = [];
  for (const [ia, ib, ic] of tris) {
    const A = P[ia];
    const B = P[ib];
    const C = P[ic];
    const area2 = (B[0] - A[0]) * (C[2] - A[2]) - (C[0] - A[0]) * (B[2] - A[2]);
    if (Math.abs(area2) < 1e-9) continue;
    const ccw = area2 > 0;
    const pts = [A, B, C];
    const planes: Plane[] = [];
    for (let e = 0; e < 3; e++) {
      const p = pts[e];
      const q = pts[(e + 1) % 3];
      let nx = q[2] - p[2];
      let nz = -(q[0] - p[0]);
      let d = -(q[2] - p[2]) * p[0] + (q[0] - p[0]) * p[2];
      if (!ccw) {
        nx = -nx;
        nz = -nz;
        d = -d;
      }
      planes.push({ nx, ny: 0, nz, d });
    }
    const ux = B[0] - A[0];
    const uy = B[1] - A[1];
    const uz = B[2] - A[2];
    const vx = C[0] - A[0];
    const vy = C[1] - A[1];
    const vz = C[2] - A[2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    if (Math.abs(ny) < 1e-9) continue;
    const s = ny > 0 ? 1 : -1;
    nx *= s;
    ny *= s;
    nz *= s;
    planes.push({ nx, ny, nz, d: -(nx * A[0] + ny * A[1] + nz * A[2]) });
    let q = poly;
    for (const pl of planes) {
      q = clipPoly(q, pl);
      if (!q.length) break;
    }
    if (q.length) out.push(q);
  }
  return out;
}

/**
 * Interior faces of the dug cells in a rectangle of tiles. A face is built
 * only where it touches earth:
 * - a side wall exists where the neighbour has not dug that cell and the
 *   terrain edge on that side is above the face (the edge line cuts the wall,
 *   so the slope opens the mouth of a tunnel and meets the wall without gaps);
 * - a floor or ceiling exists where the cell below or above is not dug and the
 *   terrain surface is above that face (clipped by the tile fan).
 */
export function buildCaveGeometry(
  src: CaveSource,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  layerCount: number,
  bottomY: (k: number) => number,
  topY: (k: number) => number,
): MeshBuffers {
  const out: MeshBuffers = { positions: [], normals: [], colors: [], indices: [] };
  const emit = (poly: Poly): void => {
    if (poly.length < 3 || polyArea(poly) < AREA_EPS) return;
    const base = out.positions.length / 3;
    for (const v of poly) {
      out.positions.push(v.x, v.y, v.z);
      out.normals.push(v.nx, v.ny, v.nz);
      out.colors.push(v.r, v.g, v.b, 1);
    }
    for (let i = 1; i + 1 < poly.length; i++) out.indices.push(base, base + i, base + i + 1);
  };
  const dug = (tx: number, ty: number, k: number): boolean =>
    k >= 0 && k < layerCount && ((src.mask(tx, ty) >> k) & 1) === 1;

  for (let ty = y0; ty < y1; ty++) {
    for (let tx = x0; tx < x1; tx++) {
      const mask = src.mask(tx, ty);
      if (!mask) continue;
      const fan = src.fan(tx, ty);
      if (!fan) continue;
      const baseCol = src.color(tx, ty);
      const xa = tx;
      const xb = tx + 1;
      const za = ty;
      const zb = ty + 1;
      const shade = (k: number, face: number, light: number): [number, number, number] => {
        const v = Math.max(0.2, light + (src.noise(tx, ty, k, face) - 0.5) * 0.12);
        return [baseCol[0] * v, baseCol[1] * v, baseCol[2] * v];
      };
      for (let k = 0; k < layerCount; k++) {
        if (((mask >> k) & 1) === 0) continue;
        const yb = bottomY(k);
        const yt = topY(k);

        // Floor: the top of the earth below the cell.
        if (!dug(tx, ty, k - 1)) {
          const [r, g, b] = shade(k, 0, 0.95);
          const q = quad(
            [xa, yb, zb],
            [xb, yb, zb],
            [xb, yb, za],
            [xa, yb, za],
            0,
            1,
            0,
            r,
            g,
            b,
          );
          for (const p of clipByTerrain(q, fan, tx, ty)) emit(p);
        }

        // Ceiling: the bottom of the earth above the cell.
        if (!dug(tx, ty, k + 1)) {
          const [r, g, b] = shade(k, 1, 0.5);
          const q = quad(
            [xa, yt, za],
            [xb, yt, za],
            [xb, yt, zb],
            [xa, yt, zb],
            0,
            -1,
            0,
            r,
            g,
            b,
          );
          for (const p of clipByTerrain(q, fan, tx, ty)) emit(p);
        }

        // West wall (x = tx): earth stays below the edge line of corners y00/y01.
        if (!dug(tx - 1, ty, k)) {
          const [r, g, b] = shade(k, 2, 0.78);
          const q = quad(
            [xa, yb, zb],
            [xa, yb, za],
            [xa, yt, za],
            [xa, yt, zb],
            1,
            0,
            0,
            r,
            g,
            b,
          );
          if (src.fan(tx - 1, ty) === null) emit(q);
          else {
            const dy = fan.y01 - fan.y00;
            emit(
              clipPoly(q, {
                nx: 0,
                ny: 1,
                nz: -dy,
                d: -fan.y00 + dy * ty,
              }),
            );
          }
        }

        // East wall (x = tx + 1): edge line of corners y10/y11.
        if (!dug(tx + 1, ty, k)) {
          const [r, g, b] = shade(k, 3, 0.78);
          const q = quad(
            [xb, yb, za],
            [xb, yb, zb],
            [xb, yt, zb],
            [xb, yt, za],
            -1,
            0,
            0,
            r,
            g,
            b,
          );
          if (src.fan(tx + 1, ty) === null) emit(q);
          else {
            const dy = fan.y11 - fan.y10;
            emit(
              clipPoly(q, {
                nx: 0,
                ny: 1,
                nz: -dy,
                d: -fan.y10 + dy * ty,
              }),
            );
          }
        }

        // North wall (z = ty): edge line of corners y00/y10.
        if (!dug(tx, ty - 1, k)) {
          const [r, g, b] = shade(k, 4, 0.72);
          const q = quad(
            [xa, yb, za],
            [xb, yb, za],
            [xb, yt, za],
            [xa, yt, za],
            0,
            0,
            1,
            r,
            g,
            b,
          );
          if (src.fan(tx, ty - 1) === null) emit(q);
          else {
            const dx = fan.y10 - fan.y00;
            emit(
              clipPoly(q, {
                nx: -dx,
                ny: 1,
                nz: 0,
                d: -fan.y00 + dx * tx,
              }),
            );
          }
        }

        // South wall (z = ty + 1): edge line of corners y01/y11.
        if (!dug(tx, ty + 1, k)) {
          const [r, g, b] = shade(k, 5, 0.72);
          const q = quad(
            [xb, yb, zb],
            [xa, yb, zb],
            [xa, yt, zb],
            [xb, yt, zb],
            0,
            0,
            -1,
            r,
            g,
            b,
          );
          if (src.fan(tx, ty + 1) === null) emit(q);
          else {
            const dx = fan.y11 - fan.y01;
            emit(
              clipPoly(q, {
                nx: -dx,
                ny: 1,
                nz: 0,
                d: -fan.y01 + dx * tx,
              }),
            );
          }
        }
      }
    }
  }
  return out;
}
