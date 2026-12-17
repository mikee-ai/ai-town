/**
 * AI Town · Carolinas — Environment, Circadian Curtains, Venue Hours,
 * Night Lamps, Neighbor Window Glow, Seasonal Solar, Fog, Night Garnish &
 * Unified Environment Snapshot (Stories EC1, EN1, EN2, EN4, EW1, EH2, EH3,
 * EH4, CL1, RS-103/K1, RS-111/K3, RS-122).
 *
 * Pure, deterministic, zero-dependency environmental rules shared between
 * `scenes.ts`, `venueCloner.ts`, `renderer.ts`, `SimsStage.tsx`,
 * `TvChannelView.tsx`, `ChannelGuide.tsx`, and `ambient.ts`.
 */

import {
  mixHex,
  roomPaletteFor,
  sceneryFor,
  type RoomPalette,
  type SceneryFamily,
  type TownScenery,
} from './scenery';
import { clamp, hash32, hashFloat, smoothstep, type Vec3 } from './stage3d/math';
import {
  BAND_OFFSETS,
  DEFAULT_SUNRISE,
  DEFAULT_SUNSET,
  dayLengthMinutes,
  dayOfYear,
  declinationDeg,
  noonElevationDeg,
  sunDirFor,
  sunriseMinute,
  sunsetMinute,
  type Season,
} from './stage3d/solar';

export type { RoomPalette, SceneryFamily, Season, TownScenery };

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function wrapMinute(minOfDay: number, fallback = 720): number {
  const raw = Number.isFinite(minOfDay) ? minOfDay : fallback;
  return ((raw % 1440) + 1440) % 1440;
}

/** Deterministic 32-bit FNV-1a + Murmur-style avalanche over a string. */
export function hashString32(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return hash32(h);
}

/** Half-open circular interval membership [start, end) on [0..1440). */
function inCircularWindow(m: number, start: number, end: number): boolean {
  const s = ((start % 1440) + 1440) % 1440;
  const e = ((end % 1440) + 1440) % 1440;
  if (s === e) return false;
  if (s < e) return m >= s && m < e;
  return m >= s || m < e;
}

function formatClockMinute(minute: number): string {
  const m = ((Math.round(minute) % 1440) + 1440) % 1440;
  const h24 = Math.floor(m / 60);
  const mm = m % 60;
  const suffix = h24 < 12 ? 'AM' : 'PM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${String(mm).padStart(2, '0')} ${suffix}`;
}

/* ------------------------------------------------------------------ */
/* EN2: Circadian & Venue-Hours Curtain State                          */
/* ------------------------------------------------------------------ */

export type CurtainState = 'open' | 'ajar' | 'closed';

/**
 * EN2: Deterministic curtain state per indoor location.
 * - Homes: 85% `closed` / 15% `ajar` when sleeping or in bedtime prep; `open` when awake.
 * - Venues: `open` during operating hours; when closed, `closed` except `bar` which stays `ajar` after hours.
 * - Outdoor scenes (`park`, `street`, `attraction`): always `open`.
 */
export function curtainStateFor(opts: {
  kind: string;
  residentIdx: number;
  minOfDay: number;
  sleeping?: boolean;
  bedtimePrep?: boolean;
  venueOpen?: boolean;
}): CurtainState {
  const kind = (opts.kind || 'home').toLowerCase().trim();
  if (kind === 'park' || kind === 'street' || kind === 'attraction') {
    return 'open';
  }
  if (kind === 'home') {
    if (opts.sleeping || opts.bedtimePrep) {
      // Exact 3/20 (15%) ajar and 17/20 (85%) closed over any 20 consecutive resident indices.
      const idx = Math.abs(Math.trunc(opts.residentIdx || 0));
      const bucket = (idx * 7 + 5) % 20;
      return bucket < 3 ? 'ajar' : 'closed';
    }
    return 'open';
  }

  const isOpen = opts.venueOpen ?? venueOpenAt(kind, opts.minOfDay);
  if (isOpen) return 'open';
  return kind === 'bar' ? 'ajar' : 'closed';
}

/* ------------------------------------------------------------------ */
/* EN4: Venue Operating Hours & Lighting Regime                        */
/* ------------------------------------------------------------------ */

const ALWAYS_OPEN_KINDS = new Set(['home', 'park', 'street', 'attraction', 'hotel']);

/**
 * [openMinute, closeMinute] in local town minutes [0..1440).
 * When `openMinute > closeMinute`, operating hours wrap past midnight (e.g. `bar` 16:00–02:00).
 */
const VENUE_HOURS: Record<string, readonly [number, number]> = {
  bakery: [5 * 60 + 30, 19 * 60], // 05:30–19:00
  cafe: [5 * 60 + 30, 19 * 60], // 05:30–19:00
  bar: [16 * 60, 2 * 60], // 16:00–02:00
  office: [8 * 60, 18 * 60], // 08:00–18:00
  school: [8 * 60, 18 * 60], // 08:00–18:00
  health: [8 * 60, 18 * 60], // 08:00–18:00
  library: [8 * 60, 18 * 60], // 08:00–18:00
  restaurant: [11 * 60, 23 * 60], // 11:00–23:00
  grocery: [6 * 60, 22 * 60], // 06:00–22:00
  market: [6 * 60, 22 * 60], // 06:00–22:00
  gym: [6 * 60, 22 * 60], // 06:00–22:00
  bookstore: [9 * 60, 20 * 60], // 09:00–20:00
  shop: [9 * 60, 20 * 60], // 09:00–20:00
  museum: [9 * 60, 18 * 60], // 09:00–18:00
  culture: [10 * 60, 22 * 60], // 10:00–22:00
  community: [8 * 60, 20 * 60], // 08:00–20:00
  church: [7 * 60, 20 * 60], // 07:00–20:00
};

/** EN4: Whether a venue of `kind` is open at `minOfDay` (0..1440). */
export function venueOpenAt(kind: string, minOfDay: number): boolean {
  const k = (kind || 'home').toLowerCase().trim();
  if (ALWAYS_OPEN_KINDS.has(k)) return true;
  const m = wrapMinute(minOfDay, 720);
  const [openMin, closeMin] = VENUE_HOURS[k] ?? [8 * 60, 20 * 60];
  if (openMin <= closeMin) {
    return m >= openMin && m < closeMin;
  }
  return m >= openMin || m < closeMin;
}

export type VenueLightingRegime = {
  kind: string;
  openMin: number;
  closeMin: number;
  jitterMin: number;
  isOpen: boolean;
  preOpenPrep: boolean;
  closingFade: number;
  interiorGain: number;
};

/**
 * EN4: Venue operating-hours + lighting regime with deterministic per-place jitter
 * (`±35 min` from `placeId` hash when `placeId` is provided), overnight bar wrap,
 * `preOpenPrep` (`true` for `bakery`/`cafe` in `[openMin - 60, openMin)`),
 * `closingFade` (`0.6` in `[closeMin - 30, closeMin)`), `isOpen`, and `interiorGain`
 * (`1.0` open, `0.6` closing fade, `0.45` pre-open prep, `0.0` closed).
 */
export function venueLightingRegime(opts: {
  kind: string;
  placeId?: string;
  minOfDay: number;
}): VenueLightingRegime {
  const k = (opts.kind || 'home').toLowerCase().trim();
  const m = wrapMinute(opts.minOfDay, 720);

  if (ALWAYS_OPEN_KINDS.has(k)) {
    return {
      kind: k,
      openMin: 0,
      closeMin: 1440,
      jitterMin: 0,
      isOpen: true,
      preOpenPrep: false,
      closingFade: 1.0,
      interiorGain: 1.0,
    };
  }

  const [baseOpen, baseClose] = VENUE_HOURS[k] ?? [8 * 60, 20 * 60];
  const trimmedId = opts.placeId?.trim() ?? '';
  const jitterMin = trimmedId
    ? Math.round((hashFloat(hashString32(trimmedId)) * 2 - 1) * 35)
    : 0;

  const openMin = ((baseOpen + jitterMin) % 1440 + 1440) % 1440;
  const closeMin = ((baseClose + jitterMin) % 1440 + 1440) % 1440;
  const isOpen = inCircularWindow(m, openMin, closeMin);

  const inClosingFade =
    isOpen && inCircularWindow(m, (closeMin - 30 + 1440) % 1440, closeMin);
  const preOpenPrep =
    !isOpen &&
    (k === 'bakery' || k === 'cafe') &&
    inCircularWindow(m, (openMin - 60 + 1440) % 1440, openMin);

  const closingFade = isOpen ? (inClosingFade ? 0.6 : 1.0) : 0.0;
  const interiorGain = isOpen
    ? inClosingFade
      ? 0.6
      : 1.0
    : preOpenPrep
      ? 0.45
      : 0.0;

  return {
    kind: k,
    openMin,
    closeMin,
    jitterMin,
    isOpen,
    preOpenPrep,
    closingFade,
    interiorGain,
  };
}

/* ------------------------------------------------------------------ */
/* RS-111 / K3: Neighbor Upper-Story Window Glow Curve                 */
/* ------------------------------------------------------------------ */

/**
 * RS-111 / K3: Continuous C¹ circadian probability that an upper-story neighbor
 * apartment window is lit at `minOfDay`:
 *  - Peaks ~0.52 between 20:00–23:00 (1200..1380)
 *  - Quiet late-night floor 0.08 (<= 0.12) across 01:00–04:30 (60..270)
 *  - Early-riser dawn bump ~0.16 around 05:30 (330)
 *  - 0.0 during bright midday (07:30–17:00)
 *  - Seamless periodic wrap across midnight (0 === 1440).
 */
export function windowGlowProbability(minOfDay: number): number {
  if (!Number.isFinite(minOfDay)) return 0;
  const m = ((minOfDay % 1440) + 1440) % 1440;

  // 07:30 (450) -> 17:00 (1020): bright daytime, windows unlit
  if (m >= 450 && m <= 1020) {
    return 0;
  }
  // 01:00 (60) -> 04:30 (270): deep-night quiet baseline (0.08 <= 0.12)
  if (m >= 60 && m <= 270) {
    return 0.08;
  }
  // 04:30 (270) -> 05:30 (330): smooth rise to 0.16 dawn bump
  if (m > 270 && m <= 330) {
    return 0.08 + 0.08 * smoothstep(270, 330, m);
  }
  // 05:30 (330) -> 07:30 (450): dawn bump fades out into morning daylight
  if (m > 330 && m < 450) {
    return 0.16 * (1 - smoothstep(330, 450, m));
  }
  // 17:00 (1020) -> 20:00 (1200): dusk/evening ramp up to 0.50
  if (m > 1020 && m < 1200) {
    return 0.5 * smoothstep(1020, 1200, m);
  }
  // 20:00 (1200) -> 23:00 (1380): prime evening crest peaking at 0.52
  if (m >= 1200 && m <= 1380) {
    const u = (m - 1200) / 180;
    return 0.5 + 0.02 * Math.sin(u * Math.PI);
  }
  // 23:00 (1380) -> 01:00 (60) across midnight: smooth 120-min wind-down from 0.50 -> 0.08
  const elapsed = m > 1380 ? m - 1380 : m + 60;
  const t = elapsed / 120;
  const s = t * t * (3 - 2 * t);
  return 0.5 - (0.5 - 0.08) * s;
}

const GOLDEN_CONJUGATE = 0.6180339887498949;
const PLASTIC_CONJUGATE = 0.7548776662466927;
const SQRT2_FRAC = 0.4142135623730951;

/**
 * RS-111 / K3: Deterministic neighbor-window lit state with Weyl low-discrepancy
 * equidistribution so any street block's window sample closely tracks
 * `windowGlowProbability(minOfDay)` without minute-to-minute flicker or synchronized popping.
 */
export function isNeighborWindowLit(windowIdx: number, minOfDay: number, seed = 0): boolean {
  const p = windowGlowProbability(minOfDay);
  if (p <= 0) return false;
  const idx = Math.abs(Math.trunc(windowIdx || 0));
  const seedOffset = hashFloat((Math.trunc(seed) || 0) * 2654435761);
  const threshold = ((idx + 1) * GOLDEN_CONJUGATE + seedOffset) % 1;
  return threshold < p;
}

const NEIGHBOR_WARM_PALETTE = [
  '#f2b866', // 2700K warm linen shade
  '#e39a4c', // 2400K amber tungsten
  '#ffd89a', // 3000K soft cream lamp
  '#d8843c', // 2200K vintage Edison glow
  '#f5c67e', // 2800K warm parlor light
] as const;

/** Warm per-window color variance for lit upper-story neighbor windows. */
export function neighborWindowColor(windowIdx: number, seed = 0): string {
  const h = hash32((Math.trunc(windowIdx) + 1) * 73 + Math.trunc(seed) * 31);
  return NEIGHBOR_WARM_PALETTE[h % NEIGHBOR_WARM_PALETTE.length];
}

/* ------------------------------------------------------------------ */
/* RS-103 / K1: Continuous Streetlamp Ramp                             */
/* ------------------------------------------------------------------ */

/**
 * RS-103 / K1: Smooth C¹ streetlamp factor driven by `daylight`:
 *  - `1.0` when `daylight <= 0.28`
 *  - `0.0` when `daylight >= 0.68`
 *  - Continuous cubic Hermite `smoothstep` ramp in between (zero step discontinuity).
 */
export function lampOnFactor(daylight: number): number {
  if (!Number.isFinite(daylight)) return 0;
  return 1.0 - smoothstep(0.28, 0.68, daylight);
}

/* ------------------------------------------------------------------ */
/* CL1 & EN1: Regional Landmarks Kit & Hub Solar Geography             */
/* ------------------------------------------------------------------ */

export type RegionZone = 'mountain' | 'coastal' | 'piedmont';
export type RegionalTreeStyle = 'spruce' | 'palmetto' | 'oak';

export type RegionKit = {
  zone: RegionZone;
  family: SceneryFamily;
  label: string;
  latDeg: number;
  lngDeg: number;
  treeStyle: RegionalTreeStyle;
  sidewalkHex: string;
  curbHex: string;
  vergeHex: string;
  vergeIsStone: boolean;
  plazaHex: string;
  planterHex: string;
  planterIsStone: boolean;
  ironHex: string;
  benchWoodHex: string;
  foliageMainHex: string;
  foliageHiHex: string;
  foliageDeepHex: string;
  facadePalette: readonly string[];
  awningPalette: readonly string[];
  scenery: TownScenery;
};

const HUB_COORDS: Record<string, { lat: number; lng: number; region: string }> = {
  asheville: { lat: 35.5951, lng: -82.5515, region: 'Western North Carolina' },
  boone: { lat: 36.2168, lng: -81.6746, region: 'Western North Carolina' },
  brevard: { lat: 35.2334, lng: -82.7343, region: 'Western North Carolina' },
  hendersonville: { lat: 35.3187, lng: -82.4609, region: 'Western North Carolina' },
  charleston: { lat: 32.7765, lng: -79.9311, region: 'Charleston Peninsula' },
  'mount-pleasant': { lat: 32.7941, lng: -79.8626, region: 'East Cooper' },
  beaufort: { lat: 32.4316, lng: -80.6698, region: 'Lowcountry' },
  bluffton: { lat: 32.2371, lng: -80.8604, region: 'Lowcountry' },
  'hilton-head': { lat: 32.2163, lng: -80.7526, region: 'Hilton Head' },
  summerville: { lat: 33.0185, lng: -80.1756, region: 'Lowcountry' },
  'lake-norman': { lat: 35.4832, lng: -80.8595, region: 'Lake Norman' },
  columbia: { lat: 34.0007, lng: -81.0348, region: 'Midlands' },
  greenville: { lat: 34.8526, lng: -82.394, region: 'Upstate' },
  spartanburg: { lat: 34.9496, lng: -81.932, region: 'Upstate' },
  charlotte: { lat: 35.2271, lng: -80.8431, region: 'South Charlotte' },
  dilworth: { lat: 35.205, lng: -80.851, region: 'Dilworth' },
  ballantyne: { lat: 35.0526, lng: -80.8468, region: 'South Charlotte' },
  'fort-mill': { lat: 35.0074, lng: -80.9451, region: 'York County' },
  monroe: { lat: 34.9854, lng: -80.5495, region: 'Union County' },
  weddington: { lat: 35.0254, lng: -80.7576, region: 'Union County' },
  'rock-hill': { lat: 34.9249, lng: -81.0251, region: 'York County' },
  'union-county': { lat: 34.9854, lng: -80.5495, region: 'Union County' },
};

/**
 * CL1: Regional street furniture, masonry, foliage, and facade tint kit keyed on `hubSlug`,
 * grounded in `scenery.ts` (`sceneryFor` + `mixHex`).
 */
export function regionKit(hubSlug: string): RegionKit {
  const slug = (hubSlug || '').toLowerCase().trim();
  const known = HUB_COORDS[slug];

  let latDeg = known?.lat ?? 34.9;
  let lngDeg = known?.lng ?? -81.0;
  let regionLabel = known?.region ?? '';

  if (!known) {
    if (/asheville|boone|brevard|henderson|waynesville|mountain|ridge|appalachian|wnc/i.test(slug)) {
      latDeg = 35.6;
      lngDeg = -82.55;
      regionLabel = 'Western North Carolina';
    } else if (/charleston|beaufort|bluffton|pleasant|hilton|summerville|kiawah|folly|myrtle|wilmington|coast|lowcountry/i.test(slug)) {
      latDeg = 32.78;
      lngDeg = -79.94;
      regionLabel = /beaufort|bluffton|summerville/i.test(slug) ? 'Lowcountry' : 'Charleston Peninsula';
    } else if (/norman|cornelius|davidson|mooresville/i.test(slug)) {
      latDeg = 35.48;
      lngDeg = -80.86;
      regionLabel = 'Lake Norman';
    } else if (/columbia|midlands|lexington|aiken|camden|sandhills/i.test(slug)) {
      latDeg = 34.0;
      lngDeg = -81.03;
      regionLabel = 'Midlands';
    } else {
      latDeg = 35.05;
      lngDeg = -81.4;
      regionLabel = 'Upstate';
    }
  }

  const scenery = sceneryFor({ slug, region: regionLabel, lat: latDeg, lng: lngDeg });

  if (scenery.family === 'mountain') {
    return {
      zone: 'mountain',
      family: scenery.family,
      label: 'Blue Ridge Mountain',
      latDeg,
      lngDeg,
      treeStyle: 'spruce',
      sidewalkHex: mixHex('#535b62', scenery.building, 0.14),
      curbHex: '#737980',
      vergeHex: '#635d55',
      vergeIsStone: true,
      plazaHex: '#69625a',
      planterHex: '#6b655c',
      planterIsStone: true,
      ironHex: '#25272b',
      benchWoodHex: '#6b462c',
      foliageMainHex: '#265838',
      foliageHiHex: '#35704a',
      foliageDeepHex: '#1b422a',
      facadePalette: ['#7c4738', '#686259', '#8a5d42', '#4c5952', '#5e4b3c'],
      awningPalette: ['#8f3a2e', '#2d5744', '#3c526b', '#7a5230', '#4a525d'],
      scenery,
    };
  }

  if (scenery.family === 'coast' || scenery.family === 'lowcountry') {
    return {
      zone: 'coastal',
      family: scenery.family,
      label: 'Lowcountry & Coast',
      latDeg,
      lngDeg,
      treeStyle: 'palmetto',
      sidewalkHex: mixHex('#68665e', scenery.building, 0.18),
      curbHex: '#8d887c',
      vergeHex: '#7d695b',
      vergeIsStone: false,
      plazaHex: '#866c5c',
      planterHex: '#948b7c',
      planterIsStone: true,
      ironHex: '#1c2e27', // Historic Charleston green wrought iron
      benchWoodHex: '#7e6348',
      foliageMainHex: '#356d44',
      foliageHiHex: '#4c8856',
      foliageDeepHex: '#245233',
      facadePalette: ['#c9b99e', '#b88c7a', '#7c9698', '#c4a878', '#8a9b86'],
      awningPalette: ['#2d6b68', '#c46c56', '#3d5e80', '#4f7a58', '#8c6244'],
      scenery,
    };
  }

  // Piedmont, Upstate, Midlands & Lake Norman
  const isMidlands = scenery.family === 'midlands';
  return {
    zone: 'piedmont',
    family: scenery.family,
    label: isMidlands ? 'Carolina Midlands' : 'Carolina Piedmont',
    latDeg,
    lngDeg,
    treeStyle: 'oak',
    sidewalkHex: mixHex('#595e66', scenery.building, 0.08),
    curbHex: '#7c8086',
    vergeHex: '#78483b',
    vergeIsStone: false,
    plazaHex: '#7a5244',
    planterHex: '#8c4936',
    planterIsStone: false,
    ironHex: '#24292e',
    benchWoodHex: '#754e32',
    foliageMainHex: isMidlands ? '#326938' : '#356f3f',
    foliageHiHex: '#48884f',
    foliageDeepHex: '#265830',
    facadePalette: ['#7b4338', '#465463', '#8a684e', '#455b56', '#6e4e3a'],
    awningPalette: ['#b54132', '#2e5d4b', '#39557a', '#8c5a32', '#4a5568'],
    scenery,
  };
}

/** Alias preserving both `regionKit` and `regionKitFor` naming conventions. */
export const regionKitFor = regionKit;

/** EN1 / RS-122: Build a `solar.ts` `Season` + solar metrics for a Carolinas hub slug and month (1..12). */
export function seasonForHub(hubSlug: string, month = 3): Season {
  const kit = regionKit(hubSlug);
  const clampedMonth = Math.min(12, Math.max(1, Math.floor(month) || 3));
  return {
    month: clampedMonth,
    latDeg: kit.latDeg,
  };
}

export function hubSolarWindow(hubSlug: string, month = 3, minOfDay = 720) {
  const season = seasonForHub(hubSlug, month);
  const sunrise = sunriseMinute(season.latDeg, season.month);
  const sunset = sunsetMinute(season.latDeg, season.month);
  return {
    season,
    dayOfYear: dayOfYear(season.month),
    declinationDeg: declinationDeg(season.month),
    dayLengthMinutes: dayLengthMinutes(season.latDeg, season.month),
    noonElevationDeg: noonElevationDeg(season.latDeg, season.month),
    sunrise,
    sunset,
    defaultSunrise: DEFAULT_SUNRISE,
    defaultSunset: DEFAULT_SUNSET,
    bandOffsets: BAND_OFFSETS,
    sunDir: sunDirFor(minOfDay, sunrise, sunset),
    roomPalette: roomPaletteFor('home'),
  };
}

/* ------------------------------------------------------------------ */
/* EW1: Coastal & Mountain Morning Valley Radiation Mist               */
/* ------------------------------------------------------------------ */

/**
 * EW1: Radiation mist & coastal/valley morning fog in [0..1]:
 *  - Peaks around local sunrise in `coastal` & `mountain` hubs when `windMph < 8`.
 *  - Burns off cleanly by ~1.5h (`+90 min`) after sunrise.
 *  - `0` on dry windy afternoons.
 */
export function computeFogLevel(opts: {
  hubSlug: string;
  minOfDay: number;
  tempF?: number;
  isRaining?: boolean;
  windMph?: number;
  month?: number;
}): number {
  const m = wrapMinute(opts.minOfDay, 720);
  const kit = regionKit(opts.hubSlug);
  const season = seasonForHub(opts.hubSlug, opts.month ?? 3);
  const sunrise = sunriseMinute(season.latDeg, season.month);

  // Turbulent wind disperses radiation fog: full below 4 mph, strong < 8 mph, gone >= 12 mph.
  const wind = Math.max(0, Number.isFinite(opts.windMph) ? (opts.windMph as number) : 3);
  if (wind >= 12) return 0;
  const windFactor = wind <= 4 ? 1.0 : 1.0 - smoothstep(4, 12, wind);

  // Regional radiation-fog propensity: Blue Ridge valleys + Lowcountry marshes strongest.
  const slug = (opts.hubSlug || '').toLowerCase().trim();
  const zoneBase =
    kit.zone === 'mountain'
      ? 0.9
      : kit.zone === 'coastal'
        ? 0.85
        : kit.family === 'lake' || /norman/.test(slug)
          ? 0.55
          : 0.24;

  // Morning radiation mist envelope: forms pre-dawn [sunrise - 210, sunrise - 15],
  // crests across sunrise, and burns off completely by sunrise + 90m (~1.5h after sunrise).
  const formStart = sunrise - 210;
  const burnEnd = sunrise + 90;
  let timeFactor = 0;
  if (m >= formStart && m <= burnEnd) {
    const riseIn = smoothstep(formStart, sunrise - 15, m);
    const burnOff = 1.0 - smoothstep(sunrise + 15, burnEnd, m);
    timeFactor = riseIn * burnOff;
  }

  if (timeFactor <= 0) return 0;

  // Mild/cool air holds morning mist best; hot dry air suppresses condensation.
  const temp = Number.isFinite(opts.tempF) ? (opts.tempF as number) : 56;
  const tempFactor = temp <= 72 ? 1.0 : 1.0 - 0.65 * smoothstep(72, 92, temp);
  const rainBoost = opts.isRaining ? 1.12 : 1.0;

  return Number(clamp(zoneBase * timeFactor * windFactor * tempFactor * rainBoost, 0, 1).toFixed(4));
}

/* ------------------------------------------------------------------ */
/* EH2 & EH3: Night Behavior Garnish & Blue-Hour Envelope              */
/* ------------------------------------------------------------------ */

export type NightGarnish = {
  hasAlarmClockLed: boolean;
  hasNightlight: boolean;
  sleepsWithTvOn: boolean;
  lateFridgeMinute: number;
  hasLateFridgeTrip: boolean;
  isFridgeLitNow: boolean;
  blueHourFactor: number;
};

/**
 * EH2 / EH3: Deterministic hashed 3am human details per resident (`residentIdx`):
 *  - `hasAlarmClockLed`: ~60% of homes
 *  - `hasNightlight`: ~20% of homes
 *  - `sleepsWithTvOn`: ~10% of homes
 *  - `lateFridgeMinute`: deterministic 02:30–04:00 minute (`150..239`)
 *  - `blueHourFactor`: smooth twilight window edge glow (`0..1`) around pre-sunrise & civil dusk
 */
export function nightGarnishFor(
  residentIdx: number,
  minOfDay: number,
  sunrise = DEFAULT_SUNRISE,
  sunset = DEFAULT_SUNSET,
): NightGarnish {
  const idx = Math.abs(Math.trunc(residentIdx || 0));
  const m = wrapMinute(minOfDay, 180);

  // Low-discrepancy Weyl streams keep any sample window tightly centered on 60% / 20% / 10%.
  const uClock = ((idx + 1) * GOLDEN_CONJUGATE + 0.13) % 1;
  const uNight = ((idx + 1) * PLASTIC_CONJUGATE + 0.37) % 1;
  const uTv = ((idx + 1) * SQRT2_FRAC + 0.71) % 1;

  const h = hash32((idx + 1) * 2654435761);
  const lateFridgeMinute = 150 + (h % 90); // [02:30..03:59]
  const hasLateFridgeTrip = ((h >>> 8) % 100) < 8; // ~8% cohort
  const isFridgeLitNow =
    hasLateFridgeTrip && m >= lateFridgeMinute && m < lateFridgeMinute + 1.5;

  // Pre-dawn blue hour [sunrise - 45 .. sunrise + 10] and post-sunset blue hour [sunset - 5 .. sunset + 45]
  const dawnBlue =
    smoothstep(sunrise - 45, sunrise - 20, m) * (1 - smoothstep(sunrise - 12, sunrise + 10, m));
  const duskBlue =
    smoothstep(sunset - 5, sunset + 15, m) * (1 - smoothstep(sunset + 20, sunset + 45, m));
  const blueHourFactor = Number(clamp(Math.max(dawnBlue, duskBlue), 0, 1).toFixed(4));

  return {
    hasAlarmClockLed: uClock < 0.6,
    hasNightlight: uNight < 0.2,
    sleepsWithTvOn: uTv < 0.1,
    lateFridgeMinute,
    hasLateFridgeTrip,
    isFridgeLitNow,
    blueHourFactor,
  };
}

/* ------------------------------------------------------------------ */
/* EH4: Viewer-Facing Solar Caption                                    */
/* ------------------------------------------------------------------ */

/**
 * EH4: Concise viewer-facing solar status string grounded in `solar.ts`
 * (e.g. `sunrise in 28m`, `golden hour · sunset 5:14 PM`, `sunset 24m ago`,
 * `deep night · sunrise 7:18 AM`).
 */
export function solarCaptionFor(hubSlug: string, minOfDay: number, month?: number): string {
  const m = wrapMinute(minOfDay, 720);
  const season = seasonForHub(hubSlug, month ?? 3);
  const sunrise = sunriseMinute(season.latDeg, season.month);
  const sunset = sunsetMinute(season.latDeg, season.month);

  if (m >= sunrise - 60 && m < sunrise) {
    const minsToRise = Math.max(1, Math.round(sunrise - m));
    return `sunrise in ${minsToRise}m`;
  }
  if (m >= sunrise && m < sunrise + 45) {
    const sinceRise = Math.round(m - sunrise);
    if (sinceRise <= 3) return `sunrise now · ${formatClockMinute(sunrise)}`;
    return `golden hour · sunrise ${sinceRise}m ago`;
  }
  if (m >= sunrise + 45 && m < sunset - 60) {
    if (m < 690) return `morning · sunset ${formatClockMinute(sunset)}`;
    if (m <= 750) return `high sun · sunset ${formatClockMinute(sunset)}`;
    return `daylight · sunset ${formatClockMinute(sunset)}`;
  }
  if (m >= sunset - 60 && m < sunset) {
    return `golden hour · sunset ${formatClockMinute(sunset)}`;
  }
  if (m >= sunset && m <= sunset + 60) {
    const minsAgo = Math.round(m - sunset);
    if (minsAgo <= 2) return `sunset now · ${formatClockMinute(sunset)}`;
    return `sunset ${minsAgo}m ago`;
  }
  if (m > sunset + 60 && m < 1350) {
    return `night · sunrise ${formatClockMinute(sunrise)}`;
  }
  return `deep night · sunrise ${formatClockMinute(sunrise)}`;
}

/* ------------------------------------------------------------------ */
/* EC1: Memoized Unified Environment Snapshot                          */
/* ------------------------------------------------------------------ */

export type EnvironmentSnapshotInput = {
  hubSlug: string;
  kind: string;
  placeId?: string;
  residentIdx: number;
  minOfDay: number;
  month?: number;
  tempF?: number;
  isRaining?: boolean;
  windMph?: number;
  sleeping?: boolean;
  bedtimePrep?: boolean;
};

export type EnvironmentSnapshot = {
  hubSlug: string;
  kind: string;
  minOfDay: number;
  season: Season;
  sunrise: number;
  sunset: number;
  sunDir: Vec3;
  daylight: number;
  isDaylight: boolean;
  dawnBirds: boolean;
  venue: VenueLightingRegime;
  curtainState: CurtainState;
  lampFactor: number;
  fogLevel: number;
  nightGarnish: NightGarnish;
  solarCaption: string;
  roomLighting: 'normal' | 'bedside' | 'lights_out' | 'dark';
};

const SNAPSHOT_CACHE_LIMIT = 512;
const snapshotCache = new Map<string, EnvironmentSnapshot>();

/**
 * EC1: Pure, bounded-LRU memoized snapshot combining solar events, daylight,
 * `venueLightingRegime`, `curtainStateFor`, `lampOnFactor`, `computeFogLevel`,
 * `nightGarnishFor`, and `solarCaptionFor`.
 */
export function environmentSnapshot(opts: EnvironmentSnapshotInput): EnvironmentSnapshot {
  const slug = (opts.hubSlug || 'charlotte').toLowerCase().trim();
  const kind = (opts.kind || 'home').toLowerCase().trim();
  const placeId = opts.placeId?.trim() ?? '';
  const idx = Math.trunc(opts.residentIdx || 0);
  const m = wrapMinute(opts.minOfDay, 720);
  const month = Math.min(12, Math.max(1, Math.floor(opts.month ?? 3) || 3));
  const tempKey = Number.isFinite(opts.tempF) ? Math.round((opts.tempF as number) * 10) : 'na';
  const windKey = Number.isFinite(opts.windMph) ? Math.round((opts.windMph as number) * 10) : 'na';
  const rain = Boolean(opts.isRaining);
  const sleeping = Boolean(opts.sleeping);
  const bedtimePrep = Boolean(opts.bedtimePrep);
  const minKey = Math.round(m * 100);

  const cacheKey = `${slug}|${kind}|${placeId}|${idx}|${minKey}|${month}|${tempKey}|${rain ? 1 : 0}|${windKey}|${sleeping ? 1 : 0}|${bedtimePrep ? 1 : 0}`;
  const hit = snapshotCache.get(cacheKey);
  if (hit) {
    // Refresh LRU order
    snapshotCache.delete(cacheKey);
    snapshotCache.set(cacheKey, hit);
    return hit;
  }

  const season = seasonForHub(slug, month);
  const sunrise = sunriseMinute(season.latDeg, season.month);
  const sunset = sunsetMinute(season.latDeg, season.month);
  const sunDir = sunDirFor(m, sunrise, sunset);

  // Exact C¹ seasonal daylight curve matching `computeSkyState` in `scenes.ts`.
  const eqRiseRef = sunriseMinute(34.2, 3);
  const eqSetRef = sunsetMinute(34.2, 3);
  const skyRise = DEFAULT_SUNRISE + (sunrise - eqRiseRef);
  const skySet = DEFAULT_SUNSET + (sunset - eqSetRef);
  const dawnUp = smoothstep(skyRise + BAND_OFFSETS.dawnStart, skyRise + BAND_OFFSETS.dawnEnd, m);
  const duskDown = 1.0 - smoothstep(skySet + BAND_OFFSETS.duskStart, skySet + BAND_OFFSETS.duskEnd, m);
  const rawDay = clamp(dawnUp * duskDown, 0, 1);
  const daylight = Number((rawDay * (rain ? 0.72 : 1.0)).toFixed(5));
  const isDaylight = daylight >= 0.25;

  // EH3: Dawn birds begin ramping at sunrise - 20m when dry.
  const dawnBirds = !rain && m >= sunrise - 20 && m <= sunrise + 180;

  const venue = venueLightingRegime({
    kind,
    placeId: placeId || undefined,
    minOfDay: m,
  });

  const curtainState = curtainStateFor({
    kind,
    residentIdx: idx,
    minOfDay: m,
    sleeping,
    bedtimePrep,
    venueOpen: venue.isOpen,
  });

  const lampFactor = Number(lampOnFactor(daylight).toFixed(5));
  const fogLevel = computeFogLevel({
    hubSlug: slug,
    minOfDay: m,
    tempF: opts.tempF,
    isRaining: rain,
    windMph: opts.windMph,
    month,
  });

  const nightGarnish = nightGarnishFor(idx, m, sunrise, sunset);
  const solarCaption = solarCaptionFor(slug, m, month);

  const roomLighting: EnvironmentSnapshot['roomLighting'] =
    kind === 'home'
      ? sleeping
        ? 'lights_out'
        : bedtimePrep
          ? 'bedside'
          : 'normal'
      : !venue.isOpen && !venue.preOpenPrep
        ? 'dark'
        : 'normal';

  const snap: EnvironmentSnapshot = Object.freeze({
    hubSlug: slug,
    kind,
    minOfDay: m,
    season,
    sunrise,
    sunset,
    sunDir,
    daylight,
    isDaylight,
    dawnBirds,
    venue,
    curtainState,
    lampFactor,
    fogLevel,
    nightGarnish,
    solarCaption,
    roomLighting,
  });

  if (snapshotCache.size >= SNAPSHOT_CACHE_LIMIT) {
    const oldestKey = snapshotCache.keys().next().value;
    if (oldestKey !== undefined) snapshotCache.delete(oldestKey);
  }
  snapshotCache.set(cacheKey, snap);
  return snap;
}
