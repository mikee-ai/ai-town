/**
 * Character mesh cache plumbing for story I1 (frame budget).
 *
 * `appendCharacter3D` bakes the actor's world position (x/y/z/yaw) into every
 * vertex, which forces a full geometry rebuild + GPU re-upload every frame. The
 * cache instead builds each character ONCE in local space (x=y=z=0, yaw=0,
 * origin at the feet, facing +Z) keyed by everything that changes the emitted
 * geometry, and the renderer draws it with a per-actor model matrix.
 *
 * Continuous animation phases (t-driven sway, gait) are quantized into the key
 * so a rebuild only happens when the quantized phase bucket changes:
 *   - tBucket: 0.5 s (2 Hz) — drives idle sway, head turn, blink, gaze, speech.
 *   - gaitBucket: 1/24 of the stride cycle (per backlog I1), only while moving.
 * A bucket change alone must not be visible, so the renderer cross-fades the previous
 * keyframe into the new one (see `keyBlendWeight` / `nextBlendWindowMs` below): the
 * 2 Hz sampling survives, the step does not. World transform, plumbob spin and steam
 * particles stay fully dynamic.
 */

import type { CharacterDrawSpec, Pose, PoseBlend } from './characters';
import { resolveCharacterDna } from './faceDna';
import { type Mat4, type Vec3, transformPointMat4 } from './math';

/** Seconds per t bucket. */
export const T_BUCKET_S = 0.5;
/** Stride-cycle buckets (backlog I1 prescribes 1/24 of the gait cycle). */
export const GAIT_BUCKETS = 24;
/** H3: conversational gaze buckets over the full circle — one step is 15°, inside the 20°/frame gaze-snap budget. */
export const GAZE_BUCKETS = 24;
/** H2: 6-interval interior pose-blend weight steps (0 -> 0.15 -> 0.3 -> 0.5 -> 0.7 -> 0.85 -> 1). */
export const POSE_BLEND_STEPS = [0.15, 0.3, 0.5, 0.7, 0.85] as const;

const f3 = (v: number): string => (Math.round(v * 1000) / 1000).toString();

/** Snap an active pose-blend weight onto the nearest interior step (or null when settled). */
export function quantizePoseBlendWeight(w: number): number | null {
  if (!Number.isFinite(w) || w <= 0.001 || w >= 0.925) return null;
  let best: number = POSE_BLEND_STEPS[0];
  let bestDist = Math.abs(w - best);
  for (let i = 1; i < POSE_BLEND_STEPS.length; i++) {
    const step = POSE_BLEND_STEPS[i];
    const d = Math.abs(w - step);
    if (d < bestDist) {
      bestDist = d;
      best = step;
    }
  }
  return best;
}

/** Quantize an in-flight PoseBlend for cache-key stability; undefined at rest. */
export function quantizePoseBlend(pb: PoseBlend | undefined, targetPose: Pose): PoseBlend | undefined {
  if (!pb || pb.from === targetPose) return undefined;
  const qw = quantizePoseBlendWeight(pb.w);
  if (qw === null) return undefined;
  let qBase: { from: Pose; w: number } | undefined;
  if (pb.base && pb.base.from !== pb.from) {
    const bw = quantizePoseBlendWeight(pb.base.w);
    if (bw !== null) qBase = { from: pb.base.from, w: bw };
  }
  return qBase ? { from: pb.from, w: qw, base: qBase } : { from: pb.from, w: qw };
}

/** Quantize a continuous phase onto its bucket centre (wraps so 2π === 0). */
export function quantizePhase(phase: number, buckets: number): number {
  const step = (Math.PI * 2) / buckets;
  return (Math.round(phase / step) % buckets) * step;
}

/** Quantize seconds onto the t-bucket centre. */
export function quantizeT(t: number): number {
  return Math.round(t / T_BUCKET_S) * T_BUCKET_S;
}

/**
 * Bounds for the cross-fade that hides a bucket boundary. A bucket hands every resident
 * a new baked pose at once, so swapping meshes on that frame is a synchronized 2 Hz step;
 * instead the renderer fades from the previous keyframe to the new one over roughly the
 * interval they arrive at. Short enough that a walker's gait buckets still keep up, long
 * enough that a 0.5 s idle bucket is a smooth ramp rather than a jump.
 */
export const MIN_BLEND_MS = 12;
export const MAX_BLEND_MS = 600;

/** Smootherstep (C2 at both ends) so a fade never starts or ends with a velocity kick. */
export function smoothBlend(w: number): number {
  const t = w <= 0 ? 0 : w >= 1 ? 1 : w;
  return t * t * t * (t * (t * 6 - 15) + 10);
}

/** Cross-fade weight after `elapsedMs` of a `windowMs` fade (1 when the window is spent). */
export function keyBlendWeight(elapsedMs: number, windowMs: number): number {
  if (!(windowMs > 0)) return 1;
  return smoothBlend(elapsedMs / windowMs);
}

/**
 * Next fade window from the EMA of observed keyframe intervals. The fade always finishes
 * before the following keyframe lands, which is what keeps the drawn pose continuous:
 * each fade starts from the pose the previous fade reached.
 */
export function nextBlendWindowMs(
  prevEmaMs: number,
  intervalMs: number,
): { ema: number; window: number } {
  const iv = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : T_BUCKET_S * 1000;
  const ema = prevEmaMs > 0 ? prevEmaMs * 0.72 + iv * 0.28 : iv;
  // Never fade longer than the cadence keyframes are actually arriving at, so a resident
  // that starts walking (gait buckets every ~41 ms) is not left trailing in slow motion.
  const target = Math.min(ema, iv);
  return { ema, window: Math.min(MAX_BLEND_MS, Math.max(MIN_BLEND_MS, target * 0.92)) };
}

type CacheSpec = Pick<
  CharacterDrawSpec,
  | 'idx' | 'channelNumber' | 'name' | 'age' | 'role' | 'color' | 'pose' | 't' | 'scale'
  | 'isRaining' | 'isOutdoor' | 'tempF' | 'windMph' | 'isMain' | 'hovered' | 'traits' | 'seatHeight'
  | 'isPajamas' | 'isApron' | 'apronColor' | 'cupColor' | 'hasVenueLogo' | 'energyPace'
  | 'faceSlot' | 'moodScore' | 'isTalking' | 'gaitPhase' | 'moveSpeed' | 'leanAccel'
  | 'bankRoll' | 'hairSway' | 'hairChain' | 'hairChainOffsets' | 'apronSwing' | 'apronChainOffset'
  | 'chatGazeYaw' | 'poseBlend' | 'lod' | 'camDistM'
>;

/**
 * Build the mesh-cache key from every spec field that changes emitted
 * geometry. World transform fields (x/y/z/yaw) are deliberately excluded —
 * they are applied per frame through the actor's model matrix instead.
 * `t` and continuous physics phases are quantized (see module doc).
 */
export function characterCacheKey(spec: CacheSpec): string {
  const qb = quantizePoseBlend(spec.poseBlend, spec.pose);
  const parts: string[] = [
    'i' + spec.idx,
    'c' + (spec.channelNumber ?? 0),
    spec.name ?? '',
    spec.age?.toFixed(0) ?? '',
    spec.role ?? '',
    spec.color,
    'p' + spec.pose,
    't' + f3(quantizeT(spec.t)),
    's' + f3(spec.scale),
    spec.isRaining ? 'r' : 'n',
    'F' + (spec.tempF !== undefined ? Math.round(spec.tempF / 5) * 5 : 'u'),
    'W' + (spec.windMph !== undefined ? Math.round(spec.windMph / 3) * 3 : 'u'),
    spec.isMain ? 'M' : 'm',
    spec.hovered ? 'h' : '_',
    spec.traits?.length ? spec.traits.join(',') : '',
    spec.seatHeight !== undefined ? 'S' + f3(Math.round(spec.seatHeight * 100) / 100) : '',
    spec.isPajamas ? 'P' : '_',
    spec.isApron ? 'A' : '_',
    spec.apronColor ?? '',
    spec.cupColor ?? '',
    spec.hasVenueLogo ? 'L' : '_',
    'e' + (spec.energyPace !== undefined ? f3(Math.round(spec.energyPace * 20) / 20) : 'u'),
    'f' + (spec.faceSlot ?? -1),
    'o' + (spec.moodScore !== undefined ? Math.round(spec.moodScore / 20) * 20 : 'u'),
    spec.isTalking ? 'T' : '_',
    // Only poses whose legs follow the stride cycle care about the gait bucket.
    gaitMatters(spec) && spec.gaitPhase !== undefined ? 'g' + f3(quantizePhase(spec.gaitPhase, GAIT_BUCKETS)) : '',
    spec.moveSpeed !== undefined ? 'v' + f3(Math.round(spec.moveSpeed / 0.15) * 0.15) : '',
    spec.leanAccel !== undefined ? 'l' + f3(Math.round(spec.leanAccel / 0.03) * 0.03) : '',
    spec.bankRoll !== undefined ? 'b' + f3(Math.round(spec.bankRoll / 0.03) * 0.03) : '',
    spec.hairSway ? 'H' + f3(Math.round(spec.hairSway[0] / 0.04) * 0.04) + ',' + f3(Math.round(spec.hairSway[1] / 0.04) * 0.04) : '',
    spec.hairChain ? 'Hc' + f3(Math.round(spec.hairChain[2][0] / 0.025) * 0.025) + ',' + f3(Math.round(spec.hairChain[2][1] / 0.025) * 0.025) : '',
    spec.hairChainOffsets
      ? 'Ho' +
        f3(Math.round(spec.hairChainOffsets[1][0] / 0.02) * 0.02) +
        ',' +
        f3(Math.round(spec.hairChainOffsets[1][2] / 0.02) * 0.02)
      : '',
    spec.apronSwing !== undefined ? 'q' + f3(Math.round(spec.apronSwing / 0.05) * 0.05) : '',
    spec.apronChainOffset
      ? 'qv' +
        f3(Math.round(spec.apronChainOffset[0] / 0.025) * 0.025) +
        ',' +
        f3(Math.round(spec.apronChainOffset[1] / 0.025) * 0.025)
      : '',
    spec.isOutdoor !== undefined ? (spec.isOutdoor ? 'O' : 'I') : '',
    // H3: conversational gaze — renderer pre-quantizes onto GAZE_BUCKETS so the key and the
    // baked head/gaze turn always agree; a standing chat therefore rebuilds nothing extra.
    spec.chatGazeYaw !== undefined ? 'Z' + f3(quantizePhase(spec.chatGazeYaw + Math.PI, GAZE_BUCKETS)) : '',
    'd' + (spec.lod ?? 0),
    spec.camDistM !== undefined ? (spec.camDistM <= 4.0 ? 'Fn' : 'Ff') : '',
    qb ? 'B' + qb.from + ':' + f3(qb.w) + (qb.base ? ':' + qb.base.from + ':' + f3(qb.base.w) : '') : '',
  ];
  return parts.join('|');
}

/**
 * FNV-1a hash of an index buffer — the cross-fade guard. Two keyframes that hash the same
 * emit the same triangle structure, so their vertex positions can be mixed per vertex;
 * a different hash means a different topology and must hard-cut instead.
 */
export function hashIndices(indices: ArrayLike<number>): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < indices.length; i++) {
    h = Math.imul(h ^ (indices[i] | 0), 0x01000193);
  }
  return h >>> 0;
}

/** Build the local-space spec handed to `appendCharacter3D` for a cache miss. */
export function localBuildSpec(spec: CharacterDrawSpec): CharacterDrawSpec {
  return {
    ...spec,
    t: quantizeT(spec.t),
    gaitPhase: spec.gaitPhase !== undefined ? quantizePhase(spec.gaitPhase, GAIT_BUCKETS) : undefined,
    poseBlend: quantizePoseBlend(spec.poseBlend, spec.pose),
    x: 0,
    y: 0,
    z: 0,
    yaw: 0,
    // Plumbob spin/bob stays fully dynamic — the renderer emits it separately.
    plumbob: undefined,
  };
}

/** hScale replicates characters.ts appendCharacter3D ((dna.heightM / 1.70) * spec.scale). */
export function hScaleFor(spec: Pick<CharacterDrawSpec, 'channelNumber' | 'idx' | 'name' | 'age' | 'role' | 'traits' | 'scale'>): number {
  const dna = resolveCharacterDna({
    channelNumber: spec.channelNumber,
    idx: spec.idx,
    name: spec.name,
    age: spec.age,
    role: spec.role,
    traits: spec.traits,
  });
  return (dna.heightM / 1.70) * spec.scale;
}

/**
 * Dynamic plumbob placement above a cached (local-space) character.
 * Mirrors characters.ts: crownTopY = headPos.y - 0.04 * hScale, plumbob sits
 * crownTopY + 0.24 * hScale above the head centre with a sin(t*3) bob.
 */
export function plumbobAnchor(
  localHeadPos: Vec3,
  hScale: number,
  t: number,
): { x: number; y: number; z: number; rx: number; ry: number } {
  return {
    x: localHeadPos[0],
    y: localHeadPos[1] + 0.20 * hScale + Math.sin(t * 3.0) * 0.048 * hScale,
    z: localHeadPos[2],
    rx: 0.105 * hScale,
    ry: 0.19 * hScale,
  };
}

/** Transform a local-space AABB by a model matrix (used for picking + head anchors). */
export function transformAabb(m: Mat4, min: Vec3, max: Vec3): { min: Vec3; max: Vec3 } {
  let wMin: Vec3 = [Infinity, Infinity, Infinity];
  let wMax: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (let c = 0; c < 8; c++) {
    const p: Vec3 = [
      (c & 1) ? max[0] : min[0],
      (c & 2) ? max[1] : min[1],
      (c & 4) ? max[2] : min[2],
    ];
    const w = transformPointMat4(m, p);
    for (let k = 0; k < 3; k++) {
      if (w[k] < wMin[k]) wMin[k] = w[k];
      if (w[k] > wMax[k]) wMax[k] = w[k];
    }
  }
  return { min: wMin, max: wMax };
}

/** Poses whose geometry varies with the gait cycle (stride bucket matters). */
const GAIT_POSES: ReadonlySet<Pose> = new Set(['walk', 'jog', 'treadmill_run']);

/** True when the actor's gait bucket should participate in the cache key. */
export function gaitMatters(spec: Pick<CacheSpec, 'pose' | 'gaitPhase'>): boolean {
  return spec.gaitPhase !== undefined && GAIT_POSES.has(spec.pose);
}

/**
 * Rolling-window rebuild budget (story I1: "rebuild count per second stays under
 * 8 actors x 2"). The renderer claims one slot per geometry rebuild; when the
 * second's budget is spent it keeps drawing the previous mesh instead, so the
 * CPU build cost is bounded by construction rather than by scene luck.
 */
export class RebuildBudget {
  private stamps: number[] = [];

  constructor(private readonly capPerSecond: number) {}

  /** Rebuilds claimed inside the last 1000 ms (prunes expired stamps). */
  count(now: number): number {
    while (this.stamps.length > 0 && now - this.stamps[0] > 1000) this.stamps.shift();
    return this.stamps.length;
  }

  /** Claim a rebuild slot; false when this rolling second is already spent. */
  tryClaim(now: number): boolean {
    if (this.count(now) >= this.capPerSecond) return false;
    this.stamps.push(now);
    return true;
  }

  reset(): void {
    this.stamps.length = 0;
  }
}
