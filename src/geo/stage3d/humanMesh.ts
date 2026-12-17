/**
 * Pure Mathematical 1:7.5-Proportion 3D Human Anatomy, Sculpted Craniofacial Surface,
 * 2-Bone Analytical Limb IK, Articulated Hands, & Volumetric Ribbon Hair Builder.
 *
 * Zero external 3D assets:
 *  - Every head is sculpted from a continuous 3D cylindrical-spherical manifold deformed
 *    by the resident's 478-landmark `FaceDNA` (brow ridge, recessed orbital sockets,
 *    3D nasal bridge/tip/nostrils, zygomatic cheekbones, chin, jaw angle, and dynamic
 *    speech-viseme lips).
 *  - Canonical frontal UVs align 1:1 with `/faces/uv/{ch}.webp` (`MAT.SKIN_FACE`), while
 *    wet refractive 3D eyeballs (`MAT.EYE_CORNEA`) + blinking 3D eyelids sit inside the
 *    orbital cavities — eliminating flat floating billboard face quads from every angle.
 */

import { ANTHRO_PROPORTIONS, CANONICAL_FACE_UV, type FaceDNA } from './faceDna';
import { MAT, type MatSpec, MeshBuilder } from './geometry';
import { clamp, hexToRgb, shiftHue, type Vec3, v3Add, v3Cross, v3Len, v3Norm, v3Scale, v3Sub } from './math';

// ---------- F3 + F8: articulated hands (grip enum, 0.108*H anthropometry, prop anchors) ----------

/** How a hand holds or rests. Selected from the actor pose, never per-frame state. */
export type HandGrip = 'relaxed' | 'grip' | 'point' | 'type' | 'pinch';

/** Where a gripping hand wraps its prop: the mug handle ring (`handle`) or a plain
 *  glass/body axis (`center`). Drives the curl-centre offset the prop anchors to. */
export type CurlAnchor = 'handle' | 'center';

export interface HandAnchor {
  /** World-space centre of the finger curl (mug handle ring centre / prop axis point),
   *  or null when the grip has no prop (relaxed, type, point). Props anchor to it. */
  curlCenter: Vec3 | null;
  /** For 'pinch': world point where thumb and index tips meet (phone edge anchor). */
  pinchPoint: Vec3 | null;
}

interface HandChain {
  points: Vec3[];
  radii: number[];
}

interface HandLayout {
  /** 4 fingers pinky→index, each knuckle + 2 phalange joints in hand-local space
   *  (origin at the wrist, +Z along the forearm, +X along palm-right). */
  fingers: HandChain[];
  thumb: HandChain;
  nailPlates: { c: Vec3; normal: Vec3 }[];
  curlCenter: Vec3 | null;
  curlRadius: number;
  pinchPoint: Vec3 | null;
}

// F8: Canonical 1.70 m hand length = 1.70 * HAND_TO_HEIGHT (0.108) = 0.1836 m (wrist -> middle tip):
// 0.086 m carpal/metacarpal palm + 0.054 m proximal/mid phalanx + 0.0385 m distal + 0.0051 m pad = 0.1836 m.
const PALM_KNUCKLE_Z = 0.086;
const FINGER_SPREAD_R = [0.030, 0.010, -0.010, -0.030]; // index → pinky, palm-right offsets (20 mm pitch keeps wrap planes clear)
const FINGER_RADII = [0.0090, 0.0092, 0.0086, 0.0078];
const FINGER_P1 = [0.050, 0.054, 0.051, 0.042];
const FINGER_P2 = [0.035, 0.0385, 0.036, 0.029];

/** Rotate (fx, rx) components around the hand's up axis by θ (radians). */
function rot2(fx: number, rx: number, th: number): [number, number] {
  const c = Math.cos(th);
  const s = Math.sin(th);
  return [fx * c - rx * s, fx * s + rx * c];
}

/** Rodrigues rotation of unit-ish v around unit axis k. */
function rotAroundAxis(v: Vec3, k: Vec3, th: number): Vec3 {
  const c = Math.cos(th);
  const s = Math.sin(th);
  const kv = v3Scale(k, v[0] * k[0] + v[1] * k[1] + v[2] * k[2]);
  const kxv = v3Cross(k, v);
  return v3Norm(v3Add(v3Add(v3Scale(v, c), v3Scale(kxv, s)), v3Scale(kv, 1 - c)));
}

/** Point on a vertical cylinder around `cc` at axial height `yAx`, angle `ang` in the XZ plane. */
function wrapOnAxis(cc: Vec3, yAx: number, ang: number, rad: number): Vec3 {
  return [cc[0] + rad * Math.cos(ang), yAx, cc[2] + rad * Math.sin(ang)];
}

/** Bend a 2-segment chain from `base` along `dir0`, folding by `totalAngle` around
 *  unit `axis`. Returns joint points and per-segment radii (tapering to the tip). */
function bendChain(
  base: Vec3,
  dir0: Vec3,
  axis: Vec3,
  totalAngle: number,
  lens: [number, number],
  r0: number,
): HandChain {
  const a1 = rotAroundAxis(dir0, axis, totalAngle * 0.4);
  const a2 = rotAroundAxis(dir0, axis, totalAngle * 0.95);
  const p0 = base;
  const p1 = v3Add(p0, v3Scale(a1, lens[0]));
  const p2 = v3Add(p1, v3Scale(a2, lens[1]));
  return {
    points: [p0, p1, p2],
    radii: [r0, r0 * 0.82, r0 * 0.55],
  };
}

/**
 * F3: pure hand layout for one grip, in hand-local space (wrist origin, forearm = +Z,
 * palm-right = +X, palm-up = +Y), scaled by `hScale`. Knuckles, 2-segment phalanges,
 * opposable thumb and nail plates follow real metacarpal/phalanx ratios; the curl
 * geometry is what props anchor to (mug handle ring, glass body, phone edge).
 */
export function computeHandLayout(grip: HandGrip, hScale: number, anchor: CurlAnchor = 'handle'): HandLayout {
  const s = hScale;
  const fingers: HandChain[] = [];
  const nailPlates: { c: Vec3; normal: Vec3 }[] = [];
  let curlCenter: Vec3 | null = null;
  let curlRadius = 0;
  let pinchPoint: Vec3 | null = null;

  const knuckle = (i: number): Vec3 => [FINGER_SPREAD_R[i] * s, 0, PALM_KNUCKLE_Z * s];

  if (grip === 'grip') {
    // Fingers stack along the prop axis (each digit's knuckle spread becomes an axial
    // offset) and wrap over the same arc around it, so no two digits share a wrap plane
    // and the curl stays concentric with the prop axis (mug handle ring for 'handle').
    const cr = anchor === 'handle' ? 0.048 * s : 0;
    curlCenter = [cr, 0, 0.046 * s];
    curlRadius = anchor === 'handle' ? 0.032 * s : 0.036 * s;
    for (let i = 0; i < 4; i++) {
      // Pre-stack the knuckle row along the prop axis so the proximal segments keep
      // clear of each other on their way to the wrap circle.
      const base = knuckle(i);
      const k: Vec3 = [base[0], FINGER_SPREAD_R[i] * 0.45 * s, base[2]];
      const v: Vec3 = v3Sub(k, curlCenter!);
      const a = Math.atan2(v[2], v[0]);
      const yAx = FINGER_SPREAD_R[i] * s;
      const p1 = wrapOnAxis(curlCenter!, yAx * 0.78, a, curlRadius * 1.45);
      const p2 = wrapOnAxis(curlCenter!, yAx, a + 1.15, curlRadius * 0.9);
      fingers.push({
        points: [k, p1, p2],
        radii: [FINGER_RADII[i] * s, FINGER_RADII[i] * 0.85 * s, FINGER_RADII[i] * 0.55 * s],
      });
      const nv = v3Norm([p2[0] - curlCenter![0], 0, p2[2] - curlCenter![2]]);
      nailPlates.push({ c: v3Add(p2, v3Scale(nv, 0.006 * s)), normal: nv });
    }
  } else if (grip === 'pinch') {
    // Index curls down to meet the thumb tip at the phone edge; the rest fold relaxed.
    pinchPoint = [0.008 * s, -0.014 * s, 0.074 * s];
    for (let i = 0; i < 4; i++) {
      const k = knuckle(i);
      if (i === 0) {
        const toTip: Vec3 = v3Sub(pinchPoint, k);
        // Bow the index outward between knuckle and pinch so the chain keeps > 13 mm
        // clearance from the middle finger's knuckle at every point.
        const mid = v3Add(v3Add(k, v3Scale(toTip, 0.5)), [0.015 * s, 0, -0.002 * s]);
        fingers.push({
          points: [k, mid, pinchPoint],
          radii: [FINGER_RADII[0] * s, FINGER_RADII[0] * 0.85 * s, FINGER_RADII[0] * 0.6 * s],
        });
        nailPlates.push({ c: v3Add(pinchPoint, [0, 0.004 * s, 0]), normal: [0, 1, 0] });
      } else {
        fingers.push(bendChain(k, [0, 0, 1], [1, 0, 0], 0.85, [FINGER_P1[i] * s, FINGER_P2[i] * s], FINGER_RADII[i] * s));
      }
    }
  } else if (grip === 'point') {
    // Index extended straight; the other three fold into the palm.
    for (let i = 0; i < 4; i++) {
      const k = knuckle(i);
      if (i === 0) {
        const mid: Vec3 = [FINGER_SPREAD_R[0] * s, 0, (PALM_KNUCKLE_Z + FINGER_P1[0]) * s];
        const tip: Vec3 = [FINGER_SPREAD_R[0] * s, 0.002 * s, (PALM_KNUCKLE_Z + FINGER_P1[0] + FINGER_P2[0]) * s];
        fingers.push({ points: [k, mid, tip], radii: [FINGER_RADII[0] * s, FINGER_RADII[0] * 0.85 * s, FINGER_RADII[0] * 0.55 * s] });
        nailPlates.push({ c: v3Add(tip, [0, 0.004 * s, -0.004 * s]), normal: [0, 1, 0] });
      } else {
        fingers.push(bendChain(k, [0, 0, 1], [1, 0, 0], 1.5, [FINGER_P1[i] * s, FINGER_P2[i] * s], FINGER_RADII[i] * s));
      }
    }
  } else {
    // relaxed + type: gentle downward fold (type stays flatter so tips reach key tops).
    const th = grip === 'type' ? 0.22 : 0.45;
    for (let i = 0; i < 4; i++) {
      const chain = bendChain(knuckle(i), [0, 0, 1], [1, 0, 0], th, [FINGER_P1[i] * s, FINGER_P2[i] * s], FINGER_RADII[i] * s);
      fingers.push(chain);
      nailPlates.push({ c: v3Add(chain.points[2], [0, 0.004 * s, -0.004 * s]), normal: [0, 1, 0] });
    }
  }

  // Opposable 2-segment thumb from the inner heel of the palm.
  let thumb: HandChain;
  const thBase: Vec3 = [-0.025 * s, -0.002 * s, 0.024 * s];
  if (grip === 'grip') {
    // Thumb opposes from the far side of the prop axis, just outside the finger stack.
    const v = v3Sub(thBase, curlCenter!);
    const aTh = Math.atan2(v[2], v[0]);
    const t1 = wrapOnAxis(curlCenter!, 0.022 * s, aTh - 0.55, curlRadius * 1.15);
    const t2 = wrapOnAxis(curlCenter!, 0.044 * s, aTh - 1.15, curlRadius * 0.85);
    thumb = { points: [thBase, t1, t2], radii: [0.011 * s, 0.0094 * s, 0.0076 * s] };
    const nv = v3Norm([t2[0] - curlCenter![0], 0, t2[2] - curlCenter![2]]);
    nailPlates.push({ c: v3Add(t2, v3Scale(nv, 0.005 * s)), normal: nv });
  } else if (grip === 'pinch') {
    thumb = {
      points: [thBase, [0.004 * s, -0.005 * s, 0.048 * s], pinchPoint!],
      radii: [0.011 * s, 0.0094 * s, 0.0075 * s],
    };
    nailPlates.push({ c: v3Add(pinchPoint!, [0, 0.005 * s, 0]), normal: [0, 1, 0] });
  } else {
    thumb = bendChain(thBase, v3Norm([0.45, 0, 0.89]), [1, 0, 0], grip === 'type' ? 0.15 : 0.3, [0.036 * s, 0.030 * s], 0.011 * s);
    nailPlates.push({ c: v3Add(thumb.points[2], [0.002 * s, 0.004 * s, 0]), normal: [0, 1, 0] });
  }

  return { fingers, thumb, nailPlates, curlCenter, curlRadius, pinchPoint };
}

/** Euler (rx, ry, 0) for mat4TRS (R = Ry·Rx·Rz) so a +Z-facing quad's normal maps to `n`. */
function eulerForNormal(n: Vec3): Vec3 {
  const ny = clamp(n[1], -0.999, 0.999);
  const rx = -Math.asin(ny);
  const cosRx = Math.cos(rx);
  let ry = Math.atan2(n[0], n[2]);
  if (cosRx < 1e-4) ry = 0;
  return [rx, ry, 0];
}

function mirrorChain(ch: HandChain): HandChain {
  return {
    points: ch.points.map((p) => [-p[0], p[1], p[2]] as Vec3),
    radii: ch.radii,
  };
}

function mirrorLayout(l: HandLayout): HandLayout {
  return {
    fingers: l.fingers.map(mirrorChain),
    thumb: mirrorChain(l.thumb),
    nailPlates: l.nailPlates.map((n) => ({ c: [-n.c[0], n.c[1], n.c[2]] as Vec3, normal: v3Norm([-n.normal[0], n.normal[1], n.normal[2]]) })),
    curlCenter: l.curlCenter ? ([-l.curlCenter[0], l.curlCenter[1], l.curlCenter[2]] as Vec3) : null,
    curlRadius: l.curlRadius,
    pinchPoint: l.pinchPoint ? ([-l.pinchPoint[0], l.pinchPoint[1], l.pinchPoint[2]] as Vec3) : null,
  };
}

// ---------- Face LOD (story F2) & Actor LOD (RS-106 / N1) ----------

/** Discrete actor mesh LOD tier: 0 = full hero detail, 1 = mid (~45% fewer verts), 2 = far silhouette. */
/**
 * R1: pose read-out for a ragdolled actor. `up` is the rig's world-space pelvis→head
 * axis; the result is the body-local pitch/roll (radians) that turns an upright mesh
 * into the fallen silhouette, with yaw left to the caller's model matrix.
 */
export function ragdollBodyTilt(
  up: readonly [number, number, number],
  yaw: number,
): { pitch: number; roll: number } {
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  const forward = up[0] * sy + up[2] * cy;
  const right = up[0] * cy - up[2] * sy;
  const vertical = up[1] < 0.02 ? 0.02 : up[1];
  return {
    pitch: Math.atan2(forward, vertical),
    roll: -Math.atan2(right, vertical),
  };
}

export type ActorLod = 0 | 1 | 2;

/** Camera distance thresholds for discrete actor LOD selection. */
export const ACTOR_LOD_MID_M = 6.5;
export const ACTOR_LOD_FAR_M = 15.0;

/** Select actor mesh LOD tier from camera distance (star stays crisp longer). */
export function actorLodForDistance(camDistM: number, isMain = false): ActorLod {
  if (isMain) return camDistM > 18.0 ? 1 : 0;
  if (camDistM <= ACTOR_LOD_MID_M) return 0;
  if (camDistM <= ACTOR_LOD_FAR_M) return 1;
  return 2;
}

/** Camera distance at or below which the full 3D facial detail renders. */
export const FACE_LOD_NEAR_M = 4.0;

export type FaceLod = 'near' | 'far';

/** Far (> 4 m) swaps to a bold high-contrast feature set derived from the same FaceDNA. */
export function faceLodForDistance(camDistM: number): FaceLod {
  return camDistM <= FACE_LOD_NEAR_M ? 'near' : 'far';
}

/**
 * Absolute feature-size floors (metres). Every face keeps readable eyes, brows and a
 * mouth at TV distance: iris ≥ 10 mm, brow bar ≥ 5 mm, mouth ≥ 14 mm.
 */
export const FACE_DIM_FLOORS_M = {
  irisDiameter: 0.010,
  browBarThickness: 0.005,
  mouthWidth: 0.014,
} as const;

/**
 * Feature dimensions for one resident, with the absolute floors enforced
 * (independent of `hScale`, so a short child-like resident still reads at distance).
 */
export function faceFeatureDims(dna: FaceDNA, hScale: number): {
  irisDiameterM: number;
  browBarThicknessM: number;
  mouthWidthM: number;
} {
  // Iris occupies er < 0.52 of the eyeball dome (matches shader matId 30).
  const irisDiameterM = Math.max(2 * 0.52 * 0.0128 * hScale, FACE_DIM_FLOORS_M.irisDiameter);
  const browBarThicknessM = Math.max(0.0065 * hScale, FACE_DIM_FLOORS_M.browBarThickness);
  // uTex mouth half-width -> metres across the front of the head (chord at lip height).
  const mWidth = 0.125 * (1 + dna.mouthWidth * 0.16);
  const mouthWidthM = Math.max(
    2 * mWidth * 2 * CANONICAL_FACE_UV.maxAzimuthRad * 0.095 * hScale * 0.62,
    FACE_DIM_FLOORS_M.mouthWidth,
  );
  return { irisDiameterM, browBarThicknessM, mouthWidthM };
}

/** WCAG 2.1 relative luminance of an #rrggbb colour (linear-light space). */
export function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex);
  const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** WCAG contrast ratio between two luminances (1 .. 21). */
export function luminanceContrast(a: number, b: number): number {
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function mixHexChannel(x: number, y: number, t: number): number {
  return Math.round(clamp(x + (y - x) * t, 0, 1) * 255);
}

function mixHex(a: string, b: string, t: number): string {
  const [r1, g1, b1] = hexToRgb(a);
  const [r2, g2, b2] = hexToRgb(b);
  const c = [mixHexChannel(r1, r2, t), mixHexChannel(g1, g2, t), mixHexChannel(b1, b2, t)];
  return '#' + c.map((v) => v.toString(16).padStart(2, '0')).join('');
}

/**
 * Push a candidate feature colour until it clears the 3:1 luminance contrast floor
 * against the resident's skin — darkening on light skin, brightening on dark skin
 * (a darker tone can never clear 3:1 against an already-dark albedo).
 */
function ensureContrast(base: string, skinLum: number): string {
  const dark = skinLum > 0.18;
  let cur = base;
  for (let i = 0; i < 24; i++) {
    if (luminanceContrast(relativeLuminance(cur), skinLum) >= 3.0) return cur;
    cur = dark ? mixHex(cur, '#000000', 0.22) : mixHex(cur, '#ffffff', 0.22);
  }
  return dark ? '#000000' : '#ffffff';
}

/**
 * High-contrast far-LOD feature colours, all derived from the same FaceDNA row
 * (never a second invented face): brows/lash/nose from hair + skin shadow tones,
 * lips from a skin-anchored vermilion shift. Each clears 3:1 against the skin.
 */
export function faceFeatureColors(dna: FaceDNA): {
  brow: string;
  lash: string;
  noseShadow: string;
  lip: string;
} {
  const skinLum = relativeLuminance(dna.skinHex);
  const vermilion = dna.gender === 'm' ? '#7a4038' : '#96503f';
  return {
    brow: ensureContrast(shiftHue(dna.hairHex, 0, 0.9, 0.85), skinLum),
    lash: ensureContrast(shiftHue(dna.hairHex, 0, 0.8, 0.6), skinLum),
    noseShadow: ensureContrast(mixHex(dna.skinHex, '#3a2a22', 0.55), skinLum),
    lip: ensureContrast(mixHex(dna.skinHex, vermilion, 0.62), skinLum),
  };
}

export type TwoBoneIKResult = {
  mid: Vec3;
  end: Vec3;
};

/**
 * Exact law-of-cosines 2-bone analytical Inverse Kinematics solver.
 * Given root joint `root`, target `goal`, bend direction hint `poleDir`, and bone lengths
 * `(lenA, lenB)`, returns knee/elbow `mid` and clamped `end` with zero NaNs.
 */
export function solveTwoBoneIK(
  root: Vec3,
  goal: Vec3,
  poleDir: Vec3,
  lenA: number,
  lenB: number,
): TwoBoneIKResult {
  const diff = v3Sub(goal, root);
  const rawDist = v3Len(diff);
  const minReach = Math.max(0.02, Math.abs(lenA - lenB) + 0.008);
  const maxReach = Math.max(minReach + 0.01, (lenA + lenB) * 0.992);
  const d = clamp(rawDist, minReach, maxReach);

  const dir: Vec3 = rawDist > 1e-5 ? v3Scale(diff, 1 / rawDist) : [0, -1, 0];
  const clampedEnd = v3Add(root, v3Scale(dir, d));

  // Orthonormal bend plane spanned by `dir` and orthogonalized `poleDir`
  const proj = dir[0] * poleDir[0] + dir[1] * poleDir[1] + dir[2] * poleDir[2];
  let bend = v3Sub(poleDir, v3Scale(dir, proj));
  if (v3Len(bend) < 1e-4) {
    bend = Math.abs(dir[2]) < 0.9 ? v3Cross(dir, [1, 0, 0]) : v3Cross(dir, [0, 1, 0]);
  }
  bend = v3Norm(bend);

  const cosA = clamp((lenA * lenA + d * d - lenB * lenB) / Math.max(2 * lenA * d, 1e-5), -1, 1);
  const sinA = Math.sqrt(Math.max(0, 1 - cosA * cosA));

  const mid: Vec3 = [
    root[0] + dir[0] * (lenA * cosA) + bend[0] * (lenA * sinA),
    root[1] + dir[1] * (lenA * cosA) + bend[1] * (lenA * sinA),
    root[2] + dir[2] * (lenA * cosA) + bend[2] * (lenA * sinA),
  ];
  return { mid, end: clampedEnd };
}

function gauss2(x: number, y: number, cx: number, cy: number, sx: number, sy: number): number {
  const dx = (x - cx) / sx;
  const dy = (y - cy) / sy;
  const r2 = dx * dx + dy * dy;
  return r2 > 9.0 ? 0.0 : Math.exp(-0.5 * r2);
}

export type HeadRenderOptions = {
  dna: FaceDNA;
  headCenter: Vec3; // World-space center of cranium
  yaw: number;
  pitch: number;
  roll?: number;
  scale: number; // Overall world scale multiplier (typically ~1.0)
  faceLayer: number; // >= 0 when bound in u_faceArray, -1 for pure procedural skin
  blink: number; // 0 = open, 1 = fully closed
  gazeYaw: number; // -0.35 .. +0.35 rad local eye yaw
  gazePitch: number; // -0.22 .. +0.22 rad local eye pitch
  speechOpen: number; // 0 .. 1 live syllable jaw/lip opening
  smile: number; // -0.3 .. +1.0 mood smile curve
  /** Camera-aware face LOD (story F2) or discrete actor LOD tier (RS-106 / N1). Defaults to 'near' (0). */
  lod?: FaceLod | ActorLod;
  hoodMat?: MatSpec; // Rain hood if active
  hairSway?: [number, number]; // [swayX, swayZ] secondary inertia + wind sway
  hairChainOffsets?: [Vec3, Vec3]; // G4: 3-node Verlet [node1, node2] [dx, dy, dz] displacements
  hairChain?: [[number, number], [number, number], [number, number]]; // US-019 (G4) 3-node Verlet chain offsets
  hairWet?: boolean; // G6: rain darkens hair ×0.82 and glosses it down
  /** EW4: optional warm-weather skin exertion roughness override (0.34 above 88°F outdoors). */
  skinRoughness?: number;
  /** Optional contextual eyewear when FaceDNA has no built-in glasses (scholarly reading specs or sunny outdoor sunglasses). */
  eyewearOverride?: 'reading' | 'horn_rim' | 'sunglasses' | 'wayfarer_sun';
};

/**
 * Emits a true 1:7.5-scale 3D sculpted human head with:
 *  - Continuous parametric craniofacial surface deformed by `FaceDNA`
 *  - Canonical frontal UV mapping (`MAT.SKIN_FACE`) seamlessly blending into `dna.skinHex`
 *  - Recessed orbital cavities + real wet 3D eyeballs (`MAT.EYE_CORNEA`) + blinking 3D eyelids
 *  - Live 3D jaw/lip speech articulation + subtle inner teeth arc
 *  - Anatomical helical 3D ears, strand-lofted 3D hair, facial hair, and eyewear
 */
export function appendBiometricHead3D(mb: MeshBuilder, opts: HeadRenderOptions): { crownTopY: number } {
  const { dna, headCenter, yaw, pitch, scale, faceLayer, blink, gazeYaw, gazePitch, speechOpen, smile } = opts;
  const actorLod: ActorLod = opts.lod === 1 ? 1 : opts.lod === 2 ? 2 : 0;
  const isFarFace = opts.lod === 'far' || actorLod === 1;
  const roll = opts.roll ?? 0;

  // F8: True 1:7.5 adult head dimensions derived from ANTHRO_PROPORTIONS.HEAD_TO_HEIGHT
  const hScale = (dna.heightM / ANTHRO_PROPORTIONS.CANON_HEIGHT_M) * scale;
  const baseRx = 0.077 * (1 + dna.jawWidth * 0.065) * hScale;
  const baseRy =
    ANTHRO_PROPORTIONS.CANON_HEIGHT_M *
    ANTHRO_PROPORTIONS.HEAD_TO_HEIGHT *
    0.50294 *
    (1 + dna.faceAspect * 0.025) *
    hScale;
  const baseRz = 0.095 * hScale;

  // Rotation basis: Pitch (X) -> Roll (Z) -> Yaw (Y)
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  const cp = Math.cos(pitch), sp = Math.sin(pitch);
  const cr = Math.cos(roll), sr = Math.sin(roll);

  const headToWorld = (lx: number, ly: number, lz: number): Vec3 => {
    // Roll around Z
    const x1 = lx * cr - ly * sr;
    const y1 = lx * sr + ly * cr;
    // Pitch around X (positive pitch tilts chin down / looks down)
    const y2 = y1 * cp - lz * sp;
    const z2 = y1 * sp + lz * cp;
    // Yaw around Y
    return [
      headCenter[0] + x1 * cy + z2 * sy,
      headCenter[1] + y2,
      headCenter[2] - x1 * sy + z2 * cy,
    ];
  };

  const hasUvFace = faceLayer >= 0;
  const baseSkinRough = opts.skinRoughness ?? 0.47;
  const headSkinSpec: MatSpec = {
    color: dna.skinHex,
    mat: hasUvFace ? MAT.SKIN_FACE : MAT.CHARACTER,
    roughness: Math.max(0.28, baseSkinRough - 0.01) + dna.ageLines * 0.07,
    metallic: dna.melanin, // Passed cleanly to shader for chromophore SSS calibration!
    anim: hasUvFace ? faceLayer : -1,
  };
  const bodySkinSpec: MatSpec = {
    color: dna.skinHex,
    mat: MAT.CHARACTER,
    roughness: baseSkinRough,
    metallic: dna.melanin,
  };
  // Clamp extreme photo-glare highlights on dark hair so crown crests read as natural tonal sheen, never skin-colored patches
  const safeHighlightHex = mixHex(dna.hairHex, dna.hairHighlightHex, 0.34);
  const hairSpec: MatSpec = {
    // G6: wet hair darkens (×0.82) in rain.
    color: opts.hairWet ? shadeHex(dna.hairHex, 0.82) : dna.hairHex,
    mat: MAT.HAIR,
    roughness: opts.hairWet ? 0.26 : 0.34,
  };
  const hairHiSpec: MatSpec = {
    color: opts.hairWet ? shadeHex(safeHighlightHex, 0.82) : safeHighlightHex,
    mat: MAT.HAIR,
    roughness: opts.hairWet ? 0.24 : 0.31,
  };

  // RS-106 / N1 (lod === 2): ultra-lean cranial silhouette + simple hair cap (<= 280 total actor verts).
  if (actorLod === 2) {
    mb.addEllipsoid(
      headCenter[0],
      headCenter[1],
      headCenter[2],
      baseRx,
      baseRy,
      baseRz,
      8,
      5,
      bodySkinSpec,
      [pitch, yaw, roll],
    );
    if (opts.hoodMat) {
      const hp = headToWorld(0, 0.012 * hScale, -0.012 * hScale);
      mb.addEllipsoid(hp[0], hp[1], hp[2], baseRx * 1.24, baseRy * 1.18, baseRz * 1.22, 8, 5, opts.hoodMat, [pitch, yaw, 0], 0, Math.PI * 0.68);
    } else {
      appendHairShell3D(
        mb,
        headToWorld,
        baseRx,
        baseRy,
        baseRz,
        hairSpec,
        hairSpec,
        1.068,
        { frontV: CANONICAL_FACE_UV.hairlineV, sideV: 0.56, backV: 0.14, recess: dna.hairSilhouette === 'receding_crop' },
        2,
      );
    }
    return { crownTopY: headCenter[1] + baseRy * 1.18 };
  }

  const eyeUOffset = 0.145 * (1 + dna.eyeSpacing * 0.12);
  const eyeUL = 0.5 - eyeUOffset; // ~0.355
  const eyeUR = 0.5 + eyeUOffset; // ~0.645
  const eyeV = CANONICAL_FACE_UV.eyeV; // 0.585

  // 1. Continuous 3D Parametric Craniofacial Mesh (32x22 at lod=0, 20x14 at lod=1)
  mb.addParametricPatch(
    actorLod === 1 ? 20 : 32,
    actorLod === 1 ? 14 : 22,
    (uGrid, vGrid) => {
      // theta = 0 is +Z (nose front); theta = -PI/2 is -X (viewer left); theta = +PI/2 is +X (viewer right)
      const theta = (uGrid - 0.5) * Math.PI * 2;
      // phi from bottom submental chin (0.93*PI) to crown top (0.05*PI)
      const phi = (0.935 - vGrid * 0.885) * Math.PI;
      const sphi = Math.sin(phi);
      const cphi = Math.cos(phi); // -0.98 at chin -> +0.98 at crown
      const st = Math.sin(theta);
      const ct = Math.cos(theta);

      // Canonical vertical face coordinate vTex in [0, 1] (0 = chin tip, 1 = hairline)
      const vTex = clamp((cphi + 0.84) / 1.56, 0.0, 1.0);
      const frontMask = Math.max(0, ct);
      const frontFace = Math.pow(frontMask, 0.75);
      const uTex = clamp(0.5 + theta / (2 * CANONICAL_FACE_UV.maxAzimuthRad), 0.01, 0.99);

      // Anatomical skull vs jaw taper
      const jawZone = clamp((0.52 - vTex) / 0.52, 0, 1);
      const jawNarrow = 1.0 - jawZone * jawZone * (0.28 - dna.jawWidth * 0.09);
      const templeIndent = 1.0 - 0.045 * gauss2(Math.abs(uTex - 0.5), vTex, 0.34, 0.66, 0.09, 0.12) * frontFace;
      const backSkull = ct < 0 ? 1.0 + 0.06 * Math.pow(-ct, 1.4) * clamp(1 - jawZone * 1.3, 0, 1) : 1.0;

      let lx = baseRx * sphi * st * jawNarrow * templeIndent;
      let ly = baseRy * cphi;
      let lz = baseRz * sphi * ct * backSkull;

      // Sculptural facial topology on front hemisphere
      if (ct > -0.15) {
        const fw = clamp((ct + 0.15) / 1.15, 0, 1);
        const sH = hScale;

        // Chin mental protuberance + dynamic speech jaw drop
        const chinW = gauss2(uTex, vTex, 0.50, 0.08, 0.13, 0.085);
        lz += chinW * (0.009 + dna.chinProjection * 0.0045) * sH * fw;
        ly -= chinW * dna.chinProjection * 0.003 * sH * fw;

        // Zygomatic cheekbones (malar arch)
        const cheekW =
          gauss2(uTex, vTex, 0.25, 0.49, 0.10, 0.095) +
          gauss2(uTex, vTex, 0.75, 0.49, 0.10, 0.095);
        const cheekBoost = 0.0075 * (1 + dna.cheekboneProminence * 0.38) * sH * fw;
        lz += cheekW * cheekBoost * 0.85;
        lx += Math.sign(st) * cheekW * cheekBoost * 0.55;

        // Supraorbital brow ridge
        const browV = CANONICAL_FACE_UV.browV + dna.browHeight * 0.015;
        const browW =
          gauss2(uTex, vTex, eyeUL - 0.01, browV, 0.095, 0.042) +
          gauss2(uTex, vTex, eyeUR + 0.01, browV, 0.095, 0.042) +
          0.45 * gauss2(uTex, vTex, 0.50, browV - 0.015, 0.06, 0.038);
        lz += browW * (dna.gender === 'm' ? 0.0075 : 0.0048) * sH * fw;

        // Recessed orbital cavities + subtle convex corneal dome right at eye center!
        const orbW =
          gauss2(uTex, vTex, eyeUL, eyeV, 0.072, 0.054) +
          gauss2(uTex, vTex, eyeUR, eyeV, 0.072, 0.054);
        const corneaDome =
          gauss2(uTex, vTex, eyeUL, eyeV, 0.036, 0.026) +
          gauss2(uTex, vTex, eyeUR, eyeV, 0.036, 0.026);
        lz += (-orbW * 0.0095 + corneaDome * 0.0062) * sH * fw;

        // 3D Nasal dorsum bridge, pronasale tip & paired alar nostrils!
        const nTipV = CANONICAL_FACE_UV.noseTipV - dna.noseLength * 0.016;
        const bridgeSpan = clamp((vTex - nTipV) / Math.max(0.62 - nTipV, 0.08), 0, 1);
        const onBridge =
          vTex >= nTipV - 0.02 && vTex <= 0.64
            ? Math.exp(-Math.pow((uTex - 0.5) / 0.042, 2)) * Math.sin(bridgeSpan * Math.PI)
            : 0;
        const noseTip = gauss2(uTex, vTex, 0.50, nTipV, 0.048, 0.046);
        const alarOff = 0.064 * (1 + dna.noseWidth * 0.22);
        const alae =
          gauss2(uTex, vTex, 0.50 - alarOff, nTipV - 0.028, 0.036, 0.032) +
          gauss2(uTex, vTex, 0.50 + alarOff, nTipV - 0.028, 0.036, 0.032);
        const noseScale = 1 + dna.noseBridge * 0.24;
        lz += (onBridge * 0.0135 + noseTip * 0.0215 + alae * 0.0095) * noseScale * sH * fw;

        // Contoured 3D upper & lower vermilion lips + smile corner lift + speech jaw opening
        const mWidth = 0.125 * (1 + dna.mouthWidth * 0.16);
        const lipScale = 1 + dna.lipFullness * 0.28;
        const upperLip = gauss2(uTex, vTex, 0.50, 0.300, mWidth * 0.78, 0.026);
        const lowerLip = gauss2(uTex, vTex, 0.50, 0.232, mWidth * 0.72, 0.028);
        lz += (upperLip * 0.0072 + lowerLip * 0.0080) * lipScale * sH * fw;

        // Smile lifts mouth corners subtly
        const cornerW =
          gauss2(uTex, vTex, 0.50 - mWidth, 0.268, 0.045, 0.04) +
          gauss2(uTex, vTex, 0.50 + mWidth, 0.268, 0.045, 0.04);
        ly += cornerW * smile * 0.0045 * sH * fw;

        // Dynamic jaw & lower-lip drop during active speech!
        if (speechOpen > 0.01 && vTex < 0.275) {
          const jawDropMask = smoothstepLocal(0.275, 0.16, vTex) * gauss2(uTex, 0.2, 0.5, 0.2, 0.28, 1.0);
          ly -= jawDropMask * speechOpen * 0.0145 * sH * fw;
          lz -= jawDropMask * speechOpen * 0.004 * sH * fw;
          // Recessed oral shadow groove right along lip seam when open
          const seamGroove = gauss2(uTex, vTex, 0.50, 0.265, mWidth * 0.65, 0.018);
          lz -= seamGroove * speechOpen * 0.014 * sH * fw;
        }
      }

      // Fade peripheral UVs beyond +/- 0.45*PI cleanly into neutral edge so shader blends into body skin
      const uvOut: [number, number] =
        ct > 0.08 ? [uTex, clamp(vTex, 0.01, 0.99)] : [0.01, 0.5];

      return {
        pos: headToWorld(lx, ly, lz),
        uv: uvOut,
      };
    },
    headSkinSpec,
    true,
    false, // theta increases -PI->+PI (+X right) & phi decreases PI->0 (+Y up) => dU x dV points OUTWARD (+Z)!
  );

  // Subtle inner upper teeth glint when speaking openly
  if (speechOpen > 0.22 && actorLod === 0) {
    const teethPos = headToWorld(0, -0.048 * hScale, baseRz * 0.90);
    mb.addBox(
      teethPos[0],
      teethPos[1],
      teethPos[2],
      0.026 * hScale,
      0.006 * hScale,
      0.008 * hScale,
      { color: '#ece7dc', mat: MAT.CERAMIC, roughness: 0.16 },
      [pitch, yaw, roll],
    );
  }

  // 2. Recessed 3D Wet Refractive Eyeballs (`MAT.EYE_CORNEA`) + Blinking 3D Eyelids!
  const eyePhi = (0.935 - ((eyeV * 1.56 - 0.84 + 0.935) / 1.87)) * Math.PI;
  void eyePhi;
  const eyeLocalY = baseRy * (eyeV * 1.56 - 0.84);
  const eyeThetaOff = eyeUOffset * (2 * CANONICAL_FACE_UV.maxAzimuthRad);
  const eyeLocalX = baseRx * Math.sin(eyeThetaOff) * 0.94;
  const eyeLocalZ = baseRz * Math.cos(eyeThetaOff) * 0.905;
  // Iris diameter = 2 * 0.52 * eyeRadius (iris occupies er < 0.52 of the dome, shader matId 30).
  const eyeRadius = Math.max(0.0128 * hScale, FACE_DIM_FLOORS_M.irisDiameter / (2 * 0.52));

  const corneaSpec: MatSpec = {
    color: dna.irisHex,
    mat: MAT.EYE_CORNEA,
    roughness: 0.04,
    anim: clamp(dna.eyeAperture * 0.5 + 0.5, 0.1, 0.95),
  };

  for (const side of [-1, 1] as const) {
    const eCenter = headToWorld(side * eyeLocalX, eyeLocalY, eyeLocalZ);
    if (!hasUvFace || isFarFace) {
      // Procedural refractive 3D eyeball (and far-LOD readable iris dome >= 10 mm)
      const eSegU = actorLod === 1 ? 8 : 14;
      const eSegV = actorLod === 1 ? 6 : 10;
      const eZ = isFarFace && hasUvFace ? eyeLocalZ + 0.003 * hScale : eyeLocalZ;
      const ePos = isFarFace && hasUvFace ? headToWorld(side * eyeLocalX, eyeLocalY, eZ) : eCenter;
      mb.addEllipsoid(
        ePos[0],
        ePos[1],
        ePos[2],
        eyeRadius,
        eyeRadius * 0.96,
        eyeRadius,
        eSegU,
        eSegV,
        corneaSpec,
        [pitch + gazePitch, yaw + gazeYaw - Math.PI * 0.5, 0],
      );
    }

    // Animated 3D upper skin eyelid sweep during active blink!
    const lidClose = clamp(blink, 0, 1);
    if ((!hasUvFace && actorLod === 0) || lidClose > 0.06) {
      const upperSpan = Math.PI * (0.30 + lidClose * 0.30);
      mb.addEllipsoid(
        eCenter[0],
        eCenter[1] + 0.001 * hScale,
        eCenter[2] + 0.0032 * hScale,
        eyeRadius * 1.18,
        eyeRadius * 1.06,
        eyeRadius * 1.16,
        actorLod === 1 ? 8 : 12,
        actorLod === 1 ? 5 : 7,
        bodySkinSpec,
        [pitch + 0.16 - lidClose * 0.24, yaw, side * dna.eyeTilt * 0.08],
        0,
        upperSpan,
      );
    }
  }

  // US-009 / F2: bold high-contrast far-LOD facial features (> 4 m TV distance / lod 1).
  // Derived strictly from the resident's own FaceDNA; enforces >= 10 mm iris, >= 5 mm brow bar,
  // >= 14 mm mouth width, and >= 3:1 luminance contrast against skin without touching lod=0 counts.
  if (isFarFace) {
    const fDims = faceFeatureDims(dna, hScale);
    const fCols = faceFeatureColors(dna);
    const browV = CANONICAL_FACE_UV.browV + dna.browHeight * 0.015;
    const browLocalY = baseRy * (browV * 1.56 - 0.84);
    const browLocalZ = baseRz * Math.cos(eyeThetaOff) * 0.94 + 0.006 * hScale;
    const browWidth = Math.max(0.026 * hScale, fDims.irisDiameterM * 2.1);
    const browMat: MatSpec = { color: fCols.brow, mat: MAT.HAIR, roughness: 0.52 };
    const lashMat: MatSpec = { color: fCols.lash, mat: MAT.MATTE, roughness: 0.65 };
    for (const side of [-1, 1] as const) {
      const bPos = headToWorld(side * eyeLocalX, browLocalY, browLocalZ);
      mb.addBox(
        bPos[0],
        bPos[1],
        bPos[2],
        browWidth,
        fDims.browBarThicknessM,
        0.007 * hScale,
        browMat,
        [pitch, yaw - side * 0.18, side * dna.browTilt * 0.12],
      );
      const lPos = headToWorld(side * eyeLocalX, eyeLocalY + eyeRadius * 0.78, eyeLocalZ + eyeRadius * 0.78);
      mb.addBox(
        lPos[0],
        lPos[1],
        lPos[2],
        browWidth * 0.84,
        Math.max(0.003 * hScale, 0.0028),
        0.005 * hScale,
        lashMat,
        [pitch, yaw - side * 0.16, side * dna.eyeTilt * 0.08],
      );
    }
    const nTipV = CANONICAL_FACE_UV.noseTipV - dna.noseLength * 0.016;
    const nShadowCphi = (nTipV - 0.036) * 1.56 - 0.84;
    const nShadowSphi = Math.sqrt(Math.max(0, 1 - nShadowCphi * nShadowCphi));
    const nShadowPos = headToWorld(0, baseRy * nShadowCphi, baseRz * nShadowSphi + 0.010 * hScale);
    mb.addBox(
      nShadowPos[0],
      nShadowPos[1],
      nShadowPos[2],
      Math.max(0.012 * (1 + dna.noseWidth * 0.2) * hScale, 0.010),
      Math.max(0.0038 * hScale, 0.0035),
      0.006 * hScale,
      { color: fCols.noseShadow, mat: MAT.MATTE, roughness: 0.78 },
      [pitch, yaw, roll],
    );
    const mouthCphi = 0.268 * 1.56 - 0.84;
    const mouthSphi = Math.sqrt(Math.max(0, 1 - mouthCphi * mouthCphi));
    const mouthPos = headToWorld(0, baseRy * mouthCphi - speechOpen * 0.005 * hScale, baseRz * mouthSphi + 0.008 * hScale);
    mb.addBox(
      mouthPos[0],
      mouthPos[1],
      mouthPos[2],
      fDims.mouthWidthM,
      Math.max(0.0055 * hScale, 0.005 + speechOpen * 0.010 * hScale),
      0.008 * hScale,
      { color: fCols.lip, mat: MAT.MATTE, roughness: 0.56 },
      [pitch, yaw, roll],
    );
  }

  // 3. Anatomical Helical 3D Ears + Optional Gold/Silver Stud/Hoop Earrings
  for (const side of [-1, 1] as const) {
    const earPos = headToWorld(side * baseRx * 0.98, -0.006 * hScale, -0.008 * hScale);
    mb.addEllipsoid(
      earPos[0],
      earPos[1],
      earPos[2],
      0.011 * hScale,
      0.026 * hScale,
      0.016 * hScale,
      actorLod === 1 ? 6 : 8,
      actorLod === 1 ? 4 : 6,
      bodySkinSpec,
      [pitch, yaw - side * 0.22, side * 0.08],
    );
    if (dna.earrings && actorLod === 0) {
      const drop = headToWorld(side * baseRx * 1.02, -0.032 * hScale, -0.006 * hScale);
      mb.addTorus(
        drop[0],
        drop[1],
        drop[2],
        0.0075 * hScale,
        0.0016 * hScale,
        10,
        5,
        { color: '#dfb858', mat: MAT.METAL, roughness: 0.18, metallic: 0.92 },
        [0, yaw + Math.PI * 0.5, 0],
      );
    }
  }

  // 4. Sculpted 3D Facial Hair (Stubble / Boxed Beard / Full Beard / Mustache / Goatee)
  if (dna.facialHair !== 'none') {
    const beardMat: MatSpec =
      dna.facialHair === 'stubble'
        ? { color: shiftHue(dna.hairHex, 0, 0.75, 1.15), mat: MAT.HAIR, roughness: 0.55 }
        : hairSpec;

    if (dna.facialHair === 'mustache' || dna.facialHair === 'boxed_beard' || dna.facialHair === 'full_beard' || dna.facialHair === 'goatee') {
      const stL = headToWorld(-0.020 * hScale, -0.036 * hScale, baseRz * 0.96);
      const stM = headToWorld(0, -0.032 * hScale, baseRz * 1.01);
      const stR = headToWorld(0.020 * hScale, -0.036 * hScale, baseRz * 0.96);
      mb.addLimb(stL, stM, 0.0052 * hScale, 0.0065 * hScale, actorLod === 1 ? 4 : 6, beardMat, true);
      mb.addLimb(stM, stR, 0.0065 * hScale, 0.0052 * hScale, actorLod === 1 ? 4 : 6, beardMat, true);
    }
    if (dna.facialHair === 'goatee') {
      const chP = headToWorld(0, -0.072 * hScale, baseRz * 0.80);
      mb.addEllipsoid(chP[0], chP[1], chP[2], 0.020 * hScale, 0.018 * hScale, 0.016 * hScale, actorLod === 1 ? 6 : 8, actorLod === 1 ? 4 : 6, beardMat, [pitch, yaw, 0]);
    } else if (dna.facialHair === 'stubble' || dna.facialHair === 'boxed_beard' || dna.facialHair === 'full_beard') {
      const full = dna.facialHair === 'full_beard';
      const stub = dna.facialHair === 'stubble';
      const jawB = headToWorld(0, (full ? -0.068 : -0.062) * hScale, baseRz * 0.24);
      mb.addEllipsoid(
        jawB[0],
        jawB[1],
        jawB[2],
        baseRx * (full ? 0.88 : 0.80),
        (full ? 0.052 : stub ? 0.036 : 0.042) * hScale,
        baseRz * (full ? 0.72 : 0.64),
        actorLod === 1 ? 8 : 9,
        actorLod === 1 ? 5 : 6,
        beardMat,
        [pitch + 0.14, yaw, 0],
      );
    }
  }

  // 5. Accurate Eyewear Frames (FaceDNA glasses or contextual reading specs / horn-rims / outdoor sunglasses)
  const effGlasses =
    dna.glasses !== 'none'
      ? dna.glasses
      : opts.eyewearOverride === 'sunglasses'
        ? 'aviator'
        : opts.eyewearOverride === 'wayfarer_sun'
          ? 'rectangular'
          : opts.eyewearOverride === 'horn_rim'
            ? 'horn_rim'
            : opts.eyewearOverride === 'reading'
              ? 'wire_round'
              : 'none';
  const isSunglasses =
    (opts.eyewearOverride === 'sunglasses' || opts.eyewearOverride === 'wayfarer_sun') &&
    dna.glasses === 'none';
  if (effGlasses !== 'none') {
    const isHorn = effGlasses === 'horn_rim' || effGlasses === 'rectangular';
    const frameMat: MatSpec = isHorn
      ? { color: '#34251e', mat: MAT.CERAMIC, roughness: 0.24 }
      : { color: effGlasses === 'aviator' ? '#cfa84e' : '#58616c', mat: MAT.METAL, roughness: 0.18, metallic: 0.9 };
    const rimR = (effGlasses === 'aviator' ? 0.021 : 0.0185) * hScale;
    const tubeR = (isHorn ? 0.0028 : 0.0018) * hScale;
    const gz = eyeLocalZ + eyeRadius + 0.004 * hScale;

    for (const side of [-1, 1] as const) {
      const gp = headToWorld(side * eyeLocalX, eyeLocalY, gz);
      if (effGlasses === 'rectangular') {
        mb.addBeveledBox(gp[0], gp[1], gp[2], rimR * 2.1, rimR * 1.45, tubeR * 2, 0.003 * hScale, frameMat, [pitch, yaw, 0]);
      } else {
        mb.addTorus(gp[0], gp[1], gp[2], rimR, tubeR, actorLod === 1 ? 8 : 10, actorLod === 1 ? 4 : 4, frameMat, [Math.PI * 0.5 + pitch, yaw, 0]);
      }
      if (isSunglasses) {
        mb.addEllipsoid(
          gp[0],
          gp[1],
          gp[2],
          rimR * 0.9,
          rimR * (effGlasses === 'rectangular' ? 0.68 : 0.86),
          0.0016 * hScale,
          actorLod === 1 ? 8 : 8,
          actorLod === 1 ? 4 : 4,
          { color: '#222b36', mat: MAT.CERAMIC, roughness: 0.1 },
          [pitch, yaw, 0],
        );
      }
      if (actorLod === 0) {
        const temple0 = headToWorld(side * (eyeLocalX + rimR), eyeLocalY + 0.003 * hScale, gz - 0.004 * hScale);
        const temple1 = headToWorld(side * baseRx * 0.98, eyeLocalY + 0.004 * hScale, -0.008 * hScale);
        mb.addLimb(temple0, temple1, tubeR * 0.85, tubeR * 0.75, 5, frameMat, false);
      }
    }
    const br0 = headToWorld(-(eyeLocalX - rimR), eyeLocalY + 0.004 * hScale, gz + 0.002 * hScale);
    const br1 = headToWorld(eyeLocalX - rimR, eyeLocalY + 0.004 * hScale, gz + 0.002 * hScale);
    mb.addLimb(br0, br1, tubeR * 0.9, tubeR * 0.9, actorLod === 1 ? 4 : 5, frameMat, false);
  }

  // 6. Rain Hood OR 11 Volumetric Ribbon-Lofted 3D Hairstyles!
  if (opts.hoodMat) {
    const hp = headToWorld(0, 0.012 * hScale, -0.012 * hScale);
    mb.addEllipsoid(hp[0], hp[1], hp[2], baseRx * 1.24, baseRy * 1.18, baseRz * 1.22, actorLod === 1 ? 10 : 16, actorLod === 1 ? 7 : 12, opts.hoodMat, [pitch, yaw, 0], 0, Math.PI * 0.68);
  } else {
    appendVolumetricHair3D(
      mb,
      dna,
      headToWorld,
      baseRx,
      baseRy,
      baseRz,
      hScale,
      pitch,
      yaw,
      hairSpec,
      hairHiSpec,
      opts.hairSway,
      actorLod,
      opts.hairChain,
      opts.hairChainOffsets,
    );
  }

  return { crownTopY: headCenter[1] + baseRy * 1.18 };
}

type HairRimProfile = {
  frontV: number; // rim latitude (canonical face vTex) across the forehead
  sideV: number; // rim latitude over the ear line
  backV: number; // rim latitude across the nape
  recess?: boolean; // M-shaped temple recession (receding_crop)
};

type HairColorPalette = {
  rootRgb: Vec3;
  baseRgb: Vec3;
  hiRgb: Vec3;
  skinShadowRgb: Vec3;
  roughness: number;
  fadeMode: 'buzz' | 'crop' | 'standard';
  strandSeed: number;
};

function mixRgb(a: Vec3, b: Vec3, t: number): Vec3 {
  const k = clamp(t, 0, 1);
  return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
}

function specToRgb(spec: MatSpec): Vec3 {
  return typeof spec.color === 'string' ? hexToRgb(spec.color) : spec.color;
}

/**
 * F7: Parametric hair surface patch with exact finite-difference Jacobian normals and
 * per-vertex sRGB colours (root-to-crown highlights + barber temple/nape fade).
 */
function addColoredHairPatch(
  mb: MeshBuilder,
  uSegs: number,
  vSegs: number,
  evalFn: (u: number, v: number) => { pos: Vec3; rgb: Vec3; rough?: number; uv?: [number, number] },
  defaultRough: number,
  closedU = true,
  flipNormal = false,
): void {
  const posGrid: Vec3[][] = [];
  const rgbGrid: Vec3[][] = [];
  const roughGrid: number[][] = [];
  const uvGrid: [number, number][][] = [];

  for (let iv = 0; iv <= vSegs; iv++) {
    const v = iv / vSegs;
    const pRow: Vec3[] = [];
    const cRow: Vec3[] = [];
    const rRow: number[] = [];
    const uRow: [number, number][] = [];
    for (let iu = 0; iu <= uSegs; iu++) {
      const u = iu / uSegs;
      const res = evalFn(closedU && iu === uSegs ? 0 : u, v);
      pRow.push(res.pos);
      cRow.push(res.rgb);
      rRow.push(res.rough ?? defaultRough);
      uRow.push(res.uv ?? [u, v]);
    }
    posGrid.push(pRow);
    rgbGrid.push(cRow);
    roughGrid.push(rRow);
    uvGrid.push(uRow);
  }

  const base = mb.vertexCount;
  const sign = flipNormal ? -1 : 1;
  for (let iv = 0; iv <= vSegs; iv++) {
    const vPrev = Math.max(0, iv - 1);
    const vNext = Math.min(vSegs, iv + 1);
    for (let iu = 0; iu <= uSegs; iu++) {
      const uWrap = closedU ? iu % uSegs : iu;
      const uPrev = closedU ? (uWrap - 1 + uSegs) % uSegs : Math.max(0, iu - 1);
      const uNext = closedU ? (uWrap + 1) % uSegs : Math.min(uSegs, iu + 1);

      const dU = v3Sub(posGrid[iv][uNext], posGrid[iv][uPrev]);
      const dV = v3Sub(posGrid[vNext][uWrap], posGrid[vPrev][uWrap]);
      let n = v3Cross(dU, dV);
      const nl = v3Len(n);
      n = nl > 1e-6 ? v3Scale(n, sign / nl) : [0, sign, 0];

      const p = posGrid[iv][iu];
      const rgb = rgbGrid[iv][iu];
      const uv = uvGrid[iv][iu];
      mb.pushVertex(
        p[0], p[1], p[2],
        n[0], n[1], n[2],
        uv[0], uv[1],
        rgb[0], rgb[1], rgb[2],
        MAT.HAIR,
        roughGrid[iv][iu],
        0.0,
        0.0,
        0.0,
      );
    }
  }

  const row = uSegs + 1;
  for (let iv = 0; iv < vSegs; iv++) {
    for (let iu = 0; iu < uSegs; iu++) {
      const a = base + iv * row + iu;
      const b = a + 1;
      const c = a + row;
      const d = c + 1;
      if (flipNormal) mb.pushQuad(a, c, d, b);
      else mb.pushQuad(a, b, d, c);
    }
  }
}

/**
 * F7: Sculpted hair spline loft with longitudinal strand-ridge fluting and per-vertex
 * root-to-tip + outer-crest colour variation (`MAT.HAIR`).
 */
function addColoredHairLoft(
  mb: MeshBuilder,
  slices: {
    c: Vec3;
    rx: number;
    rz: number;
    exp?: number;
    yaw?: number;
    rgb: Vec3;
    crestRgb?: Vec3;
    grooveAmp?: number;
    grooveFreq?: number;
    groovePhase?: number;
  }[],
  radialSegs: number,
  defaultRough: number,
  alignToSpine = true,
  capBottom = true,
  capTop = true,
): void {
  if (slices.length < 2 || radialSegs < 4) return;
  const nSlices = slices.length;
  const superPow = (val: number, e: number): number => (val < 0 ? -1 : 1) * Math.pow(Math.abs(val), e);

  const frames: { right: Vec3; fwd: Vec3; axis: Vec3 }[] = [];
  let prevRight: Vec3 = [1, 0, 0];
  for (let k = 0; k < nSlices; k++) {
    if (alignToSpine) {
      const prev = slices[Math.max(0, k - 1)].c;
      const next = slices[Math.min(nSlices - 1, k + 1)].c;
      let axis = v3Sub(next, prev);
      const len = v3Len(axis);
      axis = len > 1e-5 ? v3Scale(axis, 1 / len) : [0, 1, 0];
      const yaw = slices[k].yaw ?? 0;
      let right: Vec3;
      if (k === 0) {
        const cand: Vec3 = [Math.cos(yaw), 0, -Math.sin(yaw)];
        const d = cand[0] * axis[0] + cand[1] * axis[1] + cand[2] * axis[2];
        right = v3Sub(cand, v3Scale(axis, d));
        if (v3Len(right) < 1e-4) {
          const alt: Vec3 = [0, 0, 1];
          const d2 = alt[0] * axis[0] + alt[1] * axis[1] + alt[2] * axis[2];
          right = v3Sub(alt, v3Scale(axis, d2));
        }
        right = v3Len(right) > 1e-4 ? v3Norm(right) : [1, 0, 0];
      } else {
        const d = prevRight[0] * axis[0] + prevRight[1] * axis[1] + prevRight[2] * axis[2];
        right = v3Sub(prevRight, v3Scale(axis, d));
        right = v3Len(right) > 1e-4 ? v3Norm(right) : prevRight;
      }
      prevRight = right;
      const fwd = v3Norm(v3Cross(right, axis));
      frames.push({ right, fwd, axis });
    } else {
      const yaw = slices[k].yaw ?? 0;
      const cy = Math.cos(yaw);
      const sy = Math.sin(yaw);
      frames.push({ right: [cy, 0, -sy], fwd: [sy, 0, cy], axis: [0, 1, 0] });
    }
  }

  const grid: Vec3[][] = [];
  const colGrid: Vec3[][] = [];
  for (let k = 0; k < nSlices; k++) {
    const sl = slices[k];
    const fr = frames[k];
    const e = sl.exp ?? 1.0;
    const gAmp = sl.grooveAmp ?? 0;
    const gFreq = sl.grooveFreq ?? 7;
    const gPhase = sl.groovePhase ?? 0;
    const crest = sl.crestRgb ?? sl.rgb;
    const row: Vec3[] = [];
    const cRow: Vec3[] = [];
    for (let i = 0; i <= radialSegs; i++) {
      const iWrap = i % radialSegs;
      const a = (iWrap / radialSegs) * Math.PI * 2;
      const flute = gAmp > 0 ? 1 + gAmp * Math.sin(a * gFreq + gPhase) : 1;
      const lx = sl.rx * flute * superPow(Math.cos(a), e);
      const lz = sl.rz * flute * superPow(Math.sin(a), e);
      row.push([
        sl.c[0] + fr.right[0] * lx + fr.fwd[0] * lz,
        sl.c[1] + fr.right[1] * lx + fr.fwd[1] * lz,
        sl.c[2] + fr.right[2] * lx + fr.fwd[2] * lz,
      ]);
      const crestW = (0.45 + 0.55 * (0.5 + 0.5 * Math.sin(a * gFreq + gPhase))) * clamp(0.35 + 0.65 * Math.abs(Math.sin(a)), 0, 1);
      cRow.push(mixRgb(sl.rgb, crest, crestW));
    }
    grid.push(row);
    colGrid.push(cRow);
  }

  const base = mb.vertexCount;
  for (let k = 0; k < nSlices; k++) {
    const vCoord = k / (nSlices - 1);
    const kPrev = Math.max(0, k - 1);
    const kNext = Math.min(nSlices - 1, k + 1);
    for (let i = 0; i <= radialSegs; i++) {
      const iWrap = i % radialSegs;
      const iPrev = (iWrap - 1 + radialSegs) % radialSegs;
      const iNext = (iWrap + 1) % radialSegs;
      const dPhi = v3Sub(grid[k][iNext], grid[k][iPrev]);
      const dV = v3Sub(grid[kNext][iWrap], grid[kPrev][iWrap]);
      let n = v3Cross(dV, dPhi);
      const nl = v3Len(n);
      if (nl > 1e-6) {
        n = v3Scale(n, 1 / nl);
      } else {
        const rad = v3Sub(grid[k][iWrap], slices[k].c);
        n = v3Len(rad) > 1e-5 ? v3Norm(rad) : [0, 1, 0];
      }
      const p = grid[k][i];
      const rgb = colGrid[k][i];
      mb.pushVertex(
        p[0], p[1], p[2],
        n[0], n[1], n[2],
        i / radialSegs, vCoord,
        rgb[0], rgb[1], rgb[2],
        MAT.HAIR,
        defaultRough,
        0.0,
        0.0,
        0.0,
      );
    }
  }

  const rowStride = radialSegs + 1;
  for (let k = 0; k < nSlices - 1; k++) {
    for (let i = 0; i < radialSegs; i++) {
      const a = base + k * rowStride + i;
      const b = a + 1;
      const c = a + rowStride;
      const d = c + 1;
      mb.pushQuad(a, c, d, b);
    }
  }

  if (capBottom && slices[0].rx > 1e-4 && slices[0].rz > 1e-4) {
    const nB = v3Scale(frames[0].axis, -1);
    const c0 = slices[0].c;
    const rgb0 = slices[0].rgb;
    const cIdx = mb.pushVertex(c0[0], c0[1], c0[2], nB[0], nB[1], nB[2], 0.5, 0.5, rgb0[0], rgb0[1], rgb0[2], MAT.HAIR, defaultRough, 0, 0, 0);
    const rStart = mb.vertexCount;
    for (let i = 0; i <= radialSegs; i++) {
      const p = grid[0][i];
      const rgb = colGrid[0][i];
      mb.pushVertex(p[0], p[1], p[2], nB[0], nB[1], nB[2], i / radialSegs, 0, rgb[0], rgb[1], rgb[2], MAT.HAIR, defaultRough, 0, 0, 0);
    }
    for (let i = 0; i < radialSegs; i++) mb.pushTri(cIdx, rStart + i, rStart + i + 1);
  }

  if (capTop && slices[nSlices - 1].rx > 1e-4 && slices[nSlices - 1].rz > 1e-4) {
    const nT = frames[nSlices - 1].axis;
    const cT = slices[nSlices - 1].c;
    const rgbT = slices[nSlices - 1].crestRgb ?? slices[nSlices - 1].rgb;
    const cIdx = mb.pushVertex(cT[0], cT[1], cT[2], nT[0], nT[1], nT[2], 0.5, 0.5, rgbT[0], rgbT[1], rgbT[2], MAT.HAIR, defaultRough, 0, 0, 0);
    const rStart = mb.vertexCount;
    for (let i = 0; i <= radialSegs; i++) {
      const p = grid[nSlices - 1][i];
      const rgb = colGrid[nSlices - 1][i];
      mb.pushVertex(p[0], p[1], p[2], nT[0], nT[1], nT[2], i / radialSegs, 1, rgb[0], rgb[1], rgb[2], MAT.HAIR, defaultRough, 0, 0, 0);
    }
    for (let i = 0; i < radialSegs; i++) mb.pushTri(cIdx, rStart + i + 1, rStart + i);
  }
}

function shadeHex(hex: string, f: number): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  const r = Math.round(((n >> 16) & 255) * f);
  const g = Math.round(((n >> 8) & 255) * f);
  const b = Math.round((n & 255) * f);
  return '#' + ((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1);
}

/**
 * Skull-conformal hair shell (defect D1 + story F7 multi-tonal & barber-fade gradients).
 *
 * Emits a closed-loop cap that follows the cranium's own surface - the same base
 * ellipsoid plus the +6% occiput bulge the skin shell uses - so the hair can never
 * sink inside the skull at grazing angles, and its rim is one continuous hairline
 * loop instead of a partial phi arc with an open edge ring at the temples/nape.
 * A 3.5 mm matte skirt tucks under the rim so no scalp seam shows through.
 */
function appendHairShell3D(
  mb: MeshBuilder,
  headToWorld: (lx: number, ly: number, lz: number) => Vec3,
  rx: number,
  ry: number,
  rz: number,
  hairSpec: MatSpec,
  matteSpec: MatSpec,
  lift: number,
  rim: HairRimProfile,
  actorLod: ActorLod = 0,
  palette?: HairColorPalette,
): void {
  const vTexToPhi = (v: number) => Math.acos(clamp(v * 1.56 - 0.84, -1, 1));

  const rimPhi = (u: number): number => {
    const theta = (u - 0.5) * Math.PI * 2;
    const ct = Math.cos(theta);
    const st = Math.sin(theta);
    const frontW = Math.max(0, ct);
    const sideW = Math.abs(st);
    // Keep the entire occiput/nape behind the ears (ct < -0.28) low at backV from ear to ear,
    // rising smoothly over the ear helix (ct around 0) to sideV and across the forehead to frontV.
    const earForwardGate = smoothstepLocal(-0.32, 0.08, ct);
    const tSide = smoothstepLocal(0.0, 0.65, sideW) * earForwardGate;
    const tFront = smoothstepLocal(0.55, 0.98, frontW);
    let v = rim.backV + (rim.sideV - rim.backV) * tSide;
    v += (rim.frontV - rim.sideV) * tFront * earForwardGate;
    if (rim.recess) {
      // M-shaped hairline: temples recede, a widow's peak keeps hair at centre-front.
      const absTheta = Math.abs(theta);
      v += 0.075 * Math.exp(-Math.pow((absTheta - 0.6) / 0.18, 2));
      v -= 0.02 * Math.exp(-Math.pow(absTheta / 0.2, 2));
    }
    return vTexToPhi(clamp(v, 0.10, 0.97));
  };

  const lodLift = actorLod === 1 ? lift + 0.006 : actorLod === 2 ? lift + 0.010 : lift;

  const skullPoint = (theta: number, phi: number, radial: number): Vec3 => {
    const sphi = Math.sin(phi);
    const cphi = Math.cos(phi);
    const ct = Math.cos(theta);
    const st = Math.sin(theta);
    const vTex = clamp((cphi + 0.84) / 1.56, 0.0, 1.0);
    const jawZone = clamp((0.52 - vTex) / 0.52, 0, 1);
    const napeNarrow = ct < 0 ? 1.0 - jawZone * jawZone * 0.22 * (-ct) : 1.0;
    const backSkull = ct < 0 ? 1.0 + 0.06 * Math.pow(-ct, 1.4) * clamp(1 - jawZone * 1.3, 0, 1) : 1.0;
    return headToWorld(
      rx * radial * sphi * st * napeNarrow,
      ry * radial * cphi,
      rz * radial * sphi * ct * backSkull,
    );
  };

  // 1. Hair volume: one closed loop at the hairline, lofted over the crown to a
  //    single apex (v = 1 -> phi 0), so there is no open edge anywhere.
  //    At actorLod=1, match the skull's 20 azimuth segments so chords never punch through.
  const uSegs = actorLod === 2 ? 10 : actorLod === 1 ? 20 : 28;
  const vSegs = actorLod === 2 ? 5 : actorLod === 1 ? 10 : 10;
  if (!palette || actorLod === 2) {
    mb.addParametricPatch(
      uSegs,
      vSegs,
      (u, v) => {
        const theta = (u - 0.5) * Math.PI * 2;
        const phi = rimPhi(u) * (1 - v);
        return { pos: skullPoint(theta, phi, lodLift) };
      },
      hairSpec,
      true,
      false,
    );
  } else {
    const { rootRgb, baseRgb, hiRgb, skinShadowRgb, roughness, fadeMode, strandSeed } = palette;
    addColoredHairPatch(
      mb,
      uSegs,
      vSegs,
      (u, v) => {
        const theta = (u - 0.5) * Math.PI * 2;
        const phi = rimPhi(u) * (1 - v);
        const ct = Math.cos(theta);
        const st = Math.sin(theta);
        const strandWave =
          0.62 * (0.5 + 0.5 * Math.sin(theta * 14 + strandSeed)) +
          0.38 * (0.5 + 0.5 * Math.sin(theta * 26 - v * 2.2 + strandSeed * 1.7));
        // Strictly outward-only strand ridges tapering to 0 at v=0 (hairline rim) and v=1 (crown apex),
        // keeping F1 scalp clearance >= lift everywhere and crownTopY unchanged to 0.00 mm.
        const ridgeAmp = fadeMode === 'buzz' ? 0.0006 : fadeMode === 'crop' ? 0.0022 : 0.0032;
        const ridge = ridgeAmp * Math.sin(v * Math.PI) * strandWave;

        // Multi-tonal root-to-crown strand depth
        const rootToBase = smoothstepLocal(0.0, 0.38, v);
        const crownSheen = smoothstepLocal(0.32, 0.92, v) * (0.28 + 0.62 * strandWave);
        let rgb = mixRgb(rootRgb, baseRgb, rootToBase);
        rgb = mixRgb(rgb, hiRgb, crownSheen);

        // Barber temple & nape skin-fade gradient (subtle right at the hairline rim on buzz_fade only)
        if (fadeMode === 'buzz') {
          const templeNapeW = clamp(0.30 + 0.70 * Math.max(Math.abs(st), Math.max(0, -ct)), 0, 1);
          const fadeT = (1 - smoothstepLocal(0.0, 0.22, v)) * 0.52 * templeNapeW;
          rgb = mixRgb(rgb, skinShadowRgb, fadeT);
        }

        return {
          pos: skullPoint(theta, phi, lodLift + ridge),
          rgb,
          rough: fadeMode === 'buzz' ? clamp(roughness + 0.14 * (1 - v), 0.3, 0.72) : roughness,
        };
      },
      roughness,
      true,
      false,
    );
  }

  // 2. 3.5 mm matte shadow-gap skirt hugging the scalp just under the rim (lod=0 only).
  if (actorLod === 0) {
    mb.addParametricPatch(
      28,
      1,
      (u, v) => {
        const theta = (u - 0.5) * Math.PI * 2;
        const phi = rimPhi(u) + v * 0.03;
        return { pos: skullPoint(theta, phi, 1.004) };
      },
      matteSpec,
      true,
      false,
    );
  }
}

/**
 * F7: Lightweight `hairSway`-reactive tapered flyaway / fringe strand ribbons.
 * Stays strictly inside the head silhouette width and below crownTopY while breaking up
 * the outer hair contour with sun-catching individual strands.
 */
function appendHairFlyawayRibbons3D(
  mb: MeshBuilder,
  headToWorld: (lx: number, ly: number, lz: number) => Vec3,
  ribbons: {
    p0: [number, number, number];
    p1: [number, number, number];
    p2: [number, number, number];
    swayScale: number;
    r0: number;
  }[],
  midOff: Vec3,
  tipOff: Vec3,
  yaw: number,
  palette: HairColorPalette,
): void {
  const { rootRgb, baseRgb, hiRgb, roughness, strandSeed } = palette;
  for (let i = 0; i < ribbons.length; i++) {
    const rb = ribbons[i];
    const sMid = rb.swayScale;
    const sTip = rb.swayScale * 1.05;
    addColoredHairLoft(
      mb,
      [
        {
          c: headToWorld(rb.p0[0], rb.p0[1], rb.p0[2]),
          rx: rb.r0,
          rz: rb.r0 * 0.62,
          exp: 0.85,
          yaw,
          rgb: mixRgb(rootRgb, baseRgb, 0.65),
          crestRgb: baseRgb,
          groovePhase: strandSeed + i,
        },
        {
          c: headToWorld(rb.p1[0] + midOff[0] * sMid, rb.p1[1] + midOff[1] * sMid, rb.p1[2] + midOff[2] * sMid),
          rx: rb.r0 * 0.78,
          rz: rb.r0 * 0.48,
          exp: 0.85,
          yaw,
          rgb: mixRgb(baseRgb, hiRgb, 0.52),
          crestRgb: hiRgb,
          groovePhase: strandSeed + i,
        },
        {
          c: headToWorld(rb.p2[0] + tipOff[0] * sTip, rb.p2[1] + tipOff[1] * sTip, rb.p2[2] + tipOff[2] * sTip),
          rx: rb.r0 * 0.24,
          rz: rb.r0 * 0.18,
          exp: 0.9,
          yaw,
          rgb: mixRgb(baseRgb, hiRgb, 0.88),
          crestRgb: hiRgb,
          groovePhase: strandSeed + i,
        },
      ],
      5,
      roughness,
      true,
      false,
      false,
    );
  }
}

function appendVolumetricHair3D(
  mb: MeshBuilder,
  dna: FaceDNA,
  headToWorld: (lx: number, ly: number, lz: number) => Vec3,
  rx: number,
  ry: number,
  rz: number,
  sH: number,
  pitch: number,
  yaw: number,
  hairSpec: MatSpec,
  hairHiSpec: MatSpec,
  hairSway: [number, number] = [0, 0],
  actorLod: ActorLod = 0,
  hairChain?: [[number, number], [number, number], [number, number]],
  hairChainOffsets?: [Vec3, Vec3],
): void {
  const style = dna.hairSilhouette;
  const styleStr = style as string;
  // Clamp secondary sway displacement to keep extreme gusts anatomically clean
  const swX = clamp(hairSway[0], -0.065, 0.065) * sH;
  const swZ = clamp(hairSway[1], -0.065, 0.065) * sH;
  // US-019 (G4): 3-node Verlet offsets [node1, node2] drive mid & tip slices + flyaway ribbons
  const n1Off: Vec3 | null = hairChainOffsets
    ? [
        clamp(hairChainOffsets[0][0], -0.04, 0.04) * sH,
        clamp(hairChainOffsets[0][1], -0.04, 0.04) * sH,
        clamp(hairChainOffsets[0][2], -0.04, 0.04) * sH,
      ]
    : hairChain
      ? [clamp(hairChain[1][0], -0.04, 0.04) * sH, 0, clamp(hairChain[1][1], -0.04, 0.04) * sH]
      : null;
  const n2Off: Vec3 | null = hairChainOffsets
    ? [
        clamp(hairChainOffsets[1][0], -0.04, 0.04) * sH,
        clamp(hairChainOffsets[1][1], -0.04, 0.04) * sH,
        clamp(hairChainOffsets[1][2], -0.04, 0.04) * sH,
      ]
    : hairChain
      ? [clamp(hairChain[2][0], -0.04, 0.04) * sH, 0, clamp(hairChain[2][1], -0.04, 0.04) * sH]
      : null;

  const c1x = n1Off ? n1Off[0] * 0.55 : swX * 0.30;
  const c1y = n1Off ? n1Off[1] * 0.55 : 0;
  const c1z = n1Off ? n1Off[2] * 0.55 : swZ * 0.30;
  const c2x = n1Off && n2Off ? n1Off[0] * 0.45 + n2Off[0] * 0.55 : swX * 0.72;
  const c2y = n1Off && n2Off ? n1Off[1] * 0.45 + n2Off[1] * 0.55 : 0;
  const c2z = n1Off && n2Off ? n1Off[2] * 0.45 + n2Off[2] * 0.55 : swZ * 0.72;
  const c3x = n2Off ? n2Off[0] : swX * 1.05;
  const c3y = n2Off ? n2Off[1] : 0;
  const c3z = n2Off ? n2Off[2] : swZ * 1.05;
  const ribbonMid: Vec3 = n1Off ?? [swX * 0.52, 0, swZ * 0.52];
  const ribbonTip: Vec3 = n2Off ?? [swX * 1.12, 0, swZ * 1.12];

  const baseRgb = specToRgb(hairSpec);
  const hiRgb = specToRgb(hairHiSpec);
  const rootRgb: Vec3 = [baseRgb[0] * 0.68, baseRgb[1] * 0.66, baseRgb[2] * 0.66];
  const skinRgb = hexToRgb(dna.skinHex);
  const skinShadowRgb = mixRgb([skinRgb[0] * 0.82, skinRgb[1] * 0.78, skinRgb[2] * 0.76], rootRgb, 0.36);
  const isShortFade = style === 'buzz_fade';
  const isCropFade = style === 'receding_crop' || style === 'textured_crop' || styleStr === 'short_crop';
  const palette: HairColorPalette = {
    rootRgb,
    baseRgb,
    hiRgb,
    skinShadowRgb,
    roughness: hairSpec.roughness ?? 0.56,
    fadeMode: isShortFade ? 'buzz' : isCropFade ? 'crop' : 'standard',
    strandSeed: (dna.ch || 1) * 0.73,
  };

  const matteSpec: MatSpec = {
    color: isShortFade
      ? mixHex(dna.skinHex, shadeHex(dna.hairHex, 0.55), 0.45)
      : shadeHex(dna.hairHex, 0.42),
    mat: MAT.MATTE,
    roughness: 0.88,
  };

  if (style === 'receding_crop') {
    // Real M-shaped temple recession with barber temple/nape fade wrapping occiput and nape (D1 + F7).
    appendHairShell3D(
      mb,
      headToWorld,
      rx,
      ry,
      rz,
      hairSpec,
      matteSpec,
      1.068,
      {
        frontV: 0.9,
        sideV: 0.58,
        backV: 0.14,
        recess: true,
      },
      actorLod,
      palette,
    );
    return;
  }

  // Base cranial hair shell, conformal to the skull: buzz clears at 1.062 of the
  // skull radius, every other silhouette at 1.068, wrapping down the nape to v=0.14 (defect D1).
  appendHairShell3D(
    mb,
    headToWorld,
    rx,
    ry,
    rz,
    hairSpec,
    matteSpec,
    style === 'buzz_fade' ? 1.062 : 1.068,
    { frontV: CANONICAL_FACE_UV.hairlineV, sideV: 0.565, backV: 0.14 },
    actorLod,
    palette,
  );

  if (style === 'buzz_fade') return;

  if (style === 'textured_crop' || style === 'side_part' || style === 'pompadour' || styleStr === 'short_crop') {
    const pomp = style === 'pompadour' ? 1.24 : style === 'side_part' ? 1.08 : 0.98;
    const partDir = style === 'side_part' ? 1 : -1;
    // Smooth tapered crown crest hugging the forehead hairline
    const crown = headToWorld(partDir * 0.012 * sH, ry * (0.90 + 0.06 * pomp), rz * 0.20);
    mb.addEllipsoid(
      crown[0],
      crown[1],
      crown[2],
      rx * 0.90,
      0.024 * pomp * sH,
      rz * 0.72,
      actorLod === 1 ? 8 : 9,
      actorLod === 1 ? 5 : 6,
      hairHiSpec,
      [0.22 + pitch, yaw, -partDir * 0.10],
    );
    if (actorLod === 0) {
      appendHairFlyawayRibbons3D(
        mb,
        headToWorld,
        [
          {
            p0: [-partDir * rx * 0.28, ry * 0.92, rz * 0.52],
            p1: [partDir * rx * 0.08, ry * 0.95, rz * 0.72],
            p2: [partDir * rx * 0.36, ry * 0.80, rz * 0.80],
            swayScale: 0.45,
            r0: 0.009 * sH,
          },
          {
            p0: [-rx * 0.36, ry * 0.62, -rz * 0.86],
            p1: [-rx * 0.32, ry * 0.28, -rz * 1.02],
            p2: [-rx * 0.24, -ry * 0.02, -rz * 0.98],
            swayScale: 0.55,
            r0: 0.0085 * sH,
          },
          {
            p0: [rx * 0.36, ry * 0.62, -rz * 0.86],
            p1: [rx * 0.32, ry * 0.28, -rz * 1.02],
            p2: [rx * 0.24, -ry * 0.02, -rz * 0.98],
            swayScale: 0.55,
            r0: 0.0085 * sH,
          },
        ],
        ribbonMid,
        ribbonTip,
        yaw,
        palette,
      );
    }
    return;
  }

  if (style === 'high_bun' || style === 'ponytail') {
    const swept = headToWorld(0, ry * 0.88, 0.0);
    mb.addEllipsoid(swept[0], swept[1], swept[2], rx * 0.94, 0.024 * sH, rz * 0.80, actorLod === 1 ? 8 : 9, actorLod === 1 ? 5 : 6, hairSpec, [0.16 + pitch, yaw, 0]);
    if (style === 'high_bun') {
      const bun = headToWorld(0, ry * 1.08, -rz * 0.45);
      mb.addEllipsoid(bun[0], bun[1], bun[2], 0.044 * sH, 0.040 * sH, 0.044 * sH, actorLod === 1 ? 8 : 9, actorLod === 1 ? 6 : 6, hairHiSpec, [pitch, yaw, 0]);
    } else {
      // Swooping multi-slice ponytail loft behind occiput with root-to-tip highlight gradient & strand ridges!
      addColoredHairLoft(
        mb,
        [
          { c: headToWorld(0, ry * 0.42, -rz * 0.94), rx: 0.025 * sH, rz: 0.024 * sH, yaw, rgb: rootRgb, crestRgb: baseRgb, grooveAmp: 0.06, grooveFreq: 7, groovePhase: palette.strandSeed },
          { c: headToWorld(c1x, ry * 0.15 + c1y, -rz * 1.18 + c1z), rx: 0.032 * sH, rz: 0.028 * sH, yaw, rgb: baseRgb, crestRgb: hiRgb, grooveAmp: 0.09, grooveFreq: 7, groovePhase: palette.strandSeed },
          { c: headToWorld(c2x, -ry * 0.48 + c2y, -rz * 1.14 + c2z), rx: 0.027 * sH, rz: 0.021 * sH, yaw, rgb: mixRgb(baseRgb, hiRgb, 0.42), crestRgb: hiRgb, grooveAmp: 0.09, grooveFreq: 7, groovePhase: palette.strandSeed },
          { c: headToWorld(c3x, -ry * 0.96 + c3y, -rz * 1.02 + c3z), rx: 0.009 * sH, rz: 0.008 * sH, yaw, rgb: mixRgb(baseRgb, hiRgb, 0.80), crestRgb: hiRgb, grooveAmp: 0.05, grooveFreq: 7, groovePhase: palette.strandSeed },
        ],
        actorLod === 1 ? 6 : 10,
        palette.roughness,
        true,
        true,
        true,
      );
    }
    if (actorLod === 0) {
      appendHairFlyawayRibbons3D(
        mb,
        headToWorld,
        [
          {
            p0: [-rx * 0.82, ry * 0.46, rz * 0.24],
            p1: [-rx * 0.96, ry * 0.10, rz * 0.16],
            p2: [-rx * 0.92, -ry * 0.30, rz * 0.08],
            swayScale: 0.85,
            r0: 0.0075 * sH,
          },
          {
            p0: [rx * 0.82, ry * 0.46, rz * 0.24],
            p1: [rx * 0.96, ry * 0.10, rz * 0.16],
            p2: [rx * 0.92, -ry * 0.30, rz * 0.08],
            swayScale: 0.85,
            r0: 0.0075 * sH,
          },
          {
            p0: [-rx * 0.26, ry * 0.36, -rz * 0.96],
            p1: [-rx * 0.30, -ry * 0.08, -rz * 1.10],
            p2: [-rx * 0.22, -ry * 0.52, -rz * 1.04],
            swayScale: 1.15,
            r0: 0.0072 * sH,
          },
          {
            p0: [rx * 0.26, ry * 0.36, -rz * 0.96],
            p1: [rx * 0.30, -ry * 0.08, -rz * 1.10],
            p2: [rx * 0.22, -ry * 0.52, -rz * 1.04],
            swayScale: 1.22,
            r0: 0.0072 * sH,
          },
        ],
        ribbonMid,
        ribbonTip,
        yaw,
        palette,
      );
    }
    return;
  }

  if (style === 'curly_coils') {
    const crown = headToWorld(c1x * 0.35, ry * 0.48 + c1y * 0.3, -rz * 0.08 + c1z * 0.35);
    const coilColor = mixHex(
      typeof hairSpec.color === 'string' ? hairSpec.color : dna.hairHex,
      typeof hairHiSpec.color === 'string' ? hairHiSpec.color : dna.hairHighlightHex,
      0.24,
    );
    if (actorLod === 1) {
      mb.addEllipsoid(crown[0], crown[1], crown[2], rx * 1.24, ry * 1.02, rz * 1.18, 10, 7, {
        color: coilColor,
        mat: MAT.HAIR,
        roughness: 0.52,
      }, [pitch, yaw, 0]);
    } else {
      mb.addFoliageLobe(crown[0], crown[1], crown[2], rx * 1.24, ry * 1.02, rz * 1.18, dna.ch * 1.7, {
        color: coilColor,
        mat: MAT.HAIR,
        roughness: 0.52,
      }, 0.0);
      appendHairFlyawayRibbons3D(
        mb,
        headToWorld,
        [
          {
            p0: [-rx * 0.92, ry * 0.42, -rz * 0.22],
            p1: [-rx * 1.08, ry * 0.04, -rz * 0.32],
            p2: [-rx * 1.02, -ry * 0.38, -rz * 0.28],
            swayScale: 0.95,
            r0: 0.0095 * sH,
          },
          {
            p0: [rx * 0.92, ry * 0.42, -rz * 0.22],
            p1: [rx * 1.08, ry * 0.04, -rz * 0.32],
            p2: [rx * 1.02, -ry * 0.38, -rz * 0.28],
            swayScale: 0.95,
            r0: 0.0095 * sH,
          },
          {
            p0: [-rx * 0.42, ry * 0.32, -rz * 0.98],
            p1: [-rx * 0.48, -ry * 0.14, -rz * 1.14],
            p2: [-rx * 0.40, -ry * 0.56, -rz * 1.06],
            swayScale: 1.15,
            r0: 0.010 * sH,
          },
          {
            p0: [rx * 0.42, ry * 0.32, -rz * 0.98],
            p1: [rx * 0.48, -ry * 0.14, -rz * 1.14],
            p2: [rx * 0.40, -ry * 0.56, -rz * 1.06],
            swayScale: 1.18,
            r0: 0.010 * sH,
          },
        ],
        ribbonMid,
        ribbonTip,
        yaw,
        palette,
      );
    }
    return;
  }

  // Wavy lob, long straight, long wavy (or locs_braids): skull-hugging parted hairline + multi-tonal back/shoulder drape!
  const isLong = style === 'long_straight' || style === 'long_wavy' || styleStr === 'locs_braids';
  const isWavy = style === 'wavy_lob' || style === 'long_wavy' || styleStr === 'locs_braids';
  const dropY = isLong ? -ry * 1.48 : -ry * 0.86;
  const grooveAmp = styleStr === 'locs_braids' ? 0.14 : isWavy ? 0.09 : 0.06;

  // Flush temporal framing shells hugging above/behind the ears with root-to-tip highlight taper
  for (const side of [-1, 1] as const) {
    const waveOut = isWavy ? 0.008 * sH : 0.002 * sH;
    addColoredHairLoft(
      mb,
      [
        { c: headToWorld(side * rx * 0.88, ry * 0.56, -rz * 0.12), rx: 0.020 * sH, rz: 0.044 * sH, exp: 0.82, yaw, rgb: rootRgb, crestRgb: baseRgb, grooveAmp, grooveFreq: 6, groovePhase: side },
        { c: headToWorld(side * (rx * 0.98 + waveOut) + c1x * 0.75, 0.0 + c1y * 0.6, -rz * 0.22 + c1z * 0.75), rx: 0.022 * sH, rz: 0.046 * sH, exp: 0.82, yaw, rgb: baseRgb, crestRgb: mixRgb(baseRgb, hiRgb, 0.65), grooveAmp, grooveFreq: 6, groovePhase: side },
        { c: headToWorld(side * (rx * 0.96 - waveOut * 0.5) + c2x * 0.8, dropY * 0.55 + c2y * 0.75, -rz * 0.28 + c2z * 0.8), rx: 0.019 * sH, rz: 0.040 * sH, exp: 0.82, yaw, rgb: mixRgb(baseRgb, hiRgb, 0.40), crestRgb: hiRgb, grooveAmp, grooveFreq: 6, groovePhase: side },
        { c: headToWorld(side * (rx * 0.92 + waveOut * 0.6) + c3x * 0.85, dropY + c3y * 0.85, -rz * 0.22 + c3z * 0.85), rx: 0.008 * sH, rz: 0.015 * sH, exp: 0.85, yaw, rgb: mixRgb(baseRgb, hiRgb, 0.78), crestRgb: hiRgb, grooveAmp: grooveAmp * 0.5, grooveFreq: 6, groovePhase: side },
      ],
      actorLod === 1 ? 6 : 8,
      palette.roughness,
      true,
      true,
      true,
    );
  }

  // Full cascading back hair curtain hugging behind ears/neck with multi-tonal strand ridges & tip taper
  addColoredHairLoft(
    mb,
    [
      { c: headToWorld(0, ry * 0.70, -rz * 0.58), rx: rx * 0.84, rz: 0.028 * sH, exp: 0.82, yaw, rgb: mixRgb(baseRgb, hiRgb, 0.22), crestRgb: mixRgb(baseRgb, hiRgb, 0.52), grooveAmp: grooveAmp * 0.6, grooveFreq: 9, groovePhase: palette.strandSeed },
      { c: headToWorld(c1x, -ry * 0.06 + c1y, -rz * 0.92 + c1z), rx: rx * 0.96, rz: 0.036 * sH, exp: 0.78, yaw, rgb: baseRgb, crestRgb: mixRgb(baseRgb, hiRgb, 0.68), grooveAmp, grooveFreq: 9, groovePhase: palette.strandSeed },
      { c: headToWorld(c2x, dropY * 0.60 + c2y, -rz * 0.88 + c2z), rx: rx * 0.92, rz: 0.032 * sH, exp: 0.78, yaw, rgb: mixRgb(baseRgb, hiRgb, 0.42), crestRgb: hiRgb, grooveAmp: grooveAmp * 1.1, grooveFreq: 9, groovePhase: palette.strandSeed },
      { c: headToWorld(c3x, dropY * 1.02 + c3y, -rz * 0.80 + c3z), rx: rx * 0.72, rz: 0.011 * sH, exp: 0.82, yaw, rgb: mixRgb(baseRgb, hiRgb, 0.82), crestRgb: hiRgb, grooveAmp: grooveAmp * 0.7, grooveFreq: 9, groovePhase: palette.strandSeed },
    ],
    actorLod === 1 ? 8 : 10,
    palette.roughness,
    true,
    true,
    true,
  );

  if (actorLod === 0) {
    appendHairFlyawayRibbons3D(
      mb,
      headToWorld,
      [
        {
          p0: [-rx * 0.66, ry * 0.44, -rz * 0.76],
          p1: [-rx * 0.76, dropY * 0.45, -rz * 0.98],
          p2: [-rx * 0.68, dropY * 0.98, -rz * 0.90],
          swayScale: 1.12,
          r0: 0.0095 * sH,
        },
        {
          p0: [-rx * 0.24, ry * 0.48, -rz * 0.84],
          p1: [-rx * 0.28, dropY * 0.50, -rz * 1.02],
          p2: [-rx * 0.22, dropY * 1.04, -rz * 0.92],
          swayScale: 1.26,
          r0: 0.0090 * sH,
        },
        {
          p0: [rx * 0.24, ry * 0.48, -rz * 0.84],
          p1: [rx * 0.28, dropY * 0.50, -rz * 1.02],
          p2: [rx * 0.22, dropY * 1.04, -rz * 0.92],
          swayScale: 1.32,
          r0: 0.0090 * sH,
        },
        {
          p0: [rx * 0.66, ry * 0.44, -rz * 0.76],
          p1: [rx * 0.76, dropY * 0.45, -rz * 0.98],
          p2: [rx * 0.68, dropY * 0.98, -rz * 0.90],
          swayScale: 1.16,
          r0: 0.0095 * sH,
        },
      ],
      ribbonMid,
      ribbonTip,
      yaw,
      palette,
    );
  }
}

/**
 * Emits a sculpted articulated 3D human hand: metacarpal palm loft with arched
 * knuckle row, 4 fingers × 2 phalanges with distal pads and nail plates, an
 * opposable 2-segment thumb, and a pose-driven grip whose curl geometry anchors
 * handheld props (mug handle through the finger curl, phone at the pinch).
 * Wrist orientation follows the forearm axis from `solveTwoBoneIK` (the only IK pass).
 */
export function appendSculptedHand3D(
  mb: MeshBuilder,
  elbow: Vec3,
  wrist: Vec3,
  side: -1 | 1,
  yaw: number,
  hScale: number,
  skinSpec: MatSpec,
  grip: HandGrip = 'relaxed',
  anchor: CurlAnchor = 'handle',
): HandAnchor {
  const diff = v3Sub(wrist, elbow);
  const len = v3Len(diff);
  // Hand-local frame: +Z along the forearm beyond the wrist, +X palm-right, +Y palm-up.
  const f: Vec3 = len > 1e-4 ? v3Scale(diff, 1 / len) : [0, -1, 0];
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  let r: Vec3 = v3Norm([cy, 0, -sy]);
  let u: Vec3 = v3Norm(v3Cross(f, r));
  if (v3Len(u) < 1e-4) u = [0, 1, 0];
  r = v3Norm(v3Cross(u, f));
  const toWorld = (p: Vec3): Vec3 =>
    v3Add(wrist, v3Add(v3Scale(f, p[2]), v3Add(v3Scale(r, p[0]), v3Scale(u, p[1]))));

  const raw = computeHandLayout(grip, hScale, anchor);
  // Left hands mirror across the palm plane so the thumb stays on the midline side.
  const layout = side === -1 ? mirrorLayout(raw) : raw;

  // Metacarpal palm: wrist → arched knuckle row, slab thickness along the palm normal.
  mb.addSuperellipsoidLoft(
    [
      { c: wrist, rx: 0.027 * hScale, rz: 0.017 * hScale, exp: 0.85, yaw },
      { c: v3Add(wrist, v3Scale(f, 0.038 * hScale)), rx: 0.036 * hScale, rz: 0.016 * hScale, exp: 0.75, yaw },
      { c: v3Add(wrist, v3Scale(f, 0.066 * hScale)), rx: 0.039 * hScale, rz: 0.015 * hScale, exp: 0.75, yaw },
      { c: toWorld([0.002 * hScale, 0, PALM_KNUCKLE_Z * hScale]), rx: 0.038 * hScale, rz: 0.013 * hScale, exp: 0.75, yaw },
      { c: toWorld([0.002 * hScale, 0, (PALM_KNUCKLE_Z + 0.009) * hScale]), rx: 0.033 * hScale, rz: 0.011 * hScale, exp: 0.75, yaw },
    ],
    6,
    skinSpec,
    true,
    false,
    false,
  );

  // 4 fingers × 2 phalanges + opposable thumb, tapered with distal pads (yaw-exact lofts).
  for (const chain of [...layout.fingers, layout.thumb]) {
    mb.addSuperellipsoidLoft(
      chain.points.map((pt, si) => ({
        c: toWorld(pt),
        rx: chain.radii[si],
        rz: chain.radii[si],
        yaw,
      })),
      5,
      skinSpec,
      true,
      false,
      false,
    );
  }

  // Nail plates on every distal phalanx (rotate normal purely by basis without adding wrist translation!).
  const nailSpec: MatSpec = { ...skinSpec, roughness: 0.3 };
  const dirToWorld = (d: Vec3): Vec3 =>
    v3Norm(v3Add(v3Scale(f, d[2]), v3Add(v3Scale(r, d[0]), v3Scale(u, d[1]))));
  for (const nail of layout.nailPlates) {
    const n = dirToWorld(nail.normal);
    const c = toWorld(nail.c);
    const rot = eulerForNormal(n);
    mb.addQuad(c[0], c[1], c[2], 0.0062 * hScale, 0.0062 * hScale, nailSpec, rot);
  }

  return {
    curlCenter: layout.curlCenter ? toWorld(layout.curlCenter) : null,
    pinchPoint: layout.pinchPoint ? toWorld(layout.pinchPoint) : null,
  };
}

export type SculptedFootwearOptions = {
  ankleW: Vec3;
  yaw: number;
  hScale: number;
  footPitch: number;
  shoeGroundVy?: number;
  style: 'sneaker' | 'loafer' | 'boot';
  actorLod: ActorLod;
  upperHex: string;
  upperRoughness: number;
  soleHex: string;
  heelTabHex: string;
  toeCapHex: string;
  tongueHex: string;
  isPajamas?: boolean;
};

/**
 * Emits sculpted multi-tone GTA-grade footwear (sneakers, loafers, or boots):
 *  - Crisp off-white (`#dcd7cc`) or gum-rubber (`#9e7348`) outsole welt (`height ~ 0.020 m`, `MAT.MATTE`)
 *    strictly planted at `y = baseY .. baseY + 0.020 m` (G1 + F4 plantar contact preserved to 0.0 mm)
 *  - Padded rear heel counter collar (`MAT.MATTE`)
 *  - Contoured leather (`roughness: 0.66`) or suede/canvas (`roughness: 0.76`) upper (`MAT.CHARACTER`)
 *  - Distinct two-tone toe-box cap & sculpted instep tongue ridge (`LOD0`)
 * Every loft slice & detail rotates by `yaw` for 100% `meshCache` world-transform fidelity.
 */
export function appendSculptedFootwear3D(mb: MeshBuilder, opts: SculptedFootwearOptions): void {
  const { ankleW, yaw, hScale, footPitch, style, actorLod, isPajamas } = opts;
  const isBoot = style === 'boot';
  const isLoafer = style === 'loafer';
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  const fwd: Vec3 = [sy, 0, cy];

  const safeUpperRough = Math.max(0.64, opts.upperRoughness);
  const upperMat: MatSpec = isPajamas
    ? { color: opts.upperHex, mat: MAT.FABRIC, roughness: 0.82 }
    : { color: opts.upperHex, mat: MAT.MATTE, roughness: safeUpperRough };
  const soleMat: MatSpec = { color: opts.soleHex, mat: MAT.MATTE, roughness: 0.78 };
  const heelTabMat: MatSpec = { color: opts.heelTabHex, mat: MAT.FABRIC, roughness: 0.76 };

  const groundVy = opts.shoeGroundVy ?? -0.070 * hScale;
  // Outsole spans [groundVy, groundVy + 0.020*hScale] (half-thickness = 0.010*hScale -> ~20 mm welt).
  const soleHalf = (isBoot ? 0.0105 : 0.0098) * hScale;
  const heelLift = isLoafer ? 0.003 * hScale : 0;

  if (actorLod === 2) {
    const silThick = 0.015 * hScale;
    mb.addSuperellipsoidLoft(
      [
        {
          c: [ankleW[0] - fwd[0] * 0.045, ankleW[1] + groundVy + silThick, ankleW[2] - fwd[2] * 0.045] as Vec3,
          rx: 0.036,
          rz: silThick,
          exp: 0.9,
          yaw,
        },
        {
          c: [ankleW[0] + fwd[0] * 0.105, ankleW[1] + groundVy + silThick * 0.85, ankleW[2] + fwd[2] * 0.105] as Vec3,
          rx: 0.032,
          rz: silThick * 0.85,
          exp: 0.9,
          yaw,
        },
      ],
      6,
      soleMat,
      true,
      false,
      true,
    );
    return;
  }

  // Pitch pivots strictly at the ground contact extremes so sole vertices never dip below groundVy:
  // push-off (footPitch > 0) pivots around the toe (f = 0.112); heel-strike (footPitch < 0) around the heel (f = -0.050).
  const pivotF = footPitch > 0 ? 0.112 : -0.050;
  const theta = -footPitch;
  const cT = Math.cos(theta);
  const sT = Math.sin(theta);
  const pivot = (f: number, vy: number): [number, number] => {
    const dx = f - pivotF;
    const dy = vy - groundVy;
    return [pivotF + dx * cT - dy * sT, groundVy + dx * sT + dy * cT];
  };

  const soleSegs = actorLod === 1 ? 8 : 12;
  const upperSegs = actorLod === 1 ? 8 : 10;

  const soleStations: { f: number; rx: number }[] = [
    { f: -0.048, rx: 0.039 * hScale },
    { f: 0.012, rx: 0.044 * hScale },
    { f: 0.112, rx: 0.034 * hScale },
  ];

  // 1. Crisp 20 mm outsole welt (`MAT.MATTE`) sitting flush on `groundVy`
  mb.addSuperellipsoidLoft(
    soleStations.map((s) => {
      const [pf, pvy] = pivot(s.f, groundVy + soleHalf);
      return {
        c: [ankleW[0] + fwd[0] * pf, ankleW[1] + pvy, ankleW[2] + fwd[2] * pf] as Vec3,
        rx: s.rx,
        rz: soleHalf,
        exp: 0.92,
        yaw,
      };
    }),
    soleSegs,
    soleMat,
    true,
    false,
    false,
  );

  // 2. Padded rear heel collar / counter cup (`MAT.FABRIC` two-tone collar wrap)
  const heelCollarStations: { f: number; vy: number; rx: number; rz: number }[] = [
    {
      f: -0.049,
      vy: (isBoot ? -0.004 : -0.010) * hScale + heelLift,
      rx: 0.0405 * hScale,
      rz: (isBoot ? 0.020 : 0.016) * hScale,
    },
    {
      f: -0.025,
      vy: (isBoot ? -0.008 : -0.015) * hScale + heelLift,
      rx: 0.0415 * hScale,
      rz: (isBoot ? 0.018 : 0.014) * hScale,
    },
  ];
  mb.addSuperellipsoidLoft(
    heelCollarStations.map((s) => {
      const [pf, pvy] = pivot(s.f, s.vy);
      return {
        c: [ankleW[0] + fwd[0] * pf, ankleW[1] + pvy, ankleW[2] + fwd[2] * pf] as Vec3,
        rx: s.rx,
        rz: s.rz,
        exp: 0.86,
        yaw,
      };
    }),
    actorLod === 1 ? 6 : 8,
    heelTabMat,
    true,
    false,
    false,
  );

  // 3. Contoured leather / suede / canvas upper sitting cleanly above the outsole welt
  const upperStations: { f: number; vy: number; rx: number; rz: number; exp: number }[] = [
    {
      f: -0.048,
      vy: (isBoot ? -0.006 : -0.010) * hScale + heelLift,
      rx: 0.040 * hScale,
      rz: (isBoot ? 0.046 : 0.040) * hScale,
      exp: 0.85,
    },
    {
      f: -0.010,
      vy: -0.020 * hScale + heelLift * 0.6,
      rx: 0.044 * hScale,
      rz: 0.034 * hScale,
      exp: 0.85,
    },
    {
      f: 0.048,
      vy: -0.032 * hScale + heelLift * 0.3,
      rx: 0.042 * hScale,
      rz: 0.024 * hScale,
      exp: 0.84,
    },
    {
      f: 0.110,
      vy: -0.043 * hScale,
      rx: (isBoot ? 0.038 : 0.034) * hScale,
      rz: 0.016 * hScale,
      exp: 0.80,
    },
  ];
  mb.addSuperellipsoidLoft(
    upperStations.map((s) => {
      const [pf, pvy] = pivot(s.f, s.vy);
      return {
        c: [ankleW[0] + fwd[0] * pf, ankleW[1] + pvy, ankleW[2] + fwd[2] * pf] as Vec3,
        rx: s.rx,
        rz: s.rz,
        exp: s.exp,
        yaw,
      };
    }),
    upperSegs,
    upperMat,
    true,
    true,
    true,
  );

  // 4. Hero LOD0 details: distinct two-tone toe-box cap & sculpted instep tongue ridge
  if (actorLod === 0 && !isPajamas) {
    const toeCapMat: MatSpec = {
      color: opts.toeCapHex,
      mat: MAT.FABRIC,
      roughness: style === 'sneaker' ? 0.72 : 0.66,
    };
    const toeStations = [
      { f: 0.068, vy: -0.035 * hScale, rx: 0.0405 * hScale, rz: 0.0165 * hScale },
      { f: 0.111, vy: -0.042 * hScale, rx: (isBoot ? 0.0385 : 0.0345) * hScale, rz: 0.0145 * hScale },
    ];
    mb.addSuperellipsoidLoft(
      toeStations.map((s) => {
        const [pf, pvy] = pivot(s.f, s.vy);
        return {
          c: [ankleW[0] + fwd[0] * pf, ankleW[1] + pvy, ankleW[2] + fwd[2] * pf] as Vec3,
          rx: s.rx,
          rz: s.rz,
          exp: 0.82,
          yaw,
        };
      }),
      8,
      toeCapMat,
      true,
      false,
      true,
    );

    const tongueMat: MatSpec = {
      color: opts.tongueHex,
      mat: MAT.FABRIC,
      roughness: isLoafer ? 0.66 : 0.78,
    };
    const tongueStations = [
      { f: 0.036, vy: -0.014 * hScale + heelLift * 0.4, rx: 0.024 * hScale, rz: 0.0085 * hScale },
      { f: -0.008, vy: (isBoot ? 0.014 : 0.002) * hScale + heelLift, rx: 0.021 * hScale, rz: 0.0075 * hScale },
    ];
    mb.addSuperellipsoidLoft(
      tongueStations.map((s) => {
        const [pf, pvy] = pivot(s.f, s.vy);
        return {
          c: [ankleW[0] + fwd[0] * pf, ankleW[1] + pvy, ankleW[2] + fwd[2] * pf] as Vec3,
          rx: s.rx,
          rz: s.rz,
          exp: 0.78,
          yaw,
        };
      }),
      6,
      tongueMat,
      true,
      false,
      true,
    );
  }
}

function smoothstepLocal(e0: number, e1: number, x: number): number {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}
