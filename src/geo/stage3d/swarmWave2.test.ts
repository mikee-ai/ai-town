import { performance } from 'node:perf_hooks';
import {
  BUDGET,
  StagedSceneSwap,
  computeActorLodTransition,
} from './budgets';
import {
  ANTHROPOMETRY,
  appendCharacter3D,
  computeAnthropometricLandmarks,
} from './characters';
import { fallbackFaceDna, type FaceDNA, type Somatotype } from './faceDna';
import {
  MeshBuilder,
  extractFrustumPlanes,
  isAabbInFrustum,
} from './geometry';
import {
  INSTANCE_STRIDE_FLOATS,
  MAX_CROWD_INSTANCES,
  buildLod2Prototypes,
  lod2BucketForSomatotype,
  packCrowdInstances,
} from './instancer';
import { mat4LookAt, mat4Multiply, mat4Perspective } from './math';
import { StagePhysicsWorld, VerletChain } from './physics';
import { buildScene3D } from './scenes';
import { SCENE_FS, SCENE_VS, SHADOW_VS } from './shaders';

describe('Wave 2 — G4 Verlet Hair, F8 Anthropometry, O2 Instancing, N3 Chunk Culling, J4 & N4', () => {
  test('US-019 (G4): VerletChain preserves segment length within 1% after 10,000 steps and stepActors stays < 0.1 ms for 8 actors', () => {
    const segLen = 0.065;
    const chain = new VerletChain(3, segLen, [0, 1.62, -0.08]);
    for (let step = 0; step < 10_000; step++) {
      const t = step / 60;
      const rootX = Math.sin(t * 2.4) * 0.03;
      const rootZ = -0.08 + Math.cos(t * 1.9) * 0.02;
      chain.step(
        [rootX, 1.62, rootZ],
        1 / 60,
        -9.81,
        [-1.8 + Math.sin(t * 3.1) * 0.9, 0, 0.4],
        0.93,
        { c: [rootX, 1.56, rootZ + 0.08], r: 0.095 },
      );
    }

    for (let i = 0; i < chain.nodes.length; i++) {
      const nd = chain.nodes[i];
      expect(Number.isFinite(nd.x)).toBe(true);
      expect(Number.isFinite(nd.y)).toBe(true);
      expect(Number.isFinite(nd.z)).toBe(true);
      if (i > 0) {
        const prev = chain.nodes[i - 1];
        const d = Math.hypot(nd.x - prev.x, nd.y - prev.y, nd.z - prev.z);
        expect(Math.abs(d - segLen) / segLen).toBeLessThan(0.01);
      }
    }

    // Step 8 long-haired + aproned actors at walking speed: amplitude < 4 cm, shoulder clearance preserved, cost < 0.1 ms
    const world = new StagePhysicsWorld(128);
    const targets = Array.from({ length: 8 }, (_, i) => ({
      id: i + 1,
      x: i * 1.1,
      y: 0,
      z: 0,
      yaw: 0,
      seated: false,
      sleeping: false,
      isTreadmill: false,
      energyPace: 1.0,
      hasLongHair: true,
      hasApron: i % 2 === 0,
    }));

    // Warm up JIT + initial walk acceleration
    for (let f = 0; f < 60; f++) {
      for (const tg of targets) tg.z += 0.016;
      world.stepActors(targets, [], null, 1 / 60, 10, true);
    }

    const iters = 200;
    const t0 = performance.now();
    let stateMap = world.stepActors(targets, [], null, 1 / 60, 10, true);
    for (let f = 0; f < iters; f++) {
      for (let i = 0; i < targets.length; i++) targets[i].z += 0.015;
      stateMap = world.stepActors(targets, [], null, 1 / 60, 10, true);
    }
    const avgMs = (performance.now() - t0) / (iters + 1);
    expect(avgMs).toBeLessThan(0.1);

    let maxHorizAmp = 0;
    for (const tg of targets) {
      const st = stateMap.get(tg.id)!;
      expect(st.hairChain).toBeDefined();
      for (const [dx, dz] of st.hairChain!) {
        const amp = Math.hypot(dx, dz);
        if (amp > maxHorizAmp) maxHorizAmp = amp;
      }
      expect(st.hairMinRelY ?? 0).toBeGreaterThanOrEqual(-0.22);
    }
    expect(maxHorizAmp).toBeLessThan(0.04);

    // Feeding hairChain into appendCharacter3D displaces long hair cascade cleanly
    const mbStill = new MeshBuilder();
    const mbChain = new MeshBuilder();
    appendCharacter3D(mbStill, {
      idx: 7,
      channelNumber: 8,
      name: 'Maya Lin',
      color: '#4ab8c4',
      pose: 'walk',
      t: 1.0,
      x: 0,
      y: 0,
      z: 0,
      yaw: 0,
      scale: 1,
      isRaining: false,
      isMain: true,
    });
    appendCharacter3D(mbChain, {
      idx: 7,
      channelNumber: 8,
      name: 'Maya Lin',
      color: '#4ab8c4',
      pose: 'walk',
      t: 1.0,
      x: 0,
      y: 0,
      z: 0,
      yaw: 0,
      scale: 1,
      isRaining: false,
      isMain: true,
      hairChain: [
        [0.008, -0.010],
        [0.018, -0.022],
        [0.028, -0.032],
      ],
    });
    expect(mbChain.build().vertexCount).toBe(mbStill.build().vertexCount);
  });

  test('US-022 (F8): Anthropometric landmark ratios hold within +/- 3% across 20 DNA profiles spanning all somatotypes', () => {
    const somatos: Somatotype[] = ['ectomorph', 'mesomorph', 'athletic', 'endomorph'];
    const profiles: FaceDNA[] = [];
    for (let i = 0; i < 20; i++) {
      const gender = i % 2 === 0 ? 'm' : 'f';
      const somatotype = somatos[i % somatos.length];
      const heightM = 1.56 + (i / 19) * 0.34;
      profiles.push({
        ...fallbackFaceDna(i + 1, { idx: i }),
        gender,
        somatotype,
        heightM,
      });
    }

    for (const dna of profiles) {
      const lm = computeAnthropometricLandmarks(dna);
      const headRatio = lm.headHeightM / dna.heightM;
      expect(Math.abs(headRatio - ANTHROPOMETRY.headToHeight) / ANTHROPOMETRY.headToHeight).toBeLessThanOrEqual(0.03);

      const expectedShoulderBase =
        dna.gender === 'f' ? ANTHROPOMETRY.shoulderToHeightF : ANTHROPOMETRY.shoulderToHeightM;
      const normalizedShoulder = lm.shoulderBreadthM / (dna.heightM * lm.buildWidth);
      expect(Math.abs(normalizedShoulder - expectedShoulderBase) / expectedShoulderBase).toBeLessThanOrEqual(0.03);

      const spanRatio = lm.armSpanM / dna.heightM;
      expect(Math.abs(spanRatio - ANTHROPOMETRY.armSpanToHeight) / ANTHROPOMETRY.armSpanToHeight).toBeLessThanOrEqual(0.03);

      const femurShare = lm.femurLenM / (lm.femurLenM + lm.tibiaLenM);
      expect(Math.abs(femurShare - ANTHROPOMETRY.femurFraction) / ANTHROPOMETRY.femurFraction).toBeLessThanOrEqual(0.03);

      const handRatio = lm.handLengthM / dna.heightM;
      expect(Math.abs(handRatio - ANTHROPOMETRY.handToHeight) / ANTHROPOMETRY.handToHeight).toBeLessThanOrEqual(0.03);

      expect(lm.biacromialToHip).toBeGreaterThan(1.05);
      expect(lm.biacromialToHip).toBeLessThan(1.65);
    }
  });

  test('RS-118 (O2): LOD2 GPU instancer builds 3 body-type prototypes, packs <= 64 instances, and wires shadow + scene shaders', () => {
    const protos = buildLod2Prototypes();
    expect(protos).toHaveLength(3);
    for (const p of protos) {
      expect(p.vertexCount).toBeGreaterThan(40);
      expect(p.vertexCount).toBeLessThan(360);
      expect(p.indexCount).toBeGreaterThan(60);
    }

    expect(lod2BucketForSomatotype('ectomorph')).toBe(0);
    expect(lod2BucketForSomatotype('mesomorph')).toBe(1);
    expect(lod2BucketForSomatotype('athletic')).toBe(1);
    expect(lod2BucketForSomatotype('endomorph')).toBe(2);

    const out = new Float32Array(MAX_CROWD_INSTANCES * INSTANCE_STRIDE_FLOATS);
    const eightCrowd = Array.from({ length: 8 }, (_, i) => ({
      x: i * 1.5 - 5,
      y: 0,
      z: -1.2,
      yaw: 0.4,
      scaleY: 1.0,
      scaleXZ: 1.0,
      shirtHex: '#3b536e',
      walkPhase: i * 0.5,
    }));
    const count8 = packCrowdInstances(eightCrowd, out);
    expect(count8).toBe(8);
    expect(out[12]).toBeCloseTo(-5, 4);
    expect(out[14]).toBeCloseTo(-1.2, 4);
    expect(out[15]).toBeCloseTo(1, 4);
    expect(out[19]).toBeCloseTo(0, 4);

    // Cap at 64 even if 90 crowd items are passed
    const ninetyCrowd = Array.from({ length: 90 }, (_, i) => ({
      x: i,
      y: 0,
      z: 0,
      yaw: 0,
      scaleY: 1,
      scaleXZ: 1,
      shirtHex: '#4a4e58',
      walkPhase: 0,
    }));
    expect(packCrowdInstances(ninetyCrowd, out)).toBe(MAX_CROWD_INSTANCES);

    expect(SHADOW_VS).toContain('u_instanced');
    expect(SCENE_VS).toContain('u_instanced');
    expect(SCENE_VS).toContain('a_iModel0');
    expect(SCENE_VS).toContain('a_iColor');
  });

  test('RS-120 (N3): Street scenes emit frustum-cullable spatial chunks while interiors keep single-draw fallback', () => {
    const cafe = buildScene3D({
      kind: 'cafe',
      hubSlug: 'asheville',
      residentIdx: 1,
      daylight: 0.8,
      isRaining: false,
    });
    expect(!cafe.staticMesh.chunks || cafe.staticMesh.chunks.length <= 1).toBe(true);

    const street = buildScene3D({
      kind: 'street',
      hubSlug: 'asheville',
      residentIdx: 1,
      daylight: 0.8,
      isRaining: false,
    });
    const chunks = street.staticMesh.chunks ?? [];
    expect(chunks.length).toBeGreaterThan(1);
    const totalChunkIndices = chunks.reduce((s, c) => s + c.indexCount, 0);
    expect(totalChunkIndices).toBe(street.staticMesh.indexCount);

    // Narrow view looking at x=0 culls distant chunks at x=+60m / x=-60m
    const proj = mat4Perspective((42 * Math.PI) / 180, 16 / 9, 0.15, 95);
    const view = mat4LookAt([0, 1.8, 6], [0, 1.4, -2], [0, 1, 0]);
    const planes = extractFrustumPlanes(mat4Multiply(proj, view));

    expect(isAabbInFrustum([-1, 0, -3], [1, 3, 1], planes)).toBe(true);
    expect(isAabbInFrustum([65, 0, -3], [75, 4, 1], planes)).toBe(false);
    expect(isAabbInFrustum([-1, 0, 20], [1, 3, 25], planes)).toBe(false);

    const scrollChunks = street.scrollMesh?.chunks ?? [];
    expect(scrollChunks.length).toBeGreaterThanOrEqual(1);
    // Across tiles [-2, -1, 0, 1, 2], far tiles have chunks culled!
    let totalTileIndices = 0;
    let visibleTileIndices = 0;
    const tileW = street.scrollTileWidth ?? 18;
    for (const k of [-2, -1, 0, 1, 2]) {
      for (const ch of scrollChunks) {
        totalTileIndices += ch.indexCount;
        if (isAabbInFrustum(ch.aabbMin, ch.aabbMax, planes, k * tileW)) {
          visibleTileIndices += ch.indexCount;
        }
      }
    }
    expect(visibleTileIndices).toBeLessThan(totalTileIndices);
  });

  test('RS-121 (J4) & RS-123 (N4): StagedSceneSwap defers heavy scene rebuilds 1 frame and LOD transition band crossfades smoothly', () => {
    const swap = new StagedSceneSwap<{ name: string }>();
    // Cold boot commits immediately even if build took 12 ms
    const first = swap.stage('home|1', { name: 'home1' }, 12.0, BUDGET.sceneMs, false);
    expect(first?.name).toBe('home1');
    expect(swap.hasPending()).toBe(false);

    // Heavy venue rebuild (> budget) while a scene is already active defers swap by 1 frame
    const deferred = swap.stage('cafe|2', { name: 'cafe2' }, 11.5, BUDGET.sceneMs, true);
    expect(deferred).toBeNull();
    expect(swap.hasPending()).toBe(true);

    // Next frame commits the staged scene cleanly without dropping a frame
    const committed = swap.pollCommit();
    expect(committed?.name).toBe('cafe2');
    expect(swap.hasPending()).toBe(false);

    // N4: Smooth LOD transition dither band
    const heroMain = computeActorLodTransition(14.0, 55, true, false);
    expect(heroMain.primaryLod).toBe(0);
    expect(heroMain.secondaryLod).toBeNull();

    // Inside LOD1 <-> LOD2 screenPxH crossfade band (e.g. 60px threshold, band [52..68])
    const midBand = computeActorLodTransition(13.0, 60, false, false);
    expect(midBand.primaryLod).toBe(1);
    expect(midBand.secondaryLod).toBe(2);
    expect(midBand.alpha).toBeGreaterThan(0.1);
    expect(midBand.alpha).toBeLessThan(0.9);
    expect(SCENE_FS).toContain('u_lodDither');
  });
});
