/** Simulation constants shared by client and server. */

export const TICK_HZ = 15;
export const TICK_MS = 1000 / TICK_HZ;

/** Browser token: lowercase letters, digits and dashes, 8 to 64 chars. */
export const TOKEN_RE = /^[a-z0-9-]{8,64}$/;

/** Size of one tile diamond in pixels, at zoom 1. */
export const TILE_W = 64;
export const TILE_H = 32;

/** Initial map size. The world grows later, as players explore. */
export const MAP_W = 96;
export const MAP_H = 96;
/** How many tiles the map gains on each side when someone nears the edge. */
export const GROW_BAND = 28;
/** Distance from the edge that starts the map growth. */
export const GROW_MARGIN = 24;

/** Height (0..1) below which the tile is water. */
export const SEA_LEVEL = 0.30;
/** How many pixels of height each 0.1 of relief casts on the Y axis. */
export const HEIGHT_PX = 330;
/** World units per 1.0 of elevation. The sea surface is y = 0. */
export const H_SCALE = 16;

/** How much the ground drops with each dig cut. It is also the height of one soil block. */
export const DIG_STEP = 0.07;
/** Maximum cuts on the same tile: deep enough to mine far below the sea. */
export const MAX_CUT = 24;
/**
 * Safety floor for a corrupted save. Gameplay does not use it as a height
 * limit: a player can stack soil while they have soil in the inventory.
 */
export const MIN_MOUND = -4096;
/** The ground rises this much for each placed soil layer. Same as a dig cut. */
export const MOUND_LIFT = DIG_STEP;

/** How much the ground drops with `cuts` cuts (0 = original ground, < 0 = soil blocks). */
export function digDepth(cuts: number): number {
  const c = Math.floor(cuts);
  if (c < 0) return c * MOUND_LIFT;
  return Math.min(c, MAX_CUT) * DIG_STEP;
}

/** Ground height after `cuts` cuts. */
export function digHeight(base: number, cuts: number): number {
  return base - digDepth(cuts);
}

/**
 * Underground cells. A cave cell is two layers high (2.24 units), so a body
 * walks upright inside. The layers are absolute: the same height across the
 * map, so a tunnel in a low tile lines up with the hill beside it. Layer k
 * spans world Y from layerBottomY(k) to layerTopY(k). 24 layers reach from
 * -8.96 (deep sea floor) to 17.92 (above the highest mound), one bit each in
 * the 32-bit `dug` mask of a tile. A cave cell uses two adjacent bits: the
 * lower layer and the top layer.
 */
export const CELL_H = DIG_STEP * H_SCALE;
/** Number of layers in one cave cell. */
export const CAVE_LAYERS = 2;
/** Height of a cave cell in world units: 2.24, enough for the 1.8 body. */
export const CAVE_CELL_H = CELL_H * CAVE_LAYERS;
/** Vertical slack for working a layer: a cell this far from the body is still in reach. */
export const CELL_REACH = CELL_H;
export const LAYER_MIN = -8;
export const LAYER_COUNT = 24;
/** All 24 layer bits: the only bits a tile `dug` mask may hold. */
export const DUG_ALL = (1 << LAYER_COUNT) - 1;

/** Layer index that holds world Y `y`. */
export function layerOfY(y: number): number {
  return Math.floor(y / CELL_H) - LAYER_MIN;
}

/** Bottom world Y of layer `k` (layer 0 is the lowest). */
export function layerBottomY(k: number): number {
  return (LAYER_MIN + k) * CELL_H;
}

/** Top world Y of layer `k`. */
export function layerTopY(k: number): number {
  return (LAYER_MIN + k + 1) * CELL_H;
}

/** True when layer `k` is dug in a tile `dug` mask. */
export function layerDug(mask: number, k: number): boolean {
  return k >= 0 && k < LAYER_COUNT && ((mask >> k) & 1) === 1;
}

/** Top layer of a new two-layer cave cell aimed at layer `k` (layers 1..23). */
export function caveTopLayer(k: number): number {
  return Math.max(1, Math.min(LAYER_COUNT - 1, Math.floor(k)));
}

/** Both layer bits of the cave cell whose top layer is `top`. */
export function caveCellBits(top: number): number {
  return (1 << (top - 1)) | (1 << top);
}

/**
 * Top layer of the two-layer cell that holds layer `k` in a dug mask.
 * A dug run is split into pairs from its bottom.
 */
export function dugCellTop(mask: number, k: number): number {
  let low = k;
  while (low > 0 && layerDug(mask, low - 1)) low--;
  return low + Math.floor((k - low) / 2) * 2 + 1;
}

/**
 * Keeps only the real layer bits of a saved or received mask and widens every
 * odd dug run (a legacy one-layer stack) to two layers, so every cave cell is
 * tall enough for the body. New masks have even runs and stay unchanged.
 */
export function cleanDug(mask: unknown): number {
  const n = Number(mask);
  if (!Number.isFinite(n)) return 0;
  let bits = (n | 0) & DUG_ALL;
  for (let pass = 0; pass < LAYER_COUNT; pass++) {
    let add = 0;
    for (let k = 0; k < LAYER_COUNT; k++) {
      if (!layerDug(bits, k)) continue;
      let end = k;
      while (end + 1 < LAYER_COUNT && layerDug(bits, end + 1)) end++;
      if ((end - k + 1) % 2 === 1) {
        // Widen down, or up from layer 0. A run joined to another one is
        // fixed on the next pass.
        const extra = k > 0 ? k - 1 : end + 1;
        if (extra < LAYER_COUNT) add |= 1 << extra;
      }
      k = end;
    }
    if (!add) break;
    bits |= add;
  }
  return bits;
}

/** Body height in world units. Layers within one body height count as reachable. */
export const PLAYER_HEIGHT = 1.8;
/** Character speed in tiles per second. */
export const PLAYER_SPEED = 3.6;
/** Speed multiplier while Shift is held. */
export const PLAYER_RUN_SPEED = 1.75;
/** Downward acceleration of a body in the air, in world units per second. */
export const GRAVITY = 22;
/** Upward speed of a jump: about 1.5 units high, so one soil block is reachable. */
export const JUMP_SPEED = 8.1;
/** Rise a walking body climbs without a jump. A soil block is higher than this. */
export const STEP_UP = 0.4;
/** A Space press this far before the landing still starts the next jump. */
export const JUMP_BUFFER_MS = 150;
/** After the feet walk off a block, Space still jumps for this long. */
export const COYOTE_MS = 120;
/** Deck height of the boat above the sea surface. */
export const BOAT_Y = 0.04;
/** A body in deep water floats with the feet this far below the surface. */
export const WATER_FLOAT_Y = -0.75;
/** Distance (in tiles) to start gathering. */
export const GATHER_RANGE = 1.7;
/** Distance (in tiles) to open a chest / furnace / workbench. */
export const INTERACT_RANGE = 2.6;
/** Distance (in tiles) to build. */
export const BUILD_RANGE = 5;

/** Distance (in tiles) to dig or fill the ground. */
export const DIG_RANGE = 2.4;

export const INVENTORY_FULL_NOTE = 'Inventory full';

export const PLAYER_COLORS = [
  '#e0b34c',
  '#5fa8dc',
  '#d0715d',
  '#86b96b',
  '#b184cc',
  '#db8f56',
  '#57c2b3',
  '#d8d3c6',
];

export const SAVE_INTERVAL_MS = 30_000;
