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
import {
  GTA_STREET_SWATCHES,
  ensureTopBottomContrast,
  liftGarmentHex,
  pickContrastingInnerShirt,
  wardrobeFor,
} from '../wardrobe';
import {
  ANTHRO_PROPORTIONS,
  measureAnthropometrics,
  resolveCharacterDna,
  type AnthropometricMetrics,
  type FaceDNA,
} from './faceDna';
import { MAT, type MatSpec, MeshBuilder } from './geometry';
import {
  appendBiometricHead3D,
  appendSculptedFootwear3D,
  appendSculptedHand3D,
  faceLodForDistance,
  solveTwoBoneIK,
  type ActorLod,
  type CurlAnchor,
  type HandAnchor,
  type HandGrip,
} from './humanMesh';
import { clamp, hash32, hexToRgb, shiftHue, smoothstep, type Vec3, v3Norm } from './math';

export { ANTHRO_PROPORTIONS, measureAnthropometrics, type AnthropometricMetrics };

/**
 * US-022 (F8): Shared canonical anthropometric proportion constants (1:7.5 adult canon at 1.70 m).
 * Enforces head = height / 7.5, shoulder breadth = 0.245·h (male) / 0.225·h (female),
 * femur:tibia = 0.53:0.47, hand length = 0.108·h, and arm span ≈ height across builders & tests.
 */
export const ANTHROPOMETRY = {
  canonHeightM: 1.70,
  headToHeight: 1 / 7.5,
  shoulderToHeightM: 0.245,
  shoulderToHeightF: 0.225,
  armSpanToHeight: 1.0,
  legReachCanonM: 0.826,
  femurFraction: 0.53,
  tibiaFraction: 0.47,
  humerusCanonM: 0.275,
  forearmCanonM: 0.255,
  handToHeight: 0.108,
} as const;

export interface AnthropometricLandmarks {
  heightM: number;
  hScale: number;
  buildWidth: number;
  headHeightM: number;
  shoulderBreadthM: number;
  hipBreadthM: number;
  biacromialToHip: number;
  femurLenM: number;
  tibiaLenM: number;
  humerusLenM: number;
  forearmLenM: number;
  handLengthM: number;
  armSpanM: number;
}

export function computeAnthropometricLandmarks(dna: FaceDNA): AnthropometricLandmarks {
  const heightM = dna.heightM;
  const hScale = heightM / ANTHROPOMETRY.canonHeightM;
  const buildWidth = buildWidthFor(dna.somatotype);
  const isFem = dna.gender === 'f';
  const headHeightM = 0.228 * hScale;
  const shoulderBaseRatio = isFem
    ? ANTHROPOMETRY.shoulderToHeightF
    : ANTHROPOMETRY.shoulderToHeightM;
  const shoulderBreadthM = shoulderBaseRatio * heightM * buildWidth;
  // Somatotype-modulated pelvic hip breadth (athletic/ectomorph V-taper vs endomorph fuller hip)
  const hipSomatoFactor =
    dna.somatotype === 'athletic'
      ? 0.94
      : dna.somatotype === 'ectomorph'
        ? 0.96
        : dna.somatotype === 'endomorph'
          ? 1.08
          : 1.0;
  const hipBreadthM = (isFem ? 0.192 : 0.178) * heightM * buildWidth * hipSomatoFactor;
  const biacromialToHip = shoulderBreadthM / hipBreadthM;

  const totalLegM = ANTHROPOMETRY.legReachCanonM * hScale;
  const femurLenM = totalLegM * ANTHROPOMETRY.femurFraction;
  const tibiaLenM = totalLegM * ANTHROPOMETRY.tibiaFraction;
  const humerusLenM = ANTHROPOMETRY.humerusCanonM * hScale;
  const forearmLenM = ANTHROPOMETRY.forearmCanonM * hScale;
  const handLengthM = ANTHROPOMETRY.handToHeight * heightM;
  // Total fingertip-to-fingertip span across glenohumeral joints + upper arms + forearms + hands
  const glenohumeralSpanM = 0.160 * heightM;
  const armSpanM = glenohumeralSpanM + 2 * (humerusLenM + forearmLenM + handLengthM);

  return {
    heightM,
    hScale,
    buildWidth,
    headHeightM,
    shoulderBreadthM,
    hipBreadthM,
    biacromialToHip,
    femurLenM,
    tibiaLenM,
    humerusLenM,
    forearmLenM,
    handLengthM,
    armSpanM,
  };
}

/**
 * F3: pose-driven grip selection (pure, shared with the regression tests).
 * One hand per pose holds the prop; the other rests. Never per-frame state.
 */
export function handGripForPose(pose: string, side: -1 | 1): HandGrip {
  if (pose === 'perform_vocal' || pose === 'perform_guitar' || pose === 'perform_drums') return 'grip';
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
  | 'perform_vocal'
  | 'perform_guitar'
  | 'perform_drums'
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

/**
 * R1: body pose played while a scripted ragdoll owns the actor. The rig supplies the
 * silhouette (fall pitch/roll from its pelvis→head axis), so every intent plays the
 * same relaxed standing pose and simply stops being animated. Keys mirror
 * `RagdollKind` in `physics.ts` (`knockdown` belongs to R2).
 */
export const RAGDOLL_POSE_FOR_KIND: Record<
  'stumble' | 'faint' | 'overload-drop' | 'knockdown',
  Pose
> = {
  stumble: 'idle',
  faint: 'idle',
  'overload-drop': 'idle',
  knockdown: 'idle',
};

export const SEATED_POSES = new Set<Pose>([
  'type_desk',
  'work',
  'perform_drums',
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

const REALISTIC_TROUSERS = [
  GTA_STREET_SWATCHES.indigoDenim,
  GTA_STREET_SWATCHES.washedIndigo,
  GTA_STREET_SWATCHES.camel,
  GTA_STREET_SWATCHES.slate,
  GTA_STREET_SWATCHES.oliveDrab,
  GTA_STREET_SWATCHES.charcoal,
  GTA_STREET_SWATCHES.warmKhaki,
  GTA_STREET_SWATCHES.heatherSlate,
];
const REALISTIC_SHIRTS = [
  '#3b536e',
  '#6e3f3a',
  '#3d5e4c',
  GTA_STREET_SWATCHES.cream,
  '#4e5664',
  '#7d5c43',
  GTA_STREET_SWATCHES.chambray,
  '#8a6f5a',
];
const GTA_OUTERWEAR_PALETTE: readonly { hex: string; rough: number }[] = [
  { hex: GTA_STREET_SWATCHES.espressoLeather, rough: 0.65 }, // Supple pebble leather
  { hex: GTA_STREET_SWATCHES.indigoDenim, rough: 0.74 }, // Structured indigo denim trucker
  { hex: GTA_STREET_SWATCHES.oliveDrab, rough: 0.74 }, // Olive field jacket
  { hex: GTA_STREET_SWATCHES.charcoal, rough: 0.66 }, // Charcoal satin/leather bomber
  { hex: GTA_STREET_SWATCHES.camel, rough: 0.75 }, // Camel twill overshirt
  { hex: GTA_STREET_SWATCHES.burgundy, rough: 0.66 }, // Oxblood leather/Harrington
  { hex: GTA_STREET_SWATCHES.slate, rough: 0.75 }, // Slate work jacket
  { hex: GTA_STREET_SWATCHES.heatherGrey, rough: 0.84 }, // Soft heather fleece/hoodie
  { hex: GTA_STREET_SWATCHES.cognacLeather, rough: 0.65 }, // Cognac suede/leather jacket
];

function tailorGarmentPalette(
  idx: number,
  rawColor: string,
): { shirt: string; innerShirt: string; jacket: string | null; jacketRough: number; pants: string } {
  const h = hash32(idx * 31 + 7);
  // Tame overly neon UI avatar colors into natural woven textile dyes while enforcing >= 0.18 reflectance floor
  const rawShirt = rawColor ? shiftHue(rawColor, 0, 0.54, 0.72) : REALISTIC_SHIRTS[h % REALISTIC_SHIRTS.length];
  const tonedShirt = liftGarmentHex(rawShirt, 0.185);
  const basePants = liftGarmentHex(REALISTIC_TROUSERS[(h >>> 4) % REALISTIC_TROUSERS.length], 0.185);
  // ~60% of casual/street residents wear open-front layered outerwear over a contrasting inner shirt
  const hasLayer = (h >>> 9) % 100 < 60;
  const outerPick = GTA_OUTERWEAR_PALETTE[(h >>> 13) % GTA_OUTERWEAR_PALETTE.length];
  const jacket = hasLayer
    ? liftGarmentHex(
        (h >>> 17) % 3 === 0 ? outerPick.hex : shiftHue(tonedShirt, h % 2 === 0 ? 18 : -22, 0.46, 0.58),
        0.185,
      )
    : null;
  const effectiveTop = jacket ?? tonedShirt;
  const innerShirt = jacket ? pickContrastingInnerShirt(jacket, h >>> 19) : tonedShirt;
  const pants = ensureTopBottomContrast(effectiveTop, basePants, h >>> 21);
  return { shirt: tonedShirt, innerShirt, jacket, jacketRough: outerPick.rough, pants };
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
 * ampM is reach-limited so the linear stance sweep is never IK-clamped across any
 * body height. stridePerCycle = 2·ampM/duty is the metres advanced per cycle;
 * `physics.ts` couples cadence to it so plant velocity is zero. */
export const GAIT_WALK = {
  cycleRad: 6.4,
  duty: 0.58,
  ampM: 0.14,
  liftM: 0.048,
} as const;
export const GAIT_RUN = {
  cycleRad: 10.6,
  duty: 0.45,
  ampM: 0.14,
  liftM: 0.11,
} as const;
export const GAIT_PHASE_OFFSET = 0.16;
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

/** F8: subtle skeletal shoulder frame factor (±0.9%) so biacromial breadth stays well inside ±3% of 0.245/0.225·H. */
export function shoulderBreadthFactor(buildW: number): number {
  return 1 + (buildW - 1) * 0.06;
}

/** F8: outer biacromial shoulder half-width at `hScale` derived from `ANTHRO_PROPORTIONS`. */
export function biacromialHalfWidth(isFem: boolean, buildW: number, hScale: number): number {
  const ratio = isFem
    ? ANTHRO_PROPORTIONS.FEMALE_SHOULDER_RATIO
    : ANTHRO_PROPORTIONS.MALE_SHOULDER_RATIO;
  return 0.5 * ANTHRO_PROPORTIONS.CANON_HEIGHT_M * ratio * shoulderBreadthFactor(buildW) * hScale;
}

/** F5 + F8: torso silhouette half-width at the shoulder line (leaves 4 mm room after GARMENT_HULL_PAD so jacket shells never exceed biacromialHalf). */
export function shoulderTorsoHalfWidth(isFem: boolean, buildW: number, hScale: number): number {
  return biacromialHalfWidth(isFem, buildW, hScale) - 0.012 * hScale;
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
  isOutdoor?: boolean;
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
  /** G4: 3-node Verlet `[node1, node2]` `[dx, dy, dz]` displacements from neutral crown hang. */
  hairChainOffsets?: [Vec3, Vec3];
  /** US-019 (G4): 3-node Verlet chain `(dx, dz)` offsets for multi-segment hair swing. */
  hairChain?: [[number, number], [number, number], [number, number]];
  apronSwing?: number;
  /** G4: 4-node Verlet `[dx, dz]` cloth tip sway for aprons & cold-weather scarves. */
  apronChainOffset?: [number, number];
  /** H3: pre-quantized gaze yaw (rad, body-relative) toward the chat partner; undefined = wander. */
  chatGazeYaw?: number;
  /** H2: in-flight pose transition — joint targets are blended from `from` toward `pose`. */
  poseBlend?: PoseBlend;
  /** RS-106 / N1: discrete actor geometry LOD tier (0 = hero near, 1 = mid ~45% fewer verts, 2 = far silhouette). */
  lod?: ActorLod;
  /** US-009 / F2: optional camera distance in metres for near/far facial readability swap. */
  camDistM?: number;
};

export type CharacterDrawResult = {
  headPos: Vec3;
  aabbMin: Vec3;
  aabbMax: Vec3;
  steamOrigin?: Vec3;
  breathOrigin?: Vec3;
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
 * Deterministic asymmetrical human micro-stance for standing `idle` poses so two NPCs
 * standing side-by-side in a cafe or street never mirror identical mannequin arms.
 */
function computeIdleArmStance(
  idx: number,
  t: number,
  shBreadth: number,
  hipHalfLocal: number,
  hipY: number,
  namedActor: boolean,
): { l: Vec3; r: Vec3 } {
  const restX = Math.max(shBreadth + 0.032, hipHalfLocal + 0.028);
  if (!namedActor) {
    const subtleShift = Math.sin(t * 1.7 + idx) * 0.024;
    return {
      l: [-restX, hipY - 0.012 + subtleShift * 0.4, 0.03],
      r: [restX, hipY - 0.012 - subtleShift * 0.4, 0.03],
    };
  }
  const stHash = hash32(idx * 43 + 11);
  const variant = stHash % 5;
  const favRight = ((stHash >>> 4) & 1) === 0;
  const driftZ = Math.sin(t * (1.05 + (idx % 4) * 0.14) + idx * 1.7) * 0.012;
  const driftY = Math.sin(t * 1.65 + idx * 1.3) * 0.0045;

  let fav: Vec3;
  let off: Vec3;
  if (variant === 0) {
    // One thumb/hand relaxed forward near belt / front pocket, other arm hanging easy
    fav = [hipHalfLocal + 0.036, hipY + 0.062 + driftY, 0.095 + driftZ];
    off = [restX + 0.005, hipY - 0.012 - driftY, 0.028 - driftZ * 0.5];
  } else if (variant === 1) {
    // Forearm casually resting across lower waist/belt buckle, opposite arm relaxed
    fav = [0.116, hipY + 0.132 + driftY, 0.168 + driftZ];
    off = [restX + 0.008, hipY - 0.010 - driftY, 0.044 - driftZ * 0.4];
  } else if (variant === 2) {
    // Hand resting slightly back on outer hip, opposite hand relaxed slightly forward
    fav = [hipHalfLocal + 0.044, hipY + 0.082 + driftY, -0.014 + driftZ * 0.6];
    off = [restX, hipY - 0.008 - driftY, 0.072 - driftZ * 0.5];
  } else if (variant === 3) {
    // Low casual chest/jacket-lapel touch while waiting, other arm hanging naturally
    fav = [0.124, hipY + 0.188 + driftY, 0.182 + driftZ];
    off = [restX + 0.004, hipY - 0.014 - driftY, 0.038 - driftZ * 0.5];
  } else {
    // Subtle contralateral stance asymmetry (one hand drifted forward, one slightly back)
    fav = [restX - 0.006, hipY + 0.024 + driftY, 0.088 + driftZ];
    off = [restX + 0.008, hipY - 0.016 - driftY, -0.016 - driftZ * 0.6];
  }

  return favRight
    ? { l: [-off[0], off[1], off[2]], r: [fav[0], fav[1], fav[2]] }
    : { l: [-fav[0], fav[1], fav[2]], r: [off[0], off[1], off[2]] };
}

/**
 * H2: pure per-pose joint targets (wrist IK goals in local canon space + head pitch +
 * seatedness). Extracted from the pose branch so two poses can be blended at the joint
 * level — never at the vertex level (the I1 cache builds one mesh per key).
 */
export function poseJointTargets(
  pose: Pose,
  opts: { t: number; idx: number; shBreadth: number; stride: number; isRunning: boolean; isWalking: boolean; isRaining: boolean; seatHeight?: number; hScale: number; namedActor?: boolean },
): PoseJointTargets {
  const { t, idx, shBreadth, stride, isRunning, isWalking, isRaining, seatHeight, hScale, namedActor } = opts;
  const hipY = SEATED_POSES.has(pose) ? seatedHipY(seatHeight, hScale) : STAND_HIP_Y;
  const sit = SEATED_POSES.has(pose) ? 1 : 0;
  const subtleShift = Math.sin(t * 1.7 + idx) * 0.024;
  let l: Vec3 = [-(shBreadth + 0.028), hipY - 0.02 + subtleShift * 0.4, -stride * 0.18 + 0.03];
  let r: Vec3 = [shBreadth + 0.028, hipY - 0.02 - subtleShift * 0.4, stride * 0.18 + 0.03];
  if (pose === 'idle' && !sit) {
    const idleArms = computeIdleArmStance(idx, t, shBreadth, 0.098, hipY, Boolean(namedActor));
    l = idleArms.l;
    r = idleArms.r;
  }
  let headPitch = Math.sin(t * 1.1 + idx) * 0.025;

  if (isRunning) {
    l = [-(shBreadth + 0.02), hipY + 0.26, 0.18 - stride * 0.15];
    r = [shBreadth + 0.02, hipY + 0.26, 0.18 + stride * 0.15];
  } else if (isWalking) {
    if (isRaining) {
      r = [0.16, hipY + 0.36, 0.21];
      l = [-(shBreadth + 0.028), hipY + 0.02, 0.03 - stride * 0.10];
    } else {
      const swing = 0.275 * hScale * Math.sin(0.28);
      const sw = clamp(stride / 0.78, -1.2, 1.2);
      r = [shBreadth + 0.028, hipY + 0.02 - Math.abs(sw) * 0.012, 0.03 + swing * sw];
      l = [-(shBreadth + 0.028), hipY + 0.02 - Math.abs(sw) * 0.012, 0.03 - swing * sw];
    }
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
): CharacterDrawResult {
  const dna = resolveCharacterDna({
    channelNumber: spec.channelNumber,
    idx: spec.idx,
    name: spec.name,
    age: spec.age,
    role: spec.role,
    traits: spec.traits,
  });
  const anthro = measureAnthropometrics(dna, spec.scale);
  const garment = tailorGarmentPalette(spec.idx, spec.color);
  const cut = garmentCutFor({ role: spec.role, isApron: spec.isApron, apronColor: spec.apronColor, isPajamas: spec.isPajamas, pose: spec.pose });
  const fit = spec.isPajamas
    ? { coat: false, scarf: false, fan: false, lean: 0 }
    : wardrobeFor(spec.tempF, spec.windMph, spec.isRaining);

  const hScale = anthro.hScale;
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
  // Exact inverse of toWorld, so anything welded to the body can be expressed as a local
  // offset instead of re-deriving the yaw trig: routed through toWorld it turns with the
  // body, and a cached local-space build reproduces it vertex-for-vertex.
  const toLocal = (wx: number, wy: number, wz: number): Vec3 => [
    ((wx - x) * cy - (wz - z) * sy) / hScale,
    (wy - y) / hScale,
    ((wx - x) * sy + (wz - z) * cy) / hScale,
  ];
  /** World point offset from an anchored body point by an actor-local (dx, dy, dz). */
  const propAt = (anchor: Vec3, dx: number, dy: number, dz: number): Vec3 => {
    const l = toLocal(anchor[0], anchor[1], anchor[2]);
    return toWorld(l[0] + dx, l[1] + dy, l[2] + dz);
  };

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
  // Gate bespoke wearable accessories to named residents with role/traits so bare synthetic
  // regression specs (I2, F1, F4, F5, G6, H7) retain their exact baseline partitions & bounds.
  const hasResidentIdentity = Boolean(spec.name && (spec.role || (spec.traits && spec.traits.length > 0)));
  const roleTraitBlob = `${spec.role ?? ''} ${(spec.traits ?? []).join(' ')}`.toLowerCase();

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

  // F8: Somatotype & anthropometric shoulder breadth (computed up front for H2 joint-target blending)
  const buildW = buildWidthFor(dna.somatotype);
  const isFem = dna.gender === 'f';
  const shBreadth = anthro.glenohumeralHalfM / hScale;

  // H2: Resolve active joint-level pose blend + physical sit/stand transition arc.
  // Steady-state poses (poseBlend undefined or settled) take the exact unblended fast path.
  let activeFromTargets: PoseJointTargets | null = null;
  let blendW = 1;
  if (
    spec.poseBlend &&
    spec.poseBlend.from !== pose &&
    Number.isFinite(spec.poseBlend.w) &&
    spec.poseBlend.w > 0.001 &&
    spec.poseBlend.w < 0.999
  ) {
    blendW = clamp(spec.poseBlend.w, 0, 1);
    const makePoseOpts = (p: Pose) => ({
      t,
      idx: spec.idx,
      shBreadth,
      stride,
      isRunning: p === 'treadmill_run' || p === 'jog',
      isWalking: p === 'walk',
      isRaining: spec.isRaining,
      seatHeight: spec.seatHeight,
      hScale,
      namedActor: Boolean(spec.name),
    });
    let fromT = poseJointTargets(spec.poseBlend.from, makePoseOpts(spec.poseBlend.from));
    const baseB = spec.poseBlend.base;
    if (baseB && baseB.from !== spec.poseBlend.from && Number.isFinite(baseB.w) && baseB.w > 0.001 && baseB.w < 0.999) {
      const baseT = poseJointTargets(baseB.from, makePoseOpts(baseB.from));
      fromT = lerpPoseTargets(baseT, fromT, clamp(baseB.w, 0, 1));
    }
    activeFromTargets = fromT;
  }

  const targetSit = sitting ? 1 : 0;
  const sitBlend = activeFromTargets ? activeFromTargets.sit + (targetSit - activeFromTargets.sit) * blendW : targetSit;
  const isSitStandArc = activeFromTargets !== null && Math.abs(activeFromTargets.sit - targetSit) > 0.25 && sitBlend > 0.001 && sitBlend < 0.999;
  const sitStandBell = isSitStandArc ? Math.sin(sitBlend * Math.PI) : 0;

  // H7: layered idle micro-life — 0.18 Hz thoracic breath (±3.8 mm ribcage expansion),
  // 6–14 s contrapposto pelvic weight shift (±5.5 mm hip shift with spinal midline counter-tilt
  // so head mass stays centered over x = 0), hand fidget, and occasional watch/phone glance.
  const idleLife = IDLE_LIFE_POSES.has(pose);
  const idleBreath = idleLife && !sitting ? Math.sin(t * (Math.PI * 2 * 0.18) + spec.idx * 1.37) : 0;
  const idleShiftPeriod = 6 + (spec.idx % 9) * 0.9;
  const idleHipShiftX =
    idleLife && !sitting ? Math.sin((t * Math.PI * 2) / idleShiftPeriod + spec.idx * 1.1) * 0.0055 : 0;

  const bob = isRunning
    ? Math.abs(Math.sin(gaitPhase)) * 0.052
    : isWalking
      ? Math.abs(Math.sin(gaitPhase)) * 0.026
      : pose === 'workout'
        ? Math.abs(Math.sin(t * 5.0)) * 0.045
        : pose === 'yoga_stretch'
          ? Math.sin(t * 1.4) * 0.035
          : sitting
            ? Math.sin(t * 1.9 + spec.idx) * 0.002
            : Math.sin(t * 1.9 + spec.idx) * 0.006;

  const hipSwayX = isWalking ? Math.cos(gaitPhase) * 0.018 : idleHipShiftX;
  const torsoSwayX =
    pose === 'yoga_stretch'
      ? Math.sin(t * 1.35 + spec.idx) * 0.065
      : pose === 'wipe_counter' || pose === 'cook'
        ? Math.sin(t * 3.8 + spec.idx) * 0.028
        : pose === 'speak_pulpit' || pose === 'chat' || pose === 'sit_chat'
          ? Math.sin(t * 2.3 + spec.idx) * 0.018
          : idleHipShiftX !== 0
            ? -idleHipShiftX / 0.742
            : -hipSwayX * 0.6;

  const leanZ =
    (isRunning
      ? 0.12
      : fit.lean > 0 && isWalking
        ? fit.lean * 0.85
        : pose === 'type_desk' || pose === 'work' || pose === 'cook' || pose === 'wipe_counter'
          ? 0.055
          : 0) +
    // H2: natural forward trunk counter-balance ("nose over knees") during sit-down / stand-up arcs.
    (sitting ? 0.14 : 0.17) * sitStandBell +
    // G6: cold shoulder hunch below 45 °F (standing/walking, not seated).
    (spec.tempF !== undefined && spec.tempF < 45 && !sitting && !isRunning ? 0.035 : 0) +
    (spec.leanAccel ?? 0);

  // EW4: warm summer outdoor exertion sheen (> 88°F outdoors lowers skin roughness 0.47 -> 0.34)
  const hotOutdoorSheen = (spec.tempF ?? 65) > 88 && spec.isOutdoor !== false;
  const skinRoughness = hotOutdoorSheen ? 0.34 : 0.47;
  // Materials matched to biometric DNA
  const skinMat: MatSpec = {
    color: dna.skinHex,
    mat: MAT.CHARACTER,
    roughness: skinRoughness,
    metallic: dna.melanin,
  };
  const pjTop = liftGarmentHex(shiftHue(garment.shirt, 12, 0.38, 0.74), 0.20);
  const pjBot = liftGarmentHex(shiftHue(garment.shirt, 22, 0.32, 0.56), 0.185);
  const topHex = liftGarmentHex(
    spec.isPajamas
      ? pjTop
      : fit.coat
        ? shiftHue(garment.shirt, 0, 0.48, 0.58)
        : garment.shirt,
    0.185,
  );
  // Worker G1 shader roughness contract on MAT.CHARACTER:
  //   0.62..0.69 = supple leather, 0.70..0.79 = denim/twill/chino, 0.80..0.95 = soft knit/cotton tee
  const shirtRough = (hash32(spec.idx * 19 + 3) % 2 === 0) ? 0.84 : 0.74;
  const torsoMat: MatSpec = {
    color: topHex,
    mat: spec.isPajamas ? MAT.FABRIC : MAT.CHARACTER,
    roughness: spec.isPajamas ? 0.85 : shirtRough,
  };
  // F5: bartenders get a waistcoat shell and office roles get a blazer even when the
  // palette rolled no jacket — the cut, not colour, carries the silhouette.
  const wantsLayer = fit.coat || garment.jacket !== null || cut === 'office' || cut === 'bartender' || cut === 'medical';
  const rawLayerHex = fit.coat
    ? shiftHue(topHex, -8, 0.52, 0.50)
    : cut === 'bartender'
      ? shiftHue(topHex, 0, 0.32, 0.36)
      : (garment.jacket ?? shiftHue(topHex, -10, 0.42, 0.48));
  const layerHex = liftGarmentHex(rawLayerHex, 0.185);
  const outerRough =
    cut === 'office' || cut === 'bartender'
      ? 0.74
      : fit.coat
        ? 0.68
        : garment.jacketRough;
  const layerMat: MatSpec | null =
    !spec.isPajamas && !isAthleticPose && wantsLayer
      ? {
          color: layerHex,
          mat: MAT.FABRIC,
          roughness: Math.max(0.64, outerRough),
        }
      : null;
  const effectiveOuterTopHex = layerMat ? layerHex : topHex;
  const resolvedPantsHex = spec.isPajamas
    ? pjBot
    : isAthleticPose
      ? ensureTopBottomContrast(effectiveOuterTopHex, '#2d3644', spec.idx * 7 + 1)
      : ensureTopBottomContrast(effectiveOuterTopHex, garment.pants, spec.idx * 13 + 5);
  const pantsMat: MatSpec = {
    color: resolvedPantsHex,
    mat: MAT.FABRIC,
    roughness: isAthleticPose ? 0.82 : 0.75,
  };
  const innerShirtHex = layerMat
    ? pickContrastingInnerShirt(layerHex, hash32(spec.idx * 29 + 11))
    : topHex;
  const innerShirtMat: MatSpec = {
    color: innerShirtHex,
    mat: MAT.CHARACTER,
    roughness: 0.84,
  };
  const outerDetailMat: MatSpec = {
    color: effectiveOuterTopHex,
    mat: MAT.CHARACTER,
    roughness: Math.max(0.64, outerRough),
  };
  const collarMat: MatSpec = {
    color: liftGarmentHex(shiftHue(effectiveOuterTopHex, 0, 0.78, 0.92), 0.19),
    mat: MAT.FABRIC,
    roughness: layerMat ? Math.max(0.66, outerRough) : 0.84,
  };

  // True 1:7.5 vertical joint heights (in normalized 1.70m canon space)
  const standHipY = 0.85;
  const targetSeatedHipY = seatedHipY(spec.seatHeight, hScale);
  const hipY = activeFromTargets
    ? standHipY + (targetSeatedHipY - standHipY) * sitBlend
    : sitting
      ? targetSeatedHipY
      : standHipY;
  const hipArcZ = -0.042 * sitStandBell;

  const bp = (lx: number, ly: number, lz: number): Vec3 => {
    const relY = Math.max(0, ly - hipY);
    return toWorld(lx + hipSwayX + relY * torsoSwayX, ly + bob, lz + hipArcZ + relY * leanZ);
  };

  // --- 1. 2-BONE IK ANATOMICAL LEGS & SCULPTED FOOTWEAR ---
  const actorLod: ActorLod = spec.lod ?? 0;
  const headLod =
    actorLod === 2
      ? 2
      : actorLod === 1
        ? 1
        : spec.camDistM !== undefined
          ? faceLodForDistance(spec.camDistM)
          : 'near';
  const gaitWave = Math.sin(gaitPhase + 0.38);

  const hipHalfX = (isFem ? 0.094 : 0.098) * (0.85 + 0.15 * buildW);
  const femurLen = anthro.femurLenM; // F8: exact 0.53:0.47 femur:tibia over 0.830*hScale reach
  const tibiaLen = anthro.tibiaLenM;
  const poleFwd: Vec3 = [sy, 0.12, cy]; // Knee bends naturally forward (+Z local)

  const shoeHash = hash32(spec.idx * 67 + 19);
  const sneakerPalettes: readonly { upper: string; cap: string; tab: string; sole: string; rough: number }[] = [
    { upper: '#283a52', cap: '#dcd7cc', tab: '#cfc8bc', sole: '#dcd7cc', rough: 0.76 }, // Navy suede + off-white court sole
    { upper: '#d8d2c6', cap: '#eae4d8', tab: '#364458', sole: '#dcd7cc', rough: 0.66 }, // Classic white leather + navy tab
    { upper: '#334638', cap: '#dcd7cc', tab: '#9c7853', sole: '#9e7348', rough: 0.76 }, // Forest suede + gum outsole
    { upper: '#2e343e', cap: '#dcd7cc', tab: '#8c929a', sole: '#dcd7cc', rough: 0.76 }, // Charcoal canvas + off-white shell toe
    { upper: '#5c2830', cap: '#dfd8cc', tab: '#dfd8cc', sole: '#dcd7cc', rough: 0.76 }, // Burgundy runner + cream trim
    { upper: '#8a6849', cap: '#dfd8cc', tab: '#3b2a22', sole: '#9e7348', rough: 0.76 }, // Tan suede + gum rubber welt
  ];
  const bootPalettes: readonly { upper: string; cap: string; tab: string; sole: string }[] = [
    { upper: '#3b2a22', cap: '#2f211b', tab: '#2c201a', sole: '#9e7348' }, // Espresso full-grain + gum welt
    { upper: '#6e472b', cap: '#57361f', tab: '#3b2a22', sole: '#9e7348' }, // Cognac work boot + stacked welt
    { upper: '#3a4535', cap: '#2e372a', tab: '#2b3228', sole: '#8f6740' }, // Olive suede boot + crepe welt
  ];
  const loaferPalettes: readonly { upper: string; cap: string; tab: string; sole: string }[] = [
    { upper: '#3b2a22', cap: '#4a352a', tab: '#32231c', sole: '#9e7348' }, // Espresso calfskin loafer
    { upper: '#6f482c', cap: '#5c3b23', tab: '#4a301d', sole: '#9e7348' }, // Saddle tan penny loafer
    { upper: '#273549', cap: '#32435c', tab: '#243042', sole: '#dcd7cc' }, // Navy suede deck loafer
  ];

  const emitSculptedShoe = (ankleW: Vec3, footPitch = 0, shoeGroundVy?: number) => {
    const style = shoeStyleFor(spec.idx, isAthleticPose, spec.role);
    if (spec.isPajamas) {
      appendSculptedFootwear3D(mb, {
        ankleW,
        yaw,
        hScale,
        footPitch,
        shoeGroundVy,
        style: 'loafer',
        actorLod,
        upperHex: '#6e6259',
        upperRoughness: 0.82,
        soleHex: '#524942',
        heelTabHex: '#5c524a',
        toeCapHex: '#6e6259',
        tongueHex: '#6e6259',
        isPajamas: true,
      });
      return;
    }
    if (style === 'boot') {
      const p = bootPalettes[shoeHash % bootPalettes.length];
      appendSculptedFootwear3D(mb, {
        ankleW,
        yaw,
        hScale,
        footPitch,
        shoeGroundVy,
        style,
        actorLod,
        upperHex: p.upper,
        upperRoughness: 0.66,
        soleHex: p.sole,
        heelTabHex: p.tab,
        toeCapHex: p.cap,
        tongueHex: p.tab,
      });
    } else if (style === 'loafer') {
      const p = loaferPalettes[shoeHash % loaferPalettes.length];
      appendSculptedFootwear3D(mb, {
        ankleW,
        yaw,
        hScale,
        footPitch,
        shoeGroundVy,
        style,
        actorLod,
        upperHex: p.upper,
        upperRoughness: 0.66,
        soleHex: p.sole,
        heelTabHex: p.tab,
        toeCapHex: p.cap,
        tongueHex: p.cap,
      });
    } else {
      const p = isAthleticPose
        ? sneakerPalettes[1]
        : sneakerPalettes[shoeHash % sneakerPalettes.length];
      appendSculptedFootwear3D(mb, {
        ankleW,
        yaw,
        hScale,
        footPitch,
        shoeGroundVy,
        style: 'sneaker',
        actorLod,
        upperHex: p.upper,
        upperRoughness: p.rough,
        soleHex: p.sole,
        heelTabHex: p.tab,
        toeCapHex: p.cap,
        tongueHex: '#dcd7cc',
      });
    }
  };

  for (const side of [-1, 1] as const) {
    // H1: pelvis rotation 4° (forward hip on the lead leg) + pelvic list 3° (swing-side
    // hip drops) around the vertical axis, phase-locked to the stride wave.
    const pelvisYaw = isWalking || isRunning ? ((4 * Math.PI) / 180) * gaitWave : 0;
    const pelvisList = isWalking || isRunning ? -side * (hipHalfX * 0.0523) * gaitWave : 0;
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

    if (isSitStandArc) {
      // H2: Smooth sit-down / stand-up knee-bend arc with soles planted on the floor (zero chair clipping).
      const isHighStool = (spec.seatHeight ?? 0.53) > 0.65;
      const seatAnkleY = isHighStool ? 0.24 / hScale : 0.070;
      const seatAnkleZ = isHighStool ? 0.24 : 0.35;
      const ankleZ = seatAnkleZ * sitBlend;
      const probeW = toWorld(side * hipHalfX, 0, ankleZ);
      const groundLocal = spec.groundYAt ? clamp(spec.groundYAt(probeW[0], probeW[2]) - y, -0.02, 0.3) : 0;
      const ankleY = (groundLocal + 0.070) * (1 - sitBlend) + seatAnkleY * sitBlend;
      const ankleGoalW = toWorld(side * (hipHalfX + 0.018 * sitBlend), ankleY, ankleZ);
      const ik = solveTwoBoneIK(hipW, ankleGoalW, poleFwd, femurLen, tibiaLen);
      midJointW = ik.mid;
      endAnkleW = ik.end;
      shoeGroundVy = -0.070 * hScale;
    } else if (sitting) {
      // Explicit seated anatomical thigh (resting horizontally on cushion) -> knee -> vertical calf -> floor!
      const isHighStool = (spec.seatHeight ?? 0.53) > 0.65;
      const kneeLocalY = hipY + 0.012;
      const kneeLocalZ = isHighStool ? 0.27 : 0.34;
      // G1: planted sole = ankle − 0.070·h → ankle at 0.070 puts sole Y on the floor.
      const ankleLocalY = isHighStool ? 0.24 / hScale : 0.070;
      const ankleLocalZ = isHighStool ? 0.24 : 0.35;
      midJointW = toWorld(side * (hipHalfX + 0.018), kneeLocalY, kneeLocalZ);
      endAnkleW = toWorld(side * (hipHalfX + 0.018), ankleLocalY, ankleLocalZ);
    } else if (isWalking || isRunning) {
      // H1: 4-phase gait cycle (contact → down → passing → up). Each foot's local phase
      // fp ∈ [0,1) runs stance over [0, duty) and swing over [duty, 1); the right foot is
      // offset half a cycle. Stance sweeps backwards LINEARLY in world metres at exactly
      // gaitStridePerCycle, so its ground velocity is zero — no glide. Swing returns the
      // foot with a sine lift and C0-continuous plantarflexion -> dorsiflexion pitch.
      const cyc = isRunning ? GAIT_RUN : GAIT_WALK;
      const fp = norm01(gaitPhase / (2 * Math.PI) - GAIT_PHASE_OFFSET + (side === -1 ? 0 : 0.5));
      let footZ: number;
      let lift = 0;
      if (fp < cyc.duty) {
        const u = fp / cyc.duty;
        footZ = cyc.ampM - 2 * cyc.ampM * u;
        const sFrac = 0.20;
        const tStart = 0.70;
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
        footPitch =
          u <= 0.55
            ? GAIT_TOEOFF_RAD * (1 - smoothstep(0, 0.55, u))
            : GAIT_STRIKE_RAD * smoothstep(0.55, 1.0, u);
      }
      const ankleZ = (footZ * spec.scale) / hScale;
      const probeW = toWorld(side * hipHalfX, 0, ankleZ);
      const groundLocal = spec.groundYAt ? clamp(spec.groundYAt(probeW[0], probeW[2]) - y, -0.02, 0.3) : 0;
      const footBaseY = groundLocal + lift;
      const footY = footBaseY + 0.070;
      const ankleGoalW = toWorld(side * hipHalfX, footY, ankleZ);
      const ik = solveTwoBoneIK(hipW, ankleGoalW, poleFwd, femurLen, tibiaLen);
      midJointW = ik.mid;
      endAnkleW = ik.end;
      shoeGroundVy = (footBaseY - footY) * hScale;
    } else {
      // Standing non-gait poses: plant both shoes symmetrically on the ground at z = 0
      // (with subtle lunge offset during active workout curls).
      const standFootZ = pose === 'workout' ? side * stride * 0.12 : 0;
      const probeW = toWorld(side * hipHalfX, 0, standFootZ);
      const groundLocal = spec.groundYAt ? clamp(spec.groundYAt(probeW[0], probeW[2]) - y, -0.02, 0.3) : 0;
      const footY = groundLocal + 0.070;
      const ankleGoalW = toWorld(side * hipHalfX, footY, standFootZ);
      const ik = solveTwoBoneIK(hipW, ankleGoalW, poleFwd, femurLen, tibiaLen);
      midJointW = ik.mid;
      endAnkleW = ik.end;
      shoeGroundVy = -0.070 * hScale;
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

    if (actorLod === 2) {
      mb.addSuperellipsoidLoft(
        [
          { c: hipW, rx: 0.072 * buildW * hScale, rz: 0.076 * buildW * hScale, exp: 0.92, yaw },
          { c: midJointW, rx: 0.052 * hScale, rz: 0.054 * hScale, exp: 0.90, yaw },
          { c: endAnkleW, rx: 0.039 * hScale, rz: 0.041 * hScale, exp: 0.88, yaw },
        ],
        6,
        pantsMat,
        true,
        false,
        false,
      );
    } else if (actorLod === 1) {
      mb.addSuperellipsoidLoft(
        [
          { c: hipW, rx: 0.072 * buildW * hScale, rz: 0.076 * buildW * hScale, exp: 0.92, yaw },
          { c: midJointW, rx: 0.052 * hScale, rz: 0.054 * hScale, exp: 0.90, yaw },
          { c: upperCalf, rx: 0.053 * hScale, rz: 0.056 * hScale, exp: 0.92, yaw },
          { c: endAnkleW, rx: 0.039 * hScale, rz: 0.041 * hScale, exp: 0.88, yaw },
        ],
        8,
        pantsMat,
        true,
        false,
        false,
      );
    } else {
      mb.addSuperellipsoidLoft(
        [
          { c: hipW, rx: 0.072 * buildW * hScale, rz: 0.076 * buildW * hScale, exp: 0.92, yaw },
          { c: midThigh, rx: 0.064 * buildW * hScale, rz: 0.068 * buildW * hScale, exp: 0.92, yaw },
          { c: midJointW, rx: 0.052 * hScale, rz: 0.054 * hScale, exp: 0.90, yaw },
          { c: upperCalf, rx: 0.053 * hScale, rz: 0.056 * hScale, exp: 0.92, yaw },
          { c: endAnkleW, rx: 0.039 * hScale, rz: 0.041 * hScale, exp: 0.88, yaw },
        ],
        10,
        pantsMat,
        true,
        false,
        false,
      );
      // Tailored trouser ankle hem cuff lip right above the shoe collar (lod=0)
      if (!spec.isPajamas) {
        const shinDx = midJointW[0] - endAnkleW[0];
        const shinDy = midJointW[1] - endAnkleW[1];
        const shinDz = midJointW[2] - endAnkleW[2];
        const shinLen = Math.hypot(shinDx, shinDy, shinDz) || 1;
        const ux = shinDx / shinLen;
        const uy = shinDy / shinLen;
        const uz = shinDz / shinLen;
        const cuffBot: Vec3 = [
          endAnkleW[0] + ux * 0.005 * hScale,
          endAnkleW[1] + uy * 0.005 * hScale,
          endAnkleW[2] + uz * 0.005 * hScale,
        ];
        const cuffTop: Vec3 = [
          endAnkleW[0] + ux * 0.030 * hScale,
          endAnkleW[1] + uy * 0.030 * hScale,
          endAnkleW[2] + uz * 0.030 * hScale,
        ];
        const cuffMat: MatSpec = {
          color: liftGarmentHex(shiftHue(resolvedPantsHex, 0, 0.94, 0.90), 0.175),
          mat: MAT.FABRIC,
          roughness: 0.76,
        };
        mb.addSuperellipsoidLoft(
          [
            { c: cuffBot, rx: 0.043 * hScale, rz: 0.045 * hScale, exp: 0.88, yaw },
            { c: cuffTop, rx: 0.0425 * hScale, rz: 0.0445 * hScale, exp: 0.88, yaw },
          ],
          8,
          cuffMat,
          true,
          false,
          true,
        );
      }
    }
    emitSculptedShoe(endAnkleW, footPitch, shoeGroundVy);
  }

  // --- 2. SUPERELLIPSOID ANATOMICAL PELVIS, RIBCAGE, CHEST, SHOULDERS & COLLAR ---
  const hipRx = anthro.hipBreadthM * 0.5;
  const hipRz = (isFem ? 0.112 : 0.106) * buildW * hScale;
  const waistRx = hipRx * (isFem ? 0.78 : 0.83);
  const waistRz = (isFem ? 0.092 : 0.102) * buildW * hScale;
  const chestBreath = idleBreath * 0.0038 * hScale;
  const chestRx = shoulderTorsoHalfWidth(isFem, buildW, hScale) * 0.88 + chestBreath;
  const chestRz = (isFem ? 0.116 : 0.114) * buildW * hScale + chestBreath;

  // Pelvis / Trouser seat Seat Loft
  mb.addSuperellipsoidLoft(
    actorLod === 2
      ? [
          { c: bp(0, hipY - 0.04, -0.006), rx: hipRx * 0.94, rz: hipRz * 0.96, exp: 0.88, yaw },
          { c: bp(0, hipY + 0.075, 0.0), rx: waistRx * 1.05, rz: waistRz * 1.04, exp: 0.86, yaw },
        ]
      : [
          { c: bp(0, hipY - 0.04, -0.006), rx: hipRx * 0.94, rz: hipRz * 0.96, exp: 0.88, yaw },
          { c: bp(0, hipY + 0.02, -0.008), rx: hipRx, rz: hipRz * 1.04, exp: 0.88, yaw },
          { c: bp(0, hipY + 0.075, 0.0), rx: waistRx * 1.05, rz: waistRz * 1.04, exp: 0.86, yaw },
        ],
    actorLod === 2 ? 6 : actorLod === 1 ? 10 : 12,
    pantsMat,
    false,
    true,
    false,
  );

  // 3D Waistband, Supple Leather Belt, Brushed Metallic Buckle & Back Trouser Welt Pockets (lod=0)
  if (actorLod === 0 && !spec.isPajamas && !isAthleticPose) {
    const pocketMat: MatSpec = {
      color: liftGarmentHex(shiftHue(resolvedPantsHex, 0, 0.95, 0.88), 0.175),
      mat: MAT.FABRIC,
      roughness: 0.76,
    };
    for (const pSide of [-1, 1] as const) {
      const wpPos = bp((pSide * hipRx * 0.48) / hScale, hipY + 0.016, -(hipRz * 1.02) / hScale - 0.004);
      mb.addBox(
        wpPos[0],
        wpPos[1],
        wpPos[2],
        0.052 * hScale,
        0.048 * hScale,
        0.009 * hScale,
        pocketMat,
        [-0.06, yaw + pSide * 0.14, 0],
      );
    }

    const beltHex = (spec.idx % 2 === 0) ? GTA_STREET_SWATCHES.espressoLeather : '#563924';
    mb.addSuperellipsoidLoft(
      [
        { c: bp(0, hipY + 0.060, 0), rx: waistRx * 1.056, rz: waistRz * 1.056, exp: 0.86, yaw },
        { c: bp(0, hipY + 0.075, 0), rx: waistRx * 1.064, rz: waistRz * 1.064, exp: 0.86, yaw },
        { c: bp(0, hipY + 0.090, 0), rx: waistRx * 1.048, rz: waistRz * 1.048, exp: 0.86, yaw },
      ],
      12,
      { color: beltHex, mat: MAT.MATTE, roughness: 0.65 },
    );
    const keeper = bp(-0.032, hipY + 0.075, (waistRz * 1.066) / hScale);
    mb.addBox(
      keeper[0],
      keeper[1],
      keeper[2],
      0.010 * hScale,
      0.031 * hScale,
      0.012 * hScale,
      { color: beltHex, mat: MAT.MATTE, roughness: 0.65 },
      [0, yaw, 0],
    );

    const buckleMat: MatSpec = {
      color: (spec.idx % 3 === 1) ? '#c8d0d8' : '#cfa84e',
      mat: MAT.METAL,
      roughness: 0.22,
      metallic: 0.9,
    };
    const bkZ = (waistRz * 1.072) / hScale;
    const bkTop = bp(0, hipY + 0.088, bkZ);
    const bkBot = bp(0, hipY + 0.062, bkZ);
    const bkPin = bp(0.002, hipY + 0.075, bkZ + 0.002);
    mb.addBox(bkTop[0], bkTop[1], bkTop[2], 0.042 * hScale, 0.007 * hScale, 0.010 * hScale, buckleMat, [0, yaw, 0]);
    mb.addBox(bkBot[0], bkBot[1], bkBot[2], 0.042 * hScale, 0.007 * hScale, 0.010 * hScale, buckleMat, [0, yaw, 0]);
    mb.addBox(bkPin[0], bkPin[1], bkPin[2], 0.038 * hScale, 0.005 * hScale, 0.011 * hScale, buckleMat, [0, yaw, 0]);
  }

  // Sculpted non-circular anatomical torso (uses tailored overshirt/jacket directly so zero layer Z-fighting!)
  // F5: the garment hull is the torso hull pushed out by one constant 6–10 mm pad (never a
  // separate floating primitive), with a bartender waistcoat tuck and a somatotype-scaled hem flare.
  const chestFwd = isFem ? 0.014 : 0.008;
  const jacketShell = layerMat !== null;
  const outerTorsoMat =
    actorLod === 2
      ? { color: (jacketShell ? layerMat : torsoMat).color, mat: MAT.FABRIC, roughness: 0.76 }
      : jacketShell
        ? layerMat
        : torsoMat;
  const vestTuck = cut === 'bartender' ? 0.94 : 1.0;
  const hemFlare = 0.004 * buildW * hScale;
  mb.addSuperellipsoidLoft(
    actorLod === 2
      ? [
          { c: bp(0, hipY + 0.085, 0.0), rx: paddedRadius(waistRx * 1.04 + hemFlare, jacketShell), rz: paddedRadius(waistRz * 1.04 + hemFlare, jacketShell), exp: 0.86, yaw },
          { c: bp(0, hipY + 0.29, chestFwd), rx: paddedRadius(chestRx * 0.96, jacketShell), rz: paddedRadius(chestRz * 1.02, jacketShell), exp: 0.84, yaw },
          { c: bp(0, hipY + 0.47, -0.004), rx: paddedRadius(shoulderTorsoHalfWidth(isFem, buildW, hScale), jacketShell), rz: paddedRadius(chestRz * 0.86, jacketShell), exp: 0.80, yaw },
          { c: bp(0, hipY + 0.62, -0.002), rx: 0.052 * hScale, rz: 0.050 * hScale, exp: 0.92, yaw },
        ]
      : [
          { c: bp(0, hipY + 0.085, 0.0), rx: paddedRadius(waistRx * 1.04 + hemFlare, jacketShell), rz: paddedRadius(waistRz * 1.04 + hemFlare, jacketShell), exp: 0.86, yaw },
          { c: bp(0, hipY + 0.17, 0.003), rx: paddedRadius(waistRx * vestTuck, jacketShell), rz: paddedRadius(waistRz * vestTuck, jacketShell), exp: 0.86, yaw },
          { c: bp(0, hipY + 0.29, chestFwd), rx: paddedRadius(chestRx * 0.96, jacketShell), rz: paddedRadius(chestRz * 1.02, jacketShell), exp: 0.84, yaw },
          { c: bp(0, hipY + 0.39, chestFwd * 0.7), rx: paddedRadius(chestRx * 1.04, jacketShell), rz: paddedRadius(chestRz, jacketShell), exp: 0.82, yaw },
          { c: bp(0, hipY + 0.47, -0.004), rx: paddedRadius(shoulderTorsoHalfWidth(isFem, buildW, hScale), jacketShell), rz: paddedRadius(chestRz * 0.86, jacketShell), exp: 0.80, yaw },
          { c: bp(0, hipY + 0.525, -0.006), rx: 0.068 * hScale, rz: 0.062 * hScale, exp: 0.92, yaw },
        ],
    actorLod === 2 ? 6 : actorLod === 1 ? 12 : 14,
    outerTorsoMat,
    false,
    false,
    true,
  );

  // Multi-layer open-front outerwear: contrasting inner crew/Henley/oxford shirt + sculpted open jacket lapels & zipper/button trim (lod=0)
  const layerStyleHash = hash32(spec.idx * 53 + 9);
  const hasFoldedHood =
    actorLod === 0 &&
    jacketShell &&
    !spec.isApron &&
    !spec.isPajamas &&
    !fit.scarf &&
    cut !== 'office' &&
    cut !== 'chef' &&
    cut !== 'medical' &&
    (outerRough >= 0.80 || layerStyleHash % 100 < 28);

  if (actorLod === 0 && jacketShell && !spec.isApron && !spec.isPajamas) {
    const fWaistZ = (paddedRadius(waistRz * vestTuck, true)) / hScale + 0.005;
    const fMidZ = chestFwd + (paddedRadius(chestRz * 1.02, true)) / hScale + 0.005;
    const fTopZ = chestFwd * 0.5 + (paddedRadius(chestRz * 0.90, true)) / hScale + 0.004;

    // 1. Contrasting inner crew-neck tee / Henley / oxford visible down the open center chest (~85 mm wide)
    mb.addSuperellipsoidLoft(
      [
        { c: bp(0, hipY + 0.098, fWaistZ - 0.002), rx: 0.043 * hScale, rz: 0.008 * hScale, exp: 0.72, yaw },
        { c: bp(0, hipY + 0.24, fMidZ), rx: 0.044 * hScale, rz: 0.009 * hScale, exp: 0.72, yaw },
        { c: bp(0, hipY + 0.38, fMidZ - 0.001), rx: 0.043 * hScale, rz: 0.009 * hScale, exp: 0.72, yaw },
        { c: bp(0, hipY + 0.495, fTopZ - 0.006), rx: 0.038 * hScale, rz: 0.007 * hScale, exp: 0.74, yaw },
      ],
      8,
      innerShirtMat,
      true,
      true,
      true,
    );

    // Inner crew-neck / Henley collar rib visible inside the open jacket throat
    const innerColPos = bp(0, hipY + 0.506, 0.010);
    mb.addTorus(innerColPos[0], innerColPos[1], innerColPos[2], 0.050 * hScale, 0.0065 * hScale, 10, 5, innerShirtMat, [0.20, yaw, 0]);

    if (layerStyleHash % 2 === 0) {
      // Henley / button-down center placket strip down the inner shirt
      const plk = bp(0, hipY + 0.41, fMidZ + 0.007);
      mb.addBox(
        plk[0],
        plk[1],
        plk[2],
        0.013 * hScale,
        0.15 * hScale,
        0.006 * hScale,
        { color: liftGarmentHex(shiftHue(innerShirtHex, 0, 0.92, 0.90), 0.18), mat: MAT.CHARACTER, roughness: 0.80 },
        [-0.06, yaw, 0],
      );
    }

    // 2. Sculpted left & right open jacket lapels / folded front panels (`MAT.CHARACTER` matching leather/denim/knit roughness)
    for (const lSide of [-1, 1] as const) {
      mb.addSuperellipsoidLoft(
        [
          { c: bp(lSide * 0.050, hipY + 0.10, fWaistZ + 0.003), rx: 0.016 * hScale, rz: 0.010 * hScale, exp: 0.72, yaw },
          { c: bp(lSide * 0.054, hipY + 0.28, fMidZ + 0.005), rx: 0.020 * hScale, rz: 0.011 * hScale, exp: 0.72, yaw },
          { c: bp(lSide * 0.062, hipY + 0.47, fTopZ + 0.002), rx: 0.024 * hScale, rz: 0.012 * hScale, exp: 0.70, yaw },
        ],
        8,
        outerDetailMat,
        true,
        true,
        true,
      );
    }

    // 3. Brushed zipper track OR tailored jacket buttons along the open front edge
    const trimMetal: MatSpec = { color: '#c4ccd4', mat: MAT.METAL, roughness: 0.24, metallic: 0.88 };
    if (outerRough < 0.70 || hasFoldedHood) {
      for (const zSide of [-1, 1] as const) {
        const zp = bp(zSide * 0.041, hipY + 0.28, fMidZ + 0.006);
        mb.addBox(zp[0], zp[1], zp[2], 0.0045 * hScale, 0.34 * hScale, 0.006 * hScale, trimMetal, [0, yaw, 0]);
      }
    } else {
      for (const byOff of [0.16, 0.26, 0.36]) {
        const bt = bp(0.048, hipY + byOff, fMidZ + 0.009);
        mb.addCylinder(bt[0], bt[1], bt[2], 0.0055 * hScale, 0.0055 * hScale, 0.004 * hScale, 6, trimMetal, [Math.PI * 0.5, yaw, 0]);
      }
    }
  } else if (actorLod === 0 && jacketShell) {
    // Apron-covered outer jacket still shows upper V-throat inner shirt above the bib
    const pl = bp(0, hipY + 0.44, (chestRz * vestTuck + GARMENT_HULL_PAD) / hScale + 0.005);
    mb.addBox(pl[0], pl[1], pl[2], 0.068 * hScale, 0.12 * hScale, 0.014 * hScale, innerShirtMat, [0, yaw, 0]);
  }

  // 360-degree Tailored Neckline: Folded Streetwear Hoodie Hood, Turned Stand Jacket Collar, or Ribbed Crew Collar (lod=0)
  if (actorLod === 0) {
    if (hasFoldedHood) {
      // Draped hoodie collar ring wrapping sides + nape AND sculpted folded back hood pouch (reads crisply from Close cam behind!)
      const hdRing = bp(0, hipY + 0.518, -0.014);
      mb.addTorus(hdRing[0], hdRing[1], hdRing[2], 0.074 * hScale, 0.020 * hScale, 12, 5, collarMat, [0.24, yaw, 0]);
      const backZ = -(chestRz * 0.88 + GARMENT_HULL_PAD) / hScale;
      mb.addSuperellipsoidLoft(
        [
          { c: bp(0, hipY + 0.515, backZ - 0.008), rx: 0.078 * hScale, rz: 0.024 * hScale, exp: 0.80, yaw },
          { c: bp(0, hipY + 0.455, backZ - 0.026), rx: 0.082 * hScale, rz: 0.030 * hScale, exp: 0.78, yaw },
          { c: bp(0, hipY + 0.395, backZ - 0.014), rx: 0.044 * hScale, rz: 0.016 * hScale, exp: 0.84, yaw },
        ],
        8,
        collarMat,
        true,
        false,
        true,
      );
    } else if (jacketShell && !spec.isPajamas) {
      // Tailored stand/spread jacket collar wrapping cleanly around the back & sides of the neck
      mb.addSuperellipsoidLoft(
        [
          { c: bp(0, hipY + 0.512, -0.006), rx: 0.066 * hScale, rz: 0.064 * hScale, exp: 0.88, yaw },
          { c: bp(0, hipY + 0.540, -0.010), rx: 0.072 * hScale, rz: 0.068 * hScale, exp: 0.88, yaw },
        ],
        12,
        collarMat,
        false,
        false,
        false,
      );
      const colRoll = bp(0, hipY + 0.536, -0.008);
      mb.addTorus(colRoll[0], colRoll[1], colRoll[2], 0.068 * hScale, 0.0105 * hScale, 12, 5, collarMat, [0.16, yaw, 0]);
    } else {
      // Crisp ribbed crew-neck / shirt collar wrapping 360 degrees around neck base
      const colPos = bp(0, hipY + 0.514, 0.002);
      mb.addTorus(colPos[0], colPos[1], colPos[2], 0.058 * hScale, 0.0095 * hScale, 12, 6, collarMat, [0.14, yaw, 0]);
    }
  }

  if (actorLod < 2) {
    const neckRadius = (isFem ? 0.046 : 0.054) * hScale;
    mb.addSuperellipsoidLoft(
      [
        { c: bp(0, hipY + 0.51, -0.006), rx: neckRadius * 1.12, rz: neckRadius * 1.08, yaw },
        { c: bp(0, hipY + 0.58, -0.002), rx: neckRadius * 0.95, rz: neckRadius * 0.96, yaw },
        { c: bp(0, hipY + 0.65, 0.004), rx: neckRadius * 0.90, rz: neckRadius * 0.92, yaw },
      ],
      actorLod === 1 ? 8 : 12,
      skinMat,
      true,
    );
  }

  // Tailored Work Apron + Venue Brand Chest Emblem! (G4: 4-slice cloth hem drape)
  const clothTipX = spec.apronChainOffset ? clamp(spec.apronChainOffset[0], -0.045, 0.045) : 0;
  const clothTipZ = spec.apronChainOffset
    ? clamp(spec.apronChainOffset[1], -0.045, 0.05)
    : clamp(spec.apronSwing ?? 0, -0.045, 0.05);
  if (actorLod < 2 && spec.isApron && !spec.isPajamas) {
    const apronCol = liftGarmentHex(spec.apronColor ?? '#2a3038', 0.18);
    const apronMat: MatSpec = { color: apronCol, mat: MAT.FABRIC, roughness: 0.85 };
    const bib = bp(0, hipY + 0.27, (chestRz + 0.014 * hScale) / hScale);
    mb.addBeveledBox(bib[0], bib[1], bib[2], 0.21 * hScale, 0.30 * hScale, 0.018 * hScale, 0.005 * hScale, apronMat, [0, yaw, 0]);
    const apBaseZ = (hipRz + 0.014 * hScale) / hScale;
    mb.addSuperellipsoidLoft(
      [
        { c: bp(0, hipY + 0.12, apBaseZ), rx: 0.122 * hScale, rz: 0.009 * hScale, exp: 0.72, yaw },
        { c: bp(clothTipX * 0.28, hipY + 0.01, apBaseZ + clothTipZ * 0.28), rx: 0.126 * hScale, rz: 0.009 * hScale, exp: 0.72, yaw },
        { c: bp(clothTipX * 0.65, hipY - 0.10, apBaseZ + clothTipZ * 0.65), rx: 0.128 * hScale, rz: 0.0085 * hScale, exp: 0.72, yaw },
        { c: bp(clothTipX, hipY - 0.20, apBaseZ + clothTipZ), rx: 0.130 * hScale, rz: 0.008 * hScale, exp: 0.72, yaw },
      ],
      actorLod === 1 ? 8 : 12,
      apronMat,
      false,
      true,
      true,
    );
    if (spec.hasVenueLogo && actorLod === 0) {
      const badge = bp(0, hipY + 0.33, (chestRz + 0.025 * hScale) / hScale);
      mb.addQuad(badge[0], badge[1], badge[2], 0.095 * hScale, 0.048 * hScale, {
        color: '#ffffff',
        mat: MAT.LOGO_DECAL,
        roughness: 0.5,
      }, [0, yaw, 0]);
    }
    if (actorLod === 0) {
      for (const side of [-1, 1] as const) {
        const s0 = bp(side * 0.075, hipY + 0.41, chestRz / hScale);
        const s1 = bp(side * 0.058, hipY + 0.525, 0.02);
        mb.addLimb(s0, s1, 0.008 * hScale, 0.008 * hScale, 5, apronMat, false);
      }
    }
  }

    // Cold-weather woven scarf + G4 4-slice fluttering cloth tail (tucked cleanly when wearing a work apron)
  if (actorLod < 2 && fit.scarf) {
    const scarfMat: MatSpec = { color: shiftHue(topHex, 145, 0.65, 0.78), mat: MAT.FABRIC, roughness: 0.88 };
    const scPos = bp(0, hipY + 0.525, 0.005);
    mb.addTorus(scPos[0], scPos[1], scPos[2], 0.088 * hScale, 0.032 * hScale, actorLod === 1 ? 8 : 14, actorLod === 1 ? 5 : 8, scarfMat, [0.1, yaw, 0]);
    if (!spec.isApron) {
      const scFrontZ = (chestRz + (jacketShell ? GARMENT_HULL_PAD : 0) + 0.022 * hScale) / hScale;
      mb.addSuperellipsoidLoft(
        [
          { c: bp(0.038, hipY + 0.50, scFrontZ), rx: 0.028 * hScale, rz: 0.011 * hScale, exp: 0.78, yaw },
          { c: bp(0.042 + clothTipX * 0.3, hipY + 0.42, scFrontZ + clothTipZ * 0.3), rx: 0.030 * hScale, rz: 0.010 * hScale, exp: 0.78, yaw },
          { c: bp(0.045 + clothTipX * 0.68, hipY + 0.33, scFrontZ + clothTipZ * 0.68), rx: 0.031 * hScale, rz: 0.009 * hScale, exp: 0.78, yaw },
          { c: bp(0.048 + clothTipX, hipY + 0.24, scFrontZ + clothTipZ), rx: 0.029 * hScale, rz: 0.008 * hScale, exp: 0.78, yaw },
        ],
        actorLod === 1 ? 6 : 8,
        scarfMat,
        false,
        true,
        true,
      );
    }
  }

  // --- F5 role-driven tailoring: silhouette-first garment features (no invented colours) ---
  if (actorLod === 0 && !spec.isPajamas && !isAthleticPose) {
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
        mb.addLimb(f0, f1, 0.005 * hScale, 0.0025 * hScale, 6, outerTorsoMat, false, yaw);
      }
    }

    // --- Everyday Pedestrian Street Bags & Personalized Role Accessories (hero LOD 0) ---
    const accHash = hash32(spec.idx * 37 + (spec.channelNumber ?? 0) * 13 + 7);
    const isMedicalRole =
      hasResidentIdentity &&
      (cut === 'medical' || /doctor|physician|nurse|pharmac|clinic|medic|veterin|dentist|therapist/.test(roleTraitBlob));

    if (hasResidentIdentity) {
      // 1. Chef culinary neckerchief with front knot
      if (cut === 'chef') {
        const neckCols = ['#9b3a32', '#263a52', '#3a5745'];
        const neckMat: MatSpec = { color: neckCols[accHash % neckCols.length], mat: MAT.FABRIC, roughness: 0.74 };
        const nkRing = bp(0, hipY + 0.506, 0.006);
        mb.addTorus(nkRing[0], nkRing[1], nkRing[2], 0.062 * hScale, 0.0105 * hScale, 12, 6, neckMat, [0.16, yaw, 0]);
        const nkKnot = bp(0, hipY + 0.455, (chestRz + 0.019 * hScale) / hScale);
        mb.addBeveledBox(nkKnot[0], nkKnot[1], nkKnot[2], 0.028 * hScale, 0.062 * hScale, 0.016 * hScale, 0.004 * hScale, neckMat, [0.12, yaw, 0]);
      }

      // 2. Medical / pharmacy / clinic stethoscope & clip-on ID badge cue
      if (isMedicalRole) {
        const tubeMat: MatSpec = { color: '#2a303b', mat: MAT.MATTE, roughness: 0.65 };
        const steelMat: MatSpec = { color: '#d0d8e0', mat: MAT.METAL, roughness: 0.18, metallic: 0.92 };
        const stCollar = bp(0, hipY + 0.508, -0.003);
        mb.addTorus(stCollar[0], stCollar[1], stCollar[2], 0.064 * hScale, 0.0055 * hScale, 12, 5, tubeMat, [0.22, yaw, 0]);
        for (const sSide of [-1, 1] as const) {
          const drop = bp(sSide * 0.062, hipY + 0.415, (chestRz + 0.014 * hScale) / hScale);
          mb.addBeveledBox(drop[0], drop[1], drop[2], 0.011 * hScale, 0.12 * hScale, 0.011 * hScale, 0.003 * hScale, tubeMat, [-0.14, yaw, sSide * 0.08]);
        }
        const bell = bp(-0.064, hipY + 0.345, (chestRz + 0.018 * hScale) / hScale);
        mb.addCylinder(bell[0], bell[1], bell[2], 0.016 * hScale, 0.016 * hScale, 0.008 * hScale, 10, steelMat, [Math.PI * 0.5, yaw, 0]);
        const idCard = bp(0.066, hipY + 0.385, (chestRz + 0.020 * hScale) / hScale);
        mb.addBox(idCard[0], idCard[1], idCard[2], 0.032 * hScale, 0.044 * hScale, 0.005 * hScale, { color: '#eef3f8', mat: MAT.CERAMIC, roughness: 0.32 }, [0, yaw, 0]);
      }
    }

    // 3. Crossbody sling bag OR compact urban daypack on ~32% of walking street pedestrians
    const bagAffinity = /book|librar|writer|editor|artist|paint|design|architect|profess|teach|florist|shop|student|analyst|attorney|journal|curious/.test(roleTraitBlob);
    const carriesBag =
      isWalking &&
      !spec.isRaining &&
      !spec.isApron &&
      !isMedicalRole &&
      ((accHash >>> 3) % 100 < (bagAffinity ? 58 : 32));
    if (carriesBag) {
      const bagPalette = ['#6e482f', '#46543f', '#384350', '#7d4738', '#8c7254'];
      const bagHex = bagPalette[(accHash >>> 6) % bagPalette.length];
      const bagRough = (accHash >>> 9) % 2 === 0 ? 0.66 : 0.75;
      const bagMat: MatSpec = { color: bagHex, mat: MAT.CHARACTER, roughness: bagRough };
      const strapMat: MatSpec = { color: '#3b2a22', mat: MAT.CHARACTER, roughness: 0.65 };
      const claspMat: MatSpec = { color: '#cfa84e', mat: MAT.METAL, roughness: 0.22, metallic: 0.9 };
      const isDaypack = (accHash >>> 11) % 100 < 45;

      if (isDaypack) {
        // Compact 3D urban daypack on upper/mid back + dual shoulder straps (all rotated by yaw)
        const backSurfZ = -(chestRz + (jacketShell ? GARMENT_HULL_PAD : 0)) / hScale;
        for (const sSide of [-1, 1] as const) {
          const stFront = bp(sSide * 0.076, hipY + 0.36, (chestRz * 0.96) / hScale + 0.010);
          const stTop = bp(sSide * 0.074, hipY + 0.485, 0.0);
          mb.addBox(stFront[0], stFront[1], stFront[2], 0.022 * hScale, 0.22 * hScale, 0.012 * hScale, strapMat, [-0.12, yaw, 0]);
          mb.addBox(stTop[0], stTop[1], stTop[2], 0.024 * hScale, 0.014 * hScale, 0.14 * hScale, strapMat, [0, yaw, 0]);
        }
        const packMain = bp(0, hipY + 0.30, backSurfZ - 0.062);
        mb.addSuperellipsoidLoft(
          [
            { c: bp(0, hipY + 0.16, backSurfZ - 0.056), rx: 0.112 * hScale, rz: 0.054 * hScale, exp: 0.72, yaw },
            { c: packMain, rx: 0.116 * hScale, rz: 0.058 * hScale, exp: 0.72, yaw },
            { c: bp(0, hipY + 0.43, backSurfZ - 0.046), rx: 0.096 * hScale, rz: 0.044 * hScale, exp: 0.76, yaw },
          ],
          10,
          bagMat,
          true,
          true,
          true,
        );
        const pocket = bp(0, hipY + 0.22, backSurfZ - 0.112);
        mb.addBox(
          pocket[0],
          pocket[1],
          pocket[2],
          0.165 * hScale,
          0.115 * hScale,
          0.032 * hScale,
          { color: liftGarmentHex(shiftHue(bagHex, 0, 0.92, 0.86), 0.18), mat: MAT.CHARACTER, roughness: bagRough },
          [0.04, yaw, 0],
        );
        const zipPull = bp(0.045, hipY + 0.275, backSurfZ - 0.128);
        mb.addBox(zipPull[0], zipPull[1], zipPull[2], 0.012 * hScale, 0.020 * hScale, 0.008 * hScale, claspMat, [0, yaw, 0]);
      } else {
        // Crossbody sling strap + hip/side messenger pouch (all rotated by yaw)
        const frontZ = (chestRz * 0.98 + (jacketShell ? GARMENT_HULL_PAD : 0)) / hScale + 0.010;
        const backZ = -(chestRz * 0.98 + (jacketShell ? GARMENT_HULL_PAD : 0)) / hScale - 0.010;
        const strapF = bp(0.018, hipY + 0.255, frontZ);
        const strapB = bp(0.018, hipY + 0.255, backZ);
        const strapSh = bp(-0.080, hipY + 0.480, 0.0);
        mb.addBox(strapF[0], strapF[1], strapF[2], 0.022 * hScale, 0.44 * hScale, 0.010 * hScale, strapMat, [-0.08, yaw, 0.46]);
        mb.addBox(strapB[0], strapB[1], strapB[2], 0.022 * hScale, 0.44 * hScale, 0.010 * hScale, strapMat, [0.08, yaw, 0.46]);
        mb.addBox(strapSh[0], strapSh[1], strapSh[2], 0.024 * hScale, 0.012 * hScale, 0.14 * hScale, strapMat, [0, yaw, 0]);
        const pouch = bp(hipRx / hScale + 0.036, hipY - 0.026, -0.008);
        mb.addBeveledBox(pouch[0], pouch[1], pouch[2], 0.056 * hScale, 0.145 * hScale, 0.185 * hScale, 0.010 * hScale, bagMat, [0, yaw, -0.06]);
        const clasp = bp(hipRx / hScale + 0.065, hipY - 0.010, -0.008);
        mb.addBox(clasp[0], clasp[1], clasp[2], 0.008 * hScale, 0.020 * hScale, 0.022 * hScale, claspMat, [0, yaw, 0]);
      }
    }
  }

  // --- 3. 2-BONE IK ARMS, SCULPTED HANDS & EXPRESSIVE PROPS ---
  let steamOrigin: Vec3 | undefined;
  const humerusLen = anthro.humerusLenM;
  const forearmLen = anthro.forearmLenM;
  const sleeveMat = layerMat ?? torsoMat;
  // F5: work cuts roll their sleeves deterministically; the legacy coin flip only applies
  // to casual layered-free wear.
  const rolledSleeves =
    !spec.isPajamas &&
    !fit.coat &&
    (cut === 'chef' || cut === 'bartender' || cut === 'painter' || (!layerMat && (hash32(spec.idx * 17) % 2 === 0 || isAthleticPose)));

  const restWristX = Math.max(shBreadth + 0.032, hipRx / hScale + 0.028);
  const subtleShift = Math.sin(t * 1.7 + spec.idx) * 0.024;
  let lWristLocal: Vec3 = [-restWristX, hipY - 0.012 + subtleShift * 0.4, -stride * 0.18 + 0.03];
  let rWristLocal: Vec3 = [restWristX, hipY - 0.012 - subtleShift * 0.4, stride * 0.18 + 0.03];
  if (pose === 'idle' && !sitting) {
    const idleArms = computeIdleArmStance(spec.idx, t, shBreadth, hipRx / hScale, hipY, Boolean(spec.name));
    lWristLocal = idleArms.l;
    rWristLocal = idleArms.r;
  }

  // H7: brief hand fidget (≈0.9 s) once every ~11 s, deterministic per idx — idle hands
  // are never statues. Applies to true idle poses only.
  const fidgetPhase = ((t + spec.idx * 2.3) % 11) / 11;
  if (idleLife && fidgetPhase > 0.92) {
    const fidget = Math.sin(((fidgetPhase - 0.92) / 0.08) * Math.PI) * 0.006;
    lWristLocal[2] -= fidget;
    rWristLocal[2] += fidget;
  }

  if (isRunning) {
    lWristLocal = [-(shBreadth + 0.02), hipY + 0.26, 0.18 - gaitWave * 0.16];
    rWristLocal = [shBreadth + 0.02, hipY + 0.26, 0.18 + gaitWave * 0.16];
  } else if (isWalking) {
    // H1: contralateral arm swing — the right arm leads with the LEFT leg (phase-matched
    // to gaitWave); amplitude 0.28 rad at the 1.0 m/s reference, scaled by speed.
    const armAmp = 0.28 * clamp((spec.moveSpeed ?? gaitStridePerCycle('walk') * (GAIT_WALK.cycleRad / (2 * Math.PI))) / 1.0, 0, 2.2);
    const swing = humerusLen * Math.sin(armAmp);
    lWristLocal = [-(shBreadth + 0.028), hipY + 0.02 - Math.abs(gaitWave) * 0.012, 0.03 - swing * gaitWave];
    if (spec.isRaining) {
      rWristLocal = [0.16, hipY + 0.36, 0.21];
    } else {
      rWristLocal = [shBreadth + 0.028, hipY + 0.02 - Math.abs(gaitWave) * 0.012, 0.03 + swing * gaitWave];
    }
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

  // H2: Smoothly interpolate wrist IK goals across in-flight pose transitions + sit/stand arm support arc
  if (activeFromTargets) {
    lWristLocal = lerpV(activeFromTargets.l, lWristLocal, blendW);
    rWristLocal = lerpV(activeFromTargets.r, rWristLocal, blendW);
    if (sitStandBell > 0) {
      lWristLocal = [lWristLocal[0], lWristLocal[1] - 0.055 * sitStandBell, lWristLocal[2] + 0.035 * sitStandBell];
      rWristLocal = [rWristLocal[0], rWristLocal[1] - 0.055 * sitStandBell, rWristLocal[2] + 0.035 * sitStandBell];
    }
  }

  let wHaL: Vec3 = [0, 0, 0];
  let wHaR: Vec3 = [0, 0, 0];
  let handAnchorL: HandAnchor = { curlCenter: null, pinchPoint: null };
  let handAnchorR: HandAnchor = { curlCenter: null, pinchPoint: null };

  for (const side of [-1, 1] as const) {
    // H1: thorax counter-rotation −3° against the pelvis, applied to the shoulder line.
    const thoraxYaw = isWalking || isRunning ? -((3 * Math.PI) / 180) * gaitWave : 0;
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

    // RS-106 / N1: lod=2 skips hand/finger/arm-detail groups entirely.
    if (actorLod === 2) {
      continue;
    }

    // F5 + F8 set-in sleeve: the loft starts INSIDE the torso hull, rounds over the deltoid to
    // the exact biacromial breadth (shBreadth - 0.014 + 0.046 = shBreadth + 0.032 = biacromialHalf),
    // and tapers down a fuller anatomical upper arm (using yaw-rotated right axis!).
    const capR = 0.046 * hScale;
    const sleeveEntry: Vec3 = [shW[0] - side * 0.03 * hScale * cy, shW[1] + 0.008 * hScale, shW[2] + side * 0.03 * hScale * sy];
    const sleeveExit: Vec3 = [shW[0] - side * 0.014 * hScale * cy, shW[1] - 0.006 * hScale, shW[2] + side * 0.014 * hScale * sy];
    mb.addSuperellipsoidLoft(
      actorLod === 1
        ? [
            { c: sleeveEntry, rx: capR, rz: capR * 0.96, exp: 0.82, yaw },
            { c: sleeveExit, rx: capR, rz: capR * 0.94, exp: 0.82, yaw },
            { c: ik.mid, rx: 0.042 * hScale, rz: 0.042 * hScale, yaw },
          ]
        : [
            { c: sleeveEntry, rx: capR, rz: capR * 0.96, exp: 0.82, yaw },
            { c: sleeveExit, rx: capR, rz: capR * 0.94, exp: 0.82, yaw },
            {
              c: [(shW[0] + ik.mid[0]) * 0.5, (shW[1] + ik.mid[1]) * 0.5, (shW[2] + ik.mid[2]) * 0.5],
              rx: 0.046 * (0.9 + 0.1 * buildW) * hScale,
              rz: 0.047 * (0.9 + 0.1 * buildW) * hScale,
              yaw,
            },
            { c: ik.mid, rx: 0.042 * hScale, rz: 0.042 * hScale, yaw },
          ],
      actorLod === 1 ? 8 : 10,
      sleeveMat,
      true,
      false,
      false,
    );
    // Set-in sleeve seam ring where the cap leaves the torso silhouette (lod=0 only)
    if (actorLod === 0) {
      mb.addTorus(sleeveExit[0], sleeveExit[1], sleeveExit[2], capR * 0.98, 0.0035 * hScale, 10, 4, sleeveMat, [0, yaw, 0]);
    }

    // Spherical elbow articulation bridge sealing bent-arm tube junctions cleanly inside sleeve radius
    const elbowJointR = 0.0412 * hScale;
    mb.addEllipsoid(
      ik.mid[0],
      ik.mid[1],
      ik.mid[2],
      elbowJointR,
      elbowJointR,
      elbowJointR,
      actorLod === 1 ? 6 : 8,
      actorLod === 1 ? 4 : 5,
      sleeveMat,
      [0, yaw, 0],
    );

    // Forearm (rolled cuff bare skin or tailored long sleeve)
    const foreMat = rolledSleeves ? skinMat : sleeveMat;
    mb.addSuperellipsoidLoft(
      actorLod === 1
        ? [
            { c: ik.mid, rx: 0.042 * hScale, rz: 0.042 * hScale, yaw },
            { c: ik.end, rx: 0.029 * hScale, rz: 0.024 * hScale, yaw },
          ]
        : [
            { c: ik.mid, rx: 0.042 * hScale, rz: 0.042 * hScale, yaw },
            {
              c: [ik.mid[0] * 0.38 + ik.end[0] * 0.62, ik.mid[1] * 0.38 + ik.end[1] * 0.62, ik.mid[2] * 0.38 + ik.end[2] * 0.62],
              rx: 0.036 * hScale,
              rz: 0.034 * hScale,
              yaw,
            },
            { c: ik.end, rx: 0.029 * hScale, rz: 0.024 * hScale, yaw },
          ],
      actorLod === 1 ? 7 : 10,
      foreMat,
      true,
      false,
      false,
    );

    if (actorLod === 1) {
      // RS-106 / N1 (lod=1): compact palm cap without sculpted digits/nails.
      mb.addEllipsoid(ik.end[0], ik.end[1] - 0.02 * hScale, ik.end[2], 0.026 * hScale, 0.034 * hScale, 0.016 * hScale, 6, 5, skinMat, [0, yaw, 0]);
      continue;
    }

    // Everyday wristwatch on left wrist (~55% of adults, leather/woven strap + metallic case)
    const wHash = hash32(spec.idx * 23 + 5);
    if (!spec.isPajamas && side === -1 && (spec.age ?? 30) >= 18 && wHash % 100 < 56) {
      const wp0: Vec3 = [
        ik.mid[0] * 0.21 + ik.end[0] * 0.79,
        ik.mid[1] * 0.21 + ik.end[1] * 0.79,
        ik.mid[2] * 0.21 + ik.end[2] * 0.79,
      ];
      const wp1: Vec3 = [
        ik.mid[0] * 0.15 + ik.end[0] * 0.85,
        ik.mid[1] * 0.15 + ik.end[1] * 0.85,
        ik.mid[2] * 0.15 + ik.end[2] * 0.85,
      ];
      const wp: Vec3 = [(wp0[0] + wp1[0]) * 0.5, (wp0[1] + wp1[1]) * 0.5, (wp0[2] + wp1[2]) * 0.5];
      const strapColors = [GTA_STREET_SWATCHES.espressoLeather, GTA_STREET_SWATCHES.charcoal, '#5c3c26'];
      mb.addSuperellipsoidLoft(
        [
          { c: wp0, rx: 0.0315 * hScale, rz: 0.027 * hScale, exp: 0.86, yaw },
          { c: wp1, rx: 0.0305 * hScale, rz: 0.026 * hScale, exp: 0.86, yaw },
        ],
        8,
        { color: strapColors[(wHash >>> 3) % strapColors.length], mat: MAT.MATTE, roughness: 0.65 },
        true,
        false,
        false,
      );
      const caseColors = ['#cfd6de', '#cfa84e', '#8d96a0'];
      const caseColor = isAthleticPose ? '#323a46' : caseColors[wHash % caseColors.length];
      mb.addEllipsoid(
        wp[0] - cy * 0.006 * hScale,
        wp[1],
        wp[2] + sy * 0.006 * hScale,
        0.017 * hScale,
        0.016 * hScale,
        0.017 * hScale,
        8,
        6,
        {
          color: caseColor,
          mat: MAT.METAL,
          roughness: isAthleticPose ? 0.38 : 0.18,
          metallic: isAthleticPose ? 0.45 : 0.92,
        },
        [0, yaw, 0],
      );
      if (hasResidentIdentity) {
        const dialColor = isAthleticPose ? '#1d242e' : wHash % 2 === 0 ? '#f3efe6' : '#242e3c';
        mb.addCylinder(
          wp[0] - cy * 0.012 * hScale,
          wp[1],
          wp[2] + sy * 0.012 * hScale,
          0.012 * hScale,
          0.012 * hScale,
          0.014 * hScale,
          8,
          { color: dialColor, mat: MAT.CERAMIC, roughness: 0.14 },
          [0, yaw, Math.PI * 0.5],
        );
      }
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
      // Evaluate lateral X in actor-local space so meshCache world vs local builds emit identical fold rings
      const f0LocalX = Math.abs((f0[0] - x) * cy - (f0[2] - z) * sy);
      const f1LocalX = Math.abs((f1[0] - x) * cy - (f1[2] - z) * sy);
      if (Math.max(f0LocalX, f1LocalX) + foldR <= foldBound) foldRings.push([f0, f1]);
    }
    for (const [f0, f1] of foldRings) mb.addLimb(f0, f1, foldR, foldR - 0.002, 8, sleeveMat, false, yaw);
    if (rolledSleeves) {
      const fAxis: Vec3 = [ik.end[0] - ik.mid[0], ik.end[1] - ik.mid[1], ik.end[2] - ik.mid[2]];
      const fLen = Math.hypot(fAxis[0], fAxis[1], fAxis[2]) || 1;
      const cuffStart = Math.max(0.12 * hScale, fLen - 0.048 * hScale);
      const cuffEnd = Math.max(cuffStart + 0.024 * hScale, fLen - 0.016 * hScale);
      const c0: Vec3 = [
        ik.mid[0] + (fAxis[0] / fLen) * cuffStart,
        ik.mid[1] + (fAxis[1] / fLen) * cuffStart,
        ik.mid[2] + (fAxis[2] / fLen) * cuffStart,
      ];
      const c1: Vec3 = [
        ik.mid[0] + (fAxis[0] / fLen) * cuffEnd,
        ik.mid[1] + (fAxis[1] / fLen) * cuffEnd,
        ik.mid[2] + (fAxis[2] / fLen) * cuffEnd,
      ];
      mb.addLimb(c0, c1, 0.036 * hScale, 0.034 * hScale, 8, sleeveMat, false, yaw);
    }

    handAnchorR = appendSculptedHand3D(mb, ik.mid, ik.end, side, yaw, hScale, skinMat, handGripForPose(pose, side), handAnchorKindForPose(pose, side));
    if (side === -1) {
      wHaL = ik.end;
      handAnchorL = handAnchorR;
    } else {
      wHaR = ik.end;
    }
  }

  // --- Handheld 3D Props (lod=0 hero tier only) ---
  // F3: props anchor to the gripping hand's curl centre so the mug handle ring, glass
  // body or phone edge sits exactly inside the finger curl (≤ 4 mm by construction).
  if (actorLod === 0) {
    if (pose === 'coffee' || pose === 'sit_coffee') {
      const cupCol = spec.cupColor ?? '#f3eee4';
      const mugScale = hScale * 0.92;
      const curlR = handAnchorR.curlCenter;
      const mugPos: Vec3 = curlR ? mugPlacementForCurl(curlR, yaw, hScale) : propAt(wHaR, 0, -0.015, 0.04);
      mb.addMug(mugPos[0], mugPos[1], mugPos[2], mugScale, cupCol, yaw);
      steamOrigin = [mugPos[0], mugPos[1] + 0.11 * hScale, mugPos[2]];
    } else if (pose === 'eat' || pose === 'sit_eat' || pose === 'sit_drink') {
      const curlR = handAnchorR.curlCenter;
      const glPos: Vec3 = curlR
        ? [curlR[0], curlR[1] - (pose === 'sit_eat' ? 0.02 : 0.095) * hScale, curlR[2]]
        : propAt(wHaR, 0, -0.03, 0.04);
      if (pose === 'sit_eat') {
        mb.addStemmedGlass(glPos[0], glPos[1], glPos[2], hScale * 0.88, '#a82a34', 0.65, yaw);
      } else {
        mb.addCylinder(glPos[0], glPos[1] + 0.05 * hScale, glPos[2], 0.032 * hScale, 0.038 * hScale, 0.095 * hScale, 12, {
          color: '#e89d34',
          mat: MAT.GLASS_BOTTLE,
          roughness: 0.08,
          emissive: 0.72,
        }, [0, yaw, 0]);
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
      }, [0, yaw, 0]);
      const curlL = handAnchorL.curlCenter;
      if (curlL) {
        mb.addCylinder(curlL[0], curlL[1] - 0.095 * hScale, curlL[2], 0.034 * hScale, 0.040 * hScale, 0.095 * hScale, 12, {
          color: '#f2b850',
          mat: MAT.GLASS_BOTTLE,
          roughness: 0.08,
          emissive: 0.75,
        }, [0, yaw, 0]);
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
      }, [0, yaw, 0]);
      steamOrigin = [wHaR[0], wHaR[1] + 0.12 * hScale, wHaR[2]];
    } else if (pose === 'cook') {
      const sp1: Vec3 = propAt(wHaR, 0, -0.08, 0.14);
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
  }

  // --- 4. BIOMETRIC 1:7.5 3D HEAD, BLINKING EYELIDS, GAZE & LIVE SPEECH VISEMES ---
  const idleStanceHash = hash32(spec.idx * 43 + 11);
  const idleHeadYawBias =
    pose === 'idle' && !sitting && spec.name
      ? (((idleStanceHash >>> 8) % 21) - 10) * 0.015 +
        Math.sin(t * (0.62 + (spec.idx % 5) * 0.09) + spec.idx * 2.1) * 0.085
      : Math.sin(t * 0.85 + spec.idx) * 0.065;
  const idleHeadPitchBias =
    pose === 'idle' && !sitting && spec.name
      ? (((idleStanceHash >>> 14) % 11) - 4) * 0.007 + Math.sin(t * (0.92 + (spec.idx % 4) * 0.12) + spec.idx) * 0.025
      : Math.sin(t * 1.1 + spec.idx) * 0.025;

  const headTurnYaw =
    (pose === 'chat' || pose === 'sit_chat' || pose === 'speak_pulpit') && spec.chatGazeYaw !== undefined
      ? clamp(spec.chatGazeYaw * (spec.seatHeight !== undefined ? 0.85 : 0.62), -0.5, 0.5) + Math.sin(t * 2.4 + spec.idx) * 0.05
      : pose === 'chat' || pose === 'sit_chat' || pose === 'speak_pulpit'
        ? Math.sin(t * 2.4 + spec.idx) * 0.14
        : pose === 'admire_art' || pose === 'browse_shelf' || pose === 'window_gaze'
          ? Math.sin(t * 0.75 + spec.idx) * 0.22
          : idleHeadYawBias;

  const headPitchTarget =
    pose === 'phone_scroll' || pose === 'sit_phone' || pose === 'read' || pose === 'sit_read'
      ? 0.22
      : pose === 'type_desk' || pose === 'cook' || pose === 'wipe_counter' || pose === 'barista_pull'
        ? 0.12
        : isWalking || isRunning
          ? Math.sin(t * 1.1 + spec.idx) * 0.016
          : idleHeadPitchBias;
  const headPitchBase = activeFromTargets
    ? activeFromTargets.headPitch + (headPitchTarget - activeFromTargets.headPitch) * blendW
    : headPitchTarget;
  const talkingNow = Boolean(spec.isTalking) || pose === 'chat' || pose === 'sit_chat' || pose === 'speak_pulpit';
  // H7: occasional watch/phone glance — a ~1.4 s downward dip once every ~23 s,
  // deterministic per idx, skipped when the pose already aims the head somewhere or is moving.
  const glanceAimed = isWalking || isRunning || ['phone_scroll', 'sit_phone', 'read', 'sit_read', 'type_desk', 'cook', 'wipe_counter', 'barista_pull', 'browse_shelf', 'window_gaze'].includes(pose);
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
  // H1: head stabilisation — absorb ~62% of the body bob at head height and damp bank roll
  // so the gaze stays level (net pitch and roll oscillation well inside 2°).
  const headStab = isWalking || isRunning ? bob * 0.62 : 0;
  const headRoll = isWalking || isRunning
    ? clamp(torsoSwayX * 0.35 + (spec.bankRoll ?? 0) * 0.25, -0.028, 0.028)
    : torsoSwayX * 0.35 + (spec.bankRoll ?? 0);
  const headCenter: Vec3 = [headCenterRaw[0], headCenterRaw[1] - headStab, headCenterRaw[2]];
  let eyewearOverride: 'reading' | 'horn_rim' | 'sunglasses' | 'wayfarer_sun' | undefined;
  if (actorLod === 0 && hasResidentIdentity && !spec.isPajamas && dna.glasses === 'none') {
    const ewHash = hash32(spec.idx * 59 + 3);
    const scholarlyRole = /professor|librar|editor|attorney|lawyer|archivist|writer|accountant|doctor|physician|pharmac|analyst|architect|design/.test(roleTraitBlob);
    const readingBookNow = (pose === 'read' || pose === 'sit_read') && (ewHash % 100 < 56);
    const sunnyOutdoors =
      !spec.isRaining &&
      spec.isOutdoor !== false &&
      (spec.tempF ?? 70) >= 62 &&
      (isWalking || isRunning || pose === 'sit_bench') &&
      (/stylish|fashion|cool|sunny|outdoor|artist|musician|photo|realtor|director/.test(roleTraitBlob) || (ewHash >>> 8) % 100 < 28);
    if (sunnyOutdoors) {
      eyewearOverride = ((ewHash >>> 12) & 1) === 0 ? 'sunglasses' : 'wayfarer_sun';
    } else if (scholarlyRole || readingBookNow || (ewHash >>> 15) % 100 < 18) {
      eyewearOverride = ((ewHash >>> 10) & 1) === 0 ? 'reading' : 'horn_rim';
    }
  }
  const headYawWorld = yaw + headTurnYaw;
  const { crownTopY } = appendBiometricHead3D(mb, {
    dna,
    headCenter,
    yaw: headYawWorld,
    pitch: headPitch,
    roll: headRoll,
    scale: spec.scale,
    faceLayer: spec.faceSlot ?? -1,
    blink,
    gazeYaw,
    gazePitch,
    speechOpen,
    smile: moodSmile,
    lod: headLod,
    hoodMat: spec.isRaining && !isWalking && !spec.isPajamas ? (layerMat ?? torsoMat) : undefined,
    hairWet: spec.isRaining,
    hairSway: spec.hairSway,
    hairChainOffsets: spec.hairChainOffsets,
    hairChain: spec.hairChain,
    skinRoughness,
    eyewearOverride,
  });

  // EW4: Cold-air breath vapor origin right in front of the mouth (< 45°F outdoors, periodic exhalation)
  let breathOrigin: Vec3 | undefined;
  if ((spec.tempF ?? 65) < 45 && spec.isOutdoor !== false && pose !== 'sleep') {
    const breathWindow = (((spec.t + spec.idx * 0.91) % 3.6) + 3.6) % 3.6;
    if (breathWindow < 0.85) {
      const crH = Math.cos(headRoll);
      const srH = Math.sin(headRoll);
      const cpH = Math.cos(headPitch);
      const spH = Math.sin(headPitch);
      const cyH = Math.cos(headYawWorld);
      const syH = Math.sin(headYawWorld);
      const mly = -0.048 * hScale;
      const mlz = 0.112 * hScale;
      const mx1 = -mly * srH;
      const my1 = mly * crH;
      const my2 = my1 * cpH - mlz * spH;
      const mz2 = my1 * spH + mlz * cpH;
      breathOrigin = [
        headCenter[0] + mx1 * cyH + mz2 * syH,
        headCenter[1] + my2,
        headCenter[2] - mx1 * syH + mz2 * cyH,
      ];
    }
  }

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
    breathOrigin,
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
    plumbob?: string;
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

  // Full-width tailored quilted duvet & folded top-sheet cuff over lap / legs in bed (no raised oval disc!)
  mb.addBeveledBox(opts.x + f * 0.22, opts.bedTopY + 0.045, pz, 1.28, 0.11, 1.16, 0.042, {
    color: '#8b9bad',
    mat: MAT.FABRIC,
    roughness: 0.88,
  });
  mb.addBeveledBox(opts.x - f * 0.34, opts.bedTopY + 0.075, pz, 0.24, 0.055, 1.14, 0.024, {
    color: '#b6c2cf',
    mat: MAT.FABRIC,
    roughness: 0.85,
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

  if (opts.plumbob) {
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
  }

  return { headPos: [headCenter[0], crownTopY + 0.06, pz] };
}

/**
 * Sleeping resident tucked into a 3D bed: a whole body, not a head on a slab.
 *
 * Anatomy (all positions are bed-local; `d` is metres from the bed centre toward the foot):
 *   head on the pillow, face up, crown toward the headboard   d = -0.66
 *   neck → shoulders → chest → waist → hips → knees → ankles   d = -0.50 … +0.78
 *   blanket shell from the chest to past the feet, with a body-shaped drape on top
 *   both arms resting outside the drape, hands on the blanket
 *
 * Every loft here is spine-aligned (`alignToSpine`): the old body loft stacked horizontal
 * rings along X, which collapsed to a zero-thickness ribbon inside the duvet — the
 * "sleepers are only heads" defect.
 */
const SLEEPER_BLANKETS = ['#5b7391', '#7a6a8c', '#4f7a74', '#8c6f5a', '#6b7f9e', '#8a7b5e'];
/** Light sleepwear: shoulders and arms have to read against a dark duvet at night. */
export const SLEEPER_PAJAMAS = ['#e6ecf2', '#efe6d8', '#dbe7ea', '#eadfe8', '#e9efe2'];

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
    plumbob?: string;
    t: number;
    facingX: 1 | -1;
    faceSlot?: number;
    /** G5: bed socket from the built scene (falls back to the historical by-eye layout). */
    pillow?: { x: number; y: number; z: number; topY: number };
    /** Legacy socket field; the blanket now runs from the chest, so it is advisory only. */
    blanketEdgeX?: number;
    /** Duvet colour of this bed (scene socket) — the sleeper's blanket is that duvet pulled up. */
    duvetHex?: string;
  },
): { headPos: Vec3 } {
  const dna = resolveCharacterDna({
    channelNumber: opts.channelNumber,
    idx: opts.idx,
    name: opts.name,
  });
  const breath = Math.sin(opts.t * 1.8) * 0.006;
  const f = opts.facingX;
  const bedTop = opts.bedTopY;
  const pillow = opts.pillow ?? {
    x: opts.x - f * 0.68,
    y: bedTop + 0.06,
    z: opts.z - 0.28,
    topY: bedTop + 0.17,
  };
  /** d > 0 runs toward the foot of the bed, d < 0 toward the headboard. */
  const X = (d: number) => opts.x + f * d;
  const bz = pillow.z; // body centreline sits under the head, on the north pillow
  const loftYaw = -Math.PI * 0.5; // loft `right` axis → world +Z (bed width), `fwd` → world Y (thickness)

  // Head: lying face-up. Local +Z (face) → world +Y needs pitch −90°; yaw ±90° points the
  // crown at the headboard, and a small yaw offset turns the face like a real sleeper.
  const hx = pillow.x + f * 0.02;
  const hy = pillow.topY + 0.09; // ~13 mm sink of the lowest hair vertex into the pillow (budget ≤ 15 mm)
  const hz = pillow.z;
  appendBiometricHead3D(mb, {
    dna,
    headCenter: [hx, hy, hz],
    yaw: f * Math.PI * 0.5 + (Math.abs(opts.idx) % 2 === 0 ? 1 : -1) * 0.22,
    pitch: -Math.PI * 0.5 + 0.1,
    roll: 0,
    scale: 0.96,
    faceLayer: opts.faceSlot ?? -1,
    blink: 1.0, // Eyes peacefully closed!
    gazeYaw: 0,
    gazePitch: 0,
    speechOpen: 0,
    smile: 0.1,
  });

  const skinMat: MatSpec = { color: dna.skinHex, mat: MAT.CHARACTER, roughness: 0.47, metallic: dna.melanin };
  const pjMat: MatSpec = {
    color: SLEEPER_PAJAMAS[Math.abs(opts.idx) % SLEEPER_PAJAMAS.length],
    mat: MAT.FABRIC,
    roughness: 0.85,
  };
  const blanketHex = opts.duvetHex ?? SLEEPER_BLANKETS[Math.abs(opts.idx) % SLEEPER_BLANKETS.length];
  // The pulled-up duvet catches more light than the flat one under it: lighten both so the
  // body silhouette reads on a dim bedroom camera.
  const blanketMat: MatSpec = { color: shiftHue(blanketHex, 0, 1.0, 1.2), mat: MAT.FABRIC, roughness: 0.88 };
  const drapeMat: MatSpec = { color: shiftHue(blanketHex, 0, 0.94, 1.45), mat: MAT.FABRIC, roughness: 0.9 };
  const sheetMat: MatSpec = { color: '#ece6da', mat: MAT.FABRIC, roughness: 0.85 };

  // Neck
  mb.addLimb([X(-0.57), hy - 0.035, bz], [X(-0.45), bedTop + 0.16, bz], 0.05, 0.058, 10, skinMat);

  // Spine-aligned pajama body: real shoulders, chest, hips and receding legs. The neck root
  // rides above the pillow's lower edge so nothing clips into the pillow.
  mb.addSuperellipsoidLoft(
    [
      { c: [X(-0.5), bedTop + 0.19, bz], rx: 0.085, rz: 0.058, yaw: loftYaw },
      { c: [X(-0.44), bedTop + 0.15, bz], rx: 0.205, rz: 0.1, yaw: loftYaw },
      { c: [X(-0.31), bedTop + 0.158 + breath, bz], rx: 0.192, rz: 0.118, yaw: loftYaw },
      { c: [X(-0.1), bedTop + 0.14, bz], rx: 0.165, rz: 0.1, yaw: loftYaw },
      { c: [X(0.08), bedTop + 0.128, bz], rx: 0.182, rz: 0.105, yaw: loftYaw },
      { c: [X(0.48), bedTop + 0.112, bz], rx: 0.15, rz: 0.085, yaw: loftYaw },
      { c: [X(0.78), bedTop + 0.1, bz], rx: 0.12, rz: 0.07, yaw: loftYaw },
    ],
    14,
    pjMat,
    true,
    true,
    true,
  );

  // Blanket: a full-width shell from the chest to past the feet, hugging the mattress
  // (its underside sits inside the static duvet, so there is no floating-slab gap)…
  mb.addSuperellipsoidLoft(
    [
      { c: [X(-0.3), bedTop + 0.075, opts.z], rx: 0.615, rz: 0.06, exp: 0.5, yaw: loftYaw },
      { c: [X(0.3), bedTop + 0.075, opts.z], rx: 0.615, rz: 0.06, exp: 0.5, yaw: loftYaw },
      { c: [X(0.92), bedTop + 0.075, opts.z], rx: 0.615, rz: 0.06, exp: 0.5, yaw: loftYaw },
    ],
    16,
    blanketMat,
    true,
    true,
    true,
  );
  // …with the body-shaped drape riding on top of it (chest, hips, knees, feet).
  mb.addSuperellipsoidLoft(
    [
      { c: [X(-0.3), bedTop + 0.175, bz], rx: 0.245, rz: 0.16, yaw: loftYaw },
      { c: [X(0.08), bedTop + 0.16 + breath * 0.5, bz], rx: 0.255, rz: 0.145, yaw: loftYaw },
      { c: [X(0.48), bedTop + 0.14, bz], rx: 0.215, rz: 0.12, yaw: loftYaw },
      { c: [X(0.78), bedTop + 0.145, bz], rx: 0.2, rz: 0.13, yaw: loftYaw },
      { c: [X(0.92), bedTop + 0.11, bz], rx: 0.18, rz: 0.065, yaw: loftYaw },
    ],
    14,
    drapeMat,
    true,
    true,
    true,
  );
  // Folded top-sheet cuff hugging the chest at the blanket edge.
  mb.addSuperellipsoidLoft(
    [
      { c: [X(-0.31), bedTop + 0.18, bz], rx: 0.252, rz: 0.166, yaw: loftYaw },
      { c: [X(-0.19), bedTop + 0.182 + breath * 0.5, bz], rx: 0.258, rz: 0.166, yaw: loftYaw },
    ],
    14,
    sheetMat,
    true,
    true,
    true,
  );

  // Arms resting outside the drape, hands on the blanket.
  for (const side of [-1, 1] as const) {
    const sh: Vec3 = [X(-0.42), bedTop + 0.175, bz + side * 0.215];
    const el: Vec3 = [X(-0.17), bedTop + 0.165, bz + side * 0.32];
    const wr: Vec3 = [X(0.07), bedTop + 0.172, bz + side * 0.32];
    mb.addLimb(sh, el, 0.052, 0.044, 8, pjMat);
    mb.addLimb(el, wr, 0.043, 0.033, 8, pjMat);
    mb.addEllipsoid(wr[0] + f * 0.05, wr[1] - 0.004, wr[2] - side * 0.012, 0.05, 0.022, 0.04, 10, 6, skinMat);
  }

  if (opts.plumbob) {
    mb.addCrystal(
      hx,
      bedTop + 0.96 + Math.sin(opts.t * 2.5) * 0.048,
      hz,
      0.105,
      0.19,
      6,
      { color: opts.plumbob, mat: MAT.PLUMBOB, emissive: 1.4 },
      opts.t * 1.4,
    );
  }

  return { headPos: [hx, hy + 0.16, hz] };
}
