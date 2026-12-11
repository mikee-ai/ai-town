/**
 * Swarm Worker 3B Jest Suite:
 *   1. RS-118 / O2 — GPU Instancing for LOD2 Distant Crowd (`instancer.ts`, `shaders.ts`)
 *   2. RS-120 / N3 — Static Mesh Sub-Chunk Partitioning & Gribb-Hartmann Frustum Culling (`geometry.ts`, `renderer.ts`)
 *   3. RS-121 / J4 — 2-Phase Amortized Venue-Change Rebuild (`renderer.ts`)
 *   4. W-S9 & W-S13 — Real GPU Texture 64 MB LRU Eviction & Roam Offset API (`renderer.ts`)
 */

import {
  MAT,
  MeshBuilder,
  VERTEX_STRIDE,
  partitionMeshChunks,
} from './geometry';
import {
  CROWD_BUCKET_COUNT,
  CrowdInstancer,
  IDLE_WALK_PHASE,
  INSTANCE_FLOATS,
  MAX_CROWD_INSTANCES,
  buildCrowdPrototypes,
  crowdBucketForSomatotype,
  getCrowdPrototypes,
} from './instancer';
import {
  hexToRgb,
  mat4LookAt,
  mat4Multiply,
  mat4Perspective,
  mat4TRS,
} from './math';
import {
  REAL_TEX_BUDGET_BYTES,
  RealTextureLruCache,
  SCENE_AMORTIZE_THRESHOLD_MS,
  Stage3DRenderer,
  aabbIntersectsFrustum,
  clampRoamPosition,
  estimateRgbaMipBytes,
  extractFrustumPlanes,
  mergeVisibleChunkRuns,
  shouldDeferSecondarySceneUpload,
} from './renderer';
import { SCENE_FS, SCENE_VS, SHADOW_VS } from './shaders';

describe('RS-118 / O2: LOD2 GPU Crowd Instancer & Shaders', () => {
  test('builds 3 distinct lightweight humanoid prototypes ONCE (<= 160 tris each, white fabric torso, grounded head/trousers, signed legs)', () => {
    const protosA = getCrowdPrototypes();
    const protosB = getCrowdPrototypes();
    expect(protosA).toBe(protosB);
    expect(protosA).toHaveLength(CROWD_BUCKET_COUNT);

    const fresh = buildCrowdPrototypes();
    const widths: number[] = [];

    for (let b = 0; b < CROWD_BUCKET_COUNT; b++) {
      const m = fresh[b];
      expect(m.indexCount % 3).toBe(0);
      const tris = m.indexCount / 3;
      expect(tris).toBeGreaterThanOrEqual(80);
      expect(tris).toBeLessThanOrEqual(160);

      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      let whiteTorsoVerts = 0;
      let groundedHeadVerts = 0;
      let leftLegVerts = 0;
      let rightLegVerts = 0;

      for (let v = 0; v < m.vertexCount; v++) {
        const o = v * VERTEX_STRIDE;
        const x = m.vertices[o];
        const y = m.vertices[o + 1];
        const nx = m.vertices[o + 3];
        const ny = m.vertices[o + 4];
        const nz = m.vertices[o + 5];
        const r = m.vertices[o + 8];
        const g = m.vertices[o + 9];
        const bl = m.vertices[o + 10];
        const matId = m.vertices[o + 11];
        const emis = m.vertices[o + 14];
        const anim = m.vertices[o + 15];

        expect(Number.isFinite(x)).toBe(true);
        expect(Math.hypot(nx, ny, nz)).toBeCloseTo(1, 2);

        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;

        if (matId === MAT.FABRIC && y > 0.82) {
          expect(r).toBeCloseTo(1, 3);
          expect(g).toBeCloseTo(1, 3);
          expect(bl).toBeCloseTo(1, 3);
          whiteTorsoVerts++;
        }
        if ((matId === MAT.CHARACTER || matId === MAT.HAIR) && y > 1.44) {
          groundedHeadVerts++;
          // Head/hair keeps grounded tones (not pure white)
          expect(r * g * bl).toBeLessThan(0.85);
        }
        if (anim === -1 && emis < -1.5) {
          expect(y).toBeLessThan(0.85);
          leftLegVerts++;
        }
        if (anim === 1 && emis > 1.5) {
          expect(y).toBeLessThan(0.85);
          rightLegVerts++;
        }
      }

      for (let i = 0; i < m.indexCount; i++) {
        expect(m.indices[i]).toBeLessThan(m.vertexCount);
      }

      expect(minY).toBeCloseTo(0, 2);
      expect(maxY).toBeGreaterThan(1.62);
      expect(maxY).toBeLessThan(1.80);
      expect(whiteTorsoVerts).toBeGreaterThan(16);
      expect(groundedHeadVerts).toBeGreaterThan(16);
      expect(leftLegVerts).toBeGreaterThan(10);
      expect(rightLegVerts).toBeGreaterThan(10);
      widths.push(maxX - minX);
    }

    // 0 (slim/ectomorph) < 1 (medium/mesomorph) < 2 (broad/endomorph)
    expect(widths[0]).toBeLessThan(widths[1]);
    expect(widths[1]).toBeLessThan(widths[2]);
    expect(crowdBucketForSomatotype('ectomorph')).toBe(0);
    expect(crowdBucketForSomatotype('mesomorph')).toBe(1);
    expect(crowdBucketForSomatotype('athletic')).toBe(1);
    expect(crowdBucketForSomatotype('endomorph')).toBe(2);
  });

  test('CrowdInstancer packs mat4 TRS + vec4(r,g,b,walkPhase) with zero buffer reallocation and enforces 64-instance cap', () => {
    const inst = new CrowdInstancer();
    const buf0Ref = inst.buffer(0);
    const buf1Ref = inst.buffer(1);
    const buf2Ref = inst.buffer(2);
    expect(buf0Ref.length).toBe(MAX_CROWD_INSTANCES * INSTANCE_FLOATS);

    const yaw = -0.62;
    const scale = 0.98;
    const ok = inst.pushInstance(0, 3.25, 0.15, -4.5, yaw, scale, '#d84a2b', 2.15);
    expect(ok).toBe(true);
    expect(inst.count(0)).toBe(1);
    expect(inst.count(1)).toBe(0);
    expect(inst.totalCount()).toBe(1);

    const expectedMat = mat4TRS(3.25, 0.15, -4.5, 0, yaw, 0, scale, scale, scale);
    for (let k = 0; k < 16; k++) {
      expect(buf0Ref[k]).toBeCloseTo(expectedMat[k], 5);
    }
    const [er, eg, eb] = hexToRgb('#d84a2b');
    expect(buf0Ref[16]).toBeCloseTo(er, 4);
    expect(buf0Ref[17]).toBeCloseTo(eg, 4);
    expect(buf0Ref[18]).toBeCloseTo(eb, 4);
    expect(buf0Ref[19]).toBeCloseTo(2.15, 5);

    // Stationary actor neutral phase produces zero leg swing on both signs
    expect(Math.sin(IDLE_WALK_PHASE + 1.5707963)).toBeCloseTo(0, 5);
    expect(Math.sin(IDLE_WALK_PHASE - 1.5707963)).toBeCloseTo(0, 5);

    // Reset reuses identical underlying typed arrays and caps total instances at MAX_CROWD_INSTANCES (64)
    inst.reset();
    expect(inst.count(0)).toBe(0);
    expect(inst.totalCount()).toBe(0);
    expect(inst.buffer(0)).toBe(buf0Ref);
    expect(inst.buffer(1)).toBe(buf1Ref);
    expect(inst.buffer(2)).toBe(buf2Ref);

    let accepted = 0;
    for (let i = 0; i < 85; i++) {
      if (inst.pushInstance(i % 3, i, 0, 0, 0, 1, '#336699', i * 0.2)) {
        accepted++;
      }
    }
    expect(accepted).toBe(MAX_CROWD_INSTANCES);
    expect(inst.totalCount()).toBe(MAX_CROWD_INSTANCES);
    expect(inst.count(0) + inst.count(1) + inst.count(2)).toBe(MAX_CROWD_INSTANCES);
  });

  test('CrowdInstancer WebGL2 wrapper sets divisor 1 on locs 5..9 of dedicated VAOs and issues drawElementsInstanced', () => {
    const divisors: { loc: number; div: number }[] = [];
    const instDraws: { indexCount: number; instanceCount: number }[] = [];
    let vaoCount = 0;
    let deletedVaos = 0;
    let deletedBufs = 0;

    const mockGl = {
      ARRAY_BUFFER: 0x8892,
      ELEMENT_ARRAY_BUFFER: 0x8893,
      STATIC_DRAW: 0x88e4,
      DYNAMIC_DRAW: 0x88e8,
      FLOAT: 0x1406,
      TRIANGLES: 0x0004,
      UNSIGNED_INT: 0x1405,
      createVertexArray: () => ({ id: ++vaoCount }),
      createBuffer: () => ({}),
      bindVertexArray: () => {},
      bindBuffer: () => {},
      bufferData: () => {},
      bufferSubData: () => {},
      enableVertexAttribArray: () => {},
      vertexAttribPointer: () => {},
      vertexAttribDivisor: (loc: number, div: number) => {
        divisors.push({ loc, div });
      },
      drawElementsInstanced: (_mode: number, count: number, _type: number, _off: number, primCount: number) => {
        instDraws.push({ indexCount: count, instanceCount: primCount });
      },
      deleteVertexArray: () => {
        deletedVaos++;
      },
      deleteBuffer: () => {
        deletedBufs++;
      },
    } as unknown as WebGL2RenderingContext;

    const inst = new CrowdInstancer(mockGl);
    expect(vaoCount).toBe(3);
    // 3 buckets x 5 instanced attributes (locs 5, 6, 7, 8, 9) = 15 divisor(1) bindings
    expect(divisors).toHaveLength(15);
    expect(divisors.every((d) => d.div === 1 && d.loc >= 5 && d.loc <= 9)).toBe(true);
    expect(inst.gpuBytes()).toBeGreaterThan(15_000);

    // 8 LOD2 crowd members across 2 buckets -> only 2 instanced draw calls!
    for (let i = 0; i < 5; i++) inst.pushInstance(0, i, 0, 0, 0, 1, '#445566', 0.5);
    for (let i = 0; i < 3; i++) inst.pushInstance(2, i, 0, -2, 0, 1, '#775544', 1.2);
    inst.upload(mockGl);
    const stats = inst.draw(mockGl);
    expect(stats.drawCalls).toBe(2);
    expect(instDraws).toHaveLength(2);
    expect(instDraws[0].instanceCount).toBe(5);
    expect(instDraws[1].instanceCount).toBe(3);

    inst.dispose(mockGl);
    expect(deletedVaos).toBe(3);
    expect(deletedBufs).toBe(9);
    expect(inst.gpuBytes()).toBe(0);
  });

  test('SCENE_VS, SHADOW_VS, and SCENE_FS expose instancing attributes without location collisions and keep <= 8 samplers', () => {
    for (const vs of [SCENE_VS, SHADOW_VS]) {
      expect(vs).toContain('uniform float u_instanced;');
      expect(vs).toContain('layout(location = 5) in vec4 a_iModel0;');
      expect(vs).toContain('layout(location = 6) in vec4 a_iModel1;');
      expect(vs).toContain('layout(location = 7) in vec4 a_iModel2;');
      expect(vs).toContain('layout(location = 8) in vec4 a_iModel3;');
      expect(vs).toContain('layout(location = 9) in vec4 a_iColorPhase;');

      // Ensure zero duplicate layout(location = N) declarations inside each vertex shader
      const locs = Array.from(vs.matchAll(/layout\s*\(\s*location\s*=\s*(\d+)\s*\)/g)).map((m) => Number(m[1]));
      expect(new Set(locs).size).toBe(locs.length);
    }

    // Fragment sampler budget in SCENE_FS must stay <= 8
    const samplerDecls = SCENE_FS.match(/uniform\s+(?:highp\s+|mediump\s+|lowp\s+)?sampler\w+/g) ?? [];
    expect(samplerDecls.length).toBeLessThanOrEqual(8);
  });
});

describe('RS-120 / N3: Static Mesh Sub-Chunking & Gribb-Hartmann Frustum Culling', () => {
  test('buildChunked returns 1 chunk when tris <= targetTris * 1.25 and partitions large meshes into contiguous X/Z bins', () => {
    const smallMb = new MeshBuilder();
    smallMb.addBox(-2, 1, 0.5, 2, 2, 1, { color: '#887766', mat: MAT.BRICK });
    const smallRes = smallMb.buildChunked(2048);
    expect(smallRes.chunks).toHaveLength(1);
    expect(smallRes.chunks[0].indexByteOffset).toBe(0);
    expect(smallRes.chunks[0].indexCount).toBe(smallRes.mesh.indexCount);
    expect(smallRes.chunks[0].min[0]).toBeCloseTo(-3, 4);
    expect(smallRes.chunks[0].max[0]).toBeCloseTo(-1, 4);

    // Large street-corridor mesh spanning x in [-60..+60] (> 260 boxes * 12 tris = 3120 tris > 2048 * 1.25)
    const bigMb = new MeshBuilder(16384, 32768);
    for (let i = 0; i < 280; i++) {
      const cx = -60 + (i / 279) * 120;
      const cz = (i % 2 === 0 ? -1 : 1) * 4;
      bigMb.addBox(cx, 1.5, cz, 0.8, 3.0, 0.8, { color: '#996655', mat: MAT.BRICK });
    }
    const rawBuilt = bigMb.build();
    const part = partitionMeshChunks(rawBuilt, 512);
    expect(part.chunks.length).toBeGreaterThanOrEqual(5);

    let expectedByteOffset = 0;
    let sumIndices = 0;
    for (let c = 0; c < part.chunks.length; c++) {
      const span = part.chunks[c];
      expect(span.indexByteOffset).toBe(expectedByteOffset);
      expect(span.indexCount % 3).toBe(0);
      expect(span.min[0]).toBeLessThan(span.max[0]);
      if (c > 0) {
        // Sorted along X: later spatial bins progress monotonically eastward
        expect(span.max[0]).toBeGreaterThanOrEqual(part.chunks[c - 1].min[0]);
      }
      expectedByteOffset += span.indexCount * 4;
      sumIndices += span.indexCount;
    }
    expect(sumIndices).toBe(rawBuilt.indexCount);
  });

  test('extractFrustumPlanes, aabbIntersectsFrustum, and mergeVisibleChunkRuns cull off-screen chunks and merge contiguous spans', () => {
    const proj = mat4Perspective((42 * Math.PI) / 180, 16 / 9, 0.2, 90.0);
    const view = mat4LookAt([0, 2.0, 8.0], [0, 1.5, 0.0], [0, 1, 0]);
    const vp = mat4Multiply(proj, view);
    const planes = extractFrustumPlanes(vp);
    expect(planes).toHaveLength(24);

    // Center box directly in front of camera
    expect(aabbIntersectsFrustum([-1, 0, -2], [1, 3, 2], planes)).toBe(true);
    // Behind camera (z > 8.2)
    expect(aabbIntersectsFrustum([-1, 0, 10], [1, 3, 14], planes)).toBe(false);
    // Far left / far right outside 42 deg FOV
    expect(aabbIntersectsFrustum([-45, 0, -4], [-35, 4, 0], planes)).toBe(false);
    expect(aabbIntersectsFrustum([35, 0, -4], [45, 4, 0], planes)).toBe(false);
    // Beyond 90 m far plane
    expect(aabbIntersectsFrustum([-2, 0, -110], [2, 4, -95], planes)).toBe(false);

    // Contiguous run merging across 5 chunks where chunks 1 & 2 are visible (merged into 1 draw!) and chunk 4 is visible after a culled gap
    const fakeChunks = [
      { indexByteOffset: 0, indexCount: 300, min: [-55, 0, -2] as [number, number, number], max: [-45, 3, 2] as [number, number, number] },
      { indexByteOffset: 1200, indexCount: 300, min: [-2, 0, -2] as [number, number, number], max: [0, 3, 2] as [number, number, number] },
      { indexByteOffset: 2400, indexCount: 450, min: [0, 0, -2] as [number, number, number], max: [2, 3, 2] as [number, number, number] },
      { indexByteOffset: 4200, indexCount: 300, min: [45, 0, -2] as [number, number, number], max: [55, 3, 2] as [number, number, number] },
      { indexByteOffset: 5400, indexCount: 240, min: [-1, 0, -5] as [number, number, number], max: [1, 3, -3] as [number, number, number] },
    ];
    const runs = mergeVisibleChunkRuns(fakeChunks, 0, 0, 0, planes, 2.5);
    expect(runs).toEqual([
      { byteOffset: 1200, count: 750 }, // chunks 1 + 2 merged into one contiguous drawElements!
      { byteOffset: 5400, count: 240 }, // chunk 4 after culled chunk 3
    ]);
  });
});

describe('RS-121 / J4, W-S9 & W-S13: Amortized Venue Upload, 64 MB Texture LRU & Roam Offset API', () => {
  test('RS-121: cold boot frame never defers scene upload; subsequent transitions defer iff buildMs > 7.5 ms', () => {
    expect(SCENE_AMORTIZE_THRESHOLD_MS).toBe(7.5);
    expect(shouldDeferSecondarySceneUpload(false, 22.0)).toBe(false);
    expect(shouldDeferSecondarySceneUpload(true, 6.2)).toBe(false);
    expect(shouldDeferSecondarySceneUpload(true, 7.5)).toBe(false);
    expect(shouldDeferSecondarySceneUpload(true, 7.6)).toBe(true);
  });

  test('W-S9: RealTextureLruCache enforces 64 MB cap, evicts oldest unused textures, and protects active scene textures', () => {
    expect(REAL_TEX_BUDGET_BYTES).toBe(64 * 1024 * 1024);
    expect(estimateRgbaMipBytes(1024, 1024)).toBeGreaterThan(5_000_000);

    const deleted: string[] = [];
    const lru = new RealTextureLruCache<{ id: string }>();
    const chunkBytes = 20 * 1024 * 1024; // 20 MB each

    lru.set('/realview/img/a.jpg', { id: 'a' }, chunkBytes, 10);
    lru.set('/realview/rgbd/b_int.webp', { id: 'b' }, chunkBytes, 20);
    lru.set('/realview/img/c.jpg', { id: 'c' }, chunkBytes, 30);
    // Touch 'a' at frame 40 so 'b' (frame 20) becomes the oldest
    expect(lru.touch('/realview/img/a.jpg', 40)?.id).toBe('a');

    // Add 'd' (total 80 MB > 64 MB), while 'b' is bound by the active scene -> 'c' (frame 30) must be evicted, NOT 'b'!
    lru.set('/realview/img/d.jpg', { id: 'd' }, chunkBytes, 45);
    const evicted = lru.evictToBudget(
      REAL_TEX_BUDGET_BYTES,
      new Set(['/realview/rgbd/b_int.webp', '/realview/img/d.jpg']),
      (_tex, url) => deleted.push(url),
    );

    expect(evicted).toEqual(['/realview/img/c.jpg']);
    expect(deleted).toEqual(['/realview/img/c.jpg']);
    expect(lru.has('/realview/rgbd/b_int.webp')).toBe(true);
    expect(lru.has('/realview/img/a.jpg')).toBe(true);
    expect(lru.bytes).toBeLessThanOrEqual(REAL_TEX_BUDGET_BYTES);
  });

  test('W-S13: clampRoamPosition and Stage3DRenderer roam offset API clamp against colliders + roomBounds and respect groundYAt', () => {
    const colliders = [{ minX: 1.0, maxX: 3.0, minZ: -1.0, maxZ: 1.0, tag: 'counter' }];
    const bounds = { minX: -5.0, maxX: 5.0, minZ: -3.0, maxZ: 3.0 };

    // Clamps inside roomBounds with 0.32m wall clearance
    const [bx, bz] = clampRoamPosition(12.0, -9.0, colliders, bounds, 0.32);
    expect(bx).toBeCloseTo(5.0 - 0.32, 4);
    expect(bz).toBeCloseTo(-3.0 + 0.32, 4);

    // Pushes cleanly outside furniture collider AABB
    const [cx, cz] = clampRoamPosition(1.15, 0.0, colliders, bounds, 0.32);
    expect(cx).toBeLessThanOrEqual(1.0 - 0.32 + 1e-4);
    expect(cz).toBeCloseTo(0.0, 4);

    // Verify setRoamTargetOffset / getRoamTargetOffset directly on Stage3DRenderer prototype state
    const proto = Stage3DRenderer.prototype;
    expect(typeof proto.setRoamTargetOffset).toBe('function');
    expect(typeof proto.getRoamTargetOffset).toBe('function');

    const fakeRenderer = Object.assign(Object.create(proto), {
      roamOffsetX: 0,
      roamOffsetZ: 0,
      hasManualRoamOffset: false,
      scene: {
        defaultCam: { target: [0, 1.38, 0] },
        colliders,
        roomBounds: bounds,
        groundYAt: (x: number, _z: number) => (x < 0 ? 0.25 : 0),
      },
    }) as Stage3DRenderer;

    fakeRenderer.setRoamTargetOffset(9.5, 0.0);
    const [ox, oz] = fakeRenderer.getRoamTargetOffset();
    expect(ox).toBeCloseTo(5.0 - 0.32, 4);
    expect(oz).toBeCloseTo(0.0, 4);

    // Non-finite inputs are ignored safely
    fakeRenderer.setRoamTargetOffset(NaN, Infinity);
    expect(fakeRenderer.getRoamTargetOffset()).toEqual([ox, oz]);
  });
});
