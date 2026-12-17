/**
 * AI Town · Carolinas — incidental crowd selection (Story A4).
 *
 * Pure decision logic for which real neighbors appear as ambient walkers in the
 * star resident's scene, so SimsStage stays a renderer and the "nobody wanders
 * Main Street at 3 AM" rule is unit-testable.
 *
 * Nothing here invents people: every returned entry is a real neighbor plus the
 * real `statusAt()` result for that neighbor at this town minute.
 */

export type CrowdCandidate = {
  idx: number;
  channelNumber: number;
  name: string;
  color: string;
  /** 'home' | 'walking' | 'at' — from the real schedule. */
  state: string;
};

export type CrowdPick = {
  idx: number;
  channelNumber: number;
  name: string;
  color: string;
  pose: 'walk' | 'chat' | 'idle';
  incidental: boolean;
};

/** Venue kinds where a daytime street/plaza crowd makes sense. */
export const PUBLIC_CROWD_KINDS = ['park', 'market', 'attraction', 'community'];

export function isPublicOutdoorScene(scene: {
  state: string;
  kind?: string;
}): boolean {
  if (scene.state === 'walking') return true;
  return scene.state === 'at' && PUBLIC_CROWD_KINDS.includes(scene.kind ?? '');
}

/**
 * Deterministic 32-bit mix — same seed always yields the same passerby rotation,
 * so a channel does not reshuffle its crowd on every React render.
 */
export function crowdHash(n: number): number {
  let h = (n | 0) + 0x9e3779b9;
  h = Math.imul(h ^ (h >>> 16), 0x21f0aaad);
  h = Math.imul(h ^ (h >>> 15), 0x735a2d97);
  h ^= h >>> 15;
  return h >>> 0;
}

export type CrowdInput = {
  /** Neighbors with their real state resolved for this town minute. */
  candidates: CrowdCandidate[];
  /** The star resident. */
  selfIdx: number;
  /** Sky daylight 0..1 (0 = night). */
  daylight: number;
  /** Scene kind of the star ('home' | 'street' | 'park' | …). */
  sceneKind: string;
  /** Star's status state ('home' | 'walking' | 'at'). */
  sceneState: string;
  /** Town minute, quantized by the caller (default 15-minute buckets). */
  nowMin: number;
  /** Max people on screen. */
  max?: number;
};

/**
 * Pick the ambient crowd: 3–5 real, awake, non-home neighbors during daylight at
 * outdoor/public venues, and nobody at all at night or indoors.
 */
export function pickIncidentalCrowd(input: CrowdInput): CrowdPick[] {
  const max = input.max ?? 5;
  if (input.daylight < 0.25) return [];
  if (!isPublicOutdoorScene({ state: input.sceneState, kind: input.sceneKind })) return [];
  if (input.candidates.length < 2) return [];

  const targetCount = Math.min(max, 3 + (input.selfIdx % 3));
  const windowSeed = crowdHash(input.selfIdx * 31 + Math.floor(input.nowMin / 15));
  const len = input.candidates.length;
  const startOffset = windowSeed % len;
  // Walk the roster from a bucket-dependent start so the crowd rotates over the day,
  // stepping one slot at a time so every candidate is considered (a fixed stride can
  // alias against the roster length and starve the scene).
  const step = windowSeed % 2 === 0 ? 1 : -1;

  const out: CrowdPick[] = [];
  const seen = new Set<number>([input.selfIdx]);
  for (let i = 0; i < len && out.length < targetCount; i++) {
    const n = input.candidates[(((startOffset + i * step) % len) + len) % len];
    if (!n || seen.has(n.idx)) continue;
    // Respect each neighbor's real day schedule: nobody is dragged outdoors
    // while the simulation says they are home (which is where they sleep).
    if (n.state === 'home') continue;
    seen.add(n.idx);
    out.push({
      idx: n.idx,
      channelNumber: n.channelNumber,
      name: n.name,
      color: n.color,
      pose: 'walk',
      incidental: true,
    });
  }
  return out;
}
