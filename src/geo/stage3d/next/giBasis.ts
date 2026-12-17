/**
 * Pure 4-channel relightable GI basis weights for Option A hybrid rendering.
 * Maps continuous 24-hour sun direction + daylight + dusk + indoor roomLighting
 * to non-negative weights (wSky, wEast, wNoon, wWest, wEmissive) with zero
 * bucket-crossing pop (fixes defect D-R1).
 */

export type GiBasisWeights = {
  wSky: number;
  wEast: number;
  wNoon: number;
  wWest: number;
  wEmissive: number;
};

export function computeGiBasisWeights(opts: {
  daylight: number;
  dusk: number;
  sunDir: readonly [number, number, number];
  isOutdoor: boolean;
  roomLighting?: 'normal' | 'bedside' | 'lights_out';
}): GiBasisWeights {
  const dl = Math.max(0, Math.min(1, opts.daylight));
  const dusk = Math.max(0, Math.min(1, opts.dusk));
  const [sx, sy] = opts.sunDir;

  const wSky = 0.14 + 0.86 * dl;
  const wEast = Math.max(0, sx) * Math.max(0.15, sy + 0.25) * dl;
  const wNoon = Math.max(0, sy) * dl;
  const wWest = Math.max(0, -sx) * (0.45 * dl + 0.55 * dusk);

  let wEmissive = Math.max(0, Math.min(1, 1.0 - dl * 1.15));
  if (!opts.isOutdoor) {
    if (opts.roomLighting === 'lights_out') wEmissive = 0.18;
    else if (opts.roomLighting === 'bedside') wEmissive = 0.55;
    else wEmissive = Math.max(0.45, wEmissive);
  }

  return { wSky, wEast, wNoon, wWest, wEmissive };
}
