/**
 * 3D assets of Human3D. The environment models come from the CC0 library at
 * 3dvalley.com and are loaded by assets3d.ts; this file keeps the primitive
 * fallbacks, the fire particles, the player and the small props.
 */
import {
  AnimationGroup,
  type Bone,
  type InstantiatedEntries,
  Color3,
  Color4,
  DynamicTexture,
  Matrix,
  Mesh,
  MeshBuilder,
  MultiMaterial,
  ParticleSystem,
  Quaternion,
  Scene,
  Skeleton,
  StandardMaterial,
  Texture,
  TransformNode,
  Vector3,
} from '@babylonjs/core';
import type { AvatarModels, StructureModels } from './assets3d.ts';

const clothCache = new WeakMap<Scene, Map<string, StandardMaterial>>();

function mat(name: string, hex: string, scene: Scene, rough = 0.9): StandardMaterial {
  const m = new StandardMaterial(name, scene);
  m.diffuseColor = Color3.FromHexString(hex);
  m.specularColor = new Color3(0.05, 0.05, 0.05);
  m.specularPower = Math.max(2, 120 * (1 - rough));
  // The fill light comes from the sky, not from a flat ambient term: a flat
  // term would wash the sun shadows away.
  m.ambientColor = Color3.Black();
  // Hemisphere + sun + moon + torch + three fire lights: bind them all.
  m.maxSimultaneousLights = 8;
  return m;
}

/** A bright, unlit color: fire, furnace mouth, torches. */
function glowMat(name: string, hex: string, scene: Scene): StandardMaterial {
  const m = new StandardMaterial(name, scene);
  m.diffuseColor = Color3.Black();
  m.specularColor = Color3.Black();
  m.emissiveColor = Color3.FromHexString(hex);
  m.disableLighting = true;
  return m;
}

export function clothMaterial(scene: Scene, color: string): StandardMaterial {
  let cache = clothCache.get(scene);
  if (!cache) {
    cache = new Map();
    clothCache.set(scene, cache);
  }
  const key = color.toUpperCase();
  let m = cache.get(key);
  if (!m) {
    m = mat(`cloth-${key}`, color, scene, 0.95);
    cache.set(key, m);
  }
  return m;
}

export interface GameMats {
  trunk: StandardMaterial;
  pine: StandardMaterial;
  oak: StandardMaterial;
  palm: StandardMaterial;
  rock: StandardMaterial;
  coal: StandardMaterial;
  copper: StandardMaterial;
  iron: StandardMaterial;
  sticks: StandardMaterial;
  fiber: StandardMaterial;
  clay: StandardMaterial;
  stump: StandardMaterial;
  stone: StandardMaterial;
  stoneDark: StandardMaterial;
  wood: StandardMaterial;
  plank: StandardMaterial;
  plankDark: StandardMaterial;
  metal: StandardMaterial;
  brass: StandardMaterial;
  fire: StandardMaterial;
  fireCore: StandardMaterial;
  ash: StandardMaterial;
  skin: StandardMaterial;
  trousers: StandardMaterial;
  hair: StandardMaterial;
  ghostOk: StandardMaterial;
  ghostBad: StandardMaterial;
}

export function createMaterials(scene: Scene): GameMats {
  const ghostOk = new StandardMaterial('ghost-ok', scene);
  ghostOk.emissiveColor = Color3.FromHexString('#8fe08a');
  ghostOk.diffuseColor = Color3.Black();
  ghostOk.disableLighting = true;
  ghostOk.alpha = 0.5;
  ghostOk.backFaceCulling = false;

  const ghostBad = new StandardMaterial('ghost-bad', scene);
  ghostBad.emissiveColor = Color3.FromHexString('#e88a7a');
  ghostBad.diffuseColor = Color3.Black();
  ghostBad.disableLighting = true;
  ghostBad.alpha = 0.5;
  ghostBad.backFaceCulling = false;

  return {
    trunk: mat('bark', '#6f4c30', scene),
    pine: mat('pine', '#2a5030', scene),
    oak: mat('oak', '#406b31', scene),
    palm: mat('palm', '#4f7a33', scene),
    rock: mat('rock', '#8d8c84', scene, 0.8),
    coal: mat('coal', '#3c3c40', scene, 0.7),
    copper: mat('copper-rock', '#5f8f7e', scene, 0.75),
    iron: mat('iron-rock', '#8f6b4c', scene, 0.75),
    sticks: mat('sticks', '#7c5734', scene),
    fiber: mat('fiber', '#8a9d4e', scene),
    clay: mat('clay', '#a9765a', scene),
    stump: mat('stump', '#7a5533', scene),
    stone: mat('stone', '#8f8d84', scene, 0.85),
    stoneDark: mat('stone-dark', '#6c6a63', scene, 0.85),
    wood: mat('wood', '#8a6234', scene),
    plank: mat('plank', '#b98f5c', scene),
    plankDark: mat('plank-dark', '#8f6a41', scene),
    metal: mat('metal', '#5a5f66', scene, 0.35),
    brass: mat('brass', '#c1743f', scene, 0.4),
    fire: glowMat('fire', '#ff7a2a', scene),
    fireCore: glowMat('fire-core', '#ffd060', scene),
    ash: mat('ash', '#4a4742', scene),
    skin: mat('skin', '#e3b58e', scene, 0.95),
    trousers: mat('trousers', '#4a4238', scene, 0.95),
    hair: mat('hair', '#3a2a1d', scene, 0.95),
    ghostOk,
    ghostBad,
  };
}

// ---------- helpers ----------

/** Moves the geometry so the pivot sits at the bottom of the shape. */
function lift(mesh: Mesh, dy: number): Mesh {
  mesh.bakeTransformIntoVertices(Matrix.Translation(0, dy, 0));
  return mesh;
}

function box(name: string, w: number, h: number, d: number, scene: Scene): Mesh {
  return MeshBuilder.CreateBox(name, { width: w, height: h, depth: d }, scene);
}

function cylinder(
  name: string,
  height: number,
  dTop: number,
  dBottom: number,
  scene: Scene,
  tess = 10,
): Mesh {
  return MeshBuilder.CreateCylinder(
    name,
    { height, diameterTop: dTop, diameterBottom: dBottom, tessellation: tess, subdivisions: 1 },
    scene,
  );
}

function sphere(name: string, diameter: number, scene: Scene, segments = 10): Mesh {
  return MeshBuilder.CreateSphere(name, { diameter, segments }, scene);
}

/** Bakes the local transform into the vertices, then merges the parts. */
function mergeParts(parts: Mesh[], name: string): Mesh {
  for (const p of parts) p.bakeCurrentTransformIntoVertices();
  const merged = Mesh.MergeMeshes(parts, true, true, undefined, false, false);
  if (!merged) throw new Error(`could not merge ${name}`);
  merged.name = name;
  return merged;
}

// ---------- resources ----------

export interface DecoAssets {
  trunk: Mesh;
  pineLeaf: Mesh;
  oakLeaf: Mesh;
  frond: Mesh;
  coconut: Mesh;
  /** Single-mesh models loaded from 3D Valley, when available. */
  pineTree?: Mesh;
  oakTree?: Mesh;
  palmTree?: Mesh;
  stone: Mesh;
  coal: Mesh;
  copper: Mesh;
  iron: Mesh;
  sticks: Mesh;
  fiber: Mesh;
  clay: Mesh;
  stump: Mesh;
  all: Mesh[];
}

export function createDecoAssets(scene: Scene, mats: GameMats): DecoAssets {
  const trunk = lift(cylinder('deco-trunk', 1, 0.2, 0.34, scene, 7), 0.5);
  trunk.material = mats.trunk;

  const pineLeaf = lift(cylinder('deco-pine', 1, 0, 1, scene, 8), 0.5);
  pineLeaf.material = mats.pine;
  pineLeaf.convertToFlatShadedMesh();

  const oakLeaf = sphere('deco-oak', 1, scene, 8);
  oakLeaf.material = mats.oak;

  // A palm leaf: a flattened cone that is wide at the trunk and pointed at the tip.
  const frond = cylinder('deco-frond', 1, 0.02, 0.42, scene, 4);
  frond.rotation.z = -Math.PI / 2;
  frond.bakeCurrentTransformIntoVertices();
  frond.bakeTransformIntoVertices(Matrix.Translation(0.5, 0, 0));
  frond.bakeTransformIntoVertices(Matrix.Scaling(1, 1, 0.22));
  frond.material = mats.palm;

  const coconut = sphere('deco-coconut', 0.2, scene, 6);
  coconut.material = mats.trunk;

  const rock = MeshBuilder.CreateIcoSphere(
    'deco-rock',
    { radius: 0.45, subdivisions: 1, flat: true },
    scene,
  );
  rock.bakeTransformIntoVertices(Matrix.Translation(0, 0.28, 0));
  rock.material = mats.rock;

  const coal = MeshBuilder.CreateIcoSphere(
    'deco-coal',
    { radius: 0.42, subdivisions: 1, flat: true },
    scene,
  );
  coal.bakeTransformIntoVertices(Matrix.Translation(0, 0.26, 0));
  coal.material = mats.coal;

  const copper = MeshBuilder.CreateIcoSphere(
    'deco-copper',
    { radius: 0.44, subdivisions: 1, flat: true },
    scene,
  );
  copper.bakeTransformIntoVertices(Matrix.Translation(0, 0.27, 0));
  copper.material = mats.copper;

  const iron = MeshBuilder.CreateIcoSphere(
    'deco-iron',
    { radius: 0.44, subdivisions: 1, flat: true },
    scene,
  );
  iron.bakeTransformIntoVertices(Matrix.Translation(0, 0.27, 0));
  iron.material = mats.iron;

  const stickParts: Mesh[] = [];
  for (let i = 0; i < 3; i++) {
    const s = cylinder(`stick-${i}`, 0.8, 0.05, 0.05, scene, 5);
    s.rotation.z = Math.PI / 2;
    s.rotation.y = i * 0.9;
    s.position.y = 0.06 + i * 0.02;
    s.position.x = Math.cos(i * 2.1) * 0.08;
    s.position.z = Math.sin(i * 2.1) * 0.08;
    stickParts.push(s);
  }
  const sticks = mergeParts(stickParts, 'deco-sticks');
  sticks.material = mats.sticks;

  const fiberParts: Mesh[] = [];
  for (let i = 0; i < 7; i++) {
    const a = (i / 7) * Math.PI * 2;
    const blade = cylinder(`blade-${i}`, 0.42 + (i % 3) * 0.08, 0, 0.09, scene, 4);
    blade.position.set(Math.cos(a) * 0.1, 0.2, Math.sin(a) * 0.1);
    blade.rotation.z = Math.cos(a) * 0.35;
    blade.rotation.x = Math.sin(a) * 0.35;
    fiberParts.push(blade);
  }
  const fiber = mergeParts(fiberParts, 'deco-fiber');
  fiber.material = mats.fiber;

  const clay = lift(cylinder('deco-clay', 0.09, 0.55, 0.65, scene, 8), 0.05);
  clay.material = mats.clay;

  const stump = lift(cylinder('deco-stump', 0.3, 0.34, 0.4, scene, 7), 0.15);
  stump.material = mats.stump;

  const all = [trunk, pineLeaf, oakLeaf, frond, coconut, rock, coal, copper, iron, sticks, fiber, clay, stump];
  for (const m of all) {
    m.isPickable = false;
    m.receiveShadows = true;
    m.thinInstanceEnablePicking = true;
    m.alwaysSelectAsActiveMesh = false;
  }
  return { trunk, pineLeaf, oakLeaf, frond, coconut, stone: rock, coal, copper, iron, sticks, fiber, clay, stump, all };
}

// ---------- fire ----------

export function createFlameTexture(scene: Scene): Texture {
  const tex = new DynamicTexture('flame-tex', { width: 64, height: 64 }, scene, false);
  const ctx = tex.getContext() as CanvasRenderingContext2D;
  const g = ctx.createRadialGradient(32, 32, 1, 32, 32, 31);
  g.addColorStop(0, 'rgba(255,255,235,1)');
  g.addColorStop(0.25, 'rgba(255,214,110,0.95)');
  g.addColorStop(0.6, 'rgba(255,130,40,0.45)');
  g.addColorStop(1, 'rgba(255,90,20,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 64, 64);
  tex.update(false);
  tex.hasAlpha = true;
  return tex;
}

export function createFlameSystem(
  scene: Scene,
  tex: Texture,
  emitter: Vector3,
  capacity = 60,
  power = 1,
): ParticleSystem {
  const ps = new ParticleSystem('flame', capacity, scene);
  ps.particleTexture = tex;
  ps.emitter = emitter.clone();
  ps.minEmitBox = new Vector3(-0.12, 0, -0.12).scaleInPlace(power);
  ps.maxEmitBox = new Vector3(0.12, 0.05, 0.12).scaleInPlace(power);
  ps.color1 = new Color4(1, 0.82, 0.45, 0.9);
  ps.color2 = new Color4(1, 0.42, 0.12, 0.8);
  ps.colorDead = new Color4(0.3, 0.08, 0.02, 0);
  ps.minSize = 0.12 * power;
  ps.maxSize = 0.36 * power;
  ps.minLifeTime = 0.25;
  ps.maxLifeTime = 0.65;
  ps.emitRate = 34 * power;
  ps.blendMode = ParticleSystem.BLENDMODE_ADD;
  ps.gravity = new Vector3(0, 1.6, 0);
  ps.direction1 = new Vector3(-0.18, 0.7, -0.18);
  ps.direction2 = new Vector3(0.18, 1.35, 0.18);
  ps.minAngularSpeed = -1.5;
  ps.maxAngularSpeed = 1.5;
  ps.updateSpeed = 0.012;
  ps.start();
  return ps;
}

export function createSmokeSystem(
  scene: Scene,
  tex: Texture,
  emitter: Vector3,
): ParticleSystem {
  const ps = new ParticleSystem('smoke', 40, scene);
  ps.particleTexture = tex;
  ps.emitter = emitter.clone();
  ps.minEmitBox = new Vector3(-0.08, 0, -0.08);
  ps.maxEmitBox = new Vector3(0.08, 0.05, 0.08);
  ps.color1 = new Color4(0.42, 0.4, 0.37, 0.34);
  ps.color2 = new Color4(0.32, 0.31, 0.3, 0.24);
  ps.colorDead = new Color4(0.3, 0.3, 0.3, 0);
  ps.minSize = 0.25;
  ps.maxSize = 0.7;
  ps.minLifeTime = 1.6;
  ps.maxLifeTime = 3.2;
  ps.emitRate = 7;
  ps.blendMode = ParticleSystem.BLENDMODE_STANDARD;
  ps.gravity = new Vector3(0.05, 0.45, 0);
  ps.direction1 = new Vector3(-0.1, 0.4, -0.1);
  ps.direction2 = new Vector3(0.1, 0.7, 0.1);
  ps.updateSpeed = 0.008;
  ps.start();
  return ps;
}

// ---------- structures ----------

export interface StructureVisual extends TransformNode {
  metadata: {
    fire?: Mesh;
    mouth?: Mesh;
  } | null;
}

export function applyGhost(mesh: Mesh, ghostMat: StandardMaterial, scene: Scene): void {
  if (mesh.material instanceof MultiMaterial) {
    // Cache one preview material per mesh and colour, so moving the ghost
    // around does not add a new material on every tile.
    const name = `${mesh.name}-ghost-${ghostMat.name}`;
    const found = scene.getMaterialByName(name);
    let material = found instanceof MultiMaterial ? found : null;
    if (!material) {
      material = new MultiMaterial(name, scene);
      for (let i = 0; i < mesh.material.subMaterials.length; i++) {
        material.subMaterials.push(ghostMat);
      }
    }
    mesh.material = material;
  } else {
    mesh.material = ghostMat;
  }
  mesh.receiveShadows = false;
}

/**
 * A building made from one of the loaded 3D Valley models. The primitive
 * version below stays as a fallback for a failed download.
 */
function createAssetStructure(
  scene: Scene,
  kind: string,
  mats: GameMats,
  assets: StructureModels,
  ghost?: 'valid' | 'invalid',
): StructureVisual | null {
  const root = new TransformNode(`structure-${kind}`, scene) as StructureVisual;
  const parts: Mesh[] = [];

  const addPart = (mesh: Mesh | null): Mesh | null => {
    if (!mesh) return null;
    mesh.parent = root;
    mesh.isPickable = false;
    mesh.receiveShadows = true;
    parts.push(mesh);
    return mesh;
  };

  const add = (source: Mesh | undefined, scale: number, rotY = 0, sy = scale): Mesh | null => {
    if (!source) return null;
    const mesh = source.clone(`${kind}-${source.name}`, root, true);
    if (!mesh) return null;
    mesh.setEnabled(true);
    mesh.scaling.set(scale, sy, scale);
    mesh.rotation.y = rotY;
    mesh.position.set(0, 0, 0);
    return addPart(mesh);
  };

  let built = false;
  if (kind === 'campfire' && assets.campfireLogs) {
    built = !!add(assets.campfireLogs, 2.4);
    add(assets.campfireStones, 2.2);
    const ember = addPart(cylinder('cf-ember', 0.1, 0.34, 0.34, scene, 8));
    if (ember) {
      ember.material = mats.ash;
      ember.position.y = 0.18;
    }
    const flame = addPart(cylinder('cf-flame', 0.46, 0, 0.26, scene, 8));
    if (flame) {
      flame.material = mats.fire;
      flame.position.y = 0.5;
    }
    const core = addPart(cylinder('cf-core', 0.3, 0, 0.14, scene, 8));
    if (core) {
      core.material = mats.fireCore;
      core.position.y = 0.41;
    }
    if (built && flame) root.metadata = { fire: flame };
  } else if (kind === 'workbench' && assets.workbench) {
    built = !!add(assets.workbench, 3.8);
  } else if (kind === 'floor' && assets.floor) {
    built = !!add(assets.floor, 1);
  } else if (kind === 'wall' && assets.wall) {
    built = !!add(assets.wall, 1, Math.PI / 2, 1.5);
  } else if (kind === 'chest' && assets.chest) {
    built = !!add(assets.chest, 0.7);
  } else if (kind === 'furnace' && assets.furnace) {
    built = !!add(assets.furnace, 1.1);
    const glow = addPart(box('fu-glow', 0.26, 0.18, 0.04, scene));
    if (glow) {
      glow.material = mats.fireCore;
      glow.position.set(0, 0.5, 0.62);
    }
    if (built && glow) root.metadata = { mouth: glow };
  }

  if (!built) {
    root.dispose();
    return null;
  }

  if (ghost) {
    const ghostMat = ghost === 'valid' ? mats.ghostOk : mats.ghostBad;
    for (const part of parts) applyGhost(part, ghostMat, scene);
  }

  return root;
}

/**
 * One building, in local space: the ground is y = 0 and the tile center is the
 * origin. `ghost` replaces every material with a translucent preview.
 */
export function createStructure(
  scene: Scene,
  kind: string,
  mats: GameMats,
  ghost?: 'valid' | 'invalid',
  assets?: StructureModels,
): StructureVisual {
  if (assets) {
    const assetStructure = createAssetStructure(scene, kind, mats, assets, ghost);
    if (assetStructure) return assetStructure;
  }

  const root = new TransformNode(`structure-${kind}`, scene) as StructureVisual;
  const parts: Mesh[] = [];
  const add = (m: Mesh, material: StandardMaterial): Mesh => {
    m.material = material;
    m.parent = root;
    m.isPickable = false;
    m.receiveShadows = true;
    parts.push(m);
    return m;
  };

  if (kind === 'campfire') {
    for (let i = 0; i < 7; i++) {
      const a = (i / 7) * Math.PI * 2;
      const stone = add(
        MeshBuilder.CreateIcoSphere(`cf-stone-${i}`, { radius: 0.1, subdivisions: 1, flat: true }, scene),
        mats.stoneDark,
      );
      stone.position.set(Math.cos(a) * 0.36, 0.06, Math.sin(a) * 0.36);
      stone.scaling.set(1, 0.8, 1.1);
    }
    for (let i = 0; i < 3; i++) {
      const log = add(cylinder(`cf-log-${i}`, 0.72, 0.075, 0.09, scene, 6), mats.wood);
      log.rotation.z = Math.PI / 2;
      log.rotation.y = (i / 3) * Math.PI;
      log.position.y = 0.14;
    }
    const ember = add(cylinder('cf-ember', 0.1, 0.34, 0.34, scene, 8), mats.ash);
    ember.position.y = 0.08;
    const flame = add(cylinder('cf-flame', 0.46, 0, 0.26, scene, 8), mats.fire);
    flame.position.y = 0.36;
    const core = add(cylinder('cf-core', 0.3, 0, 0.14, scene, 8), mats.fireCore);
    core.position.y = 0.27;
    root.metadata = { fire: flame };
  } else if (kind === 'workbench') {
    const top = add(box('wb-top', 0.94, 0.1, 0.62, scene), mats.plank);
    top.position.y = 0.72;
    for (const [x, z] of [
      [-0.38, -0.24],
      [0.38, -0.24],
      [-0.38, 0.24],
      [0.38, 0.24],
    ]) {
      const leg = add(box('wb-leg', 0.08, 0.7, 0.08, scene), mats.wood);
      leg.position.set(x, 0.35, z);
    }
    const shelf = add(box('wb-shelf', 0.86, 0.05, 0.1, scene), mats.plankDark);
    shelf.position.set(0, 0.34, 0.24);
    const hammer = add(box('wb-hammer', 0.06, 0.28, 0.06, scene), mats.wood);
    hammer.position.set(0.22, 0.9, 0.02);
    hammer.rotation.z = 0.35;
    const head = add(box('wb-head', 0.18, 0.07, 0.07, scene), mats.metal);
    head.position.set(0.28, 1.03, 0.02);
    const saw = add(box('wb-saw', 0.32, 0.02, 0.12, scene), mats.metal);
    saw.position.set(-0.2, 0.79, -0.1);
    saw.rotation.y = 0.3;
  } else if (kind === 'floor') {
    const base = add(box('fl-base', 0.99, 0.08, 0.99, scene), mats.plank);
    base.position.y = 0.06;
    for (let i = 0; i < 4; i++) {
      const line = add(box('fl-line', 0.99, 0.012, 0.02, scene), mats.plankDark);
      line.position.set(0, 0.105, -0.36 + i * 0.24);
    }
  } else if (kind === 'wall') {
    const base = add(box('wall-base', 0.98, 1.45, 0.26, scene), mats.stone);
    base.position.y = 0.75;
    const cap = add(box('wall-cap', 1.02, 0.12, 0.32, scene), mats.stoneDark);
    cap.position.y = 1.52;
    for (let i = 0; i < 3; i++) {
      const seam = add(box('wall-seam', 0.02, 1.25, 0.02, scene), mats.stoneDark);
      seam.position.set(-0.3 + i * 0.3, 0.76, -0.14);
      seam.rotation.z = i === 1 ? 0.02 : -0.02;
    }
  } else if (kind === 'chest') {
    const base = add(box('chest-base', 0.82, 0.44, 0.56, scene), mats.wood);
    base.position.y = 0.25;
    const lid = add(box('chest-lid', 0.86, 0.18, 0.6, scene), mats.plankDark);
    lid.position.y = 0.55;
    const lidTop = add(cylinder('chest-lid-top', 0.86, 0.26, 0.26, scene, 8), mats.plankDark);
    lidTop.rotation.z = Math.PI / 2;
    lidTop.position.y = 0.62;
    lidTop.scaling.z = 0.7;
    for (const x of [-0.27, 0.27]) {
      const band = add(box('chest-band', 0.08, 0.62, 0.61, scene), mats.metal);
      band.position.set(x, 0.34, 0);
    }
    const lock = add(box('chest-lock', 0.14, 0.16, 0.06, scene), mats.brass);
    lock.position.set(0, 0.48, 0.3);
  } else if (kind === 'furnace') {
    const base = add(box('fu-base', 0.86, 1.05, 0.82, scene), mats.stone);
    base.position.y = 0.53;
    const body = add(box('fu-body', 0.7, 0.9, 0.7, scene), mats.stoneDark);
    body.position.set(0, 0.5, -0.08);
    const chimney = add(box('fu-chimney', 0.36, 0.65, 0.36, scene), mats.stone);
    chimney.position.set(0.14, 1.33, -0.16);
    const mouth = add(box('fu-mouth', 0.4, 0.3, 0.06, scene), mats.ash);
    mouth.position.set(-0.08, 0.42, 0.41);
    const frame = add(box('fu-frame', 0.52, 0.42, 0.08, scene), mats.stoneDark);
    frame.position.set(-0.08, 0.42, 0.38);
    frame.scaling.z = 0.6;
    const glow = add(box('fu-glow', 0.26, 0.18, 0.04, scene), mats.fireCore);
    glow.position.set(-0.08, 0.4, 0.44);
    root.metadata = { mouth: glow };
  } else {
    // Unknown kind: a simple marker, so a server update never breaks the scene.
    const base = add(box('misc-base', 0.5, 0.5, 0.5, scene), mats.stone);
    base.position.y = 0.25;
  }

  if (ghost) {
    const ghostMat = ghost === 'valid' ? mats.ghostOk : mats.ghostBad;
    for (const p of parts) {
      p.material = ghostMat;
      p.receiveShadows = false;
    }
  }

  return root;
}

// ---------- players ----------

export type AvatarMotion = 'idle' | 'walk' | 'run' | 'air';

export interface Avatar {
  root: TransformNode;
  /** The primitive fallback limbs. The animated mannequin has its own. */
  torso?: Mesh;
  head?: Mesh;
  armL?: TransformNode;
  armR?: TransformNode;
  legL?: TransformNode;
  legR?: TransformNode;
  torch: TransformNode;
  torchFlame: Mesh;
  boat: TransformNode;
  nameTex: DynamicTexture;
  /** True when the body is the rigged character from player.glb. */
  animated: boolean;
  setName(name: string): void;
  setBoat(on: boolean): void;
  setMotion(motion: AvatarMotion): void;
  dispose(): void;
}

function makeLabel(scene: Scene, text: string): { mesh: Mesh; tex: DynamicTexture } {
  const tex = new DynamicTexture('player-label', { width: 512, height: 128 }, scene, false);
  tex.hasAlpha = true;
  drawLabel(tex, text);
  const plane = MeshBuilder.CreatePlane('label', { width: 2.35, height: 0.59 }, scene);
  const labelMat = new StandardMaterial('label-mat', scene);
  labelMat.diffuseColor = Color3.Black();
  labelMat.specularColor = Color3.Black();
  labelMat.emissiveColor = Color3.White();
  labelMat.emissiveTexture = tex;
  labelMat.opacityTexture = tex;
  labelMat.disableLighting = true;
  labelMat.backFaceCulling = false;
  plane.material = labelMat;
  plane.billboardMode = Mesh.BILLBOARDMODE_ALL;
  plane.isPickable = false;
  return { mesh: plane, tex };
}

function drawLabel(tex: DynamicTexture, text: string): void {
  const ctx = tex.getContext() as CanvasRenderingContext2D;
  ctx.clearRect(0, 0, 512, 128);
  // A dark pill behind the name keeps it readable over grass, sand or night.
  ctx.fillStyle = 'rgba(14,18,12,0.56)';
  ctx.beginPath();
  const r = 26;
  ctx.moveTo(28 + r, 24);
  ctx.lineTo(484 - r, 24);
  ctx.quadraticCurveTo(484, 24, 484, 24 + r);
  ctx.lineTo(484, 104 - r);
  ctx.quadraticCurveTo(484, 104, 484 - r, 104);
  ctx.lineTo(28 + r, 104);
  ctx.quadraticCurveTo(28, 104, 28, 104 - r);
  ctx.lineTo(28, 24 + r);
  ctx.quadraticCurveTo(28, 24, 28 + r, 24);
  ctx.closePath();
  ctx.fill();
  ctx.font = 'bold 62px system-ui, -apple-system, Segoe UI, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.lineWidth = 10;
  ctx.strokeStyle = 'rgba(10,12,8,0.6)';
  const clipped = text.length > 16 ? `${text.slice(0, 15)}…` : text;
  ctx.strokeText(clipped, 256, 66);
  ctx.fillStyle = '#f5efdf';
  ctx.fillText(clipped, 256, 66);
  tex.update(true);
}

interface PrimitiveBody {
  torso: Mesh;
  head: Mesh;
  armL: TransformNode;
  armR: TransformNode;
  legL: TransformNode;
  legR: TransformNode;
  headGroup: TransformNode;
}

/** The old block body. It stays as the fallback for a failed player.glb. */
function createPrimitiveBody(
  scene: Scene,
  root: TransformNode,
  mats: GameMats,
  shirt: StandardMaterial,
): PrimitiveBody {
  const torso = MeshBuilder.CreateCapsule('torso', { height: 0.66, radius: 0.21, tessellation: 10 }, scene);
  torso.position.y = 1.02;
  torso.parent = root;
  torso.material = shirt;
  torso.isPickable = false;

  const belt = box('belt', 0.42, 0.08, 0.3, scene);
  belt.position.y = 0.74;
  belt.parent = root;
  belt.material = mats.trousers;
  belt.isPickable = false;

  const headGroup = new TransformNode('head-group', scene);
  headGroup.position.y = 1.48;
  headGroup.parent = root;

  const head = sphere('head', 0.42, scene, 12);
  head.position.y = 0;
  head.parent = headGroup;
  head.material = mats.skin;
  head.isPickable = false;

  const hair = sphere('hair', 0.44, scene, 10);
  hair.position.set(0, 0.09, -0.02);
  hair.scaling.set(1, 0.62, 1);
  hair.parent = headGroup;
  hair.material = mats.hair;
  hair.isPickable = false;

  for (const x of [-0.11, 0.11]) {
    const eye = box('eye', 0.045, 0.05, 0.03, scene);
    eye.position.set(x, 0.02, 0.19);
    eye.parent = headGroup;
    eye.material = mats.hair;
    eye.isPickable = false;
  }

  const makeArm = (side: number): TransformNode => {
    const pivot = new TransformNode('arm', scene);
    pivot.position.set(side * 0.27, 1.24, 0);
    pivot.parent = root;
    const arm = MeshBuilder.CreateCapsule('arm-mesh', { height: 0.58, radius: 0.065, tessellation: 8 }, scene);
    arm.position.y = -0.27;
    arm.parent = pivot;
    arm.material = shirt;
    arm.isPickable = false;
    const hand = sphere('hand', 0.13, scene, 8);
    hand.position.y = -0.56;
    hand.parent = pivot;
    hand.material = mats.skin;
    hand.isPickable = false;
    return pivot;
  };
  const armL = makeArm(-1);
  const armR = makeArm(1);

  const makeLeg = (side: number): TransformNode => {
    const pivot = new TransformNode('leg', scene);
    pivot.position.set(side * 0.11, 0.72, 0);
    pivot.parent = root;
    const leg = MeshBuilder.CreateCapsule('leg-mesh', { height: 0.6, radius: 0.085, tessellation: 8 }, scene);
    leg.position.y = -0.3;
    leg.parent = pivot;
    leg.material = mats.trousers;
    leg.isPickable = false;
    const foot = box('foot', 0.16, 0.09, 0.26, scene);
    foot.position.set(0, -0.65, 0.04);
    foot.parent = pivot;
    foot.material = mats.trousers;
    foot.isPickable = false;
    return pivot;
  };
  const legL = makeLeg(-1);
  const legR = makeLeg(1);

  return { torso, head, armL, armR, legL, legR, headGroup };
}

/**
 * The walk clip runs 1 s and the run clip 0.6 s. These rates match the 3.6 m/s
 * walk and the 6.3 m/s run of the game, so the feet do not slide.
 */
const WALK_ANIM_SPEED = 2.4;
const RUN_ANIM_SPEED = 1.8;
const IDLE_ANIM_SPEED = 1;

export function createAvatar(
  scene: Scene,
  name: string,
  color: string,
  mats: GameMats,
  assets?: AvatarModels,
): Avatar {
  const root = new TransformNode('avatar', scene);
  const shirt = clothMaterial(scene, color);

  let body: PrimitiveBody | null = null;
  let animated = false;
  let active: AnimationGroup | null = null;
  let idleClip: AnimationGroup | null = null;
  let walkClip: AnimationGroup | null = null;
  let runClip: AnimationGroup | null = null;
  /** The right hand bone holds the torch, so it moves with the arm. */
  let hand: Bone | null = null;
  const groups: AnimationGroup[] = [];
  const skeletons: Skeleton[] = [];
  const skinMats: StandardMaterial[] = [];
  const model = assets?.player;
  if (model) {
    // A broken model must never take the whole world down: fall back to the
    // block body when Babylon cannot make an instance.
    let entries: InstantiatedEntries | null = null;
    try {
      entries = model.instantiateModelsToScene(undefined, true);
    } catch (error) {
      console.warn('[assets] could not instantiate player.glb', error);
    }
    if (entries && entries.rootNodes.length) {
      animated = true;
      for (const node of entries.rootNodes) node.parent = root;
      for (const group of entries.animationGroups) {
        group.stop();
        groups.push(group);
      }
      skeletons.push(...entries.skeletons);
      for (const skeleton of entries.skeletons) {
        hand ??= skeleton.bones.find((bone) => /right_?hand$/i.test(bone.name)) ?? null;
      }
      for (const mesh of root.getChildMeshes()) {
        mesh.isPickable = false;
        mesh.receiveShadows = true;
        const material = mesh.material;
        if (material instanceof StandardMaterial) {
          skinMats.push(material);
          material.maxSimultaneousLights = 8;
          // The palette texture carries the look. A light tint keeps the
          // player colour readable on the body, without hiding the texture.
          material.diffuseColor = material.diffuseTexture
            ? Color3.Lerp(Color3.White(), Color3.FromHexString(color), 0.25)
            : Color3.FromHexString(color);
        }
      }
      const pick = (...names: string[]): AnimationGroup | null => {
        for (const name of names) {
          const found = groups.find((group) => group.name.toLowerCase().includes(name));
          if (found) return found;
        }
        return null;
      };
      idleClip = pick('idle') ?? pick('walk') ?? groups[0] ?? null;
      walkClip = pick('walk') ?? idleClip;
      runClip = pick('run') ?? walkClip;
      active = idleClip;
      if (active) active.start(true, IDLE_ANIM_SPEED);
    }
  }
  if (!animated) body = createPrimitiveBody(scene, root, mats, shirt);

  // Torch in the right hand. The renderer lights it at night.
  const torch = new TransformNode('torch', scene);
  if (body) {
    torch.position.set(0, -0.52, 0.12);
    torch.parent = body.armR;
  } else if (hand) {
    // The bone turns the torch with the arm. The handle leaves the fist
    // upward, so flip it against the hand.
    torch.parent = hand;
    torch.position.set(0, -0.02, 0);
    torch.rotation.set(Math.PI, 0, 0);
  } else {
    // No hand bone: keep the torch by the right hip.
    torch.position.set(0.29, 0.92, 0.08);
    torch.parent = root;
  }
  const handle = cylinder('torch-handle', 0.4, 0.035, 0.05, scene, 5);
  handle.position.y = 0.12;
  handle.parent = torch;
  handle.material = mats.wood;
  handle.isPickable = false;
  const torchFlame = sphere('torch-flame', 0.17, scene, 6);
  torchFlame.position.y = 0.36;
  torchFlame.parent = torch;
  torchFlame.material = mats.fireCore;
  torchFlame.isPickable = false;
  torch.setEnabled(false);

  // Boat: shown instead of the legs on the water.
  const boat = new TransformNode('boat', scene);
  boat.parent = root;
  boat.setEnabled(false);
  if (assets?.boat) {
    const model = assets.boat.clone('boat-model', boat, true);
    if (model) {
      model.setEnabled(true);
      model.scaling.setAll(0.45);
      model.rotation.y = Math.PI / 2;
      model.position.set(0, 0.02, 0);
      model.isPickable = false;
    }
  } else {
    const hull = sphere('boat-hull', 1, scene, 10);
    hull.scaling.set(0.62, 0.2, 1.05);
    hull.position.y = 0.28;
    hull.parent = boat;
    hull.material = mats.wood;
    hull.isPickable = false;
    const rim = cylinder('boat-rim', 0.16, 0.72, 0.5, scene, 10);
    rim.position.y = 0.42;
    rim.parent = boat;
    rim.material = mats.plankDark;
    rim.isPickable = false;
    const seat = box('boat-seat', 0.5, 0.06, 0.2, scene);
    seat.position.set(0, 0.45, 0.1);
    seat.parent = boat;
    seat.material = mats.plank;
    seat.isPickable = false;
  }

  const label = makeLabel(scene, name);
  label.mesh.position.y = 2.05;
  label.mesh.parent = root;
  label.mesh.visibility = 0.95;

  let motion: AvatarMotion = 'idle';

  return {
    root,
    torso: body?.torso,
    head: body?.head,
    armL: body?.armL,
    armR: body?.armR,
    legL: body?.legL,
    legR: body?.legR,
    torch,
    torchFlame,
    boat,
    nameTex: label.tex,
    animated,
    setName(n: string): void {
      drawLabel(label.tex, n);
    },
    setBoat(on: boolean): void {
      boat.setEnabled(on);
      root.position.y = 0;
      if (!body) return;
      body.legL.setEnabled(!on);
      body.legR.setEnabled(!on);
      if (on) {
        body.torso.position.y = 0.82;
        body.headGroup.position.y = 1.28;
        body.armL.position.y = 1.04;
        body.armR.position.y = 1.04;
        label.mesh.position.y = 1.8;
      } else {
        body.torso.position.y = 1.02;
        body.headGroup.position.y = 1.48;
        body.armL.position.y = 1.24;
        body.armR.position.y = 1.24;
        label.mesh.position.y = 2.05;
      }
    },
    setMotion(next: AvatarMotion): void {
      if (!active || next === motion) return;
      motion = next;
      // No clip for the air: hold the pose the body had when it left the ground.
      const clip = next === 'air' ? null : next === 'idle' ? idleClip : next === 'walk' ? walkClip : runClip;
      if (!clip) {
        active.pause();
        return;
      }
      if (active === clip) {
        clip.speedRatio = next === 'run' ? RUN_ANIM_SPEED : next === 'walk' ? WALK_ANIM_SPEED : IDLE_ANIM_SPEED;
        if (!clip.isPlaying) clip.play(false);
        return;
      }
      active.stop();
      active = clip;
      clip.start(true, next === 'run' ? RUN_ANIM_SPEED : next === 'walk' ? WALK_ANIM_SPEED : IDLE_ANIM_SPEED);
    },
    dispose(): void {
      for (const group of groups) group.dispose();
      for (const skeleton of skeletons) skeleton.dispose();
      root.dispose();
      for (const material of skinMats) material.dispose();
    },
  };
}

// ---------- small exported utilities ----------

/** One matrix for a thin instance: position, yaw and uniform scale. */
export function instanceMatrix(
  x: number,
  y: number,
  z: number,
  yaw: number,
  sx: number,
  sy: number,
  sz: number,
  tiltX = 0,
  tiltZ = 0,
): Matrix {
  const q = Quaternion.RotationYawPitchRoll(yaw, tiltX, tiltZ);
  return Matrix.Compose(new Vector3(sx, sy, sz), q, new Vector3(x, y, z));
}

