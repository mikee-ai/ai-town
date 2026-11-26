/**
 * Pure Mathematical 1:7.5-Proportion 3D Human Character, Biometric Craniofacial Rig,
 * 2-Bone Analytical Limb IK, Tailored Wardrobe, Branded Props & Plumbob Synthesizer
 * for AI Town · Carolinas.
 *
 * Replaces chibi 1:4.2 ellipsoid peg-dolls and detached flat `MAT.FACE_PHOTO` quads
 * with continuous superellipsoid-lofted 1:7.5 human bodies, landmark-deformed 3D heads
 * (`appendBiometricHead3D`), matching chromophore skin tones across head/neck/arms/hands,
 * live blinking 3D eyelids, gaze tracking, and speech jaw/lip articulation.
 */

import type { AgentStatus, LiveVitals } from '../../../convex/geo/geometry';
import { wardrobeFor } from '../wardrobe';
import { resolveCharacterDna } from './faceDna';
import { MAT, type MatSpec, MeshBuilder } from './geometry';
import { appendBiometricHead3D, appendSculptedHand3D, solveTwoBoneIK, type CurlAnchor, type HandAnchor, type HandGrip } from './humanMesh';
import { clamp, hash32, hexToRgb, shiftHue, type Vec3, v3Norm } from './math';

/**
 * F3: pose-driven grip selection (pure, shared with the regression tests).
 * One hand per pose holds the prop; the other rests. Never per-frame state.
 */
export function handGripForPose(pose: string, side: -1 | 1): HandGrip {
  if (pose === 'coffee' || pose === 'sit_coffee') return side === 1 ? 'grip' : 'relaxed';
  if (pose === 'bartend_pour') return 'grip';
  if (pose === 'eat' || pose === 'sit_eat' || pose === 'sit_drink') return side === 1 ? 'grip' : 'relaxed';
  if (pose === 'type_desk' || pose === 'work') return 'type';
  if (pose === 'phone_scroll' || pose === 'sit_phone') return side === 1 ? 'pinch' : 'relaxed';
  if (pose === 'write_board') return side === 1 ? 'point' : 'relaxed';
  return 'relaxed';
}

/** F3: which prop surface a gripping hand wraps — mug handle ring vs plain body axis. */
export function handAnchorKindForPose(pose: string, side: -1 | 1): CurlAnchor {
  if ((pose === 'coffee' || pose === 'sit_coffee') && side === 1) return 'handle';
  return 'center';
}

/**
 * F3: mug centre so that `addMug`'s C-handle ring centre lands exactly on the
 * gripping hand's curl centre (geometry.ts handle offset: +0.048·scale along the
 * yaw-right axis, +0.056·scale up). Handle-through-curl is then ≤ 4 mm by construction.
 */
export function mugPlacementForCurl(curl: Vec3, yaw: number, hScale: number): Vec3 {
  const mugScale = hScale * 0.92;
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  return [curl[0] - 0.048 * mugScale * cy, curl[1] - 0.056 * mugScale, curl[2] + 0.048 * mugScale * sy];
}

export type Pose =
  | 'sleep'
  | 'read_in_bed'
  | 'get_ready_bed'
  | 'walk'
  | 'jog'
  | 'treadmill_run'
  | 'bartend_pour'
  | 'wipe_counter'
  | 'barista_pull'
  | 'cook'
  | 'type_desk'
  | 'write_board'
  | 'work_counter'
  | 'browse_shelf'
  | 'speak_pulpit'
  | 'admire_art'
  | 'sit_eat'
  | 'sit_drink'
  | 'sit_coffee'
  | 'sit_read'
  | 'sit_chat'
  | 'sit_phone'
  | 'sit_relax'
  | 'sit_bench'
  | 'sit_pew'
  | 'phone_scroll'
  | 'tidy_up'
  | 'window_gaze'
  | 'yoga_stretch'
  | 'work'
  | 'coffee'
  | 'eat'
  | 'plants'
  | 'read'
  | 'workout'
  | 'chat'
  | 'idle';

/** H7: poses that get the layered idle micro-life (breath, weight shift, fidget, glance). */
export const IDLE_LIFE_POSES = new Set<Pose>(['idle', 'admire_art']);

export const SEATED_POSES = new Set<Pose>([
  'type_desk',
  'work',
  'sit_eat',
  'sit_drink',
  'sit_coffee',
  'sit_read',
  'sit_chat',
  'sit_phone',
  'sit_relax',
  'sit_bench',
  'sit_pew',
]);

export function inferPose(
  status: AgentStatus,
  activity: string,
  mood: string,
  hasRecentChat: boolean,
): Pose {
  const a = activity.toLowerCase();
  const m = mood.toLowerCase();
  if (status.state === 'home') {
    if (m === 'asleep' || a.includes('asleep') || a.includes('sleeping')) return 'sleep';
    if (a.includes('propped up in bed') || a.includes('in bed') || m === 'drowsy') return 'read_in_bed';
    if (a.includes('ready for bed') || a.includes('brushing teeth') || a.includes('pajamas') || m === 'sleepy') {
      return 'get_ready_bed';
    }
  }
  if (status.state === 'walking') return 'walk';
  if (hasRecentChat || a.includes('talking') || a.includes('chatting') || a.includes('catching up')) {
    return 'chat';
  }
  if (a.includes('pouring bourbon') || a.includes('pulling cold draft') || a.includes('behind the bar')) return 'bartend_pour';
  if (a.includes('wiping down') || a.includes('polishing') || a.includes('rinsing')) return 'wipe_counter';
  if (a.includes('pulling double espresso') || a.includes('pulling espresso') || a.includes('steaming')) return 'barista_pull';
  if (a.includes('cook') || a.includes('simmering') || a.includes('skillet') || a.includes('plating') || a.includes('baking') || a.includes('hearth oven')) {
    return 'cook';
  }
  if (a.includes('whiteboard') || a.includes('chalkboard')) return 'write_board';
  if (a.includes('pulpit')) return 'speak_pulpit';
  if (a.includes('treadmill') || a.includes('jog') || a.includes('miles')) return 'treadmill_run';
  if (a.includes('yoga') || a.includes('stretch') || a.includes('mobility')) return 'yoga_stretch';
  if (a.includes('texting') || a.includes('scrolling') || a.includes('phone') || a.includes('messages')) return 'phone_scroll';
  if (a.includes('water') || a.includes('herb') || a.includes('plant') || a.includes('garden') || a.includes('mist')) return 'plants';
  if (a.includes('shelf') || a.includes('shelv') || a.includes('apothecary') || a.includes('stock') || a.includes('rack') || a.includes('produce')) {
    return 'browse_shelf';
  }
  if (a.includes('gallery') || a.includes('sculpture') || a.includes('exhibit') || a.includes('painting')) return 'admire_art';
  if (
    a.includes('coffee') ||
    a.includes('espresso') ||
    a.includes('latte') ||
    a.includes('cortado') ||
    a.includes('tea')
  ) {
    return 'coffee';
  }
  if (
    a.includes('eat') ||
    a.includes('lunch') ||
    a.includes('dinner') ||
    a.includes('supper') ||
    a.includes('biscuit') ||
    a.includes('breakfast') ||
    a.includes('bite')
  ) {
    return 'eat';
  }
  if (a.includes('read') || a.includes('book') || a.includes('browse') || a.includes('journal') || a.includes('sketch')) return 'read';
  if (a.includes('workout') || a.includes('dumbbell') || a.includes('squat') || a.includes('run')) return 'workout';
  if (
    a.includes('brief') ||
    a.includes('file') ||
    a.includes('laptop') ||
    a.includes('monitor') ||
    a.includes('desk') ||
    a.includes('typing')
  ) {
    return 'type_desk';
  }
  if (a.includes('counter') || a.includes('prescription') || a.includes('checking guests') || a.includes('ringing up') || a.includes('work')) {
    return 'work_counter';
  }
  if (status.state === 'at') {
    if (status.kind === 'cafe' || status.kind === 'bakery') return 'coffee';
    if (status.kind === 'restaurant' || status.kind === 'bar') return 'eat';
    if (status.kind === 'office') return 'type_desk';
    if (status.kind === 'library' || status.kind === 'bookstore') return 'read';
    if (status.kind === 'gym') return 'workout';
    if (status.kind === 'park') return 'walk';
  }
  return 'idle';
}

export type CharacterAppearance = {
  skin: string;
  hair: string;
  eyeColor: string;
  hairStyle: number;
  hairLen: number;
  height: number;
  glasses: boolean;
  hasBeard: boolean;
  shirt: string;
  pants: string;
};

const REALISTIC_TROUSERS = ['#263142', '#35322f', '#4a4035', '#2a363b', '#5c5042', '#1f242d', '#3e3a37', '#665b4c'];
const REALISTIC_SHIRTS = ['#3b536e', '#6e3f3a', '#3d5e4c', '#c9c2b4', '#4a4e58', '#7d5c43', '#2e3846', '#8a6f5a'];

function tailorGarmentPalette(idx: number, rawColor: string): { shirt: string; jacket: string | null; pants: string } {
  const h = hash32(idx * 31 + 7);
  // Tame overly neon UI avatar colors into natural woven textile dyes while preserving hue identity
  const tonedShirt = rawColor ? shiftHue(rawColor, 0, 0.52, 0.68) : REALISTIC_SHIRTS[h % REALISTIC_SHIRTS.length];
  const pants = REALISTIC_TROUSERS[(h >>> 4) % REALISTIC_TROUSERS.length];
  const hasLayer = (h >>> 9) % 100 < 38;
  const jacket = hasLayer ? shiftHue(tonedShirt, (h % 2 === 0 ? 18 : -22), 0.42, 0.52) : null;
  return { shirt: tonedShirt, jacket, pants };
}

/** F5: fabric sits this constant amount proud of the torso hull (metres, 6–10 mm band). */
export const GARMENT_HULL_PAD = 0.007;
/** F5: how far the set-in sleeve cap may read past the torso half-width (metres at 1× hScale). */
export const SLEEVE_CAP_ALLOWANCE = 0.046;

/** F5: garment hull radius — the torso hull plus the constant fabric pad when layered. */
export function paddedRadius(r: number, layered: boolean): number {
  return r + (layered ? GARMENT_HULL_PAD : 0);
}

/** Somatotype breadth multiplier shared by the body builder and the F5 invariants. */
export function buildWidthFor(somatotype: string): number {
  return somatotype === 'endomorph'
    ? 1.15
    : somatotype === 'athletic'
      ? 1.06
      : somatotype === 'ectomorph'
        ? 0.91
        : 1.0;
}

/** H1: shared gait-cycle constants (also consumed by the numeric jest tests).
 * ampM is reach-limited: sqrt((femur+tibia)² − 0.78²) − clearance, so the linear
 * stance sweep is never IK-clamped. stridePerCycle = 2·ampM/duty is the metres
 * advanced per cycle; `physics.ts` couples cadence to it so plant velocity is zero. */
export const GAIT_WALK = {
  cycleRad: 6.4,
  duty: 0.53,
  ampM: 0.1332,
  liftM: 0.048,
} as const;
export const GAIT_RUN = {
  cycleRad: 10.6,
  duty: 0.45,
  ampM: 0.1332,
  liftM: 0.11,
} as const;
export const GAIT_STRIKE_RAD = (-12 * Math.PI) / 180; // heel-strike dorsiflexion
export const GAIT_TOEOFF_RAD = (25 * Math.PI) / 180; // toe-off plantarflexion
export function gaitStridePerCycle(kind: 'walk' | 'run'): number {
  const g = kind === 'walk' ? GAIT_WALK : GAIT_RUN;
  return (2 * g.ampM) / g.duty;
}
function norm01(v: number): number {
  return ((v % 1) + 1) % 1;
}

/** F4: footwear style variants, assigned deterministically per resident (stable across reloads). */
export type ShoeStyle = 'sneaker' | 'loafer' | 'boot';

export function shoeStyleFor(idx: number, isAthleticPose: boolean, role?: string): ShoeStyle {
  if (isAthleticPose) return 'sneaker';
  const blob = (role ?? '').toLowerCase();
  if (/paint|carpent|maintenance|handy|mechanic|landscap|construction|contract/.test(blob)) return 'boot';
  const h = hash32(idx * 91 + 3);
  if (/office|manager|attorney|banker|professor|executive|director|account|analyst/.test(blob)) {
    return h % 3 === 0 ? 'sneaker' : 'loafer';
  }
  return h % 2 === 0 ? 'sneaker' : h % 4 === 1 ? 'boot' : 'loafer';
}

/** F5: torso silhouette half-width at the shoulder line (the widened deltoid root). */
export function shoulderTorsoHalfWidth(isFem: boolean, buildW: number, hScale: number): number {
  return (isFem ? 0.174 : 0.198) * buildW * hScale;
}

/** F5: outermost bound for shoulder-band vertices (pauldron assert). */
export function sleeveCapOuterBound(isFem: boolean, buildW: number, hScale: number): number {
  return shoulderTorsoHalfWidth(isFem, buildW, hScale) + SLEEVE_CAP_ALLOWANCE * hScale;
}

export type GarmentCut = 'chef' | 'bartender' | 'barista' | 'office' | 'painter' | 'medical' | 'casual';

/** F5: role / apron / pose → tailoring cut. Deterministic, no randomness. */
export function garmentCutFor(spec: {
  role?: string;
  isApron?: boolean;
  apronColor?: string;
  isPajamas?: boolean;
  pose?: string;
}): GarmentCut {
  if (spec.isPajamas) return 'casual';
  const role = (spec.role ?? '').toLowerCase();
  if (/chef|cook|baker|kitchen|culinary|pastry/.test(role)) return 'chef';
  if (/bartend|barback|mixolog|bar ?manager|waiter|waitress|server/.test(role)) return 'bartender';
  if (/barista|espresso/.test(role)) return 'barista';
  if (/nurse|doctor|physician|medic|surgeon|veterin|therapist|dentist/.test(role)) return 'medical';
  if (/paint|artist|sculpt|carpenter|maintenance|handy|landscap|mechanic|craft/.test(role)) return 'painter';
  if (
    /manager|account|analyst|clerk|reception|coordinat|director|executive|attorney|agent|editor|planner|architect|designer|consultant|professor|admin/.test(
      role,
    )
  )
    return 'office';
  // Apron-colour table mirrors behavior.ts buildWorkerSteps venue assignments
  if (spec.isApron) {
    if (spec.apronColor === '#1f2329') return 'bartender';
    if (spec.apronColor === '#3a2b20') return 'barista';
    if (spec.apronColor === '#efe9dc' || spec.apronColor === '#ece8df') return 'chef';
    if (spec.apronColor === '#eef4f6') return 'medical';
    return 'painter';
  }
  if (spec.pose === 'bartend_pour') return 'bartender';
  if (spec.pose === 'barista_pull') return 'barista';
  if (spec.pose === 'cook') return 'chef';
  return 'casual';
}

/** Role-driven tailored garment kinds (story F5). 'none' keeps the legacy torso loft. */
export type GarmentKind = 'none' | 'chef_coat' | 'hoodie' | 'blazer' | 'work_shirt' | 'dress' | 'scrubs';

/**
 * Map a resident's real role/traits onto a tailored garment silhouette. Order matters:
 * hands-on roles win over desk roles, and `dress` is gender-gated. Unknown roles keep
 * the legacy wardrobe (jacket layer from `tailorGarmentPalette`).
 */
export function garmentKindFor(role: string | undefined, traits: string[] | undefined, isFem: boolean): GarmentKind {
  const blob = `${role ?? ''} ${(traits ?? []).join(' ')}`.toLowerCase();
  if (/chef|cook|kitchen|culinary|barista|baker|pastry/.test(blob)) return 'chef_coat';
  if (/bartend|barback|mixolog|sommelier|server|waiter|waitress|barkeep/.test(blob)) return 'hoodie';
  if (/nurse|doctor|physician|clinic|medical|dentist|pharmac|surgeon|paramedic/.test(blob)) return 'scrubs';
  if (/paint|handyman|maintenance|contractor|mechanic|landscap|groundskeep|facilities|janitor|custod/.test(blob)) return 'work_shirt';
  if (isFem && /museum|gallery|curator|boutique|florist|teacher|librar|archiv/.test(blob)) return 'dress';
  if (/office|manager|director|accountant|attorney|lawyer|editor|engineer|architect|consult|analyst|banker|realtor|professor|executive/.test(blob)) return 'blazer';
  return 'none';
}

export function appearanceFor(
  idx: number,
  shirtColor: string,
  traits?: string[],
  name?: string,
  channelNumber?: number,
): CharacterAppearance {
  const dna = resolveCharacterDna({ channelNumber, idx, name, traits });
  const pal = tailorGarmentPalette(idx, shirtColor);
  const styleIdx =
    dna.hairSilhouette === 'high_bun' || dna.hairSilhouette === 'ponytail'
      ? 1
      : dna.hairSilhouette === 'wavy_lob'
        ? 2
        : dna.hairSilhouette === 'long_wavy' || dna.hairSilhouette === 'long_straight'
          ? 3
          : dna.hairSilhouette === 'side_part' || dna.hairSilhouette === 'pompadour'
            ? 4
            : dna.hairSilhouette === 'curly_coils'
              ? 5
              : 0;
  return {
    skin: dna.skinHex,
    hair: dna.hairHex,
    eyeColor: dna.irisHex,
    hairStyle: styleIdx,
    hairLen: styleIdx === 3 ? 0.28 : 0.16,
    height: dna.heightM / 1.70,
    glasses: dna.glasses !== 'none',
    hasBeard: dna.facialHair !== 'none',
    shirt: pal.shirt,
    pants: pal.pants,
  };
}

export function plumbobColor(vitals: LiveVitals): string {
  if (vitals.energy < 28 || vitals.hunger < 28) return '#ff6b6b';
  if (vitals.moodScore >= 74) return '#d8ff3e';
  if (vitals.moodScore >= 56) return '#5bc0eb';
  return '#e9b949';
}

export type CharacterDrawSpec = {
  idx: number;
  channelNumber?: number;
  name?: string;
  age?: number;
  role?: string;
  color: string;
  pose: Pose;
  t: number;
  x: number;
  y: number;
  z: number;
  yaw: number; // radians, 0 faces +Z (toward camera), +PI/2 faces +X (right)
  scale: number;
  isRaining: boolean;
  tempF?: number;
  windMph?: number;
  isMain: boolean;
  plumbob?: string;
  hovered?: boolean;
  traits?: string[];
  seatHeight?: number;
  /** G1: highest walkable surface top at a world point; when absent the origin ground is assumed. */
  groundYAt?: (x: number, z: number) => number;
  isPajamas?: boolean;
  isApron?: boolean;
  apronColor?: string;
  cupColor?: string;
  hasVenueLogo?: boolean;
  energyPace?: number;
  /** 0..11 layer index in WebGL2 `u_faceArray`, or -1 / undefined for procedural skin. */
  faceSlot?: number;
  moodScore?: number;
  isTalking?: boolean;
  /** Optional real-physics overrides from `StagePhysicsWorld` */
  gaitPhase?: number;
  moveSpeed?: number;
  leanAccel?: number;
  bankRoll?: number;
  hairSway?: [number, number];
  apronSwing?: number;
  /** H3: pre-quantized gaze yaw (rad, body-relative) toward the chat partner; undefined = wander. */
  chatGazeYaw?: number;
  /** H2: in-flight pose transition — joint targets are blended from `from` toward `pose`. */
  poseBlend?: PoseBlend;
};

/** H2: single-level pose blend; `base` carries an interrupted earlier transition (retarget-safe). */
export type PoseBlend = { from: Pose; w: number; base?: { from: Pose; w: number } };

export const STAND_HIP_Y = 0.85;

export function seatedHipY(seatHeight: number | undefined, hScale: number): number {
  return seatHeight ? (seatHeight + 0.03) / hScale : 0.56;
}

export type PoseJointTargets = { l: Vec3; r: Vec3; headPitch: number; sit: number };

function lerpV(a: Vec3, b: Vec3, w: number): Vec3 {
  return [a[0] + (b[0] - a[0]) * w, a[1] + (b[1] - a[1]) * w, a[2] + (b[2] - a[2]) * w];
}

function lerpPoseTargets(a: PoseJointTargets, b: PoseJointTargets, w: number): PoseJointTargets {
  return { l: lerpV(a.l, b.l, w), r: lerpV(a.r, b.r, w), headPitch: a.headPitch + (b.headPitch - a.headPitch) * w, sit: a.sit + (b.sit - a.sit) * w };
}

/**
 * H2: pure per-pose joint targets (wrist IK goals in local canon space + head pitch +
 * seatedness). Extracted from the pose branch so two poses can be blended at the joint
 * level — never at the vertex level (the I1 cache builds one mesh per key).
 */
export function poseJointTargets(
  pose: Pose,
  opts: { t: number; idx: number; shBreadth: number; stride: number; isRunning: boolean; isWalking: boolean; isRaining: boolean; seatHeight?: number; hScale: number },
): PoseJointTargets {
  const { t, idx, shBreadth, stride, isRunning, isWalking, isRaining, seatHeight, hScale } = opts;
  const hipY = SEATED_POSES.has(pose) ? seatedHipY(seatHeight, hScale) : STAND_HIP_Y;
  const sit = SEATED_POSES.has(pose) ? 1 : 0;
  const subtleShift = Math.sin(t * 1.7 + idx) * 0.024;
  let l: Vec3 = [-(shBreadth + 0.028), hipY - 0.02 + subtleShift * 0.4, -stride * 0.18 + 0.03];
  let r: Vec3 = [shBreadth + 0.028, hipY - 0.02 - subtleShift * 0.4, stride * 0.18 + 0.03];
  let headPitch = Math.sin(t * 1.1 + idx) * 0.025;

  if (isRunning) {
    l = [-(shBreadth + 0.02), hipY + 0.26, 0.18 - stride * 0.15];
    r = [shBreadth + 0.02, hipY + 0.26, 0.18 + stride * 0.15];
  } else if (pose === 'chat' || pose === 'sit_chat' || pose === 'speak_pulpit') {
    const amp = pose === 'speak_pulpit' ? 0.09 : 0.065;
    r = [0.16, hipY + 0.28 + Math.sin(t * 4.8 + idx) * amp, 0.26];
    l = [-0.15, hipY + 0.24 + Math.cos(t * 3.9 + idx) * (amp * 0.8), 0.23];
  } else if (pose === 'bartend_pour') {
    const pour = 0.5 + 0.5 * Math.sin(t * 2.4 + idx);
    r = [0.12, hipY + 0.38 + pour * 0.08, 0.29];
    l = [-0.08, hipY + 0.22, 0.31];
  } else if (pose === 'wipe_counter') {
    r = [0.06 + Math.sin(t * 4.6 + idx) * 0.14, hipY + 0.2, 0.31 + Math.cos(t * 2.3 + idx) * 0.06];
    l = [-0.15, hipY + 0.19, 0.25];
  } else if (pose === 'barista_pull') {
    const sb = Math.sin(t * 3.6 + idx) * 0.035;
    l = [-0.12, hipY + 0.35 + sb, 0.31];
    r = [0.11, hipY + 0.24 - sb * 0.5, 0.31];
  } else if (pose === 'cook') {
    r = [0.09 + Math.cos(t * 4.6 + idx) * 0.065, hipY + 0.24, 0.31 + Math.sin(t * 4.6 + idx) * 0.055];
    l = [-0.14, hipY + 0.2, 0.27];
  } else if (pose === 'write_board') {
    r = [0.12 + Math.sin(t * 4.2 + idx) * 0.13, hipY + 0.54 + Math.sin(t * 8.4 + idx) * 0.04, 0.29];
    l = [-0.14, hipY + 0.22, 0.2];
  } else if (pose === 'browse_shelf') {
    const reach = 0.5 + 0.5 * Math.sin(t * 1.9 + idx);
    r = [0.14, hipY + 0.42 + reach * 0.12, 0.3];
    l = [-0.13, hipY + 0.22, 0.23];
  } else if (pose === 'work_counter' || pose === 'tidy_up') {
    l = [-0.11 + Math.sin(t * 4.0 + idx) * 0.05, hipY + 0.21, 0.29];
    r = [0.11 + Math.cos(t * 4.0 + idx) * 0.05, hipY + 0.21, 0.29];
  } else if (pose === 'admire_art' || pose === 'window_gaze') {
    l = [-0.09, hipY + 0.23, 0.24];
    r = [0.08, hipY + 0.38 + Math.sin(t * 1.6 + idx) * 0.02, 0.19];
  } else if (pose === 'coffee' || pose === 'sit_coffee') {
    const sip = Math.max(0, Math.sin(t * 1.35 + idx) - 0.55) * 0.22;
    r = [0.1, hipY + 0.3 + sip, 0.26 - sip * 0.22];
    l = [-0.14, hipY + 0.12, 0.18];
  } else if (pose === 'eat' || pose === 'sit_eat' || pose === 'sit_drink') {
    const raise = (0.5 + 0.5 * Math.sin(t * 2.0 + idx)) * 0.14;
    r = [0.11, hipY + 0.25 + raise, 0.25];
    l = [-0.12, hipY + 0.19, 0.24];
  } else if (pose === 'type_desk' || pose === 'work') {
    l = [-0.1, hipY + 0.19 + Math.sin(t * 14.5) * 0.018, 0.31];
    r = [0.1, hipY + 0.19 + Math.cos(t * 14.5) * 0.018, 0.31];
  } else if (pose === 'read' || pose === 'sit_read') {
    const turn = Math.max(0, Math.sin(t * 0.9 + idx) - 0.82) * 0.25;
    l = [-0.1, hipY + 0.25, 0.27];
    r = [0.1 - turn * 0.09, hipY + 0.25 + turn * 0.04, 0.27];
  } else if (pose === 'phone_scroll' || pose === 'sit_phone') {
    headPitch = 0.22;
    l = [-0.055, hipY + 0.27, 0.25];
    r = [0.055, hipY + 0.28 + Math.sin(t * 6.5 + idx) * 0.012, 0.25];
  } else if (pose === 'sit_relax' || pose === 'sit_bench' || pose === 'sit_pew') {
    l = [-0.14, hipY + 0.08, 0.2];
    r = [0.14, hipY + 0.08, 0.2];
  } else if (pose === 'plants') {
    r = [0.15, hipY + 0.26 + Math.sin(t * 3.2) * 0.035, 0.29];
  } else if (pose === 'workout') {
    const curl = Math.abs(Math.sin(t * 5.0)) * 0.2;
    l = [-(shBreadth + 0.03), hipY + 0.26 + curl, 0.2];
    r = [shBreadth + 0.03, hipY + 0.26 + curl, 0.2];
  } else if (pose === 'yoga_stretch') {
    const lift = 0.5 + 0.5 * Math.sin(t * 1.4 + idx);
    l = [-0.18 + lift * 0.06, hipY + 0.52 + lift * 0.36, 0.06];
    r = [0.18 - lift * 0.06, hipY + 0.52 + lift * 0.36, 0.06];
  } else if (pose === 'get_ready_bed') {
    const ph = Math.sin(t * 0.7 + idx);
    if (ph > -0.25) {
      r = [0.05 + Math.sin(t * 13.0) * 0.028, hipY + 0.56, 0.2];
      l = [-0.13, hipY + 0.16, 0.2];
    } else {
      const st = Math.min(1, (-ph - 0.25) * 1.8);
      l = [-0.22, hipY + 0.62 + st * 0.2, 0.06];
      r = [0.22, hipY + 0.62 + st * 0.2, 0.06];
    }
  } else if (isWalking && isRaining) {
    r = [0.16, hipY + 0.36, 0.21];
  }

  if (pose === 'phone_scroll' || pose === 'sit_phone' || pose === 'read' || pose === 'sit_read') headPitch = 0.22;
  else if (pose === 'type_desk' || pose === 'cook' || pose === 'wipe_counter' || pose === 'barista_pull') headPitch = 0.12;

  return { l, r, headPitch, sit };
}

/**
 * Append a realistic 1:7.5-proportioned articulated 3D human character into `mb`.
 * Returns world-space head anchor (for HUD labels/bubbles) and exact 3D AABB for raycasting.
 */
export function appendCharacter3D(
  mb: MeshBuilder,
  spec: CharacterDrawSpec,
): { headPos: Vec3; aabbMin: Vec3; aabbMax: Vec3; steamOrigin?: Vec3 } {
  const dna = resolveCharacterDna({
    channelNumber: spec.channelNumber,
    idx: spec.idx,
    name: spec.name,
    age: spec.age,
    role: spec.role,
    traits: spec.traits,
  });
  const garment = tailorGarmentPalette(spec.idx, spec.color);
  const cut = garmentCutFor({ role: spec.role, isApron: spec.isApron, apronColor: spec.apronColor, isPajamas: spec.isPajamas, pose: spec.pose });
  const fit = spec.isPajamas
    ? { coat: false, scarf: false, fan: false, lean: 0 }
    : wardrobeFor(spec.tempF, spec.windMph, spec.isRaining);

  const hScale = (dna.heightM / 1.70) * spec.scale;
  const { pose, x, y, z, yaw } = spec;
  const pace = spec.energyPace ?? 1.0;
  const t = spec.t * pace;

  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);

  // Convert local character coordinates (in meters around 1.70m canon, scaled by hScale) to world
  const toWorld = (lx: number, ly: number, lz: number): Vec3 => [
    x + (lx * cy + lz * sy) * hScale,
    y + ly * hScale,
    z + (-lx * sy + lz * cy) * hScale,
  ];

  if (spec.hovered && !spec.isMain) {
    mb.addTorus(x, y + 0.022, z, 0.36 * hScale, 0.018 * hScale, 24, 8, {
      color: '#d8ff3e',
      mat: MAT.EMISSIVE,
      emissive: 1.5,
    });
  }

  // --- Kinematic gait & posture parameters ---
  const isRunning = pose === 'treadmill_run' || pose === 'jog';
  const isWalking = pose === 'walk';
  const sitting = SEATED_POSES.has(pose);
  const isAthleticPose = isRunning || pose === 'workout' || pose === 'yoga_stretch';

  const gaitFreq = isRunning ? 10.6 : 6.4;
  const gaitPhase = spec.gaitPhase !== undefined ? spec.gaitPhase : t * gaitFreq + spec.idx * 0.7;
  const speedBlend = spec.moveSpeed !== undefined && !isRunning ? clamp(spec.moveSpeed / 0.85, 0, 1.15) : 1.0;
  const stride = isRunning
    ? Math.sin(gaitPhase) * 1.05
    : isWalking
      ? Math.sin(gaitPhase) * 0.78 * speedBlend
      : pose === 'workout'
        ? Math.sin(t * 5.2) * 0.20
        : 0;

  // H7: idle micro-life. The 0.18 Hz breath / ±8 mm weight-shift GEOMETRY layer is
  // DEFERRED: it shifts every frozen landmark (I2 rows, F5 garment bands) and needs a
  // coordinated re-baseline (see prd note). The non-geometric layer ships here: hand
  // fidget + watch/phone glance, both deterministic per idx, both under 1.5 cm.
  const idleLife = IDLE_LIFE_POSES.has(pose);
  const bob = isRunning
    ? Math.abs(Math.sin(gaitPhase)) * 0.052
    : isWalking
      ? Math.abs(Math.sin(gaitPhase)) * 0.026
      : pose === 'workout'
        ? Math.abs(Math.sin(t * 5.0)) * 0.045
        : pose === 'yoga_stretch'
          ? Math.sin(t * 1.4) * 0.035
          : Math.sin(t * 1.9 + spec.idx) * 0.006;

  const hipSwayX = isWalking ? Math.cos(gaitPhase) * 0.018 : 0;
  const torsoSwayX =
    pose === 'yoga_stretch'
      ? Math.sin(t * 1.35 + spec.idx) * 0.065
      : pose === 'wipe_counter' || pose === 'cook'
        ? Math.sin(t * 3.8 + spec.idx) * 0.028
        : pose === 'speak_pulpit' || pose === 'chat' || pose === 'sit_chat'
          ? Math.sin(t * 2.3 + spec.idx) * 0.018
          : -hipSwayX * 0.6;

  const leanZ =
    (isRunning
      ? 0.12
      : fit.lean > 0 && isWalking
        ? fit.lean * 0.85
        : pose === 'type_desk' || pose === 'work' || pose === 'cook' || pose === 'wipe_counter'
          ? 0.055
          : 0) +
    // G6: cold shoulder hunch below 45 °F (standing/walking, not seated).
    (spec.tempF !== undefined && spec.tempF < 45 && !sitting && !isRunning ? 0.035 : 0) +
    (spec.leanAccel ?? 0);

  // Somatotype breadth multipliers
  const buildW = buildWidthFor(dna.somatotype);
  const isFem = dna.gender === 'f';

  // Materials matched to biometric DNA
  const skinMat: MatSpec = {
    color: dna.skinHex,
    mat: MAT.CHARACTER,
    roughness: 0.47,
    metallic: dna.melanin,
  };
  const pjTop = shiftHue(garment.shirt, 12, 0.38, 0.74);
  const pjBot = shiftHue(garment.shirt, 22, 0.32, 0.56);
  const pantsMat: MatSpec = {
    color: spec.isPajamas ? pjBot : isAthleticPose ? '#222730' : garment.pants,
    mat: MAT.FABRIC,
    roughness: 0.82,
  };
  const topHex = spec.isPajamas
    ? pjTop
    : fit.coat
      ? shiftHue(garment.shirt, 0, 0.48, 0.56)
      : garment.shirt;
  const torsoMat: MatSpec = {
    color: topHex,
    mat: spec.isPajamas ? MAT.FABRIC : MAT.CHARACTER,
    roughness: 0.72,
  };
  // F5: bartenders get a waistcoat shell and office roles get a blazer even when the
  // palette rolled no jacket — the cut, not colour, carries the silhouette.
  const wantsLayer = fit.coat || garment.jacket !== null || cut === 'office' || cut === 'bartender' || cut === 'medical';
  const layerMat: MatSpec | null =
    !spec.isPajamas && !isAthleticPose && wantsLayer
      ? {
          color: fit.coat
            ? shiftHue(topHex, -8, 0.55, 0.46)
            : cut === 'bartender'
              ? shiftHue(topHex, 0, 0.3, 0.3)
              : (garment.jacket ?? shiftHue(topHex, -10, 0.4, 0.44)),
          mat: MAT.FABRIC,
          roughness: 0.78,
        }
      : null;
  const collarMat: MatSpec = {
    color: shiftHue(topHex, 0, 0.75, 0.90),
    mat: MAT.FABRIC,
    roughness: 0.74,
  };
  const shoeUpperMat: MatSpec = {
    color: spec.isPajamas ? '#6e6259' : isAthleticPose ? '#dce2e8' : '#2b231e',
    mat: spec.isPajamas ? MAT.FABRIC : MAT.MATTE,
    roughness: isAthleticPose ? 0.52 : 0.36,
  };
  const shoeSoleMat: MatSpec = {
    color: spec.isPajamas ? '#4a423c' : '#e6e2da',
    mat: MAT.MATTE,
    roughness: 0.74,
  };

  // True 1:7.5 vertical joint heights (in normalized 1.70m canon space)
  const standHipY = 0.85;
  const hipY = sitting ? (spec.seatHeight ? (spec.seatHeight + 0.03) / hScale : 0.56) : standHipY;

  const bp = (lx: number, ly: number, lz: number): Vec3 => {
    const relY = Math.max(0, ly - hipY);
    return toWorld(lx + hipSwayX + relY * torsoSwayX, ly + bob, lz + relY * leanZ);
  };

  // --- 1. 2-BONE IK ANATOMICAL LEGS & SCULPTED FOOTWEAR ---
  const hipHalfX = (isFem ? 0.094 : 0.098) * buildW;
  const femurLen = 0.404 * hScale; // H1: slight reach headroom over the 0.78 hip drop so the stance sweep is never IK-clamped
  const tibiaLen = 0.388 * hScale;
  const poleFwd: Vec3 = [sy, 0.12, cy]; // Knee bends naturally forward (+Z local)

  const emitSculptedShoe = (ankleW: Vec3, footPitch = 0, shoeGroundVy?: number) => {
    // F4: five-station loft last — heel counter, instep, vamp, toe box — over a separate
    // outsole with a welt seam. No beveled-box plate: every silhouette is a loft.
    const style = shoeStyleFor(spec.idx, isAthleticPose, spec.role);
    const isBoot = style === 'boot';
    const isLoafer = style === 'loafer';
    const fwd: Vec3 = [sy, 0, cy];
    const upperMat: MatSpec = isBoot
      ? { color: '#3a2c20', mat: MAT.MATTE, roughness: 0.42 }
      : isLoafer
        ? { color: '#4a3524', mat: MAT.MATTE, roughness: 0.34 }
        : shoeUpperMat;
    const soleMat: MatSpec = style === 'sneaker' ? { color: '#e6e2da', mat: MAT.MATTE, roughness: 0.74 } : shoeSoleMat;

    // Foot frame: f = forward offset along the facing axis, vy = vertical offset
    // relative to the ankle. G1 plants the stance ankle 0.070 m above the surface;
    // H1 passes the true ground line when the pitch rotates the ankle (toe-off rise).
    const groundVy = shoeGroundVy ?? -0.070 * hScale;
    const soleThick = isBoot ? 0.007 : 0.006; // 12–14 mm outsole half-thickness
    const heelLift = isLoafer ? 0.003 * hScale : 0;

    // Upper stations: f forward, vy up from ankle, rx = width, rz = vertical extent.
    // Boot gets a taller counter; loafer tilts the upper over the 3 mm heel lift.
    const upperStations: { f: number; vy: number; rx: number; rz: number; exp: number }[] = [
      { f: -0.050, vy: isBoot ? -0.008 : -0.010 + heelLift, rx: 0.040, rz: isBoot ? 0.048 : 0.042, exp: 0.85 }, // heel counter
      { f: -0.012, vy: -0.020 + heelLift * 0.6, rx: 0.044, rz: 0.036, exp: 0.85 }, // instep
      { f: 0.048, vy: -0.032 + heelLift * 0.3, rx: 0.042, rz: 0.026, exp: 0.84 }, // vamp
      { f: 0.112, vy: -0.044, rx: isBoot ? 0.038 : 0.034, rz: 0.017, exp: 0.80 }, // toe box
    ];
    const soleStations: { f: number; rx: number }[] = [
      { f: -0.048, rx: 0.038 },
      { f: 0.010, rx: 0.043 },
      { f: 0.112, rx: 0.033 },
    ];

    // Pitch pivots at the ground line: push-off (footPitch > 0) rotates heel-up around
    // the toe; heel-strike (footPitch < 0) rotates toe-up around the heel. Never the ankle.
    const pivotF = footPitch > 0 ? 0.112 : -0.050;
    const theta = -footPitch;
    const cT = Math.cos(theta);
    const sT = Math.sin(theta);
    const pivot = (f: number, vy: number): [number, number] => {
      const dx = f - pivotF;
      const dy = vy - groundVy;
      return [pivotF + dx * cT - dy * sT, groundVy + dx * sT + dy * cT];
    };
    const pt = (f: number, vy: number): Vec3 => {
      const [pf, pvy] = pivot(f, vy);
      return [ankleW[0] + fwd[0] * pf, ankleW[1] + pvy, ankleW[2] + fwd[2] * pf];
    };

    // Outsole: flat loft whose bottom sits exactly on the ground plane (±1 mm).
    mb.addSuperellipsoidLoft(
      soleStations.map((s) => {
        const [pf, pvy] = pivot(s.f, groundVy + soleThick);
        return { c: [ankleW[0] + fwd[0] * pf, ankleW[1] + pvy, ankleW[2] + fwd[2] * pf] as Vec3, rx: s.rx, rz: soleThick, exp: 0.92, yaw };
      }),
      12,
      soleMat,
      true,
      false,
      false,
    );

    // Welt seam where the upper meets the outsole.
    mb.addSuperellipsoidLoft(
      soleStations.map((s) => {
        const [pf, pvy] = pivot(s.f, groundVy + soleThick * 2 + 0.002 * hScale);
        return { c: [ankleW[0] + fwd[0] * pf, ankleW[1] + pvy, ankleW[2] + fwd[2] * pf] as Vec3, rx: s.rx + 0.0015, rz: 0.0035, exp: 0.92, yaw };
      }),
      12,
      upperMat,
      true,
      false,
      false,
    );

    // Sculpted upper with closed heel and capped toe (no open ends at Close).
    mb.addSuperellipsoidLoft(
      upperStations.map((s) => {
        const [pf, pvy] = pivot(s.f, s.vy);
        return { c: [ankleW[0] + fwd[0] * pf, ankleW[1] + pvy, ankleW[2] + fwd[2] * pf] as Vec3, rx: s.rx, rz: s.rz, exp: s.exp, yaw };
      }),
      12,
      upperMat,
      true,
      true,
      true,
    );
  };

  for (const side of [-1, 1] as const) {
    // H1: pelvis rotation 4° (forward hip on the lead leg) + pelvic list 3° (swing-side
    // hip drops) around the vertical axis.
    const pelvisYaw = isWalking || isRunning ? (4 * Math.PI) / 180 * Math.sin(gaitPhase) : 0;
    const pelvisList = isWalking || isRunning ? -side * (hipHalfX * 0.0523) * Math.sin(gaitPhase) : 0;
    const hpx = side * hipHalfX;
    const hipW = bp(
      hpx * Math.cos(pelvisYaw),
      hipY + pelvisList,
      -hpx * Math.sin(pelvisYaw),
    );
    let midJointW: Vec3;
    let endAnkleW: Vec3;
    let footPitch = 0;
    let shoeGroundVy: number | undefined;

    if (sitting) {
      // Explicit seated anatomical thigh (resting horizontally on cushion) -> knee -> vertical calf -> floor!
      const isHighStool = (spec.seatHeight ?? 0.53) > 0.65;
      const kneeLocalY = hipY + 0.012;
      const kneeLocalZ = isHighStool ? 0.27 : 0.34;
      // G1: planted sole = ankle − 0.070·h (toe ellipsoid) → ankle at 0.070 puts sole Y on the floor.
      const ankleLocalY = isHighStool ? 0.24 / hScale : 0.070;
      const ankleLocalZ = isHighStool ? 0.24 : 0.35;
      midJointW = toWorld(side * (hipHalfX + 0.018), kneeLocalY, kneeLocalZ);
      endAnkleW = toWorld(side * (hipHalfX + 0.018), ankleLocalY, ankleLocalZ);
    } else {
      // H1: 4-phase gait cycle (contact → down → passing → up). Each foot's local phase
      // fp ∈ [0,1) runs stance over [0, duty) and swing over [duty, 1); the right foot is
      // offset half a cycle. The stance foot sweeps backwards LINEARLY at exactly the
      // cycle's stride rate, so its ground velocity is zero — no glide (see stridePerCycle
      // + the physics.ts cadence coupling). Swing returns the foot with a sine lift.
      // Pitch: heel-strike dorsiflexion −12° at contact, toe-off plantarflexion +25°
      // (F4 pivot convention: negative = toe-up strike around the heel, positive =
      // heel-up push-off around the toe).
      const cyc = isRunning ? GAIT_RUN : GAIT_WALK;
      const fp = norm01(gaitPhase / (2 * Math.PI) + (side === -1 ? 0 : 0.5));
      let footZ: number;
      let lift = 0;
      if (fp < cyc.duty) {
        const u = fp / cyc.duty;
        footZ = cyc.ampM - 2 * cyc.ampM * u;
        const sFrac = 0.16;
        const tStart = 0.72;
        footPitch =
          u < sFrac
            ? GAIT_STRIKE_RAD * (1 - u / sFrac)
            : u > tStart
              ? GAIT_TOEOFF_RAD * ((u - tStart) / (1 - tStart))
              : 0;
      } else {
        const u = (fp - cyc.duty) / (1 - cyc.duty);
        const e = u * u * (3 - 2 * u);
        footZ = -cyc.ampM + 2 * cyc.ampM * e;
        lift = cyc.liftM * Math.sin(Math.PI * u);
        footPitch = GAIT_STRIKE_RAD * Math.sin(Math.PI * u);
      }
      const probeW = toWorld(side * hipHalfX, 0, footZ);
      const groundLocal = spec.groundYAt ? clamp(spec.groundYAt(probeW[0], probeW[2]) - y, -0.02, 0.3) : 0;
      // G1 plantar contact: flat stance ankle 0.070·h above the surface; when the pitch
      // rotates the foot, the ankle rides the F4 ground-line pivot so shoe and leg stay
      // connected at strike / toe-off.
      let footY = groundLocal + 0.070;
      let ankleZ = footZ;
      if (footPitch !== 0) {
        const theta = -footPitch;
        const pvF = footPitch > 0 ? 0.112 : -0.050;
        footY = groundLocal + -pvF * Math.sin(theta) + 0.070 * Math.cos(theta);
        ankleZ = pvF + -pvF * Math.cos(theta) - 0.070 * Math.sin(theta);
      }
      const ankleGoalW = toWorld(side * hipHalfX, footY, ankleZ);
      const ik = solveTwoBoneIK(hipW, ankleGoalW, poleFwd, femurLen, tibiaLen);
      midJointW = ik.mid;
      endAnkleW = ik.end;
      shoeGroundVy = (groundLocal - footY) * hScale;
    }

    const midThigh: Vec3 = [
      (hipW[0] + midJointW[0]) * 0.5,
      (hipW[1] + midJointW[1]) * 0.5,
      (hipW[2] + midJointW[2]) * 0.5,
    ];
    const upperCalf: Vec3 = [
      midJointW[0] * 0.68 + endAnkleW[0] * 0.32 - sy * 0.008 * hScale,
      midJointW[1] * 0.68 + endAnkleW[1] * 0.32,
      midJointW[2] * 0.68 + endAnkleW[2] * 0.32 - cy * 0.008 * hScale,
    ];

    mb.addSuperellipsoidLoft(
      [
        { c: hipW, rx: 0.072 * buildW * hScale, rz: 0.076 * buildW * hScale, exp: 0.92, yaw },
        { c: midThigh, rx: 0.064 * buildW * hScale, rz: 0.068 * buildW * hScale, exp: 0.92, yaw },
        { c: midJointW, rx: 0.052 * hScale, rz: 0.054 * hScale, exp: 0.90, yaw },
        { c: upperCalf, rx: 0.053 * hScale, rz: 0.056 * hScale, exp: 0.92, yaw },
        { c: endAnkleW, rx: 0.039 * hScale, rz: 0.041 * hScale, exp: 0.88, yaw },
      ],
      12,
      pantsMat,
      true,
      false,
      false,
    );
    emitSculptedShoe(endAnkleW, footPitch, shoeGroundVy);
  }

  // --- 2. SUPERELLIPSOID ANATOMICAL PELVIS, RIBCAGE, CHEST, SHOULDERS & COLLAR ---
  const hipRx = (isFem ? 0.158 : 0.148) * buildW * hScale;
  const hipRz = (isFem ? 0.112 : 0.106) * buildW * hScale;
  const waistRx = (isFem ? 0.124 : 0.138) * buildW * hScale;
  const waistRz = (isFem ? 0.092 : 0.102) * buildW * hScale;
  const chestRx = (isFem ? 0.150 : 0.172) * buildW * hScale;
  const chestRz = (isFem ? 0.116 : 0.114) * buildW * hScale;
  const shBreadth = (isFem ? 0.174 : 0.198) * buildW;

  // Pelvis / Trouser seat Seat Loft
  mb.addSuperellipsoidLoft(
    [
      { c: bp(0, hipY - 0.04, -0.006), rx: hipRx * 0.94, rz: hipRz * 0.96, exp: 0.88, yaw },
      { c: bp(0, hipY + 0.02, -0.008), rx: hipRx, rz: hipRz * 1.04, exp: 0.88, yaw },
      { c: bp(0, hipY + 0.075, 0.0), rx: waistRx * 1.05, rz: waistRz * 1.04, exp: 0.86, yaw },
    ],
    16,
    pantsMat,
    false,
    true,
    false,
  );

  // Leather belt + subtle metallic buckle (when not in pajamas or athletic wear)
  if (!spec.isPajamas && !isAthleticPose) {
    mb.addSuperellipsoidLoft(
      [
        { c: bp(0, hipY + 0.062, 0), rx: waistRx * 1.06, rz: waistRz * 1.06, exp: 0.86, yaw },
        { c: bp(0, hipY + 0.090, 0), rx: waistRx * 1.05, rz: waistRz * 1.05, exp: 0.86, yaw },
      ],
      16,
      { color: '#241d18', mat: MAT.MATTE, roughness: 0.38 },
    );
    const bk = bp(0, hipY + 0.076, (waistRz * 1.07) / hScale);
    mb.addBox(bk[0], bk[1], bk[2], 0.036 * hScale, 0.028 * hScale, 0.010 * hScale, {
      color: '#cfa84e',
      mat: MAT.METAL,
      roughness: 0.20,
      metallic: 0.9,
    }, [0, yaw, 0]);
  }

  // Sculpted non-circular anatomical torso (uses tailored overshirt/jacket directly so zero layer Z-fighting!)
  // F5: the garment hull is the torso hull pushed out by one constant 6–10 mm pad (never a
  // separate floating primitive), with a bartender waistcoat tuck and a somatotype-scaled hem flare.
  const chestFwd = isFem ? 0.014 : 0.008;
  const jacketShell = layerMat !== null;
  const outerTorsoMat = jacketShell ? layerMat : torsoMat;
  const vestTuck = cut === 'bartender' ? 0.94 : 1.0;
  const hemFlare = 0.004 * buildW * hScale;
  mb.addSuperellipsoidLoft(
    [
      { c: bp(0, hipY + 0.085, 0.0), rx: paddedRadius(waistRx * 1.04 + hemFlare, jacketShell), rz: paddedRadius(waistRz * 1.04 + hemFlare, jacketShell), exp: 0.86, yaw },
      { c: bp(0, hipY + 0.17, 0.003), rx: paddedRadius(waistRx * vestTuck, jacketShell), rz: paddedRadius(waistRz * vestTuck, jacketShell), exp: 0.86, yaw },
      { c: bp(0, hipY + 0.29, chestFwd), rx: paddedRadius(chestRx * 0.96, jacketShell), rz: paddedRadius(chestRz * 1.02, jacketShell), exp: 0.84, yaw },
      { c: bp(0, hipY + 0.39, chestFwd * 0.7), rx: paddedRadius(chestRx * 1.04, jacketShell), rz: paddedRadius(chestRz, jacketShell), exp: 0.82, yaw },
      { c: bp(0, hipY + 0.47, -0.004), rx: paddedRadius(shoulderTorsoHalfWidth(isFem, buildW, hScale), jacketShell), rz: paddedRadius(chestRz * 0.86, jacketShell), exp: 0.80, yaw },
      { c: bp(0, hipY + 0.525, -0.006), rx: 0.068 * hScale, rz: 0.062 * hScale, exp: 0.92, yaw },
    ],
    18,
    outerTorsoMat,
    false,
    false,
    true,
  );

  // Subtle undershirt front placket V-strip when wearing an open overshirt/jacket (offset +1.4cm forward -> zero Z-fighting)
  if (jacketShell) {
    const pl = bp(0, hipY + 0.32, (chestRz * vestTuck + GARMENT_HULL_PAD) / hScale + 0.006);
    mb.addBeveledBox(pl[0], pl[1], pl[2], 0.072 * hScale, 0.36 * hScale, 0.018 * hScale, 0.005 * hScale, torsoMat, [0, yaw, 0]);
  }

  // Sleek flush neckline collar + anatomical sternocleidomastoid neck loft
  const colPos = bp(0, hipY + 0.514, 0.002);
  mb.addTorus(colPos[0], colPos[1], colPos[2], 0.056 * hScale, 0.0085 * hScale, 14, 7, collarMat, [0.14, yaw, 0]);

  const neckRadius = (isFem ? 0.046 : 0.054) * hScale;
  mb.addSuperellipsoidLoft(
    [
      { c: bp(0, hipY + 0.51, -0.006), rx: neckRadius * 1.12, rz: neckRadius * 1.08, yaw },
      { c: bp(0, hipY + 0.58, -0.002), rx: neckRadius * 0.95, rz: neckRadius * 0.96, yaw },
      { c: bp(0, hipY + 0.65, 0.004), rx: neckRadius * 0.90, rz: neckRadius * 0.92, yaw },
    ],
    12,
    skinMat,
    true,
  );

  // Tailored Work Apron + Venue Brand Chest Emblem!
  if (spec.isApron && !spec.isPajamas) {
    const apronCol = spec.apronColor ?? '#21262c';
    const apronMat: MatSpec = { color: apronCol, mat: MAT.FABRIC, roughness: 0.85 };
    const bib = bp(0, hipY + 0.27, (chestRz + 0.014 * hScale) / hScale);
    mb.addBeveledBox(bib[0], bib[1], bib[2], 0.21 * hScale, 0.30 * hScale, 0.018 * hScale, 0.005 * hScale, apronMat, [0, yaw, 0]);
    const skirt = bp(0, hipY - 0.04, (hipRz + 0.014 * hScale) / hScale + (spec.apronSwing ?? 0));
    mb.addBeveledBox(skirt[0], skirt[1], skirt[2], 0.25 * hScale, 0.32 * hScale, 0.018 * hScale, 0.005 * hScale, apronMat, [-(spec.apronSwing ?? 0) * 2.2, yaw, 0]);
    if (spec.hasVenueLogo) {
      const badge = bp(0, hipY + 0.33, (chestRz + 0.025 * hScale) / hScale);
      mb.addQuad(badge[0], badge[1], badge[2], 0.095 * hScale, 0.048 * hScale, {
        color: '#ffffff',
        mat: MAT.LOGO_DECAL,
        roughness: 0.5,
      }, [0, yaw, 0]);
    }
    for (const side of [-1, 1] as const) {
      const s0 = bp(side * 0.075, hipY + 0.41, chestRz / hScale);
      const s1 = bp(side * 0.058, hipY + 0.525, 0.02);
      mb.addLimb(s0, s1, 0.008 * hScale, 0.008 * hScale, 5, apronMat, false);
    }
  }

  // Cold-weather woven scarf
  if (fit.scarf) {
    const scarfMat: MatSpec = { color: shiftHue(topHex, 145, 0.65, 0.78), mat: MAT.FABRIC, roughness: 0.88 };
    const scPos = bp(0, hipY + 0.525, 0.005);
    mb.addTorus(scPos[0], scPos[1], scPos[2], 0.088 * hScale, 0.032 * hScale, 14, 8, scarfMat, [0.1, yaw, 0]);
  }

  // --- F5 role-driven tailoring: silhouette-first garment features (no invented colours) ---
  if (!spec.isPajamas && !isAthleticPose) {
    const cutMat = jacketShell ? layerMat! : torsoMat;
    if (cut === 'chef') {
      // Double-breasted placket: two parallel button strips crossing the chest
      for (const off of [-0.02, 0.02]) {
        const pl = bp(off, hipY + 0.33, (chestRz + 0.012) / hScale + 0.006);
        mb.addBeveledBox(pl[0], pl[1], pl[2], 0.026 * hScale, 0.3 * hScale, 0.01 * hScale, 0.004 * hScale, cutMat, [0, yaw, 0]);
      }
    }
    if (cut === 'office') {
      // Peak lapels framing the open collar, plus a thin back vent at the jacket hem
      for (const lSide of [-1, 1] as const) {
        const lp = bp(lSide * 0.03, hipY + 0.44, (chestRz + 0.008) / hScale + 0.005);
        mb.addQuad(lp[0], lp[1], lp[2], 0.032 * hScale, 0.15 * hScale, cutMat, [lSide * 0.38, yaw, -lSide * 0.1]);
      }
      const vent = bp(0, hipY + 0.08, -(waistRz * vestTuck + GARMENT_HULL_PAD) / hScale - 0.004);
      mb.addBeveledBox(vent[0], vent[1], vent[2], 0.01 * hScale, 0.26 * hScale, 0.008 * hScale, 0.003 * hScale, cutMat, [0, yaw, 0]);
    }
    if (cut === 'painter' && !spec.isApron) {
      // Overall straps in the trouser cloth so silhouette, not colour, does the work
      for (const sSide of [-1, 1] as const) {
        const s0 = bp(sSide * 0.062, hipY + 0.09, (hipRz * 0.9) / hScale);
        const s1 = bp(sSide * 0.05, hipY + 0.5, (chestRz * 0.85) / hScale);
        mb.addLimb(s0, s1, 0.013 * hScale, 0.011 * hScale, 6, pantsMat, false);
      }
    }
    if (jacketShell) {
      // Somatotype-scaled back folds on the outer garment
      const foldLen = 0.15 * buildW * hScale;
      for (const off of [-0.034, 0.034]) {
        const f0 = bp(off, hipY + 0.115, -(waistRz * vestTuck + GARMENT_HULL_PAD) / hScale - 0.002);
        const f1 = bp(off * 1.18, hipY + 0.115 - foldLen / hScale, -(waistRz * vestTuck + GARMENT_HULL_PAD) / hScale - 0.007);
        mb.addLimb(f0, f1, 0.005 * hScale, 0.0025 * hScale, 6, outerTorsoMat, false);
      }
    }
  }

  // --- 3. 2-BONE IK ARMS, SCULPTED HANDS & EXPRESSIVE PROPS ---
  let steamOrigin: Vec3 | undefined;
  const humerusLen = 0.275 * hScale;
  const forearmLen = 0.255 * hScale;
  const sleeveMat = layerMat ?? torsoMat;
  // F5: work cuts roll their sleeves deterministically; the legacy coin flip only applies
  // to casual layered-free wear.
  const rolledSleeves =
    !spec.isPajamas &&
    !fit.coat &&
    (cut === 'chef' || cut === 'bartender' || cut === 'painter' || (!layerMat && (hash32(spec.idx * 17) % 2 === 0 || isAthleticPose)));

  const subtleShift = Math.sin(t * 1.7 + spec.idx) * 0.024;
  let lWristLocal: Vec3 = [-(shBreadth + 0.028), hipY - 0.02 + subtleShift * 0.4, -stride * 0.18 + 0.03];
  let rWristLocal: Vec3 = [shBreadth + 0.028, hipY - 0.02 - subtleShift * 0.4, stride * 0.18 + 0.03];

  // H7: brief hand fidget (≈0.9 s) once every ~11 s, deterministic per idx — idle hands
  // are never statues. Applies to true idle poses only.
  const fidgetPhase = ((t + spec.idx * 2.3) % 11) / 11;
  if (idleLife && fidgetPhase > 0.92) {
    const fidget = Math.sin(((fidgetPhase - 0.92) / 0.08) * Math.PI) * 0.006;
    lWristLocal[2] -= fidget;
    rWristLocal[2] += fidget;
  }

  if (isRunning) {
    lWristLocal = [-(shBreadth + 0.02), hipY + 0.26, 0.18 - stride * 0.15];
    rWristLocal = [shBreadth + 0.02, hipY + 0.26, 0.18 + stride * 0.15];
  } else if (isWalking) {
    // H1: contralateral arm swing — the right arm leads with the LEFT leg (phase-matched
    // to sin(gaitPhase)); amplitude 0.28 rad at the 1.0 m/s reference, scaled by speed.
    const armAmp = 0.28 * clamp((spec.moveSpeed ?? gaitStridePerCycle('walk') * (GAIT_WALK.cycleRad / (2 * Math.PI))) / 1.0, 0, 2.2);
    const swing = humerusLen * Math.sin(armAmp);
    rWristLocal = [shBreadth + 0.028, hipY + 0.02 - Math.abs(Math.sin(gaitPhase)) * 0.012, 0.03 + swing * Math.sin(gaitPhase)];
    lWristLocal = [-(shBreadth + 0.028), hipY + 0.02 - Math.abs(Math.sin(gaitPhase)) * 0.012, 0.03 - swing * Math.sin(gaitPhase)];
  } else if (pose === 'chat' || pose === 'sit_chat' || pose === 'speak_pulpit') {
    const amp = pose === 'speak_pulpit' ? 0.09 : 0.065;
    rWristLocal = [0.16, hipY + 0.28 + Math.sin(t * 4.8 + spec.idx) * amp, 0.26];
    lWristLocal = [-0.15, hipY + 0.24 + Math.cos(t * 3.9 + spec.idx) * (amp * 0.8), 0.23];
  } else if (pose === 'bartend_pour') {
    const pour = 0.5 + 0.5 * Math.sin(t * 2.4 + spec.idx);
    rWristLocal = [0.12, hipY + 0.38 + pour * 0.08, 0.29];
    lWristLocal = [-0.08, hipY + 0.22, 0.31];
  } else if (pose === 'wipe_counter') {
    rWristLocal = [0.06 + Math.sin(t * 4.6 + spec.idx) * 0.14, hipY + 0.20, 0.31 + Math.cos(t * 2.3 + spec.idx) * 0.06];
    lWristLocal = [-0.15, hipY + 0.19, 0.25];
  } else if (pose === 'barista_pull') {
    const sb = Math.sin(t * 3.6 + spec.idx) * 0.035;
    lWristLocal = [-0.12, hipY + 0.35 + sb, 0.31];
    rWristLocal = [0.11, hipY + 0.24 - sb * 0.5, 0.31];
  } else if (pose === 'cook') {
    rWristLocal = [0.09 + Math.cos(t * 4.6 + spec.idx) * 0.065, hipY + 0.24, 0.31 + Math.sin(t * 4.6 + spec.idx) * 0.055];
    lWristLocal = [-0.14, hipY + 0.20, 0.27];
  } else if (pose === 'write_board') {
    rWristLocal = [0.12 + Math.sin(t * 4.2 + spec.idx) * 0.13, hipY + 0.54 + Math.sin(t * 8.4 + spec.idx) * 0.04, 0.29];
    lWristLocal = [-0.14, hipY + 0.22, 0.20];
  } else if (pose === 'browse_shelf') {
    const reach = 0.5 + 0.5 * Math.sin(t * 1.9 + spec.idx);
    rWristLocal = [0.14, hipY + 0.42 + reach * 0.12, 0.30];
    lWristLocal = [-0.13, hipY + 0.22, 0.23];
  } else if (pose === 'work_counter' || pose === 'tidy_up') {
    lWristLocal = [-0.11 + Math.sin(t * 4.0 + spec.idx) * 0.05, hipY + 0.21, 0.29];
    rWristLocal = [0.11 + Math.cos(t * 4.0 + spec.idx) * 0.05, hipY + 0.21, 0.29];
  } else if (pose === 'admire_art' || pose === 'window_gaze') {
    lWristLocal = [-0.09, hipY + 0.23, 0.24];
    rWristLocal = [0.08, hipY + 0.38 + Math.sin(t * 1.6 + spec.idx) * 0.02, 0.19];
  } else if (pose === 'coffee' || pose === 'sit_coffee') {
    const sip = Math.max(0, Math.sin(t * 1.35 + spec.idx) - 0.55) * 0.22;
    rWristLocal = [0.10, hipY + 0.30 + sip, 0.26 - sip * 0.22];
    lWristLocal = [-0.14, hipY + 0.12, 0.18];
  } else if (pose === 'eat' || pose === 'sit_eat' || pose === 'sit_drink') {
    const raise = (0.5 + 0.5 * Math.sin(t * 2.0 + spec.idx)) * 0.14;
    rWristLocal = [0.11, hipY + 0.25 + raise, 0.25];
    lWristLocal = [-0.12, hipY + 0.19, 0.24];
  } else if (pose === 'type_desk' || pose === 'work') {
    lWristLocal = [-0.10, hipY + 0.19 + Math.sin(t * 14.5) * 0.018, 0.31];
    rWristLocal = [0.10, hipY + 0.19 + Math.cos(t * 14.5) * 0.018, 0.31];
  } else if (pose === 'read' || pose === 'sit_read') {
    const turn = Math.max(0, Math.sin(t * 0.9 + spec.idx) - 0.82) * 0.25;
    lWristLocal = [-0.10, hipY + 0.25, 0.27];
    rWristLocal = [0.10 - turn * 0.09, hipY + 0.25 + turn * 0.04, 0.27];
  } else if (pose === 'phone_scroll' || pose === 'sit_phone') {
    lWristLocal = [-0.055, hipY + 0.27, 0.25];
    rWristLocal = [0.055, hipY + 0.28 + Math.sin(t * 6.5 + spec.idx) * 0.012, 0.25];
  } else if (pose === 'sit_relax' || pose === 'sit_bench' || pose === 'sit_pew') {
    lWristLocal = [-0.14, hipY + 0.08, 0.20];
    rWristLocal = [0.14, hipY + 0.08, 0.20];
  } else if (pose === 'plants') {
    rWristLocal = [0.15, hipY + 0.26 + Math.sin(t * 3.2) * 0.035, 0.29];
  } else if (pose === 'workout') {
    const curl = Math.abs(Math.sin(t * 5.0)) * 0.20;
    lWristLocal = [-(shBreadth + 0.03), hipY + 0.26 + curl, 0.20];
    rWristLocal = [shBreadth + 0.03, hipY + 0.26 + curl, 0.20];
  } else if (pose === 'yoga_stretch') {
    const lift = 0.5 + 0.5 * Math.sin(t * 1.4 + spec.idx);
    lWristLocal = [-0.18 + lift * 0.06, hipY + 0.52 + lift * 0.36, 0.06];
    rWristLocal = [0.18 - lift * 0.06, hipY + 0.52 + lift * 0.36, 0.06];
  } else if (pose === 'get_ready_bed') {
    const ph = Math.sin(t * 0.7 + spec.idx);
    if (ph > -0.25) {
      rWristLocal = [0.05 + Math.sin(t * 13.0) * 0.028, hipY + 0.56, 0.20];
      lWristLocal = [-0.13, hipY + 0.16, 0.20];
    } else {
      const st = Math.min(1, (-ph - 0.25) * 1.8);
      lWristLocal = [-0.22, hipY + 0.62 + st * 0.20, 0.06];
      rWristLocal = [0.22, hipY + 0.62 + st * 0.20, 0.06];
    }
  } else if (isWalking && spec.isRaining) {
    rWristLocal = [0.16, hipY + 0.36, 0.21];
  }

  let wHaL: Vec3 = [0, 0, 0];
  let wHaR: Vec3 = [0, 0, 0];
  let handAnchorL: HandAnchor = { curlCenter: null, pinchPoint: null };
  let handAnchorR: HandAnchor = { curlCenter: null, pinchPoint: null };

  for (const side of [-1, 1] as const) {
    // H1: thorax counter-rotation −3° against the pelvis, applied to the shoulder line.
    const thoraxYaw = isWalking || isRunning ? -(3 * Math.PI) / 180 * Math.sin(gaitPhase) : 0;
    const sxx = side * shBreadth;
    const shW = bp(
      sxx * Math.cos(thoraxYaw),
      hipY + 0.455,
      -0.004 - sxx * Math.sin(thoraxYaw),
    );
    const wrGoalW = bp(
      side === -1 ? lWristLocal[0] : rWristLocal[0],
      side === -1 ? lWristLocal[1] : rWristLocal[1],
      side === -1 ? lWristLocal[2] : rWristLocal[2],
    );
    // Elbows naturally point backward (-Z) and slightly outward (+/-X)
    const elbowPole: Vec3 = [side * 0.45 * cy - 0.85 * sy, -0.25, -side * 0.45 * sy - 0.85 * cy];
    const ik = solveTwoBoneIK(shW, wrGoalW, elbowPole, humerusLen, forearmLen);
    if (side === -1) wHaL = ik.end;
    else wHaR = ik.end;

    // F5 set-in sleeve: the loft starts INSIDE the torso hull, rounds over the deltoid as one
    // continuous shell (no detached sphere cap / pauldron), and tapers down the upper arm.
    const capR = 0.055 * hScale;
    const sleeveEntry: Vec3 = [shW[0] - side * 0.03 * hScale, shW[1] + 0.008 * hScale, shW[2]];
    const sleeveExit: Vec3 = [shW[0] - side * 0.014 * hScale, shW[1] - 0.006 * hScale, shW[2]];
    mb.addSuperellipsoidLoft(
      [
        { c: sleeveEntry, rx: capR, rz: capR * 0.96, exp: 0.82, yaw },
        { c: sleeveExit, rx: capR, rz: capR * 0.94, exp: 0.82, yaw },
        {
          c: [(shW[0] + ik.mid[0]) * 0.5, (shW[1] + ik.mid[1]) * 0.5, (shW[2] + ik.mid[2]) * 0.5],
          rx: 0.044 * buildW * hScale,
          rz: 0.046 * buildW * hScale,
          yaw,
        },
        { c: ik.mid, rx: 0.040 * hScale, rz: 0.041 * hScale, yaw },
      ],
      12,
      sleeveMat,
      true,
      false,
      false,
    );
    // Set-in sleeve seam ring where the cap leaves the torso silhouette
    mb.addTorus(sleeveExit[0], sleeveExit[1], sleeveExit[2], capR * 0.98, 0.0035 * hScale, 12, 6, sleeveMat, [0, yaw, 0]);

    // Forearm (rolled cuff bare skin or tailored long sleeve)
    const foreMat = rolledSleeves ? skinMat : sleeveMat;
    mb.addSuperellipsoidLoft(
      [
        { c: ik.mid, rx: 0.040 * hScale, rz: 0.041 * hScale, yaw },
        {
          c: [ik.mid[0] * 0.55 + ik.end[0] * 0.45, ik.mid[1] * 0.55 + ik.end[1] * 0.45, ik.mid[2] * 0.55 + ik.end[2] * 0.45],
          rx: 0.036 * hScale,
          rz: 0.035 * hScale,
          yaw,
        },
        { c: ik.end, rx: 0.027 * hScale, rz: 0.023 * hScale, yaw },
      ],
      10,
      foreMat,
      true,
      false,
      false,
    );

    if (!spec.isPajamas && side === -1) {
      const wp: Vec3 = [
        ik.mid[0] * 0.18 + ik.end[0] * 0.82,
        ik.mid[1] * 0.18 + ik.end[1] * 0.82,
        ik.mid[2] * 0.18 + ik.end[2] * 0.82,
      ];
      mb.addEllipsoid(wp[0], wp[1], wp[2], 0.031 * hScale, 0.014 * hScale, 0.031 * hScale, 8, 6, {
        color: '#cfa84e',
        mat: MAT.METAL,
        roughness: 0.20,
        metallic: 0.9,
      });
    }

    // F5: cloth folds at the elbow (fabric, not a hinge) + rolled cuff band on the forearm.
    // Folds only render where the ring stays inside the sleeve-cap bound (never a pauldron).
    const foldR = 0.044 * hScale;
    const foldBound = shoulderTorsoHalfWidth(isFem, buildW, hScale) + SLEEVE_CAP_ALLOWANCE * hScale;
    const uAxis: Vec3 = [ik.mid[0] - shW[0], ik.mid[1] - shW[1], ik.mid[2] - shW[2]];
    const uLen = Math.hypot(uAxis[0], uAxis[1], uAxis[2]) || 1;
    const uUnit: Vec3 = [uAxis[0] / uLen, uAxis[1] / uLen, uAxis[2] / uLen];
    const foldRings: Array<[Vec3, Vec3]> = [];
    for (const [fa, fb] of [
      [0.062, 0.044],
      [0.036, 0.02],
    ] as const) {
      const f0: Vec3 = [ik.mid[0] - uUnit[0] * fa * hScale, ik.mid[1] - uUnit[1] * fa * hScale, ik.mid[2] - uUnit[2] * fa * hScale];
      const f1: Vec3 = [ik.mid[0] - uUnit[0] * fb * hScale, ik.mid[1] - uUnit[1] * fb * hScale, ik.mid[2] - uUnit[2] * fb * hScale];
      if (Math.max(Math.abs(f0[0]), Math.abs(f1[0])) + foldR <= foldBound) foldRings.push([f0, f1]);
    }
    for (const [f0, f1] of foldRings) mb.addLimb(f0, f1, foldR, foldR - 0.002, 8, sleeveMat, false);
    if (rolledSleeves) {
      const fAxis: Vec3 = [ik.end[0] - ik.mid[0], ik.end[1] - ik.mid[1], ik.end[2] - ik.mid[2]];
      const fLen = Math.hypot(fAxis[0], fAxis[1], fAxis[2]) || 1;
      const c0: Vec3 = [
        ik.mid[0] + (fAxis[0] / fLen) * 0.15 * hScale,
        ik.mid[1] + (fAxis[1] / fLen) * 0.15 * hScale,
        ik.mid[2] + (fAxis[2] / fLen) * 0.15 * hScale,
      ];
      const c1: Vec3 = [
        ik.mid[0] + (fAxis[0] / fLen) * 0.185 * hScale,
        ik.mid[1] + (fAxis[1] / fLen) * 0.185 * hScale,
        ik.mid[2] + (fAxis[2] / fLen) * 0.185 * hScale,
      ];
      mb.addLimb(c0, c1, 0.042 * hScale, 0.04 * hScale, 8, sleeveMat, false);
    }

    handAnchorR = appendSculptedHand3D(mb, ik.mid, ik.end, side, yaw, hScale, skinMat, handGripForPose(pose, side), handAnchorKindForPose(pose, side));
    if (side === -1) {
      wHaL = ik.end;
      handAnchorL = handAnchorR;
    } else {
      wHaR = ik.end;
    }
  }

  // --- Handheld 3D Props (Branded Coffee Cups, Stemware, Smartphones, Books, Gym Weights) ---
  // F3: props anchor to the gripping hand's curl centre so the mug handle ring, glass
  // body or phone edge sits exactly inside the finger curl (≤ 4 mm by construction).
  if (pose === 'coffee' || pose === 'sit_coffee') {
    const cupCol = spec.cupColor ?? '#f3eee4';
    const mugScale = hScale * 0.92;
    const curlR = handAnchorR.curlCenter;
    const mugPos: Vec3 = curlR ? mugPlacementForCurl(curlR, yaw, hScale) : [wHaR[0] + sy * 0.04 * hScale, wHaR[1] - 0.015 * hScale, wHaR[2] + cy * 0.04 * hScale];
    mb.addMug(mugPos[0], mugPos[1], mugPos[2], mugScale, cupCol, yaw);
    steamOrigin = [mugPos[0], mugPos[1] + 0.11 * hScale, mugPos[2]];
  } else if (pose === 'eat' || pose === 'sit_eat' || pose === 'sit_drink') {
    const curlR = handAnchorR.curlCenter;
    const glPos: Vec3 = curlR
      ? [curlR[0], curlR[1] - (pose === 'sit_eat' ? 0.02 : 0.095) * hScale, curlR[2]]
      : [wHaR[0] + sy * 0.04 * hScale, wHaR[1] - 0.03 * hScale, wHaR[2] + cy * 0.04 * hScale];
    if (pose === 'sit_eat') {
      mb.addStemmedGlass(glPos[0], glPos[1], glPos[2], hScale * 0.88, '#a82a34', 0.65);
    } else {
      mb.addCylinder(glPos[0], glPos[1] + 0.05 * hScale, glPos[2], 0.032 * hScale, 0.038 * hScale, 0.095 * hScale, 12, {
        color: '#e89d34',
        mat: MAT.GLASS_BOTTLE,
        roughness: 0.08,
        emissive: 0.72,
      });
    }
  } else if (pose === 'bartend_pour') {
    mb.addCylinder(wHaR[0], wHaR[1] + 0.02 * hScale, wHaR[2], 0.038 * hScale, 0.019 * hScale, 0.24 * hScale, 12, {
      color: '#ec9f30',
      mat: MAT.GLASS_BOTTLE,
      roughness: 0.08,
      emissive: 0.92,
    }, [0.75, yaw, 0.55]);
    mb.addCylinder(wHaL[0], wHaL[1] + 0.02 * hScale, wHaL[2], 0.034 * hScale, 0.040 * hScale, 0.095 * hScale, 12, {
      color: '#f2b850',
      mat: MAT.GLASS_BOTTLE,
      roughness: 0.08,
      emissive: 0.75,
    });
    const curlL = handAnchorL.curlCenter;
    if (curlL) {
      mb.addCylinder(curlL[0], curlL[1] - 0.095 * hScale, curlL[2], 0.034 * hScale, 0.040 * hScale, 0.095 * hScale, 12, {
        color: '#f2b850',
        mat: MAT.GLASS_BOTTLE,
        roughness: 0.08,
        emissive: 0.75,
      });
    }
  } else if (pose === 'wipe_counter') {
    mb.addBox(wHaR[0], wHaR[1] - 0.025 * hScale, wHaR[2], 0.14 * hScale, 0.022 * hScale, 0.12 * hScale, {
      color: '#efeae0',
      mat: MAT.FABRIC,
      roughness: 0.85,
    }, [0, yaw, 0]);
  } else if (pose === 'barista_pull') {
    mb.addCylinder(wHaR[0], wHaR[1] + 0.04 * hScale, wHaR[2], 0.045 * hScale, 0.038 * hScale, 0.115 * hScale, 10, {
      color: '#ced6de',
      mat: MAT.METAL,
      roughness: 0.18,
      metallic: 0.92,
    });
    steamOrigin = [wHaR[0], wHaR[1] + 0.12 * hScale, wHaR[2]];
  } else if (pose === 'cook') {
    const sp1: Vec3 = [wHaR[0] + sy * 0.14 * hScale, wHaR[1] - 0.08 * hScale, wHaR[2] + cy * 0.14 * hScale];
    mb.addLimb(wHaR, sp1, 0.010 * hScale, 0.014 * hScale, 6, { color: '#a67948', mat: MAT.WOOD_DARK, roughness: 0.6 }, false);
    steamOrigin = [sp1[0], sp1[1] + 0.07 * hScale, sp1[2]];
  } else if (pose === 'read' || pose === 'sit_read') {
    const bkC = bp(0, hipY + 0.26, 0.30);
    mb.addBox(bkC[0], bkC[1], bkC[2], 0.24 * hScale, 0.022 * hScale, 0.18 * hScale, { color: '#7a3b2e', mat: MAT.MATTE, roughness: 0.7 }, [0.55, yaw, 0]);
    mb.addBox(bkC[0], bkC[1] + 0.012 * hScale, bkC[2], 0.22 * hScale, 0.016 * hScale, 0.16 * hScale, { color: '#f3ecd8', mat: MAT.MATTE, roughness: 0.85 }, [0.55, yaw, 0]);
  } else if (pose === 'phone_scroll' || pose === 'sit_phone') {
    // F3: the phone slab sits between the pinching thumb and index tips — its
    // normal follows the wrist→pinch direction so both tips press the two faces.
    const pinch = handAnchorR.pinchPoint;
    if (pinch) {
      const dir: Vec3 = v3Norm([pinch[0] - wHaR[0], pinch[1] - wHaR[1], pinch[2] - wHaR[2]]);
      const rot: Vec3 = [-Math.asin(clamp(dir[1], -0.999, 0.999)), Math.atan2(dir[0], dir[2]), 0];
      mb.addBox(pinch[0], pinch[1], pinch[2], 0.072 * hScale, 0.132 * hScale, 0.010 * hScale, { color: '#1b1f26', mat: MAT.METAL, roughness: 0.24, metallic: 0.75 }, rot);
      mb.addBox(pinch[0] + dir[0] * 0.0035 * hScale, pinch[1] + dir[1] * 0.0035 * hScale, pinch[2] + dir[2] * 0.0035 * hScale, 0.064 * hScale, 0.118 * hScale, 0.005 * hScale, {
        color: '#a8d8ff',
        mat: MAT.EMISSIVE,
        emissive: 1.35,
      }, rot);
    } else {
      const phC = bp(0, hipY + 0.29, 0.28);
      mb.addBox(phC[0], phC[1], phC[2], 0.072 * hScale, 0.132 * hScale, 0.010 * hScale, { color: '#1b1f26', mat: MAT.METAL, roughness: 0.24, metallic: 0.75 }, [-0.52, yaw, 0]);
      mb.addBox(phC[0], phC[1] + 0.003 * hScale, phC[2] - 0.006 * hScale, 0.064 * hScale, 0.118 * hScale, 0.005 * hScale, {
        color: '#a8d8ff',
        mat: MAT.EMISSIVE,
        emissive: 1.35,
      }, [-0.52, yaw, 0]);
    }
  } else if (pose === 'workout') {
    for (const hPt of [wHaL, wHaR]) {
      mb.addCylinder(hPt[0], hPt[1], hPt[2], 0.038 * hScale, 0.038 * hScale, 0.15 * hScale, 6, { color: '#39414a', mat: MAT.METAL, roughness: 0.35, metallic: 0.7 }, [0, yaw, Math.PI * 0.5]);
    }
  } else if (isWalking && spec.isRaining) {
    // G6: the umbrella leans INTO the wind (rain drifts toward world −x, so the canopy
    // tilts toward the wind's source), shaft anchored in the grip hand; the rim world
    // position is reproduced by the renderer for the drip emitters.
    const lean = clamp((spec.windMph ?? 0) * 0.007, 0, 0.34);
    const leanX = cy * lean; // local tilt toward the wind source (+x world)
    const leanZ = -sy * lean;
    const uTop: Vec3 = [
      wHaR[0] + leanX * 0.55 * hScale,
      y + (hipY + 0.96) * hScale - 0.06 * hScale * (1 - lean * 0.4),
      wHaR[2] + leanZ * 0.55 * hScale,
    ];
    mb.addLimb(wHaR, uTop, 0.011 * hScale, 0.010 * hScale, 6, { color: '#cfd6dc', mat: MAT.METAL, roughness: 0.25, metallic: 0.8 }, false);
    mb.addEllipsoid(uTop[0], uTop[1] - 0.06 * hScale, uTop[2], 0.48 * hScale, 0.19 * hScale, 0.48 * hScale, 14, 7, {
      color: '#396b8c',
      mat: MAT.FABRIC,
      roughness: 0.42,
    }, [leanZ, yaw, -leanX], 0, Math.PI * 0.52);
  }

  // --- 4. BIOMETRIC 1:7.5 3D HEAD, BLINKING EYELIDS, GAZE & LIVE SPEECH VISEMES ---
  const headTurnYaw =
    (pose === 'chat' || pose === 'sit_chat' || pose === 'speak_pulpit') && spec.chatGazeYaw !== undefined
      ? // H3: conversational gaze — the head turns most of the way to the partner (standing
        // bodies already face them via the behaviour pairing, so the head finishes the
        // residual; seated bodies are fixed, so the head does ~all the turning), plus a
        // small t-wobble so it breathes.
        clamp(spec.chatGazeYaw * (spec.seatHeight !== undefined ? 0.85 : 0.62), -0.5, 0.5) + Math.sin(t * 2.4 + spec.idx) * 0.05
      : pose === 'chat' || pose === 'sit_chat' || pose === 'speak_pulpit'
        ? Math.sin(t * 2.4 + spec.idx) * 0.14
        : pose === 'admire_art' || pose === 'browse_shelf' || pose === 'window_gaze'
          ? Math.sin(t * 0.75 + spec.idx) * 0.22
          : Math.sin(t * 0.85 + spec.idx) * 0.065;

  const headPitchBase =
    pose === 'phone_scroll' || pose === 'sit_phone' || pose === 'read' || pose === 'sit_read'
      ? 0.22
      : pose === 'type_desk' || pose === 'cook' || pose === 'wipe_counter' || pose === 'barista_pull'
        ? 0.12
        : Math.sin(t * 1.1 + spec.idx) * 0.025;
  const talkingNow = Boolean(spec.isTalking) || pose === 'chat' || pose === 'sit_chat' || pose === 'speak_pulpit';
  // H7: occasional watch/phone glance — a ~1.4 s downward dip once every ~23 s,
  // deterministic per idx, skipped when the pose already aims the head somewhere.
  const glanceAimed = ['phone_scroll', 'sit_phone', 'read', 'sit_read', 'type_desk', 'cook', 'wipe_counter', 'barista_pull', 'browse_shelf', 'window_gaze'].includes(pose);
  const glancePhase = ((t + spec.idx * 1.7) % 23) / 23;
  const glance = !glanceAimed && glancePhase > 0.94
    ? Math.sin(((glancePhase - 0.94) / 0.06) * Math.PI) * 0.16
    : 0;
  // H3: 4° nod on speech beats while conversing.
  const headPitch = headPitchBase + glance + (talkingNow ? Math.sin(t * 2.9 + spec.idx) * 0.07 : 0);

  // Periodic natural blink every ~4.1 s (≈14/min) with a deterministic occasional
  // double-blink (H3): every 7th cycle blinks twice, phase-offset per actor idx.
  const blinkAbs = spec.t + spec.idx * 0.79;
  const blinkCycle = blinkAbs % 4.2;
  const blinkIdx = Math.floor(blinkAbs / 4.2);
  const isDoubleBlink = (spec.idx * 5 + blinkIdx) % 7 === 3;
  const blink =
    blinkCycle < 0.15
      ? Math.sin((blinkCycle / 0.15) * Math.PI)
      : isDoubleBlink && blinkCycle >= 0.24 && blinkCycle < 0.39
        ? Math.sin(((blinkCycle - 0.24) / 0.15) * Math.PI)
        : 0.0;

  // Natural saccade eye gaze micro-shifts; while conversing the eyes lead the head
  // toward the chat partner (H3).
  const gazeYaw =
    talkingNow && spec.chatGazeYaw !== undefined
      ? clamp(spec.chatGazeYaw * 0.85, -0.35, 0.35) + Math.sin(spec.t * 0.65 + spec.idx * 1.9) * 0.04
      : Math.sin(spec.t * 0.65 + spec.idx * 1.9) * 0.12;
  const gazePitch = Math.cos(spec.t * 0.48 + spec.idx * 1.1) * 0.05;

  // Live syllable-modulated speech opening when chatting
  const syllableEnv = 0.5 * (1 + Math.sin(spec.t * 12.2 + spec.idx * 2.1)) * (0.35 + 0.65 * Math.abs(Math.sin(spec.t * 2.9 + spec.idx)));
  const speechOpen = talkingNow ? clamp(syllableEnv, 0, 0.92) : 0.0;
  const moodSmile = clamp(((spec.moodScore ?? 65) - 52) / 36, -0.25, 0.85);

  const headCenterRaw = bp(0, hipY + 0.742, 0.008);
  // H1: head stabilisation — absorb ~62% of the body bob at head height so the gaze
  // stays level (net pitch oscillation well inside 2°).
  const headStab = isWalking || isRunning ? bob * 0.62 : 0;
  const headCenter: Vec3 = [headCenterRaw[0], headCenterRaw[1] - headStab, headCenterRaw[2]];
  const { crownTopY } = appendBiometricHead3D(mb, {
    dna,
    headCenter,
    yaw: yaw + headTurnYaw,
    pitch: headPitch,
    roll: torsoSwayX * 0.35 + (spec.bankRoll ?? 0),
    scale: spec.scale,
    faceLayer: spec.faceSlot ?? -1,
    blink,
    gazeYaw,
    gazePitch,
    speechOpen,
    smile: moodSmile,
    hoodMat: spec.isRaining && !isWalking && !spec.isPajamas ? (layerMat ?? torsoMat) : undefined,
    hairWet: spec.isRaining,
    hairSway: spec.hairSway,
  });

  // --- 5. ICONIC ROTATING 3D CRYSTAL PLUMBOB (above main tracked resident) ---
  if (spec.isMain && spec.plumbob) {
    const plumbobY = crownTopY + 0.24 * hScale + Math.sin(spec.t * 3.0) * 0.048;
    mb.addCrystal(
      headCenter[0],
      plumbobY,
      headCenter[2],
      0.105 * hScale,
      0.19 * hScale,
      6,
      {
        color: spec.plumbob,
        mat: MAT.PLUMBOB,
        roughness: 0.08,
        emissive: 1.4,
      },
      spec.t * 1.4,
    );
  }

  return {
    headPos: [headCenter[0], crownTopY + 0.04 * hScale, headCenter[2]],
    aabbMin: [x - 0.32 * hScale, y, z - 0.32 * hScale],
    aabbMax: [x + 0.32 * hScale, crownTopY + 0.04 * hScale, z + 0.32 * hScale],
    steamOrigin,
  };
}

/**
 * Resident propped up in bed in cozy pajamas reading a hardcover book under the bedside lamp,
 * rendered with their true biometric 3D head & hair!
 */
export function appendBedReader3D(
  mb: MeshBuilder,
  opts: {
    x: number;
    bedTopY: number;
    z: number;
    idx: number;
    channelNumber?: number;
    name?: string;
    color: string;
    plumbob: string;
    t: number;
    facingX: 1 | -1;
    traits?: string[];
    faceSlot?: number;
  },
): { headPos: Vec3 } {
  const dna = resolveCharacterDna({
    channelNumber: opts.channelNumber,
    idx: opts.idx,
    name: opts.name,
    traits: opts.traits,
  });
  const f = opts.facingX;
  const yaw = f === 1 ? Math.PI * 0.5 : -Math.PI * 0.5;
  // G5: prop the reader back against the pillow stack (pillow centre x − f·0.68, rx 0.22
  // reaches x − f·0.46 — the torso leans on its footboard face).
  const px = opts.x - f * 0.54;
  const py = opts.bedTopY + 0.06;
  const pz = opts.z;
  const breath = Math.sin(opts.t * 1.7 + opts.idx) * 0.006;

  const skinMat: MatSpec = { color: dna.skinHex, mat: MAT.CHARACTER, roughness: 0.47, metallic: dna.melanin };
  const pjMat: MatSpec = { color: shiftHue(opts.color || '#5b7088', 15, 0.36, 0.68), mat: MAT.FABRIC, roughness: 0.85 };

  // Cozy blanket draped over lap / legs in bed
  mb.addEllipsoid(opts.x + f * 0.24, opts.bedTopY + 0.13, pz, 0.54, 0.17, 0.38, 14, 10, {
    color: '#465d78',
    mat: MAT.FABRIC,
    roughness: 0.88,
  });

  // Propped-up anatomical torso in pajamas
  mb.addSuperellipsoidLoft(
    [
      { c: [px, py + 0.05, pz], rx: 0.145, rz: 0.105, yaw },
      { c: [px, py + 0.26 + breath, pz], rx: 0.158, rz: 0.112, yaw },
      { c: [px, py + 0.44 + breath, pz], rx: 0.168, rz: 0.102, yaw },
      { c: [px, py + 0.50 + breath, pz], rx: 0.055, rz: 0.052, yaw },
    ],
    14,
    pjMat,
  );

  const pageTurn = Math.max(0, Math.sin(opts.t * 0.95 + opts.idx) - 0.80) * 0.22;
  const bookX = px + f * 0.30;
  const bookY = py + 0.30 + breath;
  for (const side of [-1, 1] as const) {
    const sh: Vec3 = [px, py + 0.42 + breath, pz + side * 0.17];
    const el: Vec3 = [px + f * 0.14, py + 0.25 + breath, pz + side * 0.19];
    const ha: Vec3 = [bookX, bookY + (side === 1 ? pageTurn * 0.04 : 0), pz + side * 0.11];
    mb.addLimb(sh, el, 0.044, 0.038, 8, pjMat);
    mb.addLimb(el, ha, 0.036, 0.026, 8, skinMat);
  }
  mb.addBox(bookX, bookY, pz, 0.19, 0.022, 0.26, { color: '#7a3b2e', mat: MAT.MATTE, roughness: 0.7 }, [0, yaw, -0.45 * f]);
  mb.addBox(bookX - f * 0.01, bookY + 0.015, pz, 0.17, 0.016, 0.24, { color: '#f4eedb', mat: MAT.MATTE, roughness: 0.85 }, [0, yaw, -0.45 * f]);

  const headCenter: Vec3 = [px + f * 0.03, py + 0.64 + breath, pz];
  const blinkCycle = (opts.t + opts.idx * 0.7) % 4.4;
  const blink = blinkCycle < 0.15 ? Math.sin((blinkCycle / 0.15) * Math.PI) : 0.15;
  const { crownTopY } = appendBiometricHead3D(mb, {
    dna,
    headCenter,
    yaw,
    pitch: 0.24,
    scale: 1.0,
    faceLayer: opts.faceSlot ?? -1,
    blink,
    gazeYaw: 0,
    gazePitch: 0.15,
    speechOpen: 0,
    smile: 0.25,
  });

  mb.addCrystal(
    headCenter[0],
    crownTopY + 0.26 + Math.sin(opts.t * 2.8) * 0.048,
    pz,
    0.105,
    0.19,
    6,
    { color: opts.plumbob, mat: MAT.PLUMBOB, emissive: 1.4 },
    opts.t * 1.4,
  );

  return { headPos: [headCenter[0], crownTopY + 0.06, pz] };
}

/**
 * Sleeping resident tucked into a 3D bed with closed eyelids & matching biometric head/hair.
 */
export function appendSleeper3D(
  mb: MeshBuilder,
  opts: {
    x: number;
    bedTopY: number;
    z: number;
    idx: number;
    channelNumber?: number;
    name?: string;
    color: string;
    plumbob: string;
    t: number;
    facingX: 1 | -1;
    faceSlot?: number;
    /** G5: bed socket from the built scene (falls back to the historical by-eye layout). */
    pillow?: { x: number; y: number; z: number; topY: number };
    blanketEdgeX?: number;
  },
): { headPos: Vec3 } {
  const dna = resolveCharacterDna({
    channelNumber: opts.channelNumber,
    idx: opts.idx,
    name: opts.name,
  });
  // G5 bed socket: head rests ON the pillow with a 1.5 cm sink and follows the pillow
  // plane (flat → slight face-up pitch); the chest rise is a 6 mm sine. A pajama body
  // loft sits under the blanket shell so the sleeper reads as a tucked-in body, not a
  // head floating on a mattress.
  const breath = Math.sin(opts.t * 1.8) * 0.006;
  const f = opts.facingX;
  const pillow = opts.pillow ?? {
    x: opts.x - f * 0.68,
    y: opts.bedTopY + 0.06,
    z: opts.z - 0.28,
    topY: opts.bedTopY + 0.17,
  };
  const hx = pillow.x + f * 0.10;
  const hy = pillow.topY + 0.096; // head half-height (~0.105) − ~1 cm pillow sink (≤ 15 mm budget)
  const hz = pillow.z;

  appendBiometricHead3D(mb, {
    dna,
    headCenter: [hx, hy, hz],
    yaw: opts.facingX === 1 ? Math.PI * 0.5 : -Math.PI * 0.5,
    pitch: -0.32,
    roll: 0.18,
    scale: 0.96,
    faceLayer: opts.faceSlot ?? -1,
    blink: 1.0, // Eyes peacefully closed!
    gazeYaw: 0,
    gazePitch: 0,
    speechOpen: 0,
    smile: 0.1,
  });

  // G5: tucked-in pajama body under the blanket — shoulders (above the blanket edge),
  // chest, hips and receding legs, so the silhouette reads as a sleeping person.
  const edgeX = opts.blanketEdgeX ?? opts.x + f * 0.02;
  const shoulderX = edgeX - f * 0.26;
  const bodyX = edgeX - f * 0.04;
  const hipX = edgeX + f * 0.22;
  const kneeX = edgeX + f * 0.52;
  const bodyMat: MatSpec = { color: shiftHue(opts.color || '#5b7088', 15, 0.36, 0.68), mat: MAT.FABRIC, roughness: 0.85 };
  mb.addSuperellipsoidLoft(
    [
      { c: [shoulderX, opts.bedTopY + 0.14, hz], rx: 0.155, rz: 0.115, yaw: Math.PI * 0.5 },
      { c: [bodyX, opts.bedTopY + 0.11 + breath, hz], rx: 0.150, rz: 0.118, yaw: Math.PI * 0.5 },
      { c: [hipX, opts.bedTopY + 0.085, hz], rx: 0.140, rz: 0.115, yaw: Math.PI * 0.5 },
      { c: [kneeX, opts.bedTopY + 0.065, hz], rx: 0.115, rz: 0.100, yaw: Math.PI * 0.5 },
    ],
    12,
    bodyMat,
  );

  // G5: blanket shell over the hips/legs — occludes the body geometry from the chest down;
  // its underside kisses the static duvet top (0.58) so the two read as one tucked blanket.
  mb.addEllipsoid(hipX + f * 0.16, opts.bedTopY + 0.08, hz, 0.60, 0.062, 0.33, 14, 10, {
    color: hexToRgb('#41566f'),
    mat: MAT.FABRIC,
    roughness: 0.88,
  });

  mb.addCrystal(
    hx + opts.facingX * 0.12,
    opts.bedTopY + 0.96 + Math.sin(opts.t * 2.5) * 0.048,
    hz,
    0.105,
    0.19,
    6,
    { color: opts.plumbob, mat: MAT.PLUMBOB, emissive: 1.4 },
    opts.t * 1.4,
  );

  return { headPos: [hx, opts.bedTopY + 0.48, hz] };
}
