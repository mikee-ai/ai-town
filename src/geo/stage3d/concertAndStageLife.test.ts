import fs from 'node:fs';
import path from 'node:path';
import type { VenueBlueprintsManifest } from './realworld';
import { buildScene3D } from './scenes';
import { resolveSceneActors, type StageActorInput } from './behavior';
import { StagePhysicsWorld } from './physics';

const manifestPath = path.resolve(process.cwd(), 'public/realview/blueprints.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as VenueBlueprintsManifest;

function makeOrangePeelCast(): StageActorInput[] {
  return [
    {
      idx: 8,
      channelNumber: 9,
      name: 'Gabriel Creed',
      age: 37,
      color: '#d8ff3e',
      pose: 'idle',
      isMain: true,
      incidental: false,
      role: 'gallery attendant',
      workplace: 'The Orange Peel',
      vitalsMood: 'inspired',
      vitalsActivity: 'patrolling the gallery floor & checking guests',
    },
    {
      idx: 41,
      channelNumber: 42,
      name: 'Wyatt Boone',
      age: 29,
      color: '#5bc0eb',
      pose: 'idle',
      isMain: false,
      incidental: false,
      role: 'architect',
      workplace: 'Asheville Design Studio',
      vitalsMood: 'upbeat',
      vitalsActivity: 'catching the Friday night set at The Orange Peel',
    },
    {
      idx: 52,
      channelNumber: 53,
      name: 'Yara Vance',
      age: 31,
      color: '#ff6ec7',
      pose: 'idle',
      isMain: false,
      incidental: false,
      role: 'ceramicist',
      workplace: 'River Arts Kiln',
      vitalsMood: 'energized',
      vitalsActivity: 'listening to live music',
    },
    {
      idx: 63,
      channelNumber: 64,
      name: 'Walker Hayes',
      age: 34,
      color: '#f2c166',
      pose: 'idle',
      isMain: false,
      incidental: false,
      role: 'roaster',
      workplace: 'Biltmore Coffee',
      vitalsMood: 'happy',
      vitalsActivity: 'hanging out with friends at the show',
    },
    {
      idx: 74,
      channelNumber: 75,
      name: 'Warren Pike',
      age: 40,
      color: '#9bdeac',
      pose: 'idle',
      isMain: false,
      incidental: false,
      role: 'carpenter',
      workplace: 'Blue Ridge Millwork',
      vitalsMood: 'focused',
      vitalsActivity: 'watching the band',
    },
    {
      idx: 85,
      channelNumber: 86,
      name: 'Briar Moss',
      age: 26,
      color: '#e07a5f',
      pose: 'idle',
      isMain: false,
      incidental: false,
      role: 'florist',
      workplace: 'Biltmore Blooms',
      vitalsMood: 'cheerful',
      vitalsActivity: 'enjoying the concert',
    },
  ];
}

describe('Concert Stage Hall & Focal Venue Life (CH 9 The Orange Peel + all 7 stage venues)', () => {
  it('registers a walkable 0.64m stage deck, 0.80m drum riser, and stage_deck collider on concert_stage_hall venues', () => {
    const bp = manifest.venues['asheville:culture-18'];
    expect(bp).toBeDefined();
    expect(bp.name).toBe('The Orange Peel');
    expect(bp.interior.layoutVariant).toBe('concert_stage_hall');

    const scene = buildScene3D({
      kind: bp.kind,
      hubSlug: bp.hubSlug,
      residentIdx: 8,
      daylight: 0.05,
      minOfDay: 20 * 60,
      isRaining: false,
      realLoc: {
        hubSlug: bp.hubSlug,
        placeKey: bp.key,
        placeName: bp.name,
        address: bp.address,
        blueprint: bp,
      } as any,
    });

    // Stage deck at z = -1.35 must be walkable at 0.64m, drum riser at z = -2.20 at 0.80m, floor at z = 0.8 at 0m
    expect(scene.groundAt(0, -1.35)).toBeCloseTo(0.64, 2);
    expect(scene.groundAt(0, -2.2)).toBeGreaterThanOrEqual(0.78);
    expect(scene.groundAt(0, 0.85)).toBeCloseTo(0, 2);

    // Stage front collider prevents floor crowd from clipping into the stage lip (z = -0.58)
    const stageCol = scene.colliders.find((c) => c.tag === 'stage_deck');
    expect(stageCol).toBeDefined();
    expect(stageCol!.maxZ).toBeGreaterThanOrEqual(-0.6);

    // Volumetric spotlight cones are emitted for concert lighting
    expect(scene.volumetricMesh.indexCount).toBeGreaterThan(30);
  });

  it('places live band performers ON the 0.64m stage and spreads audience cleanly in front of the stage on CH 9', () => {
    const bp = manifest.venues['asheville:culture-18'];
    const scene = buildScene3D({
      kind: bp.kind,
      hubSlug: bp.hubSlug,
      residentIdx: 8,
      daylight: 0.05,
      minOfDay: 20 * 60 + 2,
      isRaining: false,
      realLoc: {
        hubSlug: bp.hubSlug,
        placeKey: bp.key,
        placeName: bp.name,
        address: bp.address,
        blueprint: bp,
      } as any,
    });

    const cast = makeOrangePeelCast();
    // Verify CH 9 at 8:02 PM EVEN when crowdAllowed is false (because daylight < 0.25 at night in SimsStage!)
    const actors = resolveSceneActors(
      {
        scene,
        placeTitle: 'The Orange Peel',
        minOfDay: 20 * 60 + 2,
        t: 14.5,
        reduceMotion: false,
        crowdAllowed: false,
        isRaining: false,
      },
      cast,
    );

    const onStage = actors.filter((a) => a.y >= 0.6 && a.z <= -0.9);
    const onFloor = actors.filter((a) => a.y < 0.2);

    // Live trio on stage (lead vocal/front, guitar/bass, drums) facing the crowd (yaw near 0)
    expect(onStage.length).toBeGreaterThanOrEqual(3);
    for (const perf of onStage) {
      expect(Math.abs(perf.yaw)).toBeLessThan(0.85);
    }

    // Step 120 physics frames to verify stage performers stay elevated & floor crowd never clips stage_deck
    const phys = new StagePhysicsWorld(64);
    let stateMap = new Map();
    for (let f = 0; f < 120; f++) {
      stateMap = phys.stepActors(
        actors.map((a) => ({
          id: a.input.channelNumber > 0 ? a.input.channelNumber : 20000 + a.input.idx,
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
        scene.colliders,
        scene.roomBounds,
        1 / 60,
        2,
        false,
        scene.groundAt,
      );
    }

    for (const perf of onStage) {
      const id = perf.input.channelNumber > 0 ? perf.input.channelNumber : 20000 + perf.input.idx;
      const st = stateMap.get(id)!;
      expect(st.y).toBeGreaterThanOrEqual(0.6);
      expect(st.z).toBeLessThanOrEqual(-0.85);
    }

    const floorXs: number[] = [];
    for (const aud of onFloor) {
      const id = aud.input.channelNumber > 0 ? aud.input.channelNumber : 20000 + aud.input.idx;
      const st = stateMap.get(id)!;
      // Stage front is at z = -0.575; with 0.28m capsule radius, audience must stay >= -0.32m (zero shin clipping!)
      expect(st.z).toBeGreaterThanOrEqual(-0.32);
      floorXs.push(st.x);
    }
    // Audience & attendant are spread across the venue floor, not huddled in a 1m clump
    expect(Math.max(...floorXs) - Math.min(...floorXs)).toBeGreaterThanOrEqual(2.2);
  });

  it('places a stand-up comic on stage at The Comedy Zone and active speaker/staff at open focal venues, but zero synthetic actors when closed at 3 AM', () => {
    const comedyBp = manifest.venues['greenville:culture-17'];
    expect(comedyBp.name).toMatch(/Comedy/i);
    const comedyScene = buildScene3D({
      kind: comedyBp.kind,
      hubSlug: comedyBp.hubSlug,
      residentIdx: 12,
      daylight: 0.05,
      minOfDay: 21 * 60,
      isRaining: false,
      realLoc: {
        hubSlug: comedyBp.hubSlug,
        placeKey: comedyBp.key,
        placeName: comedyBp.name,
        blueprint: comedyBp,
      } as any,
    });

    const patronOnly: StageActorInput[] = [
      {
        idx: 12,
        channelNumber: 13,
        name: 'Clara Joy',
        color: '#d8ff3e',
        pose: 'idle',
        isMain: true,
        incidental: false,
        role: 'designer',
        workplace: 'Elsewhere Studio',
      },
    ];

    const openComedyActors = resolveSceneActors(
      {
        scene: comedyScene,
        placeTitle: comedyBp.name,
        minOfDay: 21 * 60,
        t: 8.0,
        reduceMotion: false,
        crowdAllowed: true,
        isRaining: false,
      },
      patronOnly,
    );
    const comicOnStage = openComedyActors.filter((a) => a.y >= 0.6 && a.z <= -0.9);
    expect(comicOnStage.length).toBe(1);

    // Sanctuary / church with only pew congregant during Sunday morning open service -> pastor at pulpit!
    const churchScene = buildScene3D({
      kind: 'church',
      hubSlug: 'charleston',
      residentIdx: 15,
      daylight: 0.85,
      minOfDay: 10 * 60 + 30,
      isRaining: false,
    });
    const churchActors = resolveSceneActors(
      {
        scene: churchScene,
        placeTitle: 'St. Michael Sanctuary',
        minOfDay: 10 * 60 + 30,
        t: 5.0,
        reduceMotion: false,
        crowdAllowed: true,
        isRaining: false,
      },
      patronOnly,
    );
    expect(churchActors.some((a) => a.pose === 'speak_pulpit')).toBe(true);

    // Closed at 3:15 AM (minOfDay = 195, crowdAllowed = false): ZERO synthetic stage/staff spawned!
    const closedNightActors = resolveSceneActors(
      {
        scene: comedyScene,
        placeTitle: comedyBp.name,
        minOfDay: 3 * 60 + 15,
        t: 8.0,
        reduceMotion: false,
        crowdAllowed: false,
        isRaining: false,
      },
      patronOnly,
    );
    expect(closedNightActors.length).toBe(1);
  });
});
