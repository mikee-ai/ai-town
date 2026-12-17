/**
 * RS-101 (J1) & RS-102 (J2): Explicit Stage3D Frame/Pass Performance Budgets
 * and Hysteresis-Backed Adaptive Quality Tiers (T0 / T1 / T2).
 */

export type QualityTier = 'T0' | 'T1' | 'T2';

export interface QualityTierSpec {
  readonly tier: QualityTier;
  readonly maxDpr: number;
  readonly ssao: boolean;
  readonly volumetric: boolean;
  readonly bloom: boolean;
  readonly shadowSize: number;
  readonly maxCrowd: number;
}

export const BUDGET = {
  frameMs: 16.7,
  shadowMs: 1.5,
  sceneMs: 6.0,
  volumetricMs: 1.5,
  particlesMs: 1.0,
  ssaoMs: 2.0,
  bloomMs: 2.0,
  compositeMs: 1.5,
  maxDrawCalls: 24,
  maxLights: 8,
  crowdByTier: {
    T0: 6,
    T1: 4,
    T2: 2,
  },
} as const;

export const TIER_SPECS: Record<QualityTier, QualityTierSpec> = {
  T0: {
    tier: 'T0',
    maxDpr: 2.0,
    ssao: true,
    volumetric: true,
    bloom: true,
    shadowSize: 2048,
    maxCrowd: BUDGET.crowdByTier.T0,
  },
  T1: {
    tier: 'T1',
    maxDpr: 1.25,
    ssao: false,
    volumetric: true,
    bloom: true,
    shadowSize: 2048,
    maxCrowd: BUDGET.crowdByTier.T1,
  },
  T2: {
    tier: 'T2',
    maxDpr: 0.85,
    ssao: false,
    volumetric: false,
    bloom: true,
    shadowSize: 512,
    maxCrowd: BUDGET.crowdByTier.T2,
  },
};

export interface PassTimingsMs {
  shadow: number;
  sky: number;
  scene: number;
  volumetric: number;
  particles: number;
  ssao: number;
  bloom: number;
  composite: number;
}

export interface TierHysteresisState {
  tier: QualityTier;
  slowStreak: number;
  fastStreak: number;
  cooldownFrames: number;
}

/** Downshift when sustained frame time exceeds ~21.7 ms (~46 fps) for 45 frames. */
const DOWNSHIFT_MS = 21.7;
const DOWNSHIFT_FRAMES = 45;
/** Upshift only when sustained frame time stays well below budget (< 11.4 ms) for 180 frames. */
const UPSHIFT_MS = 11.4;
const UPSHIFT_FRAMES = 180;
/** Post-transition settle frames before another automatic shift can occur. */
const TRANSITION_COOLDOWN_FRAMES = 90;

/**
 * Parse `?perf=tier0|tier1|tier2` (or direct token `'tier0'|'T0'`) into a pinned QualityTier.
 */
export function parseQualityTierOverride(raw?: string | null): QualityTier | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let token = trimmed;
  if (trimmed.includes('=') || trimmed.startsWith('?')) {
    const qs = trimmed.startsWith('?') ? trimmed : `?${trimmed}`;
    token = new URLSearchParams(qs).get('perf') ?? '';
  }
  const lower = token.toLowerCase();
  if (lower === 'tier0' || lower === 't0') return 'T0';
  if (lower === 'tier1' || lower === 't1') return 'T1';
  if (lower === 'tier2' || lower === 't2') return 'T2';
  return null;
}

export function createInitialTierState(override?: string | null): TierHysteresisState {
  const pinned = parseQualityTierOverride(override);
  return {
    tier: pinned ?? 'T0',
    slowStreak: 0,
    fastStreak: 0,
    cooldownFrames: 0,
  };
}

function degradeTier(tier: QualityTier): QualityTier {
  if (tier === 'T0') return 'T1';
  return 'T2';
}

function upgradeTier(tier: QualityTier): QualityTier {
  if (tier === 'T2') return 'T1';
  return 'T0';
}

/**
 * Pure hysteresis state machine for adaptive quality selection (RS-102 / J2).
 * Never oscillates across adjacent frames: requires sustained overload to step down,
 * generous headroom to step up, and a post-switch cooldown window.
 */
export function selectQualityTier(
  prev: TierHysteresisState,
  sampleFrameMs: number,
  override?: string | null,
): TierHysteresisState {
  const next: TierHysteresisState = {
    tier: prev.tier,
    slowStreak: prev.slowStreak,
    fastStreak: prev.fastStreak,
    cooldownFrames: prev.cooldownFrames,
  };
  stepQualityTierInPlace(next, sampleFrameMs, override);
  return next;
}

/**
 * Zero-allocation in-place step for the 60 Hz render loop.
 */
export function stepQualityTierInPlace(
  state: TierHysteresisState,
  sampleFrameMs: number,
  override?: string | null,
): QualityTier {
  const pinned = parseQualityTierOverride(override);
  if (pinned) {
    state.tier = pinned;
    state.slowStreak = 0;
    state.fastStreak = 0;
    state.cooldownFrames = 0;
    return state.tier;
  }

  if (state.cooldownFrames > 0) {
    state.cooldownFrames--;
    state.slowStreak = 0;
    state.fastStreak = 0;
    return state.tier;
  }

  if (sampleFrameMs > DOWNSHIFT_MS) {
    state.slowStreak++;
    state.fastStreak = 0;
    if (state.slowStreak >= DOWNSHIFT_FRAMES && state.tier !== 'T2') {
      state.tier = degradeTier(state.tier);
      state.slowStreak = 0;
      state.cooldownFrames = TRANSITION_COOLDOWN_FRAMES;
    }
  } else if (sampleFrameMs > 0 && sampleFrameMs < UPSHIFT_MS) {
    state.fastStreak++;
    state.slowStreak = 0;
    if (state.fastStreak >= UPSHIFT_FRAMES && state.tier !== 'T0') {
      state.tier = upgradeTier(state.tier);
      state.fastStreak = 0;
      state.cooldownFrames = TRANSITION_COOLDOWN_FRAMES;
    }
  } else {
    if (state.slowStreak > 0) state.slowStreak--;
    if (state.fastStreak > 0) state.fastStreak--;
  }

  return state.tier;
}

/**
 * RS-121 (J4): Double-buffered venue-change scene swap coordinator.
 * Commits immediately on cold boot or when `buildMs <= budgetMs`; defers GPU swap
 * by one frame when a synchronous scene build exceeds the frame budget so tune-ins
 * never drop a frame.
 */
export class StagedSceneSwap<T> {
  private pending: { key: string; scene: T } | null = null;

  stage(
    key: string,
    scene: T,
    buildMs: number,
    budgetMs: number,
    hasCurrentScene: boolean,
  ): T | null {
    if (!hasCurrentScene || buildMs <= budgetMs) {
      this.pending = null;
      return scene;
    }
    this.pending = { key, scene };
    return null;
  }

  pollCommit(): T | null {
    if (!this.pending) return null;
    const ready = this.pending.scene;
    this.pending = null;
    return ready;
  }

  hasPending(): boolean {
    return this.pending !== null;
  }

  pendingKey(): string | null {
    return this.pending ? this.pending.key : null;
  }

  clear(): void {
    this.pending = null;
  }
}

export interface ActorLodTransition {
  primaryLod: 0 | 1 | 2;
  secondaryLod: 0 | 1 | 2 | null;
  /** 1.0 = solid primaryLod; (0, 1) = dither weight for primaryLod vs (1 - alpha) for secondaryLod. */
  alpha: number;
}

/**
 * RS-123 (N4): Smooth screen-height / 3m distance crossfade band between LOD tiers
 * so camera dollies never pop between LOD1 and LOD2 or LOD0 and LOD1.
 */
export function computeActorLodTransition(
  camDistM: number,
  screenPxH: number,
  isMain: boolean,
  incidental: boolean,
): ActorLodTransition {
  void camDistM;
  if (isMain) {
    return { primaryLod: 0, secondaryLod: null, alpha: 1 };
  }
  // 3m-equivalent screen-height crossfade band [52 px .. 68 px] around the 60 px LOD1/LOD2 boundary
  if (screenPxH < 52) {
    return { primaryLod: 2, secondaryLod: null, alpha: 1 };
  }
  if (screenPxH < 68) {
    const t = (screenPxH - 52) / 16;
    const smooth = t * t * (3 - 2 * t);
    return {
      primaryLod: 1,
      secondaryLod: 2,
      alpha: Math.max(0.05, Math.min(0.95, smooth)),
    };
  }
  if (incidental) {
    return { primaryLod: 1, secondaryLod: null, alpha: 1 };
  }
  // Smooth LOD0 <-> LOD1 feature fade band [204 px .. 236 px] around 220 px
  if (screenPxH < 204) {
    return { primaryLod: 1, secondaryLod: null, alpha: 1 };
  }
  if (screenPxH < 236) {
    const t = (screenPxH - 204) / 32;
    const smooth = t * t * (3 - 2 * t);
    return {
      primaryLod: 0,
      secondaryLod: 1,
      alpha: Math.max(0.05, Math.min(0.95, smooth)),
    };
  }
  return { primaryLod: 0, secondaryLod: null, alpha: 1 };
}
