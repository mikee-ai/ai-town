/**
 * Per-resident identity for the Ready Player Me avatar GLBs (`StageNextRenderer`).
 *
 * The live engine rotates five avatar bodies, so a resident's look has to come from what is
 * layered on top of the body: true skin/hair/dye colours, a face sculpted from that resident's
 * `FaceDNA`, a hair silhouette, facial hair, glasses, earrings and a wardrobe. Everything here
 * is deterministic in `(dna, seed)` and runs once per pooled actor, never per frame.
 *
 * Coordinates: avatar bind space, metres, Y up, face toward +Z. The head meshes of every
 * avatar share one topology on the same rig, so a "skull frame" derived from the head mesh
 * (section 2) places the facial landmarks for any of them.
 */

import * as THREE from 'three';

import type { FaceDNA, FacialHairKind, GlassesKind, HairSilhouette } from '../faceDna';
import { clamp, hash32, smoothstep } from '../math';

// ───────────────────────────── 1. Template normalisation ─────────────────────────────

/**
 * Every base-colour texture in the avatar GLBs is a grayscale luminance template: flat gray for
 * body, hair and beard; a gray face with baked brows, lashes and lips; gray cloth with baked
 * folds. The Ready Player Me pipeline multiplies such a template by the material colour, but
 * these exports reset that colour to white — so untinted residents render gray, and a tint
 * produces `colour × template level`, which differs per model. Measured on the shipped files:
 * hair ×0.37 on char_f1 but ×0.73 on char_f2; the char_m3 tee template averages 64/255, so every
 * top colour applied to it came out near-black.
 *
 * `normalizeAvatarTemplates` rewrites each template so the level that carries the colour is
 * white. Afterwards `material.color` is the albedo: whatever hex is set is what renders.
 * Called once per loaded template; clones share the rewritten textures.
 */
export function normalizeAvatarTemplates(root: THREE.Object3D, opts: { erasePrintOn?: RegExp } = {}): void {
  if (typeof document === 'undefined') return;
  const done = new Set<THREE.Texture>();
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    if (/teeth/i.test(mesh.name)) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const raw of mats) {
      const mat = raw as THREE.MeshStandardMaterial;
      if (!mat?.map || done.has(mat.map)) continue;
      done.add(mat.map);
      if (/eye/i.test(mesh.name)) {
        // Iris neutralisation only: the eye texture is a real colour texture.
        const out = rewriteEyeTemplate(mat.map);
        if (out) mat.map = out;
        continue;
      }
      const kind: TemplateKind = /skin/i.test(mat.name)
        ? 'face'
        : /body|hair|beard/i.test(mat.name)
          ? 'flat'
          : 'cloth';
      const out = rewriteTemplate(
        mat.map,
        kind,
        mesh,
        opts.erasePrintOn ? opts.erasePrintOn.test(mesh.name) : false,
      );
      if (out) mat.map = out;
    }
  });
}

/**
 * Kills the fantasy iris colours shipped in the eye textures (a red iris on char_f3, a
 * purple-green one on char_m3) while keeping plausible ones. Strong chroma outside the
 * brown-hue band is desaturated to a gray iris; sclera, pupil, highlight and brown irises pass
 * through untouched. Template-level, so it runs once per loaded avatar.
 */
function neutralizeIris(px: Uint8ClampedArray): void {
  for (let i = 0; i < px.length; i += 4) {
    const r = px[i];
    const g = px[i + 1];
    const b = px[i + 2];
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const chroma = max - min;
    if (chroma < 70) continue;
    // Hue in degrees via the max-channel branch.
    let hue: number;
    if (max === r) hue = (60 * (g - b)) / chroma;
    else if (max === g) hue = 120 + (60 * (b - r)) / chroma;
    else hue = 240 + (60 * (r - g)) / chroma;
    const inBrownBand = hue >= 10 && hue <= 55; // browns/amber; reds, greens and violets die
    if (inBrownBand && chroma < 150) continue;
    const luma = 0.299 * r + 0.587 * g + 0.114 * b;
    const gray = clamp(Math.round(luma * 0.75 + 12), 0, 255);
    px[i] = gray;
    px[i + 1] = gray;
    px[i + 2] = gray;
  }
}

type TemplateKind = 'flat' | 'face' | 'cloth';

/** Histogram resolution of the UV-coverage mask (64×64 bins over the texture). */
const UV_MASK_N = 64;

/**
 * Marks the texture bins the mesh actually samples (triangle UV centroids, dilated twice), so a
 * dark unused margin cannot drag the template's base level down.
 */
function uvCoverageMask(mesh: THREE.Mesh): Uint8Array | null {
  const geo = (mesh as THREE.SkinnedMesh).geometry;
  const uv = geo.getAttribute('uv') as THREE.BufferAttribute | undefined;
  if (!uv) return null;
  const idx = geo.getIndex();
  const triCount = idx ? idx.count : uv.count;
  let mask = new Uint8Array(UV_MASK_N * UV_MASK_N);
  const mark = (u: number, v: number) => {
    // texel row 0 is v = 1 for either flipY convention (see rewriteTemplate)
    const bx = clamp(Math.floor(u * UV_MASK_N), 0, UV_MASK_N - 1);
    const by = clamp(Math.floor((1 - v) * UV_MASK_N), 0, UV_MASK_N - 1);
    mask[by * UV_MASK_N + bx] = 1;
  };
  for (let i = 0; i + 2 < triCount; i += 3) {
    const a = idx ? idx.getX(i) : i;
    const b = idx ? idx.getX(i + 1) : i + 1;
    const c = idx ? idx.getX(i + 2) : i + 2;
    mark((uv.getX(a) + uv.getX(b) + uv.getX(c)) / 3, (uv.getY(a) + uv.getY(b) + uv.getY(c)) / 3);
  }
  for (let pass = 0; pass < 2; pass++) {
    const next = new Uint8Array(mask);
    for (let y = 0; y < UV_MASK_N; y++) {
      for (let x = 0; x < UV_MASK_N; x++) {
        if (mask[y * UV_MASK_N + x]) continue;
        let on = false;
        for (let dy = -1; dy <= 1 && !on; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const ny = y + dy;
            const nx = x + dx;
            if (ny < 0 || ny >= UV_MASK_N || nx < 0 || nx >= UV_MASK_N) continue;
            if (mask[ny * UV_MASK_N + nx]) {
              on = true;
              break;
            }
          }
        }
        next[y * UV_MASK_N + x] = on ? 1 : 0;
      }
    }
    mask = next;
  }
  return mask;
}

/** Level of the template that should carry the colour. */
function templateBaseLevel(px: Uint8ClampedArray, count: number, mask: Uint8Array | null, w: number, h: number): number {
  let min = 255;
  let max = 0;
  const BIN = 4;
  const BINS = 256 / BIN;
  const hist = new Float32Array(BINS);
  for (let i = 0; i < count; i++) {
    const v = px[i * 4];
    if (v < min) min = v;
    if (v > max) max = v;
    if (mask) {
      const x = Math.min(UV_MASK_N - 1, Math.floor(((i % w) / w) * UV_MASK_N));
      const y = Math.min(UV_MASK_N - 1, Math.floor((Math.floor(i / w) / h) * UV_MASK_N));
      if (!mask[y * UV_MASK_N + x]) continue;
    }
    hist[v >> 2] += 1;
  }
  if (max - min <= 2) return max; // flat fill
  // Smoothed mode: the shade that covers the most sampled area is the fabric / skin base.
  let best = 0;
  let bestV = -1;
  for (let b = 0; b < BINS; b++) {
    const v =
      (hist[Math.max(0, b - 2)] ?? 0) +
      2 * (hist[Math.max(0, b - 1)] ?? 0) +
      3 * hist[b] +
      2 * (hist[Math.min(BINS - 1, b + 1)] ?? 0) +
      (hist[Math.min(BINS - 1, b + 2)] ?? 0);
    if (v > bestV) {
      bestV = v;
      best = b;
    }
  }
  return best * BIN + BIN / 2;
}

/** Copies the eye texture and desaturates the fantasy iris colours. */
function rewriteEyeTemplate(tex: THREE.Texture): THREE.Texture | null {
  const img = tex.image as { width?: number; height?: number } | undefined;
  const w = img?.width ?? 0;
  const h = img?.height ?? 0;
  if (!(w > 0 && h > 0)) return null;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  try {
    ctx.drawImage(tex.image as CanvasImageSource, 0, 0, w, h);
  } catch {
    return null;
  }
  const image = ctx.getImageData(0, 0, w, h);
  neutralizeIris(image.data);
  ctx.putImageData(image, 0, 0);
  const out = new THREE.CanvasTexture(canvas);
  out.colorSpace = THREE.SRGBColorSpace;
  out.flipY = tex.flipY;
  out.wrapS = tex.wrapS;
  out.wrapT = tex.wrapT;
  out.repeat.copy(tex.repeat);
  out.offset.copy(tex.offset);
  out.anisotropy = tex.anisotropy;
  out.name = `${tex.name || 'eye'}:iris`;
  return out;
}

function rewriteTemplate(tex: THREE.Texture, kind: TemplateKind, mesh: THREE.Mesh, erasePrint: boolean): THREE.Texture | null {
  const img = tex.image as { width?: number; height?: number } | undefined;
  const w = img?.width ?? 0;
  const h = img?.height ?? 0;
  if (!(w > 0 && h > 0)) return null;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  try {
    ctx.drawImage(tex.image as CanvasImageSource, 0, 0, w, h);
  } catch {
    return null;
  }
  const image = ctx.getImageData(0, 0, w, h);
  const px = image.data;
  const mask = kind === 'cloth' ? uvCoverageMask(mesh) : null;
  const base = templateBaseLevel(px, w * h, kind === 'flat' ? null : mask, w, h);
  if (base < 12) return null;
  const gain = Math.min(8, 255 / base);
  const printFloor = base * 2.4;
  // The level an erased print pixel must land on to match the surrounding cloth.
  const baseOut = clamp(Math.round(base * gain), 0, 255);
  for (let i = 0; i < px.length; i += 4) {
    // Sub-level dither so a dark template stretched ×4 does not band on smooth cloth.
    const dither = ((i * 2654435761) >>> 24) / 32 - 3.9;
    for (let c = 0; c < 3; c++) {
      const v = px[i + c];
      let out: number;
      if (erasePrint && v > printFloor) {
        out = baseOut;
      } else if (kind === 'face') {
        // The face paint bakes ~2:1 shading (cheeks at half the base level). Lift midtones so
        // the skin reads true under scene lighting while brows and lashes stay dark.
        const t = clamp((v * gain) / 255, 0, 1);
        out = Math.round(255 * Math.pow(t, 0.5) + dither);
      } else {
        out = Math.round(v * gain + dither);
      }
      px[i + c] = clamp(out, 0, 255);
    }
  }
  ctx.putImageData(image, 0, 0);
  const out = new THREE.CanvasTexture(canvas);
  out.colorSpace = THREE.SRGBColorSpace;
  // Match the source sampler state; GLTF textures are pre-flipped bitmaps with flipY = false.
  out.flipY = tex.flipY;
  out.wrapS = tex.wrapS;
  out.wrapT = tex.wrapT;
  out.repeat.copy(tex.repeat);
  out.offset.copy(tex.offset);
  out.anisotropy = tex.anisotropy;
  out.name = `${tex.name || 'template'}:unit`;
  return out;
}

// ───────────────────────────── 5. Wardrobe ─────────────────────────────

/** sRGB luma of a #rrggbb hex, or -1 when it does not parse. */
export function hexLuma(hex: string): number {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return -1;
  const n = parseInt(m[1], 16);
  return (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255;
}

/** Clamps a hex into a wearable lightness/saturation band (channel colours can be neon). */
export function wearableHex(hex: string, maxSat = 0.62, lumaMin = 0.1, lumaMax = 0.82): string | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  const c = new THREE.Color(n);
  const hsl = { h: 0, s: 0, l: 0 };
  // Clamp in sRGB HSL so "lightness" means what a wardrobe designer means by it.
  c.getHSL(hsl, THREE.SRGBColorSpace);
  c.setHSL(hsl.h, Math.min(hsl.s, maxSat), clamp(hsl.l, lumaMin, lumaMax), THREE.SRGBColorSpace);
  return `#${c.getHexString()}`;
}

/**
 * Streetwear palette. Neutrals and earth tones first because most people wear those; the
 * brighter second half is picked less often (see `pickWardrobe`).
 */
export const TOP_PALETTE = [
  '#1e2024', // black
  '#2f333a', // charcoal
  '#4a4f57', // graphite
  '#7d838c', // heather gray
  '#b6bac0', // light gray
  '#e6e1d6', // cream
  '#222d45', // navy
  '#3a5578', // denim blue
  '#5d7fa6', // faded blue
  '#b9a47c', // khaki
  '#5a4635', // brown
  '#6e2a33', // burgundy
  '#4d5a3c', // olive
  '#2e5541', // forest
  '#8b9a80', // sage
  '#2a6a6e', // teal
  '#a24f3a', // rust
  '#c48f35', // mustard
  '#8a3b5c', // plum
  '#c7a0c9', // lilac
  '#d98a9c', // rose
  '#e26d4f', // coral
  '#b5262c', // red
  '#e07a2a', // orange
  '#e4b63c', // yellow
  '#9db53c', // lime
  '#3cb8ae', // turquoise
  '#3d8bd4', // sky blue
  '#2746a6', // royal blue
  '#f0ede6', // white
] as const;

export const BOTTOM_PALETTE = [
  '#2b3a54', // indigo denim
  '#1f2a40', // dark denim
  '#56719b', // washed denim
  '#b3a07f', // khaki chino
  '#d6cbb5', // sand
  '#24262b', // black
  '#3b3e45', // charcoal
  '#74787f', // gray
  '#4f5a3e', // olive
  '#24314b', // navy
  '#5d4a38', // mocha
  '#e4dfd3', // off-white
  '#5e2c35', // wine
] as const;

export const SHOE_PALETTE = [
  '#ece8df', // white
  '#d9d2c3', // off-white
  '#1f2124', // black
  '#4a3a30', // dark brown
  '#8a6748', // tan leather
  '#2c3850', // navy
  '#7c8188', // gray
  '#96262c', // red
  '#d9a23a', // wheat
] as const;

/** Uniform dressing for the professions that read at a glance on camera. */
export type DressCode = 'kitchen' | 'medical' | 'formal' | 'hospitality' | 'outdoor' | 'athletic' | 'street';

const DRESS_CODE_RULES: ReadonlyArray<readonly [DressCode, RegExp]> = [
  ['kitchen', /chef|cook|baker|pastry|butcher|culinar|prep kitchen|sous/],
  ['medical', /nurse|doctor|physician|dental|dentist|pharmac|vet(erinarian)?\b|therap|medic|clinic|optometr|chiropract/],
  ['formal', /attorney|paralegal|legal|bookkeep|accountant|bank(er|ing)|financial|advisor|auditor|notary|real estate|realtor|broker|insurance/],
  ['hospitality', /bartend|barista|server|waiter|waitress|sommelier|concierge|front desk|bellhop|host(ess)?\b|hotel|resort|steward|event(s)? (coordinator|planner)|cater/],
  ['outdoor', /trail|park( naturalist| ranger)?\b|ranger|landscap|grounds|farm|garden|arbor|outdoor|guide|steward/],
  ['athletic', /yoga|trainer|coach|fitness|instructor|personal train|gym|pilates|spin/],
];

export function dressCodeForRole(role?: string): DressCode {
  const r = (role ?? '').toLowerCase();
  for (const [code, re] of DRESS_CODE_RULES) if (re.test(r)) return code;
  return 'street';
}

const UNIFORMS: Record<Exclude<DressCode, 'street'>, { top: readonly string[]; bottom: readonly string[]; shoes: readonly string[] }> = {
  kitchen: { top: ['#f2efe8', '#e9e5dc', '#f4f1ea'], bottom: ['#2a2d33', '#3b3e45', '#24314b'], shoes: ['#1f2124', '#1f2124', '#4a3a30'] },
  medical: {
    top: ['#2f8f8a', '#3f6f9f', '#5b8fb9', '#3a7ca5', '#2a6a6e', '#7a9eae'],
    bottom: ['#2f8f8a', '#3f6f9f', '#5b8fb9', '#3a7ca5', '#2a6a6e', '#7a9eae', '#24314b', '#e4dfd3'],
    shoes: ['#ece8df', '#1f2124', '#2c3850', '#3cb8ae'],
  },
  formal: {
    top: ['#22252b', '#232d45', '#3b3630', '#2b2f3a'],
    bottom: ['#22252b', '#232d45', '#3b3630', '#2b2f3a'],
    shoes: ['#1f2124', '#4a3a30', '#8a6748'],
  },
  hospitality: {
    top: ['#1e2024', '#22252b', '#2b2f3a', '#3b2a33', '#24314b'],
    bottom: ['#24262b', '#1f2a40', '#3b3e45', '#2b2f3a'],
    shoes: ['#1f2124', '#4a3a30', '#1f2124'],
  },
  outdoor: {
    top: ['#a24f3a', '#4d5a3c', '#8a3b1e', '#3a5578', '#b5262c', '#c48f35', '#2e5541'],
    bottom: ['#b3a07f', '#4f5a3e', '#b3a07f', '#5d4a38', '#2b3a54'],
    shoes: ['#4a3a30', '#8a6748', '#1f2124', '#5a4635'],
  },
  athletic: {
    top: ['#1e2024', '#b5262c', '#3d8bd4', '#9db53c', '#e26d4f', '#3cb8ae', '#e4b63c', '#f0ede6', '#2746a6'],
    bottom: ['#1e2024', '#24262b', '#2b3a54', '#222d45'],
    shoes: ['#ece8df', '#ece8df', '#1f2124', '#b5262c', '#3d8bd4'],
  },
};

export type WardrobePlan = {
  top: string;
  /** null for the dress body, which has no separate bottom mesh. */
  bottom: string | null;
  shoes: string;
  dressCode: DressCode;
};

const PAJAMA_TOPS = ['#4f6b8e', '#6d5e7a', '#4d6f66', '#7a5c52', '#8a7a9a', '#5f7d8a'] as const;
const PAJAMA_BOTTOMS = ['#3d4654', '#4a4257', '#3f5650', '#54463f'] as const;

function pick<T>(list: readonly T[], roll: number): T {
  return list[Math.abs(roll | 0) % list.length];
}

function contrastLumaGap(a: string, b: string): number {
  const la = hexLuma(a);
  const lb = hexLuma(b);
  if (la < 0 || lb < 0) return 1;
  // A dark top over equally dark trousers loses the waistline on camera.
  return Math.max(la, lb) < 0.3 ? Math.abs(la - lb) : 1;
}

/**
 * Deterministic outfit for one resident. `channelColor` (the resident's on-screen brand colour)
 * is worn as the top about a quarter of the time so a regular viewer can spot them by it.
 */
export function pickWardrobe(opts: {
  seed: number;
  role?: string;
  channelColor?: string;
  isPajamas?: boolean;
}): WardrobePlan {
  const { seed, role, channelColor, isPajamas } = opts;
  const dressCode = dressCodeForRole(role);
  if (isPajamas) {
    const top = pick(PAJAMA_TOPS, seed * 7 + 3);
    return { top, bottom: pick(PAJAMA_BOTTOMS, seed * 13 + 5), shoes: '#ece8df', dressCode };
  }
  if (dressCode !== 'street') {
    const u = UNIFORMS[dressCode];
    const i = Math.abs((seed * 31 + 7) | 0) % u.top.length;
    return { top: u.top[i], bottom: pick(u.bottom, seed * 17 + 11), shoes: pick(u.shoes, seed * 23 + 1), dressCode };
  }
  const branded = channelColor ? wearableHex(channelColor) : null;
  const wearBrand = branded !== null && seed % 4 === 0;
  const top = wearBrand ? branded : pick(TOP_PALETTE, seed * 5 + 1);
  let bottom = pick(BOTTOM_PALETTE, seed * 11 + 3);
  if (contrastLumaGap(top, bottom) < 0.07) {
    bottom = pick(['#56719b', '#b3a07f', '#74787f', '#d6cbb5', '#e4dfd3'], seed * 29 + 2);
  }
  const shoes = pick(SHOE_PALETTE, seed * 19 + 9);
  return { top, bottom, shoes, dressCode };
}


// ───────────────────────────── 2. Skull frame ─────────────────────────────

/**
 * Azimuth × elevation (or height) table of the head's reach, measured from the head mesh
 * itself. Hair is fitted against these instead of a guessed ellipsoid, so every style sits on
 * the real skull and never sinks into the jaw or neck.
 */
type BinTable = {
  na: number;
  nb: number;
  data: Float32Array;
  set(ia: number, ib: number, v: number): void;
  seal(): void;
  /** Bilinear lookup; `a` is in bin units and wraps, `b` is in bin units and clamps. */
  sample(a: number, b: number): number;
};

function makeBinTable(na: number, nb: number): BinTable {
  const data = new Float32Array(na * nb).fill(-1);
  const at = (ia: number, ib: number) => ib * na + (((ia % na) + na) % na);
  const T: BinTable = {
    na,
    nb,
    data,
    set(ia, ib, v) {
      const k = at(ia, ib);
      if (v > data[k]) data[k] = v;
    },
    seal() {
      // Holes take the average filled neighbour so the surface never dips between samples and
      // never spikes to the crown radius over low regions like the brow.
      for (let pass = 0; pass < na + nb; pass++) {
        const next = data.slice();
        let holes = 0;
        for (let ib = 0; ib < nb; ib++) {
          for (let ia = 0; ia < na; ia++) {
            if (data[at(ia, ib)] >= 0) continue;
            let sum = 0;
            let n = 0;
            for (let da = -1; da <= 1; da++) {
              for (let db = -1; db <= 1; db++) {
                const jb = ib + db;
                if (jb < 0 || jb >= nb) continue;
                const v = data[at(ia + da, jb)];
                if (v >= 0) {
                  sum += v;
                  n++;
                }
              }
            }
            if (n > 0) next[at(ia, ib)] = sum / n;
            else holes++;
          }
        }
        data.set(next);
        if (!holes) break;
      }
      let max = 0;
      for (let i = 0; i < data.length; i++) max = Math.max(max, data[i]);
      for (let i = 0; i < data.length; i++) if (data[i] < 0) data[i] = max;
    },
    sample(a, b) {
      const ia0 = Math.floor(a);
      const fa = a - ia0;
      const fb = clamp(b, 0, nb - 1 - 1e-6);
      const ib0 = Math.floor(fb);
      const tb = fb - ib0;
      const v00 = data[at(ia0, ib0)];
      const v10 = data[at(ia0 + 1, ib0)];
      const v01 = data[at(ia0, ib0 + 1)];
      const v11 = data[at(ia0 + 1, ib0 + 1)];
      return (v00 * (1 - fa) + v10 * fa) * (1 - tb) + (v01 * (1 - fa) + v11 * fa) * tb;
    },
  };
  return T;
}

export type SkullFrame = {
  /** Head height, jaw base to crown: the unit for every offset in this file (1 cm ≈ 0.032 H). */
  H: number;
  /** Head depth, occiput to nose tip. */
  D: number;
  /** Skull ellipsoid centre (used only for directions; distances come from the tables). */
  c: THREE.Vector3;
  y0: number;
  y1: number;
  z0: number;
  z1: number;
  chinY: number;
  mouthY: number;
  noseTipY: number;
  noseBaseY: number;
  eyeY: number;
  eyeX: number;
  eyeZ: number;
  browY: number;
  napeY: number;
  earX: number;
  earY: number;
  earZ: number;
  lobeY: number;
  neckZ: number;
  neckR: number;
  /** Horizontal reach around the neck axis, by azimuth × height (`reachY0..reachY1`). */
  reach: BinTable;
  reachY0: number;
  reachY1: number;
  /** Skull radius around `c`, by azimuth × elevation, for the hair-bearing upper head. */
  skull: BinTable;
};

const REACH_NA = 24;
const REACH_NB = 18;
const SKULL_NA = 24;
const SKULL_NB = 15;
const SKULL_EL0 = -40; // degrees
const SKULL_EL1 = 110;

function findBone(root: THREE.Object3D, candidates: readonly string[]): THREE.Bone | null {
  let found: THREE.Bone | null = null;
  const lower = candidates.map((c) => c.toLowerCase());
  root.traverse((obj) => {
    if (found || !(obj as THREE.Bone).isBone) return;
    const n = obj.name.toLowerCase().replace(/^mixamorig:?/, '');
    if (lower.includes(n)) found = obj as THREE.Bone;
  });
  return found;
}

function findMesh(root: THREE.Object3D, re: RegExp): THREE.SkinnedMesh | null {
  let found: THREE.SkinnedMesh | null = null;
  root.traverse((obj) => {
    if (found) return;
    const m = obj as THREE.SkinnedMesh;
    if (m.isMesh && re.test(m.name)) found = m;
  });
  return found;
}

/** A bone's origin expressed in `mesh` local space (the space of its position attribute). */
function boneInMeshSpace(bone: THREE.Object3D, mesh: THREE.Object3D, out: THREE.Vector3): THREE.Vector3 {
  bone.getWorldPosition(out);
  return out.applyMatrix4(new THREE.Matrix4().copy(mesh.matrixWorld).invert());
}

const frameCache = new WeakMap<THREE.BufferGeometry, SkullFrame>();

/**
 * Measures the shared head mesh once per geometry. Landmarks come from the geometry itself
 * (nose tip = foremost vertex, mouth = teeth mesh, ears = widest vertices) and the eye bones,
 * with proportion fallbacks when the rig does not provide them.
 */
export function measureSkullFrame(root: THREE.Object3D, head: THREE.SkinnedMesh): SkullFrame {
  const cached = frameCache.get(head.geometry);
  if (cached) return cached;
  root.updateMatrixWorld(true);
  const pos = head.geometry.getAttribute('position') as THREE.BufferAttribute;
  const nrm = head.geometry.getAttribute('normal') as THREE.BufferAttribute | undefined;
  const count = pos.count;

  let y0 = Infinity;
  let y1 = -Infinity;
  let z0 = Infinity;
  let z1 = -Infinity;
  let x1 = 0;
  let noseTipY = 0;
  for (let i = 0; i < count; i++) {
    const x = Math.abs(pos.getX(i));
    const y = pos.getY(i);
    const z = pos.getZ(i);
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
    if (z < z0) z0 = z;
    if (z > z1) {
      z1 = z;
      noseTipY = y;
    }
    if (x > x1) x1 = x;
  }
  const H = y1 - y0;
  const D = z1 - z0;

  // Eyes: eye bones when the rig has them, otherwise the reference proportions.
  let eyeX = 0.109 * H;
  let eyeY = y0 + 0.646 * H;
  let eyeZ = z0 + 0.827 * D;
  const eyeBone = findBone(root, ['lefteye', 'eyeleft']);
  if (eyeBone) {
    const e = boneInMeshSpace(eyeBone, head, new THREE.Vector3());
    eyeX = Math.abs(e.x);
    eyeY = e.y;
    eyeZ = e.z;
  }

  // Mouth line from the teeth mesh, mapped into head-mesh local space.
  let mouthY = y0 + 0.444 * H;
  const teeth = findMesh(root, /teeth/i);
  if (teeth && teeth !== head) {
    const tp = teeth.geometry.getAttribute('position') as THREE.BufferAttribute;
    const toHead = new THREE.Matrix4().copy(head.matrixWorld).invert().multiply(teeth.matrixWorld);
    let t0 = Infinity;
    let t1 = -Infinity;
    for (let i = 0; i < tp.count; i++) {
      const y = tp.getY(i) * toHead.elements[5] + toHead.elements[13];
      if (y < t0) t0 = y;
      if (y > t1) t1 = y;
    }
    mouthY = (t0 + t1) / 2;
  }

  const chinY = y0 + 0.2 * H;
  const browY = eyeY + 0.1 * H;
  const napeY = eyeY - 0.2 * H;
  const noseBaseY = mouthY + 0.57 * (noseTipY - mouthY);

  // Neck axis: the narrow band just under the jaw.
  let neckZ = 0;
  let neckN = 0;
  for (let i = 0; i < count; i++) {
    if (pos.getY(i) < y0 + 0.12 * H && Math.abs(pos.getX(i)) < 0.19 * H) {
      neckZ += pos.getZ(i);
      neckN++;
    }
  }
  neckZ = neckN ? neckZ / neckN : z0 + 0.3 * D;
  const neckRadii: number[] = [];
  for (let i = 0; i < count; i++) {
    if (pos.getY(i) < y0 + 0.12 * H && Math.abs(pos.getX(i)) < 0.19 * H) {
      neckRadii.push(Math.hypot(pos.getX(i), pos.getZ(i) - neckZ));
    }
  }
  neckRadii.sort((a, b) => a - b);
  const neckR = neckRadii.length ? neckRadii[Math.floor(neckRadii.length * 0.6)] * 1.1 : 0.145 * H;

  // Ears: the widest vertices of the head.
  let lobeY = Infinity;
  let earTop = -Infinity;
  let earZ = 0;
  let earN = 0;
  for (let i = 0; i < count; i++) {
    if (Math.abs(pos.getX(i)) > 0.9 * x1) {
      lobeY = Math.min(lobeY, pos.getY(i));
      earTop = Math.max(earTop, pos.getY(i));
      earZ += pos.getZ(i);
      earN++;
    }
  }
  if (!earN) {
    lobeY = eyeY - 0.16 * H;
    earTop = eyeY + 0.07 * H;
    earZ = (z0 + eyeZ) / 2;
  } else {
    earZ /= earN;
  }

  const c = new THREE.Vector3(0, eyeY + 0.1 * H, (z0 + eyeZ) / 2);
  const reach = makeBinTable(REACH_NA, REACH_NB);
  const skull = makeBinTable(SKULL_NA, SKULL_NB);
  for (let i = 0; i < count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    // reach: skip the open-mouth / inner-lip surfaces (normals facing inward or backwards)
    if (!nrm || nrm.getZ(i) > -0.35 || y > browY) {
      const dx = x;
      const dz = z - neckZ;
      const a = (Math.atan2(dx, dz) / (Math.PI * 2) + 0.5) * REACH_NA;
      const b = ((clamp(y, y0, y1) - y0) / H) * (REACH_NB - 1);
      reach.set(Math.floor(a), Math.floor(b), Math.hypot(dx, dz));
    }
    // skull: the hair-bearing surface. The midline below the brow is excluded so the nose and
    // brow ledge cannot inflate the front bins; the forehead above that and all side/back skin
    // (x beyond the nose ridge) sample normally.
    if (y >= eyeY - 0.13 * H && Math.abs(x) <= 0.268 * H && (Math.abs(x) >= 0.018 * H || y >= browY + 0.05 * H)) {
      const el = (Math.atan2(y - c.y, Math.hypot(x, z - c.z)) * 180) / Math.PI;
      if (el >= SKULL_EL0 && el <= SKULL_EL1) {
        const a = (Math.atan2(x, z - c.z) / (Math.PI * 2) + 0.5) * SKULL_NA;
        const b = ((el - SKULL_EL0) / (SKULL_EL1 - SKULL_EL0)) * (SKULL_NB - 1);
        skull.set(Math.floor(a), Math.floor(b), Math.hypot(x - c.x, y - c.y, z - c.z));
      }
    }
  }
  reach.seal();
  skull.seal();

  const frame: SkullFrame = {
    H,
    D,
    c,
    y0,
    y1,
    z0,
    z1,
    chinY,
    mouthY,
    noseTipY,
    noseBaseY,
    eyeY,
    eyeX,
    eyeZ,
    browY,
    napeY,
    earX: x1,
    earY: (lobeY + earTop) / 2,
    earZ,
    lobeY,
    neckZ,
    neckR,
    reach,
    reachY0: y0,
    reachY1: y1,
    skull,
  };
  frameCache.set(head.geometry, frame);
  return frame;
}

/** Horizontal reach of the head around the neck axis at azimuth `phi` and height `y`. */
function headReach(f: SkullFrame, phi: number, y: number): number {
  const a = (phi / (Math.PI * 2) + 0.5) * f.reach.na;
  const b = ((y - f.reachY0) / (f.reachY1 - f.reachY0)) * (f.reach.nb - 1);
  return f.reach.sample(a, b);
}

/** Radius of the skull from `c` toward direction (dx, dy, dz) — need not be normalised. */
function skullRadius(f: SkullFrame, dx: number, dy: number, dz: number): number {
  const el = (Math.atan2(dy, Math.hypot(dx, dz)) * 180) / Math.PI;
  const a = (Math.atan2(dx, dz - f.c.z) / (Math.PI * 2) + 0.5) * f.skull.na;
  const b = ((clamp(el, SKULL_EL0, SKULL_EL1 - 1e-6) - SKULL_EL0) / (SKULL_EL1 - SKULL_EL0)) * (f.skull.nb - 1);
  return f.skull.sample(a, b);
}

// ───────────────────────────── 3. Face sculpt ─────────────────────────────

type FaceFeature =
  | 'jawWidth'
  | 'faceAspect'
  | 'chinProjection'
  | 'cheekboneProminence'
  | 'browHeight'
  | 'browTilt'
  | 'eyeSpacing'
  | 'eyeTilt'
  | 'eyeAperture'
  | 'noseLength'
  | 'noseWidth'
  | 'noseBridge'
  | 'mouthWidth'
  | 'lipFullness';

export type FaceWeights = Record<FaceFeature, number>;

/**
 * Population mean and spread of each weight across the 1,620 extracted DNA rows
 * (`public/faces/dna.json`; `avatarLook.test.ts` pins these). The extractor clamps at ±1 and
 * two weights never move at all, so raw values are used centred: a resident with the town's
 * average nose gets no nose change, and a weight with no spread is replaced by a seeded roll.
 */
export const DNA_POPULATION: Record<FaceFeature, readonly [number, number]> = {
  jawWidth: [0.23, 0.25],
  faceAspect: [-0.21, 0.44],
  chinProjection: [0.73, 0.42],
  cheekboneProminence: [-1.0, 0.0],
  browHeight: [0.79, 0.38],
  browTilt: [-0.07, 0.34],
  eyeSpacing: [-0.02, 0.39],
  eyeTilt: [0.29, 0.41],
  eyeAperture: [-0.27, 0.57],
  noseLength: [0.18, 0.52],
  noseWidth: [0.68, 0.33],
  noseBridge: [1.0, 0.0],
  mouthWidth: [0.5, 0.59],
  lipFullness: [-0.02, 0.45],
};

/** Uniform in [-1, 1) from a seed and salt. */
function roll(seed: number, salt: number): number {
  return (hash32((seed | 0) * 2654435761 + Math.imul(salt, 40503)) / 4294967296) * 2 - 1;
}

export function effectiveFaceWeights(dna: FaceDNA, seed: number): FaceWeights {
  const out = {} as FaceWeights;
  (Object.keys(DNA_POPULATION) as FaceFeature[]).forEach((key, i) => {
    const [mean, sd] = DNA_POPULATION[key];
    const raw = dna[key];
    out[key] = sd >= 0.08 && Number.isFinite(raw) ? clamp((raw - mean) / (2 * sd), -1, 1) : roll(seed, i + 1);
  });
  return out;
}

/** Gaussian bump in skull units (H = 1) around a centre, symmetric in x. */
function bump(ax: number, ay: number, az: number, sx: number, sy: number, sz: number): number {
  return Math.exp(-0.5 * ((ax / sx) * (ax / sx) + (ay / sy) * (ay / sy) + (az / sz) * (az / sz)));
}

/**
 * Adds the DNA feature displacements to one point of the face (head-mesh local space). A pure
 * function of position, so the head and anything built against it (beards, glasses) agree.
 */
const _d = new THREE.Vector3();
function faceDisplace(x: number, y: number, z: number, f: SkullFrame, w: FaceWeights, out: THREE.Vector3): void {
  const H = f.H;
  const ax = Math.abs(x);
  const sx = x >= 0 ? 1 : -1;
  // Landmark anchors in H units, each with its own smooth falloff.
  const jaw = bump((ax - 0.17 * H) / H, (y - (f.chinY + 0.075 * H)) / H, z / H, 0.1, 0.15, 0.28);
  const chin = bump(ax / H, (y - (f.chinY + 0.03 * H)) / H, (z - (f.z1 - 0.17 * f.D)) / H, 0.085, 0.075, 0.26);
  const cheek = bump((ax - 0.205 * H) / H, (y - (f.eyeY - 0.045 * H)) / H, (z - (f.z1 - 0.2 * f.D)) / H, 0.07, 0.1, 0.14);
  const brow = bump((ax - 0.11 * H) / H, (y - f.browY) / H, (z - (f.z1 - 0.115 * f.D)) / H, 0.13, 0.05, 0.13);
  const eye = bump((ax - f.eyeX) / H, (y - f.eyeY) / H, (z - f.eyeZ) / H, 0.085, 0.09, 0.13);
  const noseLen = bump(ax / H, (y - (f.noseBaseY + 0.5 * (f.noseTipY - f.noseBaseY))) / H, (z - (f.z1 - 0.06 * f.D)) / H, 0.07, 0.11, 0.12);
  const noseW = bump((ax - 0.055 * H) / H, (y - f.noseBaseY) / H, (z - (f.z1 - 0.19 * f.D)) / H, 0.045, 0.05, 0.07);
  const bridge = bump(ax / H, (y - (f.eyeY - 0.03 * H)) / H, (z - (f.z1 - 0.15 * f.D)) / H, 0.05, 0.12, 0.1);
  const mouth = bump((ax - 0.1 * H) / H, (y - f.mouthY) / H, (z - (f.z1 - 0.077 * f.D)) / H, 0.045, 0.045, 0.07);
  const lips = bump(ax / H, (y - f.mouthY) / H, (z - (f.z1 - 0.09 * f.D)) / H, 0.14, 0.05, 0.05);

  let dx = 0;
  let dy = 0;
  let dz = 0;
  dx += sx * 0.016 * H * w.jawWidth * jaw;
  dz += 0.026 * H * w.chinProjection * chin;
  dx += sx * 0.01 * H * w.cheekboneProminence * cheek;
  dz += 0.009 * H * w.cheekboneProminence * cheek;
  dy += 0.019 * H * w.browHeight * brow;
  dy += 0.01 * H * w.browTilt * brow * ((ax / H - 0.11) / 0.09);
  dx += sx * 0.013 * H * w.eyeSpacing * eye;
  dy += 0.0065 * H * w.eyeTilt * eye * ((ax - f.eyeX) / (0.05 * H));
  const aperture = w.eyeAperture > 0 ? w.eyeAperture : 0.5 * w.eyeAperture;
  dy += (y > f.eyeY ? 1 : -0.55) * 0.008 * H * aperture * eye;
  const tip = clamp((f.noseBaseY - y) / Math.max(1e-4, f.noseBaseY - f.noseTipY), -0.3, 1);
  dy -= 0.013 * H * w.noseLength * noseLen * tip;
  dz += 0.005 * H * w.noseLength * noseLen * Math.max(0, tip);
  dx += sx * 0.016 * H * w.noseWidth * noseW;
  dz += 0.01 * H * w.noseBridge * bridge;
  dx += sx * 0.011 * H * w.mouthWidth * mouth;
  dz += 0.0065 * H * w.lipFullness * lips;
  dy += (y >= f.mouthY ? 1 : -1) * 0.0035 * H * w.lipFullness * lips;

  out.set(dx, dy, dz);
}

/**
 * Whole-head proportion from `faceAspect` (taller-narrower ↔ shorter-wider). Shared by the hair
 * and head-attached accessories so they keep fitting; fades out at the neck so the head stays
 * welded to the body.
 */
function headProportion(f: SkullFrame, w: FaceWeights, x: number, y: number, z: number, out: THREE.Vector3): void {
  const a = w.faceAspect;
  const g = smoothstep(f.y0 + 0.08 * f.H, f.y0 + 0.4 * f.H, y);
  if (a === 0 || g <= 0) {
    out.set(x, y, z);
    return;
  }
  const tx = f.c.x + (x - f.c.x) * (1 - 0.035 * a);
  const ty = f.c.y + (y - f.c.y) * (1 + 0.03 * a);
  const tz = f.c.z + (z - f.c.z) * (1 - 0.012 * a);
  out.set(x + (tx - x) * g, y + (ty - y) * g, z + (tz - z) * g);
}

/** Lateral shift of the eyeballs from `eyeSpacing`, in metres; applied to the eye bones. */
export function eyeBoneShift(f: SkullFrame, w: FaceWeights): number {
  return 0.013 * f.H * w.eyeSpacing;
}

const _p = new THREE.Vector3();
const _q = new THREE.Vector3();

/** Sculpts a face-bearing mesh in place (feature bumps + whole-head proportion). */
export function sculptFace(positions: Float32Array, f: SkullFrame, w: FaceWeights, count = positions.length / 3): void {
  for (let i = 0; i < count; i++) {
    const o = i * 3;
    const x = positions[o];
    const y = positions[o + 1];
    const z = positions[o + 2];
    faceDisplace(x, y, z, f, w, _d);
    headProportion(f, w, x + _d.x, y + _d.y, z + _d.z, _p);
    positions[o] = _p.x;
    positions[o + 1] = _p.y;
    positions[o + 2] = _p.z;
  }
}

/** Applies only the whole-head proportion (hair, buns, glasses and the like). */
export function applyHeadProportion(positions: Float32Array, f: SkullFrame, w: FaceWeights): void {
  for (let i = 0; i < positions.length; i += 3) {
    headProportion(f, w, positions[i], positions[i + 1], positions[i + 2], _q);
    positions[i] = _q.x;
    positions[i + 1] = _q.y;
    positions[i + 2] = _q.z;
  }
}

// ───────────────────────────── 4. Hair silhouettes ─────────────────────────────

/** Signed "wave" noise in [-1, 1] with roughly 2–3 cm features. */
function lumpNoise(x: number, y: number, z: number): number {
  return Math.sin(21 * x + 1.3) * Math.sin(19 * y + 2.1) * Math.sin(23 * z + 0.7);
}

/** Share of the way down the hanging length, 0 at the nape line and 1 at the original ends. */
function hangT(f: SkullFrame, y: number, drop: number): number {
  return drop > 1e-4 ? clamp((f.napeY - y) / drop, 0, 1) : 0;
}

const ZERO_WEIGHTS: FaceWeights = {
  jawWidth: 0,
  faceAspect: 0,
  chinProjection: 0,
  cheekboneProminence: 0,
  browHeight: 0,
  browTilt: 0,
  eyeSpacing: 0,
  eyeTilt: 0,
  eyeAperture: 0,
  noseLength: 0,
  noseWidth: 0,
  noseBridge: 0,
  mouthWidth: 0,
  lipFullness: 0,
};

/**
 * Replaces `hair`'s geometry with the resident's silhouette. `seed` breaks ties between
 * residents who share a style (wave phase, volume). Returns the extra hair pieces (bun,
 * ponytail) in head-mesh local space for the caller to skin and attach.
 *
 * The five shipped avatar templates carry exactly three base hair shapes: one long layered cut
 * (char_f1/f2/f3, hanging to the chest) and two short cuts (char_m1 spiky quiff, char_m3 swept
 * quiff). Long silhouettes compress the hanging part toward the nape and press it onto the
 * measured head surface, so a lob or crop made from the long cut hugs the neck instead of
 * flaring. Every other silhouette is a radial restyle against the measured skull.
 */
export function styleHair(
  hair: THREE.SkinnedMesh,
  f: SkullFrame,
  style: HairSilhouette,
  seed: number,
): { extras: THREE.BufferGeometry[] } {
  const src = hair.geometry.getAttribute('position') as THREE.BufferAttribute;
  const count = src.count;
  const out = new Float32Array(count * 3);
  let botY = Infinity;
  for (let i = 0; i < count; i++) botY = Math.min(botY, src.getY(i));
  const H = f.H;
  const drop = Math.max(0, f.napeY - botY);
  const isLong = drop > 0.3 * H;
  const standoff = 0.06 * H;
  const phase = roll(seed, 101) * Math.PI;
  const side = roll(seed, 103) >= 0 ? 1 : -1;

  // How much of the hanging length survives each silhouette.
  const LEN: Partial<Record<HairSilhouette, number>> = {
    long_straight: 1,
    long_wavy: 1,
    wavy_lob: 0.42,
    curly_coils: 0.55,
    high_bun: 0.09,
    ponytail: 0.1,
    textured_crop: 0.16,
    side_part: 0.12,
    pompadour: 0.16,
    buzz_fade: 0.1,
    receding_crop: 0.14,
  };
  const len = isLong ? LEN[style] ?? 1 : 1;

  for (let i = 0; i < count; i++) {
    const x0 = src.getX(i);
    const y0 = src.getY(i);
    const z0 = src.getZ(i);
    let x = x0;
    let y = y0;
    let z = z0;

    if (isLong && len < 1 && y < f.napeY) {
      // Compress the hanging part toward the nape and press it onto the head.
      const t = hangT(f, y, drop);
      const s = smoothstep(0, 1, t) * Math.pow(1 - len, 0.6);
      y = f.napeY - drop * len * t;
      const dx = x;
      const dz = z - f.neckZ;
      const rho = Math.hypot(dx, dz);
      const phi = Math.atan2(dx, dz);
      const target = headReach(f, phi, y) + standoff * (1 - 0.4 * s);
      const rho2 = Math.max(rho + (target - rho) * s, target);
      x = rho2 * Math.sin(phi);
      z = f.neckZ + rho2 * Math.cos(phi);
    }

    const t = hangT(f, y, drop);
    const dirX = x - f.c.x;
    const dirY = y - f.c.y;
    const dirZ = z - f.c.z;
    const dist = Math.hypot(dirX, dirY, dirZ);
    const rs = dist > 1e-5 ? skullRadius(f, dirX, dirY, dirZ) : dist;
    const thick = Math.max(0, dist - rs);
    const scalp = smoothstep(f.napeY - 0.1 * H, f.eyeY + 0.02 * H, y);
    const front = smoothstep(f.c.z, f.z1 * 0.6, z);
    const above = smoothstep(f.napeY + 0.1 * H, f.eyeY + 0.15 * H, y);

    switch (style) {
      case 'long_wavy':
      case 'wavy_lob': {
        // A travelling wave that grows toward the ends; a short base is lengthened to the jaw.
        if (!isLong) {
          const ext = smoothstep(f.eyeY, f.eyeY - 0.25 * H, y) * (style === 'wavy_lob' ? 0.2 * H : 0.04 * H);
          if (ext > 0) {
            y -= ext;
            const dx = x;
            const dz = z - f.neckZ;
            const rho = Math.hypot(dx, dz);
            const need = headReach(f, Math.atan2(dx, dz), y) + standoff * 0.8;
            if (rho < need) {
              const kk = need / Math.max(rho, 1e-4);
              x = dx * kk;
              z = f.neckZ + dz * kk;
            }
          }
        }
        const amp = (style === 'long_wavy' ? 0.014 : 0.011) * H * (0.8 + 0.4 * (roll(seed, 7) + 1) / 2);
        const wave = Math.sin((y * Math.PI * 2) / (0.09 * (H / 0.311)) + Math.atan2(x, z - f.neckZ) * 2 + phase);
        const wgt = isLong ? t : smoothstep(f.eyeY + 0.05 * H, f.napeY, y);
        x += amp * wave * wgt;
        z += amp * 0.6 * Math.cos((y * Math.PI * 2) / (0.11 * (H / 0.311)) + phase) * wgt;
        break;
      }
      case 'curly_coils': {
        // Expanded, lumpy shell on the scalp; the length spreads sideways instead of forward.
        const grow = thick * 0.6 * scalp + (0.014 * H + 0.013 * H * lumpNoise(x, y, z)) * scalp;
        if (dist > 1e-5) {
          const k2 = (dist + grow) / dist;
          x = f.c.x + dirX * k2;
          y = f.c.y + dirY * k2;
          z = f.c.z + dirZ * k2;
        }
        const spread = (isLong ? 0.28 : 0.12) * t;
        x *= 1 + spread;
        if (z < f.neckZ) z -= 0.03 * H * spread * 4;
        break;
      }
      case 'high_bun':
      case 'ponytail': {
        // Pulled back: the scalp hair is drawn tight to the skull; the volume moves to the knot.
        if (dist > 1e-5 && thick > 0) {
          const k2 = (rs + thick * 0.42) / dist;
          x = f.c.x + dirX * k2;
          y = f.c.y + dirY * k2;
          z = f.c.z + dirZ * k2;
        }
        break;
      }
      case 'buzz_fade': {
        if (dist > 1e-5) {
          // ~4.5 mm on top, skin-faded to ~2.5 mm below the ears. The base quiff's front
          // fringe hangs to the brow, so any high-thickness vert above the brow is pulled
          // onto the skull as well.
          const fade = smoothstep(0.2 * H, -0.15 * H, y - f.eyeY);
          const fringe = thick > 0.008 * H && y > f.browY - 0.08 * H && z > f.eyeZ - 0.05 * H;
          const k2 = (rs + 0.0045 + 0.002 * fade) / dist;
          if (fringe) {
            const t2 = f.browY + 0.06 * H;
            const b = ((clamp(Math.atan2(y - f.c.y, Math.hypot(x - f.c.x, z - f.c.z)) * (180 / Math.PI), SKULL_EL0, SKULL_EL1 - 1e-6) - SKULL_EL0) / (SKULL_EL1 - SKULL_EL0)) * (f.skull.nb - 1);
            void b; void t2;
          }
          x = f.c.x + dirX * k2;
          y = f.c.y + dirY * k2;
          z = f.c.z + dirZ * k2;
        }
        break;
      }
      case 'pompadour': {
        y += 0.075 * H * front * above * (0.75 + 0.5 * (roll(seed, 11) + 1) / 2);
        break;
      }
      case 'receding_crop': {
        const sink = front * smoothstep(f.browY + 0.02 * H, f.y1, y);
        y -= 0.05 * H * sink;
        z -= 0.03 * H * sink;
        break;
      }
      case 'side_part': {
        x += side * 0.02 * H * smoothstep(f.eyeY + 0.05 * H, f.y1, y);
        break;
      }
      case 'textured_crop': {
        if (dist > 1e-5 && thick > 0) {
          const k2 = (rs + thick * 0.86) / dist;
          x = f.c.x + dirX * k2;
          y = f.c.y + dirY * k2;
          z = f.c.z + dirZ * k2;
        }
        break;
      }
      default:
        break;
    }

    out[i * 3] = x;
    out[i * 3 + 1] = y;
    out[i * 3 + 2] = z;
  }
  applyHeadProportion(out, f, ZERO_WEIGHTS);
  const geo = hair.geometry.clone();
  (geo.getAttribute('position') as THREE.BufferAttribute).copyArray(out);
  (geo.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
  geo.computeVertexNormals();
  hair.geometry = geo;

  const extras: THREE.BufferGeometry[] = [];
  if (style === 'high_bun' || style === 'ponytail') {
    // Knot anchored on the back-upper skull, toward -Z (behind the head).
    const el = ((style === 'high_bun' ? 58 : 22) * Math.PI) / 180;
    const dir = new THREE.Vector3(0, Math.sin(el), -Math.cos(el));
    const rootDist = skullRadius(f, dir.x, dir.y, dir.z) + (style === 'high_bun' ? 0.01 * H : 0.012 * H);
    const root = new THREE.Vector3(f.c.x, f.c.y, f.c.z).addScaledVector(dir, rootDist);
    if (style === 'high_bun') {
      const rb = 0.15 * H * (0.9 + 0.3 * (roll(seed, 13) + 1) / 2);
      const center = root.clone().addScaledVector(dir, rb * 0.55);
      const bun = new THREE.SphereGeometry(rb, 20, 14);
      bun.scale(1, 0.86, 1);
      bun.translate(center.x, center.y, center.z);
      extras.push(bun);
    } else {
      const pts = [
        root,
        root.clone().add(new THREE.Vector3(0, 0.012, -0.045)),
        root.clone().add(new THREE.Vector3(0, -0.085, -0.078)),
        root.clone().add(new THREE.Vector3(0, -0.175, -0.07)),
        root.clone().add(new THREE.Vector3(0, -0.255, -0.05)),
      ];
      extras.push(taperedTube(pts, [0.013, 0.021, 0.024, 0.017, 0.004], 12, 14));
      const tie = new THREE.TorusGeometry(0.0155, 0.0052, 8, 18);
      tie.rotateX(Math.PI / 2 - 0.35);
      tie.translate(root.x, root.y + 0.004, root.z - 0.012);
      extras.push(tie);
    }
    for (const e of extras) {
      const p = e.getAttribute('position') as THREE.BufferAttribute;
      const arr = new Float32Array(p.array as Float32Array);
      applyHeadProportion(arr, f, ZERO_WEIGHTS);
      p.copyArray(arr);
      p.needsUpdate = true;
    }
  }
  return { extras };
}

/** Smooth tube through `points` with a radius per point (rings perpendicular to the path). */
function taperedTube(points: THREE.Vector3[], radii: number[], radial: number, rings: number): THREE.BufferGeometry {
  const curve = new THREE.CatmullRomCurve3(points);
  const frames = curve.computeFrenetFrames(rings, false);
  const pos: number[] = [];
  const nrm: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];
  for (let i = 0; i <= rings; i++) {
    const u = i / rings;
    const p = curve.getPointAt(u);
    const fi = Math.min(rings - 1, Math.floor(u * (rings - 1)));
    const ft = u * (rings - 1) - fi;
    const n = frames.normals[fi].clone().lerp(frames.normals[Math.min(rings - 1, fi + 1)], ft).normalize();
    const b = frames.binormals[fi].clone().lerp(frames.binormals[Math.min(rings - 1, fi + 1)], ft).normalize();
    const rpos = u * (radii.length - 1);
    const ri = Math.min(radii.length - 2, Math.floor(rpos));
    const radius = radii[ri] + (radii[ri + 1] - radii[ri]) * (rpos - ri);
    for (let j = 0; j <= radial; j++) {
      const a = (j / radial) * Math.PI * 2;
      const nx = Math.cos(a) * n.x + Math.sin(a) * b.x;
      const ny = Math.cos(a) * n.y + Math.sin(a) * b.y;
      const nz = Math.cos(a) * n.z + Math.sin(a) * b.z;
      pos.push(p.x + nx * radius, p.y + ny * radius, p.z + nz * radius);
      nrm.push(nx, ny, nz);
      uv.push(j / radial, u);
    }
  }
  const stride = radial + 1;
  for (let i = 0; i < rings; i++) {
    for (let j = 0; j < radial; j++) {
      const a = i * stride + j;
      const b = a + stride;
      idx.push(a, b, a + 1, b, b + 1, a + 1);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  return g;
}

// ───────────────────────────── 5. Facial hair, glasses, earrings ─────────────────────────────

/** Upper beard boundary at lateral offset `ax` (the cheek line), in head-mesh local space. */
function beardTopY(f: SkullFrame, ax: number): number {
  const H = f.H;
  if (ax < 0.055 * H) return f.noseBaseY + 0.01 * H;
  if (ax < 0.075 * H) {
    const t = (ax - 0.055 * H) / (0.02 * H);
    return (f.noseBaseY + 0.01 * H) * (1 - t) + (f.mouthY + 0.045 * H) * t;
  }
  const t = clamp((ax - 0.075 * H) / Math.max(1e-4, f.earX - 0.075 * H), 0, 1);
  return f.mouthY + 0.045 * H - t * (f.mouthY + 0.045 * H - (f.chinY + 0.02 * H));
}

/** Snap offset (metres) and region test for each facial-hair kind. */
const BEARD_STYLE: Record<Exclude<FacialHairKind, 'none'>, { lift: number; region: (f: SkullFrame, ax: number, y: number, z: number) => boolean }> = {
  stubble: {
    lift: 0.0011,
    region: (f, ax, y, z) => y < beardTopY(f, ax) - 0.012 * f.H && z > f.neckZ,
  },
  boxed_beard: {
    lift: 0.0032,
    region: (f, ax, y, z) => y < beardTopY(f, ax) && z > f.neckZ,
  },
  full_beard: {
    lift: 0.0038,
    region: (f, ax, y, z) => y < beardTopY(f, ax) + 0.02 * f.H && z > f.neckZ - 0.02 * f.H,
  },
  goatee: {
    lift: 0.0026,
    region: (f, ax, y) => y < f.mouthY + 0.012 * f.H && (ax < 0.055 * f.H || (y < f.chinY + 0.06 * f.H && ax < 0.095 * f.H)),
  },
  mustache: {
    lift: 0.0021,
    region: (f, ax, y, z) => y > f.mouthY + 0.014 * f.H && y < f.noseBaseY + 0.006 * f.H && ax < 0.038 * f.H && z > f.z1 - 0.25 * f.D,
  },
};

/**
 * Bind-pose transform that re-seats a beard mesh (from any avatar template) into the target
 * head mesh's local space. Uses skeleton bind matrices, so it is valid no matter how the rigs
 * are posed when the look is applied.
 */
function beardMatrix(targetHead: THREE.SkinnedMesh, sourceMesh: THREE.SkinnedMesh): THREE.Matrix4 {
  const M = new THREE.Matrix4().copy(targetHead.bindMatrix).invert();
  const headRe = /(^|[^a-z])head([^a-z]|$)/i;
  const ti = targetHead.skeleton.bones.findIndex((b) => headRe.test(b.name));
  const si = sourceMesh.skeleton.bones.findIndex((b) => headRe.test(b.name));
  if (ti >= 0 && targetHead.skeleton.boneInverses[ti]) {
    M.multiply(new THREE.Matrix4().copy(targetHead.skeleton.boneInverses[ti]).invert());
  }
  if (si >= 0 && sourceMesh.skeleton.boneInverses[si]) {
    M.multiply(sourceMesh.skeleton.boneInverses[si]);
  }
  M.multiply(sourceMesh.bindMatrix);
  return M;
}

/** Uniform grid over the candidate skin vertices for nearest-point queries. */
class PointGrid {
  private cells = new Map<number, number[]>();
  constructor(
    readonly pts: Float32Array,
    readonly nrm: Float32Array,
    private idx: number[],
    private cell = 0.01,
  ) {
    for (let k = 0; k < idx.length; k++) {
      const i = idx[k];
      const key = this.key(pts[i * 3], pts[i * 3 + 1], pts[i * 3 + 2]);
      const list = this.cells.get(key);
      if (list) list.push(i);
      else this.cells.set(key, [i]);
    }
  }
  private key(x: number, y: number, z: number): number {
    const q = 4096;
    const cx = Math.floor(x / this.cell);
    const cy = Math.floor(y / this.cell);
    const cz = Math.floor(z / this.cell);
    return ((cx & 1023) * q + (cy & 1023)) * q + (cz & 1023);
  }
  /** Nearest candidate within ~2 cells, or -1. */
  nearest(x: number, y: number, z: number, out: { d2: number; i: number }): void {
    const cx = Math.floor(x / this.cell);
    const cy = Math.floor(y / this.cell);
    const cz = Math.floor(z / this.cell);
    out.d2 = Infinity;
    out.i = -1;
    for (let dz = -2; dz <= 2; dz++) {
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const list = this.cells.get(this.key((cx + dx) * this.cell, (cy + dy) * this.cell, (cz + dz) * this.cell));
          if (!list) continue;
          for (const i of list) {
            const ex = this.pts[i * 3] - x;
            const ey = this.pts[i * 3 + 1] - y;
            const ez = this.pts[i * 3 + 2] - z;
            const d2 = ex * ex + ey * ey + ez * ez;
            if (d2 < out.d2) {
              out.d2 = d2;
              out.i = i;
            }
          }
        }
      }
    }
  }
}

export type BeardSource = { mesh: THREE.SkinnedMesh; root: THREE.Object3D };
export type BeardTarget = { head: THREE.SkinnedMesh; root: THREE.Object3D; own: BeardSource | null; donor: BeardSource | null };

/**
 * Builds the resident's facial hair from the two shipped beard meshes (a boxed beard on
 * char_m1, a full beard on char_m3). Either donor can dress any male body: the beard is
 * re-seated on the target face by projecting it onto the nearest sculpted skin, which is also
 * how a stubble shadow is made from a full beard. Mustache and goatee are region cuts.
 *
 * Returns null for 'none' or when no beard mesh is available on this body or as a donor.
 */
export function buildBeard(kind: FacialHairKind, target: BeardTarget, f: SkullFrame): THREE.BufferGeometry | null {
  if (kind === 'none') return null;
  let source = target.own;
  if (target.donor && (kind === 'full_beard' || !target.own || kind === 'boxed_beard')) {
    // Prefer the fuller donor beard; it shapes down into every shorter style.
    source = target.donor;
  }
  if (!source) return null;
  const style = BEARD_STYLE[kind];

  const srcGeo = source.mesh.geometry;
  const srcPos = srcGeo.getAttribute('position') as THREE.BufferAttribute;
  const count = srcPos.count;
  const M = beardMatrix(target.head, source.mesh);
  const v = new THREE.Vector3();

  // Candidate skin vertices on the sculpted target head: chin to upper lip, outward-facing.
  const headGeo = target.head.geometry;
  const hp = headGeo.getAttribute('position') as THREE.BufferAttribute;
  const hn = headGeo.getAttribute('normal') as THREE.BufferAttribute | undefined;
  const candIdx: number[] = [];
  for (let i = 0; i < hp.count; i++) {
    const y = hp.getY(i);
    if (y < f.chinY - 0.03 * f.H || y > f.noseBaseY + 0.06 * f.H || hp.getZ(i) < -0.01) continue;
    if (hn && hn.getZ(i) < -0.1) continue;
    if (hn && hn.getX(i) * hp.getX(i) < 0) continue; // normals crossing the midline
    candIdx.push(i);
  }
  if (!candIdx.length) return null;
  const grid = new PointGrid(hp.array as Float32Array, (hn?.array as Float32Array) ?? new Float32Array(0), candIdx);

  const out = new Float32Array(count * 3);
  const hit = { d2: 0, i: -1 };
  for (let i = 0; i < count; i++) {
    v.set(srcPos.getX(i), srcPos.getY(i), srcPos.getZ(i)).applyMatrix4(M);
    const ax = Math.abs(v.x);
    const inRegion = style.region(f, ax, v.y, v.z);
    grid.nearest(v.x, v.y, v.z, hit);
    if (hit.i >= 0) {
      const nx = grid.nrm[hit.i * 3];
      const ny = grid.nrm[hit.i * 3 + 1];
      const nz = grid.nrm[hit.i * 3 + 2];
      // Far from the face (neck vert of a long beard): bury instead of dragging it onto the jaw.
      const far = hit.d2 > Math.pow(0.05 * f.H, 2);
      const lift = inRegion && !far ? style.lift : -0.0025; // buried inside the head when cut away
      v.set(
        grid.pts[hit.i * 3] + nx * lift,
        grid.pts[hit.i * 3 + 1] + ny * lift,
        grid.pts[hit.i * 3 + 2] + nz * lift,
      );
    }
    out[i * 3] = v.x;
    out[i * 3 + 1] = v.y;
    out[i * 3 + 2] = v.z;
  }

  const geo = srcGeo.clone();
  (geo.getAttribute('position') as THREE.BufferAttribute).copyArray(out);
  geo.computeVertexNormals();
  geo.computeBoundingSphere();
  return geo;
}

/** Remaps a donor geometry's joint indices into the target skeleton's joint order. */
export function remapJoints(geo: THREE.BufferGeometry, donorSkeleton: THREE.Skeleton, targetSkeleton: THREE.Skeleton): void {
  const donorNames = donorSkeleton.bones.map((b) => b.name);
  const targetByName = new Map<string, number>();
  targetSkeleton.bones.forEach((b, i) => targetByName.set(b.name, i));
  const j = geo.getAttribute('skinIndex') as THREE.BufferAttribute | undefined;
  if (!j) return;
  const headIdx = targetByName.get('Head') ?? 0;
  const arr = j.array as Float32Array;
  for (let i = 0; i < j.count; i++) {
    for (let k = 0; k < 4; k++) {
      const name = donorNames[arr[i * 4 + k]] ?? 'Head';
      arr[i * 4 + k] = targetByName.get(name) ?? headIdx;
    }
  }
  j.needsUpdate = true;
}

export type GlassesSpec = { rim: string; metal: number; rough: number; R: number; tube: number; squash: number; doubleBridge: boolean };

export const GLASSES_SPECS: Record<Exclude<GlassesKind, 'none'>, GlassesSpec> = {
  wire_round: { rim: '#2a2d33', metal: 0.85, rough: 0.35, R: 0.026, tube: 0.0015, squash: 1, doubleBridge: false },
  rectangular: { rim: '#1f2124', metal: 0.4, rough: 0.4, R: 0.027, tube: 0.0022, squash: 0.74, doubleBridge: false },
  horn_rim: { rim: '#3a2a1c', metal: 0.05, rough: 0.45, R: 0.0285, tube: 0.0035, squash: 0.92, doubleBridge: false },
  aviator: { rim: '#8a8f96', metal: 0.85, rough: 0.3, R: 0.03, tube: 0.0018, squash: 1.06, doubleBridge: true },
};

/**
 * Builds glasses in head-mesh local space: a rim ring per eye, a bridge, and temples running
 * back to the measured ears. Sizes are fractions of the head height H.
 */
export type GlassesPart = { geo: THREE.BufferGeometry; lens: boolean };

export function buildGlasses(kind: GlassesKind, f: SkullFrame): GlassesPart[] {
  if (kind === 'none') return [];
  const H = f.H;
  const s = GLASSES_SPECS[kind];
  const R = s.R * H;
  const parts: GlassesPart[] = [];
  const rimMat = { metalness: s.metal, roughness: s.rough };
  void rimMat;
  for (const side of [-1, 1]) {
    const ring = new THREE.TorusGeometry(R, s.tube * H, 8, 28);
    ring.scale(1, s.squash, 1);
    ring.translate(side * f.eyeX, f.eyeY, f.eyeZ);
    parts.push({ geo: ring, lens: false });
    const lens = new THREE.CircleGeometry(R * 0.94, 20);
    lens.scale(1, s.squash, 1);
    lens.translate(side * f.eyeX, f.eyeY, f.eyeZ + 0.0006 * H);
    parts.push({ geo: lens, lens: true });
    // Temple arm: from the outer rim back to the top of the ear (eye-height anchored; the raw
    // ear mean can sit low when the widest-vertex set includes jaw corners).
    const armY = f.eyeY - 0.02 * H;
    const arm = taperedTube(
      [
        new THREE.Vector3(side * (f.eyeX + R * 0.96), f.eyeY, f.eyeZ),
        new THREE.Vector3(side * (f.earX - 0.01 * H), f.eyeY, (f.eyeZ + f.earZ) / 2),
        new THREE.Vector3(side * (f.earX - 0.002 * H), armY, f.earZ - 0.004 * H),
      ],
      [s.tube * H * 0.8, s.tube * H * 0.8, s.tube * H * 0.8],
      6,
      8,
    );
    parts.push({ geo: arm, lens: false });
  }
  // Bridge between the inner rims.
  const innerX = f.eyeX - R * 0.9;
  const bridge = taperedTube(
    [
      new THREE.Vector3(-innerX, f.eyeY + 0.004 * H, f.eyeZ + 0.002 * H),
      new THREE.Vector3(0, f.eyeY + 0.007 * H, f.eyeZ + 0.003 * H),
      new THREE.Vector3(innerX, f.eyeY + 0.004 * H, f.eyeZ + 0.002 * H),
    ],
    [s.tube * H * 0.7, s.tube * H * 0.7, s.tube * H * 0.7],
    6,
    8,
  );
  parts.push({ geo: bridge, lens: false });
  if (s.doubleBridge) {
    const bar = taperedTube(
      [
        new THREE.Vector3(-innerX, f.eyeY + 0.012 * H, f.eyeZ),
        new THREE.Vector3(innerX, f.eyeY + 0.012 * H, f.eyeZ),
      ],
      [s.tube * H * 0.6, s.tube * H * 0.6],
      6,
      6,
    );
    parts.push({ geo: bar, lens: false });
  }
  for (const p of parts) {
    p.geo.computeBoundingSphere();
  }
  return parts;
}

const EARRING_METALS = ['#d4af37', '#c8ccd2', '#d8a07a'] as const;

/** Builds hoop or stud earrings at the measured lobes, in head-mesh local space. */
export function buildEarrings(f: SkullFrame, seed: number): THREE.BufferGeometry[] {
  const H = f.H;
  const studs = seed % 3 === 0;
  const parts: THREE.BufferGeometry[] = [];
  for (const side of [-1, 1]) {
    if (studs) {
      const stud = new THREE.SphereGeometry(0.0016 * H, 8, 6);
      stud.translate(side * (f.earX - 0.001 * H), f.lobeY + 0.001 * H, f.earZ + 0.0045 * H);
      parts.push(stud);
    } else {
      const hoop = new THREE.TorusGeometry(0.0045 * H, 0.0011 * H, 6, 14);
      hoop.rotateY(Math.PI / 2);
      hoop.translate(side * (f.earX - 0.002 * H), f.lobeY - 0.0035 * H, f.earZ + 0.004 * H);
      parts.push(hoop);
    }
  }
  for (const g of parts) g.computeBoundingSphere();
  return parts;
}

// ───────────────────────────── 6. Assembly ─────────────────────────────

const MESH_RE = {
  head: /^wolf3d_head$/i,
  hair: /^wolf3d_hair$/i,
  beard: /^wolf3d_beard$/i,
  body: /^wolf3d_body$/i,
  top: /outfit_top/i,
  bottom: /outfit_bottom/i,
  shoes: /outfit_footwear/i,
  eyes: /^eye(left|right)$/i,
} as const;

export type LookOptions = {
  dna: FaceDNA;
  seed: number;
  role?: string;
  channelColor?: string;
  isPajamas?: boolean;
  /** A root carrying a Wolf3D_Beard mesh from another avatar template (read-only). */
  donorBeard?: BeardSource | null;
  wardrobe?: WardrobePlan;
};

/**
 * Stable key of everything `applyLook` changes. The renderer compares it per frame and only
 * re-applies the look when a resident's identity, outfit or sleep state actually changed.
 */
export function lookKey(opts: LookOptions): string {
  const plan = opts.wardrobe ?? pickWardrobe(opts);
  return [
    opts.seed,
    opts.dna.skinHex,
    opts.dna.hairHex,
    opts.dna.hairSilhouette,
    opts.dna.facialHair,
    opts.dna.glasses,
    opts.dna.earrings ? 1 : 0,
    opts.dna.gender,
    plan.top,
    plan.bottom ?? '-',
    plan.shoes,
    plan.dressCode,
  ].join('|');
}

/** Clones a mesh's material once per actor (flagged), then tints it; shared materials stay shared. */
function tintMat(mesh: THREE.Mesh, hex: string, roughness?: number, metalness?: number): void {
  if (!mesh.material) return;
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  const next = mats.map((raw) => {
    const mat = raw as THREE.MeshStandardMaterial;
    if (!mat) return mat;
    const owned = (mat.userData as { lookOwned?: boolean }).lookOwned === true;
    const m = owned ? mat : mat.clone();
    if (!owned) (m.userData as { lookOwned?: boolean }).lookOwned = true;
    m.color.set(hex);
    if (roughness !== undefined) m.roughness = roughness;
    if (metalness !== undefined) m.metalness = metalness;
    return m;
  });
  mesh.material = (Array.isArray(mesh.material) ? next : next[0]) as THREE.Material;
}

/** Disposes meshes/geometry created by a previous `applyLook` on this root. */
function clearLookPieces(root: THREE.Object3D): void {
  const pieces = (root.userData as { lookPieces?: THREE.Mesh[] }).lookPieces;
  if (!pieces) return;
  for (const m of pieces) {
    m.removeFromParent();
    m.geometry.dispose();
  }
  (root.userData as { lookPieces?: THREE.Mesh[] }).lookPieces = [];
}

function addLookPiece(root: THREE.Object3D, mesh: THREE.Mesh): void {
  const u = root.userData as { lookPieces?: THREE.Mesh[] };
  if (!u.lookPieces) u.lookPieces = [];
  u.lookPieces.push(mesh);
}

/** Skins a head-local-space geometry to the head bone so it follows every head motion. */
function headSkinned(geo: THREE.BufferGeometry, head: THREE.SkinnedMesh): THREE.SkinnedMesh {
  const joints = head.geometry.getAttribute('skinIndex') as THREE.BufferAttribute | undefined;
  let headIdx = 0;
  if (joints) {
    // The most common joint among the upper-half head vertices is the Head bone.
    const bb = head.geometry.boundingBox;
    const yCut = bb ? bb.min.y + 0.3 * (bb.max.y - bb.min.y) : -Infinity;
    const posAttr = head.geometry.getAttribute('position') as THREE.BufferAttribute;
    const tally = new Map<number, number>();
    for (let i = 0; i < joints.count; i++) {
      if (posAttr.getY(i) < yCut) continue;
      const k = joints.array[i * 4];
      tally.set(k, (tally.get(k) ?? 0) + 1);
    }
    let best = -1;
    for (const [k, c] of tally) if (c > (tally.get(best) ?? 0)) best = k;
    if (best >= 0) headIdx = best;
  }
  const n = geo.getAttribute('position').count;
  const skinIndex = new Float32Array(n * 4);
  const skinWeight = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) {
    skinIndex[i * 4] = headIdx;
    skinWeight[i * 4] = 1;
  }
  geo.setAttribute('skinIndex', new THREE.Float32BufferAttribute(skinIndex, 4));
  geo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(skinWeight, 4));
  const sm = new THREE.SkinnedMesh(geo, head.material as THREE.Material);
  sm.bind(head.skeleton, head.bindMatrix);
  sm.frustumCulled = false;
  sm.castShadow = true;
  sm.receiveShadow = true;
  return sm;
}

const BROW_DARKEN = 0.55;

/**
 * Applies one resident's complete look to a cloned avatar body: template-normalised tints, a
 * face sculpted from the resident's DNA, their hair silhouette, facial hair, glasses,
 * earrings and wardrobe. Runs once per pooled actor and whenever `lookKey` changes; safe to
 * call again (it cleans up its own previous additions).
 */
export function applyLook(root: THREE.Object3D, opts: LookOptions): void {
  const dna = opts.dna;
  const plan = opts.wardrobe ?? pickWardrobe(opts);
  const w = effectiveFaceWeights(dna, opts.seed);
  const head = findMesh(root, MESH_RE.head);
  if (!head) return;

  // 1. Clone + sculpt the head against the original (cached) frame.
  const f0 = measureSkullFrame(root, head);
  if (head.geometry.userData.lookOwned !== true) {
    head.geometry = head.geometry.clone();
    head.geometry.userData.lookOwned = true;
  }
  const headGeo = head.geometry;
  const hp = headGeo.getAttribute('position') as THREE.BufferAttribute;
  if (headGeo.userData.sculptSeed !== opts.seed) {
    if (headGeo.userData.originalPositions instanceof Float32Array) {
      hp.array.set(headGeo.userData.originalPositions);
    } else {
      headGeo.userData.originalPositions = hp.array.slice() as Float32Array;
    }
    sculptFace(hp.array as Float32Array, f0, w);
    hp.needsUpdate = true;
    headGeo.computeVertexNormals();
    headGeo.computeBoundingSphere();
    headGeo.userData.sculptSeed = opts.seed;
  }
  const f = measureSkullFrame(root, head);
  clearLookPieces(root);

  // 2. Head skin.
  tintMat(head, dna.skinHex, 0.55, 0);
  const body = findMesh(root, MESH_RE.body);
  if (body) tintMat(body, dna.skinHex, 0.6, 0);

  // 3. Hair silhouette + colour.
  const hair = findMesh(root, MESH_RE.hair);
  if (hair) {
    if (hair.geometry.userData.lookOwned !== true) {
      hair.geometry = hair.geometry.clone();
      hair.geometry.userData.lookOwned = true;
    } else if (hair.geometry.userData.originalPositions instanceof Float32Array) {
      // Restyle always runs against the shipped base shape, never against the previous style.
      (hair.geometry.getAttribute('position') as THREE.BufferAttribute).copyArray(
        hair.geometry.userData.originalPositions,
      );
    }
    if (!(hair.geometry.userData.originalPositions instanceof Float32Array)) {
      hair.geometry.userData.originalPositions = (hair.geometry.getAttribute('position').array as Float32Array).slice();
    }
    const { extras } = styleHair(hair, f, dna.hairSilhouette, opts.seed);
    tintMat(hair, dna.hairHex, 0.75, 0);
    if (extras.length) {
      const hairMat = Array.isArray(hair.material) ? hair.material[0] : hair.material;
      for (const geo of extras) {
        const sm = headSkinned(geo, head);
        sm.material = hairMat.clone();
        (sm.material as THREE.MeshStandardMaterial).userData.lookOwned = true;
        (sm.material as THREE.MeshStandardMaterial).color.set(dna.hairHex);
        (sm.material as THREE.MeshStandardMaterial).roughness = 0.75;
        hair.parent?.add(sm);
        addLookPiece(root, sm);
      }
    }
  }

  // 4. Facial hair: hide the template's own beard meshes, then build the resident's.
  const ownBeards: THREE.SkinnedMesh[] = [];
  root.traverse((obj) => {
    const m = obj as THREE.SkinnedMesh;
    if (m.isMesh && MESH_RE.beard.test(m.name)) ownBeards.push(m);
  });
  for (const b of ownBeards) b.visible = false;
  if (dna.gender === 'm' && dna.facialHair !== 'none') {
    const geo = buildBeard(
      dna.facialHair,
      {
        head,
        root,
        own: ownBeards.length ? { mesh: ownBeards[0], root } : null,
        donor: opts.donorBeard ?? null,
      },
      f,
    );
    if (geo) {
      remapJoints(geo, (opts.donorBeard?.mesh ?? ownBeards[0]).skeleton, head.skeleton);
      const sm = headSkinned(geo, head);
      const mat = new THREE.MeshStandardMaterial({ color: new THREE.Color(dna.hairHex), roughness: 0.85, metalness: 0 });
      (mat.userData as { lookOwned?: boolean }).lookOwned = true;
      mat.color.multiplyScalar(BROW_DARKEN);
      sm.material = mat;
      head.parent?.add(sm);
      addLookPiece(root, sm);
    }
  }

  // 5. Glasses and earrings.
  if (dna.glasses !== 'none') {
    const rimSpec = GLASSES_SPECS[dna.glasses];
    const rimMat = new THREE.MeshStandardMaterial({ color: new THREE.Color(rimSpec.rim), roughness: rimSpec.rough, metalness: rimSpec.metal });
    const lensMat = new THREE.MeshStandardMaterial({ color: new THREE.Color('#cfd8e0'), roughness: 0.05, metalness: 0, transparent: true, opacity: 0.16, side: THREE.DoubleSide });
    (rimMat.userData as { lookOwned?: boolean }).lookOwned = true;
    (lensMat.userData as { lookOwned?: boolean }).lookOwned = true;
    for (const part of buildGlasses(dna.glasses, f)) {
      const sm = headSkinned(part.geo, head);
      sm.material = part.lens ? lensMat : rimMat;
      head.parent?.add(sm);
      addLookPiece(root, sm);
    }
  }
  if (dna.earrings) {
    const metal = EARRING_METALS[Math.abs(opts.seed) % EARRING_METALS.length];
    const mat = new THREE.MeshStandardMaterial({ color: new THREE.Color(metal), roughness: 0.25, metalness: 0.9 });
    (mat.userData as { lookOwned?: boolean }).lookOwned = true;
    for (const geo of buildEarrings(f, opts.seed)) {
      const sm = headSkinned(geo, head);
      sm.material = mat;
      head.parent?.add(sm);
      addLookPiece(root, sm);
    }
  }

  // 6. Wardrobe.
  const top = findMesh(root, MESH_RE.top);
  if (top) tintMat(top, plan.top, 0.85, 0);
  const bottom = findMesh(root, MESH_RE.bottom);
  if (bottom && plan.bottom) tintMat(bottom, plan.bottom, 0.85, 0);
  const shoes = findMesh(root, MESH_RE.shoes);
  if (shoes) tintMat(shoes, plan.shoes, 0.55, 0.05);

  // 7. Eye spacing: shift the eyeballs with the sculpted sockets.
  const shift = eyeBoneShift(f0, w);
  if (Math.abs(shift) > 1e-5) {
    const le = findBone(root, ['lefteye', 'eyeleft']);
    const re = findBone(root, ['righteye', 'eyeright']);
    if (le && re) {
      if (le.userData.basePositionX === undefined) le.userData.basePositionX = le.position.x;
      if (re.userData.basePositionX === undefined) re.userData.basePositionX = re.position.x;
      le.position.x = (le.userData.basePositionX as number) + shift;
      re.position.x = (re.userData.basePositionX as number) - shift;
    }
  }
}
