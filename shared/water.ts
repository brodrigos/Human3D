/**
 * Cave water helpers shared by the server simulation and the client renderer.
 *
 * A cave layer cell holds one unit of water when its amount is 1. Sea cells
 * (open water above the sea floor, below y = 0) are not stored: they are
 * sources with a surface at sea level. Hidden water veins are deterministic
 * from the seed and the world tile, so they stay with the world when the map
 * grows and need no save.
 */
import { LAYER_COUNT, layerBottomY, layerTopY } from './constants.ts';
import { elevationY, groundY } from './terrain.ts';
import { TILE_WATER } from './types.ts';
import { fbm, hash2 } from './worldgen.ts';

/** Water level rise in world units per second while a cave fills. */
export const WATER_RISE_SPEED = 0.48;
/** Water surface depth below the sea surface is y = 0. */
export const SEA_SURFACE_Y = 0;

/** A small cell key: tile index times the layer count plus the layer. */
export function waterCellKey(i: number, k: number): number {
  return i * LAYER_COUNT + k;
}

export function waterCellTile(key: number): number {
  return Math.floor(key / LAYER_COUNT);
}

export function waterCellLayer(key: number): number {
  return key % LAYER_COUNT;
}

/** Minimal world shape needed by the shared water math. */
export interface WaterWorld {
  w: number;
  h: number;
  heights: number[];
  tiles: number[];
  cuts: number[];
  dug: number[];
}

/** Drawn ground height at the tile centre: same rule as the server and cave mesh. */
export function tileGroundTop(world: WaterWorld, tx: number, ty: number): number {
  if (tx < 0 || ty < 0 || tx >= world.w || ty >= world.h) return 0;
  const i = ty * world.w + tx;
  if ((world.cuts[i] ?? 0) < 0) return elevationY(world.heights[i]);
  return groundY(world.heights, world.w, world.h, tx + 0.5, ty + 0.5);
}

/**
 * A layer cell that is entirely open sea water: the tile is sea, the cell is
 * below y = 0 and its bottom is at or above the sea floor. These cells are
 * not stored as cave water.
 */
export function isSeaCell(
  world: WaterWorld,
  tx: number,
  ty: number,
  k: number,
  groundTop?: number,
): boolean {
  if (tx < 0 || ty < 0 || tx >= world.w || ty >= world.h) return false;
  if (k < 0 || k >= LAYER_COUNT) return false;
  const i = ty * world.w + tx;
  if (world.tiles[i] !== TILE_WATER) return false;
  const b = layerBottomY(k);
  if (b >= -1e-4) return false;
  const top = groundTop ?? tileGroundTop(world, tx, ty);
  return b >= top - 0.02;
}

/**
 * True when a layer cell contains any open sea water: the tile is sea, the
 * cell bottom is below y = 0 and the cell top is above the sea floor. A cell
 * that straddles the sea floor holds both earth and sea water.
 */
export function seaWaterInLayer(
  world: WaterWorld,
  tx: number,
  ty: number,
  k: number,
  groundTop?: number,
): boolean {
  if (tx < 0 || ty < 0 || tx >= world.w || ty >= world.h) return false;
  if (k < 0 || k >= LAYER_COUNT) return false;
  const i = ty * world.w + tx;
  if (world.tiles[i] !== TILE_WATER) return false;
  if (layerBottomY(k) >= -1e-4) return false;
  const top = groundTop ?? tileGroundTop(world, tx, ty);
  return layerTopY(k) > top + 0.02;
}

/**
 * Hidden water vein in an underground layer cell, deterministic from the
 * world seed, tile and layer. The low-frequency field makes wet patches a
 * short tunnel apart; inside a patch only some layer cells carry water.
 */
export function waterVeinAt(seed: number, gx: number, gy: number, k: number): boolean {
  if (k < 0 || k >= LAYER_COUNT) return false;
  const wx = gx + (fbm(seed + 5511, gx * 0.06, gy * 0.06, 2) - 0.5) * 6;
  const wy = gy + (fbm(seed + 5521, gx * 0.06, gy * 0.06, 2) - 0.5) * 6;
  const patch = fbm(seed + 5301, wx * 0.115, wy * 0.115, 3);
  if (patch <= 0.71) return false;
  // Streaks run through a few layers so a vein looks like a fissure in the
  // wall, not one lonely wet block.
  const band = Math.floor(k / 3);
  const streak = hash2(seed, Math.floor(gx / 2), Math.floor(gy / 2), 83 + band * 19);
  if (streak >= 0.46) return false;
  const wobble = hash2(seed, gx, gy, 97 + band * 11);
  return wobble < 0.52;
}
