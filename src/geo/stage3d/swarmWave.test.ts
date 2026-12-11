import {
  curtainStateFor,
  isNeighborWindowLit,
  lampOnFactor,
  regionKit,
  venueOpenAt,
  windowGlowProbability,
} from '../environment';
import { resolveSceneActors, type StageActorInput } from './behavior';
import {
  BUDGET,
  TIER_SPECS,
  createInitialTierState,
  parseQualityTierOverride,
  selectQualityTier,
} from './budgets';
import { appendCharacter3D, type CharacterDrawSpec } from './characters';
import { MAT, MeshBuilder, VERTEX_STRIDE, appendCar3D, type CarVariant } from './geometry';
import { characterCacheKey } from './meshCache';
import { SCENE_FS } from './shaders';
import {
  Broadphase,
  CollisionLayer,
  MAX_PROP_BODIES,
  PROP_SLEEP_FRAMES,
  StagePhysicsWorld,
  isSnowingWeather,
  layersCollide,
  rainGustMultiplier,
  type BoxCollider2D,
} from './physics';
import { computeStormFlash } from './renderer';
import { buildScene3D, computeSkyState } from './scenes';
import { STREET_EASTBOUND_Z, StreetTrafficSim, resolveStreetTraffic } from './traffic';

describe('Swarm Wave Integration — Physics, Weather, Traffic, Budgets, Sky & LOD', () => {
  test('P1: Broadphase(1.5) matches brute-force overlap and honours CollisionLayer masks', () => {
    const colliders: BoxCollider2D[] = [];
    for (let i = 0; i < 40; i++) {
      const cx = ((i * 7) % 19) - 9;
      const cz = ((i * 11) % 13) - 6;
      colliders.push({
        minX: cx - 0.65,
        maxX: cx + 0.65,
        minZ: cz - 0.55,
        maxZ: cz + 0.55,
        tag: `box_${i}`,
        layer: i % 3 === 0 ? CollisionLayer.VEHICLE : CollisionLayer.FURNITURE,
      });
    }

    const bp = new Broadphase(1.5);
    bp.build(colliders);
    expect(bp.colliderCount).toBe(40);

    for (const [qx, qz, r] of [
      [0, 0, 1.2],
      [-4.5, 2.2, 2.0],
      [6.1, -3.4, 1.6],
      [-8.8, -5.5, 0.9],
    ]) {
      const got = bp.queryCircle(qx, qz, r).map((c) => c.tag).sort();
      const expected = colliders
        .filter(
          (c) =>
            c.maxX >= qx - r &&
            c.minX <= qx + r &&
            c.maxZ >= qz - r &&
            c.minZ <= qz + r,
        )
        .map((c) => c.tag)
        .sort();
      expect(got).toEqual(expected);

      const vehiclesOnly = bp.queryCircle(qx, qz, r, CollisionLayer.VEHICLE);
      expect(vehiclesOnly.every((c) => c.layer === CollisionLayer.VEHICLE)).toBe(true);
    }

    expect(
      layersCollide(
        CollisionLayer.ACTOR,
        CollisionLayer.WALL | CollisionLayer.VEHICLE,
        CollisionLayer.VEHICLE,
        CollisionLayer.ACTOR,
      ),
    ).toBe(true);
    expect(
      layersCollide(
        CollisionLayer.DEBRIS,
        CollisionLayer.WALL,
        CollisionLayer.ACTOR,
        CollisionLayer.WALL,
      ),
    ).toBe(false);
  });

  test('P2: PropBody pool nudges, slides within room bounds, sleeps after 30 frames, and caps at 64', () => {
    const world = new StagePhysicsWorld(64);
    const prop = world.spawnProp({ x: 0, z: 0, radius: 0.14, friction: 6.5 });
    expect(prop.state).toBe('resting');

    const gentleProp = world.spawnProp({ x: -1, z: 0, radius: 0.14, friction: 6.5 });
    world.impulseProp(gentleProp.id, 0.18, 0.08, 0);
    expect(gentleProp.state).toBe('nudged');

    world.impulseProp(prop.id, 1.8, -0.9, 0.4);
    expect(prop.state).toBe('sliding');

    const bounds = { minX: -3, maxX: 3, minZ: -2, maxZ: 2, maxY: 3.5 };
    for (let f = 0; f < 180; f++) {
      world.stepProps(1 / 60, [], bounds);
    }
    expect(prop.x).toBeGreaterThan(0.05);
    expect(prop.x).toBeLessThanOrEqual(bounds.maxX - prop.radius + 1e-4);
    expect(prop.sleepFrames).toBeGreaterThanOrEqual(PROP_SLEEP_FRAMES);
    expect(prop.state).toBe('resting');

    for (let k = 0; k < 72; k++) {
      world.spawnProp({ x: (k % 8) * 0.25, z: -0.5 });
    }
    expect(world.getActiveProps().length).toBeLessThanOrEqual(MAX_PROP_BODIES);
  });

  test('M1, M2, M3: snow predicate, rain gust [0.35..0.75] bounds, and storm flash gating', () => {
    expect(isSnowingWeather(28, 73)).toBe(true);
    expect(isSnowingWeather(34, 85)).toBe(true);
    expect(isSnowingWeather(42, 73)).toBe(false);
    expect(isSnowingWeather(28, 61)).toBe(false);
    expect(isSnowingWeather(undefined, 75)).toBe(false);

    for (let i = 0; i < 300; i++) {
      const g = rainGustMultiplier(i * 0.37, i % 7);
      expect(g).toBeGreaterThanOrEqual(0.35);
      expect(g).toBeLessThanOrEqual(0.75);
    }

    expect(computeStormFlash(12.5, true, 63, false)).toBe(0);
    expect(computeStormFlash(12.5, false, 95, false)).toBe(0);
    let peak = 0;
    for (let s = 0; s < 4500; s++) {
      const t = s * 0.01;
      const fl = computeStormFlash(t, true, 96, false);
      expect(fl).toBeGreaterThanOrEqual(0);
      expect(fl).toBeLessThanOrEqual(0.85);
      expect(computeStormFlash(t, true, 96, true)).toBe(0);
      if (fl > peak) peak = fl;
    }
    expect(peak).toBeGreaterThan(0.4);
  });

  test('O3 & O4: appendCar3D builds all 4 variants and StreetTrafficSim never clips walkers over 60s', () => {
    const variants: CarVariant[] = ['sedan', 'pickup', 'van', 'box_truck'];
    for (const variant of variants) {
      const mbDry = new MeshBuilder(2048, 6144);
      const col = appendCar3D(mbDry, {
        variant,
        x: 2.0,
        y: 0,
        z: STREET_EASTBOUND_Z,
        yaw: Math.PI * 0.5,
        bodyHex: '#2c3e50',
        headlightsOn: true,
      });
      const dryMesh = mbDry.build();
      expect(dryMesh.vertexCount).toBeGreaterThan(120);
      expect(col.layer).toBe(CollisionLayer.VEHICLE);

      const mbSnow = new MeshBuilder(2048, 6144);
      appendCar3D(mbSnow, {
        variant,
        x: 2.0,
        y: 0,
        z: STREET_EASTBOUND_Z,
        yaw: Math.PI * 0.5,
        bodyHex: '#2c3e50',
        brandHex: '#d8ff3e',
        snowAccum: 0.85,
      });
      expect(mbSnow.build().vertexCount).toBeGreaterThan(dryMesh.vertexCount);
    }

    // Open-road speed check: all cruising cars stay in [4.2, 6.8] m/s inside anchorX +/- 48 m
    const openCars = resolveStreetTraffic({ t: 14.0, anchorX: 10, seed: 'asheville' });
    const cruising = openCars.filter((c) => c.role === 'cruising');
    expect(cruising.length).toBeGreaterThanOrEqual(2);
    for (const c of cruising) {
      expect(c.speed).toBeGreaterThanOrEqual(4.2);
      expect(c.speed).toBeLessThanOrEqual(6.8);
      expect(c.x).toBeGreaterThanOrEqual(10 - 48);
      expect(c.x).toBeLessThan(10 + 48);
    }

    // 60-second stateful sim with a pedestrian standing right in the eastbound lane (z = 3.2)
    const sim = new StreetTrafficSim();
    const walker = { x: 4.0, z: STREET_EASTBOUND_Z, radius: 0.3 };
    for (let frame = 0; frame < 3600; frame++) {
      const cars = sim.step({
        t: frame / 60,
        dt: 1 / 60,
        anchorX: 0,
        seed: 'charleston',
        actors: [walker],
        headlightsOn: true,
      });
      for (const car of cars) {
        if (car.role !== 'cruising') continue;
        const overlapsX = walker.x + walker.radius > car.collider.minX && walker.x - walker.radius < car.collider.maxX;
        const overlapsZ = walker.z + walker.radius > car.collider.minZ && walker.z - walker.radius < car.collider.maxZ;
        expect(overlapsX && overlapsZ).toBe(false);
      }
    }
  });

  test('J1 & J2: budgets tier mapping, ?perf=tier2 override, and non-oscillating hysteresis', () => {
    expect(parseQualityTierOverride('?perf=tier2')).toBe('T2');
    expect(parseQualityTierOverride('tier1')).toBe('T1');
    expect(TIER_SPECS.T0.ssao).toBe(true);
    expect(TIER_SPECS.T1.ssao).toBe(false);
    expect(TIER_SPECS.T2.volumetric).toBe(false);
    expect(TIER_SPECS.T2.shadowSize).toBe(512);
    expect(BUDGET.maxLights).toBe(8);

    let st = createInitialTierState();
    expect(st.tier).toBe('T0');
    for (let i = 0; i < 46; i++) st = selectQualityTier(st, 24.5);
    expect(st.tier).toBe('T1');
    // Cooldown prevents immediate bounce even if frames turn fast right away
    for (let i = 0; i < 30; i++) st = selectQualityTier(st, 8.0);
    expect(st.tier).toBe('T1');
    for (let i = 0; i < 260; i++) st = selectQualityTier(st, 8.0);
    expect(st.tier).toBe('T0');
  });

  test('L1, L3, K1, K3, EN2 & EN4: 1440-minute C1 sky continuity, moon/stars, curtains & window glow', () => {
    for (let m = 0; m < 1440; m++) {
      const cur = computeSkyState(m, false, true);
      const nxt = computeSkyState((m + 1) % 1440, false, true);
      const expRel = Math.abs(nxt.exposure - cur.exposure) / Math.max(cur.exposure, 1e-4);
      expect(expRel).toBeLessThanOrEqual(0.02);

      const dKey = Math.hypot(
        nxt.keyColor[0] - cur.keyColor[0],
        nxt.keyColor[1] - cur.keyColor[1],
        nxt.keyColor[2] - cur.keyColor[2],
      );
      const dSky = Math.hypot(
        nxt.skyTop[0] - cur.skyTop[0],
        nxt.skyTop[1] - cur.skyTop[1],
        nxt.skyTop[2] - cur.skyTop[2],
      );
      // keyColor is in linear HDR radiance [0..3.5]; normalize by HDR ceiling 3.5 so L2 matches [0..1] skyTop scale
      expect(dKey / 3.5).toBeLessThanOrEqual(0.012);
      expect(dSky).toBeLessThanOrEqual(0.012);
    }

    // L1: New moon (doy=22.5 -> phase=0) darker than full moon (doy=7.75 -> phase~0.5); rain dims stars
    const newMoon = computeSkyState(180, false, true, { dayOfYear: 22.5 });
    const fullMoon = computeSkyState(180, false, true, { dayOfYear: 7.75 });
    expect(newMoon.moonBrightness).toBeLessThan(fullMoon.moonBrightness);
    expect(newMoon.keyColor[2]).toBeLessThan(fullMoon.keyColor[2]);
    const rainyNight = computeSkyState(180, true, true, { dayOfYear: 7.75 });
    expect(rainyNight.starAlpha).toBeLessThanOrEqual(0.2);

    // K3 & K1: Neighbor window glow curve + C1 lamp ramp
    expect(windowGlowProbability(720)).toBe(0);
    expect(windowGlowProbability(1290)).toBeGreaterThan(0.48);
    expect(windowGlowProbability(180)).toBeLessThanOrEqual(0.12);
    let lit180 = 0;
    for (let w = 0; w < 40; w++) {
      if (isNeighborWindowLit(w, 180, 7)) lit180++;
    }
    expect(lit180 / 40).toBeLessThanOrEqual(0.15);
    expect(lampOnFactor(0.2)).toBe(1);
    expect(lampOnFactor(0.8)).toBe(0);

    // EN2 & EN4: 85% closed / 15% ajar across 20 sleeping homes; bar ajar after 02:00
    let ajarCount = 0;
    for (let idx = 0; idx < 20; idx++) {
      const c = curtainStateFor({ kind: 'home', residentIdx: idx, minOfDay: 180, sleeping: true });
      if (c === 'ajar') ajarCount++;
    }
    expect(ajarCount).toBe(3);
    expect(venueOpenAt('bar', 23 * 60)).toBe(true);
    expect(venueOpenAt('bar', 3 * 60)).toBe(false);
    expect(curtainStateFor({ kind: 'bar', residentIdx: 1, minOfDay: 3 * 60 })).toBe('ajar');
    expect(curtainStateFor({ kind: 'cafe', residentIdx: 1, minOfDay: 22 * 60 })).toBe('closed');
    expect(regionKit('asheville').treeStyle).toBe('spruce');
    expect(regionKit('charleston').treeStyle).toBe('palmetto');
  });

  test('N1 & O1: ActorLod strictly reduces vertices (LOD0 > LOD1 > LOD2) and crowdBudget caps crowd', () => {
    const baseSpec: CharacterDrawSpec = {
      idx: 12,
      channelNumber: 12,
      name: 'Clara Vance',
      role: 'Barista',
      color: '#3b536e',
      pose: 'coffee',
      t: 1.5,
      x: 0,
      y: 0,
      z: 0,
      yaw: 0,
      scale: 1,
      isRaining: false,
      isMain: false,
    };
    const counts = ([0, 1, 2] as const).map((lod) => {
      const mb = new MeshBuilder(8192, 24576);
      appendCharacter3D(mb, { ...baseSpec, lod });
      return mb.build().vertexCount;
    });
    expect(counts[0]).toBeGreaterThan(counts[1]);
    expect(counts[1]).toBeGreaterThan(counts[2]);
    expect(counts[2]).toBeLessThan(counts[0] * 0.4);

    const sc = buildScene3D({
      kind: 'cafe',
      hubSlug: 'asheville',
      residentIdx: 1,
      daylight: 0.9,
      isRaining: false,
    });
    const inputs: StageActorInput[] = [
      { idx: 0, channelNumber: 1, name: 'Main Star', color: '#446688', pose: 'coffee', isMain: true, incidental: false },
      ...Array.from({ length: 8 }, (_, k) => ({
        idx: k + 1,
        channelNumber: k + 2,
        name: `Crowd ${k}`,
        color: '#665544',
        pose: 'sit_coffee' as const,
        isMain: false,
        incidental: true,
      })),
    ];
    const resolvedA = resolveSceneActors(
      {
        scene: sc,
        placeTitle: 'Rowan Coffee',
        minOfDay: 600,
        t: 10,
        reduceMotion: false,
        crowdAllowed: true,
        isRaining: false,
        crowdBudget: 2,
      },
      inputs,
    );
    const resolvedB = resolveSceneActors(
      {
        scene: sc,
        placeTitle: 'Rowan Coffee',
        minOfDay: 600,
        t: 10,
        reduceMotion: false,
        crowdAllowed: true,
        isRaining: false,
        crowdBudget: 2,
      },
      inputs,
    );
    expect(resolvedA.some((a) => a.input.isMain)).toBe(true);
    expect(resolvedA.filter((a) => a.input.incidental).length).toBeLessThanOrEqual(2);
    expect(resolvedA.map((a) => a.input.channelNumber)).toEqual(
      resolvedB.map((a) => a.input.channelNumber),
    );
  });

  test('F7, H2, 1620 Homes & AAA PBR Shaders: multi-tonal hair, poseBlend arc, unique homes & interior mapping', () => {
    // 1. F7: multi-tonal hair vertex colors (root -> crown -> highlight) emit non-flat luminance spread
    const hairMb = new MeshBuilder(8192, 24576);
    appendCharacter3D(hairMb, {
      idx: 4,
      channelNumber: 4,
      name: 'Elena Mercer',
      role: 'Photographer',
      traits: ['creative', 'observant'],
      color: '#4a6278',
      pose: 'walk',
      t: 2.0,
      x: 0,
      y: 0,
      z: 0,
      yaw: 0,
      scale: 1,
      isRaining: false,
      isMain: true,
      lod: 0,
      hairSway: [0.025, -0.03],
    });
    const hairBuilt = hairMb.build();
    let minHairLuma = Infinity;
    let maxHairLuma = -Infinity;
    for (let v = 0; v < hairBuilt.vertexCount; v++) {
      const base = v * VERTEX_STRIDE;
      const matId = Math.round(hairBuilt.vertices[base + 11]);
      if (matId === MAT.HAIR) {
        const luma =
          0.2126 * hairBuilt.vertices[base + 8] +
          0.7152 * hairBuilt.vertices[base + 9] +
          0.0722 * hairBuilt.vertices[base + 10];
        if (luma < minHairLuma) minHairLuma = luma;
        if (luma > maxHairLuma) maxHairLuma = luma;
      }
    }
    expect(maxHairLuma - minHairLuma).toBeGreaterThan(0.03);

    // 2. H2: poseBlend cache quantization & planted sit-down arc
    const specRest: CharacterDrawSpec = {
      idx: 9,
      channelNumber: 9,
      name: 'Marcus Cole',
      role: 'Architect',
      color: '#35495e',
      pose: 'sit_coffee',
      seatHeight: 0.48,
      t: 1.0,
      x: 0,
      y: 0,
      z: 0,
      yaw: 0,
      scale: 1,
      isRaining: false,
      isMain: true,
    };
    const keyRest = characterCacheKey(specRest);
    const keyMidA = characterCacheKey({ ...specRest, poseBlend: { from: 'idle', w: 0.48 } });
    const keyMidB = characterCacheKey({ ...specRest, poseBlend: { from: 'idle', w: 0.52 } });
    const keySettled = characterCacheKey({ ...specRest, poseBlend: { from: 'idle', w: 0.9995 } });
    expect(keyMidA).toBe(keyMidB); // both quantize onto 0.5 step
    expect(keyMidA).not.toBe(keyRest);
    expect(keySettled).toBe(keyRest); // settled transition emits zero extra key token

    const sitArcMb = new MeshBuilder(8192, 24576);
    const sitRes = appendCharacter3D(sitArcMb, { ...specRest, poseBlend: { from: 'idle', w: 0.5 } });
    expect(sitRes.aabbMin[1]).toBeGreaterThanOrEqual(-0.003);

    // 3. 1,620 Unique Homes: residents sharing the same % 3 layout index still receive distinct home geometry/palettes
    const homeA = buildScene3D({
      kind: 'home',
      hubSlug: 'asheville',
      residentIdx: 3,
      daylight: 0.85,
      isRaining: false,
    });
    const homeB = buildScene3D({
      kind: 'home',
      hubSlug: 'asheville',
      residentIdx: 6,
      daylight: 0.85,
      isRaining: false,
    });
    const differInVertsOrColor =
      homeA.staticMesh.vertexCount !== homeB.staticMesh.vertexCount ||
      homeA.staticMesh.vertices.some((v, idx) => Math.abs(v - homeB.staticMesh.vertices[idx]) > 1e-4);
    expect(differInVertsOrColor).toBe(true);

    // 4. Street scene stays within light budget and shaders expose PBR arrays + 3D ray-box interior mapping
    const street = buildScene3D({
      kind: 'street',
      hubSlug: 'charleston',
      residentIdx: 7,
      daylight: 0.15,
      isRaining: false,
      minOfDay: 1290,
    });
    expect(street.lights.length).toBeLessThanOrEqual(8);
    expect(SCENE_FS).toContain('u_pbrDiffArray');
    expect(SCENE_FS).toContain('u_pbrNorArray');
    expect(SCENE_FS).toContain('samplePbrPhotogrammetry');
    expect(SCENE_FS).toContain('interiorMapRoom');
  });
});
