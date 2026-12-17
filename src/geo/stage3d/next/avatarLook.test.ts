// Avatar look tests (avatarLook.ts). These run in Node without a DOM: the texture
// normalisation guards on `document` and is covered by the live-renderer checks, while the
// geometry identity pipeline (skull frame, face sculpt, hair silhouettes, beard transplant)
// runs against the shipped avatar GLBs.

import { readFileSync } from 'node:fs';

import * as THREE from 'three';

import { applyLook, buildBeard, effectiveFaceWeights, lookKey, pickWardrobe, remapJoints, sculptFace, styleHair, DNA_POPULATION } from './avatarLook';
import type { SkullFrame } from './avatarLook';
import { measureSkullFrame } from './avatarLook';
import type { FaceDNA } from '../faceDna';

// ─── minimal GLB reader (positions/normals/uv/indices/skin) ───

type GltfJson = {
  meshes: { name: string; primitives: { attributes: Record<string, number>; indices?: number; material: number }[] }[];
  nodes: { name?: string; mesh?: number; translation?: number[]; children?: number[] }[];
  accessors: { bufferView: number; componentType: number; type: string; count: number }[];
  bufferViews: { byteOffset?: number; byteLength: number }[];
  materials: { name: string }[];
  skins?: { joints: number[] }[];
};

const COMPONENTS: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
const TYPE_SIZE: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };

function accessorData(bin: Buffer, json: GltfJson, index: number): Float32Array {
  const a = json.accessors[index];
  const bv = json.bufferViews[a.bufferView];
  const n = COMPONENTS[a.type];
  const sz = TYPE_SIZE[a.componentType];
  const stride = sz * n;
  const base = (bv.byteOffset ?? 0);
  const out = new Float32Array(a.count * n);
  for (let e = 0; e < a.count; e++) {
    for (let c = 0; c < n; c++) {
      const o = base + e * stride + c * sz;
      if (a.componentType === 5126) out[e * n + c] = bin.readFloatLE(o);
      else if (a.componentType === 5121) out[e * n + c] = bin.readUInt8(o);
      else if (a.componentType === 5123) out[e * n + c] = bin.readUInt16LE(o);
      else if (a.componentType === 5125) out[e * n + c] = bin.readUInt32LE(o);
      else if (a.componentType === 5122) out[e * n + c] = bin.readInt16LE(o);
    }
  }
  return out;
}

function loadAvatarMeshes(file: string): Record<string, THREE.BufferGeometry> {
  const buf = readFileSync(file);
  const jsonLen = buf.readUInt32LE(12);
  const json = JSON.parse(buf.subarray(20, 20 + jsonLen).toString('utf8').replace(/\0+$/, '')) as GltfJson;
  const binOffset = 20 + jsonLen;
  const bin = buf.subarray(binOffset + 8, binOffset + 8 + buf.readUInt32LE(binOffset));
  const out: Record<string, THREE.BufferGeometry> = {};
  for (const mesh of json.meshes) {
    const prim = mesh.primitives[0];
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(Array.from(accessorData(bin, json, prim.attributes.POSITION)), 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(Array.from(accessorData(bin, json, prim.attributes.NORMAL)), 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(Array.from(accessorData(bin, json, prim.attributes.TEXCOORD_0)), 2));
    geo.setAttribute('skinIndex', new THREE.Float32BufferAttribute(Array.from(accessorData(bin, json, prim.attributes.JOINTS_0)), 4));
    geo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(Array.from(accessorData(bin, json, prim.attributes.WEIGHTS_0)), 4));
    if (prim.indices !== undefined) {
      const idx = accessorData(bin, json, prim.indices);
      geo.setIndex(Array.from(idx, (v) => Math.round(v)));
    }
    out[mesh.name] = geo;
  }
  return out;
}

// Real Head-bone heights from the GLB rigs (bind pose), so donor->target beard mapping works.
const HEAD_BONE_Y: Record<string, number> = { 'char_f1.glb': 1.561, 'char_m1.glb': 1.648, 'char_m3.glb': 1.648 };

function skinned(name: string, geo: THREE.BufferGeometry, model: string): THREE.SkinnedMesh {
  const m = new THREE.SkinnedMesh(geo, new THREE.MeshStandardMaterial({ name: `${name}Mat` }));
  m.name = name;
  // Minimal stand-in skeleton: identity bones named after the highest referenced joint
  // index, with the shared Head joint (39) carrying its real name and rig height.
  let maxJ = 0;
  const si = geo.getAttribute('skinIndex');
  for (let i = 0; i < si.count; i++) {
    for (let c = 0; c < 4; c++) maxJ = Math.max(maxJ, si.array[i * 4 + c]);
  }
  const bones: THREE.Bone[] = [];
  for (let i = 0; i <= maxJ; i++) {
    const b = new THREE.Bone();
    b.name = i === 39 ? 'Head' : `J${i}`;
    if (i === 39) b.position.set(0, HEAD_BONE_Y[model] ?? 1.6, 0);
    bones.push(b);
  }
  const holder = new THREE.Group();
  for (const b of bones) holder.add(b);
  holder.updateMatrixWorld(true);
  m.bind(new THREE.Skeleton(bones), new THREE.Matrix4());
  return m;
}

function makeRig(file: string): { root: THREE.Object3D; head: THREE.SkinnedMesh; hair: THREE.SkinnedMesh; beard: THREE.SkinnedMesh | null; teeth: THREE.SkinnedMesh } {
  const meshes = loadAvatarMeshes(file);
  const model = file.split('/').pop()!;
  const root = new THREE.Group();
  const head = skinned('Wolf3D_Head', meshes.Wolf3D_Head, model);
  const hair = skinned('Wolf3D_Hair', meshes.Wolf3D_Hair, model);
  const teeth = skinned('Wolf3D_Teeth', meshes.Wolf3D_Teeth, model);
  const beard = meshes.Wolf3D_Beard ? skinned('Wolf3D_Beard', meshes.Wolf3D_Beard, model) : null;
  root.add(head, hair, teeth);
  if (beard) root.add(beard);
  root.updateMatrixWorld(true);
  return { root, head, hair, beard, teeth };
}

const DNA: FaceDNA = {
  ch: 0,
  gender: 'm',
  skinHex: '#d5a58a',
  melanin: 0.3,
  hemoglobin: 0.4,
  irisHex: '#5a4632',
  hairHex: '#3a2a1e',
  hairHighlightHex: '#6a5040',
  hairSilhouette: 'buzz_fade',
  facialHair: 'boxed_beard',
  glasses: 'rectangular',
  earrings: false,
  somatotype: 'mesomorph',
  heightM: 1.8,
  jawWidth: 0.7,
  faceAspect: 0.4,
  chinProjection: 1.0,
  cheekboneProminence: -1.0,
  browHeight: 1.0,
  browTilt: -0.2,
  eyeSpacing: -0.1,
  eyeTilt: 0.3,
  eyeAperture: -0.35,
  noseLength: 0.1,
  noseWidth: 0.7,
  noseBridge: 1.0,
  mouthWidth: 1.0,
  lipFullness: -0.4,
  ageLines: 0.4,
};

// ─── effectiveFaceWeights ───

describe('effectiveFaceWeights', () => {
  it('centres live weights into [-1, 1]', () => {
    const w = effectiveFaceWeights(DNA, 7);
    for (const key of Object.keys(DNA_POPULATION) as (keyof typeof DNA_POPULATION)[]) {
      expect(w[key]).toBeGreaterThanOrEqual(-1);
      expect(w[key]).toBeLessThanOrEqual(1);
    }
    expect(w.jawWidth).toBeCloseTo((0.7 - 0.23) / 0.5, 5);
  });

  it('replaces degenerate weights with seeded rolls that vary per resident', () => {
    const a = effectiveFaceWeights(DNA, 1);
    const b = effectiveFaceWeights(DNA, 2);
    expect(a.cheekboneProminence).not.toBe(b.cheekboneProminence);
    expect(a.noseBridge).not.toBe(b.noseBridge);
    const again = effectiveFaceWeights(DNA, 1);
    expect(again.cheekboneProminence).toBe(a.cheekboneProminence);
  });
});

// ─── wardrobe ───

describe('pickWardrobe', () => {
  it('is deterministic and role-aware', () => {
    const a = pickWardrobe({ seed: 42, isPajamas: false });
    const b = pickWardrobe({ seed: 42, isPajamas: false });
    expect(a).toEqual(b);
    const chef = pickWardrobe({ seed: 3, role: 'sous chef at harbor town kitchen', isPajamas: false });
    expect(['#f2efe8', '#e9e5dc', '#f4f1ea']).toContain(chef.top);
    const pj = pickWardrobe({ seed: 42, isPajamas: true });
    expect(pj.top).not.toBe(a.top);
  });

  it('contrains a neon channel colour when worn as the top', () => {
    const w = pickWardrobe({ seed: 0, channelColor: '#d8ff3e', isPajamas: false });
    expect(w.top).toMatch(/^#[0-9a-f]{6}$/i);
  });
});

// ─── geometry pipeline against the shipped GLBs ───

const F1 = 'public/world/models/char_f1.glb';
const M1 = 'public/world/models/char_m1.glb';
const M3 = 'public/world/models/char_m3.glb';

describe('skull frame and hair (char_f1)', () => {
  const rig = makeRig(F1);
  let frame: SkullFrame;
  beforeAll(() => {
    frame = measureSkullFrame(rig.root, rig.head);
  });

  it('measures a plausible head from the mesh', () => {
    expect(frame.H).toBeGreaterThan(0.28);
    expect(frame.H).toBeLessThan(0.34);
    expect(frame.eyeY).toBeGreaterThan(frame.y0 + 0.5 * frame.H);
    expect(frame.noseTipY).toBeGreaterThan(frame.mouthY);
    expect(frame.mouthY).toBeGreaterThan(frame.chinY);
    // tables fully sealed
    for (let i = 0; i < frame.reach.data.length; i++) expect(frame.reach.data[i]).toBeGreaterThanOrEqual(0);
    for (let i = 0; i < frame.skull.data.length; i++) expect(frame.skull.data[i]).toBeGreaterThan(0);
    // the front skull radius must not balloon past the crown radius (the old max-seal bug)
    const frontLow = frame.skull.sample(frame.skull.na / 2, 3);
    const crown = Math.max(...Array.from(frame.skull.data));
    expect(frontLow).toBeLessThan(crown);
  });

  it.each(['long_straight', 'wavy_lob', 'curly_coils', 'high_bun', 'ponytail', 'buzz_fade', 'pompadour'] as const)(
    'styles %s with finite geometry and distinct lengths',
    (style) => {
      const hair = skinned('Wolf3D_Hair', rig.hair.geometry.clone(), 'char_f1.glb');
      const before = hair.geometry.getAttribute('position').clone();
      const { extras } = styleHair(hair, frame, style, 5);
      const after = hair.geometry.getAttribute('position');
      expect(after.count).toBe(before.count);
      let minY = Infinity;
      for (let i = 0; i < after.count; i++) {
        for (let c = 0; c < 3; c++) expect(Number.isFinite(after.array[i * 3 + c])).toBe(true);
        minY = Math.min(minY, after.getY(i));
      }
      if (style === 'long_straight') {
        expect(minY).toBeLessThan(frame.napeY - 0.2 * frame.H);
      }
      if (style === 'wavy_lob' || style === 'buzz_fade' || style === 'high_bun') {
        // clearly shorter than the shipped long cut
        let beforeMin = Infinity;
        for (let i = 0; i < before.count; i++) beforeMin = Math.min(beforeMin, before.getY(i));
        expect(minY).toBeGreaterThan(beforeMin + 0.01);
      }
      if (style === 'high_bun' || style === 'ponytail') expect(extras.length).toBeGreaterThan(0);
      else expect(extras.length).toBe(0);
    },
  );
});

describe('beard transplant (char_m1 donor onto char_f1 target)', () => {
  const fRig = makeRig(F1);
  const m1Rig = makeRig(M1);
  const m3Rig = makeRig(M3);
  let frame: SkullFrame;
  beforeAll(() => {
    // sculpt the target head first, exactly like applyLook does
    frame = measureSkullFrame(fRig.root, fRig.head);
    const pos = fRig.head.geometry.getAttribute('position');
    const arr = new Float32Array(pos.array as Float32Array);
    sculptFace(arr, frame, effectiveFaceWeights({ ...DNA, gender: 'f' }, 11));
    (pos as THREE.BufferAttribute).copyArray(arr);
    pos.needsUpdate = true;
    fRig.head.geometry.computeVertexNormals();
    fRig.head.geometry.computeBoundingSphere();
  });

  it('builds a boxed beard on a female body from the m1 donor', () => {
    const geo = buildBeard(
      'boxed_beard',
      { head: fRig.head, root: fRig.root, own: null, donor: { mesh: m1Rig.beard!, root: m1Rig.root } },
      measureSkullFrame(fRig.root, fRig.head),
    );
    expect(geo).not.toBeNull();
    const pos = geo!.getAttribute('position');
    expect(pos.count).toBe(m1Rig.beard!.geometry.getAttribute('position').count);
    for (let i = 0; i < pos.count; i++) {
      for (let c = 0; c < 3; c++) expect(Number.isFinite(pos.array[i * 3 + c])).toBe(true);
    }
    // the beard must sit on the lower face: its top may reach the nostrils, its
    // bottom must hang below the mouth, and nothing may reach the forehead.
    for (let i = 0; i < pos.count; i++) expect(pos.getY(i)).toBeLessThan(frame.mouthY + 0.11 * frame.H);
    let minY = Infinity;
    for (let i = 0; i < pos.count; i++) minY = Math.min(minY, pos.getY(i));
    expect(minY).toBeLessThan(frame.mouthY);
  });

  it('buries out-of-region vertices for stubble but keeps region vertices proud', () => {
    const stubGeo = buildBeard(
      'stubble',
      { head: fRig.head, root: fRig.root, own: null, donor: { mesh: m3Rig.beard!, root: m3Rig.root } },
      measureSkullFrame(fRig.root, fRig.head),
    );
    const boxGeo = buildBeard(
      'boxed_beard',
      { head: fRig.head, root: fRig.root, own: null, donor: { mesh: m3Rig.beard!, root: m3Rig.root } },
      measureSkullFrame(fRig.root, fRig.head),
    );
    expect(stubGeo).not.toBeNull();
    expect(boxGeo).not.toBeNull();
    const a = stubGeo!.getAttribute('position');
    const b = boxGeo!.getAttribute('position');
    expect(a.count).toBe(b.count);
    // different lifts → different geometry
    let diff = 0;
    for (let i = 0; i < a.count; i++) {
      if (Math.abs(a.getY(i) - b.getY(i)) > 1e-4) diff++;
    }
    expect(diff).toBeGreaterThan(0);
  });
});

describe('joint remap and look key', () => {
  it('remaps donor joint indices by name', () => {
    const boneA = (n: string) => Object.assign(new THREE.Bone(), { name: n });
    const donorBones = [boneA('Hips'), boneA('Spine'), boneA('Head')];
    const targetBones = [boneA('Hips'), boneA('Extra'), boneA('Spine'), boneA('Head')];
    const donor = new THREE.Skeleton(donorBones);
    const target = new THREE.Skeleton(targetBones);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0], 3));
    geo.setAttribute('skinIndex', new THREE.Float32BufferAttribute([2, 0, 0, 0], 4));
    remapJoints(geo, donor, target);
    const j = geo.getAttribute('skinIndex');
    expect(j.array[0]).toBe(3); // Head moved 2 -> 3
  });

  it('lookKey changes with the dna and wardrobe but is stable otherwise', () => {
    const base = { dna: DNA, seed: 5, wardrobe: pickWardrobe({ seed: 5, isPajamas: false }) };
    const k1 = lookKey(base);
    expect(lookKey({ ...base })).toBe(k1);
    expect(lookKey({ ...base, dna: { ...DNA, hairHex: '#778899' } })).not.toBe(k1);
    expect(lookKey({ ...base, wardrobe: pickWardrobe({ seed: 6, isPajamas: false }) })).not.toBe(k1);
  });
});

describe('applyLook smoke (no DOM: geometry and skinning only)', () => {
  it('sculpts the head and rebuilds pieces without touching the template', () => {
    const rig = makeRig(M3);
    const dna: FaceDNA = { ...DNA, gender: 'm', hairSilhouette: 'curly_coils', facialHair: 'full_beard', glasses: 'aviator', earrings: false };
    const before = rig.head.geometry.getAttribute('position').getX(0);
    applyLook(rig.root, { dna, seed: 9, donorBeard: { mesh: rig.beard!, root: rig.root } });
    const after = rig.head.geometry.getAttribute('position');
    // head geometry was cloned and sculpted (differs from the template input)
    const tmpl = loadAvatarMeshes(M3).Wolf3D_Head.getAttribute('position');
    let moved = 0;
    for (let i = 0; i < after.count; i++) {
      if (Math.abs(after.getX(i) - tmpl.getX(i)) > 1e-5) moved++;
    }
    expect(moved).toBeGreaterThan(after.count * 0.3);
    expect(before).toBe(tmpl.getX(0));
    // look pieces exist (beard + glasses)
    const pieces = (rig.root.userData as { lookPieces?: THREE.Mesh[] }).lookPieces ?? [];
    expect(pieces.length).toBeGreaterThanOrEqual(2);
    // every piece carries skin weights so it follows the head bone
    for (const p of pieces) {
      const si = p.geometry.getAttribute('skinIndex');
      const sw = p.geometry.getAttribute('skinWeight');
      expect(si).toBeDefined();
      expect(sw).toBeDefined();
      expect(sw.array[0]).toBe(1);
    }
    // original beard mesh hidden
    expect(rig.beard!.visible).toBe(false);
    // deterministic: same inputs, same sculpt
    const first = after.array.slice() as Float32Array;
    applyLook(rig.root, { dna, seed: 9, donorBeard: { mesh: rig.beard!, root: rig.root } });
    const again = rig.head.geometry.getAttribute('position').array;
    for (let i = 0; i < first.length; i++) expect(Math.abs(again[i] - first[i])).toBeLessThan(1e-5);
  });
});
