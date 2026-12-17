/**
 * CC0 models from 3D Valley (https://3dvalley.com) and Meshy
 * (https://www.meshy.ai). Each GLB is baked into one mesh in metres and its
 * materials are converted to the game's StandardMaterial lighting, so the
 * models sit in the same sun, fog and shadows as the terrain.
 */
import {
  type AssetContainer,
  Color3,
  LoadAssetContainerAsync,
  Material,
  Matrix,
  Mesh,
  MultiMaterial,
  PBRMaterial,
  Quaternion,
  Scene,
  StandardMaterial,
  Vector3,
} from '@babylonjs/core';
import '@babylonjs/loaders/glTF';

export interface StructureModels {
  campfireLogs?: Mesh;
  campfireStones?: Mesh;
  workbench?: Mesh;
  floor?: Mesh;
  wall?: Mesh;
  chest?: Mesh;
  furnace?: Mesh;
}

export interface AvatarModels {
  boat?: Mesh;
  /**
   * The rigged character with its idle, walk and run clips. It keeps the
   * skeleton and the animations, so every player gets its own instance.
   */
  player?: AssetContainer;
}

export interface TreeModels {
  pine?: Mesh;
  pine2?: Mesh;
  birch?: Mesh;
  palm?: Mesh;
}

export interface GameModels {
  pine?: Mesh;
  pine2?: Mesh;
  birch?: Mesh;
  palm?: Mesh;
  stump?: Mesh;
  stone?: Mesh;
  coal?: Mesh;
  copper?: Mesh;
  iron?: Mesh;
  sticks?: Mesh;
  fiber?: Mesh;
  clay?: Mesh;
  grass?: Mesh;
  structures: StructureModels;
  avatar: AvatarModels;
}

const MODELS = `${import.meta.env.BASE_URL}models/`;

interface LoadOptions {
  name: string;
  tint?: string;
  /** Height in metres the model must have, with its base on the ground. */
  height?: number;
}

/** Converts a glTF PBR material to the StandardMaterial the scene uses. */
function toStandard(source: Material, scene: Scene): Material {
  if (source instanceof MultiMaterial) {
    const subs = source.subMaterials.filter((sub): sub is Material => !!sub);
    // A single-submesh GLB wrapped in a MultiMaterial makes Babylon take the
    // indexed draw path, which fails on the non-indexed rock mesh.
    if (subs.length === 1) return toStandard(subs[0], scene);
    const material = new MultiMaterial(`${source.name}-std`, scene);
    for (const sub of source.subMaterials) {
      material.subMaterials.push(sub ? toStandard(sub, scene) : null);
    }
    return material;
  }
  if (source instanceof StandardMaterial) return source;
  if (source instanceof PBRMaterial) {
    const material = new StandardMaterial(`${source.name}-std`, scene);
    material.diffuseColor = source.albedoColor ? source.albedoColor.clone() : Color3.White();
    material.specularColor = new Color3(0.02, 0.02, 0.02);
    material.ambientColor = Color3.Black();
    material.emissiveColor = source.emissiveColor ? source.emissiveColor.clone() : Color3.Black();
    // The player palette uses a mask: the glow only shows where the mask is
    // white. Without the texture the whole body would glow.
    if (source.emissiveTexture) material.emissiveTexture = source.emissiveTexture;
    if (source.albedoTexture) {
      material.diffuseTexture = source.albedoTexture;
      material.diffuseTexture.hasAlpha =
        source.albedoTexture.hasAlpha || source.useAlphaFromAlbedoTexture;
      material.useAlphaFromDiffuseTexture = source.useAlphaFromAlbedoTexture;
    }
    material.backFaceCulling = source.backFaceCulling;
    material.alpha = source.alpha;
    material.transparencyMode = source.transparencyMode;
    material.alphaCutOff = source.alphaCutOff;
    material.maxSimultaneousLights = 8;
    if (source.unlit) {
      material.disableLighting = true;
      material.diffuseColor = Color3.Black();
      material.emissiveColor = source.albedoColor ? source.albedoColor.clone() : Color3.White();
      if (source.albedoTexture) material.emissiveTexture = source.albedoTexture;
    }
    return material;
  }
  return source;
}

function tintMaterial(scene: Scene, name: string, hex: string): StandardMaterial {
  const material = new StandardMaterial(name, scene);
  material.diffuseColor = Color3.FromHexString(hex);
  material.specularColor = new Color3(0.02, 0.02, 0.02);
  material.ambientColor = Color3.Black();
  material.maxSimultaneousLights = 8;
  return material;
}

/**
 * The player is animated, so it cannot be baked into one mesh: the container
 * keeps the skeleton, the palette texture and the clips, and each avatar
 * instantiates it.
 */
async function loadPlayerModel(scene: Scene): Promise<AssetContainer | null> {
  try {
    const container = await LoadAssetContainerAsync(`${MODELS}player.glb`, scene);
    const converted = new Map<Material, Material>();
    for (const mesh of container.meshes) {
      if (!(mesh instanceof Mesh) || mesh.getTotalVertices() === 0) continue;
      if (mesh.material) {
        let material = converted.get(mesh.material);
        if (!material) {
          material = toStandard(mesh.material, scene);
          converted.set(mesh.material, material);
        }
        mesh.material = material;
      }
      mesh.isPickable = false;
      mesh.receiveShadows = true;
    }
    // The glTF loader starts the first action on its own. The avatar starts it
    // when it is ready, so stop the template here.
    for (const group of container.animationGroups) group.stop();
    return container;
  } catch (error) {
    console.warn('[assets] player.glb failed to load', error);
    return null;
  }
}

async function loadModel(
  scene: Scene,
  file: string,
  options: LoadOptions,
): Promise<Mesh | null> {
  try {
    const container = await LoadAssetContainerAsync(MODELS + file, scene);
    const meshes = container.meshes.filter(
      (mesh): mesh is Mesh =>
        mesh instanceof Mesh && mesh.getTotalVertices() > 0 && mesh.isEnabled(),
    );
    if (!meshes.length) return null;

    const converted = new Map<Material, Material>();
    for (const mesh of meshes) {
      // The GLBs use a small root scale and a larger child scale. Preserve the
      // world transform, bake it into the vertices, then merge everything.
      mesh.setParent(null);
      mesh.bakeCurrentTransformIntoVertices();
      if (options.tint) {
        mesh.material = tintMaterial(scene, `${options.name}-mat`, options.tint);
      } else if (mesh.material) {
        let material = converted.get(mesh.material);
        if (!material) {
          material = toStandard(mesh.material, scene);
          converted.set(mesh.material, material);
        }
        mesh.material = material;
      }
    }

    const merged = Mesh.MergeMeshes(meshes, true, true, undefined, false, true);
    if (!merged) return null;
    // One source mesh can arrive with an empty index buffer. Babylon then asks
    // for 210 indices from a 0-byte buffer, which breaks thin instancing.
    const geometry = merged.geometry;
    if (geometry && geometry.getIndexBuffer() && geometry.getTotalIndices() === 0) {
      const count = merged.getTotalVertices();
      const indices = new Uint32Array(count);
      for (let i = 0; i < count; i++) indices[i] = i;
      geometry.setIndices(indices, count, false);
    }
    // Species models come from different makers and heights. One height and a
    // base on the ground keep every tree the same size in the world.
    if (options.height) {
      const box = merged.getBoundingInfo().boundingBox;
      const tall = Math.max(0.001, box.maximum.y - box.minimum.y);
      const s = options.height / tall;
      const center = box.center;
      merged.bakeTransformIntoVertices(
        Matrix.Compose(
          new Vector3(s, s, s),
          Quaternion.Identity(),
          new Vector3(-center.x * s, -box.minimum.y * s, -center.z * s),
        ),
      );
    }
    merged.name = options.name;
    merged.isPickable = true;
    merged.receiveShadows = true;
    merged.thinInstanceEnablePicking = true;
    // Several GLBs ask for vertex colors but ship no color buffer; turning
    // that on makes the thin-instanced draw fail with GL_INVALID_OPERATION.
    merged.useVertexColors = merged.isVerticesDataPresent('color');
    merged.refreshBoundingInfo();
    merged.setEnabled(false);
    // Keep the converted materials and their textures alive; only remove the
    // original glTF nodes from the scene.
    container.removeAllFromScene();
    return merged;
  } catch (error) {
    console.warn(`[assets] ${file} failed to load`, error);
    return null;
  }
}

function tintedClone(
  source: Mesh | null,
  name: string,
  hex: string,
  scene: Scene,
): Mesh | undefined {
  if (!source) return undefined;
  const clone = source.clone(name, null, true);
  if (!clone) return undefined;
  // Each rock tint is thin-instanced: it needs its own vertex buffers.
  clone.makeGeometryUnique();
  clone.material = tintMaterial(scene, `${name}-mat`, hex);
  clone.isPickable = true;
  clone.receiveShadows = true;
  clone.thinInstanceEnablePicking = true;
  clone.setEnabled(false);
  return clone;
}

/** Only the four tree models: used by the dig prototype page. */
export async function loadTreeModels(scene: Scene): Promise<TreeModels> {
  const [pine, pine2, birch, palm] = await Promise.all([
    loadModel(scene, 'pine.glb', { name: 'pine-tree', height: 3.34 }),
    loadModel(scene, 'pine2.glb', { name: 'pine2-tree', height: 3.34 }),
    loadModel(scene, 'birch.glb', { name: 'birch-tree', height: 3.34 }),
    loadModel(scene, 'palm.glb', { name: 'palm-tree', height: 3.34 }),
  ]);
  return {
    pine: pine ?? undefined,
    pine2: pine2 ?? undefined,
    birch: birch ?? undefined,
    palm: palm ?? undefined,
  };
}

export async function loadGameModels(scene: Scene): Promise<GameModels> {
  const [
    pine,
    pine2,
    birch,
    palm,
    stump,
    stone,
    sticks,
    fiber,
    clay,
    grass,
    fireLogs,
    fireStones,
    workbench,
    floor,
    wall,
    chest,
    furnace,
    boat,
    player,
  ] = await Promise.all([
    // The tree models come from different makers; one height in metres makes
    // the species the same size in the world.
    loadModel(scene, 'pine.glb', { name: 'pine-tree', height: 3.34 }),
    loadModel(scene, 'pine2.glb', { name: 'pine2-tree', height: 3.34 }),
    loadModel(scene, 'birch.glb', { name: 'birch-tree', height: 3.34 }),
    loadModel(scene, 'palm.glb', { name: 'palm-tree', height: 3.34 }),
    loadModel(scene, 'stump.glb', { name: 'tree-stump' }),
    loadModel(scene, 'rock.glb', { name: 'rock-node', tint: '#8d8c84' }),
    loadModel(scene, 'sticks.glb', { name: 'stick-node' }),
    loadModel(scene, 'fiber.glb', { name: 'fiber-node', tint: '#8a9d4e' }),
    loadModel(scene, 'clay.glb', { name: 'clay-node' }),
    loadModel(scene, 'grass.glb', { name: 'grass-patch' }),
    loadModel(scene, 'campfire-logs.glb', { name: 'campfire-logs' }),
    loadModel(scene, 'campfire-stones.glb', { name: 'campfire-stones' }),
    loadModel(scene, 'workbench.glb', { name: 'workbench' }),
    loadModel(scene, 'floor.glb', { name: 'floor' }),
    loadModel(scene, 'wall.glb', { name: 'wall' }),
    loadModel(scene, 'chest.glb', { name: 'chest' }),
    loadModel(scene, 'furnace.glb', { name: 'furnace' }),
    loadModel(scene, 'boat.glb', { name: 'boat' }),
    loadPlayerModel(scene),
  ]);

  return {
    pine: pine ?? undefined,
    pine2: pine2 ?? undefined,
    birch: birch ?? undefined,
    palm: palm ?? undefined,
    stump: stump ?? undefined,
    stone: stone ?? undefined,
    coal: tintedClone(stone, 'coal-rock', '#3c3c40', scene),
    copper: tintedClone(stone, 'copper-rock', '#5f8f7e', scene),
    iron: tintedClone(stone, 'iron-rock', '#8f6b4c', scene),
    sticks: sticks ?? undefined,
    fiber: fiber ?? undefined,
    clay: clay ?? undefined,
    grass: grass ?? undefined,
    structures: {
      campfireLogs: fireLogs ?? undefined,
      campfireStones: fireStones ?? undefined,
      workbench: workbench ?? undefined,
      floor: floor ?? undefined,
      wall: wall ?? undefined,
      chest: chest ?? undefined,
      furnace: furnace ?? undefined,
    },
    avatar: { boat: boat ?? undefined, player: player ?? undefined },
  };
}
