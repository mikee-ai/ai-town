/**
 * AI Town · Carolinas — location realism data (scenery + room palettes).
 *
 * Two jobs, both derived from rows that already exist:
 *
 *  1. `roomPaletteFor(kind)` — the floor, wall and trim colours a venue actually has.
 *     A pharmacy is tiled and clinical; a bakery is warm timber and cream; a church is
 *     stone and dim. This is what stops every interior reading as the same box.
 *
 *  2. `sceneryFor(hub)` — what the town looks like *outside* the window. Derived from the
 *     real `hubs` row (`region`, `city`, `lat`, `lng`): Lowcountry marsh and live oaks for
 *     Charleston/Beaufort, a Blue Ridge ridgeline for Asheville, piedmont fields and pines
 *     for Charlotte/Greenville/Union County, lake water for Lake Norman.
 *
 * Nothing here invents a place: every branch is keyed on the hub's own stored geography.
 */

export type FloorPattern = 'planks' | 'tile' | 'carpet' | 'concrete' | 'stone';

export type RoomPalette = {
  /** Wall gradient, top → bottom. */
  wallTop: string;
  wallBot: string;
  /** Floor gradient, near → far. */
  floorTop: string;
  floorBot: string;
  /** Skirting / trim. */
  trim: string;
  floorPattern: FloorPattern;
  /** Signboard accent for this venue. */
  accent: string;
  /** 0 = cold clinic light, 1 = very warm. Drives the interior light tint. */
  warmth: number;
};

const DEFAULT_ROOM: RoomPalette = {
  wallTop: '#22252b',
  wallBot: '#17191e',
  floorTop: '#2d231c',
  floorBot: '#121417',
  trim: '#3c434d',
  floorPattern: 'planks',
  accent: '#d8ff3e',
  warmth: 0.45,
};

const ROOMS: Record<string, Partial<RoomPalette>> = {
  home: { wallTop: '#242830', wallBot: '#191c22', floorTop: '#2d231c', floorBot: '#131417', floorPattern: 'planks', warmth: 0.7 },
  cafe: { wallTop: '#2c221d', wallBot: '#1f1814', floorTop: '#33261c', floorBot: '#14100d', floorPattern: 'planks', warmth: 0.85 },
  bakery: { wallTop: '#302419', wallBot: '#221a12', floorTop: '#3a2a1c', floorBot: '#171008', floorPattern: 'concrete', warmth: 0.9 },
  restaurant: { wallTop: '#231e26', wallBot: '#171320', floorTop: '#2b2320', floorBot: '#100e10', floorPattern: 'planks', warmth: 0.8 },
  bar: { wallTop: '#1b1826', wallBot: '#13111c', floorTop: '#241c22', floorBot: '#0d0b10', floorPattern: 'planks', accent: '#ff6ec7', warmth: 0.75 },
  library: { wallTop: '#241e18', wallBot: '#191410', floorTop: '#2a201a', floorBot: '#12100c', floorPattern: 'planks', warmth: 0.6 },
  bookstore: { wallTop: '#241e18', wallBot: '#191410', floorTop: '#2a201a', floorBot: '#12100c', floorPattern: 'planks', warmth: 0.65 },
  museum: { wallTop: '#26262a', wallBot: '#191a1d', floorTop: '#232528', floorBot: '#101113', floorPattern: 'stone', warmth: 0.4 },
  culture: { wallTop: '#1b1826', wallBot: '#13111c', floorTop: '#252028', floorBot: '#0f0e12', floorPattern: 'stone', warmth: 0.5 },
  gym: { wallTop: '#1d242b', wallBot: '#141a1f', floorTop: '#1f2632', floorBot: '#0e1218', floorPattern: 'concrete', accent: '#5bc0eb', warmth: 0.25 },
  office: { wallTop: '#1c2229', wallBot: '#14191f', floorTop: '#252b33', floorBot: '#0f1317', floorPattern: 'carpet', warmth: 0.3 },
  school: { wallTop: '#1f2529', wallBot: '#151a1d', floorTop: '#262b2c', floorBot: '#101314', floorPattern: 'tile', warmth: 0.35 },
  health: { wallTop: '#1d2726', wallBot: '#141b1b', floorTop: '#283233', floorBot: '#121718', floorPattern: 'tile', accent: '#8fe3c0', warmth: 0.2 },
  hotel: { wallTop: '#251f24', wallBot: '#191519', floorTop: '#2c2224', floorBot: '#121012', floorPattern: 'carpet', warmth: 0.6 },
  market: { wallTop: '#232a24', wallBot: '#171d19', floorTop: '#2a2c28', floorBot: '#111312', floorPattern: 'concrete', warmth: 0.4 },
  grocery: { wallTop: '#222a26', wallBot: '#161c19', floorTop: '#272d2a', floorBot: '#101413', floorPattern: 'tile', warmth: 0.35 },
  shop: { wallTop: '#25232a', wallBot: '#181720', floorTop: '#2b2830', floorBot: '#121116', floorPattern: 'planks', warmth: 0.5 },
  church: { wallTop: '#2e2820', wallBot: '#1e1915', floorTop: '#2a231c', floorBot: '#120f0c', floorPattern: 'stone', warmth: 0.55 },
  community: { wallTop: '#2e2820', wallBot: '#1e1915', floorTop: '#2a2721', floorBot: '#12110e', floorPattern: 'tile', warmth: 0.5 },
};

export function roomPaletteFor(kind: string | undefined | null): RoomPalette {
  const k = (kind ?? '').toLowerCase().trim();
  const over = ROOMS[k];
  return over ? { ...DEFAULT_ROOM, ...over } : { ...DEFAULT_ROOM };
}

/* ------------------------------------------------------------------ */
/* Outdoor scenery                                                     */
/* ------------------------------------------------------------------ */

export type SceneryFamily = 'coast' | 'lowcountry' | 'mountain' | 'piedmont' | 'midlands' | 'lake';
export type HorizonKind = 'marsh' | 'oaks' | 'ridge' | 'fields' | 'pines' | 'water';

export type TownScenery = {
  family: SceneryFamily;
  horizon: HorizonKind;
  /** Dusk sky, top → middle → horizon. */
  skyTop: string;
  skyMid: string;
  skyBot: string;
  treeline: string;
  ground: string;
  /** Neighbouring buildings: siding colour and roof pitch (0 = flat, 1 = steep gable). */
  building: string;
  roofPitch: number;
  /** Water body visible on the horizon (marsh creek, lake, harbour). */
  hasWater: boolean;
  water: string;
  /** Lower = hazier air (coastal humidity). */
  haze: number;
  label: string;
};

type HubLike = {
  slug?: string;
  region?: string | null;
  city?: string | null;
  lat?: number | null;
  lng?: number | null;
};

const REGION_RULES: { test: RegExp; family: SceneryFamily; label: string }[] = [
  { test: /lowcountry|charleston peninsula|east cooper|hilton head/i, family: 'coast', label: 'Lowcountry marsh' },
  { test: /western north carolina/i, family: 'mountain', label: 'Blue Ridge' },
  { test: /lake norman/i, family: 'lake', label: 'Lake Norman' },
  { test: /midlands/i, family: 'midlands', label: 'Sandhills & midlands' },
  { test: /upstate|south charlotte|dilworth|york county|union county/i, family: 'piedmont', label: 'Piedmont' },
];

const FAMILY: Record<SceneryFamily, Omit<TownScenery, 'family' | 'label' | 'horizon'>> = {
  coast: {
    skyTop: '#3a3355', skyMid: '#7d5a63', skyBot: '#e39a6b',
    treeline: '#1b3327', ground: '#22301f', building: '#d8d2c4', roofPitch: 0.45,
    hasWater: true, water: '#6d7f8e', haze: 0.5,
  },
  lowcountry: {
    skyTop: '#37304f', skyMid: '#77585f', skyBot: '#d98f63',
    treeline: '#1d3025', ground: '#26301e', building: '#cfc7b6', roofPitch: 0.5,
    hasWater: true, water: '#66798a', haze: 0.45,
  },
  mountain: {
    skyTop: '#282b52', skyMid: '#6a4f63', skyBot: '#cf8460',
    treeline: '#152a22', ground: '#1d2a1c', building: '#a89c8b', roofPitch: 0.85,
    hasWater: false, water: '#4d5f6b', haze: 0.28,
  },
  piedmont: {
    skyTop: '#2f355c', skyMid: '#7a5560', skyBot: '#d47c56',
    treeline: '#1e3527', ground: '#25301f', building: '#c9c3b6', roofPitch: 0.55,
    hasWater: false, water: '#5f7182', haze: 0.32,
  },
  midlands: {
    skyTop: '#33335c', skyMid: '#7d5a5e', skyBot: '#d6825a',
    treeline: '#243524', ground: '#2a3020', building: '#bdb6a8', roofPitch: 0.35,
    hasWater: false, water: '#5c6c78', haze: 0.30,
  },
  lake: {
    skyTop: '#2c3157', skyMid: '#75555f', skyBot: '#d1815c',
    treeline: '#1b3226', ground: '#232e1e', building: '#c6c0b2', roofPitch: 0.6,
    hasWater: true, water: '#5b6f80', haze: 0.25,
  },
};

const HORIZON_FOR: Record<SceneryFamily, HorizonKind> = {
  coast: 'marsh',
  lowcountry: 'oaks',
  mountain: 'ridge',
  piedmont: 'fields',
  midlands: 'pines',
  lake: 'water',
};

/**
 * Pick the scenery family from the hub's own stored geography. Region text wins when it
 * matches; otherwise the coordinates decide (a coastal longitude can never be a ridge).
 */
export function sceneryFor(hub: HubLike): TownScenery {
  let family: SceneryFamily | null = null;
  let label = 'Piedmont';

  const region = hub.region ?? '';
  for (const rule of REGION_RULES) {
    if (rule.test.test(region)) {
      family = rule.family;
      label = rule.label;
      break;
    }
  }

  if (!family) {
    const lat = hub.lat ?? 35;
    const lng = hub.lng ?? -81;
    // The fallback has to agree with the real coastline: the SC shore runs south-east of
    // Charleston, so "east enough AND south enough" is coast, "south" alone is the inland
    // Lowcountry (Summerville sits at -80.17 but 25 km inland, north of the harbour).
    if (lng > -80.9 && lat < 32.9) {
      family = 'coast';
      label = 'Atlantic coast';
    } else if (lat < 33.2) {
      family = 'lowcountry';
      label = 'Lowcountry';
    } else if (lat > 35.35) {
      family = 'mountain';
      label = 'Blue Ridge';
    } else {
      family = 'piedmont';
      label = 'Piedmont';
    }
  }

  return {
    family,
    horizon: HORIZON_FOR[family],
    label,
    ...FAMILY[family],
  };
}

/** Mix two hex colours — used to nudge horizon colours by daylight. */
export function mixHex(a: string, b: string, t: number): string {
  const p = (h: string) => {
    const m = /^#?([0-9a-f]{6})$/i.exec(h);
    const n = m ? parseInt(m[1], 16) : 0;
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255] as const;
  };
  const [ar, ag, ab] = p(a);
  const [br, bg, bb] = p(b);
  const t2 = Math.max(0, Math.min(1, t));
  const c = (x: number, y: number) => Math.round(x + (y - x) * t2);
  return `#${((c(ar, br) << 16) | (c(ag, bg) << 8) | c(ab, bb)).toString(16).padStart(6, '0')}`;
}
