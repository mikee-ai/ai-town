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

import { CANONICAL_FACE_UV, type FaceDNA } from './faceDna';
import { MAT, type MatSpec, MeshBuilder } from './geometry';
import { clamp, hexToRgb, shiftHue, type Vec3, v3Add, v3Cross, v3Len, v3Norm, v3Scale, v3Sub } from './math';

// ---------- F3: articulated hands (grip enum, pure layout, prop anchors) ----------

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

const FINGER_SPREAD_R = [0.02625, 0.00875, -0.00875, -0.02625]; // index → pinky, palm-right offsets (uniform 17.5 mm pitch keeps wrap planes clear)
const FINGER_RADII = [0.0082, 0.008, 0.0076, 0.007];
const FINGER_P1 = [0.031, 0.033, 0.031, 0.027];
const FINGER_P2 = [0.024, 0.026, 0.024, 0.021];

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

  const knuckle = (i: number): Vec3 => [FINGER_SPREAD_R[i] * s, 0, 0.062 * s];

  if (grip === 'grip') {
    // Fingers stack along the prop axis (each digit's knuckle spread becomes an axial
    // offset) and wrap over the same arc around it, so no two digits share a wrap plane
    // and the curl stays concentric with the prop axis (mug handle ring for 'handle').
    const cr = anchor === 'handle' ? 0.048 * s : 0;
    curlCenter = [cr, 0, 0.033 * s];
    curlRadius = anchor === 'handle' ? 0.03 * s : 0.034 * s;
    for (let i = 0; i < 4; i++) {
      // Pre-stack the knuckle row along the prop axis so the proximal segments keep
      // clear of each other on their way to the wrap circle.
      const base = knuckle(i);
      const k: Vec3 = [base[0], FINGER_SPREAD_R[i] * 0.4 * s, base[2]];
      const v: Vec3 = v3Sub(k, curlCenter!);
      const a = Math.atan2(v[2], v[0]);
      const yAx = FINGER_SPREAD_R[i] * s;
      const p1 = wrapOnAxis(curlCenter!, yAx * 0.75, a, curlRadius * 1.45);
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
    pinchPoint = [0.006 * s, -0.012 * s, 0.054 * s];
    for (let i = 0; i < 4; i++) {
      const k = knuckle(i);
      if (i === 0) {
        const toTip: Vec3 = v3Sub(pinchPoint, k);
        // Bow the index outward between knuckle and pinch so the chain keeps > 11 mm
        // clearance from the middle finger's knuckle at every point.
        const mid = v3Add(v3Add(k, v3Scale(toTip, 0.5)), [0.012 * s, 0, -0.002 * s]);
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
        const mid: Vec3 = [FINGER_SPREAD_R[0] * s, 0, 0.095 * s];
        const tip: Vec3 = [FINGER_SPREAD_R[0] * s, 0.002 * s, 0.128 * s];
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
  const thBase: Vec3 = [-0.021 * s, -0.002 * s, 0.018 * s];
  if (grip === 'grip') {
    // Thumb opposes from the far side of the prop axis, just outside the finger stack.
    const v = v3Sub(thBase, curlCenter!);
    const aTh = Math.atan2(v[2], v[0]);
    const t1 = wrapOnAxis(curlCenter!, 0.02 * s, aTh - 0.55, curlRadius * 1.15);
    const t2 = wrapOnAxis(curlCenter!, 0.04 * s, aTh - 1.15, curlRadius * 0.85);
    thumb = { points: [thBase, t1, t2], radii: [0.0105 * s, 0.009 * s, 0.0072 * s] };
    const nv = v3Norm([t2[0] - curlCenter![0], 0, t2[2] - curlCenter![2]]);
    nailPlates.push({ c: v3Add(t2, v3Scale(nv, 0.005 * s)), normal: nv });
  } else if (grip === 'pinch') {
    thumb = {
      points: [thBase, [0.004 * s, -0.004 * s, 0.034 * s], pinchPoint!],
      radii: [0.0105 * s, 0.009 * s, 0.007 * s],
    };
    nailPlates.push({ c: v3Add(pinchPoint!, [0, 0.005 * s, 0]), normal: [0, 1, 0] });
  } else {
    thumb = bendChain(thBase, v3Norm([0.45, 0, 0.89]), [1, 0, 0], grip === 'type' ? 0.15 : 0.3, [0.026 * s, 0.022 * s], 0.0105 * s);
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

// ---------- Face LOD (story F2): camera-aware minimum screen-space feature size ----------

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
  /** Camera-aware face LOD (story F2). Defaults to 'near' (full detail). */
  lod?: FaceLod;
  hoodMat?: MatSpec; // Rain hood if active
  hairSway?: [number, number]; // [swayX, swayZ] secondary inertia + wind sway
  hairWet?: boolean; // G6: rain darkens hair ×0.82 and glosses it down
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
  const lod = opts.lod ?? 'near';
  const roll = opts.roll ?? 0;

  // True adult head dimensions (~22.8cm tall, ~15.4cm wide, ~19.0cm deep at height 1.70m)
  const hScale = (dna.heightM / 1.70) * scale;
  const baseRx = 0.077 * (1 + dna.jawWidth * 0.065) * hScale;
  const baseRy = 0.114 * (1 + dna.faceAspect * 0.055) * hScale;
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
  const headSkinSpec: MatSpec = {
    color: dna.skinHex,
    mat: hasUvFace ? MAT.SKIN_FACE : MAT.CHARACTER,
    roughness: 0.46 + dna.ageLines * 0.07,
    metallic: dna.melanin, // Passed cleanly to shader for chromophore SSS calibration!
    anim: hasUvFace ? faceLayer : -1,
  };
  const bodySkinSpec: MatSpec = {
    color: dna.skinHex,
    mat: MAT.CHARACTER,
    roughness: 0.47,
    metallic: dna.melanin,
  };
  const hairSpec: MatSpec = {
    // G6: wet hair darkens (×0.82) in rain.
    color: opts.hairWet ? shadeHex(dna.hairHex, 0.82) : dna.hairHex,
    mat: MAT.HAIR,
    roughness: opts.hairWet ? 0.26 : 0.34,
  };
  const hairHiSpec: MatSpec = {
    color: opts.hairWet ? shadeHex(dna.hairHighlightHex, 0.82) : dna.hairHighlightHex,
    mat: MAT.HAIR,
    roughness: opts.hairWet ? 0.24 : 0.31,
  };

  const eyeUOffset = 0.145 * (1 + dna.eyeSpacing * 0.12);
  const eyeUL = 0.5 - eyeUOffset; // ~0.355
  const eyeUR = 0.5 + eyeUOffset; // ~0.645
  const eyeV = CANONICAL_FACE_UV.eyeV; // 0.585

  // 1. Continuous 3D Parametric Craniofacial Mesh (32 azimuth x 22 vertical rings)
  mb.addParametricPatch(
    32,
    22,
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
  if (speechOpen > 0.22) {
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
    if (!hasUvFace) {
      // Procedural refractive 3D eyeball when UV face texture hasn't loaded yet
      mb.addEllipsoid(
        eCenter[0],
        eCenter[1],
        eCenter[2],
        eyeRadius,
        eyeRadius * 0.96,
        eyeRadius,
        14,
        10,
        corneaSpec,
        [pitch + gazePitch, yaw + gazeYaw - Math.PI * 0.5, 0],
      );
    }

    // Animated 3D upper skin eyelid sweep during active blink!
    const lidClose = clamp(blink, 0, 1);
    if (!hasUvFace || lidClose > 0.06) {
      const upperSpan = Math.PI * (0.30 + lidClose * 0.30);
      mb.addEllipsoid(
        eCenter[0],
        eCenter[1] + 0.001 * hScale,
        eCenter[2] + 0.0032 * hScale,
        eyeRadius * 1.18,
        eyeRadius * 1.06,
        eyeRadius * 1.16,
        12,
        7,
        bodySkinSpec,
        [pitch + 0.16 - lidClose * 0.24, yaw, side * dna.eyeTilt * 0.08],
        0,
        upperSpan,
      );
    }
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
      8,
      6,
      bodySkinSpec,
      [pitch, yaw - side * 0.22, side * 0.08],
    );
    if (dna.earrings) {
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
      mb.addLimb(stL, stM, 0.0052 * hScale, 0.0065 * hScale, 6, beardMat, true);
      mb.addLimb(stM, stR, 0.0065 * hScale, 0.0052 * hScale, 6, beardMat, true);
    }
    if (dna.facialHair === 'goatee') {
      const chP = headToWorld(0, -0.072 * hScale, baseRz * 0.80);
      mb.addEllipsoid(chP[0], chP[1], chP[2], 0.020 * hScale, 0.018 * hScale, 0.016 * hScale, 8, 6, beardMat, [pitch, yaw, 0]);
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
        14,
        8,
        beardMat,
        [pitch + 0.14, yaw, 0],
      );
    }
  }

  // 5. Accurate Eyewear Frames (only when detected/assigned in `dna.glasses`)
  if (dna.glasses !== 'none') {
    const isHorn = dna.glasses === 'horn_rim' || dna.glasses === 'rectangular';
    const frameMat: MatSpec = isHorn
      ? { color: '#241c18', mat: MAT.CERAMIC, roughness: 0.22 }
      : { color: dna.glasses === 'aviator' ? '#cfa84e' : '#2f353d', mat: MAT.METAL, roughness: 0.18, metallic: 0.9 };
    const rimR = (dna.glasses === 'aviator' ? 0.021 : 0.0185) * hScale;
    const tubeR = (isHorn ? 0.0028 : 0.0018) * hScale;
    const gz = eyeLocalZ + eyeRadius + 0.004 * hScale;

    for (const side of [-1, 1] as const) {
      const gp = headToWorld(side * eyeLocalX, eyeLocalY, gz);
      if (dna.glasses === 'rectangular') {
        mb.addBeveledBox(gp[0], gp[1], gp[2], rimR * 2.1, rimR * 1.45, tubeR * 2, 0.003 * hScale, frameMat, [pitch, yaw, 0]);
      } else {
        mb.addTorus(gp[0], gp[1], gp[2], rimR, tubeR, 14, 6, frameMat, [Math.PI * 0.5 + pitch, yaw, 0]);
      }
      const temple0 = headToWorld(side * (eyeLocalX + rimR), eyeLocalY + 0.003 * hScale, gz - 0.004 * hScale);
      const temple1 = headToWorld(side * baseRx * 0.98, eyeLocalY + 0.004 * hScale, -0.008 * hScale);
      mb.addLimb(temple0, temple1, tubeR * 0.85, tubeR * 0.75, 5, frameMat, false);
    }
    const br0 = headToWorld(-(eyeLocalX - rimR), eyeLocalY + 0.004 * hScale, gz + 0.002 * hScale);
    const br1 = headToWorld(eyeLocalX - rimR, eyeLocalY + 0.004 * hScale, gz + 0.002 * hScale);
    mb.addLimb(br0, br1, tubeR * 0.9, tubeR * 0.9, 5, frameMat, false);
  }

  // 6. Rain Hood OR 11 Volumetric Ribbon-Lofted 3D Hairstyles!
  if (opts.hoodMat) {
    const hp = headToWorld(0, 0.012 * hScale, -0.012 * hScale);
    mb.addEllipsoid(hp[0], hp[1], hp[2], baseRx * 1.24, baseRy * 1.18, baseRz * 1.22, 16, 12, opts.hoodMat, [pitch, yaw, 0], 0, Math.PI * 0.68);
  } else {
    appendVolumetricHair3D(mb, dna, headToWorld, baseRx, baseRy, baseRz, hScale, pitch, yaw, hairSpec, hairHiSpec, opts.hairSway);
  }

  return { crownTopY: headCenter[1] + baseRy * 1.18 };
}

type HairRimProfile = {
  frontV: number; // rim latitude (canonical face vTex) across the forehead
  sideV: number; // rim latitude over the ear line
  backV: number; // rim latitude across the nape
  recess?: boolean; // M-shaped temple recession (receding_crop)
};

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
 * Skull-conformal hair shell (defect D1).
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
): void {
  const vTexToPhi = (v: number) => Math.acos(clamp(v * 1.56 - 0.84, -1, 1));

  const rimPhi = (u: number): number => {
    const theta = (u - 0.5) * Math.PI * 2;
    const ct = Math.cos(theta);
    const st = Math.sin(theta);
    const frontW = Math.max(0, ct);
    const sideW = Math.abs(st);
    const tSide = smoothstepLocal(0.0, 0.6, sideW);
    const tFront = smoothstepLocal(0.55, 0.98, frontW);
    let v = rim.backV + (rim.sideV - rim.backV) * tSide;
    v += (rim.frontV - rim.sideV) * tFront;
    if (rim.recess) {
      // M-shaped hairline: temples recede, a widow's peak keeps hair at centre-front.
      const absTheta = Math.abs(theta);
      v += 0.075 * Math.exp(-Math.pow((absTheta - 0.6) / 0.18, 2));
      v -= 0.02 * Math.exp(-Math.pow(absTheta / 0.2, 2));
    }
    return vTexToPhi(clamp(v, 0.3, 0.97));
  };

  const skullPoint = (theta: number, phi: number, radial: number): Vec3 => {
    const sphi = Math.sin(phi);
    const cphi = Math.cos(phi);
    const ct = Math.cos(theta);
    const st = Math.sin(theta);
    const backSkull = ct < 0 ? 1.0 + 0.06 * Math.pow(-ct, 1.4) : 1.0;
    return headToWorld(
      rx * radial * sphi * st,
      ry * radial * cphi,
      rz * radial * sphi * ct * backSkull,
    );
  };

  // 1. Hair volume: one closed loop at the hairline, lofted over the crown to a
  //    single apex (v = 1 -> phi 0), so there is no open edge anywhere.
  mb.addParametricPatch(
    32,
    12,
    (u, v) => {
      const theta = (u - 0.5) * Math.PI * 2;
      const phi = rimPhi(u) * (1 - v);
      return { pos: skullPoint(theta, phi, lift) };
    },
    hairSpec,
    true,
    false,
  );

  // 2. 3.5 mm matte shadow-gap skirt hugging the scalp just under the rim.
  mb.addParametricPatch(
    32,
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
): void {
  const style = dna.hairSilhouette;
  const swX = hairSway[0] * sH;
  const swZ = hairSway[1] * sH;
  const matteSpec: MatSpec = {
    color: shadeHex(dna.hairHex, 0.42),
    mat: MAT.MATTE,
    roughness: 0.88,
  };

  if (style === 'receding_crop') {
    // Real M-shaped temple recession that still wraps the occiput and nape - the
    // old single temple blob + early return left the back of the skull bare (D1).
    appendHairShell3D(mb, headToWorld, rx, ry, rz, hairSpec, matteSpec, 1.068, {
      frontV: 0.9,
      sideV: 0.6,
      backV: 0.4,
      recess: true,
    });
    return;
  }

  // Base cranial hair shell, conformal to the skull: buzz clears at 1.062 of the
  // skull radius, every other silhouette at 1.068 (defect D1 - the old 1.022/1.055
  // ellipsoid sank inside the +6% occiput and left an open edge ring at the temples).
  // Measured on emitted vertices: both stay above the 1.045 / 1.065 story floors and
  // keep >= 2 mm of hair over skin all round the ear line at 32-azimuth resolution.
  appendHairShell3D(
    mb,
    headToWorld,
    rx,
    ry,
    rz,
    hairSpec,
    matteSpec,
    style === 'buzz_fade' ? 1.062 : 1.068,
    { frontV: CANONICAL_FACE_UV.hairlineV, sideV: 0.585, backV: 0.4 },
  );

  if (style === 'buzz_fade') return;

  if (style === 'textured_crop' || style === 'side_part' || style === 'pompadour') {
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
      14,
      8,
      hairHiSpec,
      [0.22 + pitch, yaw, -partDir * 0.10],
    );
    return;
  }

  if (style === 'high_bun' || style === 'ponytail') {
    const swept = headToWorld(0, ry * 0.88, 0.0);
    mb.addEllipsoid(swept[0], swept[1], swept[2], rx * 0.94, 0.024 * sH, rz * 0.80, 12, 8, hairSpec, [0.16 + pitch, yaw, 0]);
    if (style === 'high_bun') {
      const bun = headToWorld(0, ry * 1.08, -rz * 0.45);
      mb.addEllipsoid(bun[0], bun[1], bun[2], 0.044 * sH, 0.040 * sH, 0.044 * sH, 12, 10, hairHiSpec, [pitch, yaw, 0]);
    } else {
      // Swooping multi-slice ponytail loft behind occiput with secondary inertia/wind sway!
      mb.addSuperellipsoidLoft(
        [
          { c: headToWorld(0, ry * 0.42, -rz * 0.94), rx: 0.025 * sH, rz: 0.024 * sH, yaw },
          { c: headToWorld(swX * 0.35, ry * 0.15, -rz * 1.18 + swZ * 0.35), rx: 0.032 * sH, rz: 0.028 * sH, yaw },
          { c: headToWorld(swX * 0.78, -ry * 0.48, -rz * 1.14 + swZ * 0.78), rx: 0.028 * sH, rz: 0.022 * sH, yaw },
          { c: headToWorld(swX * 1.15, -ry * 0.96, -rz * 1.02 + swZ * 1.15), rx: 0.012 * sH, rz: 0.010 * sH, yaw },
        ],
        10,
        hairSpec,
        true,
        true,
        true,
      );
    }
    return;
  }

  if (style === 'curly_coils') {
    const crown = headToWorld(0, ry * 0.48, -rz * 0.08);
    mb.addFoliageLobe(crown[0], crown[1], crown[2], rx * 1.24, ry * 1.02, rz * 1.18, dna.ch * 1.7, {
      color: dna.hairHex,
      mat: MAT.HAIR,
      roughness: 0.46,
    }, 0.0);
    return;
  }

  // Wavy lob, long straight, or long wavy: sleek skull-hugging parted hairline + back/shoulder drape!
  const isLong = style === 'long_straight' || style === 'long_wavy';
  const isWavy = style === 'wavy_lob' || style === 'long_wavy';
  const dropY = isLong ? -ry * 1.48 : -ry * 0.86;

  // Flush temporal framing shells hugging above/behind the ears (never floating tubes in front of forehead!)
  for (const side of [-1, 1] as const) {
    const waveOut = isWavy ? 0.008 * sH : 0.002 * sH;
    mb.addSuperellipsoidLoft(
      [
        { c: headToWorld(side * rx * 0.88, ry * 0.56, -rz * 0.12), rx: 0.020 * sH, rz: 0.044 * sH, exp: 0.82, yaw },
        { c: headToWorld(side * (rx * 0.98 + waveOut), 0.0, -rz * 0.22), rx: 0.022 * sH, rz: 0.046 * sH, exp: 0.82, yaw },
        { c: headToWorld(side * (rx * 0.96 - waveOut * 0.5), dropY * 0.55, -rz * 0.28), rx: 0.020 * sH, rz: 0.042 * sH, exp: 0.82, yaw },
        { c: headToWorld(side * (rx * 0.94 + waveOut), dropY, -rz * 0.22), rx: 0.011 * sH, rz: 0.022 * sH, exp: 0.82, yaw },
      ],
      10,
      hairSpec,
      true,
      true,
      true,
    );
  }

  // Full cascading back hair curtain hugging behind ears/neck with secondary sway
  mb.addSuperellipsoidLoft(
    [
      { c: headToWorld(0, ry * 0.56, -rz * 0.72), rx: rx * 0.90, rz: 0.032 * sH, exp: 0.78, yaw },
      { c: headToWorld(swX * 0.30, -ry * 0.06, -rz * 0.92 + swZ * 0.30), rx: rx * 0.96, rz: 0.036 * sH, exp: 0.78, yaw },
      { c: headToWorld(swX * 0.72, dropY * 0.60, -rz * 0.88 + swZ * 0.72), rx: rx * 0.94, rz: 0.034 * sH, exp: 0.78, yaw },
      { c: headToWorld(swX * 1.05, dropY * 1.02, -rz * 0.80 + swZ * 1.05), rx: rx * 0.78, rz: 0.016 * sH, exp: 0.78, yaw },
    ],
    14,
    hairSpec,
    true,
    true,
    true,
  );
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
      { c: wrist, rx: 0.025 * hScale, rz: 0.017 * hScale, exp: 0.85, yaw },
      { c: v3Add(wrist, v3Scale(f, 0.028 * hScale)), rx: 0.033 * hScale, rz: 0.016 * hScale, exp: 0.75, yaw },
      { c: v3Add(wrist, v3Scale(f, 0.048 * hScale)), rx: 0.035 * hScale, rz: 0.015 * hScale, exp: 0.75, yaw },
      { c: toWorld([0.002 * hScale, 0, 0.062 * hScale]), rx: 0.034 * hScale, rz: 0.013 * hScale, exp: 0.75, yaw },
      { c: toWorld([0.002 * hScale, 0, 0.07 * hScale]), rx: 0.03 * hScale, rz: 0.011 * hScale, exp: 0.75, yaw },
    ],
    8,
    skinSpec,
    true,
    false,
    false,
  );

  // 4 fingers × 2 phalanges + opposable thumb, tapered with distal pads.
  for (const chain of [...layout.fingers, layout.thumb]) {
    for (let si = 0; si < chain.points.length - 1; si++) {
      const p0 = toWorld(chain.points[si]);
      const p1 = toWorld(chain.points[si + 1]);
      mb.addLimb(p0, p1, chain.radii[si], chain.radii[si + 1], 7, skinSpec, false);
    }
  }

  // Nail plates on every distal phalanx.
  const nailSpec: MatSpec = { ...skinSpec, roughness: 0.3 };
  for (const nail of layout.nailPlates) {
    const n = toWorld(nail.normal);
    const c = toWorld(nail.c);
    const rot = eulerForNormal(n);
    mb.addBox(c[0], c[1], c[2], 0.0062 * hScale, 0.0062 * hScale, 0.0016 * hScale, nailSpec, rot);
  }

  return {
    curlCenter: layout.curlCenter ? toWorld(layout.curlCenter) : null,
    pinchPoint: layout.pinchPoint ? toWorld(layout.pinchPoint) : null,
  };
}

function smoothstepLocal(e0: number, e1: number, x: number): number {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}
