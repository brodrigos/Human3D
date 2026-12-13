/**
 * Ground height math shared by the client renderer and the server physics.
 * Both sides must agree, or the body floats above or sinks below the drawn
 * ground.
 */
import { H_SCALE, SEA_LEVEL } from './constants.ts';

function clamp(v: number, a: number, b: number): number {
  return v < a ? a : v > b ? b : v;
}

/** World units of an elevation value (0..1). The sea surface is y = 0. */
export function elevationY(h: number, sea = SEA_LEVEL): number {
  return (h - sea) * H_SCALE;
}

/** Height at a tile corner: the average of the four tiles that meet there. */
export function cornerY(heights: number[], w: number, h: number, gx: number, gy: number): number {
  let sum = 0;
  for (let dy = -1; dy <= 0; dy++) {
    for (let dx = -1; dx <= 0; dx++) {
      const tx = clamp(gx + dx, 0, w - 1);
      const ty = clamp(gy + dy, 0, h - 1);
      sum += heights[ty * w + tx] ?? SEA_LEVEL;
    }
  }
  return elevationY(sum / 4);
}

/**
 * Ground height in world units at a point, on the same four-triangle fan as
 * the terrain mesh. The tile centres stay exact, so a body stands on the
 * drawn ground.
 */
export function groundY(heights: number[], w: number, h: number, x: number, y: number): number {
  if (!w || !h) return elevationY(SEA_LEVEL);
  const tx = Math.floor(x);
  const ty = Math.floor(y);
  const px = x - tx - 0.5;
  const py = y - ty - 0.5;
  const y00 = cornerY(heights, w, h, tx, ty);
  const y10 = cornerY(heights, w, h, tx + 1, ty);
  const y11 = cornerY(heights, w, h, tx + 1, ty + 1);
  const y01 = cornerY(heights, w, h, tx, ty + 1);
  const center = (y00 + y10 + y11 + y01) / 4;
  let qx = 0;
  let qy = 0;
  let hp = center;
  let hq = center;
  let ax = 0;
  let ay = 0;
  if (py <= -Math.abs(px)) {
    // North triangle: centre, c00, c10.
    ax = -0.5;
    ay = -0.5;
    hp = y00;
    qx = 0.5;
    qy = -0.5;
    hq = y10;
  } else if (px >= Math.abs(py)) {
    // East triangle: centre, c10, c11.
    ax = 0.5;
    ay = -0.5;
    hp = y10;
    qx = 0.5;
    qy = 0.5;
    hq = y11;
  } else if (py >= Math.abs(px)) {
    // South triangle: centre, c11, c01.
    ax = 0.5;
    ay = 0.5;
    hp = y11;
    qx = -0.5;
    qy = 0.5;
    hq = y01;
  } else {
    // West triangle: centre, c01, c00.
    ax = -0.5;
    ay = 0.5;
    hp = y01;
    qx = -0.5;
    qy = -0.5;
    hq = y00;
  }
  const den = ax * qy - ay * qx;
  if (Math.abs(den) < 1e-6) return center;
  const wp = (px * qy - py * qx) / den;
  const wq = (ax * py - ay * px) / den;
  return center + wp * (hp - center) + wq * (hq - center);
}
