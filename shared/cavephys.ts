/**
 * Body collision in the dug underground cells. Shared by the server physics
 * and the client prediction, so both agree on floors, walls and ceilings.
 *
 * The ground stays the smooth surface of shared/terrain.ts. A dug cave cell is
 * an empty box below it, two layers high (2.24), so the 1.8 body stands
 * upright inside. Earth without support never moves: only the dug mask says
 * what is empty.
 */
import {
  GRAVITY,
  LAYER_COUNT,
  PLAYER_HEIGHT,
  WATER_FLOAT_Y,
  layerBottomY,
  layerDug,
  layerOfY,
  layerTopY,
} from './constants.ts';
import { elevationY, groundY } from './terrain.ts';
import { TILE_WATER } from './types.ts';

/** What the collision needs to know about the world. */
export interface BodyWorld {
  w: number;
  h: number;
  heights: number[];
  tiles: number[];
  cuts: number[];
  dug: number[];
}

function maskAt(world: BodyWorld, tx: number, ty: number): number {
  if (tx < 0 || ty < 0 || tx >= world.w || ty >= world.h) return 0;
  return world.dug[ty * world.w + tx] ?? 0;
}

/** Drawn terrain top at a point: a soil block has a flat top. */
export function terrainTop(world: BodyWorld, x: number, y: number): number {
  const tx = Math.floor(x);
  const ty = Math.floor(y);
  if (tx < 0 || ty < 0 || tx >= world.w || ty >= world.h) return 0;
  const i = ty * world.w + tx;
  return (world.cuts[i] ?? 0) < 0 ? elevationY(world.heights[i]) : groundY(world.heights, world.w, world.h, x, y);
}

/**
 * Top of the solid earth under a terrain surface `top`: when a dug box cuts
 * the surface, the floor of the lowest dug cell of that stack is the ground.
 */
function groundUnder(world: BodyWorld, tx: number, ty: number, top: number): number {
  const mask = maskAt(world, tx, ty);
  let k = layerOfY(top - 0.001);
  if (k < 0 || k >= LAYER_COUNT || !layerDug(mask, k)) return top;
  while (k >= 0 && layerDug(mask, k)) k--;
  return layerBottomY(k + 1);
}

/** Top of the solid earth at a point, ignoring water. */
export function topSolid(world: BodyWorld, x: number, y: number): number {
  const tx = Math.floor(x);
  const ty = Math.floor(y);
  if (tx < 0 || ty < 0 || tx >= world.w || ty >= world.h) return 0;
  return groundUnder(world, tx, ty, terrainTop(world, x, y));
}

/**
 * Support surface for feet at `alt`: the terrain top, the floor of the dug
 * cells under the feet, or the water float on open water. The floor of a
 * stack of dug cells is the bottom of its lowest cell.
 */
export function floorAt(world: BodyWorld, x: number, y: number, alt: number): number {
  const tx = Math.floor(x);
  const ty = Math.floor(y);
  if (tx < 0 || ty < 0 || tx >= world.w || ty >= world.h) return 0;
  const top = terrainTop(world, x, y);
  const mask = maskAt(world, tx, ty);
  const k = layerOfY(alt + 1e-6);
  let base: number;
  if (k >= 0 && k < LAYER_COUNT && layerDug(mask, k)) {
    let kk = k;
    while (kk > 0 && layerDug(mask, kk - 1)) kk--;
    base = layerBottomY(kk);
  } else {
    base = groundUnder(world, tx, ty, top);
  }
  // Open water floats the body. A dug pit (on land or in the sea floor) lets
  // the body walk down to its bottom, even several levels below the water.
  const i = ty * world.w + tx;
  if (base === top && world.tiles[i] === TILE_WATER && (world.cuts[i] ?? 0) <= 0) {
    return Math.max(base, WATER_FLOAT_Y);
  }
  return base;
}

/**
 * Lowest solid earth above feet at `alt`, or Infinity under the open sky.
 * The ceiling of a stack of dug cells is the bottom of the first solid layer
 * above it; it is open when that layer starts above the terrain surface.
 */
export function ceilingAt(world: BodyWorld, x: number, y: number, alt: number): number {
  const tx = Math.floor(x);
  const ty = Math.floor(y);
  if (tx < 0 || ty < 0 || tx >= world.w || ty >= world.h) return alt;
  const top = terrainTop(world, x, y);
  if (alt >= top - 1e-4) return Infinity;
  const mask = maskAt(world, tx, ty);
  const k = layerOfY(alt + 1e-6);
  if (k < 0 || k >= LAYER_COUNT) return alt;
  for (let j = k + 1; j < LAYER_COUNT; j++) {
    if (layerBottomY(j) >= top - 0.02) return Infinity;
    if (layerDug(mask, j)) continue;
    return layerBottomY(j);
  }
  const topLayer = layerTopY(LAYER_COUNT - 1);
  return topLayer < top - 0.02 ? topLayer : Infinity;
}

/** Body height that fits under the ceiling at `alt`. */
export function bodyHeight(world: BodyWorld, x: number, y: number, alt: number): number {
  const ceil = ceilingAt(world, x, y, alt);
  return ceil === Infinity ? PLAYER_HEIGHT : Math.min(PLAYER_HEIGHT, Math.max(0, ceil - alt));
}

/** True when solid earth lies in the vertical band [y0, y1] at a point. */
export function solidInBand(world: BodyWorld, x: number, y: number, y0: number, y1: number): boolean {
  const tx = Math.floor(x);
  const ty = Math.floor(y);
  if (tx < 0 || ty < 0 || tx >= world.w || ty >= world.h) return true;
  const top = terrainTop(world, x, y);
  if (y0 >= top - 1e-4) return false;
  const hi = Math.min(y1, top);
  if (hi <= y0 + 1e-6) return false;
  // Below the lowest layer and above the highest one the earth is solid.
  if (y0 < layerBottomY(0) - 1e-6) return true;
  const topLayer = layerTopY(LAYER_COUNT - 1);
  if (top > topLayer + 0.02 && hi > topLayer + 1e-6) return true;
  const mask = maskAt(world, tx, ty);
  const k0 = Math.max(0, layerOfY(y0) - 1);
  const k1 = Math.min(LAYER_COUNT - 1, layerOfY(hi) + 1);
  for (let k = k0; k <= k1; k++) {
    if (layerDug(mask, k)) continue;
    // Same earth rule as the ceiling: a layer needs its bottom 2 cm below
    // the surface to hold earth.
    const b = layerBottomY(k);
    if (b >= top - 0.02) continue;
    const t = Math.min(layerTopY(k), top);
    if (b < hi - 1e-6 && t > y0 + 1e-6) return true;
  }
  return false;
}

/**
 * Top of the dug cell stack around the feet at `alt`: a two-layer cave cell
 * ends at its higher layer. It lets a body step out of a tunnel mouth onto
 * ground that is not above the top of its cell.
 */
export function dugTopAt(world: BodyWorld, x: number, y: number, alt: number): number {
  const tx = Math.floor(x);
  const ty = Math.floor(y);
  const mask = maskAt(world, tx, ty);
  let k = layerOfY(alt + 1e-6);
  if (k < 0 || k >= LAYER_COUNT) return layerTopY(Math.max(0, Math.min(LAYER_COUNT - 1, k)));
  if (!layerDug(mask, k)) return layerTopY(k);
  while (k + 1 < LAYER_COUNT && layerDug(mask, k + 1)) k++;
  return layerTopY(k);
}

/** True when there is room above the head to start a jump. */
export function canRise(world: BodyWorld, x: number, y: number, alt: number): boolean {
  const ceil = ceilingAt(world, x, y, alt);
  return ceil === Infinity || ceil - alt > PLAYER_HEIGHT + 0.01;
}

/**
 * One step of the body in the air: gravity pulls it down, and a low cave
 * ceiling stops the head so the body stays under it.
 */
export function airStep(
  world: BodyWorld,
  x: number,
  y: number,
  alt: number,
  vz: number,
  dt: number,
  gravity = GRAVITY,
): { alt: number; vz: number } {
  let nv = vz - gravity * dt;
  let next = alt + nv * dt;
  if (nv > 0) {
    const ceil = ceilingAt(world, x, y, alt);
    if (ceil !== Infinity && next > ceil - PLAYER_HEIGHT) {
      next = Math.max(alt, ceil - PLAYER_HEIGHT);
      nv = 0;
    }
  }
  return { alt: next, vz: nv };
}
