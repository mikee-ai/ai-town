/**
 * GTA-Grade Three.js PBR Stage Renderer (`StageNextRenderer.ts` — Default Live Engine):
 *
 * Combines AI Town's live 1,620-resident simulation (`resolveSceneActors`, `StagePhysicsWorld`,
 * `StreetTrafficSim`, 282 Carolinas venue blueprints, 15 hubs) with:
 *  - Self-hosted Rigged 67-Bone 3D Civilian Humans (`/world/models/char_{male,female,michelle}.glb`)
 *    customized per resident (FaceDNA height/build/melanin/hair + contrast streetwear wardrobe)
 *    and animated at 60 FPS via world-calibrated biomechanical joint solvers across walk/idle/chat/sit/work
 *  - Self-hosted High-Poly Curved 3D Vehicles (`/world/models/car_{gt,sedan,suv}.glb`) with
 *    MeshPhysicalMaterial clearcoat paint, smoked cabin glass, spinning 3D wheels & emissive lamps
 *  - 21 Self-hosted CC0 Poly Haven Photogrammetry 3D Trees, Street Furniture & Interior Props
 *    (`/world/models/{tree_oak,tree_coastal,shrub,potted_plant,fern,street_lamp,fire_hydrant,...}.glb`)
 *  - 8 Self-hosted 1024x1024 CC0 Poly Haven Photogrammetry Material Sets (`diff` + `nor` + `rough`)
 *    with metric world-space triplanar UVs, wet-puddle clearcoat asphalt, and 3D interior-mapped windows
 *  - Physical Preetham Atmospheric `Sky` + PMREM `/world/hdri/env.hdr` IBL + `4096x4096` `PCFSoftShadowMap`
 *  - Custom Depth-Aware Horizon GTAO + Close-Cam 35mm Bokeh DoF + `UnrealBloomPass` + `AgXToneMapping` + `SMAAPass`
 */

import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { RGBELoader } from 'three/examples/jsm/loaders/RGBELoader.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { SMAAPass } from 'three/examples/jsm/postprocessing/SMAAPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import * as SkeletonUtils from 'three/examples/jsm/utils/SkeletonUtils.js';

import {
  GTA_CONTRAST_TROUSERS,
  GTA_STREET_SWATCHES,
  ensureTopBottomContrast,
  liftGarmentHex,
} from '../../wardrobe';
import { resolveSceneActors } from '../behavior';
import { BUDGET, createInitialTierState, parseQualityTierOverride } from '../budgets';
import { RAGDOLL_POSE_FOR_KIND, appendBedReader3D, appendSleeper3D } from '../characters';
import { ragdollBodyTilt } from '../humanMesh';
import type { BoxCollider2D, RagdollKind } from '../physics';
import { resolveCharacterDna } from '../faceDna';
import { MAT, MeshBuilder, VERTEX_STRIDE, type BuiltMesh } from '../geometry';
import { clamp, hashFloat } from '../math';
import { StagePhysicsWorld } from '../physics';
import type { CameraMode, ProjectedOverlayItem, StageFrameInput } from '../renderer';
import { buildScene3D, computeSkyState, lampOnFactor, type BuiltScene3D } from '../scenes';
import { StreetTrafficSim } from '../traffic';
import {
  DeliveryFleet,
  buildStreetLane,
  dockArcLength,
  hashSeed,
  vehicleCollider,
  type VehicleActor,
  type VehicleBody,
} from '../vehicles';
import {
  computeFreeCameraGroundPan,
  computeMobileMaxPixelRatio,
  computePortraitDistanceMultiplier,
  computeResponsiveCameraFov,
} from '../mobileViewport';
import { computeGiBasisWeights } from './giBasis';

type BucketKey =
  | 'brick'
  | 'plaster'
  | 'stone'
  | 'concrete'
  | 'woodFloor'
  | 'woodDark'
  | 'fabric'
  | 'asphalt'
  | 'foliage'
  | 'metal'
  | 'glass'
  | 'shopWindow'
  | 'decor'
  | 'emissive'
  | 'standard';

const ALL_BUCKETS: readonly BucketKey[] = [
  'brick',
  'plaster',
  'stone',
  'concrete',
  'woodFloor',
  'woodDark',
  'fabric',
  'asphalt',
  'foliage',
  'metal',
  'glass',
  'shopWindow',
  'decor',
  'emissive',
  'standard',
];

const COASTAL_HUBS = new Set([
  'charleston',
  'beaufort',
  'bluffton',
  'hilton-head',
  'wilmington',
  'myrtle-beach',
  'savannah',
]);

const CAR_CLEARCOAT_COLORS = [
  '#162d4c', // Midnight Sapphire Metallic
  '#7a1818', // Rosso Corsa / Garnet Metallic
  '#1b3d34', // British Racing Emerald
  '#3e4652', // Liquid Gunmetal Titanium
  '#8e96a0', // Silverstone Metallic
  '#1c2026', // Obsidian Black Pearl
  '#234368', // Atlantic Cobalt Metallic
  '#5e3824', // Espresso Bronze Metallic
] as const;

type ModelKey =
  | 'char_f1'
  | 'char_f2'
  | 'char_f3'
  | 'char_m1'
  | 'char_m2'
  | 'char_m3'
  | 'char_male'
  | 'char_female'
  | 'char_michelle'
  | 'car_gt'
  | 'car_sedan'
  | 'car_suv'
  | 'tree_oak'
  | 'tree_coastal'
  | 'shrub'
  | 'potted_plant'
  | 'fern'
  | 'street_lamp'
  | 'fire_hydrant'
  | 'trash_can'
  | 'bench'
  | 'street_seating'
  | 'manhole'
  | 'sofa'
  | 'coffee_table'
  | 'dining_chair'
  | 'bookshelf'
  | 'tv'
  | 'cash_register'
  | 'laptop'
  | 'desk_lamp'
  | 'desk';

const MODEL_URLS: Record<ModelKey, string> = {
  char_f1: '/world/models/char_f1.glb',
  char_f2: '/world/models/char_f2.glb',
  char_f3: '/world/models/char_f3.glb',
  char_m1: '/world/models/char_m1.glb',
  char_m2: '/world/models/char_m2.glb',
  char_m3: '/world/models/char_m3.glb',
  char_male: '/world/models/char_male.glb',
  char_female: '/world/models/char_female.glb',
  char_michelle: '/world/models/char_michelle.glb',
  car_gt: '/world/models/car_gt.glb',
  car_sedan: '/world/models/car_sedan.glb',
  car_suv: '/world/models/car_suv.glb',
  tree_oak: '/world/models/tree_oak.glb',
  tree_coastal: '/world/models/tree_coastal.glb',
  shrub: '/world/models/shrub.glb',
  potted_plant: '/world/models/potted_plant.glb',
  fern: '/world/models/fern.glb',
  street_lamp: '/world/models/street_lamp.glb',
  fire_hydrant: '/world/models/fire_hydrant.glb',
  trash_can: '/world/models/trash_can.glb',
  bench: '/world/models/bench.glb',
  street_seating: '/world/models/street_seating.glb',
  manhole: '/world/models/manhole.glb',
  sofa: '/world/models/sofa.glb',
  coffee_table: '/world/models/coffee_table.glb',
  dining_chair: '/world/models/dining_chair.glb',
  bookshelf: '/world/models/bookshelf.glb',
  tv: '/world/models/tv.glb',
  cash_register: '/world/models/cash_register.glb',
  laptop: '/world/models/laptop.glb',
  desk_lamp: '/world/models/desk_lamp.glb',
  desk: '/world/models/desk.glb',
};

type AnimKey = 'm_walk' | 'f_walk' | 'm_idle' | 'f_idle' | 'm_talk' | 'f_talk' | 'm_jog' | 'f_jog';

const ANIM_URLS: Record<AnimKey, string> = {
  m_walk: '/world/models/anims/m_walk.glb',
  f_walk: '/world/models/anims/f_walk.glb',
  m_idle: '/world/models/anims/m_idle.glb',
  f_idle: '/world/models/anims/f_idle.glb',
  m_talk: '/world/models/anims/m_talk.glb',
  f_talk: '/world/models/anims/f_talk.glb',
  m_jog: '/world/models/anims/m_jog.glb',
  f_jog: '/world/models/anims/f_jog.glb',
};

function bucketForMat(matId: number, emissive: number, metallic: number): BucketKey {
  if (
    matId === MAT.WINDOW_PORTAL ||
    matId === MAT.CHALKBOARD ||
    matId === MAT.SIGNBOARD ||
    matId === MAT.MENU_BOARD ||
    matId === MAT.DEPTH_BAY ||
    matId === MAT.LOGO_DECAL ||
    matId === MAT.ART_CANVAS ||
    matId === MAT.SCREEN ||
    matId === MAT.CLOCK
  ) {
    return 'decor';
  }
  if (matId === MAT.EMISSIVE || matId === MAT.FLAME || matId === MAT.PLUMBOB || emissive > 1.15) {
    return 'emissive';
  }
  if (matId === MAT.SHOP_WINDOW || matId === MAT.STAINED_GLASS) {
    return 'shopWindow';
  }
  if (matId === MAT.GLASS_BOTTLE || matId === MAT.MIRROR || matId === MAT.WATER) {
    return 'glass';
  }
  if (matId === MAT.BRICK) return 'brick';
  if (matId === MAT.MARBLE || matId === MAT.SUBWAY_TILE || matId === MAT.HEX_TILE) return 'stone';
  if (matId === MAT.CONCRETE_POLISHED) return 'concrete';
  if (matId === MAT.PLASTER || matId === MAT.SHIPLAP) return 'plaster';
  if (matId === MAT.WOOD_FLOOR) return 'woodFloor';
  if (matId === MAT.WOOD_DARK) return 'woodDark';
  if (matId === MAT.FABRIC || matId === MAT.RUG) return 'fabric';
  if (matId === MAT.ASPHALT) return 'asphalt';
  if (matId === MAT.FOLIAGE || matId === MAT.GRASS || matId === MAT.TURF) return 'foliage';
  if (matId === MAT.METAL || matId === MAT.PRESSED_TIN || metallic > 0.5) return 'metal';
  return 'standard';
}

function metricScaleForBucket(key: BucketKey): number {
  // Exact divisors of 18.0m tileW so infinite street scrolling has 0.000 UV jump across cell boundaries!
  switch (key) {
    case 'brick':
      return 1.8;
    case 'plaster':
      return 2.25;
    case 'stone':
      return 2.25;
    case 'concrete':
      return 1.8;
    case 'woodFloor':
      return 1.5;
    case 'woodDark':
      return 1.5;
    case 'fabric':
      return 1.2;
    case 'asphalt':
      return 2.25;
    default:
      return 1.0;
  }
}

const TEXTURED_BUCKETS = new Set<BucketKey>([
  'brick',
  'plaster',
  'stone',
  'concrete',
  'woodFloor',
  'woodDark',
  'fabric',
  'asphalt',
]);

/**
 * Convert a procedural `BuiltMesh` into shadow-casting Three.js PBR sub-meshes with
 * metric world-space triplanar UVs (eliminating stretched box UVs and oversized blotches)
 * and normalized vertex color tinting so real CC0 Poly Haven albedo maps read crisply.
 */
function builtMeshToGroup(
  built: BuiltMesh,
  materials: Record<BucketKey, THREE.Material>,
  castShadow: boolean,
  receiveShadow: boolean,
  skipFoliage = false,
): THREE.Group {
  const group = new THREE.Group();
  if (built.indexCount === 0 || built.vertexCount === 0) return group;

  const verts = built.vertices;
  const idxs = built.indices;
  const buckets: Record<BucketKey, number[]> = {
    brick: [],
    plaster: [],
    stone: [],
    concrete: [],
    woodFloor: [],
    woodDark: [],
    fabric: [],
    asphalt: [],
    foliage: [],
    metal: [],
    glass: [],
    shopWindow: [],
    decor: [],
    emissive: [],
    standard: [],
  };

  for (let i = 0; i < built.indexCount; i += 3) {
    const i0 = idxs[i];
    const i1 = idxs[i + 1];
    const i2 = idxs[i + 2];
    const o0 = i0 * VERTEX_STRIDE;
    const matId = Math.round(verts[o0 + 11]);
    if (skipFoliage) {
      // Strip procedural foliage, bare wooden tree trunks, duplicate North streetlamps, and procedural red fire hydrants
      const px0 = verts[o0];
      const py0 = verts[o0 + 1];
      const pz0 = verts[o0 + 2];
      const rough0 = verts[o0 + 12];
      const r0 = verts[o0 + 8];
      const g0 = verts[o0 + 9];
      if (matId === MAT.FOLIAGE) continue;
      if (matId === MAT.WOOD_DARK && rough0 >= 0.84 && pz0 > -5.5) continue;
      if (
        (matId === MAT.METAL || matId === MAT.EMISSIVE) &&
        pz0 > 0.62 &&
        pz0 < 1.08 &&
        py0 > 0.16 &&
        Math.abs(Math.abs(px0) - 4.5) < 0.45
      ) {
        continue;
      }
      if (Math.abs(px0 + 7.60) < 0.36 && Math.abs(pz0 - 0.96) < 0.36 && py0 > 0.101 && py0 < 1.02) {
        continue;
      }
    }
    const b = bucketForMat(matId, verts[o0 + 14], verts[o0 + 13]);
    buckets[b].push(i0, i1, i2);
  }

  for (const key of ALL_BUCKETS) {
    const tri = buckets[key];
    if (!tri.length) continue;

    const isTextured = TEXTURED_BUCKETS.has(key);
    const tileM = metricScaleForBucket(key);
    const invTile = 1 / tileM;

    // De-index / compact per bucket so metric world-space UVs & normalized tints never conflict across shared vertices
    const vCount = tri.length;
    const pos = new Float32Array(vCount * 3);
    const norm = new Float32Array(vCount * 3);
    const uv = new Float32Array(vCount * 2);
    const col = new Float32Array(vCount * 3);
    const matIds = key === 'decor' ? new Float32Array(vCount) : null;

    for (let k = 0; k < vCount; k++) {
      const vi = tri[k];
      const o = vi * VERTEX_STRIDE;
      const px = verts[o];
      const py = verts[o + 1];
      const pz = verts[o + 2];
      const nx = verts[o + 3];
      const ny = verts[o + 4];
      const nz = verts[o + 5];

      pos[k * 3] = px;
      pos[k * 3 + 1] = py;
      pos[k * 3 + 2] = pz;
      norm[k * 3] = nx;
      norm[k * 3 + 1] = ny;
      norm[k * 3 + 2] = nz;
      if (matIds) matIds[k] = verts[o + 11];

      if (isTextured) {
        const ax = Math.abs(nx);
        const ay = Math.abs(ny);
        const az = Math.abs(nz);
        if (ay >= ax && ay >= az) {
          uv[k * 2] = px * invTile;
          uv[k * 2 + 1] = pz * invTile;
        } else if (ax >= az) {
          uv[k * 2] = pz * invTile;
          uv[k * 2 + 1] = py * invTile;
        } else {
          uv[k * 2] = px * invTile;
          uv[k * 2 + 1] = py * invTile;
        }
        // Preserve full chromatic hue & saturation (zero chalky additive white!) while keeping asphalt rich dark charcoal
        const r = verts[o + 8];
        const g = verts[o + 9];
        const bCol = verts[o + 10];
        if (key === 'asphalt') {
          col[k * 3] = 0.24 + r * 0.28;
          col[k * 3 + 1] = 0.24 + g * 0.28;
          col[k * 3 + 2] = 0.26 + bCol * 0.30;
        } else {
          const lum = 0.2126 * r + 0.7152 * g + 0.0722 * bCol;
          const gain = clamp(0.84 / Math.max(lum, 0.24), 0.88, 1.68);
          col[k * 3] = Math.min(1.22, r * gain);
          col[k * 3 + 1] = Math.min(1.22, g * gain);
          col[k * 3 + 2] = Math.min(1.22, bCol * gain);
        }
      } else {
        uv[k * 2] = verts[o + 6];
        uv[k * 2 + 1] = verts[o + 7];
        col[k * 3] = verts[o + 8];
        col[k * 3 + 1] = verts[o + 9];
        col[k * 3 + 2] = verts[o + 10];
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(norm, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    if (matIds) geo.setAttribute('aMatId', new THREE.BufferAttribute(matIds, 1));

    const mesh = new THREE.Mesh(geo, materials[key]);
    mesh.castShadow = castShadow && key !== 'emissive' && key !== 'shopWindow' && key !== 'decor';
    mesh.receiveShadow = receiveShadow && key !== 'emissive' && key !== 'decor';
    group.add(mesh);
  }

  return group;
}

function disposeGroupGeos(group: THREE.Group): void {
  const seen = new Set<THREE.BufferGeometry>();
  group.traverse((obj) => {
    const m = obj as THREE.Mesh;
    if (m.isMesh && m.geometry && !seen.has(m.geometry)) {
      seen.add(m.geometry);
      m.geometry.dispose();
    }
  });
  group.clear();
}

/**
 * Custom Single-Pass Reconstructed-Normal Horizon GTAO + Close-Cam 35mm Bokeh DoF Shader.
 * Reads hardware `tDepth` (`DepthTexture`) directly from `EffectComposer` so alpha-cutout
 * photogrammetry tree leaves and GPU-skinned humans get exact contact occlusion with zero
 * rectangular `overrideMaterial` halos and zero extra geometry passes.
 */
const GtaoBokehShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    tDepth: { value: null as THREE.Texture | null },
    uTexel: { value: new THREE.Vector2(1 / 1280, 1 / 720) },
    uNear: { value: 0.15 },
    uFar: { value: 220.0 },
    uAoStrength: { value: 0.48 },
    uDofAmount: { value: 0.0 },
    uFocusDist: { value: 4.8 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform sampler2D tDepth;
    uniform vec2 uTexel;
    uniform float uNear;
    uniform float uFar;
    uniform float uAoStrength;
    uniform float uDofAmount;
    uniform float uFocusDist;
    varying vec2 vUv;

    float linDepth(vec2 uv) {
      float d = texture2D(tDepth, uv).x;
      float z = d * 2.0 - 1.0;
      return (2.0 * uNear * uFar) / max(uFar + uNear - z * (uFar - uNear), 1e-4);
    }

    float ign(vec2 p) {
      return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
    }

    void main() {
      vec4 base = texture2D(tDiffuse, vUv);
      vec3 safeBase = base.rgb;
      if (safeBase.r != safeBase.r || safeBase.g != safeBase.g || safeBase.b != safeBase.b) {
        safeBase = vec3(0.0);
      }
      safeBase = clamp(safeBase, vec3(0.0), vec3(10.0));
      float d0 = texture2D(tDepth, vUv).x;
      if (d0 >= 0.9996) {
        gl_FragColor = vec4(safeBase, 1.0);
        return;
      }

      float z0 = linDepth(vUv);
      float lum = dot(safeBase, vec3(0.2126, 0.7152, 0.0722));
      float emisProt = smoothstep(0.95, 2.2, lum);

      // Reconstruct screen-space surface normal from min-abs depth derivatives (prevents silhouette halos)
      float zL = linDepth(vUv - vec2(uTexel.x, 0.0));
      float zR = linDepth(vUv + vec2(uTexel.x, 0.0));
      float zD = linDepth(vUv - vec2(0.0, uTexel.y));
      float zU = linDepth(vUv + vec2(0.0, uTexel.y));
      float dx = abs(zR - z0) < abs(z0 - zL) ? (zR - z0) : (z0 - zL);
      float dy = abs(zU - z0) < abs(z0 - zD) ? (zU - z0) : (z0 - zD);

      // Smooth 12-tap Golden-Angle Horizon Ambient Occlusion (zero per-pixel temporal grain!)
      float occ = 0.0;
      vec2 cell2 = mod(floor(gl_FragCoord.xy), 2.0);
      float jitter = (cell2.x + cell2.y * 2.0) * 0.392699;
      float pxScale = clamp(14.0 / max(z0, 1.4), 2.2, 16.0);
      for (int i = 0; i < 12; i++) {
        float fi = (float(i) + 0.5) / 12.0;
        float rPx = mix(2.2, pxScale, fi);
        float ang = float(i) * 2.3999632 + jitter;
        vec2 dir = vec2(cos(ang), sin(ang));
        vec2 suv = clamp(vUv + dir * uTexel * rPx, vec2(0.002), vec2(0.998));
        float zs = linDepth(suv);
        float expectedZ = z0 + dx * dir.x * rPx + dy * dir.y * rPx;
        float delta = expectedZ - zs;
        float range = mix(0.28, 1.65, fi);
        if (delta > 0.018 && delta < range) {
          float w = (1.0 - delta / range) * smoothstep(0.018, 0.09, delta);
          occ += w;
        }
      }
      float ao = clamp(1.0 - (occ / 12.0) * 2.65 * uAoStrength, 0.24, 1.0);
      // Multi-bounce warm color bleed in occluded creases
      vec3 aoTint = pow(max(vec3(ao), vec3(0.05)), vec3(1.0) - 0.32 * clamp(safeBase / max(lum + 0.12, 0.12), 0.0, 1.0));
      vec3 col = safeBase * mix(aoTint, vec3(1.0), emisProt);

      // Close-Camera 35mm 8-Tap Bokeh Depth-of-Field
      if (uDofAmount > 0.01) {
        float coc = clamp((z0 - (uFocusDist + 1.6)) / 10.0, 0.0, 1.0) * uDofAmount;
        if (coc > 0.02) {
          vec3 acc = col * 0.25;
          float wSum = 0.25;
          float rad = coc * 6.5;
          for (int k = 0; k < 8; k++) {
            float rk = sqrt((float(k) + 0.5) / 8.0) * rad;
            float ak = float(k) * 2.3999632;
            vec2 buv = clamp(vUv + vec2(cos(ak), sin(ak)) * rk * uTexel, vec2(0.002), vec2(0.998));
            float bz = linDepth(buv);
            float bcoc = clamp((bz - (uFocusDist + 1.6)) / 10.0, 0.0, 1.0) * uDofAmount;
            if (bcoc > 0.01) {
              vec3 sc = texture2D(tDiffuse, buv).rgb;
              float hw = 1.0 + 0.25 * smoothstep(0.9, 2.5, dot(sc, vec3(0.2126, 0.7152, 0.0722)));
              acc += sc * bcoc * hw;
              wSum += bcoc * hw;
            }
          }
          col = mix(col, acc / max(wSum, 1e-4), smoothstep(0.0, 0.85, coc));
        }
      }

      gl_FragColor = vec4(col, base.a);
    }
  `,
};

type BoneRigEntry = {
  bone: THREE.Bone;
  restLocalQuat: THREE.Quaternion;
  invRestWorldQuat: THREE.Quaternion;
};

type RiggedActorEntry = {
  key: string;
  archetype: ModelKey;
  isFemale: boolean;
  root: THREE.Group;
  mixer: THREE.AnimationMixer;
  actions: Partial<Record<AnimKey, THREE.AnimationAction>>;
  activeAnim: AnimKey | null;
  hips: BoneRigEntry | null;
  spine: BoneRigEntry | null;
  spine1: BoneRigEntry | null;
  neck: BoneRigEntry | null;
  head: BoneRigEntry | null;
  leftArm: BoneRigEntry | null;
  leftForeArm: BoneRigEntry | null;
  rightArm: BoneRigEntry | null;
  rightForeArm: BoneRigEntry | null;
  leftUpLeg: BoneRigEntry | null;
  leftLeg: BoneRigEntry | null;
  leftFoot: BoneRigEntry | null;
  rightUpLeg: BoneRigEntry | null;
  rightLeg: BoneRigEntry | null;
  rightFoot: BoneRigEntry | null;
  hipsRestPos: THREE.Vector3;
  hipsWorldRestY: number;
  restArmAdduct: number;
  lastFrameUsed: number;
  appliedPaletteKey: string;
  phoneProp: THREE.Mesh;
  mugProp: THREE.Mesh;
  micProp: THREE.Group;
  guitarProp: THREE.Group;
  drumstickL: THREE.Mesh;
  drumstickR: THREE.Mesh;
  hairMeshes: THREE.Object3D[];
  hatMeshes: THREE.Object3D[];
  beardMeshes: THREE.Object3D[];
};

type WheelEntry = {
  obj: THREE.Object3D;
  restQuat: THREE.Quaternion;
};

type VehicleInstance = {
  id: string;
  modelKey: 'car_gt' | 'car_sedan' | 'car_suv';
  root: THREE.Group;
  wheels: WheelEntry[];
  paintMats: THREE.MeshPhysicalMaterial[];
  headlightMats: THREE.MeshStandardMaterial[];
  taillightMats: THREE.MeshStandardMaterial[];
  frontSignZ: 1 | -1;
  appliedHex: string;
  lastFrameUsed: number;
};

type VanInstance = {
  id: string;
  root: THREE.Group;
  wheels: THREE.Object3D[];
  paint: THREE.MeshPhysicalMaterial;
  head: THREE.MeshStandardMaterial;
  tail: THREE.MeshStandardMaterial;
  lastFrameUsed: number;
};

const _tmpWorldAxis = new THREE.Vector3();
const _tmpDeltaQuat = new THREE.Quaternion();
const _tmpMulQuat = new THREE.Quaternion();

function applyWorldRotToBone(
  entry: BoneRigEntry | null,
  wx: number,
  wy: number,
  wz: number,
  angleRad: number,
  resetFirst = true,
): void {
  if (!entry) return;
  if (resetFirst) {
    entry.bone.quaternion.copy(entry.restLocalQuat);
  }
  if (Math.abs(angleRad) < 1e-5) return;
  _tmpWorldAxis.set(wx, wy, wz).normalize().applyQuaternion(entry.invRestWorldQuat);
  _tmpDeltaQuat.setFromAxisAngle(_tmpWorldAxis, angleRad);
  if (resetFirst) {
    entry.bone.quaternion.copy(entry.restLocalQuat).multiply(_tmpDeltaQuat);
  } else {
    entry.bone.quaternion.multiply(_tmpDeltaQuat);
  }
}

function findRigBone(root: THREE.Object3D, candidates: readonly string[]): BoneRigEntry | null {
  let found: THREE.Bone | null = null;
  const lowerCands = candidates.map((c) => c.toLowerCase());
  root.traverse((obj) => {
    if (found || !(obj as THREE.Bone).isBone) return;
    const b = obj as THREE.Bone;
    const n = b.name.toLowerCase().replace(/^mixamorig:?/, '');
    for (const c of lowerCands) {
      if (n === c) {
        found = b;
        return;
      }
    }
  });
  if (!found) return null;
  const bone = found as THREE.Bone;
  const worldQ = new THREE.Quaternion();
  bone.getWorldQuaternion(worldQ);
  return {
    bone,
    restLocalQuat: bone.quaternion.clone(),
    invRestWorldQuat: worldQ.invert(),
  };
}

/** One record per constructed stage, so the R1 QA hooks can find the live one at call time. */
type QaStageOwner = { stage: StageNextRenderer; lastFrameAt: number };
const QA_STAGE_OWNERS: QaStageOwner[] = [];
let qaHooksInstalled = false;

function liveQaStage(): StageNextRenderer | null {
  let best: QaStageOwner | null = null;
  for (const owner of QA_STAGE_OWNERS) {
    if (!best || owner.lastFrameAt > best.lastFrameAt) best = owner;
  }
  return best && best.lastFrameAt > 0 ? best.stage : null;
}

export class StageNextRenderer {
  private renderer: THREE.WebGLRenderer;
  private composer: EffectComposer;
  private gtaoPass: ShaderPass;
  private bloomPass: UnrealBloomPass;
  private smaaPass: SMAAPass;
  private scene: THREE.Scene;
  private skyMesh: THREE.Mesh;
  private cloudDome: THREE.Mesh;
  private camera: THREE.PerspectiveCamera;
  private sunLight: THREE.DirectionalLight;
  private hemiLight: THREE.HemisphereLight;
  private pointLights: THREE.PointLight[] = [];

  private texLoader = new THREE.TextureLoader();
  private gltfLoader = new GLTFLoader();
  private modelTemplates = new Map<ModelKey, THREE.Group>();
  private modelLoading = new Set<ModelKey>();
  private modelFailed = new Set<ModelKey>();
  private animClips = new Map<AnimKey, THREE.AnimationClip>();
  private animLoading = new Set<AnimKey>();
  private outdoorPropsReady = false;

  private materials: Record<BucketKey, THREE.Material>;
  private pbrAsphalt: THREE.MeshPhysicalMaterial;
  private shopWinUniforms = {
    uTime: { value: 0 },
    uNight: { value: 0 },
  };
  private decorUniforms = {
    uDaylight: { value: 1.0 },
    uMinOfDay: { value: 780.0 },
    uDepthBayTex: { value: null as THREE.Texture | null },
    uHasDepthBay: { value: 0.0 },
    uCamOffsetX: { value: 0.0 },
  };
  private realPhotoCache = new Map<string, { tex: THREE.Texture; ready: boolean }>();
  private asphaltUniforms = {
    uWetness: { value: 0.25 },
    uTime: { value: 0 },
  };

  private staticGroup = new THREE.Group();
  private volumetricGroup = new THREE.Group();
  private scrollGroup = new THREE.Group();
  private southBoulevardGroup = new THREE.Group();
  private glbOutdoorGroup = new THREE.Group();
  private glbIndoorGroup = new THREE.Group();
  private actorRootGroup = new THREE.Group();
  private fallbackDynGroup = new THREE.Group();
  private vehicleRootGroup = new THREE.Group();
  private rainPoints: THREE.Points | null = null;

  private riggedActors = new Map<string, RiggedActorEntry>();
  private vehiclePool = new Map<string, VehicleInstance>();
  private vanPool = new Map<string, VanInstance>();
  private trafficSim = new StreetTrafficSim();
  private deliveryFleet: DeliveryFleet | null = null;
  private deliveryFleetKey = '';
  private deliveryVans: VehicleBody[] = [];
  private deliveryActorsScratch: VehicleActor[] = [];
  private deliveryColliders: BoxCollider2D[] = [];
  private deliveryColliderPool: BoxCollider2D[] = [];
  private stepCollidersScratch: BoxCollider2D[] = [];

  private builtScene: BuiltScene3D | null = null;
  private lastSceneKey = '';
  private physics = new StagePhysicsWorld(256);
  private dynBuilder = new MeshBuilder(16000, 36000);
  private pickBoxes: { ch: number; name: string; min: [number, number, number]; max: [number, number, number] }[] = [];

  private camMode: CameraMode = 'cinema';
  private az = 0.86;
  private el = 0.085;
  private dist = 7.2;
  private userOrbited = false;
  private roamOffsetX = 0;
  private roamOffsetZ = 0;
  private panOffsetX = 0;
  private panOffsetZ = 0;
  private hasManualRoam = false;
  private smoothCamPos = new THREE.Vector3(5, 2.2, 7);
  private smoothCamTarget = new THREE.Vector3(0, 1.45, 0.8);
  private camInitialized = false;

  private cssW = 1;
  private cssH = 1;
  private dpr = 1;
  private wetness = 0.24;
  private frameNo = 0;
  private rebuildCount = 0;
  private qualityTier: 'T0' | 'T1' | 'T2' = 'T0';
  private tierOverride: string | null = null;
  private emaFrameMs = 8.0;
  private frameHist: number[] = [];
  private perfChip: HTMLDivElement | null = null;
  private perfChipAt = -1;
  private disposed = false;
  private qaOwner: QaStageOwner | null = null;

  constructor(canvas: HTMLCanvasElement) {
    this.qaOwner = { stage: this, lastFrameAt: 0 };
    QA_STAGE_OWNERS.push(this.qaOwner);
    this.installQaHooks();
    const search = typeof window !== 'undefined' ? window.location.search : '';
    this.tierOverride = search ? new URLSearchParams(search).get('perf') : null;
    const initTier = createInitialTierState(this.tierOverride);
    this.qualityTier = initTier.tier;

    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: false, // Handled cleanly by HDR HalfFloat target + SMAAPass
      powerPreference: 'high-performance',
      stencil: false,
    });
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 0.94;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.info.autoReset = false;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color('#4a7eb8');
    this.scene.fog = new THREE.FogExp2('#88a8cc', 0.0016);

    this.camera = new THREE.PerspectiveCamera(44, 16 / 9, 0.15, 220);

    // 1. Physically-Graded HDR Atmosphere Dome (Rich Carolina Cobalt -> Golden-Hour Peach, Zero Horizon Whiteout!)
    const skyGeo = new THREE.SphereGeometry(195, 32, 20);
    const skyMat = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      uniforms: {
        uDaylight: { value: 1.0 },
        uDusk: { value: 0.0 },
        uRain: { value: 0.0 },
        uSunDir: { value: new THREE.Vector3(0.55, 0.34, -0.55).normalize() },
      },
      vertexShader: /* glsl */ `
        varying vec3 vDir;
        void main() {
          vDir = normalize(position);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uDaylight;
        uniform float uDusk;
        uniform float uRain;
        uniform vec3 uSunDir;
        varying vec3 vDir;
        void main() {
          vec3 d = normalize(vDir);
          float h = clamp(d.y, 0.0, 1.0);

          // Crisp saturated daytime sky gradient (deep cobalt zenith -> azure mid -> soft horizon)
          vec3 dayZenith  = vec3(0.08, 0.24, 0.58);
          vec3 dayMid     = vec3(0.19, 0.44, 0.78);
          vec3 dayHorizon = vec3(0.52, 0.70, 0.88);
          vec3 dayCol = mix(dayHorizon, mix(dayMid, dayZenith, smoothstep(0.08, 0.46, h)), smoothstep(0.0, 0.11, h));

          // Golden-hour Vice/Carolinas sunset gradient (royal cobalt-indigo upper sky -> warm amber horizon)
          vec3 duskZenith  = vec3(0.07, 0.16, 0.40);
          vec3 duskMid     = vec3(0.20, 0.34, 0.62);
          vec3 duskHorizon = vec3(0.86, 0.52, 0.28);
          vec3 duskCol = mix(duskHorizon, mix(duskMid, duskZenith, smoothstep(0.08, 0.45, h)), smoothstep(0.0, 0.10, h));

          // Deep midnight sky
          vec3 nightZenith  = vec3(0.015, 0.025, 0.055);
          vec3 nightHorizon = vec3(0.045, 0.070, 0.135);
          vec3 nightCol = mix(nightHorizon, nightZenith, smoothstep(0.0, 0.55, h));

          vec3 litSky = mix(dayCol, duskCol, clamp(uDusk * 0.92, 0.0, 0.92));
          vec3 overcast = vec3(0.34, 0.38, 0.44) * (0.4 + 0.6 * uDaylight);
          litSky = mix(litSky, overcast, uRain * 0.78);
          vec3 sky = mix(nightCol, litSky, smoothstep(0.04, 0.38, uDaylight));

          // Subtle directional golden sun glow & crisp solar disc (pure multiplies — zero GLSL pow(0) NaN!)
          float sunAmt = clamp(dot(d, normalize(uSunDir)), 0.0, 1.0);
          float s2 = sunAmt * sunAmt;
          float s4 = s2 * s2;
          float s16 = s4 * s4 * s4 * s4;
          sky += vec3(0.95, 0.66, 0.36) * s16 * 0.24 * uDaylight * (1.0 - uRain);
          sky += vec3(1.15, 0.96, 0.76) * smoothstep(0.9985, 0.9996, sunAmt) * uDaylight * (1.0 - uRain);

          gl_FragColor = vec4(sky, 1.0);
        }
      `,
    });
    this.skyMesh = new THREE.Mesh(skyGeo, skyMat);
    this.scene.add(this.skyMesh);

    const cloudGeo = new THREE.SphereGeometry(175, 32, 16, 0, Math.PI * 2, 0, Math.PI * 0.48);
    const cloudMat = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      transparent: true,
      depthWrite: false,
      uniforms: {
        uTime: { value: 0 },
        uDaylight: { value: 1 },
        uDusk: { value: 0 },
        uSunDir: { value: new THREE.Vector3(0.5, 0.4, -0.6) },
      },
      vertexShader: /* glsl */ `
        varying vec3 vDir;
        void main() {
          vDir = normalize(position);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uTime;
        uniform float uDaylight;
        uniform float uDusk;
        uniform vec3 uSunDir;
        varying vec3 vDir;
        float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
        float noise(vec2 p) {
          vec2 i = floor(p); vec2 f = fract(p);
          f = f * f * (3.0 - 2.0 * f);
          return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
                     mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
        }
        float fbm(vec2 p) {
          float v = 0.0; float a = 0.5;
          for (int i = 0; i < 4; i++) { v += a * noise(p); p *= 2.03; a *= 0.5; }
          return v;
        }
        void main() {
          if (vDir.y < 0.03) discard;
          vec2 uv = vDir.xz / max(vDir.y + 0.18, 0.18) * 1.45 + vec2(uTime * 0.004, uTime * 0.0015);
          float n = fbm(uv);
          float nLit = fbm(uv + normalize(uSunDir.xz + vec2(1e-4)) * 0.08);
          float d = smoothstep(0.47, 0.74, n) * smoothstep(0.03, 0.22, vDir.y);
          if (d < 0.01) discard;
          float selfLit = clamp(0.55 + (n - nLit) * 3.2, 0.25, 1.15);
          vec3 dayCol = mix(vec3(0.70, 0.76, 0.86), vec3(1.04, 1.02, 0.98), selfLit);
          vec3 duskCol = mix(vec3(0.36, 0.30, 0.44), vec3(1.18, 0.62, 0.34), selfLit);
          vec3 nightCol = vec3(0.06, 0.08, 0.13) * selfLit;
          vec3 c = mix(nightCol, mix(dayCol, duskCol, uDusk * 0.88), smoothstep(0.05, 0.45, uDaylight));
          gl_FragColor = vec4(c, d * (0.25 + 0.55 * uDaylight));
        }
      `,
    });
    this.cloudDome = new THREE.Mesh(cloudGeo, cloudMat);
    this.scene.add(this.cloudDome);

    // 2. Key Directional Sun/Moon Shadow Caster (4096x4096 crisp PCFSoftShadowMap!) + Hemisphere Fill
    this.hemiLight = new THREE.HemisphereLight('#b8d4f4', '#3d352e', 0.72);
    this.scene.add(this.hemiLight);

    this.sunLight = new THREE.DirectionalLight('#fff0d4', 3.4);
    this.sunLight.position.set(16, 18, 12);
    this.sunLight.castShadow = true;
    const isMobileScreen = typeof window !== 'undefined' && window.innerWidth <= 768;
    const shSize = this.qualityTier === 'T2' ? 1024 : isMobileScreen ? 2048 : 4096;
    this.sunLight.shadow.mapSize.set(shSize, shSize);
    this.sunLight.shadow.camera.near = 1.0;
    this.sunLight.shadow.camera.far = 68.0;
    const d = 14.5;
    this.sunLight.shadow.camera.left = -d;
    this.sunLight.shadow.camera.right = d;
    this.sunLight.shadow.camera.top = d;
    this.sunLight.shadow.camera.bottom = -d;
    this.sunLight.shadow.bias = -0.00022;
    this.sunLight.shadow.normalBias = 0.014;
    this.scene.add(this.sunLight);
    this.scene.add(this.sunLight.target);

    // 8 dynamic warm 2200K streetlamps / interior sconces
    for (let i = 0; i < 8; i++) {
      const pl = new THREE.PointLight('#ffca7a', 0, 13.5, 1.6);
      this.scene.add(pl);
      this.pointLights.push(pl);
    }

    // 3. Full 8-Set 1024x1024 CC0 Poly Haven Photogrammetry Materials (`diff` + `nor` + `rough`)
    const maxAniso = Math.min(8, this.renderer.capabilities.getMaxAnisotropy());
    const loadMap = (url: string, isColor: boolean) => {
      const t = this.texLoader.load(url);
      t.wrapS = THREE.RepeatWrapping;
      t.wrapT = THREE.RepeatWrapping;
      t.anisotropy = maxAniso;
      t.colorSpace = isColor ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      return t;
    };

    const makePbrSet = (
      folder: string,
      opts: { rough: number; metal?: number; normScale?: number; envInt?: number; clearcoat?: number },
    ) => {
      const ns = opts.normScale ?? 1.0;
      return new THREE.MeshPhysicalMaterial({
        vertexColors: true,
        map: loadMap(`/world/pbr/${folder}/diff.jpg`, true),
        normalMap: loadMap(`/world/pbr/${folder}/nor.jpg`, false),
        normalScale: new THREE.Vector2(ns, ns),
        roughnessMap: loadMap(`/world/pbr/${folder}/rough.jpg`, false),
        roughness: opts.rough,
        metalness: opts.metal ?? 0.03,
        clearcoat: opts.clearcoat ?? 0.0,
        clearcoatRoughness: 0.22,
        envMapIntensity: opts.envInt ?? 0.85,
      });
    };

    this.pbrAsphalt = makePbrSet('asphalt', {
      rough: 0.72,
      metal: 0.05,
      normScale: 1.15,
      envInt: 1.45,
      clearcoat: 0.35,
    });
    const asphU = this.asphaltUniforms;
    this.pbrAsphalt.onBeforeCompile = (shader) => {
      shader.uniforms.uWetness = asphU.uWetness;
      shader.uniforms.uTime = asphU.uTime;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vWorldP;')
        .replace(
          '#include <worldpos_vertex>',
          '#include <worldpos_vertex>\nvWorldP = (modelMatrix * vec4(transformed, 1.0)).xyz;',
        );
      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>
          varying vec3 vWorldP;
          uniform float uWetness;
          float asphHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
          float asphNoise(vec2 p) {
            vec2 i = floor(p); vec2 f = fract(p); f = f * f * (3.0 - 2.0 * f);
            return mix(mix(asphHash(i), asphHash(i + vec2(1.0, 0.0)), f.x),
                       mix(asphHash(i + vec2(0.0, 1.0)), asphHash(i + vec2(1.0, 1.0)), f.x), f.y);
          }`,
        )
        .replace(
          '#include <roughnessmap_fragment>',
          `#include <roughnessmap_fragment>
          float puddleN = asphNoise(vWorldP.xz * 0.42) * 0.65 + asphNoise(vWorldP.xz * 1.15) * 0.35;
          float puddleMask = smoothstep(0.50, 0.72, puddleN) * uWetness;
          float tt1 = (abs(vWorldP.z - 2.85) - 0.72) * 3.5;
          float tt2 = (abs(vWorldP.z - 4.55) - 0.72) * 3.5;
          float tireTrack = exp(-tt1 * tt1) + exp(-tt2 * tt2);
          roughnessFactor = mix(roughnessFactor, 0.32, clamp(tireTrack * 0.45, 0.0, 0.45));
          roughnessFactor = mix(roughnessFactor, 0.035, clamp(puddleMask * 1.15, 0.0, 0.96));
          diffuseColor.rgb *= mix(1.0, 0.56, clamp(puddleMask + uWetness * 0.35, 0.0, 0.85));`,
        );
    };

    // 3D Interior-Mapped Storefront & Apartment Window Material (`shopWindow`)
    const shopWindowMat = new THREE.MeshPhysicalMaterial({
      vertexColors: true,
      roughness: 0.06,
      metalness: 0.12,
      clearcoat: 0.92,
      clearcoatRoughness: 0.05,
      envMapIntensity: 1.65,
    });
    const swU = this.shopWinUniforms;
    shopWindowMat.onBeforeCompile = (shader) => {
      shader.uniforms.uTime = swU.uTime;
      shader.uniforms.uNight = swU.uNight;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vWinWorld;')
        .replace(
          '#include <worldpos_vertex>',
          '#include <worldpos_vertex>\nvWinWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;',
        );
      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>
          varying vec3 vWinWorld;
          uniform float uNight;
          float winHash(vec2 p) { return fract(sin(dot(p, vec2(41.3, 289.1))) * 43758.5453); }`,
        )
        .replace(
          '#include <emissivemap_fragment>',
          `#include <emissivemap_fragment>
          vec2 cellId = floor(vec2(vWinWorld.x * 0.75, vWinWorld.y * 0.55));
          float rnd = winHash(cellId);
          float roomLit = step(0.28, rnd + uNight * 0.45);
          vec2 localUv = fract(vec2(vWinWorld.x * 0.85, vWinWorld.y * 0.68));
          float ceilingGlow = smoothstep(0.45, 0.98, localUv.y);
          float shelfBand = step(0.22, fract(localUv.y * 3.0)) * 0.35 + 0.65;
          vec3 warmRoom = mix(vec3(0.95, 0.68, 0.36), vec3(1.0, 0.84, 0.62), fract(rnd * 7.3));
          vec3 coolRoom = vec3(0.10, 0.15, 0.22);
          vec3 interiorRad = mix(coolRoom, warmRoom * (0.42 + 0.55 * ceilingGlow) * shelfBand, roomLit);
          totalEmissiveRadiance += interiorRad * (0.24 + 0.48 * uNight) * clamp(diffuseColor.rgb, vec3(0.15), vec3(0.95));
          diffuseColor.rgb *= 0.20;`,
        );
    };

    this.materials = {
      brick: makePbrSet('brick', { rough: 0.84, normScale: 1.25, envInt: 0.65 }),
      plaster: makePbrSet('plaster', { rough: 0.78, normScale: 0.95, envInt: 0.65 }),
      stone: makePbrSet('stone', { rough: 0.48, normScale: 0.85, envInt: 0.95, clearcoat: 0.18 }),
      concrete: makePbrSet('concrete', { rough: 0.74, normScale: 1.05, envInt: 0.72 }),
      woodFloor: makePbrSet('wood', { rough: 0.38, normScale: 0.85, envInt: 1.05, clearcoat: 0.35 }),
      woodDark: makePbrSet('wood', { rough: 0.52, normScale: 0.9, envInt: 0.85, clearcoat: 0.18 }),
      fabric: makePbrSet('fabric', { rough: 0.88, normScale: 0.95, envInt: 0.45 }),
      asphalt: this.pbrAsphalt,
      foliage: new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.62,
        metalness: 0.02,
        side: THREE.DoubleSide,
        envMapIntensity: 0.65,
      }),
      metal: new THREE.MeshPhysicalMaterial({
        vertexColors: true,
        roughness: 0.26,
        metalness: 0.86,
        clearcoat: 0.35,
        envMapIntensity: 1.45,
      }),
      glass: new THREE.MeshPhysicalMaterial({
        vertexColors: true,
        roughness: 0.05,
        metalness: 0.15,
        clearcoat: 1.0,
        envMapIntensity: 1.85,
      }),
      shopWindow: shopWindowMat,
      decor: new THREE.ShaderMaterial({
        uniforms: this.decorUniforms,
        vertexShader: /* glsl */ `
          attribute float aMatId;
          attribute vec3 color;
          varying vec2 vUv;
          varying vec3 vCol;
          varying float vMatId;
          void main() {
            vUv = uv;
            vCol = color;
            vMatId = aMatId;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          }
        `,
        fragmentShader: /* glsl */ `
          uniform float uDaylight;
          uniform float uMinOfDay;
          uniform sampler2D uDepthBayTex;
          uniform float uHasDepthBay;
          uniform float uCamOffsetX;
          varying vec2 vUv;
          varying vec3 vCol;
          varying float vMatId;
          void main() {
            int mid = int(floor(vMatId + 0.5));
            vec3 c = vCol;
            if (mid == 31) {
              // MAT.DEPTH_BAY: True 3D Architectural Warm Recessed Back-Hallway (wood floor, brick walls, warm ceiling pendant)
              vec2 p = vUv * 2.0 - 1.0;
              float depthX = 1.0 - smoothstep(0.0, 0.72, abs(p.x));
              bool isFloor = vUv.y < 0.24 + 0.06 * depthX;
              bool isCeil = vUv.y > 0.84 - 0.05 * depthX;
              bool isSideWall = abs(p.x) > 0.62;
              vec3 brickBack = vec3(0.20, 0.12, 0.09);
              vec3 brickSide = vec3(0.25, 0.15, 0.11) * (0.75 + 0.25 * abs(p.x));
              vec3 woodFlr = vec3(0.28, 0.19, 0.12) * (0.75 + 0.25 * fract(vUv.x * 14.0));
              vec3 ceilCol = vec3(0.14, 0.12, 0.11);
              c = isFloor ? woodFlr : (isCeil ? ceilCol : (isSideWall ? brickSide : brickBack));
              // Warm recessed ceiling pendant light pool in the back hallway
              float lampDist = length(vec2(p.x * 0.85, (vUv.y - 0.74) * 1.4));
              c += vec3(0.65, 0.44, 0.22) * exp(-lampDist * lampDist * 4.2);
              // Subtle counter/shelving silhouette in back room
              if (!isFloor && !isSideWall && vUv.y < 0.44 && abs(p.x) < 0.48) {
                c = vec3(0.14, 0.10, 0.075);
              }
              float archVig = smoothstep(0.0, 0.10, vUv.x) * smoothstep(1.0, 0.90, vUv.x) * smoothstep(1.0, 0.90, vUv.y);
              c *= (0.58 + 0.42 * archVig) * (0.72 + 0.28 * uDaylight);
            } else if (mid == 19) {
              // MAT.WINDOW_PORTAL: live Carolina outdoor sky + Blue Ridge ridge + sunlit foliage crown
              float h = clamp(vUv.y, 0.0, 1.0);
              vec3 daySky = mix(vec3(0.54, 0.72, 0.88), vec3(0.18, 0.42, 0.74), smoothstep(0.32, 0.96, h));
              vec3 nightSky = mix(vec3(0.05, 0.08, 0.15), vec3(0.02, 0.03, 0.07), h);
              vec3 skyC = mix(nightSky, daySky, clamp(uDaylight, 0.0, 1.0));
              float ridge = 0.30 + 0.07 * sin(vUv.x * 7.5 + 0.6) + 0.03 * sin(vUv.x * 17.0);
              float trees = 0.22 + 0.05 * sin(vUv.x * 19.0 + 1.4) + 0.03 * cos(vUv.x * 31.0);
              vec3 mountainC = mix(vec3(0.04, 0.06, 0.11), vec3(0.28, 0.40, 0.56), uDaylight);
              vec3 foliageC = mix(vec3(0.03, 0.06, 0.04), vec3(0.16, 0.34, 0.18), uDaylight);
              c = skyC;
              if (h < ridge) c = mountainC;
              if (h < trees) c = foliageC;
            } else if (mid == 11 || mid == 23 || mid == 39) {
              // MAT.CHALKBOARD / MAT.SIGNBOARD / MAT.MENU_BOARD: dark espresso slate board with 2-column chalk menu
              vec3 slate = vec3(0.085, 0.10, 0.115);
              float border = step(vUv.x, 0.035) + step(0.965, vUv.x) + step(vUv.y, 0.05) + step(0.95, vUv.y);
              float rowY = fract(vUv.y * 7.0);
              float header = step(0.78, vUv.y) * step(vUv.y, 0.87) * step(0.24, vUv.x) * step(vUv.x, 0.76);
              float colMask = (step(0.10, vUv.x) * step(vUv.x, 0.46)) + (step(0.54, vUv.x) * step(vUv.x, 0.90));
              float textLine = step(0.40, rowY) * step(rowY, 0.58) * colMask * step(vUv.y, 0.72) * step(0.12, vUv.y);
              float dashGap = step(0.16, fract(vUv.x * 11.0 + floor(vUv.y * 7.0) * 1.7));
              c = slate;
              c = mix(c, vec3(0.36, 0.25, 0.16), clamp(border, 0.0, 1.0));
              c = mix(c, vec3(0.86, 0.82, 0.72), header * 0.85 + textLine * dashGap * 0.65);
            } else if (mid == 32) {
              // MAT.LOGO_DECAL: warm brushed brass / espresso emblem
              vec2 p = (vUv - 0.5) * 2.0;
              float ring = smoothstep(0.88, 0.82, length(p)) * smoothstep(0.68, 0.74, length(p));
              c = mix(vec3(0.14, 0.11, 0.09), vec3(0.76, 0.60, 0.32), ring + step(abs(p.y), 0.12) * step(abs(p.x), 0.52));
            } else if (mid == 12) {
              // MAT.ART_CANVAS: warm Carolina Blue Ridge oil painting with mat border
              float matB = step(vUv.x, 0.08) + step(0.92, vUv.x) + step(vUv.y, 0.08) + step(0.92, vUv.y);
              float hill1 = 0.44 + 0.10 * sin(vUv.x * 5.2 + 0.8);
              float hill2 = 0.30 + 0.08 * cos(vUv.x * 8.4 + 2.1);
              vec3 skyP = mix(vec3(0.82, 0.62, 0.44), vec3(0.36, 0.52, 0.68), clamp((vUv.y - 0.35) * 1.6, 0.0, 1.0));
              c = skyP;
              if (vUv.y < hill1) c = vec3(0.28, 0.36, 0.44);
              if (vUv.y < hill2) c = vec3(0.22, 0.32, 0.24);
              c = mix(c, vec3(0.84, 0.80, 0.73), clamp(matB, 0.0, 1.0));
            } else if (mid == 10) {
              // MAT.SCREEN: sleek dark monitor/TV display with subtle UI bars
              c = vec3(0.05, 0.08, 0.13);
              float bar = step(0.35, fract(vUv.y * 5.0)) * step(0.12, vUv.x) * step(vUv.x, 0.82);
              c += vec3(0.12, 0.24, 0.38) * bar * 0.45;
            } else if (mid == 21) {
              // MAT.CLOCK: ivory analog dial with live hour & minute hands
              vec2 p = (vUv - 0.5) * 2.0;
              float r = length(p);
              c = vec3(0.86, 0.83, 0.76);
              if (r > 0.88) c = vec3(0.20, 0.16, 0.13);
              float ang = atan(p.x, p.y);
              float minA = fract(uMinOfDay / 60.0) * 6.2831853 - 3.1415926;
              float hrA = fract(uMinOfDay / 720.0) * 6.2831853 - 3.1415926;
              if (r < 0.72 && abs(sin(ang - minA)) < 0.06 && cos(ang - minA) > 0.0) c = vec3(0.12, 0.12, 0.14);
              if (r < 0.50 && abs(sin(ang - hrA)) < 0.09 && cos(ang - hrA) > 0.0) c = vec3(0.12, 0.12, 0.14);
            }
            gl_FragColor = vec4(c, 1.0);
          }
        `,
      }),
      emissive: new THREE.MeshStandardMaterial({
        color: new THREE.Color('#52402a'),
        vertexColors: true,
        emissive: new THREE.Color('#ffbe6b'),
        emissiveIntensity: 0.56,
        roughness: 0.32,
      }),
      standard: new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.68,
        metalness: 0.04,
        envMapIntensity: 0.65,
      }),
    };

    // 4. HDR Ping-Pong RenderTargets (BOTH with dedicated DepthTextures so ping-pong swaps NEVER create a WebGL2 FBO feedback loop!)
    const hdrTarget = new THREE.WebGLRenderTarget(1280, 720, {
      type: THREE.HalfFloatType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
    });
    hdrTarget.depthTexture = new THREE.DepthTexture(1280, 720);
    hdrTarget.depthTexture.type = THREE.UnsignedIntType;

    this.composer = new EffectComposer(this.renderer, hdrTarget);
    const rt2Depth = new THREE.DepthTexture(1280, 720);
    rt2Depth.type = THREE.UnsignedIntType;
    this.composer.renderTarget2.depthTexture = rt2Depth;

    this.composer.addPass(new RenderPass(this.scene, this.camera));

    this.gtaoPass = new ShaderPass(GtaoBokehShader);
    this.gtaoPass.uniforms['tDepth'].value = hdrTarget.depthTexture;
    const origGtaoRender = this.gtaoPass.render.bind(this.gtaoPass);
    this.gtaoPass.render = (renderer, writeBuffer, readBuffer, deltaTime, maskActive) => {
      this.gtaoPass.uniforms['tDepth'].value = readBuffer.depthTexture;
      origGtaoRender(renderer, writeBuffer, readBuffer, deltaTime, maskActive);
    };
    this.composer.addPass(this.gtaoPass);

    this.bloomPass = new UnrealBloomPass(new THREE.Vector2(1280, 720), 0.20, 0.42, 1.12);
    this.composer.addPass(this.bloomPass);

    // SMAAPass operates in linear-srgb and must execute BEFORE OutputPass
    this.smaaPass = new SMAAPass();
    this.composer.addPass(this.smaaPass);

    this.composer.addPass(new OutputPass());

    this.scene.add(
      this.staticGroup,
      this.volumetricGroup,
      this.scrollGroup,
      this.southBoulevardGroup,
      this.glbOutdoorGroup,
      this.glbIndoorGroup,
      this.actorRootGroup,
      this.fallbackDynGroup,
      this.vehicleRootGroup,
    );

    if (typeof document !== 'undefined' && (Boolean(this.tierOverride) || search.includes('roam=1'))) {
      const chip = document.createElement('div');
      chip.style.cssText =
        'position:fixed;left:10px;bottom:10px;z-index:2000;pointer-events:none;' +
        'font:11px/1.45 ui-monospace,Menlo,monospace;color:#d8ff3e;background:rgba(8,10,12,0.84);' +
        'border:1px solid rgba(216,255,62,0.35);border-radius:6px;padding:6px 9px;white-space:pre;';
      document.body.appendChild(chip);
      this.perfChip = chip;
    }

    this.loadHdriEnvironment();
    this.preloadCoreGlbAssets();
    this.initRainSystem();
  }

  private loadHdriEnvironment(): void {
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    pmrem.compileEquirectangularShader();
    new RGBELoader().load(
      '/world/hdri/env.hdr',
      (hdr) => {
        if (this.disposed) {
          hdr.dispose();
          pmrem.dispose();
          return;
        }
        const envRT = pmrem.fromEquirectangular(hdr);
        this.scene.environment = envRT.texture;
        hdr.dispose();
        pmrem.dispose();
      },
      undefined,
      () => pmrem.dispose(),
    );
  }

  private ensureModelLoaded(key: ModelKey, onLoaded?: () => void): THREE.Group | null {
    const cached = this.modelTemplates.get(key);
    if (cached) return cached;
    if (this.modelLoading.has(key) || this.modelFailed.has(key)) return null;
    this.modelLoading.add(key);

    this.gltfLoader.load(
      MODEL_URLS[key],
      (gltf) => {
        this.modelLoading.delete(key);
        if (this.disposed) return;
        const root = gltf.scene;
        const maxAniso = Math.min(8, this.renderer.capabilities.getMaxAnisotropy());
        root.traverse((obj) => {
          const m = obj as THREE.Mesh;
          if (!m.isMesh) return;
          m.castShadow = true;
          m.receiveShadow = true;
          const mats = Array.isArray(m.material) ? m.material : [m.material];
          for (const mat of mats) {
            const sm = mat as THREE.MeshStandardMaterial;
            if (!sm) continue;
            if (sm.map) sm.map.anisotropy = maxAniso;
            if (sm.normalMap) sm.normalMap.anisotropy = maxAniso;
            // Ensure crisp shadow-casting leaf cutouts on botanical GLBs
            if (sm.transparent || sm.alphaMap || key.startsWith('tree_') || key === 'shrub' || key === 'fern') {
              if (sm.transparent || sm.alphaTest > 0) {
                sm.alphaTest = 0.42;
                sm.transparent = false;
                sm.side = THREE.DoubleSide;
                sm.needsUpdate = true;
              }
            }
          }
        });
        this.modelTemplates.set(key, root);
        onLoaded?.();
      },
      undefined,
      () => {
        this.modelLoading.delete(key);
        this.modelFailed.add(key);
      },
    );
    return null;
  }

  private ensureAnimClip(key: AnimKey): THREE.AnimationClip | null {
    const cached = this.animClips.get(key);
    if (cached) return cached;
    if (this.animLoading.has(key)) return null;
    this.animLoading.add(key);

    this.gltfLoader.load(
      ANIM_URLS[key],
      (gltf) => {
        this.animLoading.delete(key);
        if (this.disposed || !gltf.animations.length) return;
        const rawClip = gltf.animations[0];
        // Keep ONLY pure quaternion rotation tracks (strip .position & .scale so Hips never teleports or drifts!)
        const rotTracks: THREE.KeyframeTrack[] = [];
        for (const tr of rawClip.tracks) {
          if (!tr.name.endsWith('.quaternion')) continue;
          const cleanName = tr.name.replace(/^.*\|/, '').replace(/^Armature\./, '');
          const clonedTr = tr.clone();
          clonedTr.name = cleanName;
          rotTracks.push(clonedTr);
        }
        const cleanClip = new THREE.AnimationClip(key, rawClip.duration, rotTracks);
        this.animClips.set(key, cleanClip);
      },
      undefined,
      () => {
        this.animLoading.delete(key);
      },
    );
    return null;
  }

  private preloadCoreGlbAssets(): void {
    const checkOutdoorReady = () => {
      if (
        !this.outdoorPropsReady &&
        (this.modelTemplates.has('tree_oak') || this.modelTemplates.has('tree_coastal')) &&
        this.modelTemplates.has('street_lamp') &&
        this.modelTemplates.has('fire_hydrant')
      ) {
        this.outdoorPropsReady = true;
        this.lastSceneKey = ''; // Single clean swap once core outdoor props are ready
      }
    };

    const coreKeys: ModelKey[] = [
      'char_f1',
      'char_f2',
      'char_f3',
      'char_m1',
      'char_male',
      'char_m3',
      'car_sedan',
      'car_suv',
      'car_gt',
      'tree_coastal',
      'tree_oak',
      'shrub',
      'potted_plant',
      'fern',
      'street_lamp',
      'fire_hydrant',
      'trash_can',
      'bench',
      'street_seating',
      'manhole',
    ];
    for (const k of coreKeys) {
      this.ensureModelLoaded(k, checkOutdoorReady);
    }
    const animKeys: AnimKey[] = ['m_walk', 'f_walk', 'm_idle', 'f_idle', 'm_talk', 'f_talk', 'm_jog', 'f_jog'];
    for (const ak of animKeys) {
      this.ensureAnimClip(ak);
    }
  }

  private populateOutdoorGlbProps(kind: string, hubSlug: string, residentIdx: number): void {
    this.glbOutdoorGroup.clear();
    if (kind !== 'street' && kind !== 'park' && kind !== 'attraction') return;

    const isCoast = COASTAL_HUBS.has(hubSlug.toLowerCase());
    const primaryTreeKey: ModelKey = isCoast ? 'tree_coastal' : 'tree_oak';
    const secondaryTreeKey: ModelKey = isCoast ? 'tree_oak' : 'tree_coastal';

    const addProp = (
      key: ModelKey,
      x: number,
      y: number,
      z: number,
      rotY = 0,
      scale = 1.0,
      parent: THREE.Group = this.glbOutdoorGroup,
    ) => {
      const tpl = this.ensureModelLoaded(key, () => {
        this.populateOutdoorGlbProps(kind, hubSlug, residentIdx);
      });
      if (!tpl) return;
      const inst = tpl.clone(true);
      inst.position.set(x, y, z);
      inst.rotation.y = rotY;
      inst.scale.setScalar(scale);
      parent.add(inst);
    };

    if (kind === 'street') {
      // Strictly 18.0m tile-periodic across k in [-2..2] (zero k-dependent variation so baseCell shifts are 100% invisible!)
      const tileSeed = Math.abs(residentIdx * 17 + 31);
      for (const k of [-2, -1, 0, 1, 2]) {
        const ox = k * 18.0;
        addProp(primaryTreeKey, ox - 5.4, 0.08, 0.88, (tileSeed % 7) * 0.9, 0.70);
        addProp(secondaryTreeKey, ox + 5.15, 0.08, 0.88, ((tileSeed + 3) % 7) * 0.9, 0.68);
        addProp('street_lamp', ox - 4.5, 0.08, 0.85, 0, 0.88);
        addProp('street_lamp', ox + 4.5, 0.08, 0.85, 0, 0.88);
        addProp('fire_hydrant', ox - 7.60, 0.10, 0.96, Math.PI * 0.5, 0.90);
        addProp('bench', ox - 1.55, 0.10, -2.58, 0, 1.02);
        addProp('potted_plant', ox + 0.55, 0.10, -2.88, (tileSeed % 5) * 0.6, 0.82);
        addProp('potted_plant', ox - 6.85, 0.10, -2.88, ((tileSeed + 2) % 5) * 0.6, 0.80);
        addProp('manhole', ox - 2.2, 0.008, 3.65, 0.4, 1.0);
        addProp('street_seating', ox + 3.45, 0.10, -2.55, 0, 0.72);

        // Opposite South sidewalk (z >= 7.65, strictly 18.0m periodic and clear of Cinema camera!)
        addProp(secondaryTreeKey, ox - 3.2, 0.08, 8.35, 1.5, 0.76);
        addProp(primaryTreeKey, ox + 6.2, 0.08, 8.35, 0.4, 0.74);
        addProp('street_lamp', ox + 1.2, 0.08, 7.65, Math.PI, 0.88);
        addProp('shrub', ox - 6.8, 0.08, 8.25, 0.2, 0.52);
      }
    } else {
      // Park / Historic Landmark Plaza photogrammetry trees, benches, lamps & planters
      addProp(primaryTreeKey, -5.8, 0.0, -3.6, 0.4, 1.12);
      addProp(secondaryTreeKey, 5.9, 0.0, -3.4, 2.1, 1.08);
      addProp(primaryTreeKey, -7.2, 0.0, 2.6, 1.2, 0.96);
      addProp(secondaryTreeKey, 7.0, 0.0, 2.8, 3.8, 1.02);
      addProp('shrub', -3.6, 0.0, -2.8, 0.3, 0.65);
      addProp('shrub', 3.8, 0.0, -2.8, 1.9, 0.65);
      addProp('bench', -3.15, 0.02, -1.26, 0.16, 1.1);
      addProp('bench', 2.65, 0.02, -1.22, -0.12, 1.1);
      addProp('street_lamp', -4.6, 0.0, 0.9, 0, 0.92);
      addProp('street_lamp', 4.6, 0.0, 0.9, 0, 0.92);
    }
  }

  private populateSouthBoulevardArchitecture(hubSlug: string, residentIdx: number): void {
    disposeGroupGeos(this.southBoulevardGroup);
    const tileMb = new MeshBuilder(4000, 10000);

    // Non-overlapping South sidewalk slab (z = 7.35..11.15, zero Z-fighting overlap with North road z <= 7.0!)
    tileMb.addBox(0, 0.04, 9.25, 18.0, 0.12, 3.8, { color: '#8a8882', mat: MAT.CONCRETE_POLISHED, roughness: 0.76 });

    // Strictly 18.0m-periodic South storefronts (3 buildings * 6.0m = 18.0m exact tileW!)
    const palette = COASTAL_HUBS.has(hubSlug.toLowerCase())
      ? ['#cbb8a2', '#b99b8a', '#9ab0ac', '#d2c29e', '#8e5140']
      : ['#7d3f32', '#9e8e7a', '#684436', '#b8b0a2', '#565f6b'];

    for (let i = 0; i < 3; i++) {
      const bx = -6.0 + i * 6.0;
      const seed = Math.abs(residentIdx * 13 + i * 29);
      const stories = 2 + (seed % 3);
      const bh = 3.2 + stories * 1.95;
      const bw = 5.55;
      const bd = 4.2;
      const bz = 11.6;
      const col = palette[(seed + i) % palette.length];
      const mat = i % 3 === 0 ? MAT.BRICK : i % 3 === 1 ? MAT.PLASTER : MAT.MARBLE;

      tileMb.addBox(bx, bh * 0.5, bz, bw, bh, bd, { color: col, mat, roughness: 0.76 });
      tileMb.addBox(bx, bh + 0.14, bz, bw + 0.24, 0.26, bd + 0.24, {
        color: '#cfc7b8',
        mat: MAT.PLASTER,
        roughness: 0.66,
      });
      const frontZ = bz - bd * 0.5 - 0.03;
      tileMb.addQuad(bx, 1.45, frontZ, bw * 0.68, 1.65, { color: '#ffd296', mat: MAT.SHOP_WINDOW, emissive: 0.85 }, [
        0,
        Math.PI,
        0,
      ]);
      for (let fl = 1; fl < stories; fl++) {
        const wy = 1.95 + fl * 1.95;
        for (const ox of [-bw * 0.24, bw * 0.24]) {
          tileMb.addQuad(
            bx + ox,
            wy,
            frontZ,
            0.86,
            1.12,
            { color: '#ffe0ae', mat: MAT.SHOP_WINDOW, emissive: 0.75 },
            [0, Math.PI, 0],
          );
        }
      }
    }

    const builtTile = tileMb.build();
    for (const k of [-2, -1, 0, 1, 2]) {
      const g = builtMeshToGroup(builtTile, this.materials, true, true, false);
      g.position.x = k * 18.0;
      this.southBoulevardGroup.add(g);
    }

    // Far-horizon asphalt & North sidewalk caps strictly outside staticMesh [-32..+32] (zero Z-fighting!)
    const capMb = new MeshBuilder(256, 512);
    for (const capX of [-62, 62]) {
      capMb.addBox(capX, -0.025, 3.85, 60, 0.04, 6.8, { color: '#22252a', mat: MAT.ASPHALT, roughness: 0.72 });
      capMb.addBox(capX, 0.04, -1.25, 60, 0.12, 4.1, { color: '#8e8c86', mat: MAT.CONCRETE_POLISHED, roughness: 0.76 });
    }
    this.southBoulevardGroup.add(builtMeshToGroup(capMb.build(), this.materials, false, true, false));
  }

  private populateIndoorGlbProps(kind: string, residentIdx: number): void {
    this.glbIndoorGroup.clear();
    if (kind === 'street' || kind === 'park' || kind === 'attraction') return;

    const addIndoor = (key: ModelKey, x: number, y: number, z: number, rotY = 0, scale = 1.0) => {
      const tpl = this.ensureModelLoaded(key, () => {
        this.populateIndoorGlbProps(kind, residentIdx);
      });
      if (!tpl) return;
      const inst = tpl.clone(true);
      inst.position.set(x, y, z);
      inst.rotation.y = rotY;
      inst.scale.setScalar(scale);
      this.glbIndoorGroup.add(inst);
    };

    // Non-colliding corner botanical planters & authentic hero tabletop props
    addIndoor('potted_plant', 4.15, 0.0, 1.25, residentIdx * 0.7, 0.94);
    addIndoor('potted_plant', -4.45, 0.0, -2.25, residentIdx * 1.1, 0.88);
    addIndoor('fern', 4.25, 0.0, -2.15, residentIdx * 1.3, 0.80);
    if (kind === 'cafe' || kind === 'bakery' || kind === 'store' || kind === 'bar') {
      addIndoor('cash_register', -2.65, 1.02, -1.95, 0.15, 0.92);
    } else if (kind === 'office' || kind === 'cowork' || kind === 'library') {
      addIndoor('bookshelf', 4.35, 0.0, -1.85, -Math.PI * 0.5, 0.95);
      addIndoor('laptop', 0.25, 0.76, -0.85, 0.2, 1.0);
    }
  }

  private getOrCreateRiggedActor(
    actorKey: string,
    dna: ReturnType<typeof resolveCharacterDna>,
    idx: number,
  ): RiggedActorEntry | null {
    const existing = this.riggedActors.get(actorKey);
    const wantFemale = dna.gender === 'f';
    const fModels: readonly ModelKey[] = ['char_f1', 'char_f2', 'char_f3'];
    // char_m2 only has a bald scalp shell under its Wolf3D_Hair node (408 verts,
    // tight to the skull), so it renders as a bald head. char_male carries a real
    // 809-vert hair mesh on the same rig, so the male rotation stays hair-covered.
    const mModels: readonly ModelKey[] = ['char_m1', 'char_male', 'char_m3'];
    const modelKey: ModelKey = wantFemale
      ? fModels[Math.abs(idx) % fModels.length]
      : mModels[Math.abs(idx) % mModels.length];

    if (existing && existing.archetype === modelKey) {
      existing.lastFrameUsed = this.frameNo;
      return existing;
    }
    if (existing) {
      this.actorRootGroup.remove(existing.root);
      this.riggedActors.delete(actorKey);
    }

    const tpl = this.modelTemplates.get(modelKey);
    if (!tpl) {
      this.ensureModelLoaded(modelKey);
      return null;
    }

    const clonedScene = SkeletonUtils.clone(tpl) as THREE.Group;
    const wrapper = new THREE.Group();
    wrapper.add(clonedScene);
    wrapper.updateMatrixWorld(true);

    const hatMeshes: THREE.Object3D[] = [];
    const beardMeshes: THREE.Object3D[] = [];
    const hairMeshes: THREE.Object3D[] = [];
    clonedScene.traverse((obj) => {
      const nl = obj.name.toLowerCase();
      if (nl.includes('headwear')) hatMeshes.push(obj);
      if (nl.includes('beard')) beardMeshes.push(obj);
      if (nl.includes('wolf3d_hair') || nl === 'hair') hairMeshes.push(obj);
      const sm = obj as THREE.SkinnedMesh;
      if (!sm.isMesh) return;
      sm.castShadow = true;
      sm.receiveShadow = true;
      sm.frustumCulled = false;
      if (Array.isArray(sm.material)) {
        sm.material = sm.material.map((m) => m.clone());
      } else if (sm.material) {
        sm.material = sm.material.clone();
      }
    });

    const hips = findRigBone(clonedScene, ['hips']);
    const spine = findRigBone(clonedScene, ['spine']);
    const spine1 = findRigBone(clonedScene, ['spine1', 'spine2']);
    const neck = findRigBone(clonedScene, ['neck']);
    const head = findRigBone(clonedScene, ['head']);
    const leftArm = findRigBone(clonedScene, ['leftarm']);
    const leftForeArm = findRigBone(clonedScene, ['leftforearm']);
    const rightArm = findRigBone(clonedScene, ['rightarm']);
    const rightForeArm = findRigBone(clonedScene, ['rightforearm']);
    const leftUpLeg = findRigBone(clonedScene, ['leftupleg']);
    const leftLeg = findRigBone(clonedScene, ['leftleg']);
    const leftFoot = findRigBone(clonedScene, ['leftfoot']);
    const rightUpLeg = findRigBone(clonedScene, ['rightupleg']);
    const rightLeg = findRigBone(clonedScene, ['rightleg']);
    const rightFoot = findRigBone(clonedScene, ['rightfoot']);

    let restArmAdduct = 0.56;
    if (leftArm && leftForeArm) {
      const pArm = new THREE.Vector3();
      const pFore = new THREE.Vector3();
      leftArm.bone.getWorldPosition(pArm);
      leftForeArm.bone.getWorldPosition(pFore);
      const armDir = pFore.sub(pArm).normalize();
      // Exact angle from straight down (0, -1, 0), leaving a natural 7.5-deg anatomical clearance from ribs!
      const spreadFromDown = Math.acos(clamp(-armDir.y, -1, 1));
      restArmAdduct = clamp(spreadFromDown - 0.13, 0.0, 1.48);
    }

    let hipsWorldRestY = 0.94;
    if (hips) {
      const hp = new THREE.Vector3();
      hips.bone.getWorldPosition(hp);
      hipsWorldRestY = clamp(hp.y, 0.68, 1.12);
    }

    // Attach lightweight handheld 3D smartphone, ceramic coffee mug, stage mic, drumsticks & electric guitar
    const phoneProp = new THREE.Mesh(
      new THREE.BoxGeometry(0.072, 0.012, 0.145),
      new THREE.MeshStandardMaterial({
        color: '#12161d',
        emissive: new THREE.Color('#6ca8ff'),
        emissiveIntensity: 0.45,
        roughness: 0.2,
        metalness: 0.7,
      }),
    );
    phoneProp.visible = false;
    const mugProp = new THREE.Mesh(
      new THREE.CylinderGeometry(0.042, 0.036, 0.095, 14),
      new THREE.MeshStandardMaterial({ color: '#f2ece1', roughness: 0.28 }),
    );
    mugProp.visible = false;

    const micProp = new THREE.Group();
    const micHandle = new THREE.Mesh(
      new THREE.CylinderGeometry(0.014, 0.011, 0.15, 10),
      new THREE.MeshStandardMaterial({ color: '#1b1e24', roughness: 0.35, metalness: 0.75 }),
    );
    const micGrille = new THREE.Mesh(
      new THREE.SphereGeometry(0.024, 12, 10),
      new THREE.MeshStandardMaterial({ color: '#cfd8e2', roughness: 0.22, metalness: 0.92 }),
    );
    micGrille.position.y = 0.085;
    micProp.add(micHandle, micGrille);
    micProp.visible = false;

    const stickGeo = new THREE.CylinderGeometry(0.005, 0.007, 0.38, 8);
    const stickMat = new THREE.MeshStandardMaterial({ color: '#d8b47c', roughness: 0.42 });
    const drumstickL = new THREE.Mesh(stickGeo, stickMat);
    const drumstickR = new THREE.Mesh(stickGeo, stickMat);
    drumstickL.rotation.x = Math.PI * 0.5;
    drumstickR.rotation.x = Math.PI * 0.5;
    drumstickL.position.set(0, 0.02, 0.16);
    drumstickR.position.set(0, 0.02, 0.16);
    drumstickL.visible = false;
    drumstickR.visible = false;

    const guitarProp = new THREE.Group();
    const gBodyCol = Math.abs(idx) % 2 === 0 ? '#c82834' : '#e08228';
    const gBodyMat = new THREE.MeshPhysicalMaterial({
      color: gBodyCol,
      roughness: 0.18,
      metalness: 0.25,
      clearcoat: 1.0,
      clearcoatRoughness: 0.08,
    });
    const gLowerBout = new THREE.Mesh(new THREE.CylinderGeometry(0.165, 0.165, 0.044, 18), gBodyMat);
    gLowerBout.rotation.x = Math.PI * 0.5;
    gLowerBout.position.set(-0.11, -0.08, 0.16);
    const gUpperBout = new THREE.Mesh(new THREE.CylinderGeometry(0.125, 0.125, 0.044, 16), gBodyMat);
    gUpperBout.rotation.x = Math.PI * 0.5;
    gUpperBout.position.set(0.04, -0.01, 0.16);
    const gPickguard = new THREE.Mesh(
      new THREE.CylinderGeometry(0.105, 0.105, 0.048, 14),
      new THREE.MeshStandardMaterial({ color: '#f5f1e6', roughness: 0.25 }),
    );
    gPickguard.rotation.x = Math.PI * 0.5;
    gPickguard.position.set(-0.04, -0.05, 0.163);
    const gNeck = new THREE.Mesh(
      new THREE.BoxGeometry(0.56, 0.046, 0.022),
      new THREE.MeshStandardMaterial({ color: '#cfa065', roughness: 0.38 }),
    );
    gNeck.position.set(0.28, 0.11, 0.165);
    gNeck.rotation.z = 0.42;
    const gHeadstock = new THREE.Mesh(
      new THREE.BoxGeometry(0.13, 0.068, 0.02),
      gBodyMat,
    );
    gHeadstock.position.set(0.56, 0.23, 0.165);
    gHeadstock.rotation.z = 0.42;
    guitarProp.add(gLowerBout, gUpperBout, gPickguard, gNeck, gHeadstock);
    guitarProp.visible = false;

    let rightHandBone: THREE.Object3D | null = null;
    let leftHandBone: THREE.Object3D | null = null;
    clonedScene.traverse((o) => {
      if ((o as THREE.Bone).isBone) {
        const nl = o.name.toLowerCase();
        if (!rightHandBone && nl.includes('righthand')) rightHandBone = o;
        if (!leftHandBone && nl.includes('lefthand')) leftHandBone = o;
      }
    });
    if (rightHandBone) {
      (rightHandBone as THREE.Object3D).add(phoneProp, mugProp, micProp, drumstickR);
      phoneProp.position.set(0, 0.04, 0.05);
      mugProp.position.set(0, 0.05, 0.04);
      micProp.position.set(0, 0.05, 0.04);
      micProp.rotation.x = Math.PI * 0.35;
    }
    if (leftHandBone) {
      (leftHandBone as THREE.Object3D).add(drumstickL);
    }
    if (spine1) {
      spine1.bone.add(guitarProp);
    } else {
      wrapper.add(guitarProp);
      guitarProp.position.y = 1.18;
    }

    const mixer = new THREE.AnimationMixer(clonedScene);
    this.actorRootGroup.add(wrapper);
    const entry: RiggedActorEntry = {
      key: actorKey,
      archetype: modelKey,
      isFemale: wantFemale,
      root: wrapper,
      mixer,
      actions: {},
      activeAnim: null,
      hips,
      spine,
      spine1,
      neck,
      head,
      leftArm,
      leftForeArm,
      rightArm,
      rightForeArm,
      leftUpLeg,
      leftLeg,
      leftFoot,
      rightUpLeg,
      rightLeg,
      rightFoot,
      hipsRestPos: hips ? hips.bone.position.clone() : new THREE.Vector3(),
      hipsWorldRestY,
      restArmAdduct,
      lastFrameUsed: this.frameNo,
      appliedPaletteKey: '',
      phoneProp,
      mugProp,
      micProp,
      guitarProp,
      drumstickL,
      drumstickR,
      hairMeshes,
      hatMeshes,
      beardMeshes,
    };
    this.riggedActors.set(actorKey, entry);
    return entry;
  }

  private applyActorAppearance(
    entry: RiggedActorEntry,
    dna: ReturnType<typeof resolveCharacterDna>,
    chColor: string,
    role: string | undefined,
    idx: number,
    isPajamas: boolean,
  ): void {
    const pajamaPalette = ['#4f6b8e', '#6d5e7a', '#4d6f66', '#7a5c52'] as const;
    const streetTops = Object.values(GTA_STREET_SWATCHES);
    const roleLower = (role ?? '').toLowerCase();
    const rawTop = isPajamas
      ? pajamaPalette[Math.abs(idx) % pajamaPalette.length]
      : roleLower.includes('chef') || roleLower.includes('cook')
        ? '#eceae4'
        : idx % 3 === 0 && chColor
          ? chColor
          : streetTops[Math.abs(idx) % streetTops.length];
    const topHex = liftGarmentHex(rawTop);
    const rawBottom = isPajamas
      ? '#3d4654'
      : GTA_CONTRAST_TROUSERS[Math.abs(idx * 3 + 1) % GTA_CONTRAST_TROUSERS.length];
    const bottomHex = ensureTopBottomContrast(topHex, rawBottom, idx);
    const shoePalette = ['#e8e4da', '#2b2f36', '#6e4a32', '#cfc9be'] as const;
    const shoeHex = shoePalette[Math.abs(idx) % shoePalette.length];
    // Only hide hair when the model actually has a headwear mesh to show. None of
    // the avatar GLBs ship one, so `idx % 6 === 0` used to make every sixth
    // resident bald with no hat in its place.
    const wearsHat = !isPajamas && entry.hatMeshes.length > 0 && Math.abs(idx) % 6 === 0;
    const hasBeard = dna.gender === 'm' && Math.abs(idx) % 3 === 0;
    for (const hm of entry.hatMeshes) hm.visible = wearsHat;
    for (const bm of entry.beardMeshes) bm.visible = hasBeard;
    for (const hrm of entry.hairMeshes) hrm.visible = !wearsHat;

    const palKey = `${dna.skinHex}|${dna.hairHex}|${topHex}|${bottomHex}|${shoeHex}|${wearsHat ? 1 : 0}|${hasBeard ? 1 : 0}`;
    if (entry.appliedPaletteKey === palKey) return;
    entry.appliedPaletteKey = palKey;

    entry.root.traverse((obj) => {
      const m = obj as THREE.Mesh;
      if (!m.isMesh) return;
      const mats = Array.isArray(m.material) ? m.material : [m.material];
      for (const rawMat of mats) {
        const mat = rawMat as THREE.MeshStandardMaterial;
        if (!mat || !mat.color) continue;
        const n = (mat.name || m.name || '').toLowerCase();
        if (n.includes('skin') || n.includes('body')) {
          mat.color.set(dna.skinHex);
          mat.roughness = 0.52;
          mat.metalness = 0.02;
        } else if (n.includes('outfit_top') || n.includes('top')) {
          mat.color.set(topHex);
          mat.roughness = 0.72;
        } else if (n.includes('outfit_bottom') || n.includes('bottom')) {
          mat.color.set(bottomHex);
          mat.roughness = 0.78;
        } else if (n.includes('footwear') || n.includes('shoe')) {
          mat.color.set(shoeHex);
          mat.roughness = 0.54;
        } else if (n.includes('headwear')) {
          mat.color.set(bottomHex);
          mat.roughness = 0.70;
        } else if (n.includes('hair') || n.includes('beard')) {
          mat.color.set(dna.hairHex);
          mat.roughness = 0.68;
        }
      }
    });
  }

  private poseRiggedActor(
    entry: RiggedActorEntry,
    pose: string,
    t: number,
    dt: number,
    idx: number,
    gaitPhase: number,
    speed: number,
    isTalking: boolean,
    seatHeight?: number,
    stageGroove?: boolean,
  ): void {
    const isSeated = seatHeight !== undefined;
    const isJog = !isSeated && (pose === 'jog' || pose === 'treadmill_run' || speed > 2.35);
    const isWalking = !isSeated && (isJog || pose === 'walk' || speed > 0.08);
    const baseAdduct = entry.restArmAdduct;

    entry.phoneProp.visible = pose === 'phone_scroll' || pose === 'sit_phone';
    entry.mugProp.visible =
      pose === 'coffee' || pose === 'sit_coffee' || pose === 'sit_drink' || pose === 'bartend_pour';
    entry.micProp.visible = false; // Lead singer uses the 3D chrome stage boom mic stand right in front of stg_mic!
    entry.guitarProp.visible = pose === 'perform_guitar';
    entry.drumstickL.visible = pose === 'perform_drums';
    entry.drumstickR.visible = pose === 'perform_drums';

    if (entry.hips) {
      entry.hips.bone.position.copy(entry.hipsRestPos);
    }

    if (isSeated) {
      if (entry.activeAnim) {
        entry.mixer.stopAllAction();
        entry.activeAnim = null;
      }
      if (pose === 'perform_drums') {
        // Energetic live concert drummer: alternating snare/hi-hat/cymbal strikes + kick-pedal foot pulse + head nod!
        const beat = t * 8.6;
        const hitL = Math.sin(beat);
        const hitR = Math.cos(beat * 1.5);
        applyWorldRotToBone(entry.hips, 1, 0, 0, 0.06);
        applyWorldRotToBone(entry.spine, 1, 0, 0, 0.14 + Math.abs(hitL) * 0.05);
        applyWorldRotToBone(entry.spine1, 0, 1, 0, Math.sin(beat * 0.5) * 0.12);
        applyWorldRotToBone(entry.neck, 0, 1, 0, Math.sin(beat * 0.25) * 0.10);
        applyWorldRotToBone(entry.head, 1, 0, 0, 0.08 + Math.sin(beat) * 0.10);

        applyWorldRotToBone(entry.leftUpLeg, 1, 0, 0, -1.32);
        applyWorldRotToBone(entry.leftUpLeg, 0, 0, 1, 0.22, false);
        applyWorldRotToBone(entry.leftLeg, 1, 0, 0, 1.38);
        applyWorldRotToBone(entry.leftFoot, 1, 0, 0, -0.06 + Math.max(0, -hitL) * 0.14);

        applyWorldRotToBone(entry.rightUpLeg, 1, 0, 0, -1.32);
        applyWorldRotToBone(entry.rightUpLeg, 0, 0, 1, -0.22, false);
        applyWorldRotToBone(entry.rightLeg, 1, 0, 0, 1.38);
        applyWorldRotToBone(entry.rightFoot, 1, 0, 0, -0.06 + Math.max(0, hitR) * 0.16);

        applyWorldRotToBone(entry.leftArm, 0, 0, 1, -baseAdduct * 0.72);
        applyWorldRotToBone(entry.leftArm, 1, 0, 0, -0.58 + hitL * 0.22, false);
        applyWorldRotToBone(entry.leftForeArm, 1, 0, 0, -0.82 - hitL * 0.34);

        applyWorldRotToBone(entry.rightArm, 0, 0, 1, baseAdduct * 0.72);
        applyWorldRotToBone(entry.rightArm, 1, 0, 0, -0.62 - hitR * 0.24, false);
        applyWorldRotToBone(entry.rightForeArm, 1, 0, 0, -0.86 + hitR * 0.36);
        return;
      }
      // Natural seated cafe/bar/bench posture: thighs pitched forward, knees 90 deg, relaxed breathing torso
      const breath = Math.sin(t * 1.9 + idx) * 0.025;
      applyWorldRotToBone(entry.hips, 1, 0, 0, -0.06);
      applyWorldRotToBone(entry.spine, 1, 0, 0, 0.08 + breath);
      applyWorldRotToBone(entry.spine1, 0, 1, 0, Math.sin(t * 0.7 + idx) * 0.05);
      applyWorldRotToBone(entry.neck, 0, 1, 0, Math.sin(t * 0.9 + idx * 1.7) * 0.12);
      applyWorldRotToBone(entry.head, 1, 0, 0, entry.phoneProp.visible ? 0.24 : 0.04 + Math.sin(t * 1.3 + idx) * 0.04);

      applyWorldRotToBone(entry.leftUpLeg, 1, 0, 0, -1.42);
      applyWorldRotToBone(entry.leftUpLeg, 0, 0, 1, 0.06, false);
      applyWorldRotToBone(entry.leftLeg, 1, 0, 0, 1.46);
      applyWorldRotToBone(entry.leftFoot, 1, 0, 0, -0.04);

      applyWorldRotToBone(entry.rightUpLeg, 1, 0, 0, -1.42);
      applyWorldRotToBone(entry.rightUpLeg, 0, 0, 1, -0.06, false);
      applyWorldRotToBone(entry.rightLeg, 1, 0, 0, 1.46);
      applyWorldRotToBone(entry.rightFoot, 1, 0, 0, -0.04);

      applyWorldRotToBone(entry.leftArm, 0, 0, 1, -baseAdduct);
      applyWorldRotToBone(entry.leftArm, 1, 0, 0, -0.42, false);
      applyWorldRotToBone(entry.leftForeArm, 1, 0, 0, -0.78);

      applyWorldRotToBone(entry.rightArm, 0, 0, 1, baseAdduct);
      applyWorldRotToBone(entry.rightArm, 1, 0, 0, -0.48, false);
      applyWorldRotToBone(
        entry.rightForeArm,
        1,
        0,
        0,
        entry.phoneProp.visible || entry.mugProp.visible ? -1.05 : -0.75 + (isTalking ? Math.sin(t * 4.5) * 0.14 : 0),
      );
      return;
    }

    // Dedicated live stage performance & concert-audience groove poses (bypass generic idle clip so instruments & groove read clearly!)
    if (!isWalking && (pose === 'perform_guitar' || pose === 'perform_vocal' || stageGroove)) {
      if (entry.activeAnim) {
        entry.mixer.stopAllAction();
        entry.activeAnim = null;
      }
      const beat = t * 4.3;
      const sway = Math.sin(beat * 0.5 + idx * 0.9);
      const nod = Math.sin(beat + idx * 0.5);

      if (pose === 'perform_guitar') {
        const strum = Math.sin(t * 8.6 + idx);
        applyWorldRotToBone(entry.hips, 0, 1, 0, sway * 0.14);
        applyWorldRotToBone(entry.hips, 0, 0, 1, sway * 0.05, false);
        applyWorldRotToBone(entry.spine, 1, 0, 0, 0.08 + Math.abs(nod) * 0.05);
        applyWorldRotToBone(entry.spine1, 0, 1, 0, -0.18 + sway * 0.12);
        applyWorldRotToBone(entry.neck, 0, 1, 0, 0.12 + sway * 0.08);
        applyWorldRotToBone(entry.head, 1, 0, 0, 0.10 + nod * 0.11);

        applyWorldRotToBone(entry.leftUpLeg, 0, 0, 1, 0.09);
        applyWorldRotToBone(entry.leftLeg, 1, 0, 0, 0.10 + Math.max(0, nod) * 0.08);
        applyWorldRotToBone(entry.rightUpLeg, 0, 0, 1, -0.09);
        applyWorldRotToBone(entry.rightLeg, 1, 0, 0, 0.10 + Math.max(0, -nod) * 0.08);

        // Left hand fretting guitar neck; right elbow & hand swung forward across guitar body strumming strings!
        applyWorldRotToBone(entry.leftArm, 0, 0, 1, -baseAdduct * 0.82);
        applyWorldRotToBone(entry.leftArm, 0, 1, 0, -0.35, false);
        applyWorldRotToBone(entry.leftArm, 1, 0, 0, -0.58 + sway * 0.05, false);
        applyWorldRotToBone(entry.leftForeArm, 1, 0, 0, -1.18);

        applyWorldRotToBone(entry.rightArm, 0, 0, 1, baseAdduct * 0.95);
        applyWorldRotToBone(entry.rightArm, 0, 1, 0, 0.68, false);
        applyWorldRotToBone(entry.rightArm, 1, 0, 0, -0.38, false);
        applyWorldRotToBone(entry.rightForeArm, 1, 0, 0, -1.28 + strum * 0.28);
        return;
      }

      if (pose === 'perform_vocal') {
        const phrase = Math.sin(t * 3.4 + idx);
        applyWorldRotToBone(entry.hips, 0, 1, 0, sway * 0.16);
        applyWorldRotToBone(entry.spine, 1, 0, 0, 0.05 + phrase * 0.05);
        applyWorldRotToBone(entry.spine1, 0, 1, 0, sway * 0.12);
        applyWorldRotToBone(entry.neck, 0, 1, 0, Math.sin(t * 1.4) * 0.14);
        applyWorldRotToBone(entry.head, 1, 0, 0, -0.06 + nod * 0.09);

        applyWorldRotToBone(entry.leftUpLeg, 0, 0, 1, 0.08);
        applyWorldRotToBone(entry.leftLeg, 1, 0, 0, 0.08 + Math.max(0, sway) * 0.10);
        applyWorldRotToBone(entry.rightUpLeg, 0, 0, 1, -0.08);
        applyWorldRotToBone(entry.rightLeg, 1, 0, 0, 0.08 + Math.max(0, -sway) * 0.10);

        // Left arm expressive stage gesture; right hand gripping center boom mic stand in front of singer!
        applyWorldRotToBone(entry.leftArm, 0, 0, 1, -baseAdduct * 0.85);
        applyWorldRotToBone(entry.leftArm, 1, 0, 0, -0.48 + phrase * 0.24, false);
        applyWorldRotToBone(entry.leftForeArm, 1, 0, 0, -0.88 + Math.cos(t * 3.4) * 0.22);

        applyWorldRotToBone(entry.rightArm, 0, 0, 1, baseAdduct * 0.96);
        applyWorldRotToBone(entry.rightArm, 1, 0, 0, -0.68, false);
        applyWorldRotToBone(entry.rightForeArm, 1, 0, 0, -1.08 + phrase * 0.06);
        applyWorldRotToBone(entry.rightForeArm, 0, 1, 0, 0.32, false);
        return;
      }

      // stageGroove: concert audience swaying, nodding to the music, holding drinks or cheering!
      const cheer = Math.sin(t * 1.3 + idx * 2.1) > 0.72;
      applyWorldRotToBone(entry.hips, 0, 0, 1, sway * 0.055);
      applyWorldRotToBone(entry.hips, 0, 1, 0, sway * 0.08, false);
      applyWorldRotToBone(entry.spine, 1, 0, 0, 0.02 + nod * 0.035);
      applyWorldRotToBone(entry.spine1, 0, 1, 0, -sway * 0.07);
      applyWorldRotToBone(entry.neck, 0, 1, 0, Math.sin(t * 0.9 + idx) * 0.10);
      applyWorldRotToBone(entry.head, 1, 0, 0, -0.05 + nod * 0.085);

      applyWorldRotToBone(entry.leftUpLeg, 1, 0, 0, -0.03);
      applyWorldRotToBone(entry.leftLeg, 1, 0, 0, 0.08 + Math.max(0, nod) * 0.09);
      applyWorldRotToBone(entry.rightUpLeg, 1, 0, 0, 0.02);
      applyWorldRotToBone(entry.rightLeg, 1, 0, 0, 0.08 + Math.max(0, -nod) * 0.09);

      applyWorldRotToBone(entry.leftArm, 0, 0, 1, -baseAdduct * (cheer ? 0.45 : 0.92));
      applyWorldRotToBone(entry.leftArm, 1, 0, 0, cheer ? -1.35 + nod * 0.18 : -0.14 + sway * 0.08, false);
      applyWorldRotToBone(entry.leftForeArm, 1, 0, 0, cheer ? -0.55 : -0.32);

      applyWorldRotToBone(entry.rightArm, 0, 0, 1, baseAdduct * 0.88);
      if (entry.mugProp.visible) {
        applyWorldRotToBone(entry.rightArm, 1, 0, 0, -0.44 + nod * 0.06, false);
        applyWorldRotToBone(entry.rightForeArm, 1, 0, 0, -1.16);
      } else {
        applyWorldRotToBone(entry.rightArm, 1, 0, 0, isTalking ? -0.32 + sway * 0.14 : -0.16 - sway * 0.08, false);
        applyWorldRotToBone(entry.rightForeArm, 1, 0, 0, isTalking ? -0.82 : -0.36);
      }
      return;
    }

    // Drive standing/walking/jogging/talking via REAL Motion-Captured GLB Clips!
    const f = entry.isFemale;
    const wantClipKey: AnimKey = isJog
      ? f
        ? 'f_jog'
        : 'm_jog'
      : isWalking
        ? f
          ? 'f_walk'
          : 'm_walk'
        : isTalking || pose === 'chat'
          ? f
            ? 'f_talk'
            : 'm_talk'
          : f
            ? 'f_idle'
            : 'm_idle';

    const clip = this.ensureAnimClip(wantClipKey);
    if (clip) {
      let action = entry.actions[wantClipKey];
      if (!action) {
        action = entry.mixer.clipAction(clip);
        // Desynchronize initial phase per resident so two walkers never step in robotic lockstep!
        action.time = ((Math.abs(idx) * 0.37) % Math.max(0.2, clip.duration));
        entry.actions[wantClipKey] = action;
      }
      if (entry.activeAnim !== wantClipKey) {
        const prev = entry.activeAnim ? entry.actions[entry.activeAnim] : null;
        action.reset();
        action.time = ((Math.abs(idx) * 0.37 + t * 0.3) % Math.max(0.2, clip.duration));
        action.play();
        if (prev && prev !== action) {
          action.crossFadeFrom(prev, 0.22, false);
        }
        entry.activeAnim = wantClipKey;
      }
      action.timeScale = isJog
        ? clamp(speed / 2.8, 0.8, 1.35)
        : isWalking
          ? clamp(speed / 1.32, 0.68, 1.32)
          : 0.92 + (Math.abs(idx) % 5) * 0.04;
      entry.mixer.update(clamp(dt, 0.002, 0.05));
      if (entry.hips) {
        const bob = isWalking ? Math.abs(Math.sin(gaitPhase)) * 0.018 : 0;
        entry.hips.bone.position.set(entry.hipsRestPos.x, entry.hipsRestPos.y + bob, entry.hipsRestPos.z);
      }
      return;
    }

    if (isWalking) {
      const stride = clamp(speed / 1.45, 0.35, 1.28);
      const ph = gaitPhase;
      const sinP = Math.sin(ph);
      const cosP = Math.cos(ph);

      // Pelvis vertical bob + counter-yaw + natural hip sway
      applyWorldRotToBone(entry.hips, 0, 1, 0, -sinP * 0.08 * stride);
      applyWorldRotToBone(entry.hips, 0, 0, 1, cosP * 0.035 * stride, false);
      applyWorldRotToBone(entry.spine, 1, 0, 0, 0.045 * stride);
      applyWorldRotToBone(entry.spine1, 0, 1, 0, sinP * 0.095 * stride);
      applyWorldRotToBone(entry.neck, 0, 1, 0, -sinP * 0.05 * stride);
      applyWorldRotToBone(entry.head, 0, 1, 0, Math.sin(t * 0.65 + idx * 2.1) * 0.08);

      // Left & Right Legs: natural human pendulum swing + swing-phase knee clearance + heel-toe roll
      const lHipPitch = -sinP * 0.52 * stride;
      const rHipPitch = sinP * 0.52 * stride;
      const lKneeBend = (Math.max(0, cosP) * 0.68 + 0.08) * stride;
      const rKneeBend = (Math.max(0, -cosP) * 0.68 + 0.08) * stride;

      applyWorldRotToBone(entry.leftUpLeg, 1, 0, 0, lHipPitch);
      applyWorldRotToBone(entry.leftLeg, 1, 0, 0, lKneeBend);
      applyWorldRotToBone(entry.leftFoot, 1, 0, 0, (-cosP * 0.18 - 0.04) * stride);

      applyWorldRotToBone(entry.rightUpLeg, 1, 0, 0, rHipPitch);
      applyWorldRotToBone(entry.rightLeg, 1, 0, 0, rKneeBend);
      applyWorldRotToBone(entry.rightFoot, 1, 0, 0, (cosP * 0.18 - 0.04) * stride);

      // Contra-lateral relaxed arm & elbow swing
      const lArmSwing = sinP * 0.36 * stride;
      const rArmSwing = -sinP * 0.36 * stride;
      applyWorldRotToBone(entry.leftArm, 0, 0, 1, -baseAdduct);
      applyWorldRotToBone(entry.leftArm, 1, 0, 0, lArmSwing, false);
      applyWorldRotToBone(entry.leftForeArm, 1, 0, 0, -0.22 - Math.max(0, -lArmSwing) * 0.45);

      applyWorldRotToBone(entry.rightArm, 0, 0, 1, baseAdduct);
      if (entry.phoneProp.visible || entry.mugProp.visible) {
        applyWorldRotToBone(entry.rightArm, 1, 0, 0, -0.35, false);
        applyWorldRotToBone(entry.rightForeArm, 1, 0, 0, -1.12);
      } else {
        applyWorldRotToBone(entry.rightArm, 1, 0, 0, rArmSwing, false);
        applyWorldRotToBone(entry.rightForeArm, 1, 0, 0, -0.22 - Math.max(0, -rArmSwing) * 0.45);
      }
      return;
    }

    // Standing Idle / Chat / Work / Bartend / Phone: natural weight shift, chest breath & expressive gestures
    const breath = Math.sin(t * 1.85 + idx * 1.3) * 0.022;
    const shift = Math.sin(t * 0.55 + idx * 2.7);
    const talkWave = isTalking || pose === 'chat' ? Math.sin(t * 4.2 + idx) : 0;

    applyWorldRotToBone(entry.hips, 0, 0, 1, shift * 0.032);
    applyWorldRotToBone(entry.hips, 0, 1, 0, shift * 0.05, false);
    applyWorldRotToBone(entry.spine, 1, 0, 0, breath);
    applyWorldRotToBone(entry.spine1, 0, 1, 0, -shift * 0.04 + talkWave * 0.04);
    applyWorldRotToBone(entry.neck, 0, 1, 0, Math.sin(t * 0.8 + idx * 1.9) * 0.14);
    applyWorldRotToBone(
      entry.head,
      1,
      0,
      0,
      entry.phoneProp.visible ? 0.28 : talkWave * 0.06 + Math.sin(t * 1.1 + idx) * 0.035,
    );

    applyWorldRotToBone(entry.leftUpLeg, 1, 0, 0, -0.03);
    applyWorldRotToBone(entry.leftLeg, 1, 0, 0, 0.06 + Math.max(0, shift) * 0.06);
    applyWorldRotToBone(entry.leftFoot, 1, 0, 0, -0.02);

    applyWorldRotToBone(entry.rightUpLeg, 1, 0, 0, 0.02);
    applyWorldRotToBone(entry.rightLeg, 1, 0, 0, 0.06 + Math.max(0, -shift) * 0.06);
    applyWorldRotToBone(entry.rightFoot, 1, 0, 0, -0.02);

    applyWorldRotToBone(entry.leftArm, 0, 0, 1, -baseAdduct);
    applyWorldRotToBone(entry.leftArm, 1, 0, 0, isTalking ? -0.22 + talkWave * 0.12 : 0.03, false);
    applyWorldRotToBone(entry.leftForeArm, 1, 0, 0, isTalking ? -0.68 + talkWave * 0.18 : -0.16);

    applyWorldRotToBone(entry.rightArm, 0, 0, 1, baseAdduct);
    if (entry.phoneProp.visible || entry.mugProp.visible) {
      applyWorldRotToBone(entry.rightArm, 1, 0, 0, -0.38, false);
      applyWorldRotToBone(entry.rightForeArm, 1, 0, 0, -1.18);
    } else if (pose === 'bartend_pour' || pose === 'barista_pull' || pose === 'cook' || pose === 'wipe_counter') {
      applyWorldRotToBone(entry.rightArm, 1, 0, 0, -0.45 + Math.sin(t * 3.4 + idx) * 0.14, false);
      applyWorldRotToBone(entry.rightForeArm, 1, 0, 0, -0.85 + Math.cos(t * 3.4 + idx) * 0.20);
    } else {
      applyWorldRotToBone(entry.rightArm, 1, 0, 0, isTalking ? -0.28 - talkWave * 0.14 : -0.02, false);
      applyWorldRotToBone(entry.rightForeArm, 1, 0, 0, isTalking ? -0.78 - talkWave * 0.22 : -0.18);
    }
  }

  private getOrCreateVehicle(id: string, variantSeed: number): VehicleInstance | null {
    // 83% everyday closed-roof modern sedans & crossovers (Khronos CarConcept), 17% sports coupe!
    const modelKeys: ('car_sedan' | 'car_suv' | 'car_gt')[] = [
      'car_sedan',
      'car_suv',
      'car_sedan',
      'car_suv',
      'car_sedan',
      'car_gt',
    ];
    const wantKey = modelKeys[Math.abs(variantSeed) % modelKeys.length];
    const existing = this.vehiclePool.get(id);
    if (existing && existing.modelKey === wantKey) {
      existing.lastFrameUsed = this.frameNo;
      return existing;
    }
    if (existing) {
      this.vehicleRootGroup.remove(existing.root);
      this.vehiclePool.delete(id);
    }

    const tpl = this.modelTemplates.get(wantKey);
    if (!tpl) {
      this.ensureModelLoaded(wantKey);
      return null;
    }

    const cloned = tpl.clone(true);
    const root = new THREE.Group();
    root.add(cloned);

    const wheels: WheelEntry[] = [];
    const paintMats: THREE.MeshPhysicalMaterial[] = [];
    const headlightMats: THREE.MeshStandardMaterial[] = [];
    const taillightMats: THREE.MeshStandardMaterial[] = [];
    let headZ = 0;
    let tailZ = 0;

    const glassMat = new THREE.MeshPhysicalMaterial({
      color: '#080e16',
      roughness: 0.04,
      metalness: 0.1,
      transmission: 0.42,
      transparent: true,
      opacity: 0.86,
      clearcoat: 1.0,
      clearcoatRoughness: 0.04,
      envMapIntensity: 2.0,
    });

    const bodyPhysMat = new THREE.MeshPhysicalMaterial({
      color: '#1e3654',
      roughness: 0.18,
      metalness: 0.62,
      clearcoat: 1.0,
      clearcoatRoughness: 0.06,
      envMapIntensity: 1.55,
    });
    paintMats.push(bodyPhysMat);

    const headMat = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      emissive: new THREE.Color('#fff2d6'),
      emissiveIntensity: 0.2,
      roughness: 0.1,
    });
    headlightMats.push(headMat);

    const tailMat = new THREE.MeshStandardMaterial({
      color: '#881111',
      emissive: new THREE.Color('#ff1e14'),
      emissiveIntensity: 0.25,
      roughness: 0.15,
    });
    taillightMats.push(tailMat);

    const upgradeCarMat = (orig: THREE.Material, meshNameLower: string, mObj: THREE.Mesh): THREE.Material => {
      const mn = (orig?.name || '').toLowerCase();
      if (mn.includes('body_color') || meshNameLower === 'body') {
        return bodyPhysMat;
      }
      if (mn.includes('car_glass') || (mn.includes('glass') && !mn.includes('light')) || meshNameLower === 'glass') {
        return glassMat;
      }
      if (mn.includes('headlight') || meshNameLower.includes('headlight') || meshNameLower === 'lights' || meshNameLower === 'leds') {
        tmpBox.setFromObject(mObj);
        if (!tmpBox.isEmpty()) headZ = (tmpBox.min.z + tmpBox.max.z) * 0.5;
        return headMat;
      }
      if (mn.includes('brakelight') || mn.includes('taillight') || meshNameLower.includes('taillight') || meshNameLower === 'lights_red') {
        tmpBox.setFromObject(mObj);
        if (!tmpBox.isEmpty()) tailZ = (tmpBox.min.z + tmpBox.max.z) * 0.5;
        return tailMat;
      }
      return orig;
    };

    cloned.updateMatrixWorld(true);
    const tmpBox = new THREE.Box3();
    cloned.traverse((obj) => {
      const n = obj.name.toLowerCase();
      // Bind ONLY axle-centered SpinWheel_FL/FR/RL/RR pivots so wheels NEVER orbit around car (0,0,0)!
      if (n.startsWith('spinwheel_')) {
        wheels.push({ obj, restQuat: obj.quaternion.clone() });
      }
      const m = obj as THREE.Mesh;
      if (!m.isMesh) return;
      m.castShadow = true;
      m.receiveShadow = true;
      if (Array.isArray(m.material)) {
        m.material = m.material.map((sm) => upgradeCarMat(sm, n, m));
      } else if (m.material) {
        m.material = upgradeCarMat(m.material, n, m);
      }
    });

    const frontSignZ: 1 | -1 = headZ !== 0 || tailZ !== 0 ? (headZ >= tailZ ? 1 : -1) : 1;
    this.vehicleRootGroup.add(root);

    const inst: VehicleInstance = {
      id,
      modelKey: wantKey,
      root,
      wheels,
      paintMats,
      headlightMats,
      taillightMats,
      frontSignZ,
      appliedHex: '',
      lastFrameUsed: this.frameNo,
    };
    this.vehiclePool.set(id, inst);
    return inst;
  }

  /** Q1: a procedural boxy delivery van with spinning wheels and brake/tail emissive quads. */
  private getOrCreateVan(id: string): VanInstance {
    const existing = this.vanPool.get(id);
    if (existing) {
      existing.lastFrameUsed = this.frameNo;
      return existing;
    }
    const root = new THREE.Group();
    const paint = new THREE.MeshPhysicalMaterial({
      color: '#e7e1d3',
      roughness: 0.34,
      metalness: 0.18,
      clearcoat: 0.7,
      clearcoatRoughness: 0.18,
      envMapIntensity: 1.1,
    });
    const glass = new THREE.MeshPhysicalMaterial({
      color: '#0a1018',
      roughness: 0.08,
      metalness: 0.3,
      transmission: 0.3,
      transparent: true,
      opacity: 0.9,
    });
    const head = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      emissive: new THREE.Color('#fff2d6'),
      emissiveIntensity: 0.2,
      roughness: 0.1,
    });
    const tail = new THREE.MeshStandardMaterial({
      color: '#881111',
      emissive: new THREE.Color('#ff1e14'),
      emissiveIntensity: 0.25,
      roughness: 0.15,
    });

    const body = new THREE.Mesh(new THREE.BoxGeometry(1.96, 1.72, 5.05), paint);
    body.position.y = 1.06;
    body.castShadow = true;
    body.receiveShadow = true;
    root.add(body);
    // Raised cargo roof gives the tall, boxy delivery-van silhouette.
    const roof = new THREE.Mesh(new THREE.BoxGeometry(1.9, 0.5, 3.5), paint);
    roof.position.set(0, 2.15, -0.55);
    roof.castShadow = true;
    root.add(roof);
    // Windshield and cab side glass.
    const windshield = new THREE.Mesh(new THREE.BoxGeometry(1.72, 0.72, 0.06), glass);
    windshield.position.set(0, 1.72, 2.31);
    windshield.rotation.x = -0.18;
    root.add(windshield);
    for (const sx of [-1, 1] as const) {
      const side = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.6, 1.0), glass);
      side.position.set(sx * 0.98, 1.7, 1.7);
      root.add(side);
      const lamp = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.16, 0.06), head);
      lamp.position.set(sx * 0.62, 0.82, 2.53);
      root.add(lamp);
      const stop = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.18, 0.06), tail);
      stop.position.set(sx * 0.66, 0.9, -2.53);
      root.add(stop);
    }

    const wheelMat = new THREE.MeshStandardMaterial({ color: '#14161a', roughness: 0.92 });
    const wheelGeo = new THREE.CylinderGeometry(0.36, 0.36, 0.24, 16);
    wheelGeo.rotateZ(Math.PI / 2);
    const wheels: THREE.Object3D[] = [];
    for (const [wx, wz] of [
      [-0.86, 1.5],
      [0.86, 1.5],
      [-0.86, -1.5],
      [0.86, -1.5],
    ] as const) {
      const hub = new THREE.Group();
      const tyre = new THREE.Mesh(wheelGeo, wheelMat);
      tyre.castShadow = true;
      hub.add(tyre);
      hub.position.set(wx, 0.36, wz);
      root.add(hub);
      wheels.push(hub);
    }

    this.vehicleRootGroup.add(root);
    const inst: VanInstance = {
      id,
      root,
      wheels,
      paint,
      head,
      tail,
      lastFrameUsed: this.frameNo,
    };
    this.vanPool.set(id, inst);
    return inst;
  }

  /** Q1: mirror each drawn van into a world-space collider for the next actor step. */
  private syncDeliveryColliders(anchorX: number): void {
    this.deliveryColliders.length = this.deliveryVans.length;
    for (let i = 0; i < this.deliveryVans.length; i++) {
      const box = vehicleCollider(this.deliveryVans[i]);
      const col = this.deliveryColliderPool[i] ?? {
        minX: 0,
        maxX: 0,
        minZ: 0,
        maxZ: 0,
        tag: 'car_van',
        layer: box.layer,
      };
      col.minX = box.minX + anchorX;
      col.maxX = box.maxX + anchorX;
      col.minZ = box.minZ;
      col.maxZ = box.maxZ;
      col.tag = box.tag;
      col.layer = box.layer;
      this.deliveryColliderPool[i] = col;
      this.deliveryColliders[i] = col;
    }
  }

  private initRainSystem(): void {
    const count = 750;
    const pos = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      pos[i * 3] = (hashFloat(i * 13 + 1) - 0.5) * 36;
      pos[i * 3 + 1] = hashFloat(i * 29 + 3) * 14;
      pos[i * 3 + 2] = (hashFloat(i * 47 + 7) - 0.5) * 26;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    const mat = new THREE.PointsMaterial({ color: '#c4dcf5', size: 0.07, transparent: true, opacity: 0.5 });
    this.rainPoints = new THREE.Points(geo, mat);
    this.rainPoints.visible = false;
    this.scene.add(this.rainPoints);
  }

  resize(cssW: number, cssH: number, dpr: number): void {
    this.cssW = Math.max(1, cssW);
    this.cssH = Math.max(1, cssH);
    const maxPr = computeMobileMaxPixelRatio(this.cssW, this.qualityTier);
    const pr = Math.min(dpr, maxPr);
    this.dpr = pr;
    this.renderer.setPixelRatio(pr);
    this.renderer.setSize(this.cssW, this.cssH, false);
    this.composer.setPixelRatio(pr);
    this.composer.setSize(this.cssW, this.cssH);
    this.bloomPass.setSize(this.cssW, this.cssH);
    this.gtaoPass.uniforms['uTexel'].value.set(1 / (this.cssW * pr), 1 / (this.cssH * pr));
    this.camera.fov = computeResponsiveCameraFov(this.cssW, this.cssH, 44);
    this.camera.aspect = this.cssW / this.cssH;
    this.camera.updateProjectionMatrix();
  }

  private defaultPresetForKind(kind: string): { az: number; el: number; dist: number } {
    const isStreet = kind === 'street';
    const isOutdoor = isStreet || kind === 'park' || kind === 'attraction';
    if (isStreet) {
      return { az: 0.76, el: 0.095, dist: 6.8 };
    }
    if (isOutdoor) {
      return { az: 0.24, el: 0.14, dist: 8.2 };
    }
    return { az: 0.08, el: 0.19, dist: 5.5 };
  }

  setCameraMode(mode: CameraMode = 'cinema'): void {
    this.camMode = mode;
    this.userOrbited = false;
    const p = this.defaultPresetForKind(this.builtScene?.kind ?? 'street');
    this.az = p.az;
    this.el = p.el;
    this.dist = p.dist;
  }

  resetCamera(): void {
    this.userOrbited = false;
    this.roamOffsetX = 0;
    this.roamOffsetZ = 0;
    this.panOffsetX = 0;
    this.panOffsetZ = 0;
    this.hasManualRoam = false;
    const p = this.defaultPresetForKind(this.builtScene?.kind ?? 'street');
    this.az = p.az;
    this.el = p.el;
    this.dist = p.dist;
  }

  setRoamTargetOffset(dx: number, dz: number): void {
    this.roamOffsetX = dx;
    this.roamOffsetZ = dz;
    this.hasManualRoam = Math.abs(dx) > 1e-4 || Math.abs(dz) > 1e-4;
  }

  getCameraAzimuth(): number {
    return this.az;
  }

  orbitBy(dx: number, dy: number): void {
    this.userOrbited = true;
    this.az -= dx * 0.006;
    this.el = clamp(this.el + dy * 0.005, -0.08, 1.22);
  }

  zoomBy(deltaY: number): void {
    this.dist = clamp(this.dist + deltaY * 0.007, 1.25, 26.0);
  }

  panBy(screenDx: number, screenDy: number): void {
    this.userOrbited = true;
    const effDist = this.dist * computePortraitDistanceMultiplier(this.cssW, this.cssH);
    const { worldDx, worldDz } = computeFreeCameraGroundPan(
      screenDx,
      screenDy,
      this.az,
      effDist,
      this.camera.fov,
      this.cssH,
    );
    const isOutdoor =
      this.builtScene?.isOutdoor ??
      (this.builtScene?.kind === 'street' || this.builtScene?.kind === 'park');
    const limit = isOutdoor ? 2000 : 14;
    this.panOffsetX = clamp(this.panOffsetX + worldDx, -limit, limit);
    this.panOffsetZ = clamp(this.panOffsetZ + worldDz, -limit, limit);
  }

  raycastNpc(x: number, y: number): { ch: number; name: string } | null {
    const ndc = new THREE.Vector2((x / this.cssW) * 2 - 1, -(y / this.cssH) * 2 + 1);
    const ray = new THREE.Raycaster();
    ray.setFromCamera(ndc, this.camera);
    const box = new THREE.Box3();
    for (const pb of this.pickBoxes) {
      box.min.set(pb.min[0], pb.min[1], pb.min[2]);
      box.max.set(pb.max[0], pb.max[1], pb.max[2]);
      if (ray.ray.intersectsBox(box)) {
        return { ch: pb.ch, name: pb.name };
      }
    }
    return null;
  }

  /**
   * R1 QA hooks (dormant by default): `__ragdoll('faint', 110)` in the console starts one
   * scripted ragdoll on that channel. The TV screen can hold more than one renderer (a
   * dormant preview gets constructed after the live stage), so each hook resolves the live
   * stage at call time — the instance that drew a frame most recently — instead of closing
   * over whichever instance happened to install it.
   */
  private installQaHooks(): void {
    if (typeof window === 'undefined' || qaHooksInstalled) return;
    qaHooksInstalled = true;
    const w = window as unknown as Record<string, unknown>;
    w.__ragdoll = (kind: RagdollKind, channelNumber: number) => {
      const stage = liveQaStage();
      if (!stage) return false;
      const id = channelNumber > 0 ? channelNumber : 1;
      return stage.physics.startRagdoll(id, kind, (Date.now() & 0xffff) + id) !== null;
    };
    w.__ragdollSource = 'next';
    w.__ragdollState = (channelNumber: number) => {
      const rig = liveQaStage()?.physics.ragdollFor(channelNumber);
      return rig ? { t: rig.t, blend: rig.blend, tilt: ragdollBodyTilt(rig.up, rig.yaw) } : null;
    };
    w.__ragdollDebug = (channelNumber: number) =>
      liveQaStage()?.physics.ragdollFor(channelNumber) ?? null;
    w.__q1Vans = () => {
      const stage = liveQaStage();
      if (!stage) return null;
      return stage.deliveryVans.map((v, i) => {
        const mesh = stage.vanPool.get(v.id)?.root.position;
        const col = stage.deliveryColliders[i];
        const ndc = mesh ? mesh.clone().project(stage.camera) : null;
        return {
          id: v.id,
          phase: v.phase,
          speed: Number(v.speed.toFixed(2)),
          laneS: Number(v.laneS.toFixed(2)),
          dockS: v.dockS == null ? null : Number(v.dockS.toFixed(2)),
          mesh: mesh
            ? { x: Number(mesh.x.toFixed(2)), y: Number(mesh.y.toFixed(2)), z: Number(mesh.z.toFixed(2)) }
            : null,
          screen: ndc
            ? {
                x: Math.round((ndc.x * 0.5 + 0.5) * stage.cssW),
                y: Math.round((-ndc.y * 0.5 + 0.5) * stage.cssH),
                inFront: ndc.z < 1,
              }
            : null,
          camera: {
            az: Number(stage.az.toFixed(2)),
            el: Number(stage.el.toFixed(2)),
            dist: Number(stage.dist.toFixed(2)),
            panX: Number(stage.panOffsetX.toFixed(2)),
          },
          collider: col
            ? {
                centerX: Number(((col.minX + col.maxX) / 2).toFixed(2)),
                centerZ: Number(((col.minZ + col.maxZ) / 2).toFixed(2)),
                minX: Number(col.minX.toFixed(2)),
                maxX: Number(col.maxX.toFixed(2)),
                minZ: Number(col.minZ.toFixed(2)),
                maxZ: Number(col.maxZ.toFixed(2)),
              }
            : null,
        };
      });
    };
    w.__q1VansSource = 'next';
  }

  renderFrame(input: StageFrameInput): ProjectedOverlayItem[] {
    if (this.disposed) return [];
    const frameT0 = performance.now();
    this.frameNo++;
    if (this.qaOwner) this.qaOwner.lastFrameAt = frameT0;
    this.renderer.info.reset();

    const isOutdoor = input.kind === 'street' || input.kind === 'park' || input.kind === 'attraction';
    const sky = computeSkyState(input.minOfDay, input.isRaining, isOutdoor);
    const gi = computeGiBasisWeights({
      daylight: sky.daylight,
      dusk: sky.dusk,
      sunDir: sky.sunDir,
      isOutdoor,
    });
    const nightLamps = lampOnFactor(sky.daylight);

    // Wetness memory: keep attractive damp curb/puddle reflections at dusk/night and full mirror puddles in rain
    const targetWet = input.isRaining ? 0.96 : isOutdoor ? 0.22 + nightLamps * 0.18 + sky.dusk * 0.14 : 0.0;
    this.wetness += (targetWet - this.wetness) * Math.min(1, input.dt * 1.5);
    this.asphaltUniforms.uWetness.value = this.wetness;
    this.asphaltUniforms.uTime.value = input.t;
    this.shopWinUniforms.uTime.value = input.t;
    this.shopWinUniforms.uNight.value = nightLamps;
    this.decorUniforms.uDaylight.value = sky.daylight;
    this.decorUniforms.uMinOfDay.value = input.minOfDay;

    // Bind real-world venue interior RGBD texture (`MAT.DEPTH_BAY`) when present on bespoke Carolinas venues!
    const intPhotoUrl =
      input.realLoc?.blueprint?.interior?.interiorRgbdPath || input.realLoc?.primaryPhoto?.path || '';
    if (intPhotoUrl) {
      let rec = this.realPhotoCache.get(intPhotoUrl);
      if (!rec) {
        if (this.realPhotoCache.size >= 12) {
          const oldestKey = this.realPhotoCache.keys().next().value;
          if (oldestKey) {
            this.realPhotoCache.get(oldestKey)?.tex.dispose();
            this.realPhotoCache.delete(oldestKey);
          }
        }
        const entry = { tex: new THREE.Texture(), ready: false };
        entry.tex = this.texLoader.load(intPhotoUrl, (loaded) => {
          loaded.colorSpace = THREE.SRGBColorSpace;
          loaded.needsUpdate = true;
          entry.ready = true;
        });
        entry.tex.colorSpace = THREE.SRGBColorSpace;
        this.realPhotoCache.set(intPhotoUrl, entry);
        rec = entry;
      }
      this.decorUniforms.uDepthBayTex.value = rec.tex;
      this.decorUniforms.uHasDepthBay.value = rec.ready ? 1.0 : 0.0;
    } else {
      this.decorUniforms.uHasDepthBay.value = 0.0;
    }
    this.decorUniforms.uCamOffsetX.value = clamp(this.smoothCamPos.x * 0.18, -1.0, 1.0);

    // 1. Rebuild static architectural shell ONLY when venue/hub/resident changes
    const dayBucket = sky.daylight < 0.28 ? 0 : sky.daylight < 0.62 ? 1 : 2;
    const bpKey = input.realLoc?.blueprint?.key ?? '';
    const indoorPlantsReady = this.modelTemplates.has('potted_plant') && this.modelTemplates.has('fern');
    const sceneKey = `${input.kind}|${input.hubSlug}|${input.residentIdx}|${dayBucket}|${bpKey}|${this.outdoorPropsReady ? 1 : 0}|${indoorPlantsReady ? 1 : 0}`;
    let buildMs = 0;
    if (sceneKey !== this.lastSceneKey || !this.builtScene) {
      const b0 = performance.now();
      const venueChanged = !this.lastSceneKey.startsWith(`${input.kind}|${input.hubSlug}|${input.residentIdx}|`);
      this.lastSceneKey = sceneKey;
      this.rebuildCount++;
      this.builtScene = buildScene3D({
        kind: input.kind,
        hubSlug: input.hubSlug,
        residentIdx: input.residentIdx,
        daylight: sky.daylight,
        minOfDay: input.minOfDay,
        isRaining: input.isRaining,
        realLoc: input.realLoc,
      });
      if (venueChanged) {
        this.physics.resetScene();
        this.trafficSim.reset();
        this.deliveryFleet = null;
        this.deliveryFleetKey = '';
        this.deliveryVans.length = 0;
        this.deliveryColliders.length = 0;
        this.camInitialized = false;
        this.userOrbited = false;
        this.panOffsetX = 0;
        this.panOffsetZ = 0;
        const p = this.defaultPresetForKind(input.kind);
        const isStageHall = this.builtScene.stations.some((s) => s.zone === 'stage');
        this.az = isStageHall ? 0.06 : p.az;
        this.el = isStageHall ? 0.16 : p.el;
        this.dist = isStageHall ? 6.15 : p.dist;
      }

      disposeGroupGeos(this.staticGroup);
      disposeGroupGeos(this.volumetricGroup);
      disposeGroupGeos(this.scrollGroup);

      const skipProcTrees = (isOutdoor && this.outdoorPropsReady) || (!isOutdoor && indoorPlantsReady);
      this.staticGroup.add(builtMeshToGroup(this.builtScene.staticMesh, this.materials, true, true, skipProcTrees));
      if (this.builtScene.volumetricMesh && this.builtScene.volumetricMesh.indexCount > 0) {
        const vm = this.builtScene.volumetricMesh;
        const vCount = vm.indexCount;
        const vPos = new Float32Array(vCount * 3);
        const vNorm = new Float32Array(vCount * 3);
        const vUv = new Float32Array(vCount * 2);
        const vCol = new Float32Array(vCount * 4);
        for (let k = 0; k < vCount; k++) {
          const o = vm.indices[k] * VERTEX_STRIDE;
          vPos[k * 3] = vm.vertices[o];
          vPos[k * 3 + 1] = vm.vertices[o + 1];
          vPos[k * 3 + 2] = vm.vertices[o + 2];
          vNorm[k * 3] = vm.vertices[o + 3];
          vNorm[k * 3 + 1] = vm.vertices[o + 4];
          vNorm[k * 3 + 2] = vm.vertices[o + 5];
          vUv[k * 2] = vm.vertices[o + 6];
          vUv[k * 2 + 1] = vm.vertices[o + 7];
          vCol[k * 4] = vm.vertices[o + 8];
          vCol[k * 4 + 1] = vm.vertices[o + 9];
          vCol[k * 4 + 2] = vm.vertices[o + 10];
          vCol[k * 4 + 3] = clamp(vm.vertices[o + 14], 0.02, 0.35);
        }
        const volGeo = new THREE.BufferGeometry();
        volGeo.setAttribute('position', new THREE.BufferAttribute(vPos, 3));
        volGeo.setAttribute('normal', new THREE.BufferAttribute(vNorm, 3));
        volGeo.setAttribute('uv', new THREE.BufferAttribute(vUv, 2));
        volGeo.setAttribute('color', new THREE.BufferAttribute(vCol, 4));
        const volMat = new THREE.ShaderMaterial({
          transparent: true,
          depthWrite: false,
          blending: THREE.AdditiveBlending,
          side: THREE.DoubleSide,
          vertexShader: /* glsl */ `
            attribute vec4 color;
            varying vec4 vCol;
            varying vec2 vUv;
            varying vec3 vWPos;
            varying vec3 vWNorm;
            void main() {
              vCol = color;
              vUv = uv;
              vec4 wp = modelMatrix * vec4(position, 1.0);
              vWPos = wp.xyz;
              vWNorm = normalize(mat3(modelMatrix) * normal);
              gl_Position = projectionMatrix * viewMatrix * wp;
            }
          `,
          fragmentShader: /* glsl */ `
            varying vec4 vCol;
            varying vec2 vUv;
            varying vec3 vWPos;
            varying vec3 vWNorm;
            void main() {
              vec3 viewDir = normalize(cameraPosition - vWPos);
              float rim = abs(dot(normalize(vWNorm), viewDir));
              float edgeSoft = smoothstep(0.08, 0.82, rim);
              float vertFade = smoothstep(0.0, 0.26, vUv.y) * smoothstep(1.0, 0.88, vUv.y);
              float a = vCol.a * edgeSoft * vertFade * 1.05;
              if (a < 0.002) discard;
              gl_FragColor = vec4(vCol.rgb * a, a);
            }
          `,
        });
        const volMesh = new THREE.Mesh(volGeo, volMat);
        volMesh.renderOrder = 4;
        this.volumetricGroup.add(volMesh);
      }
      if (this.builtScene.scrollMesh) {
        const tileW = this.builtScene.scrollTileWidth ?? 18.0;
        for (const k of [-2, -1, 0, 1, 2]) {
          const tile = builtMeshToGroup(this.builtScene.scrollMesh, this.materials, true, true, skipProcTrees);
          tile.position.x = k * tileW;
          this.scrollGroup.add(tile);
        }
      }

      if (input.kind === 'street') {
        this.populateSouthBoulevardArchitecture(input.hubSlug, input.residentIdx);
      } else {
        disposeGroupGeos(this.southBoulevardGroup);
      }
      this.populateOutdoorGlbProps(input.kind, input.hubSlug, input.residentIdx);
      this.populateIndoorGlbProps(input.kind, input.residentIdx);
      buildMs = performance.now() - b0;
    }

    const sc = this.builtScene;

    // 2. Physical Preetham Sky, Clouds, Fog, IBL Intensity & Guaranteed Crisp 6:1 Key-to-Fill GTA Shadows
    this.skyMesh.visible = isOutdoor;
    this.cloudDome.visible = isOutdoor;
    if (isOutdoor) {
      const sunVec = new THREE.Vector3(0.45, Math.max(0.22, sky.sunDir[1]), -0.68).normalize();
      const skyMat = this.skyMesh.material as THREE.ShaderMaterial;
      skyMat.uniforms.uDaylight.value = sky.daylight;
      skyMat.uniforms.uDusk.value = sky.dusk;
      skyMat.uniforms.uRain.value = input.isRaining ? 1.0 : 0.0;
      skyMat.uniforms.uSunDir.value.copy(sunVec);

      const cMat = this.cloudDome.material as THREE.ShaderMaterial;
      cMat.uniforms.uTime.value = input.t;
      cMat.uniforms.uDaylight.value = sky.daylight;
      cMat.uniforms.uDusk.value = sky.dusk;
      cMat.uniforms.uSunDir.value.copy(sunVec);

      this.scene.background = new THREE.Color(sky.skyTop[0] * 0.72, sky.skyTop[1] * 0.78, sky.skyTop[2] * 0.92);
    } else {
      this.scene.background = new THREE.Color('#0c0f15');
    }

    if (this.scene.fog instanceof THREE.FogExp2) {
      this.scene.fog.color.setRGB(sky.fogColor[0] * 0.9, sky.fogColor[1] * 0.92, sky.fogColor[2]);
      this.scene.fog.density = isOutdoor ? (input.isRaining ? 0.0048 : 0.0014) : 0.0035;
    }

    // Keep ambient IBL & hemisphere fill controlled so directional sun casts crisp shadows by day & night stays moody!
    (this.scene as THREE.Scene & { environmentIntensity?: number }).environmentIntensity = isOutdoor
      ? 0.12 + sky.daylight * 0.28 + sky.dusk * 0.10
      : 0.34 + sky.daylight * 0.24;

    this.hemiLight.color.setRGB(sky.hemiSky[0], sky.hemiSky[1], sky.hemiSky[2]);
    this.hemiLight.groundColor.setRGB(sky.hemiGround[0] * 0.65, sky.hemiGround[1] * 0.65, sky.hemiGround[2] * 0.65);
    this.hemiLight.intensity = isOutdoor ? 0.14 + gi.wSky * 0.24 : 0.45 + sky.daylight * 0.25;

    if (isOutdoor && sky.daylight > 0.14) {
      const goldenBoost = sky.dusk > 0.25;
      if (goldenBoost) {
        this.sunLight.color.setRGB(1.0, 0.76, 0.48);
      } else {
        this.sunLight.color.setRGB(1.0, 0.95, 0.86);
      }
      this.sunLight.intensity = input.isRaining ? 1.45 : 4.35;
    } else if (isOutdoor) {
      this.sunLight.color.setRGB(0.45, 0.60, 0.92);
      this.sunLight.intensity = 0.52;
    } else {
      this.sunLight.color.setRGB(sky.keyColor[0], sky.keyColor[1], sky.keyColor[2]);
      this.sunLight.intensity = 1.15 + sky.daylight * 1.65;
    }

    this.pbrAsphalt.roughness = input.isRaining ? 0.16 : 0.62;
    this.pbrAsphalt.clearcoat = input.isRaining ? 0.96 : 0.42;

    // 3. Autonomous 37-Pose Actor Choreography & 60Hz PBD Physics
    const actors = resolveSceneActors(
      {
        scene: sc,
        placeTitle: input.placeTitle,
        minOfDay: input.minOfDay,
        t: input.t,
        reduceMotion: input.reduceMotion,
        crowdAllowed: input.crowdAllowed,
        isRaining: input.isRaining,
      },
      input.characters,
    );

    const physActorId = (ch: { channelNumber: number; idx: number }) =>
      ch.channelNumber > 0 ? ch.channelNumber : 20000 + ch.idx;

    // Q1: vans collide where they are drawn. The world pose is one frame old, so
    // stepActors sees the same lane z the renderer used on the previous frame.
    let actorColliders = sc.colliders;
    if (sc.kind === 'street' && this.deliveryColliders.length > 0) {
      const merged = this.stepCollidersScratch;
      merged.length = 0;
      for (let i = 0; i < sc.colliders.length; i++) merged.push(sc.colliders[i]);
      for (let i = 0; i < this.deliveryColliders.length; i++) merged.push(this.deliveryColliders[i]);
      actorColliders = merged;
    }

    const physMap = this.physics.stepActors(
      actors.map((a) => ({
        id: physActorId(a.input),
        x: a.x,
        y: a.y,
        z: a.z,
        yaw: a.yaw,
        seated: a.seatHeight !== undefined,
        sleeping: a.sleeping || a.readingInBed,
        isTreadmill: a.pose === 'treadmill_run',
        energyPace: a.energyPace,
        isMain: a.input.isMain,
      })),
      actorColliders,
      sc.roomBounds,
      input.dt,
      input.windMph,
      sc.isOutdoor,
      sc.groundAt,
    );

    // 4. Update Rigged 3D Humans (with bed sleeper/reader support)
    const fallbackDyn = this.dynBuilder;
    fallbackDyn.clear();
    this.pickBoxes.length = 0;
    let roomLighting: 'normal' | 'bedside' | 'lights_out' = 'normal';
    const overlays: ProjectedOverlayItem[] = [];
    const headPositions: { act: (typeof actors)[number]; headPos: [number, number, number] }[] = [];

    let starX = sc.defaultCam.target[0];
    let starY = 0.1;
    let starZ = sc.defaultCam.target[2];
    /** Main resident is in bed: frame the bed, not the standing-eye line. */
    let inBed: 'sleep' | 'read' | null = null;

    for (const act of actors) {
      const ch = act.input;
      if (act.roomLighting) roomLighting = act.roomLighting;

      if (ch.isMain && act.sleeping && sc.sleepSpot) {
        const res = appendSleeper3D(fallbackDyn, {
          x: sc.sleepSpot.x,
          bedTopY: sc.sleepSpot.bedTopY,
          z: sc.sleepSpot.z,
          idx: ch.idx,
          channelNumber: ch.channelNumber,
          name: ch.name,
          color: ch.color,
          plumbob: ch.plumbob,
          t: input.t,
          facingX: sc.sleepSpot.facingX,
          pillow: sc.sleepSpot.pillow,
          blanketEdgeX: sc.sleepSpot.blanketEdgeX,
          duvetHex: sc.sleepSpot.duvetHex,
        });
        headPositions.push({ act, headPos: res.headPos });
        starX = sc.sleepSpot.x;
        starY = sc.sleepSpot.bedTopY;
        starZ = sc.sleepSpot.z;
        inBed = 'sleep';
        continue;
      }

      if (ch.isMain && act.readingInBed && sc.sleepSpot) {
        const res = appendBedReader3D(fallbackDyn, {
          x: sc.sleepSpot.x,
          bedTopY: sc.sleepSpot.bedTopY,
          z: sc.sleepSpot.z,
          idx: ch.idx,
          channelNumber: ch.channelNumber,
          name: ch.name,
          color: ch.color,
          plumbob: ch.plumbob,
          t: input.t,
          facingX: sc.sleepSpot.facingX,
          traits: ch.traits,
        });
        headPositions.push({ act, headPos: res.headPos });
        starX = sc.sleepSpot.x;
        starY = sc.sleepSpot.bedTopY;
        starZ = sc.sleepSpot.z;
        inBed = 'read';
        continue;
      }

      const phys = physMap.get(physActorId(ch));
      // R1: while a scripted ragdoll owns this actor the rig supplies the silhouette.
      const ragdoll = this.physics.ragdollFor(physActorId(ch));
      const isSeated = act.seatHeight !== undefined;
      const ax = isSeated ? act.x : phys ? phys.x : act.x;
      const ay = phys ? phys.y : act.y;
      const az = isSeated ? act.z : phys ? phys.z : act.z;
      const ayaw = isSeated ? act.yaw : phys ? phys.yaw : act.yaw;

      const dna = resolveCharacterDna({
        channelNumber: ch.channelNumber,
        idx: ch.idx,
        name: ch.name,
        traits: ch.traits,
      });

      const actorKey = `${ch.channelNumber || ch.idx}_${ch.name}`;
      const rig = this.getOrCreateRiggedActor(actorKey, dna, ch.idx);
      const heightScale = clamp(dna.heightM / 1.84, 0.86, 1.06);

      if (rig) {
        this.applyActorAppearance(rig, dna, ch.color, ch.role, ch.idx, Boolean(act.isPajamas));
        const buildWidth =
          dna.somatotype === 'ectomorph'
            ? 0.93
            : dna.somatotype === 'athletic'
              ? 1.05
              : dna.somatotype === 'endomorph'
                ? 1.08
                : 1.0;
        const baseY = isSeated ? (act.seatHeight ?? 0.46) - (rig.hipsWorldRestY - 0.08) * heightScale : ay;
        if (ragdoll) {
          const tilt = ragdollBodyTilt(ragdoll.up, ayaw);
          rig.root.position.set(ax, ay, az);
          rig.root.rotation.set(tilt.pitch, ayaw, tilt.roll);
        } else {
          rig.root.position.set(ax, baseY, az);
          rig.root.rotation.set(0, ayaw, 0);
        }
        rig.root.scale.set(heightScale * buildWidth, heightScale, heightScale * buildWidth);
        rig.root.visible = true;

        this.poseRiggedActor(
          rig,
          ragdoll ? RAGDOLL_POSE_FOR_KIND[ragdoll.kind] : act.pose,
          input.t,
          input.dt,
          ch.idx,
          phys?.gaitPhase ?? input.t * 4.5,
          phys?.speed ?? 0,
          act.showBubble,
          act.seatHeight,
          act.stageGroove,
        );
      }

      const headY = (isSeated ? (act.seatHeight ?? 0.46) + 0.78 : ay + dna.heightM * 0.94);
      headPositions.push({ act, headPos: [ax, headY, az] });

      if (!ch.isMain && ch.channelNumber > 0) {
        this.pickBoxes.push({
          ch: ch.channelNumber,
          name: ch.name,
          min: [ax - 0.34, ay, az - 0.34],
          max: [ax + 0.34, headY + 0.14, az + 0.34],
        });
      } else if (ch.isMain) {
        starX = ax;
        starY = ay;
        starZ = az;
      }
    }

    // Hide stale pooled actors from previous frames/channels
    for (const [, entry] of this.riggedActors) {
      if (entry.lastFrameUsed !== this.frameNo) {
        entry.root.visible = false;
      }
    }

    disposeGroupGeos(this.fallbackDynGroup);
    const fbBuilt = fallbackDyn.build();
    if (fbBuilt.indexCount > 0) {
      this.fallbackDynGroup.add(builtMeshToGroup(fbBuilt, this.materials, true, true, false));
    }

    // 5. Free Camera Framing & Smooth Damped Tracking (resident base + unlocked pan & roam offsets)
    let goalTargetX = sc.defaultCam.target[0];
    let goalTargetY = sc.defaultCam.target[1];
    let goalTargetZ = sc.defaultCam.target[2];

    if (this.hasManualRoam) {
      goalTargetX += this.roamOffsetX;
      goalTargetZ += this.roamOffsetZ;
    } else if (sc.kind === 'street') {
      goalTargetX = starX + 0.75;
      goalTargetY = starY + 1.42;
      goalTargetZ = 1.25;
    } else if (sc.stations.some((s) => s.zone === 'stage')) {
      // Frame both the raised live band stage (y = 0.64..2.4, z = -2.4..-0.6) and the concert floor crowd!
      goalTargetX = clamp(starX * 0.42, -1.15, 1.15);
      goalTargetY = 1.48;
      goalTargetZ = -0.55;
    } else if (inBed) {
      // A resident in bed is framed on the bed itself (head, shoulders, blanket), not on
      // the standing-eye line — the old clamp parked the camera 0.85 m off the mattress.
      goalTargetX = clamp(starX - sc.sleepSpot!.facingX * 0.25, -3.3, 3.3);
      goalTargetY = starY + (inBed === 'sleep' ? 0.32 : 0.75);
      goalTargetZ = sc.sleepSpot!.pillow.z + 0.1;
    } else {
      goalTargetX = clamp(starX, -2.2, 2.2);
      goalTargetY = starY + 1.2;
      goalTargetZ = sc.defaultCam.target[2];
    }
    goalTargetX += this.panOffsetX;
    goalTargetZ += this.panOffsetZ;

    const tileW = sc.scrollTileWidth ?? 18.0;
    const baseCell = sc.kind === 'street' ? Math.round(goalTargetX / tileW) : 0;
    if (sc.kind === 'street') {
      // Lock ALL street groups to exact 18.0m periodic tile boundaries (eliminates 1.8m road/crosswalk jerking!)
      this.scrollGroup.position.x = baseCell * tileW;
      this.glbOutdoorGroup.position.x = baseCell * tileW;
      this.southBoulevardGroup.position.x = baseCell * tileW;
      this.staticGroup.position.x = baseCell * tileW;
    } else {
      this.scrollGroup.position.x = 0;
      this.glbOutdoorGroup.position.x = 0;
      this.southBoulevardGroup.position.x = 0;
      this.staticGroup.position.x = 0;
    }

    // Position Sun Shadow Frustum diagonally across the boulevard for unmistakable crisp architectural & character shadows!
    const shSunX = sky.daylight > 0.14 ? -0.42 : -0.35;
    const shSunY = sky.daylight > 0.14 ? Math.max(0.46, sky.sunDir[1]) : 0.55;
    const shSunZ = sky.daylight > 0.14 ? 0.52 : 0.35;
    const shLen = Math.hypot(shSunX, shSunY, shSunZ) || 1;
    this.sunLight.target.position.set(goalTargetX, 0.5, goalTargetZ);
    this.sunLight.position.set(
      goalTargetX + (shSunX / shLen) * 26,
      0.5 + (shSunY / shLen) * 26,
      goalTargetZ + (shSunZ / shLen) * 26,
    );

    // 6. Sync Dynamic Streetlamps & Indoor PointLights
    for (let i = 0; i < this.pointLights.length; i++) {
      const pl = this.pointLights[i];
      const lt = sc.lights[i];
      if (!lt) {
        pl.intensity = 0;
        continue;
      }
      let mult = isOutdoor ? nightLamps * 2.2 : 1.0;
      if (sc.kind === 'home') {
        const isCeiling = lt.pos[1] > 2.2;
        // Lights-out still has to read on a TV stream: keep a soft bedside pool so the
        // sleeper's body, blanket and face are visible instead of a black room.
        if (roomLighting === 'lights_out') mult = isCeiling ? 0.1 : 0.55;
        else if (roomLighting === 'bedside') mult = isCeiling ? 0.22 : 1.15;
      }
      pl.color.setRGB(lt.color[0], lt.color[1], lt.color[2]);
      pl.position.set(lt.pos[0] + (sc.kind === 'street' ? baseCell * tileW : 0), lt.pos[1], lt.pos[2]);
      pl.distance = lt.radius * 1.65;
      pl.intensity = lt.intensity * mult * 0.95;
    }

    // 7. Real High-Poly Curved 3D Street Vehicles (`StreetTrafficSim`: pedestrian braking + spinning wheels!)
    this.vehicleRootGroup.visible = sc.kind === 'street';
    if (sc.kind === 'street') {
      const walkerObstacles = actors.map((a) => {
        const p = physMap.get(physActorId(a.input));
        return { x: p ? p.x : a.x, z: p ? p.z : a.z, radius: 0.35 };
      });
      const cars = this.trafficSim.step({
        t: input.t,
        dt: input.dt,
        anchorX: goalTargetX,
        seed: `${input.hubSlug}_${input.residentIdx}`,
        actors: walkerObstacles,
        headlightsOn: nightLamps > 0.15 || input.isRaining,
        wetness: this.wetness,
      });

      for (let ci = 0; ci < cars.length; ci++) {
        const c = cars[ci];
        const vInst = this.getOrCreateVehicle(c.id, input.residentIdx + ci * 5);
        if (!vInst) continue;
        vInst.root.visible = true;
        // Space 3 visual boulevard lanes cleanly across z = 1.82..6.12 so cruising cars NEVER clip parked curb cars!
        const visualLaneZ = c.role === 'parked' ? 1.82 : c.dir === 1 ? 4.02 : 6.12;
        vInst.root.position.set(c.x, 0.01, visualLaneZ);
        const dirFlip = vInst.frontSignZ === 1 ? 0 : Math.PI;
        vInst.root.rotation.set(0, c.yaw + dirFlip, 0);

        const bodyColor = CAR_CLEARCOAT_COLORS[(input.residentIdx + ci * 3) % CAR_CLEARCOAT_COLORS.length];
        if (vInst.appliedHex !== bodyColor) {
          vInst.appliedHex = bodyColor;
          for (const pm of vInst.paintMats) pm.color.set(bodyColor);
        }
        const hEmis = c.headlightsOn ? 2.4 : 0.12;
        const tEmis = c.braking ? 3.0 : c.headlightsOn ? 1.25 : 0.18;
        for (const hm of vInst.headlightMats) hm.emissiveIntensity = hEmis;
        for (const tm of vInst.taillightMats) tm.emissiveIntensity = tEmis;

        const spin = (c.wheelSpin ?? 0) * vInst.frontSignZ;
        for (const w of vInst.wheels) {
          w.obj.rotation.set(spin, 0, 0);
        }
      }
      // Q1: delivery fleet on the authored lane (kept block-local, shifted to the camera anchor).
      this.deliveryVans.length = 0;
      this.deliveryColliders.length = 0;
      const anchorX = goalTargetX;
      if (sc.street && sc.street.lanes.length > 0) {
        const spec = sc.street.lanes[0];
        const key = `${spec.id}:${spec.docks.join(',')}`;
        if (!this.deliveryFleet || this.deliveryFleetKey !== key) {
          this.deliveryFleet = new DeliveryFleet({
            lane: buildStreetLane(spec),
            docks: spec.docks.map((x) => dockArcLength(spec, x)),
            seed: hashSeed(spec.id),
          });
          this.deliveryFleetKey = key;
        }
        if (!input.reduceMotion) {
          const local = this.deliveryActorsScratch;
          local.length = walkerObstacles.length;
          for (let i = 0; i < walkerObstacles.length; i++) {
            const a = walkerObstacles[i];
            const prev = local[i];
            if (prev) {
              prev.x = a.x - anchorX;
              prev.z = a.z;
              prev.radius = a.radius;
            } else {
              local[i] = { x: a.x - anchorX, z: a.z, radius: a.radius };
            }
          }
          const vans = this.deliveryFleet.step(input.dt, local);
          for (let i = 0; i < vans.length; i++) this.deliveryVans.push(vans[i]);
        }
      }
      for (let vi = 0; vi < this.deliveryVans.length; vi++) {
        const van = this.deliveryVans[vi];
        const inst = this.getOrCreateVan(van.id);
        inst.root.visible = true;
        // Q1: draw on the authored lane (van.z), the same plane the collider uses.
        inst.root.position.set(van.x + anchorX, 0.01, van.z);
        inst.root.rotation.set(0, van.heading, 0);
        inst.head.emissiveIntensity = nightLamps > 0.15 || input.isRaining ? 2.4 : 0.12;
        inst.tail.emissiveIntensity = van.braking ? 3.0 : 1.1;
        for (const w of inst.wheels) w.rotation.x = van.wheelSpin;
      }
      this.syncDeliveryColliders(anchorX);
      for (const [, v] of this.vanPool) {
        if (v.lastFrameUsed !== this.frameNo) v.root.visible = false;
      }
      for (const [, v] of this.vehiclePool) {
        if (v.lastFrameUsed !== this.frameNo) v.root.visible = false;
      }
    }

    // 8. Rain Particles
    if (this.rainPoints) {
      this.rainPoints.visible = sc.isOutdoor && input.isRaining && !input.reduceMotion;
      if (this.rainPoints.visible) {
        this.rainPoints.position.x = goalTargetX;
        const attr = this.rainPoints.geometry.getAttribute('position') as THREE.BufferAttribute;
        const arr = attr.array as Float32Array;
        const drop = Math.min(input.dt, 0.05) * 15.5;
        for (let i = 0; i < arr.length; i += 3) {
          arr[i + 1] -= drop;
          if (arr[i + 1] < 0) arr[i + 1] = 14;
        }
        attr.needsUpdate = true;
      }
    }

    // 9. Smooth Critically-Damped Camera Orbit + Portrait Aspect Pullback + Indoor Wall Clamping
    const effDist = this.dist * computePortraitDistanceMultiplier(this.cssW, this.cssH) * (inBed ? 0.66 : 1);
    // A sleeper is seen from above the bed, not from standing eye level, so the face and
    // the body under the blanket both read.
    const effEl = inBed ? Math.max(this.el, 0.5) : this.el;
    const desiredCamX = goalTargetX + Math.sin(this.az) * Math.cos(effEl) * effDist;
    const desiredCamY = goalTargetY + Math.sin(effEl) * effDist;
    const desiredCamZ = goalTargetZ + Math.cos(this.az) * Math.cos(effEl) * effDist;

    let clampedX = desiredCamX;
    let clampedY = Math.max(0.32, desiredCamY);
    let clampedZ = desiredCamZ;
    if (!isOutdoor && sc.roomBounds && clampedY < sc.roomBounds.maxY + 0.35) {
      clampedX = clamp(clampedX, sc.roomBounds.minX + 0.22, sc.roomBounds.maxX - 0.22);
      clampedZ = clamp(clampedZ, sc.roomBounds.minZ + 0.22, sc.roomBounds.maxZ + 8.5);
    }

    const camLerp = this.camInitialized ? Math.min(1, input.dt * 8.5) : 1.0;
    this.camInitialized = true;
    this.smoothCamTarget.lerp(new THREE.Vector3(goalTargetX, goalTargetY, goalTargetZ), camLerp);
    this.smoothCamPos.lerp(new THREE.Vector3(clampedX, clampedY, clampedZ), camLerp);

    this.camera.position.copy(this.smoothCamPos);
    this.camera.lookAt(this.smoothCamTarget);
    this.skyMesh.position.copy(this.smoothCamPos);
    this.cloudDome.position.copy(this.smoothCamPos);

    // Update GTAO uniforms (crisp full-scene focus across free camera zoom)
    this.gtaoPass.enabled = this.qualityTier !== 'T2';
    this.gtaoPass.uniforms['uDofAmount'].value = 0.0;
    this.gtaoPass.uniforms['uFocusDist'].value = this.smoothCamPos.distanceTo(this.smoothCamTarget);
    this.bloomPass.strength = isOutdoor ? 0.08 + nightLamps * 0.09 + sky.dusk * 0.05 : 0.10;
    this.renderer.toneMappingExposure = isOutdoor
      ? 0.84 + sky.daylight * 0.08 + sky.dusk * 0.06
      : roomLighting === 'lights_out'
        ? 0.86
        : 0.96;

    try {
      this.composer.render();
    } catch {
      this.renderer.setRenderTarget(null);
      this.renderer.render(this.scene, this.camera);
    }

    // 10. Project 2D HUD Overlays (Nameplates & Chat/Sleep Bubbles)
    const proj = new THREE.Vector3();
    for (const { act, headPos } of headPositions) {
      proj.set(headPos[0], headPos[1] + 0.18, headPos[2]).project(this.camera);
      if (proj.z > -1 && proj.z < 1) {
        overlays.push({
          x: (proj.x * 0.5 + 0.5) * this.cssW,
          y: (-proj.y * 0.5 + 0.5) * this.cssH,
          name: act.input.name,
          channelNumber: act.input.channelNumber,
          isMain: act.input.isMain,
          hovered: act.input.channelNumber > 0 && input.hoveredCh === act.input.channelNumber,
          showBubble: act.showBubble,
          sleeping: act.sleeping,
        });
      }
    }

    // 11. Quality Tier Hysteresis (ignoring initial 45-frame GLB/shader warmup spike!) & Live `?perf=1` HUD Telemetry
    const frameMs = performance.now() - frameT0;
    if (this.frameNo > 45) {
      const clampedMs = Math.min(frameMs, 45);
      this.emaFrameMs = this.emaFrameMs * 0.93 + clampedMs * 0.07;
      this.frameHist.push(frameMs);
      if (this.frameHist.length > 90) this.frameHist.shift();
    }

    const forced = parseQualityTierOverride(this.tierOverride);
    if (forced) {
      this.qualityTier = forced;
    } else if (this.frameNo > 60) {
      if (this.emaFrameMs > 26) this.qualityTier = 'T2';
      else if (this.emaFrameMs > 19) this.qualityTier = 'T1';
      else this.qualityTier = 'T0';
    }
    this.bloomPass.enabled = this.qualityTier !== 'T2';
    this.smaaPass.enabled = this.qualityTier === 'T0';

    const drawCalls = this.renderer.info.render.calls;
    const tris = this.renderer.info.render.triangles;
    const verts = tris * 3;
    if (typeof window !== 'undefined') {
      const sorted = [...this.frameHist].sort((a, b) => a - b);
      const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? frameMs;
      (window as unknown as Record<string, unknown>).__stagePerf = {
        engine: 'three-gta-pbr-glb',
        tier: this.qualityTier,
        dpr: Number(this.dpr.toFixed(2)),
        frameMs: Number(frameMs.toFixed(2)),
        frameP95: Number(p95.toFixed(2)),
        drawCalls,
        triangles: tris,
        verts,
        actors: actors.length,
        loadedGlbs: this.modelTemplates.size,
      };
      if (this.perfChip && input.t - this.perfChipAt >= 0.5) {
        this.perfChipAt = input.t;
        this.perfChip.textContent =
          `stage perf · three-gta-pbr · tier ${this.qualityTier} · dpr ${this.dpr.toFixed(2)}\n` +
          `frame   ${frameMs.toFixed(2)} / ${BUDGET.frameMs} ms (p95 ${p95.toFixed(2)})\n` +
          `assets  ${this.modelTemplates.size}/17 GLBs · rig-actors ${this.riggedActors.size} · cars ${this.vehiclePool.size}\n` +
          `draws   ${drawCalls} · tris ${tris} · actors ${actors.length}\n` +
          `build   ${buildMs.toFixed(2)} ms · rebuilds ${this.rebuildCount} · cell ${baseCell}`;
      }
    }

    return overlays;
  }

  dispose(): void {
    this.disposed = true;
    if (this.qaOwner) {
      const at = QA_STAGE_OWNERS.indexOf(this.qaOwner);
      if (at >= 0) QA_STAGE_OWNERS.splice(at, 1);
      this.qaOwner = null;
    }
    if (this.perfChip) {
      this.perfChip.remove();
      this.perfChip = null;
    }
    disposeGroupGeos(this.staticGroup);
    disposeGroupGeos(this.volumetricGroup);
    disposeGroupGeos(this.scrollGroup);
    disposeGroupGeos(this.southBoulevardGroup);
    disposeGroupGeos(this.fallbackDynGroup);
    for (const m of Object.values(this.materials)) m.dispose();
    this.composer.dispose();
    this.renderer.dispose();
  }
}
