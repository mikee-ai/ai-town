/**
 * Story RS-122 (Rendering backlog, Epic L4) — seasonal solar clock.
 *
 * Pure, library-free seasonal solar math used by `computeSkyState` (scenes.ts)
 * to drive the dawn/dusk band edges from the calendar instead of the fixed
 * equinox constants. Declination follows the standard approximation
 * `decl = 23.44° · sin(2π(D−81)/365)` and day length comes from
 * `cos(hourAngle) = −tan(lat)·tan(decl)` at the horizon, exactly as the story
 * prescribes. No GL, no DOM, no clock — same inputs ⇒ same outputs.
 *
 * Without season data the callers keep today's behaviour bit-for-bit: the
 * band constants in `computeSkyState` are exactly the offsets this module
 * produces for sunrise 405 / sunset 1080 (see `DEFAULT_SOLAR` in scenes.ts).
 */

import type { Vec3 } from './math';

export type Season = {
  /** Calendar month 1–12 (mid-month representative day). */
  month: number;
  /** Signed latitude in degrees (Carolinas ≈ +31…+36). */
  latDeg: number;
};

/** Mid-month representative day-of-year (non-leap) per month. */
const MONTH_DOY = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334, 365];

/** Mid-month day of year for month 1–12 (clamped). */
export function dayOfYear(month: number): number {
  const m = Math.min(12, Math.max(1, Math.floor(month) || 1));
  return MONTH_DOY[m - 1] + 15;
}

/** Solar declination in degrees for a month (OBQUITY = 23.44°). */
export function declinationDeg(month: number): number {
  const d = dayOfYear(month);
  return 23.44 * Math.sin(((2 * Math.PI) / 365) * (d - 81));
}

/** Half the daylight arc H in minutes: cos H = −tan(lat)·tan(decl). */
export function dayLengthMinutes(latDeg: number, month: number): number {
  const lat = (clamp(latDeg, -89.5, 89.5) * Math.PI) / 180;
  const decl = (declinationDeg(month) * Math.PI) / 180;
  const cosH = -Math.tan(lat) * Math.tan(decl);
  // Beyond the polar circles the horizon cut never fires — clamp to full day
  // or full night instead of NaN (the Carolinas never hit this, but stay pure).
  const h = Math.acos(clamp(cosH, -1, 1)); // [0, π]
  return (h / Math.PI) * 1440;
}

/** Sunrise minute for a latitude + month (solar noon fixed at 12:00). */
export function sunriseMinute(latDeg: number, month: number): number {
  return 720 - dayLengthMinutes(latDeg, month) / 2;
}

/** Sunset minute for a latitude + month (solar noon fixed at 12:00). */
export function sunsetMinute(latDeg: number, month: number): number {
  return 720 + dayLengthMinutes(latDeg, month) / 2;
}

/** Solar elevation angle (degrees) of the noon sun for lat + month. */
export function noonElevationDeg(latDeg: number, month: number): number {
  return 90 - Math.abs(clamp(latDeg, -89.5, 89.5) - declinationDeg(month));
}

/**
 * The sky-model band offsets, expressed relative to sunrise/sunset, chosen so
 * that the fixed defaults (sunrise 405, sunset 1080) reproduce the original
 * constants exactly: dawn [330, 465], dusk [1020, 1170], glow peaks 405/1080,
 * sun arc [350, 1140].
 */
export const BAND_OFFSETS = {
  dawnStart: -75,
  dawnEnd: 60,
  duskStart: -60,
  duskEnd: 90,
  sunStart: -55,
  sunEnd: 60,
} as const;

/** Equinox-fallback stand-ins matching today's constants. */
export const DEFAULT_SUNRISE = 405;
export const DEFAULT_SUNSET = 1080;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Unit sun direction for a minute of day, from a sunrise/sunset pair. */
export function sunDirFor(minOfDay: number, sunrise: number, sunset: number): Vec3 {
  const t = clamp(
    (minOfDay - (sunrise + BAND_OFFSETS.sunStart)) /
      (sunset + BAND_OFFSETS.sunEnd - (sunrise + BAND_OFFSETS.sunStart)),
    0,
    1,
  );
  const angle = t * Math.PI;
  return [
    Math.cos(angle) * 0.82,
    Math.max(0.08, Math.sin(angle) * 0.86),
    -0.55,
  ];
}
