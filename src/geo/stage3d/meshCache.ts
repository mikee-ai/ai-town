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
 * World transform, plumbob spin and steam particles stay fully dynamic.
 */

import type { CharacterDrawSpec, Pose } from './characters';
import { resolveCharacterDna } from './faceDna';
import { type Mat4, type Vec3, transformPointMat4 } from './math';

/** Seconds per t bucket. */
export const T_BUCKET_S = 0.5;
/** Stride-cycle buckets (backlog I1 prescribes 1/24 of the gait cycle). */
export const GAIT_BUCKETS = 24;
/** H3: conversational gaze buckets over the full circle — one step is 15°, inside the 20°/frame gaze-snap budget. */
export const GAZE_BUCKETS = 24;

const f3 = (v: number): string => (Math.round(v * 1000) / 1000).toString();

/** Quantize a continuous phase onto its bucket centre (wraps so 2π === 0). */
export function quantizePhase(phase: number, buckets: number): number {
  const step = (Math.PI * 2) / buckets;
  return (Math.round(phase / step) % buckets) * step;
}

/** Quantize seconds onto the t-bucket centre. */
export function quantizeT(t: number): number {
  return Math.round(t / T_BUCKET_S) * T_BUCKET_S;
}

type CacheSpec = Pick<
  CharacterDrawSpec,
  | 'idx' | 'channelNumber' | 'name' | 'age' | 'role' | 'color' | 'pose' | 't' | 'scale'
  | 'isRaining' | 'tempF' | 'windMph' | 'isMain' | 'hovered' | 'traits' | 'seatHeight'
  | 'isPajamas' | 'isApron' | 'apronColor' | 'cupColor' | 'hasVenueLogo' | 'energyPace'
  | 'faceSlot' | 'moodScore' | 'isTalking' | 'gaitPhase' | 'moveSpeed' | 'leanAccel'
  | 'bankRoll' | 'hairSway' | 'apronSwing' | 'chatGazeYaw'
>;

/**
 * Build the mesh-cache key from every spec field that changes emitted
 * geometry. World transform fields (x/y/z/yaw) are deliberately excluded —
 * they are applied per frame through the actor's model matrix instead.
 * `t` and continuous physics phases are quantized (see module doc).
 */
export function characterCacheKey(spec: CacheSpec): string {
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
    spec.apronSwing !== undefined ? 'q' + f3(Math.round(spec.apronSwing / 0.05) * 0.05) : '',
    // H3: conversational gaze — renderer pre-quantizes onto GAZE_BUCKETS so the key and the
    // baked head/gaze turn always agree; a standing chat therefore rebuilds nothing extra.
    spec.chatGazeYaw !== undefined ? 'Z' + f3(quantizePhase(spec.chatGazeYaw + Math.PI, GAZE_BUCKETS)) : '',
  ];
  return parts.join('|');
}

/** Build the local-space spec handed to `appendCharacter3D` for a cache miss. */
export function localBuildSpec(spec: CharacterDrawSpec): CharacterDrawSpec {
  return {
    ...spec,
    t: quantizeT(spec.t),
    gaitPhase: spec.gaitPhase !== undefined ? quantizePhase(spec.gaitPhase, GAIT_BUCKETS) : undefined,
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
