/**
 * AI Town · Carolinas — weather-weighted wardrobe & motion decisions (Story A6).
 *
 * Pure, deterministic helpers so the canvas renderer stays a renderer and the
 * thresholds stay unit-testable. Everything degrades safely when weather is null.
 */

export type Wardrobe = {
  /** Below 45°F: darker coat tint + scarf wrap with a fluttering tail. */
  coat: boolean;
  /** Kept for readability at call sites — coat covers rain and cold snaps alike. */
  scarf: boolean;
  /** Above 88°F: sweat sheen droplet on the temple. */
  sweat: boolean;
  /** Above 88°F + idle pose: oscillating hand fan. */
  fan: boolean;
  /** Above 18 mph: leaning walk cycle. */
  lean: number;
  /** Trees/grass sway multiplier for the outdoor ground layer. */
  swayMultiplier: number;
  /** Trees/grass sway frequency for the outdoor ground layer. */
  swayFrequency: number;
};

export function wardrobeFor(tempF?: number, windMph?: number, isRaining = false): Wardrobe {
  const cold = tempF !== undefined && tempF < 45;
  const hot = tempF !== undefined && tempF > 88;
  const wind = windMph ?? 0;
  const windy = wind > 18;
  // Lean grows with wind past the 18 mph threshold, capped so the sprite never tips over.
  const lean = windy ? Math.min(0.15, 0.07 + (wind - 18) * 0.006) : 0;

  return {
    coat: isRaining || cold,
    scarf: cold,
    sweat: hot,
    fan: hot,
    lean,
    swayMultiplier: windy ? 1.85 : 1,
    swayFrequency: windy ? 2.6 : 1.4,
  };
}

/**
 * Curated GTA-grade physical textile & leather swatches.
 * Every dark dye maintains sRGB channel luminance >= 0.16 so characters never crush
 * into featureless pitch-black silhouettes under outdoor shadows or evening lighting.
 */
export const GTA_STREET_SWATCHES = {
  charcoal: '#2a2f38',
  indigoDenim: '#243246',
  washedIndigo: '#435d7d',
  espressoLeather: '#3b2a22',
  cognacLeather: '#6f4a30',
  oliveDrab: '#354232',
  sageTwill: '#52644d',
  slate: '#36404c',
  heatherSlate: '#6f7987',
  camel: '#9c7853',
  warmKhaki: '#a8967a',
  heatherGrey: '#8c929a',
  burgundy: '#5c2830',
  terracotta: '#7c4537',
  cream: '#dfd8cc',
  offWhite: '#eae4d8',
  chambray: '#4a6480',
} as const;

export const GTA_CONTRAST_TROUSERS: readonly string[] = [
  GTA_STREET_SWATCHES.washedIndigo,
  GTA_STREET_SWATCHES.camel,
  GTA_STREET_SWATCHES.heatherSlate,
  GTA_STREET_SWATCHES.sageTwill,
  GTA_STREET_SWATCHES.warmKhaki,
  GTA_STREET_SWATCHES.heatherGrey,
];

const INNER_TEE_POOL: readonly string[] = [
  GTA_STREET_SWATCHES.cream,
  GTA_STREET_SWATCHES.offWhite,
  GTA_STREET_SWATCHES.heatherGrey,
  GTA_STREET_SWATCHES.charcoal,
  GTA_STREET_SWATCHES.chambray,
  GTA_STREET_SWATCHES.burgundy,
];

function parseHexRgb01(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return [0.24, 0.28, 0.34];
  const n = parseInt(m[1], 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

function formatHexRgb01(r: number, g: number, b: number): string {
  const toByte = (v: number) => Math.max(0, Math.min(255, Math.round(v * 255)));
  return (
    '#' +
    ((1 << 24) | (toByte(r) << 16) | (toByte(g) << 8) | toByte(b)).toString(16).slice(1)
  );
}

/** Perceptual sRGB luma in [0..1] for textile reflectance & top/bottom contrast checks. */
export function srgbGarmentLuminance(hex: string): number {
  const [r, g, b] = parseHexRgb01(hex);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * Physical cloth reflectance floor: lifts crushed near-black garment hexes (such as
 * `#0e1014` or `#14161b`) so sRGB luminance clears `minLuma` (>= 0.16) while preserving
 * natural dye hue/undertone (rich charcoal, deep indigo, espresso, olive, slate).
 */
export function liftGarmentHex(hex: string, minLuma = 0.18): string {
  const floorLuma = Math.max(0.16, minLuma);
  let [r, g, b] = parseHexRgb01(hex);
  const spread = Math.max(r, g, b) - Math.min(r, g, b);
  const luma0 = 0.2126 * r + 0.7152 * g + 0.0722 * b;

  // Give crushed achromatic blacks a rich charcoal-slate undertone (#2a2f38) instead of dead grey
  if (luma0 < floorLuma && spread < 0.045) {
    const t = Math.min(1, (floorLuma - luma0) / Math.max(floorLuma, 0.01));
    r = r * (1 - t * 0.75) + 0.168 * (t * 0.75);
    g = g * (1 - t * 0.75) + 0.186 * (t * 0.75);
    b = b * (1 - t * 0.75) + 0.220 * (t * 0.75);
  }

  // Lift per-channel shadow floor so no single channel crushes to zero in ambient shadow
  r = Math.max(0.134, r);
  g = Math.max(0.134, g);
  b = Math.max(0.134, b);

  const luma1 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  if (luma1 < floorLuma) {
    const add = floorLuma - luma1;
    r = Math.min(1, r + add * 0.96);
    g = Math.min(1, g + add * 1.0);
    b = Math.min(1, b + add * 1.06);
  }
  return formatHexRgb01(r, g, b);
}

/**
 * Prevents dark-top + dark-trouser silhouette merging: whenever top and bottom sRGB
 * luminances are both < 0.27 and within 0.07 of each other (or both < 0.22), shifts
 * trousers deterministically to washed indigo denim, warm camel/khaki chino, heather
 * slate, or sage/olive twill.
 */
export function ensureTopBottomContrast(topHex: string, pantsHex: string, seed: number): string {
  const safeTop = liftGarmentHex(topHex);
  const safePants = liftGarmentHex(pantsHex);
  const topL = srgbGarmentLuminance(safeTop);
  const botL = srgbGarmentLuminance(safePants);
  if ((topL < 0.27 && botL < 0.27 && Math.abs(topL - botL) < 0.07) || (topL < 0.22 && botL < 0.22)) {
    const idx = ((seed >>> 0) % GTA_CONTRAST_TROUSERS.length + GTA_CONTRAST_TROUSERS.length) % GTA_CONTRAST_TROUSERS.length;
    return GTA_CONTRAST_TROUSERS[idx];
  }
  return safePants;
}

/** Picks a crisp inner crew-neck tee / Henley / oxford tone that visibly contrasts against `outerHex`. */
export function pickContrastingInnerShirt(outerHex: string, seed: number): string {
  const outerL = srgbGarmentLuminance(liftGarmentHex(outerHex));
  const baseIdx = (seed >>> 0) % INNER_TEE_POOL.length;
  for (let k = 0; k < INNER_TEE_POOL.length; k++) {
    const cand = INNER_TEE_POOL[(baseIdx + k) % INNER_TEE_POOL.length];
    const candL = srgbGarmentLuminance(cand);
    if (Math.abs(candL - outerL) >= 0.14) return cand;
  }
  return outerL < 0.42 ? GTA_STREET_SWATCHES.cream : GTA_STREET_SWATCHES.charcoal;
}
