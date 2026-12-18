/**
 * Human3D renderer. The server stays the same as the 2D game; this file turns
 * its tile world into a 3D scene: smooth voxel terrain with dug holes, animated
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
  TERRAIN_RENDER_RADIUS,
  TERRAIN_RENDER_RADIUS_MAX,
  TERRAIN_RENDER_RADIUS_MIN,
  TICK_MS,
  WATER_LEVEL,
} from '../shared/constants.ts';
import { groundY } from '../shared/terrain.ts';
import { meshChunk } from '../shared/mesher.ts';
import { CHUNK, M_TOP, VOX, Y0, Y1, Volume, type ChunkRange } from '../shared/voxel.ts';
import {
  TILE_FOREST,
  TILE_GRASS,
  TILE_HILL,
  TILE_SAND,
  TILE_WATER,
  type NodeInfo,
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

const WATER_SURFACE = WATER_LEVEL;
/** Local storage key of the drawn terrain radius, in metres. */
const RADIUS_KEY = 'colonia.radius';
/** Torch light: orange at night outside, warm white in caves so ores keep their colour. */
const TORCH_NIGHT_COLOR = Color3.FromHexString('#ffb35c');
const TORCH_CAVE_COLOR = Color3.FromHexString('#ffd0a0');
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
/** Grass patches are drawn only this far from the focus, in tiles. */
const GRASS_DRAW_RADIUS = 32;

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

/** Drawn terrain radius from `?radius=` (or `?raio=`) or the saved setting. */
function savedRenderRadius(): number {
  try {
    const params = new URLSearchParams(location.search);
    const raw = params.get('radius') ?? params.get('raio') ?? localStorage.getItem(RADIUS_KEY);
    if (raw !== null && raw !== '') {
      const n = Number(raw);
      if (Number.isFinite(n)) {
        return clamp(Math.round(n), TERRAIN_RENDER_RADIUS_MIN, TERRAIN_RENDER_RADIUS_MAX);
      }
    }
  } catch {
    /* URL or storage unavailable: use the default */
  }
  return TERRAIN_RENDER_RADIUS;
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
  // The ocean plane only exists over sea tiles: dry land keeps its own air.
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

  /** Smooth voxel volume of the current room and its chunk meshes. */
  private vol: Volume | null = null;
  private voxChunks = new Map<number, Mesh>();
  private voxEmpty = new Set<number>();
  private voxKey = '';
  private voxApplied = 0;
  /** Radius in metres of the terrain chunks drawn around the player. */
  private renderRadius = TERRAIN_RENDER_RADIUS;
  private readonly voxFocus = new Vector3(NaN, NaN, NaN);
  private voxDirty = true;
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
  private water: Mesh | null = null;
  private waterMat!: ShaderMaterial;
  private waterSize = { w: 0, h: 0 };
  private depthTex: Texture | null = null;
  private lastDepthAt = 0;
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

  private alphaTarget = Math.PI / 2;
  private focusTarget = new Vector3(48, 2, 48);
  private readonly radiusBase = 30;
  /** 0 on open ground, 1 under an earth roof (cave or tunnel): lights the torch. */
  private underRoof = 0;

  constructor(canvas: HTMLCanvasElement, state: ClientState) {
    this.canvas = canvas;
    this.state = state;
    this.renderRadius = savedRenderRadius();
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
    this.setupAux();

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
    if (models.grass) {
      this.deco.grass = models.grass;
      // The grass blades are single-sided sheets drawn from both sides.
      if (models.grass.material instanceof StandardMaterial) {
        models.grass.material.twoSidedLighting = true;
      }
    }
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
      this.deco.grass,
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
    this.torchLight.diffuse = TORCH_NIGHT_COLOR.clone();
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

  // ---------- public API used by the game ----------

  /** Ground height in scene units. The server uses the same shared math. */
  private groundAt(x: number, y: number): number {
    return groundY(this.state.heights, this.state.w, this.state.h, x, y);
  }

  private tileY(tx: number, ty: number): number {
    const w = this.state.w;
    const h = this.state.h;
    if (tx < 0 || ty < 0 || tx >= w || ty >= h) return WATER_SURFACE;
    if (this.vol) {
      const hit = this.vol.rayCast(tx + 0.5, Y1 - 0.25, ty + 0.5, 0, -1, 0, Y1 - Y0 + 1);
      if (hit) return hit.y;
    }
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

  /** Radius in metres of the terrain drawn around the player. */
  getTerrainRadius(): number {
    return this.renderRadius;
  }

  /** Changes the drawn terrain radius at runtime and saves it in this browser. */
  setTerrainRadius(metres: number): void {
    const next = clamp(Math.round(metres), TERRAIN_RENDER_RADIUS_MIN, TERRAIN_RENDER_RADIUS_MAX);
    if (next === this.renderRadius) return;
    this.renderRadius = next;
    try {
      localStorage.setItem(RADIUS_KEY, String(next));
    } catch {
      /* storage unavailable */
    }
    this.voxDirty = true;
    this.decoKey = '';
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

  /** Voxel surface under the feet: the boat deck, or the ground below `alt`. */
  private floorY(x: number, z: number, alt: number, boat: boolean): number {
    if (boat) return BOAT_Y;
    if (!this.vol) return alt;
    const hit = this.vol.rayCast(x, alt + 0.3, z, 0, -1, 0, 3);
    return hit ? hit.y : alt;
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

  private pickAt(sx: number, sy: number): { x: number; y: number } | null {
    const ray = this.scene.createPickingRay(sx, sy, Matrix.Identity(), this.cam);
    const info = this.scene.pickWithRay(ray, (m) => m.isPickable && m.isVisible && m.isEnabled());
    let tile: { x: number; y: number } | null = null;
    if (info?.hit) {
      const mesh = info.pickedMesh;
      const idx = info.thinInstanceIndex;
      const tiles = mesh ? this.pickTiles.get(mesh as Mesh) : undefined;
      if (mesh && tiles && idx >= 0 && tiles[idx]) {
        tile = { x: tiles[idx].x, y: tiles[idx].y };
      }
      if (!tile && info.pickedPoint && mesh?.metadata?.ground) {
        tile = { x: Math.floor(info.pickedPoint.x), y: Math.floor(info.pickedPoint.z) };
      }
    }
    if (!tile) {
      const d = ray.intersectsPlane(Plane.FromPositionAndNormal(new Vector3(0, WATER_SURFACE, 0), Vector3.Up()));
      if (d !== null && d > 0) {
        const point = ray.origin.add(ray.direction.scale(d));
        tile = { x: Math.floor(point.x), y: Math.floor(point.z) };
      }
    }
    return tile;
  }

  screenToTile(sx: number, sy: number): { x: number; y: number } {
    return this.pickAt(sx, sy) ?? { x: 0, y: 0 };
  }

  /** Tile and resource under the pointer, from one ray pick. */
  pickTileAndNode(sx: number, sy: number): { tile: { x: number; y: number }; node: NodeInfo | null } | null {
    const tile = this.pickAt(sx, sy);
    if (!tile) return null;
    return { tile, node: this.state.nodeAt(tile.x, tile.y) ?? null };
  }

  /** Tile under the crosshair, or null when the player looks at the sky. */
  centerTile(): { x: number; y: number } | null {
    return this.pickAt(this.canvas.clientWidth / 2, this.canvas.clientHeight / 2);
  }

  pickTree(sx: number, sy: number): NodeInfo | null {
    const tile = this.pickAt(sx, sy);
    if (!tile) return null;
    const node = this.state.nodeAt(tile.x, tile.y);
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

    this.ensureVoxel(now);
    // A cut tree must start its fall before the decoration rebuild removes it.
    this.updateFalls(now);
    this.ensureDecorations(now);
    this.updateCamera(dt);
    this.syncPlayers(dt, now);
    this.syncStructures(now);
    this.updateDaylight(now);
    this.updateHoverAndGhost();
    this.scene.render();
  }

  /**
   * Smooth voxel terrain: builds the volume from the room world and meshes
   * only the chunks inside the configured radius around the player.
   */
  private ensureVoxel(now: number): void {
    const s = this.state;
    if (!s.w || !s.h || !s.heights.length) return;
    const key = `${s.seed}:${s.w}x${s.h}:${s.ox},${s.oy}`;
    if (key !== this.voxKey) {
      this.voxKey = key;
      this.disposeVoxel();
      this.vol = new Volume(s.heights, s.tiles, s.w, s.h, s.seed);
      for (const e of s.voxelEdits) this.applyVoxelEdit(e, false);
      this.voxApplied = s.voxelEdits.length;
      this.ensureWater();
      if (now - this.lastDepthAt > 180) {
        this.lastDepthAt = now;
        this.buildCoastTexture();
      }
    }
    if (this.vol && s.voxelEdits.length > this.voxApplied) {
      for (let i = this.voxApplied; i < s.voxelEdits.length; i++) {
        this.applyVoxelEdit(s.voxelEdits[i], true);
      }
      this.voxApplied = s.voxelEdits.length;
    }
    if (this.vol) this.updateVoxChunks();
  }

  private disposeVoxel(): void {
    for (const mesh of this.voxChunks.values()) {
      this.shadow.removeShadowCaster(mesh);
      mesh.dispose();
    }
    this.voxChunks.clear();
    this.voxEmpty.clear();
    this.vol = null;
    this.voxFocus.set(NaN, NaN, NaN);
    this.voxDirty = true;
  }

  private applyVoxelEdit(
    e: { kind: 'dig' | 'fill' | 'level'; x: number; y: number; z: number; r: number },
    remesh: boolean,
  ): void {
    if (!this.vol) return;
    const r =
      e.kind === 'fill'
        ? this.vol.fillSphere(e.x, e.y, e.z, e.r)
        : e.kind === 'level'
          ? this.vol.levelArea(e.x, e.y, e.z, e.r)
          : this.vol.carveSphere(e.x, e.y, e.z, e.r);
    if (remesh) this.remeshVoxRange(r);
  }

  private remeshVoxRange(r: ChunkRange): void {
    for (let cy = r.cy0; cy <= r.cy1; cy++) {
      for (let cz = r.cz0; cz <= r.cz1; cz++) {
        for (let cx = r.cx0; cx <= r.cx1; cx++) {
          const idx = cx + (this.vol?.ncx ?? 1) * (cz + (this.vol?.ncz ?? 1) * cy);
          this.voxEmpty.delete(idx);
          if (this.voxChunks.has(idx)) this.rebuildVoxChunk(cx, cy, cz);
        }
      }
    }
    this.voxDirty = true;
  }

  /** Updates the meshes around the player: builds chunks inside the radius and drops the rest. */
  private updateVoxChunks(): void {
    const vol = this.vol;
    if (!vol) return;
    const you = this.state.you();
    const fx = you ? you.x : this.cam.target.x;
    const fy = you ? you.alt + 0.9 : this.cam.target.y;
    const fz = you ? you.y : this.cam.target.z;
    if (
      !this.voxDirty &&
      Number.isFinite(this.voxFocus.x) &&
      Math.hypot(fx - this.voxFocus.x, fy - this.voxFocus.y, fz - this.voxFocus.z) <= 1.5
    ) {
      return;
    }
    this.voxDirty = false;
    this.voxFocus.set(fx, fy, fz);
    const cw = CHUNK * VOX;
    const radius = this.renderRadius;
    const r2 = radius * radius;
    const want = new Set<number>();
    const candidates = vol.chunkCandidates;
    for (let n = 0; n < candidates.length; n++) {
      const idx = candidates[n];
      if (this.voxChunks.has(idx) || this.voxEmpty.has(idx)) {
        // An active chunk must stay wanted even when it has no geometry now.
        if (this.voxChunks.has(idx)) {
          const cx = idx % vol.ncx;
          const rest = (idx - cx) / vol.ncx;
          const cz = rest % vol.ncz;
          const cy = (rest - cz) / vol.ncz;
          const x0 = cx * cw;
          const y0 = Y0 + cy * cw;
          const z0 = cz * cw;
          const dx = fx < x0 ? x0 - fx : fx > x0 + cw ? fx - (x0 + cw) : 0;
          const dy = fy < y0 ? y0 - fy : fy > y0 + cw ? fy - (y0 + cw) : 0;
          const dz = fz < z0 ? z0 - fz : fz > z0 + cw ? fz - (z0 + cw) : 0;
          if (dx * dx + dy * dy + dz * dz <= r2) want.add(idx);
        }
        continue;
      }
      const cx = idx % vol.ncx;
      const rest = (idx - cx) / vol.ncx;
      const cz = rest % vol.ncz;
      const cy = (rest - cz) / vol.ncz;
      const x0 = cx * cw;
      const y0 = Y0 + cy * cw;
      const z0 = cz * cw;
      const dx = fx < x0 ? x0 - fx : fx > x0 + cw ? fx - (x0 + cw) : 0;
      const dy = fy < y0 ? y0 - fy : fy > y0 + cw ? fy - (y0 + cw) : 0;
      const dz = fz < z0 ? z0 - fz : fz > z0 + cw ? fz - (z0 + cw) : 0;
      if (dx * dx + dy * dy + dz * dz > r2) continue;
      want.add(idx);
      this.rebuildVoxChunk(cx, cy, cz);
    }
    for (const idx of [...this.voxChunks.keys()]) {
      if (want.has(idx)) continue;
      const mesh = this.voxChunks.get(idx);
      if (!mesh) continue;
      this.shadow.removeShadowCaster(mesh);
      mesh.dispose();
      this.voxChunks.delete(idx);
    }
  }

  private rebuildVoxChunk(cx: number, cy: number, cz: number): void {
    const vol = this.vol;
    if (!vol) return;
    const idx = cx + vol.ncx * (cz + vol.ncz * cy);
    if (this.voxEmpty.has(idx)) return;
    const geom = meshChunk(vol, cx, cy, cz);
    let mesh = this.voxChunks.get(idx);
    if (!geom) {
      if (mesh) {
        this.shadow.removeShadowCaster(mesh);
        mesh.dispose();
        this.voxChunks.delete(idx);
      }
      this.voxEmpty.add(idx);
      return;
    }
    this.voxEmpty.delete(idx);
    if (!mesh) {
      mesh = new Mesh(`vox-${idx}`, this.scene);
      mesh.material = this.terrainMat;
      mesh.receiveShadows = true;
      mesh.isPickable = true;
      mesh.metadata = { ground: true };
      this.shadow.addShadowCaster(mesh);
      this.voxChunks.set(idx, mesh);
    }
    const vd = new VertexData();
    vd.positions = geom.positions;
    vd.normals = geom.normals;
    vd.colors = geom.colors;
    vd.indices = geom.indices;
    vd.applyToMesh(mesh, true);
    mesh.hasVertexAlpha = false;
    mesh.refreshBoundingInfo(true);
    mesh.setEnabled(true);
  }

  /** First voxel surface hit along the screen ray (dig and fill aim). */
  aimVoxel(
    sx: number,
    sy: number,
  ): { x: number; y: number; z: number; nx: number; ny: number; nz: number } | null {
    if (!this.vol) return null;
    const ray = this.scene.createPickingRay(sx, sy, Matrix.Identity(), this.cam);
    const dir = ray.direction.normalize();
    const o = ray.origin;
    // The third-person camera sits far from the player, so the ray must reach
    // across the view; the server checks the player's own reach.
    const hit = this.vol.rayCast(o.x, o.y, o.z, dir.x, dir.y, dir.z, 160);
    if (!hit) return null;
    return { x: hit.x, y: hit.y, z: hit.z, nx: hit.nx, ny: hit.ny, nz: hit.nz };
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
      // the ocean plane at the beach.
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
    this.treeReach = Math.min(this.viewTreeReach(), this.renderRadius);
    // The trees follow the view: the key carries the camera pose, so turning or
    // zooming rebuilds the instance list.
    const view = `${bx},${bz}:${Math.round(this.cam.alpha * 12)},${Math.round(this.cam.beta * 12)},${Math.ceil(this.treeReach)}`;
    const key = `${this.state.seed}:${this.state.w}x${this.state.h}:${this.state.nodes.size}:${gone}:${ids}:${this.state.terrainVer}:${this.state.voxelEdits.length}:${view}`;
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
    const inView = (x: number, y: number, z: number, pad = TREE_RADIUS): boolean => {
      for (const p of planes) {
        if (p.normal.x * x + p.normal.y * y + p.normal.z * z + p.d < -pad) return false;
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
      if (Math.abs(y + 1 - this.cam.target.y) > this.renderRadius + 4) continue;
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

    // Grass covers the green topsoil (grass, forest and hill tiles). Two small
    // 3D tufts grow on every tile, with a small offset and rotation, so the grid
    // does not show. The tufts follow the voxel surface and stay only on topsoil
    // that is still green after digging, filling or levelling.
    const grass = this.deco.grass;
    if (grass && this.vol) {
      const vol = this.vol;
      const w = this.state.w;
      const h = this.state.h;
      const tileTypes = this.state.tiles;
      const built = new Set<number>();
      for (const st of this.state.structures.values()) built.add(st.y * w + st.x);
      const grassReach = Math.min(this.treeReach, GRASS_DRAW_RADIUS, this.renderRadius);
      const gr2 = grassReach * grassReach;
      const x0 = Math.max(0, Math.floor(focusX - grassReach));
      const x1 = Math.min(w - 1, Math.floor(focusX + grassReach));
      const z0 = Math.max(0, Math.floor(focusZ - grassReach));
      const z1 = Math.min(h - 1, Math.floor(focusZ + grassReach));
      for (let tz = z0; tz <= z1; tz++) {
        for (let tx = x0; tx <= x1; tx++) {
          const ti = tz * w + tx;
          const kind = tileTypes[ti];
          if (kind !== TILE_GRASS && kind !== TILE_FOREST && kind !== TILE_HILL) continue;
          if (built.has(ti)) continue;
          for (let n = 0; n < 2; n++) {
            const px = tx + 0.16 + hashTile(tx, tz, 83 + n * 19) * 0.68;
            const pz = tz + 0.16 + hashTile(tx, tz, 89 + n * 19) * 0.68;
            const dx = px - focusX;
            const dz = pz - focusZ;
            if (dx * dx + dz * dz > gr2) continue;
            const surf = vol.surfaceAt(px, pz);
            if (!surf || surf.mat !== M_TOP || surf.ny < 0.4) continue;
            if (surf.y < WATER_SURFACE + 0.12) continue;
            if (Math.abs(surf.y - this.cam.target.y) > this.renderRadius + 2) continue;
            if (!inView(px, surf.y + 0.2, pz, 0.8)) continue;
            const yaw = hashTile(tx, tz, 97 + n * 19) * Math.PI * 2;
            // The tuft model is about 0.4 m wide and 0.25–0.42 m tall: this
            // gives 0.25–0.45 m high tufts about 0.32–0.5 m wide.
            const wide = 0.9 + hashTile(tx, tz, 101 + n * 19) * 0.22;
            const tall = 0.95 + hashTile(tx, tz, 103 + n * 19) * 0.13;
            add(
              grass,
              instanceMatrix(px, surf.y - 0.015, pz, yaw, wide, tall, wide),
              { x: tx, y: tz },
            );
          }
        }
      }
    }

    for (const mesh of this.deco.all) {
      const arr = matrices.get(mesh);
      mesh.thinInstanceCount = 0;
      if (arr && arr.length >= 16) {
        mesh.setEnabled(true);
        mesh.thinInstanceSetBuffer('matrix', new Float32Array(arr), 16, true);
        mesh.thinInstanceRefreshBoundingInfo(false);
        // Grass is not pickable: clicks pass through to the ground or the
        // tree behind it.
        const pickable = mesh !== this.deco.grass;
        mesh.isPickable = pickable;
        this.pickTiles.set(mesh, pickable ? (tiles.get(mesh) ?? []) : []);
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

      if (rec.avatar.animated) {
        // The clips animate the body: idle, walk and run. In the air the body
        // holds the pose it had when it left the ground.
        const surface = this.floorY(rec.pos.x, rec.pos.z, rec.pos.y, p.boat);
        const inAir = p.alt > surface + 0.25;
        rec.avatar.setMotion(p.boat ? 'idle' : inAir ? 'air' : p.moving ? (p.running ? 'run' : 'walk') : 'idle');
      } else if (rec.avatar.legL && rec.avatar.legR && rec.avatar.armL && rec.avatar.armR) {
        const swing = p.moving ? Math.sin(rec.phase) * 0.7 : Math.sin(rec.phase) * 0.04;
        rec.avatar.legL.rotation.x = swing;
        rec.avatar.legR.rotation.x = -swing;

        const armBase = p.moving ? -swing * 0.8 : 0;
        let armSwing = 0;
        if (p.act) armSwing = Math.sin(now * 0.012) * 1.0 - 0.3;
        rec.avatar.armR.rotation.x = armSwing || armBase;
        rec.avatar.armL.rotation.x = -armBase * 0.9;
      }

      const bob = rec.avatar.animated ? 0 : p.moving ? Math.abs(Math.sin(rec.phase)) * 0.04 : 0;
      rec.avatar.root.position.y = rec.pos.y + bob;
      // In first person the local body must not block the camera.
      rec.avatar.root.setEnabled(!(this.firstPerson && p.id === this.state.youId));
      // Other players carry the torch in their hand when it is night outside.
      if (p.id !== this.state.youId) rec.avatar.torch.setEnabled(this.nightAt(now) > 0.2);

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

    // Torch of the local player, in the hand: it is lit whenever the place is
    // dark — at night outside, or inside a cave or tunnel under an earth roof.
    const you = this.state.you();
    const local = you ? this.avatars.get(you.id) : null;
    let underRoofNow = 0;
    let ceil = Infinity;
    if (local && you && !you.boat && this.vol) {
      const px = local.pos.x;
      const pz = local.pos.z;
      if (this.vol.roofed(px, local.pos.y + 1.2, pz, 22) || local.pos.y < this.groundAt(px, pz) - 2.5) {
        underRoofNow = 1;
      }
      const up = this.vol.rayCast(px, local.pos.y + 0.4, pz, 0, 1, 0, 4);
      if (up) ceil = up.y;
    }
    this.underRoof += (underRoofNow - this.underRoof) * Math.min(1, dt * 9);
    if (local) {
      const night = this.nightAt(now);
      const on = night > 0.2 || this.underRoof > 0.15;
      local.avatar.torch.setEnabled(on);
      const flicker = 0.85 + Math.sin(now * 0.013) * 0.08 + Math.sin(now * 0.031) * 0.05;
      // In a cave the torch reaches farther and burns brighter. Outside at
      // night it keeps the old 11 m range so open land stays as dark as before.
      const cave = this.underRoof;
      this.torchLight.range = 11 + cave * 37;
      this.torchLight.intensity = on
        ? Math.max(0.65, night * 3.1 * (1 - cave) + cave * 7.5) * flicker
        : 0;
      Color3.LerpToRef(TORCH_NIGHT_COLOR, TORCH_CAVE_COLOR, cave, this.torchLight.diffuse);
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

  private nightAt(_now: number): number {
    const hour = dayHour();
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
    const baseY = local ? local.pos.y : you ? you.alt : 0;

    if (this.firstPerson) {
      this.cam.fov = clamp(0.86 / clamp(this.camera.zoom, 0.7, 1.9), 0.45, 1.15);
      if (you) {
        // The player body is 1.8 m tall: its eyes sit near 1.65 m. The cap
        // keeps the eyes under any low ceiling.
        let ceil = Infinity;
        if (this.vol) {
          const up = this.vol.rayCast(px, baseY + 0.4, pz, 0, 1, 0, 4);
          if (up) ceil = up.y;
        }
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
    const hour = dayHour();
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
  }
}
