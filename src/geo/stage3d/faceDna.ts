/**
 * Biometric Face & Anthropometric DNA Loader + Deterministic Fallback Synthesizer
 * for AI Town · Carolinas (1,620 unique residents, CH 0001..1620).
 *
 * Bridges offline 478-landmark + chromophore extraction (`/faces/dna.json` +
 * `/faces/uv/{ch}.webp`) with real-time 1:7.5 mathematical 3D human geometry
 * and biophysical GLSL skin/eye/hair shaders.
 */

import { clamp, hash32, shiftHue } from './math';

export type HairSilhouette =
  | 'buzz_fade'
  | 'textured_crop'
  | 'side_part'
  | 'pompadour'
  | 'wavy_lob'
  | 'long_straight'
  | 'long_wavy'
  | 'high_bun'
  | 'ponytail'
  | 'curly_coils'
  | 'receding_crop';

export type FacialHairKind =
  | 'none'
  | 'stubble'
  | 'boxed_beard'
  | 'full_beard'
  | 'mustache'
  | 'goatee';

export type GlassesKind = 'none' | 'wire_round' | 'horn_rim' | 'rectangular' | 'aviator';

export type Somatotype = 'ectomorph' | 'mesomorph' | 'athletic' | 'endomorph';

export type FaceDNA = {
  ch: number;
  gender: 'f' | 'm';
  skinHex: string;
  melanin: number; // 0..1 biophysical epidermal melanin
  hemoglobin: number; // 0..1 dermal vascular warmth
  irisHex: string;
  hairHex: string;
  hairHighlightHex: string;
  hairSilhouette: HairSilhouette;
  facialHair: FacialHairKind;
  glasses: GlassesKind;
  earrings: boolean;
  somatotype: Somatotype;
  heightM: number; // 1.55 .. 1.92m
  // Normalized craniofacial morph weights (-1 .. +1 around anatomical mean)
  jawWidth: number;
  faceAspect: number;
  chinProjection: number;
  cheekboneProminence: number;
  browHeight: number;
  browTilt: number;
  eyeSpacing: number;
  eyeTilt: number;
  eyeAperture: number;
  noseLength: number;
  noseWidth: number;
  noseBridge: number;
  mouthWidth: number;
  lipFullness: number;
  ageLines: number; // 0..1
};

/**
 * Shared canonical UV anchor constants (must match `scripts/faces/extract_face_dna.py` 1:1).
 * u in [0, 1] maps frontal head azimuth [-0.48*PI, +0.48*PI]; v in [0, 1] maps chin->hairline.
 */
export const CANONICAL_FACE_UV = {
  maxAzimuthRad: 0.48 * Math.PI,
  chinV: 0.06,
  lowerLipV: 0.21,
  mouthSeamV: 0.265,
  upperLipV: 0.31,
  nostrilV: 0.38,
  noseTipV: 0.43,
  cheekV: 0.50,
  eyeV: 0.585,
  eyeLeftU: 0.355,
  eyeRightU: 0.645,
  browV: 0.685,
  hairlineV: 0.88,
} as const;

/**
 * US-022 / F8: Shared 1:7.5 human anthropometric proportion constants consumed by both
 * `humanMesh.ts` (cranium & articulated hand) and `characters.ts` (shoulders, pelvis, IK limbs).
 */
export const ANTHRO_PROPORTIONS = {
  CANON_HEIGHT_M: 1.70,
  HEAD_TO_HEIGHT: 1 / 7.5,
  MALE_SHOULDER_RATIO: 0.245,
  FEMALE_SHOULDER_RATIO: 0.225,
  FEMALE_PELVIC_FLARE: 0.08,
  SOMATOTYPE_HIP_TO_SHOULDER: {
    ectomorph: 0.76,
    athletic: 0.78,
    mesomorph: 0.82,
    endomorph: 0.90,
  },
  ARM_SPAN_RATIO: 1.0,
  FEMUR_LEG_FRAC: 0.53,
  TIBIA_LEG_FRAC: 0.47,
  HAND_TO_HEIGHT: 0.108,
} as const;

export type AnthropometricMetrics = {
  heightM: number;
  hScale: number;
  headHeightM: number;
  headToHeight: number;
  shoulderBreadthM: number;
  shoulderToHeight: number;
  hipBreadthM: number;
  hipToShoulder: number;
  armSpanM: number;
  armSpanToHeight: number;
  glenohumeralHalfM: number;
  humerusLenM: number;
  forearmLenM: number;
  handLengthM: number;
  handToHeight: number;
  legLengthM: number;
  femurLenM: number;
  tibiaLenM: number;
  femurLegFrac: number;
  tibiaLegFrac: number;
};

/**
 * Pure anthropometric landmark calculator for a `FaceDNA` profile (at optional world `scale`).
 * Shared directly by `characters.ts` and `humanMesh.ts` so every emitted resident obeys 1:7.5
 * human proportions within ±3% across all heights, genders, and somatotypes.
 */
export function measureAnthropometrics(dna: FaceDNA, scale = 1.0): AnthropometricMetrics {
  const heightM = dna.heightM * scale;
  const hScale = (dna.heightM / ANTHRO_PROPORTIONS.CANON_HEIGHT_M) * scale;
  const isFem = dna.gender === 'f';

  // Cranial height (chin -> vertex) anchored to heightM / 7.5 with subtle facial aspect nuance
  const baseRy =
    ANTHRO_PROPORTIONS.CANON_HEIGHT_M *
    ANTHRO_PROPORTIONS.HEAD_TO_HEIGHT *
    0.50294 *
    (1 + dna.faceAspect * 0.025) *
    hScale;
  const headHeightM = baseRy * 1.9669;

  // Skeletal biacromial shoulder breadth: 0.245*H (male), 0.225*H (female), subtle ±1.8% frame factor
  const buildW =
    dna.somatotype === 'endomorph'
      ? 1.15
      : dna.somatotype === 'athletic'
        ? 1.06
        : dna.somatotype === 'ectomorph'
          ? 0.91
          : 1.0;
  const frameFactor = 1 + (buildW - 1) * 0.06;
  const baseShoulderRatio = isFem
    ? ANTHRO_PROPORTIONS.FEMALE_SHOULDER_RATIO
    : ANTHRO_PROPORTIONS.MALE_SHOULDER_RATIO;
  const biacromialHalfM =
    0.5 * ANTHRO_PROPORTIONS.CANON_HEIGHT_M * baseShoulderRatio * frameFactor * hScale;
  const shoulderBreadthM = 2 * biacromialHalfM;

  // Pelvic breadth from somatotype hip-to-shoulder ratio (+0.08 female pelvic flare)
  const hipToShoulder =
    ANTHRO_PROPORTIONS.SOMATOTYPE_HIP_TO_SHOULDER[dna.somatotype] +
    (isFem ? ANTHRO_PROPORTIONS.FEMALE_PELVIC_FLARE : 0);
  const hipBreadthM = shoulderBreadthM * hipToShoulder;

  // Articulated hand length = 0.108 * H; glenohumeral + humerus + forearm + hand = 0.5 * H arm span
  const handLengthM =
    ANTHRO_PROPORTIONS.CANON_HEIGHT_M * ANTHRO_PROPORTIONS.HAND_TO_HEIGHT * hScale;
  const glenohumeralHalfM = Math.max(0.11 * hScale, biacromialHalfM - 0.032 * hScale);
  const targetHalfSpanM =
    0.5 * ANTHRO_PROPORTIONS.CANON_HEIGHT_M * ANTHRO_PROPORTIONS.ARM_SPAN_RATIO * hScale;
  const armBoneLenM = Math.max(0.42 * hScale, targetHalfSpanM - glenohumeralHalfM - handLengthM);
  const humerusLenM = armBoneLenM * 0.53;
  const forearmLenM = armBoneLenM * 0.47;
  const armSpanM = 2 * (glenohumeralHalfM + humerusLenM + forearmLenM + handLengthM);

  // Femur : tibia = 0.53 : 0.47 over the 0.830*hScale leg column (preserving H1 zero-slide reach headroom)
  const legLengthM = 0.830 * hScale;
  const femurLenM = legLengthM * ANTHRO_PROPORTIONS.FEMUR_LEG_FRAC;
  const tibiaLenM = legLengthM * ANTHRO_PROPORTIONS.TIBIA_LEG_FRAC;

  return {
    heightM,
    hScale,
    headHeightM,
    headToHeight: headHeightM / heightM,
    shoulderBreadthM,
    shoulderToHeight: shoulderBreadthM / heightM,
    hipBreadthM,
    hipToShoulder: hipBreadthM / shoulderBreadthM,
    armSpanM,
    armSpanToHeight: armSpanM / heightM,
    glenohumeralHalfM,
    humerusLenM,
    forearmLenM,
    handLengthM,
    handToHeight: handLengthM / heightM,
    legLengthM,
    femurLenM,
    tibiaLenM,
    femurLegFrac: femurLenM / legLengthM,
    tibiaLegFrac: tibiaLenM / legLengthM,
  };
}

export type CompactFaceDnaManifest = {
  version: number;
  count: number;
  entries: Record<string, Partial<FaceDNA>>;
};

let cachedDna: Record<number, FaceDNA> | null = null;
let dnaLoadPromise: Promise<Record<number, FaceDNA> | null> | null = null;
const dnaListeners = new Set<() => void>();

export function getFaceDnaManifestSync(): Record<number, FaceDNA> | null {
  return cachedDna;
}

export function setFaceDnaForTest(map: Record<number, FaceDNA> | null): void {
  cachedDna = map;
}

export function subscribeFaceDna(fn: () => void): () => void {
  dnaListeners.add(fn);
  return () => {
    dnaListeners.delete(fn);
  };
}

export function loadFaceDnaManifest(): Promise<Record<number, FaceDNA> | null> {
  if (cachedDna) return Promise.resolve(cachedDna);
  if (dnaLoadPromise) return dnaLoadPromise;
  if (typeof fetch !== 'function' || typeof window === 'undefined') {
    return Promise.resolve(null);
  }
  dnaLoadPromise = fetch('/faces/dna.json')
    .then((r) => (r.ok ? (r.json() as Promise<CompactFaceDnaManifest>) : null))
    .then((raw) => {
      if (raw && raw.entries) {
        const out: Record<number, FaceDNA> = {};
        for (const [k, v] of Object.entries(raw.entries)) {
          const ch = Number(k);
          if (Number.isFinite(ch) && ch > 0) {
            out[ch] = normalizeFaceDna(ch, v);
          }
        }
        cachedDna = out;
        dnaListeners.forEach((fn) => fn());
        return out;
      }
      return null;
    })
    .catch(() => null);
  return dnaLoadPromise;
}

const NATURAL_SKINS: { hex: string; mel: number; hem: number }[] = [
  { hex: '#f3d4c0', mel: 0.12, hem: 0.44 },
  { hex: '#ecc3a8', mel: 0.20, hem: 0.42 },
  { hex: '#e2b18f', mel: 0.29, hem: 0.38 },
  { hex: '#d39c76', mel: 0.40, hem: 0.35 },
  { hex: '#bc8159', mel: 0.53, hem: 0.33 },
  { hex: '#9c6440', mel: 0.67, hem: 0.30 },
  { hex: '#7a4b2e', mel: 0.80, hem: 0.28 },
  { hex: '#593622', mel: 0.91, hem: 0.25 },
];

const NATURAL_HAIRS = [
  '#191615',
  '#2c2018',
  '#4a3222',
  '#6c482c',
  '#8c5532',
  '#b98e54',
  '#d4b47c',
  '#76797e',
  '#aeb3b8',
];

const NATURAL_IRISES = ['#3b291d', '#584127', '#3b6084', '#3f6b4e', '#6f552c', '#4d5f6e'];

const FEMALE_STYLES: HairSilhouette[] = [
  'wavy_lob',
  'long_wavy',
  'long_straight',
  'high_bun',
  'ponytail',
  'curly_coils',
  'textured_crop',
];

const MALE_STYLES: HairSilhouette[] = [
  'textured_crop',
  'side_part',
  'buzz_fade',
  'pompadour',
  'curly_coils',
  'receding_crop',
  'wavy_lob',
];

const FEMALE_NAMES_HINT =
  /^(lola|jewel|georgia|denise|nadia|selma|estelle|maeve|june|callie|fiona|ada|rae|wanda|sunny|joanna|lily|claire|elena|maya|hannah|grace|ruby|ivy|iris|hazel|nora|chloe|lucy|emma|olivia|sophia|ava|mia|amelia|evelyn|abigail|ella|scarlett|victoria|aria|camila|penelope|layla|riley|zoey|stella|violet|aurora|savannah|audrey|brooklyn|bella|claire|skylar|lucy|paisley|everly|anna|caroline|nova|genesis|emilia|kennedy|samantha|maya|willow|kinsley|naomi|aaliyah|elena|sarah|ariana|allison|gabriella|alice|madelyn|cora|ruby|eva|serenity|autumn|adeline|hailey|gianna|valentina|isla|eliana|quinn|nevaeh|ivy|sadie|piper|lydia|alexa|josephine|emery|julia|delilah|arianna|vivian|kaylee|sophie|brielle|madeline|dora|jodie)$/i;

export function inferGenderFromName(name?: string, seed = 1): 'f' | 'm' {
  if (name) {
    const first = name.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
    if (FEMALE_NAMES_HINT.test(first)) return 'f';
    if (first.endsWith('a') || first.endsWith('ie') || first.endsWith('yn') || first.endsWith('elle') || first.endsWith('ette')) {
      return 'f';
    }
  }
  return seed % 2 === 0 ? 'm' : 'f';
}

function signedUnit(h: number, shift: number): number {
  return (((h >>> shift) & 0xff) / 127.5 - 1.0) * 0.72;
}

export function fallbackFaceDna(
  ch: number,
  opts?: { idx?: number; name?: string; age?: number; role?: string; traits?: string[] },
): FaceDNA {
  const seed = hash32((ch || 1) * 2654435761 + (opts?.idx ?? 0) * 97);
  const h2 = hash32(seed ^ 0x9e3779b9);
  const gender = inferGenderFromName(opts?.name, seed);
  const age = opts?.age ?? (24 + (seed % 46));
  const skinEntry = NATURAL_SKINS[seed % NATURAL_SKINS.length];
  const isGreyAge = age >= 58 && (seed >>> 3) % 100 < 55;
  const hairHex = isGreyAge
    ? NATURAL_HAIRS[7 + (seed % 2)]
    : NATURAL_HAIRS[(seed >>> 4) % 7];
  const hairHighlightHex = shiftHue(hairHex, 8, 0.92, 1.22);
  const styles = gender === 'f' ? FEMALE_STYLES : MALE_STYLES;
  const hairSilhouette =
    gender === 'm' && age >= 52 && (seed >>> 7) % 100 < 32
      ? 'receding_crop'
      : styles[(seed >>> 8) % styles.length];

  const roleBlob = `${opts?.role ?? ''} ${(opts?.traits ?? []).join(' ')}`.toLowerCase();
  const athleticHint = /trainer|gym|coach|yoga|runner|cycl|fire|dance|athlete/.test(roleBlob);
  const glassesBias = /analyt|curios|intellec|book|teach|profess|librar|scienc|engineer|architect|editor|attorney/.test(roleBlob);

  const glassesRoll = (seed >>> 14) % 100;
  const glassesKinds: GlassesKind[] = ['wire_round', 'horn_rim', 'rectangular', 'aviator'];
  const glasses: GlassesKind =
    glassesRoll < (glassesBias ? 44 : 20) ? glassesKinds[(seed >>> 16) % glassesKinds.length] : 'none';

  const facialChoices: FacialHairKind[] = ['stubble', 'boxed_beard', 'full_beard', 'mustache', 'goatee'];
  const facialHair: FacialHairKind =
    gender === 'm' && (seed >>> 20) % 100 < 38
      ? facialChoices[(seed >>> 22) % facialChoices.length]
      : 'none';

  const somatoPool: Somatotype[] = athleticHint
    ? ['athletic', 'mesomorph']
    : ['mesomorph', 'ectomorph', 'athletic', 'endomorph'];
  const somatotype = somatoPool[(h2 >>> 4) % somatoPool.length];
  const baseH = gender === 'm' ? 1.76 : 1.64;
  const heightM = clamp(baseH + signedUnit(h2, 8) * 0.11, 1.55, 1.92);

  return {
    ch,
    gender,
    skinHex: skinEntry.hex,
    melanin: skinEntry.mel,
    hemoglobin: skinEntry.hem,
    irisHex: NATURAL_IRISES[(seed >>> 10) % NATURAL_IRISES.length],
    hairHex,
    hairHighlightHex,
    hairSilhouette,
    facialHair,
    glasses,
    earrings: gender === 'f' && (h2 >>> 18) % 100 < 48,
    somatotype,
    heightM,
    jawWidth: signedUnit(seed, 0) * (gender === 'm' ? 0.85 : 0.65) + (gender === 'm' ? 0.14 : -0.12),
    faceAspect: signedUnit(seed, 5) * 0.6,
    chinProjection: signedUnit(seed, 9) * 0.65,
    cheekboneProminence: signedUnit(seed, 13) * 0.7 + (gender === 'f' ? 0.12 : 0.0),
    browHeight: signedUnit(seed, 17) * 0.6 + (gender === 'f' ? 0.16 : -0.10),
    browTilt: signedUnit(seed, 21) * 0.55,
    eyeSpacing: signedUnit(h2, 0) * 0.5,
    eyeTilt: signedUnit(h2, 6) * 0.5,
    eyeAperture: signedUnit(h2, 11) * 0.5 + (gender === 'f' ? 0.10 : 0),
    noseLength: signedUnit(h2, 15) * 0.65,
    noseWidth: signedUnit(h2, 19) * 0.65,
    noseBridge: signedUnit(h2, 23) * 0.65,
    mouthWidth: signedUnit(seed ^ h2, 3) * 0.6,
    lipFullness: signedUnit(seed ^ h2, 11) * 0.65 + (gender === 'f' ? 0.15 : -0.05),
    ageLines: clamp((age - 26) / 52, 0, 0.92),
  };
}

export function normalizeFaceDna(
  ch: number,
  partial: Partial<FaceDNA>,
  opts?: { idx?: number; name?: string; age?: number; role?: string; traits?: string[] },
): FaceDNA {
  const fb = fallbackFaceDna(ch, opts);
  return {
    ...fb,
    ...partial,
    ch,
    melanin: clamp(partial.melanin ?? fb.melanin, 0.04, 0.96),
    hemoglobin: clamp(partial.hemoglobin ?? fb.hemoglobin, 0.15, 0.75),
    heightM: clamp(partial.heightM ?? fb.heightM, 1.54, 1.94),
    jawWidth: clamp(partial.jawWidth ?? fb.jawWidth, -1, 1),
    faceAspect: clamp(partial.faceAspect ?? fb.faceAspect, -1, 1),
    chinProjection: clamp(partial.chinProjection ?? fb.chinProjection, -1, 1),
    cheekboneProminence: clamp(partial.cheekboneProminence ?? fb.cheekboneProminence, -1, 1),
    browHeight: clamp(partial.browHeight ?? fb.browHeight, -1, 1),
    browTilt: clamp(partial.browTilt ?? fb.browTilt, -1, 1),
    eyeSpacing: clamp(partial.eyeSpacing ?? fb.eyeSpacing, -1, 1),
    eyeTilt: clamp(partial.eyeTilt ?? fb.eyeTilt, -1, 1),
    eyeAperture: clamp(partial.eyeAperture ?? fb.eyeAperture, -1, 1),
    noseLength: clamp(partial.noseLength ?? fb.noseLength, -1, 1),
    noseWidth: clamp(partial.noseWidth ?? fb.noseWidth, -1, 1),
    noseBridge: clamp(partial.noseBridge ?? fb.noseBridge, -1, 1),
    mouthWidth: clamp(partial.mouthWidth ?? fb.mouthWidth, -1, 1),
    lipFullness: clamp(partial.lipFullness ?? fb.lipFullness, -1, 1),
    ageLines: clamp(partial.ageLines ?? fb.ageLines, 0, 1),
  };
}

export function resolveCharacterDna(opts: {
  channelNumber?: number;
  idx: number;
  name?: string;
  age?: number;
  role?: string;
  traits?: string[];
}): FaceDNA {
  const ch = opts.channelNumber && opts.channelNumber > 0 ? opts.channelNumber : opts.idx + 1;
  const hit = cachedDna?.[ch];
  if (hit) {
    if (opts.age !== undefined) {
      return { ...hit, ageLines: clamp(Math.max(hit.ageLines, (opts.age - 26) / 54), 0, 0.95) };
    }
    return hit;
  }
  return fallbackFaceDna(ch, opts);
}
