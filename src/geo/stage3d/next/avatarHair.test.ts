// Regression guard for the live baldness fix (CH 110, 2026-12-09).
//
// The renderer rotates through a fixed list of avatar GLBs. A model can look
// bald even when it has a Wolf3D_Hair node, because that node may point at a
// scalp shell (char_m2 does: mesh Wolf3D_Head.001, 408 verts). So the check is
// on the hair mesh itself: it must be its own hair geometry, big enough to be
// hair, not a skin-tight copy of the head.

import { readFileSync } from 'node:fs';
import * as path from 'node:path';

import {
  AVATAR_MODEL_URLS,
  FEMALE_AVATAR_MODELS,
  MALE_AVATAR_MODELS,
  type AvatarModelKey,
} from './avatarModels';

// Real hair meshes in the rotation: 809 (m1/male), 1012 (m3), 1607 (f1..f3).
// The bald scalp shell is 408, so 600 separates the two cases with margin.
const MIN_REAL_HAIR_VERTS = 600;

type GltfAccessor = { count?: number };
type GltfPrimitive = { attributes: { POSITION: number } };
type GltfMesh = { name?: string; primitives?: GltfPrimitive[] };
type GltfNode = { name?: string; mesh?: number };
type GltfJson = {
  accessors?: GltfAccessor[];
  meshes?: GltfMesh[];
  nodes?: GltfNode[];
};

const GLB_MAGIC = 0x46546c67; // 'glTF'
const CHUNK_JSON = 0x4e4f534a; // 'JSON'

function readGlbJson(url: string): GltfJson {
  const file = path.resolve(process.cwd(), 'public', url.replace(/^\//, ''));
  const glb = readFileSync(file);
  expect(glb.readUInt32LE(0)).toBe(GLB_MAGIC);
  expect(glb.readUInt32LE(4)).toBe(2);
  const jsonLength = glb.readUInt32LE(12);
  expect(glb.readUInt32LE(16)).toBe(CHUNK_JSON);
  return JSON.parse(glb.subarray(20, 20 + jsonLength).toString('utf8')) as GltfJson;
}

/** Vertex count of the largest hair mesh, or 0 when the model has none. */
function hairMeshVerts(gltf: GltfJson): number {
  let best = 0;
  for (const node of gltf.nodes ?? []) {
    if (!(node.name ?? '').toLowerCase().includes('hair')) continue;
    if (node.mesh === undefined) continue;
    const mesh = gltf.meshes?.[node.mesh];
    if (!mesh) continue;
    // A scalp shell can sit on a node called Wolf3D_Hair but carry the head
    // mesh. Only count geometry that is named as hair.
    if (!(mesh.name ?? '').toLowerCase().includes('hair')) continue;
    let verts = 0;
    for (const prim of mesh.primitives ?? []) {
      verts += gltf.accessors?.[prim.attributes.POSITION]?.count ?? 0;
    }
    best = Math.max(best, verts);
  }
  return best;
}

const ROTATION: ReadonlyArray<readonly [string, AvatarModelKey]> = [
  ...FEMALE_AVATAR_MODELS.map((key) => ['female', key] as const),
  ...MALE_AVATAR_MODELS.map((key) => ['male', key] as const),
];

describe('avatar rotation hair coverage', () => {
  it('rotates at least one female and one male model', () => {
    expect(FEMALE_AVATAR_MODELS.length).toBeGreaterThan(0);
    expect(MALE_AVATAR_MODELS.length).toBeGreaterThan(0);
  });

  it.each(ROTATION)('%s model %s has a real hair mesh', (_gender, key) => {
    expect(hairMeshVerts(readGlbJson(AVATAR_MODEL_URLS[key]))).toBeGreaterThanOrEqual(MIN_REAL_HAIR_VERTS);
  });

  it('keeps the bald char_m2 scalp shell out of the rotation', () => {
    const rotation: readonly string[] = [...FEMALE_AVATAR_MODELS, ...MALE_AVATAR_MODELS];
    expect(rotation).not.toContain('char_m2');
    // Document why: the asset itself cannot pass the hair check.
    const charM2 = readGlbJson(AVATAR_MODEL_URLS.char_m2);
    expect(hairMeshVerts(charM2)).toBeLessThan(MIN_REAL_HAIR_VERTS);
  });
});
