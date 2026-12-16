/**
 * Human3D renderer. The server stays the same as the 2D game; this file turns
 * its tile world into a 3D scene: smooth terrain with real pits, animated
 * water, trees, ore, buildings, players, a sun with shadows and a day/night
 * cycle with a torch.
 */
import {
  ArcRotateCamera,
  Color3,
  Color4,
  DirectionalLight,
  Effect,
  Engine,
  Frustum,
  GlowLayer,
  HemisphericLight,
  Matrix,
  Mesh,
  MeshBuilder,
  ParticleSystem,
  Plane,
  PointLight,
  RawTexture,
  Scene,
  ShaderMaterial,
  ShadowGenerator,
  StandardMaterial,
  Texture,
  Vector2,
  Vector3,
  VertexData,
} from '@babylonjs/core';
import {
  BOAT_Y,
  CELL_H,
  DIG_STEP,
  H_SCALE,
  JUMP_SPEED,
  LAYER_COUNT,
  SEA_LEVEL,
  TICK_MS,
  layerBottomY,
  layerDug,
  layerOfY,
  layerTopY,
} from '../shared/constants.ts';
import { airStep, canRise, ceilingAt, floorAt } from '../shared/cavephys.ts';
import {
  buildCaveGeometry,
  clipByTerrain,
  clipTriOutsideBoxes,
  makeVertex,
  type Box,
  type Poly,
  type TileFan,
} from './cavemesh.ts';
import {
  isSeaCell,
  tileGroundTop,
  waterCellKey,
} from '../shared/water.ts';
import { GROUND_TOL, bufferedJump } from '../shared/jump.ts';
import { cornerY, elevationY, groundY } from '../shared/terrain.ts';
import {
  TILE_DESERT,
  TILE_FOREST,
  TILE_GRASS,
  TILE_HILL,
  TILE_ROCK,
  TILE_SAND,
  TILE_SNOW,
  TILE_WATER,
  type NodeInfo,
  type WaterFlowInfo,
} from '../shared/types.ts';
import { dayHour } from './daylight.ts';
import type { ClientState } from './state.ts';
import {
  loadGameModels,
  type AvatarModels,
  type GameModels,
  type StructureModels,
} from './assets3d.ts';
import {
  applyGhost,
  createAvatar,
  createDecoAssets,
  createFlameSystem,
  createFlameTexture,
  createMaterials,
  createSmokeSystem,
  createStructure,
  instanceMatrix,
  type Avatar,
  type DecoAssets,
  type GameMats,
  type StructureVisual,
} from './models3d.ts';

const CHUNK = 16;
const WATER_SURFACE = 0;
/** Trees are at least three times taller. Narrower growth keeps the view open. */
const TREE_HEIGHT = 3.15;
const TREE_WIDTH = 2.15;
/**
 * Trees farther than the draw radius from the camera focus (in tiles) are not
 * drawn. One tree is many thousand triangles and a grown map holds thousands
 * of them. Third person takes the radius from the view (see viewTreeReach), so
 * it grows when the camera pulls back and the forest never ends on screen.
 * First person has no zoom and keeps this distance.
 */
const TREE_DRAW_RADIUS = 44;
/** Tiles past the top edge of the view: hills rise into the view and ground falls away. */
const TREE_VIEW_MARGIN = 6;
/** Smallest view radius, in tiles, for the closest zoom. */
const TREE_VIEW_MIN = 12;
/** Largest view radius, in tiles: a very wide screen draws the map only this far. */
const TREE_VIEW_MAX = 110;
/** The radius is rebuilt when the camera moves this many tiles, not every step. */
const TREE_DRAW_STEP = 2;
/** Room around a tree for the view test: its crown is wider than its tile. */
const TREE_RADIUS = 3;

const hexColors = (hexes: string[]): Color3[] => hexes.map((hex) => Color3.FromHexString(hex));
const TOP_PALETTE: Record<number, Color3[]> = {
  [TILE_SAND]: hexColors(['#d8c08c', '#cdb282', '#ddc697', '#d2b886']),
  [TILE_GRASS]: hexColors(['#6f8c46', '#69863f', '#76934c', '#64813b']),
  [TILE_FOREST]: hexColors(['#526d37', '#4b6631', '#59753d', '#46602d']),
  [TILE_HILL]: hexColors(['#7b8a4d', '#748346', '#829155', '#6d7c40']),
  [TILE_ROCK]: hexColors(['#85847c', '#8d8c83', '#7d7c74', '#93928a']),
  [TILE_DESERT]: hexColors(['#cfb27e', '#c7aa76', '#d5b988', '#c2a26d']),
  [TILE_SNOW]: hexColors(['#eef4f6', '#e7eef1', '#f6fafb', '#e1e9ec']),
  [TILE_WATER]: hexColors(['#4b665e', '#44615a', '#526d64', '#3f5a55']),
};

const SOIL = '#6f573c';
const SOIL_COLOR = Color3.FromHexString(SOIL);

const C_NIGHT_ZENITH = Color3.FromHexString('#0a1322');
const C_DAY_ZENITH = Color3.FromHexString('#5fa6d6');
const C_NIGHT_HORIZON = Color3.FromHexString('#122032');
const C_DAY_HORIZON = Color3.FromHexString('#d6e4dc');
const C_DUSK_HORIZON = Color3.FromHexString('#f1ad73');
const C_NIGHT_GROUND = Color3.FromHexString('#0a0f12');
const C_DAY_GROUND = Color3.FromHexString('#47513c');
const C_NIGHT_SUN = Color3.FromHexString('#ffb066');
const C_DAY_SUN = Color3.FromHexString('#fff3dc');
const C_NIGHT_AMBIENT = new Color3(0.12, 0.14, 0.2);
const C_DAY_AMBIENT = new Color3(0.5, 0.5, 0.44);
const C_NIGHT_HEMI = Color3.FromHexString('#26344c');
const C_DAY_HEMI = Color3.FromHexString('#cfe0e2');

function hashTile(x: number, y: number, salt = 0): number {
  let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(salt, 2246822519);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function clamp(v: number, a: number, b: number): number {
  return v < a ? a : v > b ? b : v;
}

function colorLerp(a: Color3, b: Color3, t: number): Color3 {
  return new Color3(a.r + (b.r - a.r) * t, a.g + (b.g - a.g) * t, a.b + (b.b - a.b) * t);
}

function lerpColor(out: Color3, a: Color3, b: Color3, t: number): Color3 {
  out.r = a.r + (b.r - a.r) * t;
  out.g = a.g + (b.g - a.g) * t;
  out.b = a.b + (b.b - a.b) * t;
  return out;
}

function scaleColor(out: Color3, a: Color3, s: number): Color3 {
  out.r = a.r * s;
  out.g = a.g * s;
  out.b = a.b * s;
  return out;
}

const WATER_VERTEX = `
precision highp float;
attribute vec3 position;
uniform mat4 world;
uniform mat4 viewProjection;
uniform float uTime;
varying vec3 vWorld;
void main() {
  vec4 wp = world * vec4(position, 1.0);
  wp.y += sin(wp.x * 0.33 + uTime * 0.85) * 0.04 + cos(wp.z * 0.41 - uTime * 0.65) * 0.035;
  vWorld = wp.xyz;
  gl_Position = viewProjection * wp;
}
`;

const WATER_FRAGMENT = `
precision highp float;
varying vec3 vWorld;
uniform vec3 uCamPos;
uniform float uTime;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uSunUp;
uniform vec3 uHorizon;
uniform vec3 uFogColor;
uniform float uFogDensity;
uniform vec2 uMapSize;
uniform sampler2D uDepth;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

void main() {
  vec2 uv = vWorld.xz / uMapSize;
  float inside = step(0.0, uv.x) * step(uv.x, 1.0) * step(0.0, uv.y) * step(uv.y, 1.0);
  vec4 texel = texture2D(uDepth, clamp(uv, 0.0, 1.0));
  float raw = texel.r;
  // The ocean plane only exists over sea tiles: dry land and dry caves keep
  // their own air, while flooded caves draw their own water mesh.
  float surfaceMask = mix(1.0, texel.a, inside);
  if (surfaceMask < 0.45) discard;
  float depth = mix(1.0, raw, inside);
  depth = smoothstep(0.03, 0.82, depth);

  vec2 p = vWorld.xz;
  float t = uTime;
  vec2 slope = vec2(0.0);
  slope += vec2(cos(p.x * 0.9 + p.y * 0.35 + t * 1.15), cos(p.y * 1.25 - p.x * 0.2 - t * 0.95)) * 0.05;
  slope += vec2(cos(p.x * 1.7 + p.y * 1.2 + t * 1.9), cos(p.y * 2.1 - p.x * 0.8 - t * 1.6)) * 0.024;
  slope += vec2(cos((p.x - p.y) * 3.4 + t * 2.6), cos((p.x + p.y) * 3.1 - t * 2.2)) * 0.012;
  vec3 n = normalize(vec3(-slope.x, 1.0, -slope.y));
  vec3 V = normalize(uCamPos - vWorld);
  float fres = pow(1.0 - clamp(dot(V, n), 0.0, 1.0), 3.0);

  vec3 shallow = vec3(0.3, 0.62, 0.58);
  vec3 deep = vec3(0.05, 0.19, 0.33);
  vec3 col = mix(shallow, deep, pow(depth, 0.85));
  vec3 sky = mix(uHorizon * 0.9, vec3(0.44, 0.64, 0.8), 0.28);
  col = mix(col, sky, clamp(fres, 0.0, 1.0) * 0.62);

  if (uSunUp > 0.0) {
    vec3 L = normalize(uSunDir);
    vec3 H = normalize(L + V);
    float spec = pow(max(dot(n, H), 0.0), 150.0);
    col += uSunColor * spec * 1.9 * uSunUp;
    float sparkle = pow(max(dot(reflect(-L, n), V), 0.0), 40.0);
    col += uSunColor * sparkle * 0.35 * step(0.55, vnoise(p * 6.0 + t * 0.35)) * uSunUp;
  }

  float wob = 0.01 * sin(t * 1.6 + p.x * 2.3 + p.y * 1.7);
  float foam = 1.0 - smoothstep(0.015, 0.1 + wob, depth);
  if (foam > 0.0) {
    foam *= 0.6 + 0.4 * sin(t * 2.1 + p.x * 3.4 - p.y * 2.6);
    foam *= smoothstep(0.3, 0.72, vnoise(p * 3.0 + vec2(t * 0.07, -t * 0.05)));
    col = mix(col, vec3(0.93, 0.97, 0.95), clamp(foam, 0.0, 1.0) * 0.8);
  }

  float dist = length(uCamPos - vWorld);
  float fogF = 1.0 - exp(-pow(uFogDensity * dist, 2.0));
  col = mix(col, uFogColor, clamp(fogF, 0.0, 1.0));
  // The sea meets the sky far away: a soft horizon keeps the ocean from
  // turning into one flat dark sheet.
  float horizonMix = smoothstep(35.0, 130.0, dist);
  col = mix(col, uHorizon, horizonMix * 0.9);

  float alpha = mix(0.58, 0.97, depth) + foam * 0.12;
  gl_FragColor = vec4(col, clamp(alpha, 0.5, 0.99));
}
`;

const CAVE_WATER_VERTEX = `
precision highp float;
attribute vec3 position;
attribute vec3 normal;
uniform mat4 world;
uniform mat4 viewProjection;
varying vec3 vWorld;
varying vec3 vNormal;
void main() {
  vec4 wp = world * vec4(position, 1.0);
  vWorld = wp.xyz;
  vNormal = normalize((world * vec4(normal, 0.0)).xyz);
  gl_Position = viewProjection * wp;
}
`;

const CAVE_WATER_FRAGMENT = `
precision highp float;
varying vec3 vWorld;
varying vec3 vNormal;
uniform vec3 uCamPos;
uniform float uTime;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uSunUp;
uniform vec3 uHorizon;
uniform vec3 uFogColor;
uniform float uFogDensity;
uniform vec3 uTorchPos;
uniform float uTorchPower;

void main() {
  vec3 N = normalize(vNormal);
  float top = smoothstep(0.35, 0.85, abs(N.y));
  vec2 p = vWorld.xz;
  float t = uTime;
  vec3 ripple = vec3(
    cos(p.x * 4.6 + p.y * 2.1 + t * 2.4) * 0.2 + cos(p.x * 8.3 - p.y * 5.1 - t * 3.1) * 0.08,
    0.0,
    cos(p.y * 5.2 - p.x * 1.9 + t * 2.0) * 0.2 + cos(p.y * 8.7 + p.x * 4.3 + t * 3.6) * 0.08
  );
  N = normalize(N + ripple * top);
  vec3 toCam = uCamPos - vWorld;
  vec3 V = toCam / max(length(toCam), 1e-4);
  float fres = pow(1.0 - clamp(dot(V, N), 0.0, 1.0), 2.2);
  vec3 deep = vec3(0.025, 0.14, 0.21);
  vec3 shallow = vec3(0.16, 0.52, 0.57);
  float waveA = sin(p.x * 6.4 + p.y * 2.6 + t * 2.3 + sin(p.y * 3.4 - t * 1.4) * 1.1);
  float waveB = sin(p.y * 5.8 - p.x * 2.4 - t * 1.9 + sin(p.x * 4.1 + t * 1.1) * 1.0);
  float waveC = sin((p.x + p.y) * 7.0 + t * 1.3 + sin(p.y * 2.2 + p.x * 1.7) * 0.8);
  float pattern = clamp(0.5 + 0.27 * waveA + 0.21 * waveB + 0.12 * waveC, 0.0, 1.0);
  float mixv = clamp(0.12 + 0.5 * pattern + 0.24 * top, 0.0, 1.0);
  vec3 col = mix(deep, shallow, mixv);
  float crest = smoothstep(0.58, 0.95, pattern);
  col += vec3(0.4, 0.62, 0.64) * crest * top * 0.5;
  col = mix(col, uHorizon * 0.55 + vec3(0.16, 0.3, 0.36), fres * 0.55);

  vec3 L = normalize(uSunDir);
  vec3 H = normalize(L + V);
  float spec = pow(max(dot(N, H), 0.0), 90.0);
  col += uSunColor * spec * 0.8 * uSunUp;

  if (uTorchPower > 0.0) {
    vec3 TL = uTorchPos - vWorld;
    float td = max(length(TL), 1e-4);
    float ta = clamp(1.0 - td / 9.0, 0.0, 1.0);
    vec3 TN = TL / td;
    vec3 THv = TN + V;
    float tspec = 0.0;
    if (dot(THv, THv) > 1e-6) tspec = pow(max(dot(N, normalize(THv)), 0.0), 60.0);
    col += vec3(1.0, 0.66, 0.34) * ta * ta * uTorchPower * (0.14 + 0.5 * tspec) + vec3(0.9, 0.62, 0.32) * ta * ta * uTorchPower * 0.08;
    col += vec3(1.0, 0.86, 0.58) * pow(pattern, 5.0) * ta * ta * uTorchPower * 0.35 * top;
  }

  float glint = pow(max(dot(reflect(-L, N), V), 0.0), 30.0);
  col += vec3(0.75, 0.92, 0.95) * glint * 0.18 * uSunUp;

  float dist = length(uCamPos - vWorld);
  float fogF = 1.0 - exp(-pow(uFogDensity * dist, 2.0));
  col = mix(col, uFogColor, clamp(fogF, 0.0, 1.0));
  float alpha = mix(0.5, 0.76, top) + fres * 0.16;
  gl_FragColor = vec4(col, clamp(alpha, 0.4, 0.9));
}
`;

const SKY_VERTEX = `
precision highp float;
attribute vec3 position;
uniform mat4 worldViewProjection;
varying vec3 vDir;
void main() {
  vDir = position;
  gl_Position = worldViewProjection * vec4(position, 1.0);
}
`;

const SKY_FRAGMENT = `
precision highp float;
varying vec3 vDir;
uniform vec3 uZenith;
uniform vec3 uHorizon;
uniform vec3 uGround;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uNight;
uniform float uTime;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

void main() {
  vec3 d = normalize(vDir);
  float h = d.y;
  vec3 col = mix(uHorizon, uZenith, pow(clamp(h, 0.0, 1.0), 0.55));
  col = mix(col, uGround, smoothstep(0.0, -0.07, h));
  float band = exp(-abs(h) * 18.0);
  col += uHorizon * band * 0.18;

  float sd = max(dot(d, uSunDir), 0.0);
  float above = smoothstep(-0.06, 0.02, uSunDir.y);
  col += uSunColor * pow(sd, 1400.0) * 2.6 * above;
  col += uSunColor * pow(sd, 14.0) * 0.11 * above;

  float md = max(dot(d, -uSunDir), 0.0);
  col += vec3(0.78, 0.84, 0.96) * pow(md, 2600.0) * 1.7 * uNight;

  vec3 sp = floor(d * 260.0);
  float rnd = hash21(sp.xy + sp.z * 17.0);
  float twinkle = 0.6 + 0.4 * sin(uTime * 2.0 + rnd * 33.0);
  float stars = step(0.9974, rnd) * smoothstep(0.02, 0.25, h) * uNight * twinkle;
  col += vec3(0.9, 0.94, 1.0) * stars * 1.5;

  gl_FragColor = vec4(col, 1.0);
}
`;

interface ChunkRecord {
  mesh: Mesh;
  /** Interior faces of the dug cells in this chunk, or null with no dug cell. */
  cave: Mesh | null;
  sig: number;
}

interface FlowVisual {
  stream: Mesh;
  ps: ParticleSystem;
}

interface AvatarRecord {
  avatar: Avatar;
  /** Smooth position, interpolated between the last two server positions. */
  pos: Vector3;
  /** Start and end of the current interpolation segment. */
  segStart: Vector3;
  goal: Vector3;
  segAt: number;
  segMs: number;
  lastNetAt: number;
  yaw: number;
  phase: number;
  lastName: string;
  lastBoat: boolean;
  dustAt: number;
}

interface FallPart {
  mesh: Mesh;
  index: number;
  base: Matrix;
}

interface FallRecord {
  parts: FallPart[];
  at: number;
  axis: Vector3;
  pivot: Vector3;
}

interface FireRecord {
  pos: Vector3;
  lit: boolean;
  flame: ParticleSystem | null;
  smoke: ParticleSystem | null;
  mouth: Mesh | null;
}

export class Renderer3D {
  readonly scene: Scene;
  readonly camera = { zoom: 1 };
  hover: { x: number; y: number } | null = null;
  ghost: { kind: string; x: number; y: number; valid: boolean } | null = null;
  rotation = 0;
  detached = false;
  firstPerson = false;

  private engine: Engine;
  private cam: ArcRotateCamera;
  private state: ClientState;
  private canvas: HTMLCanvasElement;
  private mats: GameMats;
  private deco: DecoAssets;
  private structureAssets: StructureModels = {};
  private avatarAssets: AvatarModels = {};
  private hasStumpModel = false;
  private hasSticksModel = false;
  private hasClayModel = false;

  private chunks = new Map<string, ChunkRecord>();
  private lastTerrainVer = -1;
  private lastWorldW = -1;
  private lastWorldH = -1;
  private lastWorldSeed = -1;
  private lastWorldOx = 0;
  private lastWorldOy = 0;
  private pickTiles = new Map<Mesh, { x: number; y: number }[]>();
  private treeParts = new Map<number, { parts: FallPart[]; y: number }>();
  private falls: FallRecord[] = [];
  private cutSeen = new Set<number>();
  private decoHoldUntil = 0;
  /** Radius of the trees drawn around the focus, in tiles, from the view. */
  private treeReach = TREE_DRAW_RADIUS;
  private decoKey = '';
  private decoAt = 0;

  private terrainMat: StandardMaterial;
  /** Interior faces of the dug underground layers. */
  private caveMat: StandardMaterial;
  private water: Mesh | null = null;
  private waterMat!: ShaderMaterial;
  private waterSize = { w: 0, h: 0 };
  private depthTex: Texture | null = null;
  private lastDepthAt = 0;
  /** Transparent water volume inside flooded cave cells. */
  private caveWaterMat!: ShaderMaterial;
  private caveWaterMesh: Mesh | null = null;
  private lastCaveWaterVer = -1;
  private caveWorldW = -1;
  private caveWorldH = -1;
  private caveWorldSeed = -1;
  private caveWorldOx = 0;
  private caveWorldOy = 0;
  /** Streams and droplets at active water inflows. */
  private flowMat!: StandardMaterial;
  private flowVisuals = new Map<number, FlowVisual>();
  private flowSig = '';
  private lastFlowsVer = -1;
  private canvasW = 0;
  private canvasH = 0;

  private sky!: Mesh;
  private skyMat!: ShaderMaterial;

  private hemi!: HemisphericLight;
  private sun!: DirectionalLight;
  private moon!: DirectionalLight;
  private shadow!: ShadowGenerator;
  private glow!: GlowLayer;
  private torchLight!: PointLight;
  private fireLights: PointLight[] = [];

  private avatars = new Map<string, AvatarRecord>();
  private structures = new Map<number, StructureVisual>();
  private fires = new Map<number, FireRecord>();
  private readonly seenPlayers = new Set<string>();
  private readonly seenStructures = new Set<number>();
  private readonly litFires: FireRecord[] = [];
  /** Reusable colours and vectors for the day/night update. */
  private readonly day = {
    zenith: new Color3(),
    horizon: new Color3(),
    warmHorizon: new Color3(),
    ground: new Color3(),
    sunCol: new Color3(),
    fog: new Color3(),
    fogA: new Color3(),
    fogB: new Color3(),
    ambient: new Color3(),
    hemi: new Color3(),
    hemiGround: new Color3(),
    sunDir: new Vector3(),
    vZenith: new Vector3(),
    vHorizon: new Vector3(),
    vGround: new Vector3(),
    vSunDir: new Vector3(),
    vSunColor: new Vector3(),
    vFog: new Vector3(),
    mapSize: new Vector2(),
  };

  private highlight!: Mesh;
  private hoverTile!: Mesh;
  private ghostNode: StructureVisual | null = null;
  private ghostKind: string | null = null;
  private ghostValid: boolean | null = null;

  private flameTex: Texture;
  private dust: ParticleSystem;
  private dustAt = 0;

  private alphaTarget = Math.PI / 2;
  private focusTarget = new Vector3(48, 2, 48);
  private readonly radiusBase = 30;
  /** 0 on open ground, 1 with the feet inside a dug cave cell: lights the torch. */
  private insideCell = 0;
  /** Local jump: the body leaves the ground at once, before the server replies. */
  private localAlt = 0;
  private localVz = 0;
  private localAir = false;
  /** Time of the last Space press, kept for a landing that comes soon. */
  private jumpAt = 0;
  /** Soil blocks drawn as solid boxes on their tiles. */
  private mounds: Mesh | null = null;

  constructor(canvas: HTMLCanvasElement, state: ClientState) {
    this.canvas = canvas;
    this.state = state;
    this.engine = new Engine(
      canvas,
      true,
      { preserveDrawingBuffer: false, stencil: true, antialias: true, powerPreference: 'high-performance' },
      true,
    );
    this.engine.setHardwareScalingLevel(1 / Math.min(window.devicePixelRatio || 1, 2));
    this.scene = new Scene(this.engine);
    // Right-handed keeps the 3D compass aligned with the minimap: north is up
    // and east is right on screen when the camera is not turned.
    this.scene.useRightHandedSystem = true;
    // The game picks with its own rays; the scene's pointer picking is unused.
    this.scene.skipPointerMovePicking = true;
    this.scene.clearColor = new Color4(0.62, 0.74, 0.79, 1);
    this.scene.ambientColor = new Color3(0.42, 0.44, 0.4);
    this.scene.fogMode = Scene.FOGMODE_EXP2;
    this.scene.fogDensity = 0.0038;

    this.mats = createMaterials(this.scene);
    this.deco = createDecoAssets(this.scene, this.mats);
    this.flameTex = createFlameTexture(this.scene);

    this.terrainMat = new StandardMaterial('terrain', this.scene);
    this.terrainMat.diffuseColor = new Color3(1, 1, 1);
    this.terrainMat.specularColor = new Color3(0, 0, 0);
    this.terrainMat.ambientColor = Color3.Black();
    this.terrainMat.backFaceCulling = false;
    // The scene has a hemisphere, a sun, a moon, a torch and three fire lights.
    // StandardMaterial binds only four lights by default, which left the fires dark.
    this.terrainMat.maxSimultaneousLights = 8;
    this.caveMat = new StandardMaterial('cave', this.scene);
    this.caveMat.diffuseColor = new Color3(1, 1, 1);
    this.caveMat.specularColor = Color3.Black();
    this.caveMat.ambientColor = Color3.Black();
    this.caveMat.backFaceCulling = false;
    this.caveMat.maxSimultaneousLights = 8;
    this.cam = new ArcRotateCamera('iso', Math.PI / 2, 0.78, 30, new Vector3(48, 2, 48), this.scene);
    this.cam.fov = 0.86;
    this.cam.minZ = 0.4;
    this.cam.maxZ = 700;
    this.cam.lowerBetaLimit = 0.5;
    this.cam.upperBetaLimit = 1.1;
    this.cam.lowerRadiusLimit = 12;
    this.cam.upperRadiusLimit = 90;
    this.cam.inertia = 0;
    this.scene.activeCamera = this.cam;

    this.setupSky();
    this.setupLights();
    this.setupWater();
    this.setupCaveWater();
    this.setupAux();

    this.dust = this.createDustSystem();
    this.updateDaylight(performance.now());
    this.scene.render();

    void loadGameModels(this.scene)
      .then((models) => this.applyModels(models))
      .catch((error) => console.warn('[assets] could not load the 3D Valley models', error));
  }

  private applyModels(models: GameModels): void {
    this.hasStumpModel = !!models.stump;
    this.hasSticksModel = !!models.sticks;
    this.hasClayModel = !!models.clay;
    if (models.pine) this.deco.pineTree = models.pine;
    if (models.pine2) this.deco.pine2Tree = models.pine2;
    if (models.birch) this.deco.birchTree = models.birch;
    if (models.palm) this.deco.palmTree = models.palm;
    if (models.stump) this.deco.stump = models.stump;
    if (models.stone) this.deco.stone = models.stone;
    if (models.coal) this.deco.coal = models.coal;
    if (models.copper) this.deco.copper = models.copper;
    if (models.iron) this.deco.iron = models.iron;
    if (models.sticks) this.deco.sticks = models.sticks;
    if (models.fiber) this.deco.fiber = models.fiber;
    if (models.clay) this.deco.clay = models.clay;
    this.structureAssets = models.structures;
    this.avatarAssets = models.avatar;

    const oldAll = [...this.deco.all];
    const all: (Mesh | undefined)[] = [
      this.deco.pineTree,
      this.deco.pine2Tree,
      this.deco.birchTree,
      this.deco.palmTree,
      this.deco.trunk,
      this.deco.pineLeaf,
      this.deco.birchLeaf,
      this.deco.frond,
      this.deco.coconut,
      this.deco.stone,
      this.deco.coal,
      this.deco.copper,
      this.deco.iron,
      this.deco.sticks,
      this.deco.fiber,
      this.deco.clay,
      this.deco.stump,
    ];
    this.deco.all = [...new Set(all.filter((mesh): mesh is Mesh => !!mesh))];
    for (const mesh of this.deco.all) {
      mesh.isPickable = false;
      mesh.receiveShadows = true;
      mesh.thinInstanceEnablePicking = true;
      // Trees and rocks have no glow of their own. Without this the glow layer
      // draws every one of them a second time for nothing.
      this.glow.addExcludedMesh(mesh);
      mesh.setEnabled(false);
    }
    for (const mesh of oldAll) {
      if (this.deco.all.includes(mesh)) continue;
      mesh.thinInstanceCount = 0;
      mesh.setEnabled(false);
      this.pickTiles.delete(mesh);
      this.shadow.removeShadowCaster(mesh);
    }

    const loaded = [
      models.pine,
      models.pine2,
      models.birch,
      models.palm,
      models.stump,
      models.stone,
      models.coal,
      models.copper,
      models.iron,
      models.sticks,
      models.fiber,
      models.clay,
    ];
    for (const mesh of loaded) {
      if (mesh) this.shadow.addShadowCaster(mesh);
    }

    this.pickTiles.clear();
    this.decoKey = '';
    this.decoAt = 0;

    this.ghostNode?.dispose();
    this.ghostNode = null;
    this.ghostKind = null;
    this.ghostValid = null;

    this.resetStructures();
    this.resetAvatars();
  }

  private resetStructures(): void {
    for (const [, node] of this.structures) {
      for (const mesh of node.getChildMeshes()) {
        this.glow.removeIncludedOnlyMesh(mesh as Mesh);
        this.shadow.removeShadowCaster(mesh);
        mesh.dispose();
      }
      node.dispose();
    }
    for (const fire of this.fires.values()) {
      fire.flame?.dispose();
      fire.smoke?.dispose();
    }
    this.structures.clear();
    this.fires.clear();
  }

  private resetAvatars(): void {
    for (const [, rec] of this.avatars) this.disposeAvatar(rec);
    this.avatars.clear();
  }

  /** Removes one player body, its glow, its shadows and its skeleton. */
  private disposeAvatar(rec: AvatarRecord): void {
    for (const mesh of rec.avatar.root.getChildMeshes()) {
      this.glow.removeIncludedOnlyMesh(mesh as Mesh);
      this.shadow.removeShadowCaster(mesh);
    }
    rec.avatar.dispose();
  }

  // ---------- setup ----------

  private setupSky(): void {
    Effect.ShadersStore['humanSkyVertexShader'] = SKY_VERTEX;
    Effect.ShadersStore['humanSkyFragmentShader'] = SKY_FRAGMENT;
    this.skyMat = new ShaderMaterial(
      'sky-mat',
      this.scene,
      { vertex: 'humanSky', fragment: 'humanSky' },
      {
        attributes: ['position'],
        uniforms: [
          'worldViewProjection',
          'uZenith',
          'uHorizon',
          'uGround',
          'uSunDir',
          'uSunColor',
          'uNight',
          'uTime',
        ],
      },
    );
    this.skyMat.backFaceCulling = false;
    this.skyMat.fogEnabled = false;
    this.sky = MeshBuilder.CreateSphere('sky', { diameter: 900, segments: 24 }, this.scene);
    this.sky.material = this.skyMat;
    this.sky.infiniteDistance = true;
    this.sky.isPickable = false;
    this.sky.alwaysSelectAsActiveMesh = true;
    this.sky.applyFog = false;
  }

  private setupLights(): void {
    this.hemi = new HemisphericLight('hemi', new Vector3(0.15, 1, -0.2), this.scene);
    this.hemi.intensity = 0.55;
    this.hemi.diffuse = Color3.FromHexString('#e8f0f4');
    this.hemi.groundColor = Color3.FromHexString('#4c553a');
    this.hemi.specular = Color3.Black();

    this.sun = new DirectionalLight('sun', new Vector3(-0.55, -0.8, -0.35), this.scene);
    this.sun.intensity = 1.1;
    this.sun.diffuse = Color3.FromHexString('#fff2da');
    this.sun.specular = Color3.FromHexString('#fff6e2');
    this.sun.autoUpdateExtends = false;
    this.sun.shadowFrustumSize = 52;
    this.sun.shadowMinZ = 1;
    this.sun.shadowMaxZ = 170;

    this.shadow = new ShadowGenerator(2048, this.sun);
    this.shadow.usePercentageCloserFiltering = true;
    this.shadow.filteringQuality = ShadowGenerator.QUALITY_MEDIUM;
    this.shadow.bias = 0.0012;
    this.shadow.normalBias = 0.02;
    this.shadow.darkness = 0.22;
    for (const m of this.deco.all) this.shadow.addShadowCaster(m);

    this.moon = new DirectionalLight('moon', new Vector3(0.4, -0.75, 0.3), this.scene);
    this.moon.intensity = 0;
    this.moon.diffuse = Color3.FromHexString('#93a8d8');
    this.moon.specular = Color3.Black();

    this.torchLight = new PointLight('torch-light', new Vector3(0, 4, 0), this.scene);
    this.torchLight.intensity = 0;
    this.torchLight.range = 11;
    this.torchLight.diffuse = Color3.FromHexString('#ffb35c');
    this.torchLight.specular = Color3.Black();

    for (let i = 0; i < 3; i++) {
      const l = new PointLight(`fire-light-${i}`, new Vector3(0, 2, 0), this.scene);
      l.intensity = 0;
      l.range = 9;
      l.diffuse = Color3.FromHexString('#ff9b4a');
      l.specular = Color3.Black();
      this.fireLights.push(l);
    }

    this.glow = new GlowLayer('glow', this.scene, { mainTextureFixedSize: 512 });
    this.glow.intensity = 0.55;
    this.glow.blurKernelSize = 24;
  }

  private setupWater(): void {
    Effect.ShadersStore['humanWaterVertexShader'] = WATER_VERTEX;
    Effect.ShadersStore['humanWaterFragmentShader'] = WATER_FRAGMENT;
    this.waterMat = new ShaderMaterial(
      'water-mat',
      this.scene,
      { vertex: 'humanWater', fragment: 'humanWater' },
      {
        attributes: ['position'],
        uniforms: [
          'world',
          'viewProjection',
          'uTime',
          'uCamPos',
          'uSunDir',
          'uSunColor',
          'uSunUp',
          'uHorizon',
          'uFogColor',
          'uFogDensity',
          'uMapSize',
        ],
        samplers: ['uDepth'],
        needAlphaBlending: true,
      },
    );
    this.waterMat.backFaceCulling = false;
    this.waterMat.forceDepthWrite = false;
  }

  private setupCaveWater(): void {
    Effect.ShadersStore['humanCaveWaterVertexShader'] = CAVE_WATER_VERTEX;
    Effect.ShadersStore['humanCaveWaterFragmentShader'] = CAVE_WATER_FRAGMENT;
    this.caveWaterMat = new ShaderMaterial(
      'cave-water-mat',
      this.scene,
      { vertex: 'humanCaveWater', fragment: 'humanCaveWater' },
      {
        attributes: ['position', 'normal'],
        uniforms: [
          'world',
          'viewProjection',
          'uTime',
          'uCamPos',
          'uSunDir',
          'uSunColor',
          'uSunUp',
          'uHorizon',
          'uFogColor',
          'uFogDensity',
          'uTorchPos',
          'uTorchPower',
        ],
        needAlphaBlending: true,
      },
    );
    this.caveWaterMat.backFaceCulling = false;
    this.caveWaterMat.forceDepthWrite = false;

    this.flowMat = new StandardMaterial('cave-flow', this.scene);
    this.flowMat.diffuseColor = Color3.FromHexString('#8ed9ea');
    this.flowMat.emissiveColor = Color3.FromHexString('#1f87a6').scale(0.8);
    this.flowMat.specularColor = new Color3(0.55, 0.75, 0.85);
    this.flowMat.alpha = 0.58;
    this.flowMat.backFaceCulling = false;
  }

  private setupAux(): void {
    const ring = MeshBuilder.CreateTorus('hover', { diameter: 1.06, thickness: 0.055, tessellation: 32 }, this.scene);
    const ringMat = new StandardMaterial('hover-ring', this.scene);
    ringMat.diffuseColor = Color3.Black();
    ringMat.emissiveColor = Color3.FromHexString('#f4e6b0');
    ringMat.disableLighting = true;
    ringMat.alpha = 0.85;
    ring.material = ringMat;
    ring.isPickable = false;
    this.highlight = ring;

    const quad = MeshBuilder.CreateGround('hover-tile', { width: 0.96, height: 0.96 }, this.scene);
    const quadMat = new StandardMaterial('hover-quad', this.scene);
    quadMat.diffuseColor = Color3.Black();
    quadMat.emissiveColor = Color3.FromHexString('#ffe9a8');
    quadMat.disableLighting = true;
    quadMat.alpha = 0.16;
    quad.material = quadMat;
    quad.isPickable = false;
    this.hoverTile = quad;
    this.highlight.setEnabled(false);
    this.hoverTile.setEnabled(false);
  }

  private createDustSystem(): ParticleSystem {
    const tex = this.flameTex;
    const ps = new ParticleSystem('dust', 90, this.scene);
    ps.particleTexture = tex;
    ps.emitter = new Vector3(0, -100, 0);
    ps.minEmitBox = new Vector3(-0.25, 0, -0.25);
    ps.maxEmitBox = new Vector3(0.25, 0.1, 0.25);
    ps.color1 = new Color4(0.55, 0.42, 0.28, 0.7);
    ps.color2 = new Color4(0.42, 0.33, 0.24, 0.6);
    ps.colorDead = new Color4(0.4, 0.33, 0.24, 0);
    ps.minSize = 0.16;
    ps.maxSize = 0.42;
    ps.minLifeTime = 0.35;
    ps.maxLifeTime = 0.8;
    ps.emitRate = 0;
    ps.blendMode = ParticleSystem.BLENDMODE_STANDARD;
    ps.gravity = new Vector3(0, -2.4, 0);
    ps.direction1 = new Vector3(-0.7, 0.6, -0.7);
    ps.direction2 = new Vector3(0.7, 1.5, 0.7);
    ps.minEmitPower = 0.6;
    ps.maxEmitPower = 1.8;
    ps.updateSpeed = 0.015;
    ps.start();
    return ps;
  }

  // ---------- public API used by the game ----------

  /** Ground height in scene units. The server uses the same shared math. */
  private groundAt(x: number, y: number): number {
    return groundY(this.state.heights, this.state.w, this.state.h, x, y);
  }

  private tileY(tx: number, ty: number): number {
    const w = this.state.w;
    const h = this.state.h;
    if (tx < 0 || ty < 0 || tx >= w || ty >= h) return WATER_SURFACE;
    const i = ty * w + tx;
    if ((this.state.cuts[i] ?? 0) < 0) return elevationY(this.state.heights[i] ?? SEA_LEVEL);
    return this.groundAt(tx + 0.5, ty + 0.5);
  }

  focus(x: number, y: number): void {
    this.focusTarget.set(x, this.groundAt(x, y) + 0.9, y);
    this.cam.target.copyFrom(this.focusTarget);
    this.detached = false;
  }

  recenter(): void {
    this.detached = false;
  }

  shift(_dx?: number, _dy?: number): void {
    /* The terrain is rebuilt when the map grows; nothing to shift here. */
  }

  panBy(dx: number, dy: number): void {
    const a = this.cam.alpha;
    const fx = -Math.cos(a);
    const fz = -Math.sin(a);
    const rx = Math.sin(a);
    const rz = -Math.cos(a);
    const scale = this.cam.radius / 850;
    // The land follows the cursor: the camera moves the other way.
    this.focusTarget.x += (-rx * dx + fx * dy) * scale;
    this.focusTarget.z += (-rz * dx + fz * dy) * scale;
    this.focusTarget.x = clamp(this.focusTarget.x, -6, this.state.w + 6);
    this.focusTarget.z = clamp(this.focusTarget.z, -6, this.state.h + 6);
    this.focusTarget.y = this.groundAt(this.focusTarget.x, this.focusTarget.z) + 0.9;
    this.detached = true;
  }

  zoomBy(delta: number): void {
    this.camera.zoom = clamp(this.camera.zoom + delta, 0.7, 1.9);
  }

  rotate(step = 1): void {
    this.rotation = (this.rotation + step + 4) % 4;
    this.alphaTarget = Math.PI / 2 - this.rotation * (Math.PI / 2);
    if (this.firstPerson) this.cam.alpha = this.alphaTarget;
  }

  viewRotation(): number {
    return this.rotation;
  }

  setFirstPerson(on: boolean): void {
    if (this.firstPerson === on) return;
    this.firstPerson = on;
    this.detached = false;
    if (on) {
      // The crosshair selects; the ground ring would sit in the middle of the view.
      this.highlight.setEnabled(false);
      this.hoverTile.setEnabled(false);
      this.cam.lowerBetaLimit = 0.25;
      this.cam.upperBetaLimit = 2.9;
      this.cam.lowerRadiusLimit = 8;
      this.cam.upperRadiusLimit = 12;
      this.cam.radius = 10;
      this.cam.beta = 1.2;
      this.alphaTarget = this.cam.alpha;
    } else {
      this.cam.lowerBetaLimit = 0.5;
      this.cam.upperBetaLimit = 1.1;
      this.cam.lowerRadiusLimit = 12;
      this.cam.upperRadiusLimit = 90;
      this.cam.beta = 0.78;
      this.cam.fov = 0.86;
      this.cam.radius = clamp(this.radiusBase / clamp(this.camera.zoom, 0.7, 1.9), 10, 90);
      this.alphaTarget = this.cam.alpha;
    }
  }

  /** Mouse look in first person. The camera stays at the player's eyes. */
  look(dx: number, dy: number): void {
    if (!this.firstPerson) return;
    const sens = 0.0026;
    this.cam.alpha += dx * sens;
    this.cam.beta = clamp(this.cam.beta - dy * sens, 0.3, 2.8);
  }

  /** Space: the local body jumps at once; the server runs the same jump. */
  jump(): void {
    const you = this.state.you();
    if (!you || you.boat) return;
    const now = performance.now();
    this.jumpAt = now;
    if (this.tryJump()) this.jumpAt = 0;
  }

  /**
   * Starts the local rise only for the plain jump from the ground, where the
   * server agrees at once. The server runs the edge grace and the buffer; a
   * local guess there could show a jump that did not happen.
   */
  private tryJump(): boolean {
    const you = this.state.you();
    if (!you || you.boat || this.localAir) return false;
    const surface = floorAt(this.state, you.x, you.y, you.alt);
    if (you.alt > surface + GROUND_TOL) return false;
    if (!canRise(this.state, you.x, you.y, surface)) return false;
    this.localAlt = surface;
    this.localVz = JUMP_SPEED;
    this.localAir = true;
    return true;
  }

  /** Support under the feet: the boat deck, or the terrain, cave floor or water. */
  private floorY(x: number, y: number, alt: number, boat: boolean): number {
    return boat ? BOAT_Y : floorAt(this.state, x, y, alt);
  }

  /** One rule for the model and the hover label. */
  private treeSpecies(
    node: NodeInfo,
    r = hashTile(node.id & 0xffff, (node.id / 65536) | 0, 3),
  ): 'pine' | 'birch' | 'palm' {
    const t = this.state.tiles[node.y * this.state.w + node.x];
    return t === TILE_SAND || (t === TILE_GRASS && r < 0.12) ? 'palm' : r < 0.5 ? 'pine' : 'birch';
  }

  /** The tree's species, shown in the hover tooltip. */
  treeLabel(node: NodeInfo): string {
    const species = this.treeSpecies(node);
    const base = species === 'pine' ? 'Pine' : species === 'birch' ? 'Birch' : 'Palm';
    return node.gone ? `${base} Stump` : `${base} Tree`;
  }

  /** Screen direction (keys) back to the map axes. */
  screenDir(x: number, y: number): { x: number; y: number } {
    const a = this.cam.alpha;
    const fx = -Math.cos(a);
    const fz = -Math.sin(a);
    const rx = Math.sin(a);
    const rz = -Math.cos(a);
    return { x: rx * x + fx * -y, y: rz * x + fz * -y };
  }

  private pickAt(sx: number, sy: number): {
    tile: { x: number; y: number } | null;
    /** Hit point on a mesh or the water surface. */
    point: Vector3 | null;
    /** The hit is on an interior cave face. */
    cave: boolean;
    normal: Vector3 | null;
  } {
    const ray = this.scene.createPickingRay(sx, sy, Matrix.Identity(), this.cam);
    const info = this.scene.pickWithRay(ray, (m) => m.isPickable && m.isVisible && m.isEnabled());
    let tile: { x: number; y: number } | null = null;
    let point: Vector3 | null = null;
    let cave = false;
    let normal: Vector3 | null = null;
    if (info?.hit) {
      const mesh = info.pickedMesh;
      const idx = info.thinInstanceIndex;
      const tiles = mesh ? this.pickTiles.get(mesh as Mesh) : undefined;
      if (mesh && tiles && idx >= 0 && tiles[idx]) {
        tile = { x: tiles[idx].x, y: tiles[idx].y };
      }
      if (info.pickedPoint) {
        point = info.pickedPoint;
        if (!tile && mesh?.metadata?.ground) {
          tile = { x: Math.floor(point.x), y: Math.floor(point.z) };
        }
        if (mesh?.metadata?.cave) {
          cave = true;
          const n = info.getNormal(true, true);
          normal = n ? n.normalize() : null;
          if (!tile) {
            tile = { x: Math.floor(point.x), y: Math.floor(point.z) };
          }
        }
      }
    }
    if (!tile) {
      const d = ray.intersectsPlane(Plane.FromPositionAndNormal(new Vector3(0, WATER_SURFACE, 0), Vector3.Up()));
      if (d !== null && d > 0) {
        point = ray.origin.add(ray.direction.scale(d));
        tile = { x: Math.floor(point.x), y: Math.floor(point.z) };
      }
    }
    return { tile, point, cave, normal };
  }

  screenToTile(sx: number, sy: number): { x: number; y: number } {
    const hit = this.pickAt(sx, sy);
    if (hit.tile) return hit.tile;
    return { x: 0, y: 0 };
  }

  /** Tile and resource under the pointer, from one ray pick. */
  pickTileAndNode(sx: number, sy: number): { tile: { x: number; y: number }; node: NodeInfo | null } | null {
    const hit = this.pickAt(sx, sy);
    if (!hit.tile) return null;
    return { tile: hit.tile, node: this.state.nodeAt(hit.tile.x, hit.tile.y) ?? null };
  }

  /** Tile under the crosshair, or null when the player looks at the sky. */
  centerTile(): { x: number; y: number } | null {
    return this.pickAt(this.canvas.clientWidth / 2, this.canvas.clientHeight / 2).tile;
  }

  /**
   * Target for a dig or fill click. On a cave face: dig takes the earth cell
   * across the face, fill takes the dug air cell in front of it. On the
   * ground: a lower layer of a slope is a cell; the top layer of a tile keeps
   * the old whole-tile cut or fill (no layer).
   */
  aimTerrain(sx: number, sy: number, fill: boolean): { x: number; y: number; layer?: number } | null {
    const hit = this.pickAt(sx, sy);
    if (!hit.tile) return null;
    if (hit.cave && hit.point && hit.normal) {
      const s = fill ? 1 : -1;
      const px = hit.point.x + hit.normal.x * 0.05 * s;
      const py = hit.point.y + hit.normal.y * 0.05 * s;
      const pz = hit.point.z + hit.normal.z * 0.05 * s;
      const tx = Math.floor(px);
      const ty = Math.floor(pz);
      const k = layerOfY(py);
      if (tx < 0 || ty < 0 || tx >= this.state.w || ty >= this.state.h) return null;
      return k >= 0 && k < LAYER_COUNT ? { x: tx, y: ty, layer: k } : null;
    }
    if (!fill && hit.point) {
      const k = layerOfY(hit.point.y);
      if (k >= 0 && k < LAYER_COUNT && k !== layerOfY(this.tileY(hit.tile.x, hit.tile.y) - 0.001)) {
        return { x: hit.tile.x, y: hit.tile.y, layer: k };
      }
    }
    return { x: hit.tile.x, y: hit.tile.y };
  }

  pickTree(sx: number, sy: number): NodeInfo | null {
    const hit = this.pickAt(sx, sy);
    if (!hit.tile) return null;
    const node = this.state.nodeAt(hit.tile.x, hit.tile.y);
    return node && node.type === 'tree' && !node.gone ? node : null;
  }

  // ---------- frame ----------

  draw(dt: number): void {
    const now = performance.now();
    if (this.canvas.clientWidth !== this.canvasW || this.canvas.clientHeight !== this.canvasH) {
      this.canvasW = this.canvas.clientWidth;
      this.canvasH = this.canvas.clientHeight;
      this.engine.resize();
    }
    if (!this.state.w) {
      this.scene.render();
      return;
    }

    this.ensureTerrain(now);
    this.ensureCaveWater();
    // A cut tree must start its fall before the decoration rebuild removes it.
    this.updateFalls(now);
    this.ensureDecorations(now);
    this.updateCamera(dt);
    this.syncPlayers(dt, now);
    this.syncWaterFlows();
    this.syncStructures(now);
    this.updateDaylight(now);
    this.updateHoverAndGhost();
    this.scene.render();
  }

  private ensureTerrain(now: number): void {
    const s = this.state;
    const worldChanged =
      s.w !== this.lastWorldW ||
      s.h !== this.lastWorldH ||
      s.seed !== this.lastWorldSeed ||
      s.ox !== this.lastWorldOx ||
      s.oy !== this.lastWorldOy;
    if (!worldChanged && s.terrainVer === this.lastTerrainVer) return;
    this.lastWorldW = s.w;
    this.lastWorldH = s.h;
    this.lastWorldSeed = s.seed;
    this.lastWorldOx = s.ox;
    this.lastWorldOy = s.oy;
    this.lastTerrainVer = s.terrainVer;

    if (worldChanged) {
      for (const rec of this.chunks.values()) {
        this.shadow.removeShadowCaster(rec.mesh);
        rec.mesh.dispose();
        rec.cave?.dispose();
      }
      this.chunks.clear();
      this.ensureWater();
    }

    const cw = Math.ceil(this.state.w / CHUNK);
    const ch = Math.ceil(this.state.h / CHUNK);
    for (let cy = 0; cy < ch; cy++) {
      for (let cx = 0; cx < cw; cx++) {
        const key = `${cx},${cy}`;
        const sig = this.chunkSignature(cx, cy);
        const cur = this.chunks.get(key);
        if (cur && cur.sig === sig) continue;
        if (cur) {
          this.shadow.removeShadowCaster(cur.mesh);
          cur.mesh.dispose();
          cur.cave?.dispose();
        }
        this.chunks.set(key, {
          mesh: this.buildChunk(cx, cy),
          cave: this.buildCave(cx, cy),
          sig,
        });
      }
    }
    this.ensureMounds();
    if (now - this.lastDepthAt > 180) {
      this.lastDepthAt = now;
      this.buildCoastTexture();
    }
  }

  /**
   * Soil blocks are solid boxes on their tile. The smooth terrain lifts a tile
   * by only a quarter of a block, so a raised block would look like a bump.
   */
  private ensureMounds(): void {
    const w = this.state.w;
    const h = this.state.h;
    if (!w || !h) return;
    const cutTiles: number[] = [];
    for (let i = 0; i < this.state.cuts.length; i++) {
      if ((this.state.cuts[i] ?? 0) < 0) cutTiles.push(i);
    }
    const count = cutTiles.length;
    if (!this.mounds) {
      const mat = new StandardMaterial('soil-blocks', this.scene);
      mat.diffuseColor = SOIL_COLOR.scale(1.05);
      mat.specularColor = new Color3(0.04, 0.04, 0.04);
      mat.ambientColor = Color3.Black();
      mat.maxSimultaneousLights = 8;
      const box = MeshBuilder.CreateBox('soil-blocks', { size: 1 }, this.scene);
      box.material = mat;
      // A click or the crosshair on a block must aim at its own tile.
      box.isPickable = true;
      box.metadata = { ground: true };
      box.receiveShadows = true;
      this.shadow.addShadowCaster(box);
      this.mounds = box;
    }
    this.mounds.setEnabled(count > 0);
    if (!count) return;
    const data = new Float32Array(count * 16);
    let k = 0;
    for (const i of cutTiles) {
      const cut = this.state.cuts[i] ?? 0;
      const x = i % w;
      const y = (i / w) | 0;
      const top = elevationY(this.state.heights[i] ?? SEA_LEVEL);
      const bottom = top + cut * DIG_STEP * H_SCALE;
      const height = Math.max(0.06, top - bottom + 0.03);
      const m = instanceMatrix(x + 0.5, (top + bottom) / 2, y + 0.5, 0, 1, height, 1);
      m.copyToArray(data, k * 16);
      k++;
    }
    this.mounds.thinInstanceSetBuffer('matrix', data, 16, false);
    this.mounds.thinInstanceRefreshBoundingInfo(false);
  }

  private chunkSignature(cx: number, cy: number): number {
    const w = this.state.w;
    const h = this.state.h;
    const x0 = cx * CHUNK;
    const y0 = cy * CHUNK;
    const x1 = Math.min(x0 + CHUNK, w);
    const y1 = Math.min(y0 + CHUNK, h);
    let sig = 2166136261;
    // Corner normals sample one corner further, and a corner averages four
    // tiles. Hash two extra tiles on every side so seams stay in sync.
    const sx0 = Math.max(0, x0 - 2);
    const sy0 = Math.max(0, y0 - 2);
    const sx1 = Math.min(w, x1 + 2);
    const sy1 = Math.min(h, y1 + 2);
    for (let y = sy0; y < sy1; y++) {
      for (let x = sx0; x < sx1; x++) {
        const i = y * w + x;
        sig = Math.imul(sig ^ Math.round((this.state.heights[i] ?? 0) * 4096), 16777619);
        sig = Math.imul(sig ^ (this.state.tiles[i] ?? 0), 16777619);
        sig = Math.imul(sig ^ (this.state.cuts[i] ?? 0), 16777619);
        sig = Math.imul(sig ^ (this.state.dug[i] ?? 0), 16777619);
      }
    }
    return sig;
  }

  private tileColor(t: number, tx: number, ty: number, dug: number): Color3 {
    const list = TOP_PALETTE[t] ?? TOP_PALETTE[TILE_GRASS];
    const c = list[(hashTile(tx, ty, 7) * list.length) | 0];
    if (dug > 0 && t !== TILE_WATER) {
      const k = Math.min(0.75, 0.2 + dug * 0.15);
      return colorLerp(c, SOIL_COLOR, k);
    }
    return c;
  }

  /** Height at a tile corner. Neighbouring chunks sample the same value. */
  private cornerHeight(gx: number, gy: number): number {
    return cornerY(this.state.heights, this.state.w, this.state.h, gx, gy);
  }

  private buildChunk(cx: number, cy: number): Mesh {
    const w = this.state.w;
    const h = this.state.h;
    const x0 = cx * CHUNK;
    const y0 = cy * CHUNK;
    const x1 = Math.min(x0 + CHUNK, w);
    const y1 = Math.min(y0 + CHUNK, h);
    const positions: number[] = [];
    const normals: number[] = [];
    const colors: number[] = [];
    const indices: number[] = [];

    const at = (tx: number, ty: number): number =>
      elevationY(
        this.state.heights[clamp(ty, 0, h - 1) * w + clamp(tx, 0, w - 1)] ?? SEA_LEVEL,
        SEA_LEVEL,
      );

    // Cache the heights, normals and corner colours of this chunk once.
    // Without this every shared corner was sampled and coloured four times.
    const gx0 = x0 - 1;
    const gy0 = y0 - 1;
    const gw = x1 - x0 + 3;
    const gh = y1 - y0 + 3;
    const heights = new Float64Array(gw * gh);
    const hIndex = (gx: number, gy: number): number => (gy - gy0) * gw + (gx - gx0);
    for (let gy = gy0; gy < gy0 + gh; gy++) {
      for (let gx = gx0; gx < gx0 + gw; gx++) {
        heights[hIndex(gx, gy)] = this.cornerHeight(gx, gy);
      }
    }
    const cornerH = (gx: number, gy: number): number => heights[hIndex(gx, gy)];
    const nxs = new Float64Array(gw * gh);
    const nys = new Float64Array(gw * gh);
    const nzs = new Float64Array(gw * gh);
    for (let gy = y0; gy <= y1; gy++) {
      for (let gx = x0; gx <= x1; gx++) {
        const nx = cornerH(gx - 1, gy) - cornerH(gx + 1, gy);
        const nz = cornerH(gx, gy - 1) - cornerH(gx, gy + 1);
        const inv = 1 / Math.sqrt(nx * nx + 4 + nz * nz);
        const ni = hIndex(gx, gy);
        nxs[ni] = nx * inv;
        nys[ni] = 2 * inv;
        nzs[ni] = nz * inv;
      }
    }
    const cw = x1 - x0 + 1;
    const ch = y1 - y0 + 1;
    const cornerRgb = new Float64Array(cw * ch * 3);
    const cIndex = (gx: number, gy: number): number => ((gy - y0) * cw + (gx - x0)) * 3;
    for (let gy = y0; gy <= y1; gy++) {
      for (let gx = x0; gx <= x1; gx++) {
        let r = 0;
        let g = 0;
        let b = 0;
        for (let dy = -1; dy <= 0; dy++) {
          for (let dx = -1; dx <= 0; dx++) {
            const tx = clamp(gx + dx, 0, w - 1);
            const ty = clamp(gy + dy, 0, h - 1);
            const i = ty * w + tx;
            const c = this.tileColor(this.state.tiles[i] ?? TILE_GRASS, tx, ty, this.state.cuts[i] ?? 0);
            r += c.r;
            g += c.g;
            b += c.b;
          }
        }
        const ci = cIndex(gx, gy);
        cornerRgb[ci] = r / 4;
        cornerRgb[ci + 1] = g / 4;
        cornerRgb[ci + 2] = b / 4;
      }
    }

    const pushVertex = (
      x: number,
      y: number,
      z: number,
      nx: number,
      ny: number,
      nz: number,
      r: number,
      g: number,
      b: number,
    ): number => {
      const index = positions.length / 3;
      positions.push(x, y, z);
      normals.push(nx, ny, nz);
      colors.push(r, g, b, 1);
      return index;
    };

    for (let ty = y0; ty < y1; ty++) {
      for (let tx = x0; tx < x1; tx++) {
        const i = ty * w + tx;
        const t = this.state.tiles[i] ?? TILE_GRASS;
        const top = this.tileColor(t, tx, ty, this.state.cuts[i] ?? 0);

        const y00 = cornerH(tx, ty);
        const y10 = cornerH(tx + 1, ty);
        const y11 = cornerH(tx + 1, ty + 1);
        const y01 = cornerH(tx, ty + 1);

        // One centre vertex per tile keeps the tile height exact for trees and
        // buildings, while the shared corners make a continuous surface.
        const centerY = (y00 + y10 + y11 + y01) / 4;
        const cnx = at(tx - 1, ty) - at(tx + 1, ty);
        const cnz = at(tx, ty - 1) - at(tx, ty + 1);
        const cInv = 1 / Math.sqrt(cnx * cnx + 4 + cnz * cnz);
        const cxN = cnx * cInv;
        const cyN = 2 * cInv;
        const czN = cnz * cInv;

        const c00 = cIndex(tx, ty);
        const c10 = cIndex(tx + 1, ty);
        const c11 = cIndex(tx + 1, ty + 1);
        const c01 = cIndex(tx, ty + 1);
        const n00 = hIndex(tx, ty);
        const n10 = hIndex(tx + 1, ty);
        const n11 = hIndex(tx + 1, ty + 1);
        const n01 = hIndex(tx, ty + 1);

        // Dug cells cut holes in the ground where they cross it. The cut is
        // exact: the pieces of the fan inside a dug box are dropped, so a
        // tunnel mouth in a slope opens and the rim follows the ground.
        const boxes = this.dugBoxes(
          tx,
          ty,
          Math.min(y00, y10, y11, y01),
          Math.max(y00, y10, y11, y01),
        );
        if (boxes.length) {
          const cv = makeVertex(
            tx + 0.5, centerY, ty + 0.5,
            cxN, cyN, czN,
            top.r, top.g, top.b,
          );
          const v00 = makeVertex(
            tx, y00, ty, nxs[n00], nys[n00], nzs[n00],
            cornerRgb[c00], cornerRgb[c00 + 1], cornerRgb[c00 + 2],
          );
          const v10 = makeVertex(
            tx + 1, y10, ty, nxs[n10], nys[n10], nzs[n10],
            cornerRgb[c10], cornerRgb[c10 + 1], cornerRgb[c10 + 2],
          );
          const v11 = makeVertex(
            tx + 1, y11, ty + 1, nxs[n11], nys[n11], nzs[n11],
            cornerRgb[c11], cornerRgb[c11 + 1], cornerRgb[c11 + 2],
          );
          const v01 = makeVertex(
            tx, y01, ty + 1, nxs[n01], nys[n01], nzs[n01],
            cornerRgb[c01], cornerRgb[c01 + 1], cornerRgb[c01 + 2],
          );
          const tris: Poly[] = [
            [cv, v00, v10],
            [cv, v10, v11],
            [cv, v11, v01],
            [cv, v01, v00],
          ];
          for (const tri of tris) {
            for (const piece of clipTriOutsideBoxes(tri, boxes)) {
              const base = positions.length / 3;
              for (const v of piece) {
                positions.push(v.x, v.y, v.z);
                normals.push(v.nx, v.ny, v.nz);
                colors.push(v.r, v.g, v.b, 1);
              }
              for (let q = 1; q + 1 < piece.length; q++) {
                indices.push(base, base + q, base + q + 1);
              }
            }
          }
          continue;
        }

        const ci = pushVertex(
          tx + 0.5, centerY, ty + 0.5, cxN, cyN, czN, top.r, top.g, top.b,
        );
        const i00 = pushVertex(
          tx, y00, ty, nxs[n00], nys[n00], nzs[n00],
          cornerRgb[c00], cornerRgb[c00 + 1], cornerRgb[c00 + 2],
        );
        const i10 = pushVertex(
          tx + 1, y10, ty, nxs[n10], nys[n10], nzs[n10],
          cornerRgb[c10], cornerRgb[c10 + 1], cornerRgb[c10 + 2],
        );
        const i11 = pushVertex(
          tx + 1, y11, ty + 1, nxs[n11], nys[n11], nzs[n11],
          cornerRgb[c11], cornerRgb[c11 + 1], cornerRgb[c11 + 2],
        );
        const i01 = pushVertex(
          tx, y01, ty + 1, nxs[n01], nys[n01], nzs[n01],
          cornerRgb[c01], cornerRgb[c01 + 1], cornerRgb[c01 + 2],
        );
        indices.push(
          ci, i00, i10,
          ci, i10, i11,
          ci, i11, i01,
          ci, i01, i00,
        );
      }
    }

    const mesh = new Mesh(`chunk-${cx}-${cy}`, this.scene);
    const vd = new VertexData();
    vd.positions = positions;
    vd.indices = indices;
    vd.normals = normals;
    vd.colors = colors;
    vd.applyToMesh(mesh, false);
    mesh.material = this.terrainMat;
    mesh.receiveShadows = true;
    // The ground also casts shadows: above a cave it is the roof that keeps
    // the sun off the walls and the floor below it.
    this.shadow.addShadowCaster(mesh);
    mesh.isPickable = true;
    mesh.metadata = { ground: true };
    mesh.freezeWorldMatrix();
    return mesh;
  }

  /** Terrain fan of a tile (the four corners); null outside the map. */
  private tileFan(tx: number, ty: number): TileFan | null {
    const w = this.state.w;
    const h = this.state.h;
    if (tx < 0 || ty < 0 || tx >= w || ty >= h) return null;
    return {
      y00: cornerY(this.state.heights, w, h, tx, ty),
      y10: cornerY(this.state.heights, w, h, tx + 1, ty),
      y11: cornerY(this.state.heights, w, h, tx + 1, ty + 1),
      y01: cornerY(this.state.heights, w, h, tx, ty + 1),
    };
  }

  /** Dug cells of a tile whose height range can cut the terrain between minY and maxY. */
  private dugBoxes(tx: number, ty: number, minY: number, maxY: number): Box[] {
    const mask = this.state.dug[ty * this.state.w + tx] ?? 0;
    if (!mask) return [];
    const boxes: Box[] = [];
    for (let k = 0; k < LAYER_COUNT; k++) {
      if (!layerDug(mask, k)) continue;
      const yb = layerBottomY(k);
      const yt = layerTopY(k);
      if (yb < maxY && yt > minY) {
        boxes.push({ x0: tx, x1: tx + 1, y0: yb, y1: yt, z0: ty, z1: ty + 1 });
      }
    }
    return boxes;
  }

  /**
   * Interior faces of the dug cells in one chunk, clipped against the terrain
   * fan (see cavemesh.ts). A tunnel mouth in a slope is the part of a face
   * above the terrain edge; the hole in the ground meets the walls and the
   * ceiling exactly, so no gap is left on a slope.
   */
  private buildCave(cx: number, cy: number): Mesh | null {
    const w = this.state.w;
    const h = this.state.h;
    const geom = buildCaveGeometry(
      {
        fan: (tx, ty) => this.tileFan(tx, ty),
        mask: (tx, ty) =>
          tx < 0 || ty < 0 || tx >= w || ty >= h ? 0 : (this.state.dug[ty * w + tx] ?? 0),
        color: (tx, ty) => {
          const t = this.state.tiles[ty * w + tx] ?? TILE_GRASS;
          const c =
            t === TILE_ROCK
              ? Color3.FromHexString('#85847c')
              : t === TILE_SAND
                ? Color3.FromHexString('#c9b184')
                : Color3.FromHexString(SOIL);
          return [c.r, c.g, c.b];
        },
        noise: (tx, ty, k, face) => hashTile(tx, ty, k * 8 + face),
      },
      cx * CHUNK,
      cy * CHUNK,
      Math.min(cx * CHUNK + CHUNK, w),
      Math.min(cy * CHUNK + CHUNK, h),
      LAYER_COUNT,
      layerBottomY,
      layerTopY,
    );
    if (!geom.indices.length) return null;
    const mesh = new Mesh(`cave-${cx}-${cy}`, this.scene);
    const vd = new VertexData();
    vd.positions = geom.positions;
    vd.indices = geom.indices;
    vd.normals = geom.normals;
    vd.colors = geom.colors;
    vd.applyToMesh(mesh, false);
    mesh.material = this.caveMat;
    mesh.receiveShadows = true;
    mesh.isPickable = true;
    mesh.metadata = { cave: true };
    mesh.freezeWorldMatrix();
    return mesh;
  }

  private ensureWater(): void {
    const w = this.state.w;
    const h = this.state.h;
    if (this.water && this.waterSize.w === w && this.waterSize.h === h) return;
    this.water?.dispose();
    this.water = MeshBuilder.CreateGround(
      'water',
      { width: w + 220, height: h + 220, subdivisions: 1 },
      this.scene,
    );
    this.water.position.set(w / 2, WATER_SURFACE, h / 2);
    this.water.material = this.waterMat;
    this.water.isPickable = false;
    this.water.receiveShadows = false;
    this.waterSize = { w, h };
    this.buildCoastTexture();
  }

  /** Rebuilds the transparent water volume inside flooded cave cells. */
  private ensureCaveWater(): void {
    const s = this.state;
    const worldChanged =
      s.w !== this.caveWorldW ||
      s.h !== this.caveWorldH ||
      s.seed !== this.caveWorldSeed ||
      s.ox !== this.caveWorldOx ||
      s.oy !== this.caveWorldOy;
    if (s.waterVer === this.lastCaveWaterVer && !worldChanged) return;
    this.lastCaveWaterVer = s.waterVer;
    this.caveWorldW = s.w;
    this.caveWorldH = s.h;
    this.caveWorldSeed = s.seed;
    this.caveWorldOx = s.ox;
    this.caveWorldOy = s.oy;
    this.caveWaterMesh?.dispose();
    this.caveWaterMesh = null;
    const w = s.w;
    const h = s.h;
    if (!w || !h || !this.state.water.size) return;
    const positions: number[] = [];
    const normals: number[] = [];
    const indices: number[] = [];
    const emitPoly = (poly: Poly): void => {
      if (poly.length < 3) return;
      const base = positions.length / 3;
      for (const v of poly) {
        positions.push(v.x, v.y, v.z);
        normals.push(v.nx, v.ny, v.nz);
      }
      for (let q = 1; q + 1 < poly.length; q++) indices.push(base, base + q, base + q + 1);
    };
    const emitQuad = (
      a: [number, number, number],
      b: [number, number, number],
      c: [number, number, number],
      d: [number, number, number],
      nx: number,
      ny: number,
      nz: number,
    ): void => {
      const base = positions.length / 3;
      positions.push(...a, ...b, ...c, ...d);
      for (let q = 0; q < 4; q++) normals.push(nx, ny, nz);
      indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    };
    const sideOpen = (nx: number, ny: number, k: number): boolean => {
      if (nx < 0 || ny < 0 || nx >= w || ny >= h) return false;
      const ni = ny * w + nx;
      if (isSeaCell(this.state, nx, ny, k)) return false;
      if ((this.state.water.get(waterCellKey(ni, k)) ?? 0) > 0.002) return false;
      if (layerDug(this.state.dug[ni] ?? 0, k)) return true;
      return !(layerBottomY(k) < tileGroundTop(this.state, nx, ny) - 0.02);
    };

    for (const [key, amt] of this.state.water) {
      if (!(amt > 0.002)) continue;
      const i = Math.floor(key / LAYER_COUNT);
      const k = key % LAYER_COUNT;
      const tx = i % w;
      const ty = Math.floor(i / w);
      if (tx < 0 || ty < 0 || tx >= w || ty >= h || k < 0 || k >= LAYER_COUNT) continue;
      if (!layerDug(this.state.dug[i] ?? 0, k)) continue;
      if (isSeaCell(this.state, tx, ty, k)) continue;
      if (
        this.state.tiles[i] !== TILE_WATER &&
        layerBottomY(k) >= tileGroundTop(this.state, tx, ty) - 0.02
      ) {
        continue;
      }
      const fan = this.tileFan(tx, ty);
      if (!fan) continue;
      const b = layerBottomY(k);
      const yw = b + Math.min(1, amt) * CELL_H;
      const above = k + 1 < LAYER_COUNT ? (this.state.water.get(waterCellKey(i, k + 1)) ?? 0) : 0;

      // Top surface of this cell, cut by the terrain fan so it never leaves
      // the cave at a slope mouth or under the sea floor.
      if (above <= 0.02) {
        const poly: Poly = [
          makeVertex(tx, yw, ty + 1, 0, 1, 0, 1, 1, 1),
          makeVertex(tx + 1, yw, ty + 1, 0, 1, 0, 1, 1, 1),
          makeVertex(tx + 1, yw, ty, 0, 1, 0, 1, 1, 1),
          makeVertex(tx, yw, ty, 0, 1, 0, 1, 1, 1),
        ];
        for (const piece of clipByTerrain(poly, fan, tx, ty)) emitPoly(piece);
      }

      // Vertical faces where the water meets dry open air (a tunnel mouth or
      // a freshly dug neighbour tile). Against earth or sea water no face is
      // needed: the wall hides it, or the water is continuous.
      if (sideOpen(tx - 1, ty, k)) {
        emitQuad([tx, b, ty], [tx, b, ty + 1], [tx, yw, ty + 1], [tx, yw, ty], -1, 0, 0);
      }
      if (sideOpen(tx + 1, ty, k)) {
        emitQuad([tx + 1, b, ty + 1], [tx + 1, b, ty], [tx + 1, yw, ty], [tx + 1, yw, ty + 1], 1, 0, 0);
      }
      if (sideOpen(tx, ty - 1, k)) {
        emitQuad([tx + 1, b, ty], [tx, b, ty], [tx, yw, ty], [tx + 1, yw, ty], 0, 0, -1);
      }
      if (sideOpen(tx, ty + 1, k)) {
        emitQuad([tx, b, ty + 1], [tx + 1, b, ty + 1], [tx + 1, yw, ty + 1], [tx, yw, ty + 1], 0, 0, 1);
      }
    }

    if (!indices.length) return;
    const mesh = new Mesh('cave-water', this.scene);
    const vd = new VertexData();
    vd.positions = positions;
    vd.normals = normals;
    vd.indices = indices;
    vd.applyToMesh(mesh, false);
    mesh.material = this.caveWaterMat;
    mesh.isPickable = false;
    mesh.receiveShadows = false;
    mesh.freezeWorldMatrix();
    this.caveWaterMesh = mesh;
  }

  /** Creates and removes stream meshes and droplets for active inflows. */
  private syncWaterFlows(): void {
    if (this.state.flowsVer === this.lastFlowsVer) return;
    this.lastFlowsVer = this.state.flowsVer;
    const flows = [...this.state.flows.values()];
    const sig = flows
      .map(
        (f) =>
          `${f.id}:${f.x.toFixed(2)},${f.y.toFixed(2)},${f.z.toFixed(2)},${f.dx},${f.dy},${f.dz},${f.kind}`,
      )
      .join('|');
    if (sig === this.flowSig) return;
    this.flowSig = sig;
    for (const v of this.flowVisuals.values()) {
      v.ps.stop();
      v.ps.dispose();
      v.stream.dispose();
    }
    this.flowVisuals.clear();
    for (const f of flows) this.createFlowVisual(f);
  }

  private createFlowVisual(f: WaterFlowInfo): void {
    const origin = new Vector3(f.x, f.y, f.z);
    const dir = new Vector3(f.dx, f.dy, f.dz);
    if (dir.lengthSquared() < 1e-4) dir.set(0, -1, 0);
    dir.normalize();
    let len = 0.8;
    if (f.dy < -0.5) {
      // Falling stream: stop at the water surface in this tile when there is one.
      const tx = Math.floor(f.x);
      const ty = Math.floor(f.z);
      let surf: number | null = null;
      if (tx >= 0 && ty >= 0 && tx < this.state.w && ty < this.state.h) {
        const i = ty * this.state.w + tx;
        for (let k = 0; k < LAYER_COUNT; k++) {
          const a = this.state.water.get(waterCellKey(i, k)) ?? 0;
          if (a <= 0.02) continue;
          const sy = layerBottomY(k) + Math.min(1, a) * CELL_H;
          if (sy <= f.y + 0.12 && (surf === null || sy > surf)) surf = sy;
        }
      }
      len = surf !== null ? Math.max(0.15, Math.min(2.8, f.y - surf + 0.04)) : 0.9;
    } else if (Math.abs(f.dy) < 0.5) {
      len = 0.7;
    } else {
      len = 0.6;
    }
    const end = origin.add(dir.scale(len));
    if (Math.abs(f.dy) < 0.5) end.y = origin.y - Math.min(0.35, len * 0.55);
    const radius = Math.min(0.062, Math.max(0.034, len * 0.046));
    const stream = MeshBuilder.CreateTube(
      `flow-stream-${f.id}`,
      { path: [origin, end], radius, tessellation: 8, updatable: false },
      this.scene,
    );
    stream.material = this.flowMat;
    stream.isPickable = false;

    const ps = new ParticleSystem(`flow-ps-${f.id}`, 160, this.scene);
    ps.particleTexture = this.flameTex;
    ps.emitter = origin;
    ps.minEmitBox = new Vector3(-0.05, -0.05, -0.05);
    ps.maxEmitBox = new Vector3(0.05, 0.05, 0.05);
    ps.color1 = new Color4(0.8, 0.95, 1, 0.85);
    ps.color2 = new Color4(0.55, 0.82, 0.94, 0.65);
    ps.colorDead = new Color4(0.5, 0.8, 0.92, 0);
    ps.minSize = 0.035;
    ps.maxSize = 0.1;
    ps.minLifeTime = 0.24;
    ps.maxLifeTime = 0.55;
    ps.emitRate = f.kind === 'vein' ? 55 : 85;
    ps.blendMode = ParticleSystem.BLENDMODE_STANDARD;
    ps.gravity = new Vector3(0, f.dy < -0.5 ? -8.5 : -4.2, 0);
    const spread = 0.12;
    ps.direction1 = new Vector3(f.dx - spread, f.dy - 0.1, f.dz - spread);
    ps.direction2 = new Vector3(f.dx + spread, f.dy + 0.05, f.dz + spread);
    ps.minEmitPower = 0.4;
    ps.maxEmitPower = 1.15;
    ps.updateSpeed = 0.016;
    ps.start();
    this.flowVisuals.set(f.id, { stream, ps });
  }

  private buildCoastTexture(): void {
    const w = this.state.w;
    const h = this.state.h;
    if (!w || !h) return;
    const n = w * h;
    const dist = new Int16Array(n).fill(-1);
    const queue: number[] = [];
    for (let i = 0; i < n; i++) {
      if (this.state.tiles[i] !== TILE_WATER) {
        dist[i] = 0;
        queue.push(i);
      }
    }
    let head = 0;
    while (head < queue.length) {
      const i = queue[head++];
      const d = dist[i];
      if (d >= 9) continue;
      const x = i % w;
      const y = (i / w) | 0;
      if (x > 0 && dist[i - 1] === -1) {
        dist[i - 1] = d + 1;
        queue.push(i - 1);
      }
      if (x < w - 1 && dist[i + 1] === -1) {
        dist[i + 1] = d + 1;
        queue.push(i + 1);
      }
      if (y > 0 && dist[i - w] === -1) {
        dist[i - w] = d + 1;
        queue.push(i - w);
      }
      if (y < h - 1 && dist[i + w] === -1) {
        dist[i + w] = d + 1;
        queue.push(i + w);
      }
    }
    // Soften the distance field: a hard 1-tile step made the foam look like
    // square patches instead of a line that follows the beach.
    let field = new Float32Array(n);
    for (let i = 0; i < n; i++) field[i] = dist[i] < 0 ? 9 : Math.min(9, dist[i]);
    let tmp = new Float32Array(n);
    for (let pass = 0; pass < 2; pass++) {
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          let sum = 0;
          let count = 0;
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              const nx = x + dx;
              const ny = y + dy;
              if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
              sum += field[ny * w + nx];
              count++;
            }
          }
          tmp[y * w + x] = sum / count;
        }
      }
      const swap = field;
      field = tmp;
      tmp = swap;
    }
    const data = new Uint8Array(n * 4);
    for (let i = 0; i < n; i++) {
      const isWater = this.state.tiles[i] === TILE_WATER;
      const d = Math.min(8, field[i]);
      const v = isWater ? Math.round((Math.max(1, d) / 8) * 255) : 0;
      data[i * 4] = v;
      data[i * 4 + 1] = v;
      data[i * 4 + 2] = v;
      // Alpha is the surface-water mask read by the ocean shader: it stops
      // the ocean plane at the beach and keeps it out of dry land caves.
      data[i * 4 + 3] = isWater ? 255 : 0;
    }
    this.depthTex?.dispose();
    const tex = RawTexture.CreateRGBATexture(
      data,
      w,
      h,
      this.scene,
      false,
      false,
      Texture.BILINEAR_SAMPLINGMODE,
    );
    tex.wrapU = Texture.CLAMP_ADDRESSMODE;
    tex.wrapV = Texture.CLAMP_ADDRESSMODE;
    tex.hasAlpha = true;
    this.depthTex = tex;
  }

  // ---------- decorations ----------

  private ensureDecorations(now: number): void {
    if (now < this.decoHoldUntil) return;
    if (now - this.decoAt < 220) return;
    this.decoAt = now;
    let gone = 0;
    let ids = 0;
    for (const node of this.state.nodes.values()) {
      if (node.gone) gone++;
      ids = (ids + node.id) | 0;
    }
    const bx = Math.round(this.cam.target.x / TREE_DRAW_STEP);
    const bz = Math.round(this.cam.target.z / TREE_DRAW_STEP);
    this.treeReach = this.viewTreeReach();
    // The trees follow the view: the key carries the camera pose, so turning or
    // zooming rebuilds the instance list.
    const view = `${bx},${bz}:${Math.round(this.cam.alpha * 12)},${Math.round(this.cam.beta * 12)},${Math.ceil(this.treeReach)}`;
    const key = `${this.state.seed}:${this.state.w}x${this.state.h}:${this.state.nodes.size}:${gone}:${ids}:${this.state.terrainVer}:${view}`;
    if (key === this.decoKey) return;
    this.decoKey = key;
    this.buildDecorations();
  }

  /**
   * How far the ground is seen from the camera focus, in tiles: the top
   * corners of the screen are unprojected onto the ground. The radius of the
   * trees follows the zoom, so pulling the camera back does not show the end
   * of the forest. In first person the eye looks at the horizon: the radius
   * stays fixed.
   */
  private viewTreeReach(): number {
    if (this.firstPerson) return TREE_DRAW_RADIUS;
    const engine = this.scene.getEngine();
    const w = engine.getRenderWidth();
    const h = engine.getRenderHeight();
    const groundY = this.cam.target.y - 0.9;
    const view = this.cam.getViewMatrix();
    const proj = this.cam.getProjectionMatrix();
    let far = 0;
    for (const px of [0, w]) {
      const p = Vector3.Unproject(new Vector3(px, 0, 0), w, h, Matrix.Identity(), view, proj);
      const d = p.subtract(this.cam.position);
      // A ray at or above the horizon never meets the ground.
      if (d.y > -1e-4) return TREE_VIEW_MAX;
      const t = (groundY - this.cam.position.y) / d.y;
      const gx = this.cam.position.x + d.x * t - this.cam.target.x;
      const gz = this.cam.position.z + d.z * t - this.cam.target.z;
      far = Math.max(far, Math.hypot(gx, gz));
    }
    return clamp(far + TREE_VIEW_MARGIN, TREE_VIEW_MIN, TREE_VIEW_MAX);
  }

  private buildDecorations(): void {
    // The tree budget follows the camera: only the trees near the view are
    // drawn. Everything else stays in the state and comes back when the
    // camera comes near it.
    const focusX = this.cam.target.x;
    const focusZ = this.cam.target.z;
    const reach = this.treeReach * this.treeReach;
    // The view is a wedge, not the whole circle around the player, and a thin
    // instance mesh culls nothing on its own: every instance in its buffer is
    // sent to the GPU. The six planes keep the far sides of the map out.
    const planes = Frustum.GetPlanes(this.cam.getTransformationMatrix());
    const inView = (x: number, y: number, z: number): boolean => {
      for (const p of planes) {
        if (p.normal.x * x + p.normal.y * y + p.normal.z * z + p.d < -TREE_RADIUS) return false;
      }
      return true;
    };
    const matrices = new Map<Mesh, number[]>();
    const tiles = new Map<Mesh, { x: number; y: number }[]>();
    const add = (mesh: Mesh, m: Matrix, tile: { x: number; y: number }): number => {
      let arr = matrices.get(mesh);
      if (!arr) {
        arr = [];
        matrices.set(mesh, arr);
      }
      let list = tiles.get(mesh);
      if (!list) {
        list = [];
        tiles.set(mesh, list);
      }
      const index = arr.length / 16;
      m.copyToArray(arr, arr.length);
      list[index] = tile;
      return index;
    };

    this.treeParts.clear();
    const newFalls = new Map<number, { parts: FallPart[]; y: number }>();

    for (const node of this.state.nodes.values()) {
      const tx = node.x;
      const ty = node.y;
      if (tx < 0 || ty < 0 || tx >= this.state.w || ty >= this.state.h) continue;
      const cx = tx + 0.5;
      const cz = ty + 0.5;
      if (node.type === 'tree') {
        const dx = cx - focusX;
        const dz = cz - focusZ;
        if (dx * dx + dz * dz > reach) continue;
      }
      const y = this.tileY(tx, ty);
      if (node.type === 'tree' && !inView(cx, y + 2, cz)) continue;
      const tile = { x: tx, y: ty };
      const r = hashTile(node.id & 0xffff, (node.id / 65536) | 0, 3);
      const r2 = hashTile((node.id / 31) | 0, node.id & 0xffff, 5);
      const yaw = r2 * Math.PI * 2;

      if (node.gone) {
        if (node.type === 'tree') {
          const s = (this.hasStumpModel ? 0.5 : 0.9) * TREE_WIDTH;
          add(this.deco.stump, instanceMatrix(cx, y, cz, yaw, s, s * 0.95, s), tile);
        }
        continue;
      }

      switch (node.type) {
        case 'tree': {
          const species = this.treeSpecies(node, r);
          const parts: FallPart[] = [];
          // Two pine models share the species, picked per tree for variety.
          const pineA = this.deco.pineTree ?? this.deco.pine2Tree;
          const pineB = this.deco.pine2Tree ?? this.deco.pineTree;
          const pine = hashTile(node.id & 0xffff, (node.id / 65536) | 0, 7) < 0.5 ? pineA : pineB;
          const tree =
            species === 'pine'
              ? pine
              : species === 'birch'
                ? this.deco.birchTree
                : this.deco.palmTree;
          if (tree) {
            const width =
              (species === 'pine'
                ? 1.15 + r * 0.25
                : species === 'birch'
                  ? 0.95 + r * 0.2
                  : 1.05 + r * 0.2) * TREE_WIDTH;
            const height = width * (TREE_HEIGHT / TREE_WIDTH);
            const m = instanceMatrix(cx, y, cz, yaw, width, height, width);
            const index = add(tree, m, tile);
            parts.push({ mesh: tree, index, base: m });
          } else if (species === 'pine') {
            const trunkH = (1.7 + r2 * 1.1) * TREE_HEIGHT;
            const s = (0.85 + r * 0.3) * TREE_WIDTH;
            const trunkM = instanceMatrix(cx, y, cz, yaw, s, trunkH, s);
            const ti = add(this.deco.trunk, trunkM, tile);
            parts.push({ mesh: this.deco.trunk, index: ti, base: trunkM });
            for (let k = 0; k < 4; k++) {
              const layerY = y + trunkH * (0.3 + k * 0.2);
              const w2 = (1.42 - k * 0.26) * (0.9 + r * 0.35) * TREE_WIDTH;
              const m = instanceMatrix(cx, layerY, cz, yaw + k * 0.4, w2, 1.05 * TREE_HEIGHT, w2);
              const idx = add(this.deco.pineLeaf, m, tile);
              parts.push({ mesh: this.deco.pineLeaf, index: idx, base: m });
            }
          } else if (species === 'birch') {
            const trunkH = (1.35 + r2 * 0.75) * TREE_HEIGHT;
            const s = (0.9 + r * 0.35) * TREE_WIDTH;
            const trunkM = instanceMatrix(cx, y, cz, yaw, s, trunkH, s);
            const ti = add(this.deco.trunk, trunkM, tile);
            parts.push({ mesh: this.deco.trunk, index: ti, base: trunkM });
            const crown = (1.5 + r2 * 0.5) * TREE_WIDTH;
            const m1 = instanceMatrix(cx, y + trunkH + crown * 0.22, cz, yaw, crown, crown * 0.9, crown);
            const i1 = add(this.deco.birchLeaf, m1, tile);
            parts.push({ mesh: this.deco.birchLeaf, index: i1, base: m1 });
            const m2 = instanceMatrix(
              cx + Math.cos(yaw) * crown * 0.32,
              y + trunkH + crown * 0.4,
              cz + Math.sin(yaw) * crown * 0.32,
              yaw + 1.2,
              crown * 0.62,
              crown * 0.55,
              crown * 0.62,
            );
            const i2 = add(this.deco.birchLeaf, m2, tile);
            parts.push({ mesh: this.deco.birchLeaf, index: i2, base: m2 });
          } else {
            const trunkH = (2.1 + r2 * 0.8) * TREE_HEIGHT;
            const tilt = (r - 0.5) * 0.3;
            const trunkM = instanceMatrix(cx, y, cz, yaw, 0.62 * TREE_WIDTH, trunkH, 0.62 * TREE_WIDTH, 0, tilt);
            const ti = add(this.deco.trunk, trunkM, tile);
            parts.push({ mesh: this.deco.trunk, index: ti, base: trunkM });
            const crownY = y + trunkH * 0.97;
            const crownX = cx - Math.sin(tilt) * trunkH;
            for (let k = 0; k < 9; k++) {
              const a = yaw + (k / 9) * Math.PI * 2;
              const len = (1.15 + ((k * 7) % 5) * 0.09 + r2 * 0.2) * TREE_WIDTH;
              const m = instanceMatrix(crownX, crownY, cz, a, len, TREE_WIDTH, TREE_WIDTH, 0, -0.3 - (k % 3) * 0.12);
              const idx = add(this.deco.frond, m, tile);
              parts.push({ mesh: this.deco.frond, index: idx, base: m });
            }
            for (let k = 0; k < 3; k++) {
              const a = yaw + (k / 3) * Math.PI * 2;
              add(
                this.deco.coconut,
                instanceMatrix(
                  crownX + Math.cos(a) * 0.16 * TREE_WIDTH,
                  crownY - 0.12 * TREE_HEIGHT,
                  cz + Math.sin(a) * 0.16 * TREE_WIDTH,
                  a,
                  TREE_WIDTH,
                  TREE_HEIGHT,
                  TREE_WIDTH,
                ),
                tile,
              );
            }
          }
          if (parts.length) newFalls.set(node.id, { parts, y });
          break;
        }
        case 'stone':
        case 'coal':
        case 'copper':
        case 'iron': {
          const mesh =
            node.type === 'stone'
              ? this.deco.stone
              : node.type === 'coal'
                ? this.deco.coal
                : node.type === 'copper'
                  ? this.deco.copper
                  : this.deco.iron;
          const s = (node.type === 'stone' ? 0.5 : 0.62) + r * 0.4;
          add(mesh, instanceMatrix(cx, y, cz, yaw, s * 1.15, s * 0.9, s * 1.15), tile);
          break;
        }
        case 'stick': {
          const s = this.hasSticksModel ? 2.5 : 1;
          add(this.deco.sticks, instanceMatrix(cx, y, cz, yaw, s, s, s), tile);
          break;
        }
        case 'fiber':
          add(this.deco.fiber, instanceMatrix(cx, y, cz, yaw, 1.1, 1, 1.1), tile);
          break;
        case 'clay': {
          const s = this.hasClayModel ? 0.7 : 1;
          add(this.deco.clay, instanceMatrix(cx, y, cz, yaw, s, s, s), tile);
          break;
        }
        default:
          break;
      }
    }

    for (const mesh of this.deco.all) {
      const arr = matrices.get(mesh);
      mesh.thinInstanceCount = 0;
      if (arr && arr.length >= 16) {
        mesh.setEnabled(true);
        mesh.thinInstanceSetBuffer('matrix', new Float32Array(arr), 16, true);
        mesh.thinInstanceRefreshBoundingInfo(false);
        mesh.isPickable = true;
        this.pickTiles.set(mesh, tiles.get(mesh) ?? []);
      } else {
        mesh.setEnabled(false);
        mesh.isPickable = false;
        this.pickTiles.set(mesh, []);
      }
    }
    this.treeParts = newFalls;
  }

  // ---------- players ----------

  private syncPlayers(dt: number, now: number): void {
    const seen = this.seenPlayers;
    seen.clear();
    for (const p of this.state.players.values()) {
      seen.add(p.id);
      let rec = this.avatars.get(p.id);
      if (!rec) {
        const avatar = createAvatar(this.scene, p.name, p.color, this.mats, this.avatarAssets);
        for (const m of avatar.root.getChildMeshes()) {
          if (m.name !== 'label') this.shadow.addShadowCaster(m);
        }
        const torchFlame = avatar.root.getChildMeshes().find((m) => m.name === 'torch-flame');
        if (torchFlame) this.glow.addIncludedOnlyMesh(torchFlame as Mesh);
        const start = new Vector3(p.x, p.alt, p.y);
        rec = {
          avatar,
          pos: start.clone(),
          segStart: start.clone(),
          goal: start.clone(),
          segAt: now,
          segMs: TICK_MS,
          lastNetAt: now,
          yaw: Math.atan2(p.dx, p.dy),
          phase: 0,
          lastName: p.name,
          lastBoat: p.boat,
          dustAt: 0,
        };
        this.avatars.set(p.id, rec);
      }
      if (p.name !== rec.lastName) {
        rec.avatar.setName(p.name);
        rec.lastName = p.name;
      }
      if (p.boat !== rec.lastBoat) {
        rec.avatar.setBoat(p.boat);
        rec.lastBoat = p.boat;
      }

      const tx = p.x;
      const ty = p.alt;
      const tz = p.y;
      if (Math.hypot(rec.pos.x - tx, rec.pos.z - tz) > 4) {
        // Respawn or teleport: do not glide across the map. A fall from a tall
        // block stays a normal move: only the map position decides this.
        rec.pos.set(tx, ty, tz);
        rec.segStart.set(tx, ty, tz);
        rec.goal.set(tx, ty, tz);
        rec.segAt = now;
        rec.lastNetAt = now;
      } else {
        const gx = rec.goal.x - tx;
        const gy = rec.goal.y - ty;
        const gz = rec.goal.z - tz;
        if (gx * gx + gy * gy + gz * gz > 1e-8) {
          // Server positions arrive at 15 Hz. Move from the current visual pose
          // to the new position over the measured packet interval. A plain Lerp
          // stops between packets, which made the first-person camera stutter.
          rec.segStart.copyFrom(rec.pos);
          rec.goal.set(tx, ty, tz);
          rec.segAt = now;
          rec.segMs = Math.max(45, Math.min(110, now - rec.lastNetAt));
          rec.lastNetAt = now;
        }
      }
      const t = Math.max(0, Math.min(1, (now - rec.segAt) / rec.segMs));
      Vector3.LerpToRef(rec.segStart, rec.goal, t, rec.pos);
      if (p.id === this.state.youId) {
        // The local body jumps and falls at once, without waiting for a packet.
        if (this.localAir) {
          const air = airStep(this.state, rec.pos.x, rec.pos.z, this.localAlt, this.localVz, dt);
          this.localAlt = air.alt;
          this.localVz = air.vz;
          const surface = this.floorY(rec.pos.x, rec.pos.z, this.localAlt, p.boat);
          if (this.localAlt <= surface) {
            this.localAlt = surface;
            if (bufferedJump(this.jumpAt, now) && canRise(this.state, rec.pos.x, rec.pos.z, surface)) {
              // Space came a moment before the landing: rise again at once.
              this.jumpAt = 0;
              this.localVz = JUMP_SPEED;
            } else {
              this.localAir = false;
              this.localVz = 0;
            }
          }
          rec.pos.y = this.localAlt;
        } else {
          this.localAlt = rec.pos.y;
        }
      }
      rec.avatar.root.position.copyFrom(rec.pos);

      if (p.moving) {
        const want = Math.atan2(p.dx, p.dy);
        let diff = want - rec.yaw;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        rec.yaw += diff * Math.min(1, dt * 10);
        rec.phase += dt * (p.running ? 14.5 : 10.5);
      } else {
        rec.phase += dt * 2.2;
      }
      rec.avatar.root.rotation.y = rec.yaw;

      if (p.act && p.act.kind === 'dig' && now - rec.dustAt > 240 && p.act.x !== undefined && p.act.y !== undefined) {
        rec.dustAt = now;
        const dy =
          p.act.layer !== undefined
            ? layerBottomY(Math.max(0, p.act.layer - 1)) + 0.4
            : this.tileY(p.act.x, p.act.y) + 0.15;
        this.emitDust(p.act.x + 0.5, dy, p.act.y + 0.5, p.id === this.state.youId ? 9 : 4);
      }

      if (rec.avatar.animated) {
        // The clips animate the body: idle, walk and run. In the air the body
        // holds the pose it had when it left the ground.
        const surface = this.floorY(rec.pos.x, rec.pos.z, rec.pos.y, p.boat);
        const inAir = p.id === this.state.youId ? this.localAir : p.alt > surface + 0.25;
        rec.avatar.setMotion(p.boat ? 'idle' : inAir ? 'air' : p.moving ? (p.running ? 'run' : 'walk') : 'idle');
      } else if (rec.avatar.legL && rec.avatar.legR && rec.avatar.armL && rec.avatar.armR) {
        const swing = p.moving ? Math.sin(rec.phase) * 0.7 : Math.sin(rec.phase) * 0.04;
        rec.avatar.legL.rotation.x = swing;
        rec.avatar.legR.rotation.x = -swing;

        const armBase = p.moving ? -swing * 0.8 : 0;
        let armSwing = 0;
        if (p.act) {
          if (p.act.kind === 'dig') {
            armSwing = Math.sin(now * 0.02) * 1.1 - 0.5;
          } else {
            armSwing = Math.sin(now * 0.012) * 1.0 - 0.3;
          }
        }
        rec.avatar.armR.rotation.x = armSwing || armBase;
        rec.avatar.armL.rotation.x = -armBase * 0.9;
      }

      const bob = rec.avatar.animated ? 0 : p.moving ? Math.abs(Math.sin(rec.phase)) * 0.04 : 0;
      rec.avatar.root.position.y = rec.pos.y + bob;
      // In first person the local body must not block the camera.
      rec.avatar.root.setEnabled(!(this.firstPerson && p.id === this.state.youId));

      if (p.boat) {
        rec.avatar.root.rotation.z = Math.sin(now * 0.002 + p.x) * 0.03;
      } else {
        rec.avatar.root.rotation.z = 0;
      }
    }

    for (const [id, rec] of this.avatars) {
      if (seen.has(id)) continue;
      this.disposeAvatar(rec);
      this.avatars.delete(id);
    }

    // Torch of the local player: it lights the ground at night, and the walls
    // only when the feet are inside a dug cave cell. The roof already keeps
    // the sun out through the shadow of the ground above it.
    const you = this.state.you();
    const local = you ? this.avatars.get(you.id) : null;
    let inDug = 0;
    if (local && you && !you.boat) {
      const tx = Math.floor(local.pos.x);
      const ty = Math.floor(local.pos.z);
      const k = layerOfY(local.pos.y + 1e-6);
      if (tx >= 0 && ty >= 0 && tx < this.state.w && ty < this.state.h && k >= 0 && k < LAYER_COUNT) {
        const mask = this.state.dug[ty * this.state.w + tx] ?? 0;
        if (layerDug(mask, k)) inDug = 1;
      }
    }
    this.insideCell += (inDug - this.insideCell) * Math.min(1, dt * 9);
    const ceil = local && inDug ? ceilingAt(this.state, local.pos.x, local.pos.z, local.pos.y) : Infinity;
    if (local) {
      const night = this.nightAt(now);
      const on = night > 0.2 || this.insideCell > 0.15;
      local.avatar.torch.setEnabled(on);
      const flicker = 0.85 + Math.sin(now * 0.013) * 0.08 + Math.sin(now * 0.031) * 0.05;
      this.torchLight.intensity = on ? (night * 3.1 + this.insideCell * 2.4) * flicker : 0;
      const handY = ceil === Infinity ? local.pos.y + 1.9 : Math.min(local.pos.y + 1.9, Math.max(local.pos.y + 0.25, ceil - 0.3));
      this.torchLight.position.set(
        local.pos.x + Math.cos(local.yaw) * 0.2,
        handY,
        local.pos.z + Math.sin(local.yaw) * 0.2,
      );
    } else {
      this.torchLight.intensity = 0;
    }
  }

  private emitDust(x: number, y: number, z: number, count: number): void {
    if (performance.now() - this.dustAt < 90) return;
    this.dustAt = performance.now();
    this.dust.emitter = new Vector3(x, y, z);
    this.dust.manualEmitCount = count;
  }

  private nightAt(now: number): number {
    const hour = dayHour(now);
    const elev = Math.sin(((hour - 6) / 12) * Math.PI);
    return clamp(-elev / 0.45, 0, 1);
  }

  // ---------- structures ----------

  private syncStructures(now: number): void {
    const seen = this.seenStructures;
    seen.clear();
    for (const st of this.state.structures.values()) {
      seen.add(st.id);
      let node = this.structures.get(st.id);
      const y = this.tileY(st.x, st.y);
      if (!node) {
        node = createStructure(this.scene, st.kind, this.mats, undefined, this.structureAssets);
        node.position.set(st.x + 0.5, y, st.y + 0.5);
        for (const m of node.getChildMeshes()) {
          if (m.name !== 'cf-flame' && m.name !== 'cf-core' && m.name !== 'fu-glow') {
            this.shadow.addShadowCaster(m);
          }
        }
        this.structures.set(st.id, node);
        if (st.kind === 'campfire' || st.kind === 'furnace') {
          const base = new Vector3(st.x + 0.5, y + (st.kind === 'campfire' ? 0.32 : 1.5), st.y + 0.5);
          const flame = createFlameSystem(this.scene, this.flameTex, base, st.kind === 'campfire' ? 60 : 34, st.kind === 'campfire' ? 1 : 0.7);
          const smoke = createSmokeSystem(this.scene, this.flameTex, base.add(new Vector3(0, 0.5, 0)));
          this.fires.set(st.id, { pos: node.position.clone(), lit: true, flame, smoke, mouth: null });
          const fireMesh = node.metadata?.fire ?? null;
          if (fireMesh) this.glow.addIncludedOnlyMesh(fireMesh);
          for (const m of node.getChildMeshes()) {
            if (m.name === 'cf-core' || m.name === 'fu-glow') this.glow.addIncludedOnlyMesh(m as Mesh);
          }
          const mouth = node.metadata?.mouth ?? null;
          if (mouth) {
            this.glow.addIncludedOnlyMesh(mouth);
            const fire = this.fires.get(st.id);
            if (fire) fire.mouth = mouth;
          }
        }
      } else {
        if (Math.abs(node.position.x - (st.x + 0.5)) > 1e-3 || Math.abs(node.position.z - (st.y + 0.5)) > 1e-3 || Math.abs(node.position.y - y) > 1e-3) {
          node.position.set(st.x + 0.5, y, st.y + 0.5);
          const fire = this.fires.get(st.id);
          if (fire) {
            fire.pos.copyFrom(node.position);
            const base =
              st.kind === 'campfire'
                ? node.position.add(new Vector3(0, 0.32, 0))
                : node.position.add(new Vector3(0, 1.5, 0));
            if (fire.flame) fire.flame.emitter = base;
            if (fire.smoke) fire.smoke.emitter = base.add(new Vector3(0, 0.5, 0));
          }
        }
      }

      const fire = this.fires.get(st.id);
      if (fire) {
        const lit = st.kind === 'campfire' ? true : !!(st.furnace && st.furnace.input && st.furnace.fuel);
        if (lit !== fire.lit) {
          fire.lit = lit;
          if (lit) {
            fire.flame?.start();
            fire.smoke?.start();
          } else {
            fire.flame?.stop();
            fire.smoke?.stop();
          }
          fire.mouth?.setEnabled(lit);
        }
      }

      if (st.kind === 'campfire') {
        const pulse = 0.85 + Math.sin(now * 0.011 + st.id) * 0.15;
        node.metadata?.fire?.scaling.set(pulse, pulse, pulse);
      }
    }

    for (const [id, node] of this.structures) {
      if (seen.has(id)) continue;
      for (const m of node.getChildMeshes()) {
        this.shadow.removeShadowCaster(m);
        m.dispose();
      }
      node.dispose();
      this.structures.delete(id);
      const fire = this.fires.get(id);
      fire?.flame?.dispose();
      fire?.smoke?.dispose();
      this.fires.delete(id);
    }

    // Pool of warm lights: only the closest three fires light the scene.
    const lit = this.litFires;
    lit.length = 0;
    for (const fire of this.fires.values()) if (fire.lit) lit.push(fire);
    if (lit.length > 1) {
      const origin = this.cam.target;
      lit.sort((a, b) => Vector3.DistanceSquared(a.pos, origin) - Vector3.DistanceSquared(b.pos, origin));
    }
    for (let i = 0; i < this.fireLights.length; i++) {
      const light = this.fireLights[i];
      const f = lit[i];
      if (!f) {
        light.intensity = 0;
        continue;
      }
      const flicker = 0.75 + Math.sin(now * 0.014 + i * 2.1) * 0.16 + Math.sin(now * 0.043 + i) * 0.06;
      light.position.set(f.pos.x, f.pos.y + 0.7, f.pos.z);
      light.intensity = 2.1 * flicker;
    }
  }

  // ---------- hover and ghost ----------

  private updateHoverAndGhost(): void {
    const hover = this.hover;
    // First person selects with the crosshair, so the ring would only cover the view.
    if (hover && !this.firstPerson) {
      const y = this.tileY(hover.x, hover.y);
      this.highlight.position.set(hover.x + 0.5, y + 0.08, hover.y + 0.5);
      this.hoverTile.position.set(hover.x + 0.5, y + 0.04, hover.y + 0.5);
      this.highlight.setEnabled(true);
      this.hoverTile.setEnabled(true);
    } else {
      this.highlight.setEnabled(false);
      this.hoverTile.setEnabled(false);
    }

    const g = this.ghost;
    if (!g) {
      if (this.ghostNode) {
        this.ghostNode.dispose();
        this.ghostNode = null;
        this.ghostKind = null;
        this.ghostValid = null;
      }
      return;
    }
    if (!this.ghostNode || this.ghostKind !== g.kind) {
      this.ghostNode?.dispose();
      this.ghostNode = createStructure(this.scene, g.kind, this.mats, 'valid', this.structureAssets);
      this.ghostKind = g.kind;
      this.ghostValid = null;
    }
    if (this.ghostValid !== g.valid) {
      this.ghostValid = g.valid;
      const m = g.valid ? this.mats.ghostOk : this.mats.ghostBad;
      this.ghostNode.getChildMeshes().forEach((mesh) => applyGhost(mesh as Mesh, m, this.scene));
    }
    this.ghostNode.position.set(g.x + 0.5, this.tileY(g.x, g.y), g.y + 0.5);
  }

  // ---------- tree falls ----------

  private updateFalls(now: number): void {
    for (const cut of this.state.treeCuts) {
      if (this.cutSeen.has(cut.id)) continue;
      this.cutSeen.add(cut.id);
      const record = this.treeParts.get(cut.id);
      if (!record) continue;
      const a = hashTile(cut.x, cut.y, 91) * Math.PI * 2;
      this.falls.push({
        parts: record.parts,
        at: cut.at,
        axis: new Vector3(Math.cos(a), 0, Math.sin(a)),
        pivot: new Vector3(cut.x + 0.5, record.y, cut.y + 0.5),
      });
      this.decoHoldUntil = cut.at + 1000;
      this.treeParts.delete(cut.id);
    }

    if (!this.falls.length) return;
    const keep: FallRecord[] = [];
    for (const fall of this.falls) {
      const t = (now - fall.at) / 620;
      if (t >= 1) {
        const gone = Matrix.Scaling(0.0001, 0.0001, 0.0001).multiply(Matrix.Translation(0, -300, 0));
        for (const part of fall.parts) part.mesh.thinInstanceSetMatrixAt(part.index, gone, true);
        continue;
      }
      const ease = t * t * (3 - 2 * t);
      const rot = Matrix.RotationAxis(fall.axis, ease * 1.45);
      const toPivot = Matrix.Translation(-fall.pivot.x, -fall.pivot.y, -fall.pivot.z);
      const fromPivot = Matrix.Translation(fall.pivot.x, fall.pivot.y, fall.pivot.z);
      for (const part of fall.parts) {
        const m = part.base.multiply(toPivot).multiply(rot).multiply(fromPivot);
        part.mesh.thinInstanceSetMatrixAt(part.index, m, true);
      }
      keep.push(fall);
    }
    this.falls = keep;
  }

  // ---------- camera, light, water ----------

  private updateCamera(dt: number): void {
    const you = this.state.you();
    const local = you ? this.avatars.get(you.id) : undefined;
    const px = local ? local.pos.x : you?.x ?? 0;
    const pz = local ? local.pos.z : you?.y ?? 0;
    const baseY = local ? local.pos.y : you ? this.floorY(you.x, you.y, you.alt, you.boat) : 0;

    if (this.firstPerson) {
      this.cam.fov = clamp(0.86 / clamp(this.camera.zoom, 0.7, 1.9), 0.45, 1.15);
      if (you) {
        // The player body is 1.8 m tall: its eyes sit near 1.65 m. A cave cell
        // is 2.24 m high, so the body stands upright; the cap still keeps the
        // eyes under any lower ceiling.
        const ceil = ceilingAt(this.state, px, pz, baseY);
        const eyeH = ceil === Infinity ? 1.65 : Math.min(1.65, Math.max(0.25, ceil - baseY - 0.15));
        const eye = baseY + eyeH;
        const sinB = Math.sin(this.cam.beta);
        const cosB = Math.cos(this.cam.beta);
        const fx = -Math.cos(this.cam.alpha) * sinB;
        const fy = -cosB;
        const fz = -Math.sin(this.cam.alpha) * sinB;
        this.cam.radius = 10;
        this.cam.target.set(px + fx * 10, eye + fy * 10, pz + fz * 10);
      }
      return;
    }
    const zoomTarget = clamp(this.camera.zoom, 0.7, 1.9);
    const radius = clamp(this.radiusBase / zoomTarget, 10, 90);
    this.cam.radius += (radius - this.cam.radius) * Math.min(1, dt * 8);
    let diff = this.alphaTarget - this.cam.alpha;
    while (diff > Math.PI) diff -= Math.PI * 2;
    while (diff < -Math.PI) diff += Math.PI * 2;
    this.cam.alpha += diff * Math.min(1, dt * 7);

    if (you && !this.detached) {
      this.focusTarget.set(px, baseY + 0.9, pz);
    }
    const k = Math.min(1, dt * 8);
    this.cam.target.x += (this.focusTarget.x - this.cam.target.x) * k;
    this.cam.target.y += (this.focusTarget.y - this.cam.target.y) * k;
    this.cam.target.z += (this.focusTarget.z - this.cam.target.z) * k;
  }

  private updateDaylight(now: number): void {
    const hour = dayHour(now);
    const ang = ((hour - 6) / 12) * Math.PI;
    const elev = Math.sin(ang);
    const night = clamp(-elev / 0.45, 0, 1);
    const gold = clamp(1 - Math.abs(elev) / 0.5, 0, 1);
    const dayF = 1 - night;
    const sunUp = clamp(elev * 3, 0, 1);
    const d = this.day;

    d.sunDir.set(Math.cos(ang) * 0.85, Math.max(-0.35, elev), 0.45).normalize();
    lerpColor(d.zenith, C_NIGHT_ZENITH, C_DAY_ZENITH, dayF);
    lerpColor(d.horizon, C_NIGHT_HORIZON, C_DAY_HORIZON, dayF);
    lerpColor(d.warmHorizon, d.horizon, C_DUSK_HORIZON, gold * (1 - night) * 0.9);
    lerpColor(d.ground, C_NIGHT_GROUND, C_DAY_GROUND, dayF);
    lerpColor(d.sunCol, C_NIGHT_SUN, C_DAY_SUN, 1 - gold);
    scaleColor(d.fogA, d.horizon, 0.55);
    scaleColor(d.fogB, d.warmHorizon, 0.92);
    lerpColor(d.fog, d.fogA, d.fogB, 0.6);

    const clear = this.scene.clearColor;
    clear.r = d.fog.r;
    clear.g = d.fog.g;
    clear.b = d.fog.b;
    clear.a = 1;
    this.scene.fogColor = d.fog;
    this.scene.fogDensity = 0.0032 + night * 0.0016;
    lerpColor(d.ambient, C_NIGHT_AMBIENT, C_DAY_AMBIENT, dayF);
    this.scene.ambientColor = d.ambient;

    this.sun.direction.set(-d.sunDir.x, -d.sunDir.y, -d.sunDir.z);
    this.sun.position.set(
      this.cam.target.x + d.sunDir.x * 70,
      this.cam.target.y + d.sunDir.y * 70,
      this.cam.target.z + d.sunDir.z * 70,
    );
    this.sun.intensity = sunUp * 1.65;
    this.sun.diffuse = d.sunCol;
    this.sun.specular = d.sunCol;
    this.moon.direction.copyFrom(d.sunDir);
    this.moon.intensity = night * 0.35;
    this.hemi.intensity = 0.16 + dayF * 0.28;
    lerpColor(d.hemi, C_NIGHT_HEMI, C_DAY_HEMI, dayF);
    this.hemi.diffuse = d.hemi;
    scaleColor(d.hemiGround, d.ground, 0.45);
    this.hemi.groundColor = d.hemiGround;
    this.glow.intensity = 0.5 + night * 0.55;

    d.vZenith.set(d.zenith.r, d.zenith.g, d.zenith.b);
    d.vHorizon.set(d.warmHorizon.r, d.warmHorizon.g, d.warmHorizon.b);
    d.vGround.set(d.ground.r, d.ground.g, d.ground.b);
    d.vSunDir.set(d.sunDir.x, d.sunDir.y, d.sunDir.z);
    d.vSunColor.set(d.sunCol.r, d.sunCol.g, d.sunCol.b);
    d.vFog.set(d.fog.r, d.fog.g, d.fog.b);
    this.skyMat.setVector3('uZenith', d.vZenith);
    this.skyMat.setVector3('uHorizon', d.vHorizon);
    this.skyMat.setVector3('uGround', d.vGround);
    this.skyMat.setVector3('uSunDir', d.vSunDir);
    this.skyMat.setVector3('uSunColor', d.vSunColor);
    this.skyMat.setFloat('uNight', night);
    this.skyMat.setFloat('uTime', now * 0.001);

    if (this.water && this.depthTex) {
      this.waterMat.setMatrix('world', this.water.getWorldMatrix());
      this.waterMat.setMatrix('viewProjection', this.scene.getTransformMatrix());
      this.waterMat.setFloat('uTime', now * 0.001);
      this.waterMat.setVector3('uCamPos', this.cam.position);
      this.waterMat.setVector3('uSunDir', d.vSunDir);
      this.waterMat.setVector3('uSunColor', d.vSunColor);
      this.waterMat.setFloat('uSunUp', sunUp);
      this.waterMat.setVector3('uHorizon', d.vHorizon);
      this.waterMat.setVector3('uFogColor', d.vFog);
      this.waterMat.setFloat('uFogDensity', this.scene.fogDensity);
      d.mapSize.set(this.state.w, this.state.h);
      this.waterMat.setVector2('uMapSize', d.mapSize);
      this.waterMat.setTexture('uDepth', this.depthTex);
    }
    if (this.caveWaterMesh) {
      this.caveWaterMat.setMatrix('world', Matrix.Identity());
      this.caveWaterMat.setMatrix('viewProjection', this.scene.getTransformMatrix());
      this.caveWaterMat.setFloat('uTime', now * 0.001);
      this.caveWaterMat.setVector3('uCamPos', this.cam.position);
      this.caveWaterMat.setVector3('uSunDir', d.vSunDir);
      this.caveWaterMat.setVector3('uSunColor', d.vSunColor);
      this.caveWaterMat.setFloat('uSunUp', sunUp);
      this.caveWaterMat.setVector3('uHorizon', d.vHorizon);
      this.caveWaterMat.setVector3('uFogColor', d.vFog);
      this.caveWaterMat.setFloat('uFogDensity', this.scene.fogDensity);
      this.caveWaterMat.setVector3('uTorchPos', this.torchLight.position);
      this.caveWaterMat.setFloat('uTorchPower', Math.min(1.6, this.torchLight.intensity / 3));
    }
  }
}
