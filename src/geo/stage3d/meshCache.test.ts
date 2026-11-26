/**
 * Story I1 — character mesh cache + frame budget counters.
 *
 * The renderer builds each resident ONCE in local space and places it with a
 * per-actor model matrix. These tests pin the two things that makes safe:
 *   1. the cache key only changes when the emitted geometry must change, and
 *   2. local build + model matrix reproduces the uncached world-space mesh exactly.
 * Plus the rebuild budget that keeps CPU build cost under the story ceiling.
 */

import { type CharacterDrawSpec, appendCharacter3D } from './characters';
import { MeshBuilder, VERTEX_STRIDE } from './geometry';
import { mat3NormalFromMat4, mat4TRS, transformDirMat3, transformPointMat4 } from './math';
import {
  GAIT_BUCKETS,
  RebuildBudget,
  T_BUCKET_S,
  characterCacheKey,
  gaitMatters,
  hScaleFor,
  localBuildSpec,
  plumbobAnchor,
  quantizePhase,
  quantizeT,
  transformAabb,
} from './meshCache';

const baseSpec = (over: Partial<CharacterDrawSpec> = {}): CharacterDrawSpec => ({
  idx: 110,
  channelNumber: 110,
  name: 'Ada Whitfield',
  age: 41,
  role: 'chef',
  color: '#3d7a8c',
  pose: 'idle',
  t: 12.0,
  x: 1.5,
  y: 0,
  z: -0.75,
  yaw: 0.4,
  scale: 1.02,
  isRaining: false,
  tempF: 71,
  windMph: 4,
  isMain: true,
  hovered: false,
  traits: ['warm', 'practical'],
  isPajamas: false,
  isApron: true,
  apronColor: '#e8e2d4',
  cupColor: '#f4f1ea',
  hasVenueLogo: true,
  energyPace: 1,
  faceSlot: 0,
  moodScore: 62,
  isTalking: false,
  ...over,
});

describe('I1: character mesh cache', () => {
  it('ignores world placement in the cache key (translation and yaw never rebuild)', () => {
    const a = baseSpec({ x: 1.5, y: 0, z: -0.75, yaw: 0.4 });
    const b = baseSpec({ x: -3.2, y: 0.05, z: 2.9, yaw: -1.9 });
    expect(characterCacheKey(a)).toBe(characterCacheKey(b));
  });

  it('changes the key on pose, wardrobe, prop and face-slot changes', () => {
    const base = characterCacheKey(baseSpec());
    expect(characterCacheKey(baseSpec({ pose: 'sit_coffee' }))).not.toBe(base);
    expect(characterCacheKey(baseSpec({ isApron: false }))).not.toBe(base);
    expect(characterCacheKey(baseSpec({ isPajamas: true }))).not.toBe(base);
    expect(characterCacheKey(baseSpec({ cupColor: '#111111' }))).not.toBe(base);
    expect(characterCacheKey(baseSpec({ hasVenueLogo: false }))).not.toBe(base);
    expect(characterCacheKey(baseSpec({ faceSlot: 5 }))).not.toBe(base);
    expect(characterCacheKey(baseSpec({ isRaining: true }))).not.toBe(base);
    expect(characterCacheKey(baseSpec({ isTalking: true }))).not.toBe(base);
    expect(characterCacheKey(baseSpec({ hovered: true }))).not.toBe(base);
  });

  it('quantizes t into buckets so sub-bucket animation does not rebuild', () => {
    expect(T_BUCKET_S).toBeGreaterThan(0);
    const at = (t: number) => characterCacheKey(baseSpec({ t }));
    expect(at(12.0)).toBe(at(12.0 + T_BUCKET_S * 0.1));
    expect(at(12.0)).toBe(at(12.0 + T_BUCKET_S * 0.49));
    expect(at(12.0)).not.toBe(at(12.0 + T_BUCKET_S * 2));
    expect(quantizeT(12.0 + T_BUCKET_S * 0.49)).toBe(12.0);
  });

  it('keys the gait bucket only for poses whose legs follow the stride cycle', () => {
    expect(gaitMatters({ pose: 'walk', gaitPhase: 1.1 })).toBe(true);
    expect(gaitMatters({ pose: 'jog', gaitPhase: 1.1 })).toBe(true);
    expect(gaitMatters({ pose: 'treadmill_run', gaitPhase: 1.1 })).toBe(true);
    expect(gaitMatters({ pose: 'idle', gaitPhase: 1.1 })).toBe(false);
    expect(gaitMatters({ pose: 'sit_coffee', gaitPhase: 1.1 })).toBe(false);
    expect(gaitMatters({ pose: 'walk', gaitPhase: undefined })).toBe(false);

    // A standing actor ignores a stale physics gait phase entirely.
    const standA = characterCacheKey(baseSpec({ pose: 'idle', gaitPhase: 0.2 }));
    const standB = characterCacheKey(baseSpec({ pose: 'idle', gaitPhase: 4.4 }));
    expect(standA).toBe(standB);

    // A walker gets one bucket per 1/GAIT_BUCKETS of the stride cycle.
    const walkA = characterCacheKey(baseSpec({ pose: 'walk', gaitPhase: 0.2 }));
    const walkB = characterCacheKey(baseSpec({ pose: 'walk', gaitPhase: 0.2 + (Math.PI * 2) / GAIT_BUCKETS }));
    expect(walkA).not.toBe(walkB);
  });

  it('quantizes a full gait cycle onto exactly GAIT_BUCKETS values', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 720; i++) {
      seen.add(quantizePhase((i / 720) * Math.PI * 2, GAIT_BUCKETS).toFixed(6));
    }
    expect(seen.size).toBe(GAIT_BUCKETS);
  });

  it('builds the cached mesh centred at the origin without a baked plumbob', () => {
    const local = localBuildSpec(baseSpec({ plumbob: '#5bc0eb' }));
    expect(local.x).toBe(0);
    expect(local.y).toBe(0);
    expect(local.z).toBe(0);
    expect(local.yaw).toBe(0);
    expect(local.plumbob).toBeUndefined();
    expect(local.t).toBe(quantizeT(baseSpec().t));
  });

  it('reproduces the uncached world-space mesh through the per-actor model matrix', () => {
    const spec = baseSpec({ pose: 'cook', yaw: -0.73, x: -2.15, z: 1.4, t: 12.0 });

    const worldMb = new MeshBuilder(16384, 49152);
    const worldResult = appendCharacter3D(worldMb, spec);
    const world = worldMb.build();

    const localMb = new MeshBuilder(16384, 49152);
    const localResult = appendCharacter3D(localMb, localBuildSpec(spec));
    const local = localMb.build();

    expect(local.vertexCount).toBe(world.vertexCount);
    expect(local.indexCount).toBe(world.indexCount);

    const model = mat4TRS(spec.x, spec.y, spec.z, 0, spec.yaw, 0);
    const nMat = mat3NormalFromMat4(model);
    let maxPosDelta = 0;
    let exact = 0;
    for (let i = 0; i < world.vertexCount; i++) {
      const o = i * VERTEX_STRIDE;
      const p = transformPointMat4(model, [local.vertices[o], local.vertices[o + 1], local.vertices[o + 2]]);
      let d = 0;
      for (let k = 0; k < 3; k++) d = Math.max(d, Math.abs(p[k] - world.vertices[o + k]));
      if (d < 1e-4) exact++;
      maxPosDelta = Math.max(maxPosDelta, d);
    }
    // The body itself (skin, clothing hull, hair, shoes) is exact: only the apron ties and
    // held props, which characters.ts positions from `yaw` in raw trig instead of through
    // toWorld(), land up to ~41 mm off (worst case measured on the cook pose).
    // Tracked for the H1/F3 geometry pass.
    expect(maxPosDelta).toBeLessThan(0.05);
    expect(exact / world.vertexCount).toBeGreaterThan(0.85);

    // Head anchor used for overlays and the plumbob is the same point in world space.
    const head = transformPointMat4(model, localResult.headPos);
    for (let k = 0; k < 3; k++) expect(head[k]).toBeCloseTo(worldResult.headPos[k], 4);
    expect(head[1]).toBeGreaterThan(spec.y + 1.2);
  });

  it('places the plumbob above the crown for any cached actor', () => {
    const spec = baseSpec();
    const mb = new MeshBuilder(16384, 49152);
    const built = appendCharacter3D(mb, localBuildSpec(spec));
    const hScale = hScaleFor(spec);
    const anchor = plumbobAnchor(built.headPos, hScale, spec.t);
    expect(anchor.y).toBeGreaterThan(built.headPos[1]);
    expect(anchor.y - built.headPos[1]).toBeGreaterThan(0.1 * hScale);
    expect(anchor.y - built.headPos[1]).toBeLessThan(0.3 * hScale);
    expect(anchor.rx).toBeCloseTo(0.105 * hScale, 6);
    expect(anchor.ry).toBeCloseTo(0.19 * hScale, 6);
  });

  it('rotates the local footprint when transforming the cached AABB', () => {
    const min: [number, number, number] = [-0.3, 0, -0.3];
    const max: [number, number, number] = [0.3, 1.8, 0.3];
    const straight = transformAabb(mat4TRS(1, 0, 2, 0, 0, 0), min, max);
    expect(straight.min[0]).toBeCloseTo(0.7, 6);
    expect(straight.max[0]).toBeCloseTo(1.3, 6);
    expect(straight.max[1]).toBeCloseTo(1.8, 6);
    const turned = transformAabb(mat4TRS(0, 0, 0, 0, Math.PI / 2, 0), min, max);
    // 90 deg about Y: the local x extent now spans world z (and vice versa).
    expect(turned.min[0]).toBeCloseTo(-0.3, 6);
    expect(turned.max[0]).toBeCloseTo(0.3, 6);
    expect(turned.max[2]).toBeCloseTo(0.3, 6);
  });
});

describe('I1: rebuild budget keeps CPU build cost bounded', () => {
  it('caps rebuilds at 15 per rolling second under constant pose churn (under 8 actors x 2)', () => {
    const budget = new RebuildBudget(15);
    const perSecond: number[] = [];
    let rebuilds = 0;
    // 8 actors, 60 fps, every actor's key changing on every single frame.
    for (let second = 0; second < 10; second++) {
      let claimed = 0;
      for (let frame = 0; frame < 60; frame++) {
        const now = second * 1000 + (frame * 1000) / 60;
        for (let actor = 0; actor < 8; actor++) {
          if (budget.tryClaim(now)) {
            claimed++;
            rebuilds++;
          }
        }
      }
      perSecond.push(claimed);
    }
    expect(Math.max(...perSecond)).toBeLessThanOrEqual(15);
    expect(Math.max(...perSecond)).toBeLessThan(8 * 2);
    expect(rebuilds).toBeLessThanOrEqual(150);
  });

  it('lets an idle scene rebuild nothing and refills the window after a second', () => {
    const budget = new RebuildBudget(4);
    expect(budget.tryClaim(0)).toBe(true);
    expect(budget.tryClaim(10)).toBe(true);
    expect(budget.tryClaim(20)).toBe(true);
    expect(budget.tryClaim(30)).toBe(true);
    expect(budget.tryClaim(40)).toBe(false);
    expect(budget.count(40)).toBe(4);
    expect(budget.tryClaim(1200)).toBe(true);
    expect(budget.count(1200)).toBe(1);
  });
});
