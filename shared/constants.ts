/** Simulation constants shared by client and server. */

export const TICK_HZ = 15;
export const TICK_MS = 1000 / TICK_HZ;

/** Browser token: lowercase letters, digits and dashes, 8 to 64 chars. */
export const TOKEN_RE = /^[a-z0-9-]{8,64}$/;

/** Initial map size. The world grows later, as players explore. */
export const MAP_W = 96;
export const MAP_H = 96;
/** How many tiles the map gains on each side when someone nears the edge. */
export const GROW_BAND = 28;
/** Distance from the edge that starts the map growth. */
export const GROW_MARGIN = 24;

/** Height (0..1) below which the tile is water. */
export const SEA_LEVEL = 0.30;
/** World units per 1.0 of elevation. The sea surface is y = 0. */
export const H_SCALE = 16;
/** The water surface is level 0: below it is negative, above it is positive. */
export const WATER_LEVEL = 0;
/** Lowest point of the voxel earth: the depth reaches -200 m. */
export const WORLD_BOTTOM = -200;

/** Default radius (metres) of the terrain drawn around the player. */
export const TERRAIN_RENDER_RADIUS = 48;
export const TERRAIN_RENDER_RADIUS_MIN = 16;
export const TERRAIN_RENDER_RADIUS_MAX = 128;

/** Character speed in tiles per second. */
export const PLAYER_SPEED = 3.6;
/** Speed multiplier while Shift is held. */
export const PLAYER_RUN_SPEED = 1.75;
/** Downward acceleration of a body in the air, in world units per second. */
export const GRAVITY = 22;
/** Upward speed of a jump: about 1.5 units high. */
export const JUMP_SPEED = 8.1;
/** A Space press this far before the landing still starts the next jump. */
export const JUMP_BUFFER_MS = 150;
/** Deck height of the boat above the sea surface. */
export const BOAT_Y = 0.04;
/** Distance (in tiles) to start gathering. */
export const GATHER_RANGE = 1.7;
/** Distance (in tiles) to open a chest / furnace / workbench. */
export const INTERACT_RANGE = 2.6;
/** Distance (in tiles) to build. */
export const BUILD_RANGE = 5;

/** Distance (in tiles) to plant a sapling. */
export const DIG_RANGE = 2.4;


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
