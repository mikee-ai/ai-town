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
  MAX_BLEND_MS,
  MIN_BLEND_MS,
  RebuildBudget,
  T_BUCKET_S,
  characterCacheKey,
  gaitMatters,
  hashIndices,
  hScaleFor,
  keyBlendWeight,
  localBuildSpec,
  nextBlendWindowMs,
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

  it('cross-fades only keyframes with the same triangle structure', () => {
    const hashOf = (spec: CharacterDrawSpec): number => {
      const mb = new MeshBuilder(16384, 49152);
      appendCharacter3D(mb, localBuildSpec(spec));
      return hashIndices(mb.build().indices);
    };
    const base = baseSpec();
    // Animation buckets move an already-identical mesh: the fade guard must pass.
    expect(hashOf(baseSpec({ t: 12.0 + T_BUCKET_S * 3 }))).toBe(hashOf(base));
    expect(hashOf(baseSpec({ pose: 'walk', gaitPhase: 0.3 }))).toBe(
      hashOf(baseSpec({ pose: 'walk', gaitPhase: 2.9 })),
    );
    // An in-flight pose blend is animation too — it must not force a hard cut.
    expect(hashOf(baseSpec({ pose: 'coffee', poseBlend: { from: 'idle', w: 0.3 } }))).toBe(
      hashOf(baseSpec({ pose: 'coffee', poseBlend: { from: 'idle', w: 0.7 } })),
    );
    // A wardrobe change emits different geometry, so it must not be blended.
    expect(hashOf(baseSpec({ isApron: false }))).not.toBe(hashOf(base));
    // The full key still turns over on the animated buckets (that is what drives rebuilds).
    expect(characterCacheKey(baseSpec({ t: 12.0 + T_BUCKET_S * 3 }))).not.toBe(characterCacheKey(base));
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

  /** Strict check: local build + model matrix must reproduce the world build vertex-for-vertex. */
  const expectStrictParity = (spec: CharacterDrawSpec): void => {
    const worldMb = new MeshBuilder(16384, 49152);
    const worldResult = appendCharacter3D(worldMb, spec);
    const world = worldMb.build();

    const localMb = new MeshBuilder(16384, 49152);
    const localResult = appendCharacter3D(localMb, localBuildSpec(spec));
    const local = localMb.build();

    expect(local.vertexCount).toBe(world.vertexCount);
    expect(local.indexCount).toBe(world.indexCount);

    const model = mat4TRS(spec.x, spec.y, spec.z, 0, spec.yaw, 0);
    let maxPosDelta = 0;
    let exact = 0;
    for (let i = 0; i < world.vertexCount; i++) {
      const o = i * VERTEX_STRIDE;
      const p = transformPointMat4(model, [local.vertices[o], local.vertices[o + 1], local.vertices[o + 2]]);
      let d = 0;
      for (let k = 0; k < 3; k++) d = Math.max(d, Math.abs(p[k] - world.vertices[o + k]));
      if (d < 1e-6) exact++;
      maxPosDelta = Math.max(maxPosDelta, d);
    }
    // Strict: props anchor through toWorld() and every symmetric primitive (mug body, glass,
    // limb tubes) is emitted at the actor's yaw, so nothing is merely a permuted ring.
    expect(maxPosDelta).toBeLessThan(1e-5);
    expect(exact).toBe(world.vertexCount);

    // Head anchor used for overlays and the plumbob is the same point in world space.
    const head = transformPointMat4(model, localResult.headPos);
    for (let k = 0; k < 3; k++) expect(head[k]).toBeCloseTo(worldResult.headPos[k], 4);
    expect(head[1]).toBeGreaterThan(spec.y + 1.2);
  };

  it('reproduces the uncached world-space mesh through the per-actor model matrix', () => {
    expectStrictParity(baseSpec({ pose: 'cook', yaw: -0.73, x: -2.15, z: 1.4, t: 12.0 }));
  });

  it('keeps held props and apron ties welded to a turned body (strict parity)', () => {
    // These are the poses that used to drift: a mug/glass/bottle in a turned hand and the
    // apron + garment ties anchored to the waist behind the body.
    for (const pose of ['coffee', 'eat', 'sit_eat', 'phone_scroll', 'wipe_counter', 'idle'] as const) {
      expectStrictParity(baseSpec({ pose, yaw: -0.73, x: -2.15, z: 1.4, t: 12.0 }));
    }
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

describe('I1: keyframe cross-fade removes the 2 Hz micro-motion step', () => {
  it('eases 0 -> 1 across the window and clamps outside it', () => {
    expect(keyBlendWeight(0, 400)).toBe(0);
    expect(keyBlendWeight(400, 400)).toBe(1);
    expect(keyBlendWeight(900, 400)).toBe(1);
    expect(keyBlendWeight(-5, 400)).toBe(0);
    // A spent/absent window means "settled", never a jump.
    expect(keyBlendWeight(10, 0)).toBe(1);
    let prev = -1;
    for (let ms = 0; ms <= 400; ms += 5) {
      const w = keyBlendWeight(ms, 400);
      expect(w).toBeGreaterThanOrEqual(prev);
      prev = w;
    }
  });

  it('sizes the window from the observed keyframe interval', () => {
    const idle = nextBlendWindowMs(0, T_BUCKET_S * 1000);
    expect(idle.window).toBeLessThanOrEqual(T_BUCKET_S * 1000);
    expect(idle.window).toBeGreaterThanOrEqual(MIN_BLEND_MS);
    // A walker's gait bucket lands ~24x/s: the window follows it down so every fade
    // finishes before the next keyframe, which is what keeps the pose continuous.
    let ema = idle.ema;
    for (let i = 0; i < 20; i++) {
      const n = nextBlendWindowMs(ema, 41);
      ema = n.ema;
      expect(n.window).toBeLessThanOrEqual(41);
    }
    expect(nextBlendWindowMs(1e6, 1e6).window).toBe(MAX_BLEND_MS);
    expect(nextBlendWindowMs(1, 1).window).toBe(MIN_BLEND_MS);
  });

  it('glides a baked bucket change instead of stepping on it', () => {
    // Two adjacent t-buckets of an idle resident: exactly what used to swap on one frame.
    const mbA = new MeshBuilder(16384, 49152);
    appendCharacter3D(mbA, localBuildSpec(baseSpec({ t: 12.0 })));
    const a = mbA.build();
    const mbB = new MeshBuilder(16384, 49152);
    appendCharacter3D(mbB, localBuildSpec(baseSpec({ t: 12.0 + T_BUCKET_S })));
    const b = mbB.build();
    // A blendable pair: same topology, so positions can be mixed per vertex.
    expect(b.vertexCount).toBe(a.vertexCount);

    const n = a.vertexCount;
    const posA = new Float32Array(n * 3);
    const posB = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      const o = i * VERTEX_STRIDE;
      for (let k = 0; k < 3; k++) {
        posA[i * 3 + k] = a.vertices[o + k];
        posB[i * 3 + k] = b.vertices[o + k];
      }
    }
    let hardStep = 0;
    for (let i = 0; i < n * 3; i++) hardStep = Math.max(hardStep, Math.abs(posB[i] - posA[i]));

    // Cross-fade the same pair at 60 fps over one bucket and measure the worst frame move.
    const windowMs = T_BUCKET_S * 1000;
    const frames = Math.round(windowMs / (1000 / 60));
    const prev = new Float32Array(n * 3);
    const cur = new Float32Array(n * 3);
    prev.set(posA);
    let glideStep = 0;
    for (let f = 1; f <= frames; f++) {
      const w = keyBlendWeight((f * 1000) / 60, windowMs);
      for (let i = 0; i < n * 3; i++) cur[i] = posA[i] + (posB[i] - posA[i]) * w;
      for (let i = 0; i < n * 3; i++) glideStep = Math.max(glideStep, Math.abs(cur[i] - prev[i]));
      prev.set(cur);
    }
    // The bucket does move geometry (a hard swap is a visible step)...
    expect(hardStep).toBeGreaterThan(0.001);
    // ...and fading it over the bucket turns that into a per-frame glide.
    expect(glideStep).toBeLessThan(hardStep / 8);
  });
});
