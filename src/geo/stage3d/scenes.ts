/**
 * All 22+ bespoke 3D location architectures, furniture sets, dynamic lighting rigs,
 * volumetric light shafts, particle emitters, and hub-aware backdrops for AI Town · Carolinas.
 *
 * Every indoor and outdoor venue is constructed purely from analytical 3D geometry
 * and paired with custom procedural GLSL materials and live time-of-day / weather lighting.
 */

import {
  type CurtainState,
  type RegionKit,
  curtainStateFor,
  isNeighborWindowLit,
  lampOnFactor,
  neighborWindowColor,
  regionKit,
  venueOpenAt,
  windowGlowProbability,
} from '../environment';
import { type BuiltMesh, MAT, type MatId, type MatSpec, MeshBuilder } from './geometry';
import { type Vec3, clamp, hash32, hexToRgb, shiftHue, smoothstep, v3Norm } from './math';
import { type BoxCollider2D, type RoomBounds, resolveCircleAABB2D } from './physics';
import type { ResolvedRealLocation } from './realworld';
import {
  type Season,
  DEFAULT_SUNRISE,
  DEFAULT_SUNSET,
  BAND_OFFSETS,
  dayOfYear as solarDayOfYear,
  sunriseMinute,
  sunsetMinute,
  sunDirFor,
} from './solar';
import { STREET_EASTBOUND_Z, STREET_HALF_SPAN } from './traffic';
import type { StreetLaneSpec } from './vehicles';
import { buildClonedVenueInterior3D } from './venueCloner';

export type { CurtainState, RegionKit };
export {
  curtainStateFor,
  isNeighborWindowLit,
  lampOnFactor,
  regionKit,
  venueOpenAt,
  windowGlowProbability,
};

export type PointLight3D = {
  pos: Vec3;
  radius: number;
  color: Vec3;
  intensity: number;
};

export type EmitterAnchor = {
  pos: Vec3;
  kind: 'steam' | 'dust' | 'firefly';
};

export type CameraPreset = {
  target: Vec3;
  azimuth: number;
  elevation: number;
  distance: number;
  minAz: number;
  maxAz: number;
  minEl: number;
  maxEl: number;
  minDist: number;
  maxDist: number;
};

export type StationTag =
  | 'work_bar'
  | 'work_taps'
  | 'work_bottles'
  | 'work_espresso'
  | 'work_oven'
  | 'work_pass'
  | 'work_host'
  | 'work_desk'
  | 'work_board'
  | 'work_counter'
  | 'work_shelf'
  | 'work_pulpit'
  | 'work_cart'
  | 'work_produce'
  | 'work_patrol'
  | 'seat_stool'
  | 'seat_dining'
  | 'seat_cafe'
  | 'seat_study'
  | 'seat_sofa'
  | 'seat_armchair'
  | 'seat_bench'
  | 'seat_pew'
  | 'seat_student'
  | 'stand_table'
  | 'stand_browse'
  | 'stand_art'
  | 'stand_window'
  | 'stand_plant'
  | 'gym_treadmill'
  | 'gym_rack'
  | 'gym_mat'
  | 'home_kitchen'
  | 'home_dresser'
  | 'home_rug'
  | 'home_bed_sit'
  | 'home_bed_sleep'
  | 'home_door'
  | 'outdoor_walk';

export type SceneStation = {
  id: string;
  tag: StationTag;
  pos: Vec3;
  yaw: number;
  seatHeight?: number;
  isWork?: boolean;
  zone?: 'behind_bar' | 'behind_counter' | 'floor' | 'bed' | 'stage';
  /** G2: standing/approach slot clear of every furniture collider; actors rest here at indoor stations. */
  approach?: { x: number; z: number; yaw: number };
  /** G2: structural furniture AABB this station is anchored to (counters, bars, beds, big seats). */
  footprint?: BoxCollider2D;
};

/** G1: a horizontal walkable surface — the highest one containing a point is its ground. */
export type SceneSurface = {
  kind: 'rug' | 'bed' | 'counter' | 'seat' | 'stage';
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  topY: number;
};

export type BuiltScene3D = {
  kind: string;
  isOutdoor: boolean;
  region: number; // 0 = mountains/piedmont, 1 = coastal, 2 = rolling
  staticMesh: BuiltMesh;
  scrollMesh?: BuiltMesh; // Used by 'street' for continuous 3D sidewalk/storefront scrolling
  scrollVolumetricMesh?: BuiltMesh;
  scrollTileWidth?: number;
  volumetricMesh: BuiltMesh;
  lights: PointLight3D[];
  emitters: EmitterAnchor[];
  mainPos: Vec3;
  mainYaw: number;
  sleepSpot?: {
    x: number;
    bedTopY: number;
    z: number;
    facingX: 1 | -1;
    /** G5: bed socket — the pillow the sleeper's head rests on (centre + top plane). */
    pillow: { x: number; y: number; z: number; topY: number };
    /** G5: bed axis coordinate where the blanket edge falls (shoulders stay above it). */
    blanketEdgeX: number;
    /** Duvet colour of this bed, so the sleeper's blanket is the same duvet pulled over them. */
    duvetHex?: string;
  };
  npcSlots: { pos: Vec3; yaw: number }[];
  stations: SceneStation[];
  colliders: BoxCollider2D[];
  /** G1: walkable horizontal surfaces (floor is implicit: 0 indoor, mainPos.y outdoor). */
  surfaces: SceneSurface[];
  /** G1: highest walkable surface top under (x, z); plantar contact and actor origin use it. */
  groundAt: (x: number, z: number) => number;
  roomBounds: RoomBounds | null;
  walkLaneZ: number;
  defaultCam: CameraPreset;
  signIsNeon: boolean;
  signAccent: string;
  fogDensity: number;
  /** Q1: authored street delivery lane (block-local metres) and its flagged loading docks. */
  street?: {
    lanes: StreetLaneSpec[];
    docks: { laneId: string; x: number; z: number; yaw: number }[];
  };
};

export type SkyState = {
  daylight: number;
  dusk: number;
  sunDir: Vec3;
  skyTop: Vec3;
  skyBot: Vec3;
  horizonTint: Vec3;
  keyDir: Vec3;
  keyColor: Vec3;
  hemiSky: Vec3;
  hemiGround: Vec3;
  fogColor: Vec3;
  exposure: number;
  moonPhase: number;
  moonBrightness: number;
  starAlpha: number;
};

export type SkySeasonOpts = {
  month?: number;
  latDeg?: number;
  dayOfYear?: number;
};

const MOUNTAIN_HUBS = new Set(['asheville', 'greenville', 'spartanburg']);
const COASTAL_HUBS = new Set(['charleston', 'beaufort', 'bluffton', 'mount-pleasant', 'lake-norman']);

export function regionForHub(hubSlug: string): number {
  const s = hubSlug.toLowerCase();
  if (MOUNTAIN_HUBS.has(s)) return 0;
  if (COASTAL_HUBS.has(s)) return 1;
  return 2;
}

/** Continuous physical time-of-day sky & lighting model driven by real town minute (0..1440).
 *
 *  RS-122 (L4 seasonal sun) + RS-110 (L1 moon/stars) + L3 smoothness:
 *  - Optional `season` ({month 1-12, latDeg, dayOfYear?}) or numeric `dayOfYear` drives
 *    sunrise/sunset bands and the 29.5-day synodic lunar cycle.
 *  - Without season/dayOfYear, 3-arg calls `computeSkyState(minOfDay, isRaining, isOutdoor)`
 *    preserve the equinox solar anchors (sunrise 405, sunset 1080) and default night keyColor,
 *    while staying C¹ smooth across all 1,440 minutes with zero step discontinuities. */
export function computeSkyState(
  minOfDay: number,
  isRaining: boolean,
  isOutdoor: boolean,
  season?: Season | SkySeasonOpts | number,
  explicitDayOfYear?: number,
): SkyState {
  const m = (((Number.isFinite(minOfDay) ? minOfDay : 0) % 1440) + 1440) % 1440;
  const seasonObj: SkySeasonOpts | undefined =
    typeof season === 'object' && season !== null ? season : undefined;
  const hasSeasonalAnchors =
    seasonObj !== undefined && seasonObj.latDeg !== undefined && seasonObj.month !== undefined;

  // Calendar-derived or equinox-fallback solar anchors (anchored to Carolinas mid-March equinox baseline
  // so month=3 stays within <0.01 of DEFAULT_SUNRISE/DEFAULT_SUNSET while preserving full seasonal & latitudinal shifts).
  const eqRiseRef = sunriseMinute(34.2, 3);
  const eqSetRef = sunsetMinute(34.2, 3);
  const sunrise = hasSeasonalAnchors
    ? DEFAULT_SUNRISE + (sunriseMinute(seasonObj!.latDeg!, seasonObj!.month!) - eqRiseRef)
    : DEFAULT_SUNRISE;
  const sunset = hasSeasonalAnchors
    ? DEFAULT_SUNSET + (sunsetMinute(seasonObj!.latDeg!, seasonObj!.month!) - eqSetRef)
    : DEFAULT_SUNSET;

  // Synodic lunar phase (0..1, 0.5 = full moon) and brightness (0.35..1.0).
  let doy = 0;
  let hasExplicitLunar = false;
  if (explicitDayOfYear !== undefined && Number.isFinite(explicitDayOfYear)) {
    doy = explicitDayOfYear;
    hasExplicitLunar = true;
  } else if (typeof season === 'number' && Number.isFinite(season)) {
    doy = season;
    hasExplicitLunar = true;
  } else if (seasonObj?.dayOfYear !== undefined && Number.isFinite(seasonObj.dayOfYear)) {
    doy = seasonObj.dayOfYear;
    hasExplicitLunar = true;
  } else if (seasonObj?.month !== undefined && Number.isFinite(seasonObj.month)) {
    doy = solarDayOfYear(seasonObj.month);
    hasExplicitLunar = true;
  }
  const moonPhase = ((((doy + 7) % 29.5) + 29.5) % 29.5) / 29.5;
  const moonIllum = 0.5 * (1 - Math.cos(2 * Math.PI * moonPhase));
  const moonBrightness = 0.35 + 0.65 * moonIllum;

  // Smooth continuous daylight curve across dawn and dusk (season-aware bands).
  const dawnUp = smoothstep(
    sunrise + BAND_OFFSETS.dawnStart,
    sunrise + BAND_OFFSETS.dawnEnd,
    m,
  );
  const duskDown = 1.0 - smoothstep(
    sunset + BAND_OFFSETS.duskStart,
    sunset + BAND_OFFSETS.duskEnd,
    m,
  );
  const rawDay = clamp(dawnUp * duskDown, 0, 1);
  const daylight = rawDay * (isRaining ? 0.72 : 1.0);

  // Circular minute distance for seamless wrap at 0 === 1440.
  const circDelta = (a: number, b: number): number => {
    const d = (((a - b) % 1440) + 1440) % 1440;
    return d > 720 ? d - 1440 : d;
  };

  // Golden hour bell curve peaks at sunrise and sunset
  const dawnGlow = Math.exp(-Math.pow(circDelta(m, sunrise) / 58, 2));
  const duskGlow = Math.exp(-Math.pow(circDelta(m, sunset) / 68, 2));
  const dusk = clamp((dawnGlow + duskGlow) * (isRaining ? 0.35 : 1.0), 0, 1);

  // Sun arc from East (+X) through overhead (+Y) to West (-X), returning smoothly overnight
  const sunStart = sunrise + BAND_OFFSETS.sunStart;
  const sunEnd = sunset + BAND_OFFSETS.sunEnd;
  let sunDir: Vec3;
  if (m >= sunStart && m <= sunEnd) {
    sunDir = sunDirFor(m, sunrise, sunset);
  } else {
    const nightSpan = Math.max(1, 1440 - (sunEnd - sunStart));
    const nightElapsed = m > sunEnd ? m - sunEnd : m + (1440 - sunEnd);
    const uNight = clamp(nightElapsed / nightSpan, 0, 1);
    const sNight = uNight * uNight * (3 - 2 * uNight);
    sunDir = [-0.82 + 1.64 * sNight, 0.08, -0.55];
  }

  // Star visibility factor: fades cleanly across twilight and dims 85% under rain cover
  const rain = isRaining ? 1 : 0;
  const nightFactor = 1.0 - smoothstep(0.02, 0.42, rawDay);
  const starAlpha = clamp((1 - rain * 0.85) * nightFactor, 0, 1);

  // Sky palette
  const nightTop: Vec3 = [0.028, 0.042, 0.085];
  const nightBot: Vec3 = [0.065, 0.095, 0.175];
  const dayTop: Vec3 = isRaining ? [0.16, 0.21, 0.27] : [0.12, 0.34, 0.66];
  const dayBot: Vec3 = isRaining ? [0.36, 0.42, 0.48] : [0.50, 0.72, 0.90];
  const duskTop: Vec3 = [0.15, 0.16, 0.34];
  const duskBot: Vec3 = [0.92, 0.44, 0.25];

  const mix3 = (a: Vec3, b: Vec3, t: number): Vec3 => [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ];

  let skyTop = mix3(nightTop, dayTop, daylight);
  let skyBot = mix3(nightBot, dayBot, daylight);
  skyTop = mix3(skyTop, duskTop, dusk * 0.72);
  skyBot = mix3(skyBot, duskBot, dusk * 0.88);
  const horizonTint = mix3(skyBot, [1.0, 0.56, 0.30], dusk * 0.65);

  // Primary directional key light (L3: smooth C¹ blend via rawDay from moonlit night key to solar key)
  const keyDir: Vec3 = isOutdoor
    ? v3Norm(mix3([0.35, 0.68, -0.64], sunDir, rawDay))
    : [0.22, 0.88, 0.42]; // Architectural interior ceiling/window key

  let keyColor: Vec3;
  if (isOutdoor) {
    const moonScale = hasExplicitLunar ? 0.65 + 0.50 * moonBrightness : 1.0;
    const moonCol: Vec3 = [0.46 * moonScale, 0.62 * moonScale, 1.05 * moonScale];
    const sunCol: Vec3 = isRaining ? [1.45, 1.52, 1.62] : [3.25, 2.96, 2.50];
    keyColor = mix3(moonCol, sunCol, daylight);
    keyColor = mix3(keyColor, [3.05, 1.52, 0.82], dusk * 0.78);
  } else {
    // Indoors (physically linear HDR): warm inviting tungsten at night, rich sunlit key by day
    const warmNight: Vec3 = [1.22, 0.92, 0.62];
    const crispDay: Vec3 = [2.35, 2.20, 1.96];
    keyColor = mix3(warmNight, crispDay, daylight);
    keyColor = mix3(keyColor, [2.15, 1.38, 0.86], dusk * 0.58);
  }

  const hemiSky: Vec3 = isOutdoor
    ? mix3([0.16, 0.22, 0.36], [0.50, 0.64, 0.86], daylight)
    : mix3([0.22, 0.19, 0.25], [0.44, 0.48, 0.56], daylight);

  const hemiGround: Vec3 = isOutdoor
    ? mix3([0.06, 0.08, 0.09], [0.22, 0.26, 0.18], daylight)
    : mix3([0.12, 0.10, 0.08], [0.26, 0.21, 0.16], daylight);

  const fogColor: Vec3 = isOutdoor ? skyBot : [0.04, 0.036, 0.052];
  // L3: Smooth outdoor exposure ramp across twilight (1.34 night -> 1.24 bright day)
  const exposure = isOutdoor ? 1.34 - 0.10 * smoothstep(0.18, 0.45, daylight) : 1.38;

  return {
    daylight,
    dusk,
    sunDir,
    skyTop,
    skyBot,
    horizonTint,
    keyDir,
    keyColor,
    hemiSky,
    hemiGround,
    fogColor,
    exposure,
    moonPhase,
    moonBrightness,
    starAlpha,
  };
}

// ---------- Reusable 3D Architectural Building Helpers ----------

function addVolumetricCone(
  vb: MeshBuilder,
  apexX: number,
  apexY: number,
  apexZ: number,
  rTop: number,
  rBot: number,
  height: number,
  color: string | Vec3,
  alpha: number,
): void {
  const cy = apexY - height * 0.5;
  vb.addCylinder(apexX, cy, apexZ, rBot, rTop, height, 18, {
    color,
    mat: MAT.EMISSIVE,
    emissive: alpha,
  }, undefined, false, false);
}

function addPendantLamp(
  mb: MeshBuilder,
  vb: MeshBuilder,
  lights: PointLight3D[],
  x: number,
  y: number,
  z: number,
  ceilingY: number,
  warm: boolean,
  coneAlpha: number,
  addLight = true,
  shadeColor = '#2a2f36',
  bulbColor = '#ffd47a',
): void {
  // Ceiling canopy + cord
  mb.addCylinder(x, ceilingY - 0.03, z, 0.07, 0.07, 0.06, 10, { color: '#24282e', mat: MAT.METAL, roughness: 0.4, metallic: 0.7 });
  const cordH = Math.max(0.1, ceilingY - y - 0.12);
  mb.addCylinder(x, y + 0.12 + cordH * 0.5, z, 0.012, 0.012, cordH, 6, { color: '#1b1d20', mat: MAT.MATTE, roughness: 0.8 });

  // Lathe-turned pendant shade + gleaming inner brass socket ring
  mb.addLathe(
    x,
    y,
    z,
    [
      [0.205, 0.0],
      [0.195, 0.018],
      [0.17, 0.06],
      [0.10, 0.15],
      [0.055, 0.21],
      [0.03, 0.23],
    ],
    16,
    { color: shadeColor, mat: MAT.METAL, roughness: 0.30, metallic: 0.68 },
  );
  mb.addCylinder(x, y + 0.06, z, 0.034, 0.034, 0.06, 10, { color: '#cfa84e', mat: MAT.METAL, roughness: 0.22, metallic: 0.9 });

  // Glowing Edison filament bulb
  mb.addEllipsoid(x, y - 0.02, z, 0.066, 0.088, 0.066, 12, 8, {
    color: warm ? bulbColor : '#e8eef5',
    mat: MAT.EMISSIVE,
    emissive: warm ? 2.15 : 1.35,
  });

  if (coneAlpha > 0.01) {
    addVolumetricCone(vb, x, y - 0.04, z, 0.14, 1.35, y - 0.12, warm ? '#ffca78' : '#eef4ff', coneAlpha);
  }
  if (addLight && lights.length < 8) {
    lights.push({
      pos: [x, y - 0.12, z],
      radius: 5.8,
      color: hexToRgb(warm ? '#ffbe6b' : '#f2f5ff'),
      intensity: warm ? 2.4 : 1.4,
    });
  }
}

function addWallSconce(
  mb: MeshBuilder,
  x: number,
  y: number,
  z: number,
  sideDir: 1 | -1, // +1 on left wall facing +X, -1 on right wall facing -X
  warm: boolean,
): void {
  const brass = { color: '#cfa84e', mat: MAT.METAL, roughness: 0.22, metallic: 0.9 };
  // Brass wall backplate
  mb.addCylinder(x, y, z, 0.075, 0.075, 0.03, 12, brass, [0, 0, Math.PI * 0.5]);
  // Curved support arm
  mb.addLimb([x + sideDir * 0.01, y, z], [x + sideDir * 0.14, y + 0.04, z], 0.012, 0.012, 6, brass, false);
  // Brass cup collar
  mb.addCylinder(x + sideDir * 0.14, y + 0.05, z, 0.038, 0.048, 0.04, 10, brass);
  // Opal fluted glass shade
  mb.addCylinder(x + sideDir * 0.14, y + 0.17, z, 0.046, 0.068, 0.20, 12, {
    color: warm ? '#ffe4a6' : '#dfe7ef',
    mat: warm ? MAT.EMISSIVE : MAT.CERAMIC,
    emissive: warm ? 1.45 : 0,
    roughness: 0.22,
  });
}

function addPottedPlant(mb: MeshBuilder, x: number, y: number, z: number, scale = 1, seed = 1): void {
  // Lathe glazed artisanal terracotta / ceramic planter with rim lip
  const glazeCols = ['#b55d3b', '#3f626a', '#c9b89e', '#8f4c38'];
  const potCol = glazeCols[Math.abs(Math.floor(seed * 7)) % glazeCols.length];
  mb.addLathe(
    x,
    y,
    z,
    [
      [0.0, 0.0],
      [0.18 * scale, 0.0],
      [0.21 * scale, 0.16 * scale],
      [0.24 * scale, 0.35 * scale],
      [0.265 * scale, 0.39 * scale],
      [0.255 * scale, 0.43 * scale],
      [0.20 * scale, 0.43 * scale],
      [0.18 * scale, 0.38 * scale],
    ],
    14,
    { color: potCol, mat: MAT.CERAMIC, roughness: 0.24 },
  );
  // Rich dark soil disk
  mb.addDisk(x, y + 0.38 * scale, z, 0.19 * scale, 0.19 * scale, 12, { color: '#2b2016', mat: MAT.MATTE, roughness: 0.95 });
  // Furrowed bark branched trunk (roughness: 0.88 -> Layer 6 bark) + airy 3D botanical sprig canopy!
  const barkMat: MatSpec = { color: '#4d3724', mat: MAT.WOOD_DARK, roughness: 0.88 };
  mb.addLimb([x, y + 0.36 * scale, z], [x + 0.02 * scale, y + 0.84 * scale, z], 0.032 * scale, 0.016 * scale, 6, barkMat, false);
  mb.addLimb([x, y + 0.56 * scale, z], [x - 0.15 * scale, y + 0.78 * scale, z + 0.09 * scale], 0.018 * scale, 0.009 * scale, 5, barkMat, false);
  mb.addLimb([x, y + 0.60 * scale, z], [x + 0.15 * scale, y + 0.80 * scale, z - 0.08 * scale], 0.018 * scale, 0.009 * scale, 5, barkMat, false);
  mb.addLimb([x, y + 0.66 * scale, z], [x - 0.04 * scale, y + 0.92 * scale, z - 0.12 * scale], 0.014 * scale, 0.008 * scale, 5, barkMat, false);
  mb.addBotanicalCanopy(x, y + 0.94 * scale, z, 0.30 * scale, 0.27 * scale, 0.29 * scale, seed, { color: '#3b7c4a', roughness: 0.62 }, 0.18, 14);
  mb.addBotanicalCanopy(x - 0.15 * scale, y + 0.80 * scale, z + 0.10 * scale, 0.20 * scale, 0.17 * scale, 0.19 * scale, seed + 2.3, { color: '#4d9258', roughness: 0.60 }, 0.16, 9);
  mb.addBotanicalCanopy(x + 0.15 * scale, y + 0.81 * scale, z - 0.08 * scale, 0.20 * scale, 0.17 * scale, 0.18 * scale, seed + 4.7, { color: '#2f6a3d', roughness: 0.62 }, 0.16, 9);
}

function addBookshelf(mb: MeshBuilder, cx: number, z: number, width: number, height: number, rows: number, seed: number): void {
  const depth = 0.46;
  const wood = { color: '#4c3220', mat: MAT.WOOD_DARK, roughness: 0.52 };
  const backWood = { color: '#2c1c12', mat: MAT.WOOD_DARK, roughness: 0.75 };
  // Back panel + sides + top/bottom crown
  mb.addBox(cx, height * 0.5, z - depth * 0.44, width, height, 0.05, backWood);
  mb.addBox(cx - width * 0.48, height * 0.5, z, 0.08, height, depth, wood);
  mb.addBox(cx + width * 0.48, height * 0.5, z, 0.08, height, depth, wood);
  mb.addBeveledBox(cx, height + 0.04, z + 0.02, width + 0.10, 0.09, depth + 0.06, 0.02, wood);
  mb.addBox(cx, 0.06, z, width, 0.12, depth, wood);

  const bookColors = ['#c94a3f', '#4285b4', '#d8a638', '#4f8c5c', '#9c6ade', '#d8ff3e', '#d67852', '#5bc0eb'];
  const usableH = height - 0.26;
  const rowH = usableH / rows;
  const innerW = width - 0.22;
  const booksPerRow = Math.max(5, Math.floor(innerW / 0.13));
  const bw = innerW / booksPerRow;

  for (let r = 0; r < rows; r++) {
    const sy = 0.16 + r * rowH;
    mb.addBox(cx, sy, z, innerW + 0.06, 0.04, depth - 0.04, wood);
    for (let b = 0; b < booksPerRow; b++) {
      const hsh = hash32(seed * 97 + r * 31 + b * 13);
      if (hsh % 9 === 0) continue; // natural occasional gap
      const bh = rowH * (0.58 + (hsh % 25) * 0.011);
      const bd = 0.26 + (hsh % 7) * 0.015;
      const bx = cx - innerW * 0.5 + (b + 0.5) * bw;
      const tilt = hsh % 11 === 0 ? 0.12 : 0;
      mb.addBox(
        bx,
        sy + 0.02 + bh * 0.5,
        z + 0.02,
        bw * 0.84,
        bh,
        bd,
        { color: bookColors[hsh % bookColors.length], mat: MAT.MATTE, roughness: 0.65 },
        tilt ? [0, 0, tilt] : undefined,
      );
    }
  }
}

function addChair(mb: MeshBuilder, x: number, z: number, yaw: number, woodHex = '#5b3d28', cushionHex = '#7c4c38'): void {
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  const pt = (lx: number, ly: number, lz: number): Vec3 => [x + lx * cy + lz * sy, ly, z - lx * sy + lz * cy];
  const wood = { color: woodHex, mat: MAT.WOOD_DARK, roughness: 0.44 };
  const cush = { color: cushionHex, mat: MAT.FABRIC, roughness: 0.82 };

  // Seat + plush cushion
  mb.addBeveledBox(x, 0.47, z, 0.50, 0.065, 0.48, 0.016, wood, [0, yaw, 0]);
  mb.addBeveledBox(x, 0.515, z, 0.44, 0.052, 0.42, 0.020, cush, [0, yaw, 0]);
  // 4 tapered turned legs + full H-pattern cross-stretchers & front footrest rung for craftsman silhouette
  for (const [lx, lz] of [[-0.20, -0.19], [0.20, -0.19], [-0.20, 0.19], [0.20, 0.19]]) {
    const p = pt(lx, 0.23, lz);
    mb.addCylinder(p[0], p[1], p[2], 0.020, 0.027, 0.46, 8, wood);
  }
  const sL = pt(-0.20, 0.16, 0), sR = pt(0.20, 0.16, 0), sCross = pt(0, 0.16, 0), sFront = pt(0, 0.185, 0.19);
  mb.addBox(sL[0], sL[1], sL[2], 0.024, 0.024, 0.36, wood, [0, yaw, 0]);
  mb.addBox(sR[0], sR[1], sR[2], 0.024, 0.024, 0.36, wood, [0, yaw, 0]);
  mb.addBox(sCross[0], sCross[1], sCross[2], 0.38, 0.022, 0.022, wood, [0, yaw, 0]);
  mb.addBox(sFront[0], sFront[1], sFront[2], 0.38, 0.020, 0.020, wood, [0, yaw, 0]);
  // Backrest posts + slatted spindle rail + curved top crest
  for (const lx of [-0.20, 0.20]) {
    const p = pt(lx, 0.74, -0.21);
    mb.addCylinder(p[0], p[1], p[2], 0.024, 0.021, 0.52, 8, wood);
  }
  for (const sx of [-0.08, 0.0, 0.08]) {
    const sp = pt(sx, 0.67, -0.21);
    mb.addCylinder(sp[0], sp[1], sp[2], 0.011, 0.011, 0.32, 6, wood);
  }
  const back = pt(0, 0.87, -0.21);
  mb.addBeveledBox(back[0], back[1], back[2], 0.47, 0.19, 0.046, 0.016, wood, [0, yaw, 0]);
}

function addTableCaddy3D(
  mb: MeshBuilder,
  x: number,
  y: number,
  z: number,
  accentHex = '#7c4c38',
  includeMenu = true,
): void {
  const caddyWood: MatSpec = { color: '#543822', mat: MAT.WOOD_DARK, roughness: 0.40 };
  const capMetal: MatSpec = { color: '#cfd6de', mat: MAT.METAL, roughness: 0.20, metallic: 0.88 };
  mb.addBox(x, y + 0.012, z, 0.125, 0.024, 0.09, caddyWood);
  // Folded napkin stack
  mb.addBox(x - 0.028, y + 0.038, z, 0.052, 0.036, 0.068, { color: accentHex, mat: MAT.FABRIC, roughness: 0.86 });
  // Glass salt & pepper shakers with brushed steel caps
  for (const sz of [-0.02, 0.02]) {
    mb.addCylinder(x + 0.032, y + 0.042, z + sz, 0.012, 0.011, 0.040, 8, {
      color: sz < 0 ? '#f2efe8' : '#5e5248',
      mat: MAT.GLASS_BOTTLE,
      roughness: 0.12,
    });
    mb.addCylinder(x + 0.032, y + 0.066, z + sz, 0.011, 0.010, 0.010, 8, capMetal);
  }
  if (includeMenu) {
    mb.addBox(x - 0.008, y + 0.074, z - 0.028, 0.082, 0.10, 0.012, {
      color: '#efe9dc',
      mat: MAT.MATTE,
      roughness: 0.72,
    }, [-0.14, 0.12, 0]);
  }
}

function addTable(mb: MeshBuilder, x: number, z: number, radius: number, height: number, topColor = '#5b3f29', legColor = '#282c32'): void {
  mb.addCylinder(x, height, z, radius, radius * 1.01, 0.058, 22, { color: topColor, mat: MAT.WOOD_DARK, roughness: 0.30 });
  // Subtle rounded rim lip around tabletop for crisp specular edge catchlight
  mb.addTorus(x, height + 0.004, z, radius, 0.018, 24, 8, { color: topColor, mat: MAT.WOOD_DARK, roughness: 0.26 });
  mb.addLathe(
    x,
    0,
    z,
    [
      [0.0, 0.0],
      [radius * 0.50, 0.0],
      [radius * 0.46, 0.035],
      [radius * 0.26, 0.065],
      [0.072, 0.13],
      [0.056, height - 0.08],
      [0.145, height - 0.025],
    ],
    16,
    { color: legColor, mat: MAT.METAL, roughness: 0.34, metallic: 0.70 },
  );
}

function addHomeBed3D(
  mb: MeshBuilder,
  x: number,
  z: number,
  facingX: 1 | -1, // headboard at x - facingX * 0.92
  duvetHex: string,
  style?: { woodHex?: string; headWoodHex?: string; throwHex?: string; sheetHex?: string },
): { bedTopY: number; pillow: { x: number; y: number; z: number; topY: number }; blanketEdgeX: number } {
  const bedW = 1.92;
  const bedD = 1.24;
  const woodHex = style?.woodHex ?? '#4f3723';
  const headWoodHex = style?.headWoodHex ?? shiftHue(woodHex, 4, 1.02, 1.16);
  const wood = { color: woodHex, mat: MAT.WOOD_DARK, roughness: 0.44 };
  const headWood = { color: headWoodHex, mat: MAT.WOOD_DARK, roughness: 0.38 };
  const brass = { color: '#cfa84e', mat: MAT.METAL, roughness: 0.24, metallic: 0.88 };
  // Frame & 4 turned wooden feet
  mb.addBeveledBox(x, 0.24, z, bedW, 0.22, bedD, 0.025, wood);
  for (const sx of [-0.88, 0.88]) {
    for (const sz of [-0.54, 0.54]) {
      mb.addCylinder(x + sx, 0.07, z + sz, 0.038, 0.048, 0.14, 10, wood);
    }
  }
  // Craftsman Paneled Headboard with Corner Posts & Brass Finials
  const hbX = x - facingX * (bedW * 0.5 + 0.03);
  mb.addBeveledBox(hbX, 0.66, z, 0.10, 1.06, bedD + 0.08, 0.025, headWood);
  // Recessed raised molding trim on inner face of headboard
  mb.addBeveledBox(hbX + facingX * 0.045, 0.88, z, 0.03, 0.38, bedD - 0.18, 0.01, { color: shiftHue(woodHex, 2, 0.98, 1.08), mat: MAT.WOOD_DARK, roughness: 0.42 });
  mb.addBeveledBox(hbX, 1.20, z, 0.13, 0.055, bedD + 0.14, 0.018, wood);
  for (const sz of [-(bedD * 0.5 + 0.05), bedD * 0.5 + 0.05]) {
    mb.addCylinder(hbX, 0.64, z + sz, 0.048, 0.048, 1.26, 10, wood);
    mb.addEllipsoid(hbX, 1.30, z + sz, 0.052, 0.056, 0.052, 10, 8, brass);
  }
  // Footboard low corner posts
  const fbX = x + facingX * (bedW * 0.5 + 0.01);
  for (const sz of [-(bedD * 0.5 + 0.02), bedD * 0.5 + 0.02]) {
    mb.addCylinder(fbX, 0.26, z + sz, 0.038, 0.038, 0.52, 10, wood);
    mb.addEllipsoid(fbX, 0.54, z + sz, 0.042, 0.044, 0.042, 10, 8, brass);
  }
  // Mattress
  mb.addBeveledBox(x, 0.44, z, bedW - 0.08, 0.22, bedD - 0.08, 0.04, { color: '#dad4c8', mat: MAT.FABRIC, roughness: 0.88 });
  // Plush Duvet covering lower 72%
  mb.addBeveledBox(x + facingX * 0.20, 0.49, z, bedW * 0.72, 0.18, bedD - 0.04, 0.05, { color: duvetHex, mat: MAT.FABRIC, roughness: 0.86 });
  // Folded textured knit throw blanket across the foot of the bed
  mb.addBeveledBox(x + facingX * 0.62, 0.54, z, 0.44, 0.12, bedD + 0.02, 0.04, { color: style?.throwHex ?? '#c4ab8a', mat: MAT.FABRIC, roughness: 0.90 });
  // Folded-down crisp cream sheet cuff
  mb.addBeveledBox(x - facingX * 0.36, 0.56, z, 0.26, 0.07, bedD - 0.06, 0.025, { color: style?.sheetHex ?? '#efeae0', mat: MAT.FABRIC, roughness: 0.85 });
  // Two plush sleeping pillows + tailored rectangular accent throw cushion (no circular endcap facing camera)
  const pX = x - facingX * 0.68;
  mb.addEllipsoid(pX, 0.61, z - 0.28, 0.22, 0.11, 0.28, 12, 8, { color: '#f4f0e8', mat: MAT.FABRIC, roughness: 0.88 });
  mb.addEllipsoid(pX, 0.61, z + 0.28, 0.22, 0.11, 0.28, 12, 8, { color: '#f4f0e8', mat: MAT.FABRIC, roughness: 0.88 });
  mb.addBeveledBox(pX + facingX * 0.16, 0.60, z, 0.14, 0.11, 0.36, 0.04, { color: duvetHex, mat: MAT.FABRIC, roughness: 0.84 });
  return {
    bedTopY: 0.55,
    // G5 bed socket: the pillow nearest the room camera (z + 0.28), so the sleeper's body
    // lies on the near half of the bed and is not hidden behind an empty flat blanket.
    // Mattress top 0.55, pillow top 0.61 + 0.11.
    pillow: { x: x - facingX * 0.68, y: 0.61, z: z + 0.28, topY: 0.72 },
    blanketEdgeX: x + facingX * 0.02,
  };
}

function addNightstandLamp(
  mb: MeshBuilder,
  vb: MeshBuilder,
  lights: PointLight3D[],
  x: number,
  z: number,
  lit: boolean,
  woodHex = '#543d29',
  ceramicHex = '#2b4452',
): void {
  const brass = { color: '#d4af52', mat: MAT.METAL, roughness: 0.22, metallic: 0.90 };
  mb.addBeveledBox(x, 0.30, z, 0.56, 0.60, 0.50, 0.02, { color: woodHex, mat: MAT.WOOD_DARK, roughness: 0.46 });
  // Subtle recessed drawer face panels
  const panelHex = shiftHue(woodHex, 3, 1.02, 1.12);
  mb.addBeveledBox(x, 0.44, z + 0.245, 0.46, 0.20, 0.025, 0.008, { color: panelHex, mat: MAT.WOOD_DARK, roughness: 0.42 });
  mb.addBeveledBox(x, 0.20, z + 0.245, 0.46, 0.20, 0.025, 0.008, { color: panelHex, mat: MAT.WOOD_DARK, roughness: 0.42 });
  mb.addBeveledBox(x, 0.62, z, 0.62, 0.05, 0.55, 0.015, { color: shiftHue(woodHex, 5, 1.04, 1.22), mat: MAT.WOOD_DARK, roughness: 0.36 });
  // Brass drawer knobs
  mb.addEllipsoid(x, 0.44, z + 0.27, 0.024, 0.024, 0.024, 8, 6, brass);
  mb.addEllipsoid(x, 0.20, z + 0.27, 0.024, 0.024, 0.024, 8, 6, brass);
  // Bedside glazed ceramic tea mug on corner of nightstand
  mb.addMug(x + 0.19, 0.645, z + 0.14, 0.72, '#ebe4d8', 0.4);
  // Lathe glazed porcelain lamp base + brass neck + finial!
  mb.addLathe(
    x - 0.04,
    0.64,
    z - 0.02,
    [
      [0.0, 0.0],
      [0.105, 0.0],
      [0.125, 0.10],
      [0.11, 0.18],
      [0.068, 0.24],
      [0.038, 0.28],
    ],
    14,
    { color: ceramicHex, mat: MAT.CERAMIC, roughness: 0.16 },
  );
  mb.addCylinder(x - 0.04, 0.94, z - 0.02, 0.022, 0.026, 0.06, 10, brass);
  // Warm glowing pleated linen lamp shade + top brass finial
  mb.addCylinder(x - 0.04, 1.04, z - 0.02, 0.20, 0.13, 0.24, 16, {
    color: lit ? '#ffd98a' : '#9aa1a8',
    mat: lit ? MAT.EMISSIVE : MAT.FABRIC,
    emissive: lit ? 1.55 : 0,
    roughness: 0.75,
  });
  mb.addEllipsoid(x - 0.04, 1.18, z - 0.02, 0.022, 0.028, 0.022, 8, 6, brass);
  if (lit) {
    addVolumetricCone(vb, x - 0.04, 0.96, z - 0.02, 0.18, 0.78, 0.92, '#ffcb7a', 0.12);
    if (lights.length < 8) {
      lights.push({ pos: [x - 0.04, 1.08, z - 0.02], radius: 4.5, color: hexToRgb('#ffbe6e'), intensity: 2.0 });
    }
  }
}

function addWallClock3D(mb: MeshBuilder, x: number, y: number, z: number, radius = 0.28): void {
  // Bezel cylinder facing +Z (rotate X by +PI/2 so cylinder Y axis aligns with +Z)
  mb.addCylinder(x, y, z, radius + 0.042, radius + 0.042, 0.072, 22, { color: '#3b3026', mat: MAT.WOOD_DARK, roughness: 0.36 }, [Math.PI * 0.5, 0, 0]);
  mb.addTorus(x, y, z + 0.032, radius + 0.015, 0.014, 24, 8, { color: '#cfa84e', mat: MAT.METAL, roughness: 0.22, metallic: 0.88 }, [Math.PI * 0.5, 0, 0]);
  // Procedural live GLSL clock dial disk facing +Z
  mb.addQuad(x, y, z + 0.042, radius * 1.92, radius * 1.92, { color: '#efeae0', mat: MAT.CLOCK, roughness: 0.32 });
}

function addBottle(mb: MeshBuilder, x: number, y: number, z: number, color: string, hScale = 1, glow = 0.85): void {
  mb.addLathe(
    x,
    y,
    z,
    [
      [0.0, 0.0],
      [0.048, 0.0],
      [0.052, 0.16 * hScale],
      [0.044, 0.21 * hScale],
      [0.020, 0.26 * hScale],
      [0.018, 0.34 * hScale],
      [0.023, 0.35 * hScale],
      [0.016, 0.36 * hScale],
    ],
    12,
    { color, mat: MAT.GLASS_BOTTLE, roughness: 0.07, emissive: glow },
  );
  // Crisp cream distillery paper label wrap + metallic gold/crimson neck foil capsule!
  mb.addCylinder(x, y + 0.095 * hScale, z, 0.0535, 0.0535, 0.072 * hScale, 12, {
    color: '#efe7d4',
    mat: MAT.MATTE,
    roughness: 0.72,
  }, undefined, false, false);
  mb.addCylinder(x, y + 0.325 * hScale, z, 0.0205, 0.0215, 0.055 * hScale, 10, {
    color: '#cfa44c',
    mat: MAT.METAL,
    roughness: 0.24,
    metallic: 0.88,
  });
}

function addCandle(mb: MeshBuilder, lights: PointLight3D[], x: number, y: number, z: number, seed: number, addLight = false): void {
  // Turned brass candlestick saucer base
  mb.addLathe(
    x,
    y,
    z,
    [
      [0.0, 0.0],
      [0.068, 0.0],
      [0.062, 0.016],
      [0.026, 0.024],
      [0.042, 0.044],
      [0.036, 0.048],
    ],
    12,
    { color: '#cfa64a', mat: MAT.METAL, roughness: 0.22, metallic: 0.90 },
  );
  mb.addCylinder(x, y + 0.115, z, 0.030, 0.028, 0.15, 10, { color: '#f2ead8', mat: MAT.CERAMIC, roughness: 0.38 });
  mb.addEllipsoid(x, y + 0.23, z, 0.021, 0.055, 0.021, 8, 6, {
    color: '#ffbe52',
    mat: MAT.FLAME,
    emissive: 2.2,
    anim: seed,
  });
  if (addLight && lights.length < 8) {
    lights.push({ pos: [x, y + 0.27, z], radius: 3.2, color: hexToRgb('#ffaa48'), intensity: 1.4 });
  }
}

function emitIndoorShell(
  mb: MeshBuilder,
  opts: {
    wallHex: string;
    wallMat?: (typeof MAT)[keyof typeof MAT];
    wainscotHex?: string;
    floorHex: string;
    floorMat: (typeof MAT)[keyof typeof MAT];
    ceilingHex?: string;
    hasWindow?: boolean;
    curtainHex?: string;
    curtainState?: CurtainState;
    sconces?: boolean;
    sconcesWarm?: boolean;
    hasSign?: boolean;
    signIsNeon?: boolean;
    signAccent?: string;
    daylight?: number;
  },
): void {
  const roomW = 11.2;
  const roomD = 6.8;
  const wallH = 3.95;
  const backZ = -3.0;
  const wallSpec = { color: opts.wallHex, mat: opts.wallMat ?? MAT.PLASTER, roughness: 0.82 };
  const trimSpec = { color: opts.wainscotHex ?? '#2b241f', mat: MAT.WOOD_DARK, roughness: 0.44 };
  const shoeSpec = { color: shiftHue(opts.wainscotHex ?? '#2b241f', 0, 1.0, 0.84), mat: MAT.WOOD_DARK, roughness: 0.38 };
  const panelSpec = { color: opts.wainscotHex ?? '#2b241f', mat: MAT.WOOD_DARK, roughness: 0.52 };
  const dayBounce = clamp(opts.daylight ?? 0.5, 0, 1);

  // Solid architectural Floor Slab
  mb.addBox(0, -0.10, 0.2, roomW + 0.6, 0.20, roomD + 0.8, {
    color: opts.floorHex,
    mat: opts.floorMat,
    roughness: opts.floorMat === MAT.MARBLE ? 0.16 : 0.40,
  });

  void dayBounce;

  // Back Wall — genuinely recessed around the window opening when hasWindow is true!
  if (opts.hasWindow !== false) {
    const winW = 3.2;
    const winBottom = 1.15;
    const winTop = 2.85;
    const sideW = (roomW - winW) * 0.5;
    // Left wall slab
    mb.addBox(-winW * 0.5 - sideW * 0.5, wallH * 0.5, backZ - 0.16, sideW, wallH, 0.32, wallSpec);
    // Right wall slab
    mb.addBox(winW * 0.5 + sideW * 0.5, wallH * 0.5, backZ - 0.16, sideW, wallH, 0.32, wallSpec);
    // Below window slab
    mb.addBox(0, winBottom * 0.5, backZ - 0.16, winW, winBottom, 0.32, wallSpec);
    // Above window lintel slab
    mb.addBox(0, winTop + (wallH - winTop) * 0.5, backZ - 0.16, winW, wallH - winTop, 0.32, wallSpec);

    // Deeply recessed 3D Window Frame, Pediment Header, Mullions, Bevel Sill, & Parallax Portal Glass!
    const frameSpec = { color: '#3b434d', mat: MAT.WOOD_DARK, roughness: 0.40 };
    const winH = winTop - winBottom;
    const winCy = (winBottom + winTop) * 0.5;
    // Outer reveal casing + craftsman crown lintel
    mb.addBox(-winW * 0.5 + 0.04, winCy, backZ - 0.10, 0.09, winH, 0.24, frameSpec);
    mb.addBox(winW * 0.5 - 0.04, winCy, backZ - 0.10, 0.09, winH, 0.24, frameSpec);
    mb.addBox(0, winTop - 0.04, backZ - 0.10, winW, 0.09, 0.24, frameSpec);
    mb.addBeveledBox(0, winTop + 0.03, backZ + 0.02, winW + 0.24, 0.08, 0.12, 0.015, trimSpec);
    // Protruding beveled windowsill + under-sill apron molding
    mb.addBeveledBox(0, winBottom - 0.02, backZ + 0.04, winW + 0.26, 0.09, 0.30, 0.02, { color: '#4c5460', mat: MAT.WOOD_DARK, roughness: 0.36 });
    mb.addBox(0, winBottom - 0.085, backZ + 0.025, winW + 0.12, 0.05, 0.06, frameSpec);
    // Center vertical & horizontal 2-over-2 sash mullions
    mb.addBox(0, winCy, backZ - 0.16, 0.055, winH, 0.08, frameSpec);
    mb.addBox(0, winBottom + winH * 0.46, backZ - 0.16, winW, 0.05, 0.08, frameSpec);
    // 3D Parallax Window Portal Glass recessed inside!
    mb.addQuad(0, winCy, backZ - 0.22, winW - 0.10, winH - 0.10, {
      color: '#ffffff',
      mat: MAT.WINDOW_PORTAL,
      roughness: 0.08,
    });

    // Optional Architectural Brass Curtain Rod & Analytically Pleated Draped Curtains (EN2: open / ajar / closed)!
    const cState: CurtainState = opts.curtainState ?? 'open';
    const showCurtains = cState !== 'open' || Boolean(opts.curtainHex);
    if (showCurtains) {
      const drapeColor = opts.curtainHex ?? '#3d4550';
      const rodSpec = { color: '#c8a24a', mat: MAT.METAL, roughness: 0.24, metallic: 0.88 };
      const rodY = 2.95;
      const rodZ = backZ + 0.12;
      mb.addCylinder(0, rodY, rodZ, 0.018, 0.018, 4.10, 10, rodSpec, [0, 0, Math.PI * 0.5]);
      mb.addEllipsoid(-2.07, rodY, rodZ, 0.042, 0.042, 0.042, 10, 8, rodSpec);
      mb.addEllipsoid(2.07, rodY, rodZ, 0.042, 0.042, 0.042, 10, 8, rodSpec);
      // Support brackets
      for (const bx of [-1.88, 1.88]) {
        mb.addBox(bx, rodY, backZ + 0.05, 0.03, 0.05, 0.14, rodSpec);
      }
      const curtainMat = {
        color: drapeColor,
        mat: MAT.FABRIC,
        roughness: 0.86,
      };
      if (cState === 'closed') {
        // Closed: panels slide across to fully cover the 3.20m window reveal with center overlap
        mb.addDrapedCurtain(-0.94, rodY - 0.02, rodZ - 0.01, 2.04, 2.74, 7, 0.036, curtainMat);
        mb.addDrapedCurtain(0.94, rodY - 0.02, rodZ - 0.002, 2.04, 2.74, 7, 0.036, curtainMat);
      } else if (cState === 'ajar') {
        // Ajar: leaves a ~15% (0.48m) center slit across the 3.20m back window reveal
        mb.addDrapedCurtain(-1.05, rodY - 0.02, rodZ - 0.01, 1.72, 2.74, 6, 0.038, curtainMat);
        mb.addDrapedCurtain(1.05, rodY - 0.02, rodZ - 0.01, 1.72, 2.74, 6, 0.038, curtainMat);
      } else {
        // Open: tailored pleated fabric curtains framing the window cleanly!
        mb.addDrapedCurtain(-1.68, rodY - 0.02, rodZ - 0.01, 0.52, 2.74, 4, 0.042, curtainMat);
        mb.addDrapedCurtain(1.68, rodY - 0.02, rodZ - 0.01, 0.52, 2.74, 4, 0.042, curtainMat);
      }
    }
  } else {
    mb.addBox(0, wallH * 0.5, backZ - 0.16, roomW, wallH, 0.32, wallSpec);
  }

  // Left & Right Architectural Side Walls (extending forward to z=+2.1 for rich 3D framing!)
  const sideD = 5.3;
  const sideCz = backZ + sideD * 0.5 - 0.16;
  mb.addBox(-roomW * 0.5 + 0.12, wallH * 0.5, sideCz, 0.24, wallH, sideD, wallSpec);
  mb.addBox(roomW * 0.5 - 0.12, wallH * 0.5, sideCz, 0.24, wallH, sideD, wallSpec);

  // Stepped Baseboards + Shoe Molding + Wainscot Chair Rail + Craftsman Raised-Panel Wainscoting Frames!
  mb.addBox(0, 0.10, backZ + 0.03, roomW - 0.2, 0.20, 0.06, trimSpec);
  mb.addBox(0, 0.018, backZ + 0.068, roomW - 0.2, 0.036, 0.032, shoeSpec);
  mb.addBox(0, 0.208, backZ + 0.042, roomW - 0.2, 0.024, 0.072, shoeSpec);
  mb.addBox(0, 1.02, backZ + 0.025, roomW - 0.2, 0.065, 0.06, trimSpec);
  // Recessed raised wainscoting panels along the lower back wall
  for (let px = -4.6; px <= 4.65; px += 1.32) {
    mb.addBeveledBox(px, 0.60, backZ + 0.016, 1.08, 0.56, 0.032, 0.012, panelSpec);
  }
  // Side wall stepped baseboards, shoe molding, chair rails, & wainscoting panels
  mb.addBox(-roomW * 0.5 + 0.26, 0.10, sideCz, 0.06, 0.20, sideD, trimSpec);
  mb.addBox(roomW * 0.5 - 0.26, 0.10, sideCz, 0.06, 0.20, sideD, trimSpec);
  mb.addBox(-roomW * 0.5 + 0.298, 0.018, sideCz, 0.032, 0.036, sideD, shoeSpec);
  mb.addBox(roomW * 0.5 - 0.298, 0.018, sideCz, 0.032, 0.036, sideD, shoeSpec);
  mb.addBox(-roomW * 0.5 + 0.272, 0.208, sideCz, 0.072, 0.024, sideD, shoeSpec);
  mb.addBox(roomW * 0.5 - 0.272, 0.208, sideCz, 0.072, 0.024, sideD, shoeSpec);
  mb.addBox(-roomW * 0.5 + 0.255, 1.02, sideCz, 0.06, 0.065, sideD, trimSpec);
  mb.addBox(roomW * 0.5 - 0.255, 1.02, sideCz, 0.06, 0.065, sideD, trimSpec);
  for (let pz = -2.1; pz <= 1.25; pz += 1.35) {
    mb.addBeveledBox(-roomW * 0.5 + 0.248, 0.60, pz, 0.032, 0.56, 1.08, 0.012, panelSpec);
    mb.addBeveledBox(roomW * 0.5 - 0.248, 0.60, pz, 0.032, 0.56, 1.08, 0.012, panelSpec);
  }

  // Optional Architectural Brass Side-Wall Sconces
  if (opts.sconces) {
    addWallSconce(mb, -roomW * 0.5 + 0.26, 2.15, -0.35, 1, opts.sconcesWarm ?? true);
    addWallSconce(mb, roomW * 0.5 - 0.26, 2.15, -0.35, -1, opts.sconcesWarm ?? true);
  }

  // Ceiling slab + Architectural Timber/Steel Ceiling Beams + Perimeter Crown Molding + Recessed Downlight Cans!
  mb.addBox(0, wallH + 0.10, sideCz, roomW + 0.2, 0.20, sideD + 0.3, {
    color: opts.ceilingHex ?? '#16181e',
    mat: MAT.PLASTER,
    roughness: 0.9,
  });
  for (let bx = -3.8; bx <= 3.85; bx += 2.53) {
    mb.addBox(bx, wallH - 0.07, sideCz, 0.16, 0.16, sideD, trimSpec);
  }
  const canBaffle: MatSpec = { color: '#24272d', mat: MAT.METAL, roughness: 0.34, metallic: 0.80 };
  const canGlow: MatSpec = { color: '#ffe0a3', mat: MAT.EMISSIVE, emissive: 1.35 };
  for (const [cxCan, czCan] of [[-3.15, -1.85], [3.15, -1.85], [-3.15, 0.68], [3.15, 0.68]] as [number, number][]) {
    mb.addTorus(cxCan, wallH - 0.012, czCan, 0.088, 0.016, 12, 4, canBaffle);
    mb.addDisk(cxCan, wallH - 0.016, czCan, 0.076, 0.076, 12, canGlow, [Math.PI, 0, 0]);
  }
  // Stepped crown molding across back & side wall tops
  mb.addBox(0, wallH - 0.06, backZ + 0.05, roomW - 0.2, 0.12, 0.10, trimSpec);
  mb.addBox(-roomW * 0.5 + 0.28, wallH - 0.06, sideCz, 0.10, 0.12, sideD, trimSpec);
  mb.addBox(roomW * 0.5 - 0.28, wallH - 0.06, sideCz, 0.10, 0.12, sideD, trimSpec);

  // 3D Venue Signboard above window with glowing neon/accent trim!
  if (opts.hasSign !== false) {
    const sy = 3.28;
    const sz = backZ + 0.10;
    const sw = 2.85;
    const sh = 0.44;
    const accent = opts.signAccent ?? (opts.signIsNeon ? '#ff6ec7' : '#d8ff3e');
    // Outer beveled signboard casing
    mb.addBeveledBox(0, sy, sz - 0.04, sw + 0.14, sh + 0.12, 0.09, 0.02, {
      color: opts.signIsNeon ? '#26122c' : '#14191f',
      mat: MAT.METAL,
      roughness: 0.35,
      metallic: 0.5,
    });
    // Glowing neon tube border rails (top, bottom, left, right)
    const tube = { color: accent, mat: MAT.EMISSIVE, emissive: opts.signIsNeon ? 1.85 : 1.15 };
    mb.addCylinder(0, sy + sh * 0.5 + 0.03, sz + 0.015, 0.016, 0.016, sw + 0.06, 8, tube, [0, 0, Math.PI * 0.5]);
    mb.addCylinder(0, sy - sh * 0.5 - 0.03, sz + 0.015, 0.016, 0.016, sw + 0.06, 8, tube, [0, 0, Math.PI * 0.5]);
    mb.addCylinder(-sw * 0.5 - 0.03, sy, sz + 0.015, 0.016, 0.016, sh + 0.06, 8, tube);
    mb.addCylinder(sw * 0.5 + 0.03, sy, sz + 0.015, 0.016, 0.016, sh + 0.06, 8, tube);
    // Textured crisp Venue Title face
    mb.addQuad(0, sy, sz + 0.016, sw, sh, {
      color: '#ffffff',
      mat: MAT.SIGNBOARD,
      emissive: opts.signIsNeon ? 1.25 : 1.05,
    });
  }
}

function emitSprigBladePair(
  mb: MeshBuilder,
  stemPos: Vec3,
  tipPos: Vec3,
  halfWidth: number,
  domeCenter: Vec3,
  rgb: Vec3,
  windWeight: number,
  rollOffset = 0.24,
): void {
  const diff: Vec3 = [tipPos[0] - stemPos[0], tipPos[1] - stemPos[1], tipPos[2] - stemPos[2]];
  const len = Math.hypot(diff[0], diff[1], diff[2]);
  if (len < 1e-4) return;
  const tipDir: Vec3 = [diff[0] / len, diff[1] / len, diff[2] / len];
  const refUp: Vec3 = Math.abs(tipDir[1]) < 0.92 ? [0, 1, 0] : [1, 0, 0];
  const tanA = v3Norm([
    refUp[1] * tipDir[2] - refUp[2] * tipDir[1],
    refUp[2] * tipDir[0] - refUp[0] * tipDir[2],
    refUp[0] * tipDir[1] - refUp[1] * tipDir[0],
  ]);
  const tanB = v3Norm([
    tipDir[1] * tanA[2] - tipDir[2] * tanA[1],
    tipDir[2] * tanA[0] - tipDir[0] * tanA[2],
    tipDir[0] * tanA[1] - tipDir[1] * tanA[0],
  ]);

  for (let c = 0; c < 2; c++) {
    const roll = rollOffset + (c === 0 ? -0.36 : 0.36);
    const cR = Math.cos(roll);
    const sR = Math.sin(roll);
    const right: Vec3 = [
      tanA[0] * cR + tanB[0] * sR,
      tanA[1] * cR + tanB[1] * sR,
      tanA[2] * cR + tanB[2] * sR,
    ];
    const faceN = v3Norm([
      right[1] * tipDir[2] - right[2] * tipDir[1],
      right[2] * tipDir[0] - right[0] * tipDir[2],
      right[0] * tipDir[1] - right[1] * tipDir[0],
    ]);
    const corners: [Vec3, number, number][] = [
      [[stemPos[0] - right[0] * halfWidth, stemPos[1] - right[1] * halfWidth, stemPos[2] - right[2] * halfWidth], 0, 0],
      [[stemPos[0] + right[0] * halfWidth, stemPos[1] + right[1] * halfWidth, stemPos[2] + right[2] * halfWidth], 1, 0],
      [[tipPos[0] + right[0] * halfWidth, tipPos[1] + right[1] * halfWidth, tipPos[2] + right[2] * halfWidth], 1, 1],
      [[tipPos[0] - right[0] * halfWidth, tipPos[1] - right[1] * halfWidth, tipPos[2] - right[2] * halfWidth], 0, 1],
    ];
    const base = mb.vertexCount;
    for (let k = 0; k < 4; k++) {
      const [vk, u, v] = corners[k];
      const dv: Vec3 = [vk[0] - domeCenter[0], vk[1] - domeCenter[1], vk[2] - domeCenter[2]];
      const dLen = Math.hypot(dv[0], dv[1], dv[2]);
      const domeN: Vec3 = dLen > 1e-5 ? [dv[0] / dLen, dv[1] / dLen, dv[2] / dLen] : [0, 1, 0];
      const fSign = faceN[0] * domeN[0] + faceN[1] * domeN[1] + faceN[2] * domeN[2] < 0 ? -1 : 1;
      const vn = v3Norm([
        domeN[0] * 0.70 + faceN[0] * fSign * 0.30,
        domeN[1] * 0.70 + faceN[1] * fSign * 0.30,
        domeN[2] * 0.70 + faceN[2] * fSign * 0.30,
      ]);
      const tipBoost = 0.88 + 0.22 * v;
      mb.pushVertex(
        vk[0], vk[1], vk[2],
        vn[0], vn[1], vn[2],
        u, v,
        Math.min(1, rgb[0] * tipBoost),
        Math.min(1, rgb[1] * tipBoost),
        Math.min(1, rgb[2] * tipBoost),
        MAT.FOLIAGE, 0.58, 0.77, 0.0, windWeight * (0.45 + 0.55 * v),
      );
    }
    mb.pushQuad(base, base + 1, base + 2, base + 3);
    mb.pushQuad(base, base + 3, base + 2, base + 1);
  }
}

function addParkTree(
  mb: MeshBuilder,
  x: number,
  y: number,
  z: number,
  scale: number,
  seed: number,
  daylight: number,
  kit?: RegionKit,
  regionHint?: number,
): void {
  const style = kit?.treeStyle ?? 'oak';
  const isMountain = style === 'spruce' || kit?.zone === 'mountain' || regionHint === 0;
  const isCoastal = style === 'palmetto' || kit?.zone === 'coastal' || regionHint === 1;
  const cMain = daylight > 0.25 ? (kit?.foliageMainHex ?? '#356f3f') : '#1b3824';
  const cHi = daylight > 0.25 ? (kit?.foliageHiHex ?? '#48884f') : '#23472e';
  const cDeep = daylight > 0.25 ? (kit?.foliageDeepHex ?? '#265830') : '#142c1c';
  const seedAbs = Math.abs(seed);

  // Rich soil collar at base of every tree
  mb.addDisk(x, y + 0.015, z, 0.32 * scale, 0.32 * scale, 10, {
    color: '#2a1f16',
    mat: MAT.MATTE,
    roughness: 0.95,
  });

  if (isCoastal) {
    const isLiveOak = scale >= 0.70 && Math.round(seedAbs * 10) % 3 === 1;
    if (isLiveOak) {
      // CL1 Coastal Southern Live Oak: stout buttressed root flare, wide sweeping limbs (roughness: 0.88) & draping Spanish moss sprigs!
      const trunkH = 1.92 * scale;
      const oakBark: MatSpec = { color: '#453629', mat: MAT.WOOD_DARK, roughness: 0.88 };
      for (let r = 0; r < 5; r++) {
        const ra = (r / 5) * Math.PI * 2 + seedAbs * 0.7;
        mb.addLimb(
          [x + Math.cos(ra) * 0.36 * scale, y, z + Math.sin(ra) * 0.36 * scale],
          [x + Math.cos(ra) * 0.08 * scale, y + 0.36 * scale, z + Math.sin(ra) * 0.08 * scale],
          0.075 * scale,
          0.095 * scale,
          6,
          oakBark,
          false,
        );
      }
      mb.addCylinder(x, y + trunkH * 0.5, z, 0.22 * scale, 0.14 * scale, trunkH, 10, oakBark);
      const limbDirs: [number, number, number][] = [
        [-0.95, 0.82, 0.35],
        [0.98, 0.78, -0.32],
        [0.28, 0.88, 0.92],
        [-0.32, 0.86, -0.88],
      ];
      const mossRgb = hexToRgb(daylight > 0.25 ? '#7c8c76' : '#354236');
      for (let lb = 0; lb < limbDirs.length; lb++) {
        const [lx, ly, lz] = limbDirs[lb];
        const endPt: Vec3 = [x + lx * scale, y + trunkH * 0.72 + ly * scale, z + lz * scale];
        mb.addLimb([x, y + trunkH * 0.68, z], endPt, 0.11 * scale, 0.048 * scale, 7, oakBark, false);
        mb.addBotanicalCanopy(
          endPt[0],
          endPt[1] + 0.24 * scale,
          endPt[2],
          0.98 * scale,
          0.66 * scale,
          0.96 * scale,
          seed + lb * 2.3,
          { color: lb % 2 === 0 ? cMain : cHi, roughness: 0.62 },
          0.66,
          28,
        );
        // Pendulous Spanish moss sprigs hanging beneath sweeping live oak boughs!
        const mx = x + lx * 0.68 * scale;
        const my = y + trunkH * 0.68 + ly * 0.62 * scale;
        const mz = z + lz * 0.68 * scale;
        emitSprigBladePair(
          mb,
          [mx, my + 0.04 * scale, mz],
          [mx, my - 0.68 * scale, mz],
          0.16 * scale,
          [x, y + trunkH, z],
          mossRgb,
          0.92,
          lb * 0.7,
        );
      }
      mb.addBotanicalCanopy(x, y + trunkH + 0.68 * scale, z, 1.42 * scale, 0.86 * scale, 1.36 * scale, seed + 9.1, { color: cHi, roughness: 0.60 }, 0.74, 38);
      return;
    }

    // CL1 Coastal / Lowcountry Sabal Palmetto: flared root boot, ringed fibrous trunk (roughness: 0.88) + 14 arching palm frond sprig blades!
    const trunkH = 2.42 * scale;
    const leanX = Math.sin(seed * 1.7) * 0.18 * scale;
    const palmBark: MatSpec = { color: '#6b5a48', mat: MAT.WOOD_DARK, roughness: 0.88 };
    const ringBark: MatSpec = { color: '#544536', mat: MAT.WOOD_DARK, roughness: 0.89 };
    mb.addCylinder(x, y + 0.10 * scale, z, 0.21 * scale, 0.15 * scale, 0.20 * scale, 8, ringBark);
    mb.addLimb([x, y, z], [x + leanX, y + trunkH, z], 0.155 * scale, 0.112 * scale, 10, palmBark, false);
    for (let ring = 1; ring <= 6; ring++) {
      const f = ring / 7;
      mb.addTorus(x + leanX * f, y + trunkH * f, z, 0.138 * scale * (1 - f * 0.16), 0.016 * scale, 10, 4, ringBark);
    }
    const cx = x + leanX;
    const cy = y + trunkH;
    const frondMainRgb = hexToRgb(cMain);
    const frondHiRgb = hexToRgb(cHi);
    const frondCount = 14;
    for (let f = 0; f < frondCount; f++) {
      const upperTier = f >= 8;
      const a = (f / frondCount) * Math.PI * 2 + seedAbs * 0.63;
      const reach = (upperTier ? 0.76 : 1.04) * scale;
      const rise = (upperTier ? 0.56 : 0.28) * scale;
      const droopTipY = cy + (upperTier ? 0.34 : -0.14) * scale;
      const midPt: Vec3 = [cx + Math.cos(a) * reach * 0.48, cy + rise, z + Math.sin(a) * reach * 0.48];
      const tipPt: Vec3 = [cx + Math.cos(a) * reach, droopTipY, z + Math.sin(a) * reach];
      mb.addLimb([cx, cy + 0.04 * scale, z], midPt, 0.022 * scale, 0.012 * scale, 5, palmBark, false);
      emitSprigBladePair(
        mb,
        [cx + Math.cos(a) * 0.14 * scale, cy + rise * 0.42, z + Math.sin(a) * 0.14 * scale],
        tipPt,
        0.26 * scale,
        [cx, cy - 0.18 * scale, z],
        upperTier ? frondHiRgb : frondMainRgb,
        0.86,
        0.32 + (f % 3) * 0.12,
      );
    }
    mb.addBotanicalCanopy(cx, cy + 0.22 * scale, z, 0.38 * scale, 0.30 * scale, 0.38 * scale, seed, { color: cHi, roughness: 0.60 }, 0.78, 8);
    return;
  }

  if (isMountain) {
    // CL1 Mountain (Asheville, Greenville, Spartanburg): Spreading Red Maple / Southern Mountain Oak with 4 root flares & 4 forked limbs!
    const trunkH = 2.08 * scale;
    const mapleBark: MatSpec = { color: '#463222', mat: MAT.WOOD_DARK, roughness: 0.88 };
    mb.addTorus(x, y + 0.045 * scale, z, 0.28 * scale, 0.048 * scale, 10, 5, {
      color: kit?.planterHex ?? '#6b655c',
      mat: MAT.PLASTER,
      roughness: 0.86,
    });
    for (let r = 0; r < 4; r++) {
      const ra = (r / 4) * Math.PI * 2 + seedAbs * 0.85;
      mb.addLimb(
        [x + Math.cos(ra) * 0.28 * scale, y, z + Math.sin(ra) * 0.28 * scale],
        [x + Math.cos(ra) * 0.06 * scale, y + 0.34 * scale, z + Math.sin(ra) * 0.06 * scale],
        0.058 * scale,
        0.082 * scale,
        5,
        mapleBark,
        false,
      );
    }
    mb.addCylinder(x, y + trunkH * 0.48, z, 0.185 * scale, 0.115 * scale, trunkH * 0.96, 10, mapleBark);

    const isRedMapleTint = daylight > 0.25 && Math.floor(seedAbs * 3) % 3 === 0;
    const crownSunHex = isRedMapleTint ? shiftHue(cHi, -18, 1.15, 1.08) : cHi;
    const mtnLimbs: [number, number, number][] = [
      [-0.68, 0.62, 0.34],
      [0.72, 0.66, -0.30],
      [0.26, 0.72, 0.66],
      [-0.30, 0.68, -0.64],
    ];
    for (let lb = 0; lb < 4; lb++) {
      const [lx, ly, lz] = mtnLimbs[lb];
      const forkBaseY = y + trunkH * (0.68 + (lb % 2) * 0.07);
      const endPt: Vec3 = [x + lx * scale, forkBaseY + ly * scale, z + lz * scale];
      mb.addLimb([x, forkBaseY, z], endPt, 0.092 * scale, 0.042 * scale, 6, mapleBark, false);
      mb.addBotanicalCanopy(
        endPt[0],
        endPt[1] + 0.22 * scale,
        endPt[2],
        0.92 * scale,
        0.74 * scale,
        0.90 * scale,
        seed + lb * 2.1,
        { color: lb % 2 === 0 ? cMain : cDeep, roughness: 0.62 },
        0.64,
        28,
      );
    }
    mb.addBotanicalCanopy(x, y + trunkH + 0.76 * scale, z, 1.34 * scale, 0.98 * scale, 1.28 * scale, seed + 8.4, { color: crownSunHex, roughness: 0.60 }, 0.76, 38);
    return;
  }

  // CL1 Piedmont / Midlands: Layered Willow Oak / Flowering Dogwood with root flare & 4 forked boughs (roughness: 0.88)
  const trunkH = 2.02 * scale;
  const trunkMat: MatSpec = { color: '#4d3624', mat: MAT.WOOD_DARK, roughness: 0.88 };
  for (let r = 0; r < 4; r++) {
    const ra = (r / 4) * Math.PI * 2 + seedAbs * 0.55;
    mb.addLimb(
      [x + Math.cos(ra) * 0.27 * scale, y, z + Math.sin(ra) * 0.27 * scale],
      [x + Math.cos(ra) * 0.06 * scale, y + 0.30 * scale, z + Math.sin(ra) * 0.06 * scale],
      0.055 * scale,
      0.078 * scale,
      5,
      trunkMat,
      false,
    );
  }
  mb.addCylinder(x, y + trunkH * 0.48, z, 0.18 * scale, 0.11 * scale, trunkH * 0.96, 10, trunkMat);

  const isDogwood = daylight > 0.25 && Math.floor(seedAbs * 5) % 4 === 0;
  const topCrownHex = isDogwood ? shiftHue(cHi, 10, 0.78, 1.18) : cHi;
  const piedLimbs: [number, number, number][] = [
    [-0.62, 0.58, 0.28],
    [0.65, 0.62, -0.26],
    [0.24, 0.66, 0.60],
    [-0.26, 0.64, -0.58],
  ];
  for (let lb = 0; lb < 4; lb++) {
    const [lx, ly, lz] = piedLimbs[lb];
    const forkY = y + trunkH * (0.70 + (lb % 2) * 0.06);
    const endPt: Vec3 = [x + lx * scale, forkY + ly * scale, z + lz * scale];
    mb.addLimb([x, forkY, z], endPt, 0.088 * scale, 0.040 * scale, 6, trunkMat, false);
    mb.addBotanicalCanopy(
      endPt[0],
      endPt[1] + 0.20 * scale,
      endPt[2],
      0.88 * scale,
      0.68 * scale,
      0.86 * scale,
      seed + lb * 1.9,
      { color: lb % 2 === 0 ? cMain : cDeep, roughness: 0.62 },
      0.64,
      26,
    );
  }
  mb.addBotanicalCanopy(x, y + trunkH + 0.72 * scale, z, 1.32 * scale, 0.94 * scale, 1.26 * scale, seed + 6.7, { color: topCrownHex, roughness: 0.60 }, 0.75, 36);
}

function addParkBench(
  mb: MeshBuilder,
  x: number,
  y: number,
  z: number,
  yaw = 0,
  woodHex = '#754e32',
  ironHex = '#24292e',
): void {
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  const pt = (lx: number, ly: number, lz: number): Vec3 => [x + lx * cy + lz * sy, y + ly, z - lx * sy + lz * cy];
  const wood = { color: woodHex, mat: MAT.WOOD_DARK, roughness: 0.55 };
  const iron = { color: ironHex, mat: MAT.METAL, roughness: 0.42, metallic: 0.7 };
  // Slatted seat
  for (let s = -1; s <= 1; s++) {
    const p = pt(0, 0.45, s * 0.14);
    mb.addBeveledBox(p[0], p[1], p[2], 1.56, 0.045, 0.11, 0.01, wood, [0, yaw, 0]);
  }
  // Slatted backrest
  for (let s = 0; s < 2; s++) {
    const p = pt(0, 0.68 + s * 0.17, -0.22 - s * 0.03);
    mb.addBeveledBox(p[0], p[1], p[2], 1.56, 0.11, 0.04, 0.01, wood, [-0.18, yaw, 0]);
  }
  // Cast-iron side frames & armrests
  for (const sx of [-0.66, 0.66]) {
    const fLeg = pt(sx, 0.22, 0.17);
    const bLeg = pt(sx, 0.46, -0.20);
    const arm = pt(sx, 0.60, 0.0);
    mb.addBox(fLeg[0], fLeg[1], fLeg[2], 0.055, 0.46, 0.055, iron, [0, yaw, 0]);
    mb.addBox(bLeg[0], bLeg[1], bLeg[2], 0.055, 0.92, 0.055, iron, [0, yaw, 0]);
    mb.addBox(arm[0], arm[1], arm[2], 0.055, 0.045, 0.44, iron, [0, yaw, 0]);
  }
}

function addStreetLamp(
  mb: MeshBuilder,
  vb: MeshBuilder,
  lights: PointLight3D[],
  x: number,
  y: number,
  z: number,
  lit: boolean,
  addLight = true,
  ironHex = '#252b32',
): void {
  const iron: MatSpec = { color: ironHex, mat: MAT.METAL, roughness: 0.36, metallic: 0.76 };
  const darkIron: MatSpec = { color: shiftHue(ironHex, 0, 0.9, 0.78), mat: MAT.METAL, roughness: 0.42, metallic: 0.72 };
  const brass: MatSpec = { color: '#c8a24a', mat: MAT.METAL, roughness: 0.22, metallic: 0.90 };

  // Stepped square cast-iron anchor plinth + fluted historic pedestal column with astragal collar rings
  mb.addBeveledBox(x, y + 0.055, z, 0.42, 0.11, 0.42, 0.02, darkIron);
  mb.addBeveledBox(x, y + 0.145, z, 0.32, 0.08, 0.32, 0.018, iron);
  mb.addLathe(
    x,
    y + 0.18,
    z,
    [
      [0.155, 0.0],
      [0.145, 0.10],
      [0.112, 0.38],
      [0.122, 0.43],
      [0.072, 0.56],
      [0.062, 1.25],
      [0.074, 1.30],
      [0.052, 1.35],
      [0.044, 2.72],
      [0.086, 2.90],
      [0.068, 2.98],
      [0.112, 3.04],
    ],
    12,
    iron,
  );
  // Fluted base vertical ribs around lower column drum for authentic cast-iron relief
  for (let fl = 0; fl < 6; fl++) {
    const a = (fl / 6) * Math.PI * 2;
    mb.addLimb(
      [x + Math.cos(a) * 0.132, y + 0.24, z + Math.sin(a) * 0.132],
      [x + Math.cos(a) * 0.074, y + 0.72, z + Math.sin(a) * 0.074],
      0.012,
      0.009,
      6,
      darkIron,
      false,
    );
  }
  // Historic ladder-rest crossbar + brass ball finials + decorative wrought-iron scroll brackets
  mb.addCylinder(x, y + 2.88, z, 0.015, 0.015, 0.54, 8, iron, [0, 0, Math.PI * 0.5]);
  for (const dir of [-1, 1] as const) {
    mb.addEllipsoid(x + dir * 0.28, y + 2.88, z, 0.024, 0.024, 0.024, 8, 6, brass);
    mb.addLimb([x + dir * 0.045, y + 2.66, z], [x + dir * 0.19, y + 2.87, z], 0.011, 0.010, 6, iron, false);
    mb.addTorus(x + dir * 0.11, y + 2.80, z, 0.042, 0.009, 10, 5, iron);
  }

  // Hexagonal lantern lower cradle cup + gallery ring
  mb.addCylinder(x, y + 3.21, z, 0.095, 0.155, 0.10, 6, darkIron);
  mb.addTorus(x, y + 3.26, z, 0.155, 0.013, 14, 6, brass);

  // Frosted / luminous 2200K lantern globe framed inside wrought-iron cage ribs
  mb.addEllipsoid(x, y + 3.43, z, 0.168, 0.205, 0.168, 14, 10, {
    color: lit ? '#ffd88a' : '#dce3ea',
    mat: lit ? MAT.EMISSIVE : MAT.CERAMIC,
    emissive: lit ? 2.25 : 0.0,
    roughness: 0.18,
  });

  // 6 crisp wrought-iron lantern cage ribs + upper gallery collar ring + stepped copper/iron pagoda hood + spike finial
  mb.addTorus(x, y + 3.60, z, 0.175, 0.014, 16, 6, iron);
  for (let r = 0; r < 6; r++) {
    const a = (r / 6) * Math.PI * 2 + Math.PI / 6;
    mb.addLimb(
      [x + Math.cos(a) * 0.145, y + 3.25, z + Math.sin(a) * 0.145],
      [x + Math.cos(a) * 0.176, y + 3.60, z + Math.sin(a) * 0.176],
      0.011,
      0.011,
      6,
      darkIron,
      false,
    );
  }
  mb.addCylinder(x, y + 3.66, z, 0.195, 0.085, 0.11, 6, darkIron);
  mb.addCylinder(x, y + 3.74, z, 0.085, 0.018, 0.09, 8, iron);
  mb.addEllipsoid(x, y + 3.80, z, 0.026, 0.032, 0.026, 8, 6, brass);
  mb.addCylinder(x, y + 3.86, z, 0.014, 0.003, 0.09, 6, brass);

  if (lit) {
    addVolumetricCone(vb, x, y + 3.28, z, 0.16, 1.85, 3.25, '#ffc468', 0.11);
    if (addLight && lights.length < 8) {
      // Warm 2200K streetlamp point light
      lights.push({ pos: [x, y + 3.32, z], radius: 8.5, color: hexToRgb('#ffb454'), intensity: 2.8 });
    }
  }
}

function addOutdoorFestoonSpan(
  mb: MeshBuilder,
  p0: Vec3,
  p1: Vec3,
  sag: number,
  bulbCount: number,
  lit: boolean,
  bulbHex = '#ffd88a',
): void {
  const k = 1.6;
  const coshK = Math.cosh(k);
  mb.addCatenary(p0, p1, sag, 0.008, 12, { color: '#1d2228', mat: MAT.METAL, roughness: 0.48, metallic: 0.65 });
  for (let i = 1; i <= bulbCount; i++) {
    const t = i / (bulbCount + 1);
    const drop = sag * (1 - (Math.cosh(k * (2 * t - 1)) - 1) / (coshK - 1));
    const bx = p0[0] + (p1[0] - p0[0]) * t;
    const by = p0[1] + (p1[1] - p0[1]) * t - drop;
    const bz = p0[2] + (p1[2] - p0[2]) * t;
    mb.addCylinder(bx, by - 0.018, bz, 0.012, 0.014, 0.028, 6, { color: '#232830', mat: MAT.METAL, roughness: 0.4, metallic: 0.7 });
    mb.addEllipsoid(bx, by - 0.052, bz, 0.030, 0.042, 0.030, 8, 6, {
      color: lit ? bulbHex : '#dfe6ee',
      mat: lit ? MAT.EMISSIVE : MAT.CERAMIC,
      emissive: lit ? 1.85 : 0.18,
      roughness: 0.2,
    });
  }
}

function addHangingFloralBasket(
  mb: MeshBuilder,
  x: number,
  y: number,
  z: number,
  bracketDirZ: 1 | -1,
  ironHex: string,
  seed: number,
): void {
  const iron: MatSpec = { color: ironHex, mat: MAT.METAL, roughness: 0.38, metallic: 0.75 };
  const bx = x;
  const bz = z + bracketDirZ * 0.24;
  mb.addLimb([x, y + 0.18, z], [bx, y + 0.22, bz], 0.011, 0.010, 6, iron, false);
  mb.addLimb([x, y + 0.04, z], [bx * 0.5 + x * 0.5, y + 0.20, z + bracketDirZ * 0.13], 0.009, 0.008, 6, iron, false);
  for (let ch = 0; ch < 3; ch++) {
    const a = (ch / 3) * Math.PI * 2;
    mb.addLimb([bx, y + 0.21, bz], [bx + Math.cos(a) * 0.15, y + 0.02, bz + Math.sin(a) * 0.15], 0.005, 0.005, 5, iron, false);
  }
  // Woven coco-fiber hemispherical basket + lush trailing botanical sprig foliage & blooms
  mb.addEllipsoid(bx, y + 0.02, bz, 0.17, 0.13, 0.17, 10, 7, { color: '#6e4e32', mat: MAT.WOOD_DARK, roughness: 0.88 }, undefined, Math.PI * 0.5, Math.PI * 0.5);
  mb.addTorus(bx, y + 0.02, bz, 0.165, 0.012, 12, 5, iron);
  mb.addBotanicalCanopy(bx, y + 0.10, bz, 0.22, 0.15, 0.22, seed, { color: '#387644', roughness: 0.60 }, 0.24, 11);
  const flowerPal = ['#e25b6a', '#f2c44e', '#a47ae8', '#f5ece0', '#e87f4a'];
  const fColA = flowerPal[hash32(seed * 13) % flowerPal.length];
  const fColB = flowerPal[hash32(seed * 29 + 7) % flowerPal.length];
  for (let fl = 0; fl < 5; fl++) {
    const a = (fl / 5) * Math.PI * 2 + seed * 0.4;
    mb.addEllipsoid(
      bx + Math.cos(a) * 0.14,
      y + 0.12 + (fl % 2) * 0.03,
      bz + Math.sin(a) * 0.14,
      0.038,
      0.032,
      0.038,
      6,
      5,
      { color: fl % 2 === 0 ? fColA : fColB, mat: MAT.MATTE, roughness: 0.55 },
    );
  }
}

function addHeritageGazebo3D(
  mb: MeshBuilder,
  cx: number,
  baseY: number,
  cz: number,
  radius: number,
  woodHex: string,
  roofHex: string,
  stoneHex: string,
  ironHex: string,
): void {
  const stone: MatSpec = { color: stoneHex, mat: MAT.PLASTER, roughness: 0.80 };
  const timber: MatSpec = { color: woodHex, mat: MAT.WOOD_DARK, roughness: 0.46 };
  const roofMat: MatSpec = { color: roofHex, mat: MAT.METAL, roughness: 0.34, metallic: 0.62 };
  const brass: MatSpec = { color: '#d4af52', mat: MAT.METAL, roughness: 0.20, metallic: 0.92 };
  const iron: MatSpec = { color: ironHex, mat: MAT.METAL, roughness: 0.38, metallic: 0.74 };

  // Stepped octagonal masonry plinth deck
  mb.addCylinder(cx, baseY + 0.08, cz, radius * 1.08, radius * 1.04, 0.16, 8, stone);
  mb.addCylinder(cx, baseY + 0.20, cz, radius * 0.98, radius * 0.96, 0.10, 8, { color: shiftHue(stoneHex, 0, 0.9, 1.08), mat: MAT.PLASTER, roughness: 0.72 });

  // 6 turned columns + ornamental iron/timber balustrades on back 5 bays (front bay open!)
  const postH = 2.18;
  const ringR = radius * 0.86;
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2 + Math.PI / 6;
    const px = cx + Math.cos(a) * ringR;
    const pz = cz + Math.sin(a) * ringR;
    mb.addCylinder(px, baseY + 0.25 + postH * 0.5, pz, 0.068, 0.056, postH, 8, timber);
    mb.addBox(px, baseY + 0.31, pz, 0.16, 0.12, 0.16, stone);
    // Decorative eave corner brackets toward center
    mb.addLimb(
      [px, baseY + postH - 0.12, pz],
      [cx + Math.cos(a) * (ringR * 0.68), baseY + postH + 0.22, cz + Math.sin(a) * (ringR * 0.68)],
      0.026,
      0.022,
      6,
      timber,
      false,
    );
    const j = (i + 1) % 6;
    const aNext = (j / 6) * Math.PI * 2 + Math.PI / 6;
    const nx = cx + Math.cos(aNext) * ringR;
    const nz = cz + Math.sin(aNext) * ringR;
    // Upper frieze beam around all 6 sides
    mb.addLimb([px, baseY + postH + 0.18, pz], [nx, baseY + postH + 0.18, nz], 0.045, 0.045, 6, timber, false);
    // Lower balustrade rail on all bays except front-facing entry bay (z > cz + ringR * 0.45)
    const midZ = (pz + nz) * 0.5;
    if (midZ < cz + ringR * 0.45) {
      mb.addLimb([px, baseY + 0.82, pz], [nx, baseY + 0.82, nz], 0.024, 0.024, 6, iron, false);
      mb.addLimb([px, baseY + 0.34, pz], [nx, baseY + 0.34, nz], 0.020, 0.020, 6, iron, false);
      for (let sp = 1; sp <= 3; sp++) {
        const f = sp / 4;
        mb.addCylinder(px + (nx - px) * f, baseY + 0.58, pz + (nz - pz) * f, 0.011, 0.011, 0.46, 6, iron);
      }
    }
  }

  // Tiered octagonal roof + ventilation cupola + brass pinnacle finial
  const eaveY = baseY + postH + 0.25;
  mb.addCylinder(cx, eaveY + 0.36, cz, radius * 1.12, radius * 0.30, 0.72, 8, roofMat);
  mb.addCylinder(cx, eaveY + 0.82, cz, radius * 0.28, radius * 0.28, 0.28, 8, timber);
  mb.addCylinder(cx, eaveY + 1.08, cz, radius * 0.36, 0.03, 0.28, 8, roofMat);
  mb.addEllipsoid(cx, eaveY + 1.25, cz, 0.048, 0.056, 0.048, 8, 6, brass);
  mb.addCylinder(cx, eaveY + 1.38, cz, 0.016, 0.004, 0.22, 6, brass);
}

function addBrassPlaquePedestal3D(
  mb: MeshBuilder,
  x: number,
  y: number,
  z: number,
  yaw: number,
  stoneHex: string,
): void {
  const stone: MatSpec = { color: stoneHex, mat: MAT.PLASTER, roughness: 0.76 };
  const darkBronze: MatSpec = { color: '#2d261e', mat: MAT.METAL, roughness: 0.34, metallic: 0.82 };
  const brightBrass: MatSpec = { color: '#d8b254', mat: MAT.METAL, roughness: 0.20, metallic: 0.92 };
  mb.addBeveledBox(x, y + 0.06, z, 0.52, 0.12, 0.44, 0.02, stone, [0, yaw, 0]);
  mb.addBeveledBox(x, y + 0.48, z, 0.36, 0.74, 0.28, 0.02, stone, [0, yaw, 0]);
  // Angled bronze tablet frame + raised brushed-brass emblem & inscription lines
  mb.addBeveledBox(x, y + 0.90, z, 0.54, 0.06, 0.40, 0.014, darkBronze, [0.58, yaw, 0]);
  mb.addBeveledBox(x, y + 0.922, z + Math.cos(yaw) * 0.012, 0.46, 0.025, 0.32, 0.008, brightBrass, [0.58, yaw, 0]);
  mb.addTorus(x, y + 0.955, z - Math.cos(yaw) * 0.03, 0.058, 0.009, 12, 5, darkBronze, [0.58, yaw, 0]);
}

// ---------- REAL-WORLD OSM ARCHITECTURAL EXTRUSION HELPERS ----------

function osmMatTo3D(matName?: string | null): MatId {
  const m = (matName || '').toLowerCase();
  if (m === 'brick') return MAT.BRICK;
  if (m === 'wood') return MAT.WOOD_DARK;
  if (m === 'glass') return MAT.SHOP_WINDOW;
  if (m === 'metal') return MAT.METAL;
  return MAT.PLASTER;
}

function addOsmRoof(
  mb: MeshBuilder,
  bx: number,
  bh: number,
  bz: number,
  bw: number,
  bd: number,
  roofShape?: string | null,
  roofColor = '#32302e',
) {
  const rShape = (roofShape || 'flat').toLowerCase();
  const roofMat = { color: roofColor, mat: MAT.WOOD_DARK, roughness: 0.68 };
  if (rShape === 'gabled' || rShape === 'hipped') {
    // Sculpted pitched Southern gable/hip roof via stacked stepped rafters & ridge beam
    const peakH = Math.min(1.35, bw * 0.28);
    const steps = 4;
    for (let s = 0; s < steps; s++) {
      const f = s / steps;
      const wStep = bw * (1.06 - f * 0.82);
      const dStep = rShape === 'hipped' ? bd * (1.06 - f * 0.68) : bd + 0.22;
      mb.addBeveledBox(bx, bh + 0.08 + f * peakH, bz, wStep, peakH / steps + 0.06, dStep, 0.02, roofMat);
    }
    mb.addBox(bx, bh + peakH + 0.14, bz, bw * 0.18, 0.10, bd + 0.20, roofMat);
  } else {
    // Historic brick/stone architectural parapet & projecting cornice
    mb.addBeveledBox(bx, bh + 0.10, bz + 0.08, bw + 0.18, 0.22, bd + 0.22, 0.03, {
      color: '#2b2826',
      mat: MAT.WOOD_DARK,
      roughness: 0.6,
    });
    mb.addBox(bx, bh + 0.28, bz + bd * 0.44, bw + 0.06, 0.18, 0.14, {
      color: '#3c3834',
      mat: MAT.PLASTER,
      roughness: 0.72,
    });
  }
}

// ---------- MASTER SCENE FACTORY: ALL 22+ VENUES ----------

/**
 * G2: structural furniture dimensions per station tag.
 * [halfWidth across the facing axis, depth along the facing axis, forward offset of
 * the furniture centre from the station's standing point]. Positive offset = furniture
 * in FRONT of the actor (counters, desks); negative = behind (seat shells, sofa backs).
 */
type FurnitureDims = { hw: number; depth: number; off: number };
const FURNITURE_DIMS: Partial<Record<StationTag, FurnitureDims>> = {
  work_bar: { hw: 0.8, depth: 0.7, off: 0.42 },
  work_counter: { hw: 0.8, depth: 0.7, off: 0.42 },
  work_espresso: { hw: 0.55, depth: 0.45, off: 0.45 },
  work_oven: { hw: 0.7, depth: 0.5, off: 0.45 },
  work_pass: { hw: 0.8, depth: 0.7, off: 0.42 },
  work_taps: { hw: 0.5, depth: 0.45, off: 0.45 },
  work_bottles: { hw: 0.9, depth: 0.3, off: 0.35 },
  work_desk: { hw: 0.75, depth: 0.6, off: 0.4 },
  work_board: { hw: 1.05, depth: 0.15, off: 0.25 },
  work_pulpit: { hw: 0.4, depth: 0.45, off: 0.3 },
  work_shelf: { hw: 1.0, depth: 0.35, off: 0.28 },
  work_host: { hw: 0.8, depth: 0.6, off: 0.4 },
  work_cart: { hw: 0.45, depth: 0.45, off: 0.25 },
  work_produce: { hw: 0.8, depth: 0.6, off: 0.35 },
  home_kitchen: { hw: 1.3, depth: 0.7, off: 0.55 },
  home_dresser: { hw: 0.9, depth: 0.55, off: 0.45 },
  seat_sofa: { hw: 1.05, depth: 0.7, off: -0.33 },
  seat_armchair: { hw: 0.55, depth: 0.6, off: -0.28 },
  seat_pew: { hw: 1.2, depth: 0.5, off: -0.2 },
  seat_bench: { hw: 0.75, depth: 0.45, off: -0.18 },
  seat_stool: { hw: 0.32, depth: 0.35, off: -0.12 },
  seat_dining: { hw: 0.32, depth: 0.35, off: -0.12 },
  seat_cafe: { hw: 0.32, depth: 0.35, off: -0.12 },
  seat_study: { hw: 0.32, depth: 0.35, off: -0.12 },
  seat_student: { hw: 0.32, depth: 0.35, off: -0.12 },
  gym_rack: { hw: 0.6, depth: 0.6, off: 0.3 },
  gym_treadmill: { hw: 0.42, depth: 0.85, off: 0.2 },
};

/** AABB of the structural furniture a station is anchored to (indoor only). */
export function furnitureFootprintFor(st: SceneStation, isOutdoor: boolean): BoxCollider2D | null {
  if (isOutdoor || st.zone === 'stage') return null;
  let dims: FurnitureDims | undefined = FURNITURE_DIMS[st.tag];
  if (!dims && st.zone === 'bed') dims = { hw: 0.66, depth: 1.0, off: 0 };
  if (!dims) return null;
  const fx = Math.sin(st.yaw);
  const fz = Math.cos(st.yaw);
  const cx = st.pos[0] + fx * dims.off;
  const cz = st.pos[2] + fz * dims.off;
  const ax = Math.abs(fx);
  const az = Math.abs(fz);
  // Along the facing axis the half-extent is depth/2; across it hw/2.
  const along = dims.depth * 0.5;
  const across = dims.hw * 0.5;
  return {
    minX: cx - (ax * along + az * across),
    maxX: cx + (ax * along + az * across),
    minZ: cz - (az * along + ax * across),
    maxZ: cz + (az * along + ax * across),
    tag: `st_${st.tag}`,
  };
}

/**
 * G2: solve a standing approach slot clear of every furniture collider. Starts from the
 * natural guess, then scans a fixed order of directions x distances (deterministic).
 * Rejects candidates outside the room's walkable inset when `bounds` is given.
 */
export function solveApproach(
  gx: number,
  gz: number,
  yaw: number,
  boxes: BoxCollider2D[],
  radius: number,
  bounds?: RoomBounds | null,
): { x: number; z: number } {
  const fx = Math.sin(yaw);
  const fz = Math.cos(yaw);
  const dirs: [number, number][] = [
    [0, 0],
    [-fx, -fz],
    [fx, fz],
    [fz, -fx],
    [-fz, fx],
    [fx + fz, fz - fx],
    [fx - fz, fz + fx],
    [-fx + fz, -fz - fx],
    [-fx - fz, -fz + fx],
  ];
  const dists = [0, 0.18, 0.36, 0.6, 0.9, 1.25, 1.7, 2.4];
  const clearAt = (x: number, z: number): boolean => {
    if (bounds) {
      if (x < bounds.minX + 0.45 || x > bounds.maxX - 0.45) return false;
      if (z < bounds.minZ + 0.45 || z > bounds.maxZ - 0.45) return false;
    }
    for (let i = 0; i < boxes.length; i++) {
      const [, , hit] = resolveCircleAABB2D(x, z, radius, boxes[i]);
      if (hit) return false;
    }
    return true;
  };
  if (clearAt(gx, gz)) return { x: gx, z: gz };
  for (let d = 1; d < dirs.length; d++) {
    const [dx, dz] = dirs[d];
    for (const dist of dists) {
      if (dist === 0) continue;
      const x = gx + dx * dist;
      const z = gz + dz * dist;
      if (clearAt(x, z)) return { x, z };
    }
  }
  return { x: gx, z: gz };
}

function isFootprintCovered(fp: BoxCollider2D, colliders: BoxCollider2D[]): boolean {
  const cx = (fp.minX + fp.maxX) * 0.5;
  const cz = (fp.minZ + fp.maxZ) * 0.5;
  return colliders.some((b) => cx >= b.minX && cx <= b.maxX && cz >= b.minZ && cz <= b.maxZ);
}

/**
 * G2 post-pass over every indoor built scene: derive each station's structural furniture
 * footprint (emitting it as a physics collider when no existing collider already covers
 * it), and compute a deterministic standing approach slot clear of all furniture.
 * Mutates `stations` and `colliders` in place (buildScene3D's own arrays).
 */
export function annotateStations(
  stations: SceneStation[],
  colliders: BoxCollider2D[],
  isOutdoor: boolean,
  capsuleRadius = 0.28,
  bounds?: RoomBounds | null,
): void {
  if (isOutdoor) return;
  // Phase 1: derive + emit every structural furniture footprint first, so approach
  // solving sees the complete furniture set (station order must not matter).
  for (const st of stations) {
    const fp = furnitureFootprintFor(st, isOutdoor);
    if (fp) {
      if (!isFootprintCovered(fp, colliders)) {
        colliders.push(fp);
      }
      st.footprint = fp;
    }
  }
  const boxes = colliders.slice();
  // Phase 2: solve each station's standing approach slot clear of ALL furniture.
  for (const st of stations) {
    if (st.zone === 'stage') {
      st.approach = { x: st.pos[0], z: st.pos[2], yaw: st.yaw };
      continue;
    }
    let gx = st.pos[0];
    let gz = st.pos[2];
    const fx = Math.sin(st.yaw);
    const fz = Math.cos(st.yaw);
    if (st.zone === 'bed') {
      // Bedside beyond the footboard (headboard is at -facing).
      gx += fx * 1.35;
      gz += fz * 1.35;
    } else if (st.seatHeight !== undefined) {
      // Half a metre in front of the seat shell, on the side the occupant faces.
      gx += fx * 0.5;
      gz += fz * 0.5;
    }
    const slot = solveApproach(gx, gz, st.yaw, boxes, capsuleRadius + 0.03, bounds ?? null);
    st.approach = { x: slot.x, z: slot.z, yaw: st.yaw };
  }
}

export type BuildSceneOpts = {
  kind: string;
  hubSlug: string;
  residentIdx: number;
  daylight: number;
  isRaining: boolean;
  realLoc?: ResolvedRealLocation | null;
  minOfDay?: number;
  curtainState?: CurtainState;
  /** Sponsored sign accent for this venue, from a paid placement. */
  sponsorAccent?: string | null;
};

const SCENE_STATIC_MB = new MeshBuilder(24576, 65536);
const SCENE_VOL_MB = new MeshBuilder(1024, 2048);
const SCENE_SCROLL_MB = new MeshBuilder(36864, 98304);
const SCENE_SCROLL_VOL_MB = new MeshBuilder(128, 256);

export function buildScene3D(opts: BuildSceneOpts): BuiltScene3D {
  const kind = (opts.kind || 'home').toLowerCase();
  const realLoc = opts.realLoc ?? null;
  const region = regionForHub(opts.hubSlug);
  const rKit = regionKit(opts.hubSlug);
  const curtainState: CurtainState = opts.curtainState ?? 'open';
  const isOutdoor = kind === 'street' || kind === 'park' || kind === 'attraction';
  const warmLights = opts.daylight < 0.58;
  const coneAlpha = warmLights ? 0.11 : 0.045;
  const addIndoorShell = (mbArg: MeshBuilder, shellOpts: Parameters<typeof emitIndoorShell>[1]): void => {
    emitIndoorShell(mbArg, {
      ...shellOpts,
      // A paid venue sign keeps the shell, the window and the layout; only the
      // sign accent changes, so a failed lookup cannot break the scene.
      signAccent: opts.sponsorAccent ?? shellOpts.signAccent,
      curtainState: shellOpts.curtainState ?? curtainState,
      daylight: shellOpts.daylight ?? opts.daylight,
    });
  };

  const mb = SCENE_STATIC_MB;
  mb.clear();
  const vb = SCENE_VOL_MB;
  vb.clear();
  const lights: PointLight3D[] = [];
  const emitters: EmitterAnchor[] = [];

  let scrollMesh: BuiltMesh | undefined;
  let scrollVolumetricMesh: BuiltMesh | undefined;
  let scrollTileWidth: number | undefined;
  let mainPos: Vec3 = [0.2, 0, 0.45];
  let mainYaw = 0.18;
  let sleepSpot:
    | {
        x: number;
        bedTopY: number;
        z: number;
        facingX: 1 | -1;
        pillow: { x: number; y: number; z: number; topY: number };
        blanketEdgeX: number;
        duvetHex?: string;
      }
    | undefined;
  let signIsNeon = kind === 'bar';
  let signAccent = kind === 'bar' ? '#ff6ec7' : '#d8ff3e';
  let fogDensity = isOutdoor ? 0.020 : 0.020;

  let npcSlots: { pos: Vec3; yaw: number }[] = [
    { pos: [-2.1, 0, 0.55], yaw: 0.55 },
    { pos: [2.25, 0, 0.35], yaw: -0.52 },
    { pos: [-3.25, 0, 1.15], yaw: 0.72 },
    { pos: [1.35, 0, -0.85], yaw: -0.25 },
    { pos: [3.2, 0, 1.05], yaw: -0.68 },
  ];
  let stations: SceneStation[] = [];
  let colliders: BoxCollider2D[] = [];
  const surfaces: SceneSurface[] = [];
  /** G1: register a rug under the given centre/radii; rug pile tops at +5 mm over the floor. */
  const addRugSurface = (cx: number, cz: number, rx: number, rz: number): void => {
    surfaces.push({ kind: 'rug', minX: cx - rx, maxX: cx + rx, minZ: cz - rz, maxZ: cz + rz, topY: 0.005 });
  };
  let roomBounds: RoomBounds | null = isOutdoor
    ? null
    : { minX: -5.15, maxX: 5.15, minZ: -2.85, maxZ: 2.45, maxY: 3.9 };
  let walkLaneZ = 0.62;
  let streetLayout: BuiltScene3D['street'];

  const defaultCam: CameraPreset = isOutdoor
    ? {
        target: kind === 'street' ? [0, 1.62, 0.98] : [0, 1.38, -0.4],
        azimuth: kind === 'street' ? 0.62 : 0.14,
        elevation: kind === 'street' ? 0.056 : 0.13,
        distance: kind === 'street' ? 10.2 : 8.5,
        minAz: -1.35,
        maxAz: 1.35,
        minEl: 0.03,
        maxEl: 0.65,
        minDist: 2.5,
        maxDist: 14.5,
      }
    : {
        target: [0, 1.40, -0.55],
        azimuth: 0.09,
        elevation: 0.15,
        distance: 7.3,
        minAz: -0.82,
        maxAz: 0.82,
        minEl: 0.03,
        maxEl: 0.58,
        minDist: 2.3,
        maxDist: 11.2,
      };

  // ==================== INDOOR VENUES ====================
  if (!isOutdoor) {
    const clonedVenue =
      kind !== 'home' && realLoc?.blueprint
        ? buildClonedVenueInterior3D(mb, vb, lights, emitters, realLoc.blueprint, {
            daylight: opts.daylight,
            residentIdx: opts.residentIdx,
            curtainState,
          })
        : null;
    if (clonedVenue) {
      mainPos = clonedVenue.mainPos;
      mainYaw = clonedVenue.mainYaw;
      walkLaneZ = clonedVenue.walkLaneZ;
      npcSlots = clonedVenue.npcSlots;
      stations = clonedVenue.stations;
      colliders = clonedVenue.colliders;
      roomBounds = clonedVenue.roomBounds;
      signIsNeon = clonedVenue.signIsNeon;
      signAccent = clonedVenue.signAccent;
      if (clonedVenue.surfaces?.length) {
        surfaces.push(...clonedVenue.surfaces);
      }
    } else if (kind === 'home') {
      const homeLayout = opts.residentIdx % 3;
      const homeHash = hash32(opts.residentIdx * 2654435761 + region * 97);
      const hh1 = hash32(homeHash ^ 0x9e3779b9);
      const hh2 = hash32(homeHash ^ 0x85ebca6b);
      const hh3 = hash32(homeHash ^ 0xc2b2ae35);

      // 18 Harmonious Designer Interior Palettes + per-resident micro-hue shift for 1,620 unique homes!
      const HOME_DESIGNER_PALETTES: readonly {
        wall: string;
        wainscot: string;
        floor: string;
        rug: string;
        duvet: string;
        throwHex: string;
        curtain: string;
        upholstery: string;
        accent: string;
        wood: string;
        shade: string;
      }[] = [
        { wall: '#252932', wainscot: '#3c2c20', floor: '#634731', rug: '#6e3228', duvet: '#3b506b', throwHex: '#c4ab8a', curtain: '#5c463d', upholstery: '#4c6278', accent: '#d89b48', wood: '#523925', shade: '#2a2f36' },
        { wall: '#28302c', wainscot: '#35281e', floor: '#5c412c', rug: '#3c543e', duvet: '#4a6852', throwHex: '#cfb896', curtain: '#495a46', upholstery: '#6f4b38', accent: '#d48652', wood: '#4c3422', shade: '#2e3832' },
        { wall: '#2b2833', wainscot: '#3f2e24', floor: '#684c35', rug: '#2d4358', duvet: '#5a4a68', throwHex: '#c8b298', curtain: '#3e5063', upholstery: '#3f5368', accent: '#c85e4c', wood: '#563c28', shade: '#312c38' },
        { wall: '#312622', wainscot: '#463022', floor: '#5f3f29', rug: '#7a382c', duvet: '#784838', throwHex: '#d4be9e', curtain: '#68483c', upholstery: '#4b5a4e', accent: '#deb054', wood: '#5c3c26', shade: '#3b2c26' },
        { wall: '#222d34', wainscot: '#49423a', floor: '#6d553e', rug: '#2b4f5c', duvet: '#38606e', throwHex: '#dcd0be', curtain: '#46626c', upholstery: '#5c6b73', accent: '#e08b62', wood: '#5f4936', shade: '#28353d' },
        { wall: '#2e2b24', wainscot: '#4a3828', floor: '#6a4d34', rug: '#6b5230', duvet: '#6e5c3e', throwHex: '#d8c8ae', curtain: '#5e523e', upholstery: '#544638', accent: '#4d7868', wood: '#58402a', shade: '#363128' },
        { wall: '#242826', wainscot: '#2f3833', floor: '#584230', rug: '#324d44', duvet: '#3b5c52', throwHex: '#c8b698', curtain: '#3d524a', upholstery: '#75503c', accent: '#d8a648', wood: '#493322', shade: '#26302c' },
        { wall: '#2f2529', wainscot: '#402926', floor: '#5a3d2b', rug: '#682d3c', duvet: '#6b3e4e', throwHex: '#d6c2b0', curtain: '#5c3a46', upholstery: '#4c5464', accent: '#d8a45c', wood: '#4f3324', shade: '#382a30' },
        { wall: '#262c36', wainscot: '#383e48', floor: '#624b38', rug: '#364662', duvet: '#445878', throwHex: '#cfc4b2', curtain: '#4a586e', upholstery: '#6b5344', accent: '#d87a56', wood: '#533d2b', shade: '#29303b' },
        { wall: '#2c2f28', wainscot: '#453c2c', floor: '#664e36', rug: '#4e5c38', duvet: '#586842', throwHex: '#d8ccb4', curtain: '#566246', upholstery: '#684c3c', accent: '#c96b48', wood: '#59412b', shade: '#32362c' },
        { wall: '#322923', wainscot: '#523b28', floor: '#6e4f35', rug: '#80442c', duvet: '#825238', throwHex: '#dfd2bc', curtain: '#704e3a', upholstery: '#3f585e', accent: '#e2b254', wood: '#61442c', shade: '#3c3028' },
        { wall: '#232b2f', wainscot: '#3a464c', floor: '#69523d', rug: '#2f5458', duvet: '#3f6b70', throwHex: '#dad0c0', curtain: '#48666a', upholstery: '#705846', accent: '#d89254', wood: '#5b4532', shade: '#273236' },
        { wall: '#2a2623', wainscot: '#3d3026', floor: '#553c2a', rug: '#5c3c2e', duvet: '#5e4a3c', throwHex: '#cbb89e', curtain: '#544438', upholstery: '#465a66', accent: '#d49e4c', wood: '#4a3424', shade: '#302b27' },
        { wall: '#272430', wainscot: '#393142', floor: '#5e4532', rug: '#46385c', duvet: '#52446b', throwHex: '#d2c4b4', curtain: '#4c4060', upholstery: '#5e6858', accent: '#dca858', wood: '#503928', shade: '#2d2938' },
        { wall: '#2d312e', wainscot: '#4e544e', floor: '#6c5540', rug: '#3e584e', duvet: '#4c6a60', throwHex: '#dcd4c4', curtain: '#546b62', upholstery: '#6c5040', accent: '#d68258', wood: '#5c4633', shade: '#323835' },
        { wall: '#332826', wainscot: '#4c322c', floor: '#644530', rug: '#753232', duvet: '#783f3f', throwHex: '#d8c6b2', curtain: '#663c3c', upholstery: '#485c54', accent: '#deb45c', wood: '#583b28', shade: '#3a2d2b' },
        { wall: '#252c28', wainscot: '#3a3428', floor: '#5d442e', rug: '#38523c', duvet: '#426248', throwHex: '#cfc0a6', curtain: '#465c4a', upholstery: '#564c62', accent: '#da964e', wood: '#4e3825', shade: '#2a332e' },
        { wall: '#292d34', wainscot: '#484038', floor: '#674f3b', rug: '#344c64', duvet: '#405c76', throwHex: '#d8cebe', curtain: '#485c70', upholstery: '#72523e', accent: '#e0a24e', wood: '#57412e', shade: '#2e333c' },
      ];
      const basePal = HOME_DESIGNER_PALETTES[(homeHash + region * 5) % HOME_DESIGNER_PALETTES.length];
      const hueJitter = ((hh1 % 9) - 4) * 2.5;
      const wallHex = shiftHue(basePal.wall, hueJitter, 1.0, rKit.zone === 'coastal' ? 1.10 : 1.0);
      const wainscotHex = rKit.zone === 'coastal' && (hh1 & 1) === 0
        ? shiftHue('#52585c', hueJitter * 0.6, 0.75, 1.08)
        : shiftHue(basePal.wainscot, hueJitter * 0.7, 1.0, 1.0);
      const floorHex = shiftHue(basePal.floor, hueJitter * 0.5, 1.0, rKit.zone === 'mountain' ? 0.94 : 1.02);
      const rugHex = shiftHue(basePal.rug, hueJitter * 1.4, 1.04, 1.0);
      const duvetHex = shiftHue(basePal.duvet, hueJitter * 1.2, 1.04, 1.0);
      const throwHex = shiftHue(basePal.throwHex, hueJitter * 0.8, 1.0, 1.0);
      const curtainHex = shiftHue(basePal.curtain, hueJitter, 1.02, 1.0);
      const upholsteryHex = shiftHue(basePal.upholstery, hueJitter * 1.1, 1.04, 1.0);
      const accentHex = shiftHue(basePal.accent, ((hh2 % 11) - 5) * 3.0, 1.06, 1.02);
      const woodHex = shiftHue(basePal.wood, hueJitter * 0.5, 1.0, 1.0);
      const wallMatChoice: MatId =
        rKit.zone === 'mountain' && (hh2 % 4 === 0)
          ? MAT.BRICK
          : rKit.zone === 'coastal' && (hh2 % 3 === 0)
            ? MAT.SHIPLAP
            : MAT.PLASTER;

      addIndoorShell(mb, {
        wallHex,
        wallMat: wallMatChoice,
        wainscotHex,
        floorHex,
        floorMat: MAT.WOOD_FLOOR,
        ceilingHex: rKit.zone === 'coastal' ? '#242830' : '#181a20',
        curtainHex,
        sconces: true,
        sconcesWarm: warmLights,
        signAccent: '#d8ff3e',
      });

      // Regional Ceiling & Wall Architectural Character (Mountain rafters vs Coastal coffers vs Piedmont frieze)
      if (rKit.zone === 'mountain') {
        const rafterSpec: MatSpec = { color: shiftHue(woodHex, -2, 1.05, 0.88), mat: MAT.WOOD_DARK, roughness: 0.54 };
        const ironTie: MatSpec = { color: '#20242a', mat: MAT.METAL, roughness: 0.42, metallic: 0.78 };
        mb.addBox(0, 3.84, -0.51, 10.9, 0.14, 0.18, rafterSpec);
        for (let rx = -4.5; rx <= 4.55; rx += 1.5) {
          mb.addBox(rx, 3.87, -0.51, 0.11, 0.12, 5.2, rafterSpec);
          mb.addBox(rx, 3.79, -0.51, 0.15, 0.04, 0.24, ironTie);
        }
      } else if (rKit.zone === 'coastal') {
        const cofferSpec: MatSpec = { color: '#cfc8ba', mat: MAT.WOOD_DARK, roughness: 0.42 };
        for (const czBeam of [-2.2, -0.95, 0.3, 1.45]) {
          mb.addBox(0, 3.88, czBeam, 10.8, 0.11, 0.12, cofferSpec);
        }
        for (const cxBeam of [-3.8, -1.27, 1.27, 3.8]) {
          mb.addBox(cxBeam, 3.87, -0.51, 0.13, 0.13, 5.2, cofferSpec);
        }
      } else {
        const friezeSpec: MatSpec = { color: shiftHue(wainscotHex, 0, 0.9, 1.18), mat: MAT.WOOD_DARK, roughness: 0.40 };
        mb.addBox(0, 3.04, -2.97, 10.9, 0.045, 0.05, friezeSpec);
        mb.addBox(-5.33, 3.04, -0.51, 0.05, 0.045, 5.2, friezeSpec);
        mb.addBox(5.33, 3.04, -0.51, 0.05, 0.045, 5.2, friezeSpec);
      }

      // Windowsill Potted Succulents & Culinary Herbs (elevated on beveled window sill at y=1.18, z=-2.94!)
      const herbCount = 2 + (hh1 % 3);
      for (let hb = 0; hb < herbCount; hb++) {
        const hx = -0.95 + hb * (1.9 / Math.max(1, herbCount - 1)) + (((hh2 >>> hb) & 3) - 1.5) * 0.06;
        const potCol = ['#b86240', '#d8d0c2', '#3f6668', '#8c563c'][(hh1 + hb) % 4];
        mb.addCylinder(hx, 1.235, -2.93, 0.052, 0.068, 0.11, 10, { color: potCol, mat: MAT.CERAMIC, roughness: 0.28 });
        mb.addBotanicalShrub(hx, 1.285, -2.93, 0.085, 0.13, (homeHash % 53) + hb * 2.3, {
          color: hb % 2 === 0 ? '#3f7d4c' : '#589460',
          roughness: 0.60,
        }, 0.08);
      }

      // Ornate Woven Persian / Craftsman Medallion Area Rug (MAT.RUG procedural knot pile!)
      mb.addDisk(0, 0.014, 0.25, 2.38, 1.44, 36, { color: rugHex, mat: MAT.RUG, roughness: 0.90 });
      addRugSurface(0, 0.25, 2.38, 1.44);

      // 4-Panel Craftsman Interior Door on far right back wall with stepped casing & brass lever!
      mb.addBeveledBox(4.35, 1.18, -2.93, 1.14, 2.38, 0.12, 0.015, { color: shiftHue(woodHex, 0, 1.0, 0.75), mat: MAT.WOOD_DARK, roughness: 0.46 });
      mb.addBeveledBox(4.35, 2.40, -2.91, 1.24, 0.08, 0.14, 0.015, { color: woodHex, mat: MAT.WOOD_DARK, roughness: 0.44 });
      mb.addBox(4.35, 1.16, -2.86, 0.94, 2.22, 0.04, {
        color: warmLights ? shiftHue(woodHex, 4, 1.05, 1.14) : woodHex,
        mat: MAT.WOOD_DARK,
        roughness: 0.50,
        emissive: warmLights ? 0.16 : 0,
      });
      // 4 raised craftsman door panels
      for (const px of [4.13, 4.57]) {
        mb.addBeveledBox(px, 1.66, -2.835, 0.34, 0.72, 0.02, 0.008, { color: shiftHue(woodHex, 2, 1.0, 0.92), mat: MAT.WOOD_DARK, roughness: 0.48 });
        mb.addBeveledBox(px, 0.64, -2.835, 0.34, 0.62, 0.02, 0.008, { color: shiftHue(woodHex, 2, 1.0, 0.92), mat: MAT.WOOD_DARK, roughness: 0.48 });
      }
      // Brass doorknob + escutcheon plate
      mb.addBox(3.98, 1.05, -2.83, 0.055, 0.14, 0.015, { color: '#cfa84e', mat: MAT.METAL, roughness: 0.22, metallic: 0.9 });
      mb.addEllipsoid(3.98, 1.05, -2.80, 0.042, 0.042, 0.042, 10, 8, { color: '#d4af52', mat: MAT.METAL, roughness: 0.20, metallic: 0.9 });

      // Live Real-Time Wall Clock!
      addWallClock3D(mb, 3.0, 2.55, -2.96, 0.26);
      addPendantLamp(mb, vb, lights, -2.25, 3.22, -0.35, 3.9, warmLights, coneAlpha * 0.85, true, basePal.shade);
      addPendantLamp(mb, vb, lights, 2.25, 3.22, -0.35, 3.9, warmLights, coneAlpha * 0.85, true, basePal.shade);
      emitters.push({ pos: [0, 2.2, -0.3], kind: 'dust' });

      // Per-Resident Side-Wall Gallery Art Arrangements + Floating Wall Bookshelves (zero floor colliders!)
      const artAnimSeed = ((homeHash % 197) + 1) * 0.23;
      const frameSpec: MatSpec = (hh1 & 2) !== 0
        ? { color: '#c8a24a', mat: MAT.METAL, roughness: 0.24, metallic: 0.86 }
        : { color: woodHex, mat: MAT.WOOD_DARK, roughness: 0.42 };
      const emitSideArt = (wx: number, wy: number, wz: number, w: number, h: number, sideDir: 1 | -1, animOff: number) => {
        const rotY = sideDir === 1 ? Math.PI * 0.5 : -Math.PI * 0.5;
        mb.addBeveledBox(wx, wy, wz, w + 0.07, h + 0.07, 0.036, 0.01, frameSpec, [0, rotY, 0]);
        mb.addQuad(wx + sideDir * 0.022, wy, wz, w, h, { color: '#ffffff', mat: MAT.ART_CANVAS, roughness: 0.65, anim: artAnimSeed + animOff }, [0, rotY, 0]);
      };
      const artMode = (hh1 >>> 4) % 4;
      if (artMode === 0) {
        emitSideArt(-5.33, 1.98, -1.35, 0.96, 0.72, 1, 0.0);
        emitSideArt(-5.33, 1.88, -0.25, 0.68, 0.86, 1, 2.7);
      } else if (artMode === 1) {
        for (let t = 0; t < 3; t++) {
          emitSideArt(-5.33, 1.96, -1.55 + t * 0.68, 0.54, 0.74, 1, t * 1.9);
        }
      } else if (artMode === 2) {
        emitSideArt(-5.33, 2.02, -0.95, 1.34, 0.82, 1, 1.1);
        mb.addCylinder(-5.26, 2.52, -0.95, 0.014, 0.014, 0.62, 8, { color: '#cfa84e', mat: MAT.METAL, roughness: 0.22, metallic: 0.9 }, [Math.PI * 0.5, 0, 0]);
      } else {
        for (let r = 0; r < 2; r++) {
          for (let c = 0; c < 2; c++) {
            emitSideArt(-5.33, 1.66 + r * 0.58, -1.32 + c * 0.64, 0.52, 0.46, 1, r * 3.1 + c * 1.4);
          }
        }
      }

      // Floating Wall Bookshelf with Colorful Book Spines on Right Upper Wall (y >= 1.62, zero floor footprint!)
      const shelfBooks = ['#c94a3f', '#4285b4', '#d8a638', '#4f8c5c', '#9c6ade', accentHex, duvetHex, '#d67852'];
      const shelfTiers = 1 + ((hh2 >>> 6) % 2);
      for (let st = 0; st < shelfTiers; st++) {
        const sy = 1.68 + st * 0.52;
        const sz = -1.15 + st * 0.22;
        mb.addBeveledBox(5.23, sy, sz, 0.22, 0.038, 1.24, 0.01, { color: woodHex, mat: MAT.WOOD_DARK, roughness: 0.42 });
        const nBooks = 7 + ((hh3 + st) % 3);
        const spanZ = 1.04;
        for (let bk = 0; bk < nBooks; bk++) {
          const bHash = hash32(homeHash + st * 41 + bk * 17);
          if (bHash % 8 === 0) continue;
          const bh = 0.18 + (bHash % 7) * 0.018;
          const bzBook = sz - spanZ * 0.5 + (bk + 0.5) * (spanZ / nBooks);
          mb.addBox(5.22, sy + 0.02 + bh * 0.5, bzBook, 0.16, bh, 0.082, {
            color: shelfBooks[bHash % shelfBooks.length],
            mat: MAT.MATTE,
            roughness: 0.66,
          });
        }
      }
      // Companion framed artwork on forward right wall
      emitSideArt(5.33, 1.95, 0.88, 0.82, 0.66, -1, 6.4);

      // 6 Resident Lifestyle Signature Props tucked cleanly along forward-left wall (x ≈ -5.05, z ≈ 1.02 — ZERO floor colliders!)
      const lifestyleVar = (hh2 >>> 3) % 6;
      if (lifestyleVar === 0) {
        // Variant 0: Wooden Artist Easel with Painted Canvas (MAT.ART_CANVAS) & Thumb-Hole Palette
        const easelWood: MatSpec = { color: '#8a623e', mat: MAT.WOOD_DARK, roughness: 0.46 };
        const ex = -4.96, ez = 1.06, eyaw = 0.52;
        const cE = Math.cos(eyaw), sE = Math.sin(eyaw);
        const ePt = (lx: number, ly: number, lz: number): Vec3 => [ex + lx * cE + lz * sE, ly, ez - lx * sE + lz * cE];
        mb.addLimb(ePt(-0.26, 0.0, 0.12), ePt(0.0, 1.72, -0.06), 0.018, 0.015, 6, easelWood, false);
        mb.addLimb(ePt(0.26, 0.0, 0.12), ePt(0.0, 1.72, -0.06), 0.018, 0.015, 6, easelWood, false);
        mb.addLimb(ePt(0.0, 0.0, -0.32), ePt(0.0, 1.66, -0.06), 0.018, 0.015, 6, easelWood, false);
        const trayP = ePt(0, 0.86, 0.06);
        mb.addBeveledBox(trayP[0], trayP[1], trayP[2], 0.68, 0.04, 0.10, 0.008, easelWood, [0, eyaw, 0]);
        const canvP = ePt(0, 1.24, 0.03);
        mb.addBeveledBox(canvP[0], canvP[1], canvP[2], 0.62, 0.72, 0.035, 0.008, { color: '#efeae0', mat: MAT.MATTE, roughness: 0.78 }, [-0.14, eyaw, 0]);
        const quadP = ePt(0, 1.24, 0.052);
        mb.addQuad(quadP[0], quadP[1], quadP[2], 0.56, 0.66, {
          color: '#ffffff',
          mat: MAT.ART_CANVAS,
          roughness: 0.62,
          anim: artAnimSeed + 9.3,
        }, [-0.14, eyaw, 0]);
        const palP = ePt(0.16, 0.89, 0.09);
        mb.addDisk(palP[0], palP[1], palP[2], 0.13, 0.09, 12, { color: '#b5895a', mat: MAT.WOOD_DARK, roughness: 0.44 }, [0, eyaw, 0]);
      } else if (lifestyleVar === 1) {
        // Variant 1: Acoustic Guitar on Wall Mount + Vintage Tweed Amplifier against Baseboard
        const spruceTop: MatSpec = { color: '#c98e4b', mat: MAT.WOOD_DARK, roughness: 0.32 };
        const mahog: MatSpec = { color: '#4a2818', mat: MAT.WOOD_DARK, roughness: 0.38 };
        const brassPeg: MatSpec = { color: '#d4af52', mat: MAT.METAL, roughness: 0.22, metallic: 0.90 };
        mb.addBox(-5.31, 1.88, 0.98, 0.10, 0.08, 0.12, mahog);
        // Sculpted figure-8 guitar body facing +X
        mb.addCylinder(-5.24, 1.26, 0.98, 0.185, 0.185, 0.095, 16, spruceTop, [0, 0, Math.PI * 0.5]);
        mb.addCylinder(-5.24, 1.46, 0.98, 0.142, 0.142, 0.092, 16, spruceTop, [0, 0, Math.PI * 0.5]);
        mb.addDisk(-5.19, 1.38, 0.98, 0.052, 0.052, 14, { color: '#1b1410', mat: MAT.MATTE, roughness: 0.9 }, [0, 0, -Math.PI * 0.5]);
        mb.addBox(-5.21, 1.72, 0.98, 0.032, 0.48, 0.052, mahog);
        mb.addBeveledBox(-5.21, 2.00, 0.98, 0.036, 0.14, 0.075, 0.008, mahog);
        for (const py of [1.97, 2.03]) {
          mb.addEllipsoid(-5.20, py, 0.93, 0.012, 0.012, 0.018, 6, 5, brassPeg);
          mb.addEllipsoid(-5.20, py, 1.03, 0.012, 0.012, 0.018, 6, 5, brassPeg);
        }
        // Compact vintage tweed amp nestled against baseboard
        mb.addBeveledBox(-5.12, 0.24, 1.02, 0.28, 0.44, 0.50, 0.02, { color: '#b89458', mat: MAT.FABRIC, roughness: 0.82 });
        mb.addQuad(-4.975, 0.22, 1.02, 0.42, 0.30, { color: '#3b2c20', mat: MAT.FABRIC, roughness: 0.88 }, [0, Math.PI * 0.5, 0]);
        mb.addBox(-5.04, 0.465, 1.02, 0.08, 0.018, 0.38, brassPeg);
      } else if (lifestyleVar === 2) {
        // Variant 2: Vinyl Turntable + Colorful LP Record Sleeve Crate on Floating Wall Console
        const consoleWood: MatSpec = { color: woodHex, mat: MAT.WOOD_DARK, roughness: 0.38 };
        mb.addBeveledBox(-5.10, 0.92, 0.98, 0.42, 0.05, 1.16, 0.012, consoleWood);
        // Turntable plinth, platter, black vinyl LP & chrome tonearm
        mb.addBeveledBox(-5.08, 0.975, 0.76, 0.34, 0.055, 0.42, 0.01, { color: '#6e492e', mat: MAT.WOOD_DARK, roughness: 0.32 });
        mb.addCylinder(-5.08, 1.012, 0.78, 0.145, 0.145, 0.018, 18, { color: '#c8d0d8', mat: MAT.METAL, roughness: 0.22, metallic: 0.88 });
        mb.addDisk(-5.08, 1.023, 0.78, 0.138, 0.138, 18, { color: '#14161a', mat: MAT.MATTE, roughness: 0.28 });
        mb.addDisk(-5.08, 1.025, 0.78, 0.045, 0.045, 12, { color: accentHex, mat: MAT.MATTE, roughness: 0.5 });
        mb.addLimb([-4.96, 1.035, 0.62], [-5.04, 1.032, 0.82], 0.006, 0.005, 6, { color: '#d8e0e8', mat: MAT.METAL, roughness: 0.16, metallic: 0.94 }, false);
        // Wooden crate of colorful 12-inch LP sleeves
        mb.addBeveledBox(-5.08, 1.10, 1.24, 0.34, 0.28, 0.36, 0.01, { color: '#7c5636', mat: MAT.WOOD_DARK, roughness: 0.52 });
        const lpCols = ['#d9534f', '#428bca', '#f0ad4e', '#5cb85c', accentHex, '#9c6ade', '#e8dfd1'];
        for (let lp = 0; lp < 8; lp++) {
          mb.addBox(-5.08, 1.16, 1.10 + lp * 0.036, 0.31, 0.31, 0.012, {
            color: lpCols[(homeHash + lp) % lpCols.length],
            mat: MAT.MATTE,
            roughness: 0.58,
          }, [0.08 * ((lp % 3) - 1), 0, 0]);
        }
      } else if (lifestyleVar === 3) {
        // Variant 3: 3-Tier Terracotta & Brass Indoor Botanical Stand with Monstera & Ferns
        const brassStand: MatSpec = { color: '#c8a24a', mat: MAT.METAL, roughness: 0.24, metallic: 0.88 };
        for (const [tx, tz, th, sc] of [
          [-5.06, 0.78, 0.34, 0.56],
          [-5.02, 1.08, 0.62, 0.64],
          [-5.08, 1.36, 0.46, 0.52],
        ] as [number, number, number, number][]) {
          mb.addCylinder(tx, th * 0.5, tz, 0.014, 0.014, th, 6, brassStand);
          mb.addTorus(tx, th, tz, 0.13, 0.012, 12, 5, brassStand);
          addPottedPlant(mb, tx, th - 0.04, tz, sc, (homeHash % 37) + tz * 3.1);
        }
      } else if (lifestyleVar === 4) {
        // Variant 4: Sleek Wall-Mounted Road Bicycle Rack + Hiking Pack & Framed Topo Map
        const framePaint: MatSpec = { color: accentHex, mat: MAT.METAL, roughness: 0.24, metallic: 0.82 };
        const tireSpec: MatSpec = { color: '#1b1e24', mat: MAT.MATTE, roughness: 0.78 };
        const rimSpec: MatSpec = { color: '#c8d0d8', mat: MAT.METAL, roughness: 0.20, metallic: 0.90 };
        mb.addBeveledBox(-5.24, 1.46, 1.02, 0.24, 0.08, 0.32, 0.01, { color: woodHex, mat: MAT.WOOD_DARK, roughness: 0.42 });
        const bx = -5.12;
        for (const wz of [0.56, 1.48]) {
          mb.addTorus(bx, 1.24, wz, 0.29, 0.026, 18, 6, tireSpec, [0, 0, Math.PI * 0.5]);
          mb.addTorus(bx, 1.24, wz, 0.26, 0.012, 18, 5, rimSpec, [0, 0, Math.PI * 0.5]);
        }
        // Classic diamond road frame tubes
        mb.addLimb([bx, 1.50, 0.72], [bx, 1.50, 1.28], 0.016, 0.016, 6, framePaint, false);
        mb.addLimb([bx, 1.24, 0.98], [bx, 1.56, 1.28], 0.016, 0.015, 6, framePaint, false);
        mb.addLimb([bx, 1.24, 0.98], [bx, 1.52, 0.70], 0.017, 0.016, 6, framePaint, false);
        mb.addLimb([bx, 1.24, 1.48], [bx, 1.50, 1.28], 0.012, 0.012, 6, framePaint, false);
        mb.addLimb([bx, 1.24, 0.56], [bx, 1.54, 0.68], 0.014, 0.014, 6, framePaint, false);
        mb.addBeveledBox(bx, 1.60, 1.30, 0.09, 0.04, 0.22, 0.012, { color: '#5c3822', mat: MAT.WOOD_DARK, roughness: 0.45 });
        // Canvas mountain hiking pack below against baseboard
        mb.addBeveledBox(-5.12, 0.26, 1.02, 0.26, 0.46, 0.34, 0.04, { color: '#4a5d46', mat: MAT.FABRIC, roughness: 0.86 });
        mb.addBox(-5.00, 0.32, 1.02, 0.04, 0.28, 0.24, { color: '#7a5030', mat: MAT.WOOD_DARK, roughness: 0.5 });
      } else {
        // Variant 5: Artisanal Espresso Pour-Over Bar Tray + Ceramic Canisters & Gooseneck Brass Kettle
        const barWood: MatSpec = { color: woodHex, mat: MAT.WOOD_DARK, roughness: 0.36 };
        const copperBrass: MatSpec = { color: '#cf964c', mat: MAT.METAL, roughness: 0.18, metallic: 0.92 };
        mb.addBeveledBox(-5.10, 0.96, 0.98, 0.38, 0.05, 1.08, 0.012, barWood);
        mb.addBeveledBox(-5.08, 0.995, 0.98, 0.30, 0.025, 0.92, 0.008, { color: '#dcd5ca', mat: MAT.MARBLE, roughness: 0.18 });
        // Brass gooseneck kettle + curved spout
        mb.addLathe(-5.08, 1.01, 0.68, [[0, 0], [0.075, 0], [0.082, 0.08], [0.058, 0.16], [0.042, 0.18]], 12, copperBrass);
        mb.addLimb([-5.08, 1.06, 0.75], [-5.04, 1.18, 0.83], 0.009, 0.006, 6, copperBrass, false);
        // Glass V60 pour-over carafe + 3 matte ceramic bean canisters with walnut lids
        mb.addCylinder(-5.08, 1.07, 0.94, 0.058, 0.036, 0.11, 12, { color: '#d8e8f0', mat: MAT.GLASS_BOTTLE, roughness: 0.08, emissive: 0.25 });
        mb.addCylinder(-5.08, 1.16, 0.94, 0.024, 0.056, 0.075, 12, { color: '#f2ede2', mat: MAT.CERAMIC, roughness: 0.20 });
        for (let cn = 0; cn < 3; cn++) {
          const czCan = 1.14 + cn * 0.14;
          mb.addCylinder(-5.08, 1.075, czCan, 0.046, 0.046, 0.13, 12, {
            color: cn === 1 ? accentHex : '#ebe4d8',
            mat: MAT.CERAMIC,
            roughness: 0.24,
          });
          mb.addCylinder(-5.08, 1.148, czCan, 0.048, 0.048, 0.022, 12, barWood);
        }
      }

      const bedStyle = { woodHex, throwHex };
      const lampCeramicHex = shiftHue(duvetHex, 14, 0.88, 0.85);

      if (homeLayout === 1) {
        // Layout B: Studio Apartment (Kitchenette left, Sofa center-back, Bed right)
        mb.addBeveledBox(-3.65, 0.45, -2.42, 2.55, 0.90, 0.78, 0.02, { color: woodHex, mat: MAT.WOOD_DARK, roughness: 0.46 });
        mb.addBeveledBox(-3.65, 0.93, -2.40, 2.65, 0.07, 0.84, 0.015, { color: '#dcd5ca', mat: MAT.MARBLE, roughness: 0.18 });
        // Glazed subway ceramic backsplash behind kitchen counter
        mb.addBox(-3.65, 1.44, -2.94, 2.52, 0.92, 0.03, { color: '#d8d5cc', mat: MAT.SUBWAY_TILE, roughness: 0.18 });
        // Upper cabinets + brass door pulls
        mb.addBeveledBox(-3.70, 2.30, -2.66, 2.35, 0.78, 0.44, 0.02, { color: shiftHue(woodHex, 3, 1.0, 1.08), mat: MAT.WOOD_DARK, roughness: 0.48 });
        for (const kx of [-4.25, -3.70, -3.15]) {
          mb.addCylinder(kx, 2.08, -2.43, 0.010, 0.010, 0.14, 6, { color: '#d4af52', mat: MAT.METAL, roughness: 0.22, metallic: 0.9 });
          mb.addCylinder(kx, 0.70, -2.02, 0.010, 0.010, 0.14, 6, { color: '#d4af52', mat: MAT.METAL, roughness: 0.22, metallic: 0.9 });
        }
        // Brushed steel kettle with live steam!
        mb.addLathe(-4.15, 0.96, -2.30, [[0, 0], [0.13, 0], [0.14, 0.12], [0.10, 0.24], [0.06, 0.28]], 14, { color: '#bcc4cc', mat: MAT.METAL, roughness: 0.20, metallic: 0.85 });
        emitters.push({ pos: [-4.15, 1.32, -2.30], kind: 'steam' });
        // Two sculpted glazed ceramic mugs with handles!
        mb.addMug(-3.45, 0.965, -2.26, 1.0, '#f2ede2', 0.35);
        mb.addMug(-3.16, 0.965, -2.26, 1.0, accentHex, -0.55);
        // Mid-century sofa facing front + tapered walnut legs + accent throw pillows
        mb.addBeveledBox(-0.4, 0.36, -1.95, 2.15, 0.38, 0.86, 0.05, { color: upholsteryHex, mat: MAT.FABRIC, roughness: 0.84 });
        mb.addBeveledBox(-0.4, 0.74, -2.28, 2.15, 0.48, 0.22, 0.05, { color: shiftHue(upholsteryHex, 0, 1.0, 1.12), mat: MAT.FABRIC, roughness: 0.84 });
        mb.addBeveledBox(-1.42, 0.52, -1.95, 0.18, 0.46, 0.86, 0.04, { color: shiftHue(upholsteryHex, 0, 1.0, 0.90), mat: MAT.FABRIC, roughness: 0.84 });
        mb.addBeveledBox(0.62, 0.52, -1.95, 0.18, 0.46, 0.86, 0.04, { color: shiftHue(upholsteryHex, 0, 1.0, 0.90), mat: MAT.FABRIC, roughness: 0.84 });
        // Plush contrast throw pillows tucked into sofa corners
        mb.addEllipsoid(-1.14, 0.64, -2.06, 0.17, 0.18, 0.11, 10, 8, { color: accentHex, mat: MAT.FABRIC, roughness: 0.86 }, [0.15, 0.35, -0.18]);
        mb.addEllipsoid(0.34, 0.64, -2.06, 0.17, 0.18, 0.11, 10, 8, { color: throwHex, mat: MAT.FABRIC, roughness: 0.86 }, [0.15, -0.35, 0.18]);
        // Bed on right
        const { bedTopY, pillow, blanketEdgeX } = addHomeBed3D(mb, 3.05, -1.35, -1, duvetHex, bedStyle);
        addNightstandLamp(mb, vb, lights, 1.72, -1.78, warmLights, woodHex, lampCeramicHex);
        sleepSpot = { x: 3.05, bedTopY, z: -1.35, facingX: -1, pillow, blanketEdgeX, duvetHex };
        mainPos = [-0.25, 0, 0.48];
        npcSlots = [{ pos: [-2.05, 0, 0.35], yaw: 0.5 }, { pos: [1.45, 0, 0.75], yaw: -0.45 }];
        walkLaneZ = 0.48;
        stations = [
          { id: 'home_b_sleep', tag: 'home_bed_sleep', pos: [3.05, bedTopY, -1.35], yaw: -Math.PI * 0.5, zone: 'bed' },
          { id: 'home_b_bed_sit', tag: 'home_bed_sit', pos: [3.05, bedTopY, -1.35], yaw: -Math.PI * 0.5, zone: 'bed' },
          { id: 'home_b_kitchen', tag: 'home_kitchen', pos: [-3.55, 0, -1.55], yaw: Math.PI, zone: 'floor' },
          { id: 'home_b_sofa_l', tag: 'seat_sofa', pos: [-0.88, 0, -1.82], yaw: 0.08, seatHeight: 0.54, zone: 'floor' },
          { id: 'home_b_sofa_r', tag: 'seat_sofa', pos: [0.12, 0, -1.82], yaw: -0.10, seatHeight: 0.54, zone: 'floor' },
          { id: 'home_b_dresser', tag: 'home_dresser', pos: [-2.42, 0, -1.55], yaw: Math.PI, zone: 'floor' },
          { id: 'home_b_rug', tag: 'home_rug', pos: [-0.25, 0, 0.42], yaw: 0.14, zone: 'floor' },
          { id: 'home_b_win', tag: 'stand_window', pos: [0.95, 0, -1.18], yaw: Math.PI, zone: 'floor' },
          { id: 'home_b_door', tag: 'home_door', pos: [3.95, 0, -0.35], yaw: -0.45, zone: 'floor' },
        ];
      } else if (homeLayout === 2) {
        // Layout C: Cottage Study (Bookshelf left, Bed center-left, Armchair + Floor lamp right)
        addBookshelf(mb, -4.35, -2.42, 1.55, 2.55, 4, homeHash % 997);
        const { bedTopY, pillow, blanketEdgeX } = addHomeBed3D(mb, -2.10, -1.45, 1, duvetHex, bedStyle);
        addNightstandLamp(mb, vb, lights, -0.76, -1.85, warmLights, woodHex, lampCeramicHex);
        sleepSpot = { x: -2.10, bedTopY, z: -1.45, facingX: 1, pillow, blanketEdgeX, duvetHex };
        // Potted windowsill herb plant near center-right
        addPottedPlant(mb, 0.65, 0, -2.35, 0.78, (homeHash % 89) + 5);
        // Plush cognac/personalized armchair + lumbar accent pillow
        mb.addBeveledBox(2.25, 0.38, -1.45, 1.05, 0.38, 0.96, 0.06, { color: upholsteryHex, mat: MAT.FABRIC, roughness: 0.78 });
        mb.addBeveledBox(2.25, 0.78, -1.82, 1.05, 0.56, 0.24, 0.06, { color: shiftHue(upholsteryHex, 0, 1.0, 1.12), mat: MAT.FABRIC, roughness: 0.78 });
        mb.addBeveledBox(1.78, 0.56, -1.45, 0.18, 0.44, 0.92, 0.04, { color: shiftHue(upholsteryHex, 0, 1.0, 0.90), mat: MAT.FABRIC, roughness: 0.78 });
        mb.addBeveledBox(2.72, 0.56, -1.45, 0.18, 0.44, 0.92, 0.04, { color: shiftHue(upholsteryHex, 0, 1.0, 0.90), mat: MAT.FABRIC, roughness: 0.78 });
        mb.addEllipsoid(2.25, 0.64, -1.62, 0.24, 0.14, 0.10, 10, 8, { color: accentHex, mat: MAT.FABRIC, roughness: 0.86 }, [0.18, 0, 0]);
        // Small round walnut side table + steaming ceramic tea mug beside armchair
        addTable(mb, 3.08, -1.10, 0.26, 0.54, woodHex, '#2b241d');
        mb.addMug(3.05, 0.57, -1.08, 0.92, '#ede6d6', -0.4);
        // Tall brass floor lamp with finial
        mb.addCylinder(3.15, 0.04, -1.75, 0.22, 0.18, 0.08, 16, { color: '#b5944a', mat: MAT.METAL, roughness: 0.24, metallic: 0.88 });
        mb.addCylinder(3.15, 1.05, -1.75, 0.025, 0.025, 1.98, 10, { color: '#b5944a', mat: MAT.METAL, roughness: 0.24, metallic: 0.88 });
        mb.addCylinder(3.15, 2.08, -1.75, 0.28, 0.18, 0.32, 16, {
          color: warmLights ? '#ffd98a' : '#a0a6ad',
          mat: warmLights ? MAT.EMISSIVE : MAT.FABRIC,
          emissive: warmLights ? 1.65 : 0,
        });
        mb.addEllipsoid(3.15, 2.26, -1.75, 0.028, 0.036, 0.028, 8, 6, { color: '#cfa84e', mat: MAT.METAL, roughness: 0.20, metallic: 0.9 });
        if (warmLights) {
          addVolumetricCone(vb, 3.15, 1.95, -1.75, 0.24, 1.15, 1.9, '#ffcb7a', 0.11);
          if (lights.length < 8) {
            lights.push({ pos: [3.15, 1.98, -1.75], radius: 5.0, color: hexToRgb('#ffbe6e'), intensity: 2.0 });
          }
        }
        mainPos = [0.45, 0, 0.48];
        npcSlots = [{ pos: [2.15, 0, 0.45], yaw: -0.5 }, { pos: [-0.85, 0, 0.85], yaw: 0.45 }];
        walkLaneZ = 0.48;
        stations = [
          { id: 'home_c_sleep', tag: 'home_bed_sleep', pos: [-2.10, bedTopY, -1.45], yaw: Math.PI * 0.5, zone: 'bed' },
          { id: 'home_c_bed_sit', tag: 'home_bed_sit', pos: [-2.10, bedTopY, -1.45], yaw: Math.PI * 0.5, zone: 'bed' },
          { id: 'home_c_armchair', tag: 'seat_armchair', pos: [2.25, 0, -1.32], yaw: -0.14, seatHeight: 0.55, zone: 'floor' },
          { id: 'home_c_shelf', tag: 'work_shelf', pos: [-4.15, 0, -1.68], yaw: Math.PI, zone: 'floor' },
          { id: 'home_c_plant', tag: 'stand_plant', pos: [0.65, 0, -1.72], yaw: Math.PI, zone: 'floor' },
          { id: 'home_c_win', tag: 'stand_window', pos: [-0.05, 0, -2.05], yaw: Math.PI, zone: 'floor' },
          { id: 'home_c_dresser', tag: 'home_dresser', pos: [3.75, 0, -1.65], yaw: Math.PI, zone: 'floor' },
          { id: 'home_c_rug', tag: 'home_rug', pos: [0.35, 0, 0.42], yaw: 0.10, zone: 'floor' },
          { id: 'home_c_door', tag: 'home_door', pos: [4.05, 0, -1.95], yaw: 0.15, zone: 'floor' },
        ];
      } else {
        // Layout A: Bedroom (Bed left, Nightstand + lamp, Dresser + Mirror + Armchair right)
        const { bedTopY, pillow, blanketEdgeX } = addHomeBed3D(mb, -3.25, -1.42, 1, duvetHex, bedStyle);
        addNightstandLamp(mb, vb, lights, -1.85, -1.82, warmLights, woodHex, lampCeramicHex);
        sleepSpot = { x: -3.25, bedTopY, z: -1.42, facingX: 1, pillow, blanketEdgeX, duvetHex };
        // Right wooden dresser with paneled drawers, brass pulls & real silvered glass vanity mirror!
        mb.addBeveledBox(2.55, 0.46, -2.42, 1.65, 0.92, 0.62, 0.025, { color: woodHex, mat: MAT.WOOD_DARK, roughness: 0.44 });
        for (const dy of [0.24, 0.50, 0.74]) {
          mb.addBeveledBox(2.55, dy, -2.10, 1.48, 0.20, 0.025, 0.008, { color: shiftHue(woodHex, 3, 1.0, 1.12), mat: MAT.WOOD_DARK, roughness: 0.40 });
          mb.addEllipsoid(2.15, dy, -2.08, 0.022, 0.022, 0.022, 8, 6, { color: '#d4af52', mat: MAT.METAL, roughness: 0.20, metallic: 0.9 });
          mb.addEllipsoid(2.95, dy, -2.08, 0.022, 0.022, 0.022, 8, 6, { color: '#d4af52', mat: MAT.METAL, roughness: 0.20, metallic: 0.9 });
        }
        mb.addBeveledBox(2.55, 0.94, -2.40, 1.74, 0.06, 0.68, 0.015, { color: shiftHue(woodHex, 5, 1.02, 1.20), mat: MAT.WOOD_DARK, roughness: 0.36 });
        // Mitered walnut mirror frame + real reflective MAT.MIRROR glass!
        mb.addBeveledBox(2.60, 1.88, -2.93, 1.18, 0.94, 0.07, 0.022, { color: woodHex, mat: MAT.WOOD_DARK, roughness: 0.38 });
        mb.addQuad(2.60, 1.88, -2.885, 1.00, 0.78, { color: '#9ab4ca', mat: MAT.MIRROR, roughness: 0.05 });
        // Framed tabletop painting, glazed ceramic vase & stacked books
        mb.addBox(2.02, 1.22, -2.42, 0.38, 0.44, 0.05, { color: '#c4ae7c', mat: MAT.WOOD_DARK, roughness: 0.4 });
        mb.addQuad(2.02, 1.22, -2.39, 0.30, 0.36, { color: '#ffffff', mat: MAT.ART_CANVAS, anim: artAnimSeed + 1.5 });
        mb.addLathe(2.48, 0.97, -2.38, [[0, 0], [0.055, 0], [0.082, 0.09], [0.048, 0.19], [0.062, 0.23]], 12, { color: lampCeramicHex, mat: MAT.CERAMIC, roughness: 0.14 });
        mb.addBox(2.92, 1.00, -2.36, 0.34, 0.06, 0.24, { color: accentHex, mat: MAT.MATTE, roughness: 0.65 });
        mb.addBox(2.90, 1.06, -2.36, 0.30, 0.06, 0.22, { color: duvetHex, mat: MAT.MATTE, roughness: 0.65 }, [0, 0.18, 0]);
        addPottedPlant(mb, 3.85, 0, -2.15, 0.85, homeHash % 71);
        // Cozy bedroom reading armchair + accent cushion on front-right
        mb.addBeveledBox(3.45, 0.36, -0.35, 0.92, 0.34, 0.84, 0.05, { color: upholsteryHex, mat: MAT.FABRIC, roughness: 0.82 }, [0, -0.62, 0]);
        mb.addBeveledBox(3.68, 0.72, -0.58, 0.92, 0.48, 0.20, 0.05, { color: shiftHue(upholsteryHex, 0, 1.0, 1.12), mat: MAT.FABRIC, roughness: 0.82 }, [0, -0.62, 0]);
        mb.addEllipsoid(3.52, 0.61, -0.45, 0.19, 0.15, 0.10, 10, 8, { color: accentHex, mat: MAT.FABRIC, roughness: 0.86 }, [0.16, -0.62, 0]);
        mainPos = [0.35, 0, 0.48];
        npcSlots = [{ pos: [1.95, 0, 0.55], yaw: -0.5 }, { pos: [-1.15, 0, 0.92], yaw: 0.45 }];
        walkLaneZ = 0.48;
        stations = [
          { id: 'home_a_sleep', tag: 'home_bed_sleep', pos: [-3.25, bedTopY, -1.42], yaw: Math.PI * 0.5, zone: 'bed' },
          { id: 'home_a_bed_sit', tag: 'home_bed_sit', pos: [-3.25, bedTopY, -1.42], yaw: Math.PI * 0.5, zone: 'bed' },
          { id: 'home_a_dresser', tag: 'home_dresser', pos: [2.55, 0, -1.68], yaw: Math.PI, zone: 'floor' },
          { id: 'home_a_armchair', tag: 'seat_armchair', pos: [3.35, 0, -0.25], yaw: -0.62, seatHeight: 0.52, zone: 'floor' },
          { id: 'home_a_plant', tag: 'stand_plant', pos: [3.48, 0, -1.55], yaw: 0.65, zone: 'floor' },
          { id: 'home_a_win', tag: 'stand_window', pos: [0.0, 0, -2.05], yaw: Math.PI, zone: 'floor' },
          { id: 'home_a_rug', tag: 'home_rug', pos: [0.22, 0, 0.42], yaw: 0.14, zone: 'floor' },
          { id: 'home_a_door', tag: 'home_door', pos: [4.08, 0, -1.95], yaw: 0.2, zone: 'floor' },
        ];
      }
    } else if (kind === 'bar') {
      // ===== NEAT BOURBON BAR & LOUNGE (SIGNATURE SHOWPIECE!) =====
      signIsNeon = true;
      signAccent = '#ff6ec7';
      addIndoorShell(mb, {
        wallHex: '#2a1d24',
        wallMat: MAT.BRICK,
        wainscotHex: '#2e1d16',
        floorHex: '#4f3524',
        floorMat: MAT.WOOD_FLOOR,
        ceilingHex: '#131018',
        curtainHex: '#541f2a',
        sconces: true,
        sconcesWarm: true,
        signIsNeon: true,
        signAccent: '#ff6ec7',
      });

      // Polished Mahogany Bar Counter on left with raised front paneling, beveled overhang & brass footrail!
      mb.addBeveledBox(-3.15, 0.54, -0.78, 3.05, 1.06, 0.88, 0.025, { color: '#4a2b1d', mat: MAT.WOOD_DARK, roughness: 0.32 });
      for (let bp = 0; bp < 3; bp++) {
        mb.addBeveledBox(-4.12 + bp * 0.97, 0.56, -0.33, 0.78, 0.66, 0.032, 0.012, { color: '#583322', mat: MAT.WOOD_DARK, roughness: 0.30 });
      }
      mb.addBeveledBox(-3.15, 1.10, -0.74, 3.22, 0.09, 1.04, 0.022, { color: '#613825', mat: MAT.WOOD_DARK, roughness: 0.20 });
      // Brass footrail along front base of bar + vertical support brackets
      mb.addCylinder(-3.15, 0.17, -0.22, 0.022, 0.022, 2.95, 12, { color: '#d8b454', mat: MAT.METAL, roughness: 0.18, metallic: 0.92 }, [0, 0, Math.PI * 0.5]);
      for (const bx of [-4.45, -3.15, -1.85]) {
        mb.addCylinder(bx, 0.17, -0.28, 0.014, 0.014, 0.14, 8, { color: '#d8b454', mat: MAT.METAL, roughness: 0.20, metallic: 0.92 }, [Math.PI * 0.5, 0, 0]);
      }

      // Chrome Double Draft Beer Tap Tower + Brushed Stainless Drip Tray on bar top
      mb.addBeveledBox(-3.68, 1.155, -0.66, 0.68, 0.022, 0.26, 0.006, { color: '#aeb8c2', mat: MAT.METAL, roughness: 0.24, metallic: 0.88 });
      mb.addCylinder(-3.85, 1.32, -0.76, 0.055, 0.048, 0.38, 14, { color: '#cdd5dc', mat: MAT.METAL, roughness: 0.14, metallic: 0.95 });
      mb.addCylinder(-3.52, 1.32, -0.76, 0.055, 0.048, 0.38, 14, { color: '#cdd5dc', mat: MAT.METAL, roughness: 0.14, metallic: 0.95 });
      mb.addLimb([-3.85, 1.50, -0.76], [-3.85, 1.66, -0.68], 0.02, 0.028, 8, { color: '#1d2024', mat: MAT.MATTE, roughness: 0.3 });
      mb.addLimb([-3.52, 1.50, -0.76], [-3.52, 1.66, -0.68], 0.02, 0.028, 8, { color: '#8f2f28', mat: MAT.MATTE, roughness: 0.3 });
      // Stainless Boston cocktail shaker tin + whiskey rocks glasses + stemmed coupe glass on bar!
      mb.addLathe(-2.98, 1.145, -0.82, [[0, 0], [0.036, 0], [0.044, 0.14], [0.030, 0.19], [0.022, 0.21]], 12, { color: '#d0d8e0', mat: MAT.METAL, roughness: 0.14, metallic: 0.94 });
      mb.addCylinder(-2.60, 1.195, -0.58, 0.040, 0.045, 0.10, 12, { color: '#e69b35', mat: MAT.GLASS_BOTTLE, emissive: 0.72 });
      mb.addBox(-2.60, 1.21, -0.58, 0.032, 0.032, 0.032, { color: '#e4f2fa', mat: MAT.GLASS_BOTTLE, emissive: 0.35 }, [0.25, 0.4, 0.2]);
      mb.addStemmedGlass(-2.18, 1.145, -0.58, 1.0, '#c83c36', 0.65);

      // Backlit Tiered Bourbon Bottle Display Shelf with REAL SILVERED GLASS BACK-BAR MIRROR!
      mb.addBeveledBox(-3.45, 1.62, -2.91, 2.62, 1.88, 0.08, 0.015, { color: '#261710', mat: MAT.WOOD_DARK, roughness: 0.45 });
      mb.addQuad(-3.45, 1.72, -2.862, 2.40, 1.56, { color: '#708496', mat: MAT.MIRROR, roughness: 0.05 });
      mb.addBox(-4.72, 1.62, -2.74, 0.08, 1.88, 0.36, { color: '#3b2418', mat: MAT.WOOD_DARK, roughness: 0.4 });
      mb.addBox(-2.18, 1.62, -2.74, 0.08, 1.88, 0.36, { color: '#3b2418', mat: MAT.WOOD_DARK, roughness: 0.4 });
      mb.addBeveledBox(-3.45, 2.58, -2.72, 2.74, 0.09, 0.42, 0.02, { color: '#4c2e1f', mat: MAT.WOOD_DARK, roughness: 0.36 });
      const bottlePalette = ['#f0a435', '#d46624', '#3ab56e', '#ecc048', '#c83e36', '#f5b248', '#4cc480'];
      for (let tier = 0; tier < 3; tier++) {
        const ty = 1.02 + tier * 0.48;
        mb.addBox(-3.45, ty, -2.72, 2.48, 0.045, 0.36, { color: '#5b3826', mat: MAT.WOOD_DARK, roughness: 0.36 });
        // Warm amber LED strip lighting the bottles from behind!
        mb.addBox(-3.45, ty + 0.055, -2.845, 2.38, 0.04, 0.03, { color: '#ffae48', mat: MAT.EMISSIVE, emissive: 1.7 });
        for (let b = 0; b < 7; b++) {
          const bx = -4.42 + b * 0.32 + (tier % 2) * 0.05;
          addBottle(mb, bx, ty + 0.025, -2.66, bottlePalette[(b + tier * 2) % bottlePalette.length], 0.95 + ((b + tier) % 3) * 0.14, 1.2);
        }
      }
      // Back-bar golden light source
      lights.push({ pos: [-3.4, 1.75, -2.15], radius: 5.5, color: hexToRgb('#ff9e42'), intensity: 2.3 });

      // 3 Turned Wooden Barstools with circular brass footrest rings!
      for (let s = 0; s < 3; s++) {
        const sx = -4.05 + s * 0.92;
        const sz = 0.08;
        mb.addLathe(
          sx,
          0.66,
          sz,
          [[0, 0], [0.22, 0], [0.24, 0.05], [0.22, 0.09], [0, 0.10]],
          16,
          { color: '#7a4b2e', mat: MAT.FABRIC, roughness: 0.62 },
        );
        for (let lg = 0; lg < 4; lg++) {
          const a = (lg / 4) * Math.PI * 2 + 0.4;
          mb.addLimb([sx + Math.cos(a) * 0.13, 0.66, sz + Math.sin(a) * 0.13], [sx + Math.cos(a) * 0.20, 0.0, sz + Math.sin(a) * 0.20], 0.022, 0.018, 6, { color: '#2b1e16', mat: MAT.WOOD_DARK, roughness: 0.5 }, false);
        }
        mb.addTorus(sx, 0.24, sz, 0.175, 0.014, 16, 6, { color: '#c8a24a', mat: MAT.METAL, roughness: 0.22, metallic: 0.88 });
      }

      // Cozy High-top Lounge Table + Brass Candlestick + Table Caddy + Stemmed Cocktail & Rocks Glass on Right!
      addTable(mb, 3.25, -0.75, 0.54, 0.96, '#543322', '#262930');
      addCandle(mb, lights, 3.25, 0.99, -0.75, 1.3, true);
      addTableCaddy3D(mb, 3.16, 0.99, -0.94, '#541f2a', true);
      mb.addCylinder(3.04, 1.04, -0.62, 0.038, 0.044, 0.10, 12, { color: '#e69b35', mat: MAT.GLASS_BOTTLE, emissive: 0.72 });
      mb.addStemmedGlass(3.48, 0.99, -0.82, 0.95, '#c43e3b', 0.62);

      // 4 Iconic Hanging Edison Pendant Bulbs flanking the neon signboard with Volumetric Light Cones!
      for (const px of [-3.55, -1.75, 1.75, 3.55]) {
        addPendantLamp(mb, vb, lights, px, 3.12, -0.65, 3.9, true, 0.115, Math.abs(px) < 2.0, '#2a221d', '#ffd470');
      }
      // Neon Sign Magenta Bounce Light!
      lights.push({ pos: [0, 3.18, -2.35], radius: 5.5, color: hexToRgb('#ff6ec7'), intensity: 1.85 });
      emitters.push({ pos: [-1.2, 2.2, -0.6], kind: 'dust' }, { pos: [2.0, 2.1, -0.5], kind: 'dust' });

      mainPos = [0.25, 0, 0.55];
      mainYaw = 0.12;
      walkLaneZ = 0.85;
      npcSlots = [
        { pos: [-2.75, 0, 0.62], yaw: 0.62 },
        { pos: [2.20, 0, 0.30], yaw: -0.55 },
        { pos: [-1.45, 0, -0.25], yaw: 0.42 },
        { pos: [3.65, 0, 0.85], yaw: -0.82 },
        { pos: [-3.95, 0, 0.95], yaw: 0.78 },
      ];
      stations = [
        { id: 'bar_work_bottles', tag: 'work_bottles', pos: [-3.42, 0, -2.02], yaw: Math.PI, isWork: true, zone: 'behind_bar' },
        { id: 'bar_work_taps', tag: 'work_taps', pos: [-3.68, 0, -1.62], yaw: 0.08, isWork: true, zone: 'behind_bar' },
        { id: 'bar_work_counter', tag: 'work_bar', pos: [-2.52, 0, -1.62], yaw: 0.14, isWork: true, zone: 'behind_bar' },
        { id: 'bar_stool_0', tag: 'seat_stool', pos: [-4.05, 0, 0.08], yaw: Math.PI, seatHeight: 0.75, zone: 'floor' },
        { id: 'bar_stool_1', tag: 'seat_stool', pos: [-3.13, 0, 0.08], yaw: Math.PI, seatHeight: 0.75, zone: 'floor' },
        { id: 'bar_stool_2', tag: 'seat_stool', pos: [-2.21, 0, 0.08], yaw: Math.PI, seatHeight: 0.75, zone: 'floor' },
        { id: 'bar_hightop_l', tag: 'stand_table', pos: [2.32, 0, -0.58], yaw: 1.25, zone: 'floor' },
        { id: 'bar_hightop_r', tag: 'stand_table', pos: [4.12, 0, -0.45], yaw: -1.35, zone: 'floor' },
        { id: 'bar_lounge_0', tag: 'stand_table', pos: [0.55, 0, 0.55], yaw: -0.45, zone: 'floor' },
        { id: 'bar_window', tag: 'stand_window', pos: [0.0, 0, -2.05], yaw: Math.PI, zone: 'floor' },
      ];
    } else if (kind === 'restaurant') {
      addIndoorShell(mb, {
        wallHex: '#2f211c',
        wallMat: MAT.PLASTER,
        wainscotHex: '#3f281c',
        floorHex: '#593b27',
        floorMat: MAT.WOOD_FLOOR,
        curtainHex: '#6c5642',
        sconces: true,
        sconcesWarm: true,
        signAccent: '#f2b857',
      });
      // Ornate Persian dining-room center aisle rug!
      mb.addDisk(0.05, 0.013, 0.15, 1.32, 2.15, 32, { color: '#6b2928', mat: MAT.RUG, roughness: 0.90 });
      addRugSurface(0.05, 0.15, 1.32, 2.15);

      // Chef's Kitchen Pass-Through Arch & Warm Glowing Kitchen Depth on back-right!
      mb.addBeveledBox(3.15, 1.65, -2.84, 2.35, 1.48, 0.24, 0.03, { color: '#4f3524', mat: MAT.WOOD_DARK, roughness: 0.42 });
      mb.addBox(3.15, 1.68, -2.74, 2.02, 1.18, 0.08, { color: '#ffb966', mat: MAT.EMISSIVE, emissive: 0.95 });
      mb.addBeveledBox(3.15, 1.02, -2.56, 2.48, 0.10, 0.48, 0.02, { color: '#8a929a', mat: MAT.METAL, roughness: 0.24, metallic: 0.82 });
      // Stacked glazed porcelain plates + chrome food dome cloche on kitchen pass!
      for (let st = 0; st < 4; st++) {
        mb.addCylinder(2.38, 1.09 + st * 0.022, -2.52, 0.14, 0.16, 0.018, 16, { color: '#f4f0e8', mat: MAT.CERAMIC, roughness: 0.12 });
      }
      mb.addEllipsoid(3.45, 1.07, -2.52, 0.18, 0.13, 0.18, 16, 10, { color: '#d4dce4', mat: MAT.METAL, roughness: 0.14, metallic: 0.94 }, undefined, 0, Math.PI * 0.5);
      mb.addEllipsoid(3.45, 1.21, -2.52, 0.024, 0.024, 0.024, 8, 6, { color: '#d4dce4', mat: MAT.METAL, roughness: 0.14, metallic: 0.94 });
      // Fluttering order tickets hanging along the pass rail
      for (let k = 0; k < 5; k++) {
        mb.addBox(2.38 + k * 0.38, 2.05, -2.64, 0.16, 0.24, 0.015, { color: '#f2eee4', mat: MAT.MATTE, roughness: 0.8, anim: 0.45 + k * 0.12 });
      }
      lights.push({ pos: [3.15, 1.75, -2.25], radius: 5.5, color: hexToRgb('#ffb45c'), intensity: 2.2 });

      // Wine & Plate Host Stand on left
      mb.addBeveledBox(-3.45, 0.56, -1.65, 1.65, 1.12, 0.72, 0.025, { color: '#4c3020', mat: MAT.WOOD_DARK, roughness: 0.4 });
      for (let b = 0; b < 5; b++) addBottle(mb, -4.0 + b * 0.25, 1.13, -1.75, b % 2 ? '#3d8f56' : '#a63434', 1.0, 0.65);

      // Two Dressed Bistro Dining Tables with Linen, Porcelain Place Settings, Stemmed Wine Glasses & Candles!
      for (const [tx, tz] of [[-2.35, -0.15], [2.55, -0.15]]) {
        addTable(mb, tx, tz, 0.64, 0.78, '#ede7dc', '#282c32');
        mb.addCylinder(tx, 0.74, tz, 0.66, 0.66, 0.12, 20, { color: '#e6dfd2', mat: MAT.FABRIC, roughness: 0.85 });
        addChair(mb, tx - 0.82, tz, Math.PI * 0.5);
        addChair(mb, tx + 0.82, tz, -Math.PI * 0.5);
        addCandle(mb, lights, tx, 0.81, tz, tx * 3.1, true);
        addTableCaddy3D(mb, tx, 0.81, tz - 0.22, '#7d262b', true);
        // Fine dining place settings on both sides of table
        for (const side of [-1, 1]) {
          // Glazed white porcelain dinner plate + folded burgundy napkin + stemmed wine glass
          mb.addCylinder(tx + side * 0.38, 0.82, tz, 0.12, 0.14, 0.018, 16, { color: '#f5f2ea', mat: MAT.CERAMIC, roughness: 0.12 });
          mb.addBox(tx + side * 0.38, 0.835, tz, 0.09, 0.014, 0.14, { color: '#7d262b', mat: MAT.FABRIC, roughness: 0.84 });
          mb.addStemmedGlass(tx + side * 0.26, 0.81, tz + side * 0.20, 0.92, side < 0 ? '#a82230' : '#e6c862', 0.55);
        }
      }
      // Symmetrical flanking brass pendants so signboard stays 100% unobstructed!
      addPendantLamp(mb, vb, lights, -2.35, 3.08, -0.15, 3.9, true, 0.10, true, '#6e4e2a', '#ffd98a');
      addPendantLamp(mb, vb, lights, 2.55, 3.08, -0.15, 3.9, true, 0.10, true, '#6e4e2a', '#ffd98a');
      mainPos = [0.1, 0, 0.68];
      walkLaneZ = 0.82;
      npcSlots = [
        { pos: [-1.20, 0, 0.75], yaw: 0.45 },
        { pos: [1.38, 0, 0.78], yaw: -0.45 },
        { pos: [-3.55, 0, 0.85], yaw: 0.65 },
        { pos: [3.65, 0, 0.82], yaw: -0.65 },
        { pos: [-0.85, 0, -1.05], yaw: 0.25 },
      ];
      stations = [
        { id: 'rest_work_pass', tag: 'work_pass', pos: [3.15, 0, -1.96], yaw: Math.PI, isWork: true, zone: 'floor' },
        { id: 'rest_work_host', tag: 'work_host', pos: [-3.45, 0, -2.26], yaw: 0.10, isWork: true, zone: 'behind_counter' },
        { id: 'rest_work_serve_l', tag: 'work_counter', pos: [-1.45, 0, 0.72], yaw: -2.4, isWork: true, zone: 'floor' },
        { id: 'rest_work_serve_r', tag: 'work_counter', pos: [1.55, 0, 0.72], yaw: 2.4, isWork: true, zone: 'floor' },
        { id: 'rest_seat_l1', tag: 'seat_dining', pos: [-3.17, 0, -0.15], yaw: Math.PI * 0.5, seatHeight: 0.53, zone: 'floor' },
        { id: 'rest_seat_l2', tag: 'seat_dining', pos: [-1.53, 0, -0.15], yaw: -Math.PI * 0.5, seatHeight: 0.53, zone: 'floor' },
        { id: 'rest_seat_r1', tag: 'seat_dining', pos: [1.73, 0, -0.15], yaw: Math.PI * 0.5, seatHeight: 0.53, zone: 'floor' },
        { id: 'rest_seat_r2', tag: 'seat_dining', pos: [3.37, 0, -0.15], yaw: -Math.PI * 0.5, seatHeight: 0.53, zone: 'floor' },
        { id: 'rest_window', tag: 'stand_window', pos: [0.0, 0, -1.95], yaw: Math.PI, zone: 'floor' },
      ];
    } else if (kind === 'cafe' || kind === 'bakery') {
      const isBakery = kind === 'bakery';
      addIndoorShell(mb, {
        wallHex: isBakery ? '#3b2b22' : '#30241e',
        wallMat: isBakery ? MAT.BRICK : MAT.PLASTER,
        wainscotHex: '#463123',
        floorHex: '#664a33',
        floorMat: MAT.WOOD_FLOOR,
        curtainHex: '#7c6751',
        sconces: true,
        sconcesWarm: warmLights,
        signAccent: '#f2c166',
      });
      // Artisanal Espresso / Pastry Counter on left
      mb.addBeveledBox(-3.0, 0.52, -1.05, 3.25, 1.04, 0.92, 0.025, { color: '#543927', mat: MAT.WOOD_DARK, roughness: 0.44 });
      mb.addBeveledBox(-3.0, 1.06, -1.02, 3.38, 0.07, 1.02, 0.015, { color: '#dcd5ca', mat: MAT.MARBLE, roughness: 0.18 });

      if (!isBakery) {
        // Gleaming Italian Dual-Group 3D Espresso Machine with Gunmetal/Chrome Trim, Walnut Handles & Cup Warmer!
        mb.addBeveledBox(-3.75, 1.38, -1.10, 0.96, 0.54, 0.56, 0.028, { color: '#58626e', mat: MAT.METAL, roughness: 0.20, metallic: 0.92 });
        mb.addBeveledBox(-3.75, 1.56, -0.92, 0.98, 0.14, 0.24, 0.018, { color: '#bcc6d0', mat: MAT.METAL, roughness: 0.14, metallic: 0.95 });
        mb.addBox(-3.75, 1.24, -0.80, 0.84, 0.24, 0.12, { color: '#181d22', mat: MAT.METAL, roughness: 0.32, metallic: 0.72 });
        // Stainless drip tray grate at counter level
        mb.addBeveledBox(-3.75, 1.105, -0.76, 0.88, 0.025, 0.24, 0.006, { color: '#9aa4ae', mat: MAT.METAL, roughness: 0.24, metallic: 0.88 });
        // Top brass cup-warmer rail + stacked glazed demitasse espresso cups!
        mb.addCylinder(-3.75, 1.70, -0.86, 0.009, 0.009, 0.90, 8, { color: '#d4af52', mat: MAT.METAL, roughness: 0.20, metallic: 0.92 }, [0, 0, Math.PI * 0.5]);
        for (let sc = 0; sc < 4; sc++) {
          mb.addMug(-4.06 + sc * 0.20, 1.65, -1.08, 0.72, sc % 2 === 0 ? '#f3efe6' : '#3d685e', sc * 0.7);
        }
        // Brass pressure gauge dials + chrome steam wand
        for (const gx of [-4.02, -3.48]) {
          mb.addCylinder(gx, 1.54, -0.79, 0.042, 0.042, 0.025, 12, { color: '#d4af52', mat: MAT.METAL, roughness: 0.20, metallic: 0.9 }, [Math.PI * 0.5, 0, 0]);
          mb.addDisk(gx, 1.54, -0.775, 0.034, 0.034, 12, { color: '#f2eee4', mat: MAT.CERAMIC, roughness: 0.18 }, [Math.PI * 0.5, 0, 0]);
        }
        mb.addLimb([-3.32, 1.44, -0.82], [-3.22, 1.18, -0.72], 0.010, 0.010, 6, { color: '#d8e0e8', mat: MAT.METAL, roughness: 0.14, metallic: 0.95 }, false);
        // Chrome group heads + walnut portafilter handles + ceramic mugs pulling shots!
        for (const px of [-3.95, -3.55]) {
          mb.addCylinder(px, 1.34, -0.76, 0.045, 0.045, 0.06, 12, { color: '#d4dce4', mat: MAT.METAL, roughness: 0.16, metallic: 0.94 });
          mb.addLimb([px, 1.33, -0.72], [px, 1.31, -0.60], 0.014, 0.018, 8, { color: '#5c3820', mat: MAT.WOOD_DARK, roughness: 0.36 }, true);
          mb.addMug(px, 1.115, -0.75, 0.86, '#f3efe6', px < -3.7 ? 0.5 : -0.5);
        }
        emitters.push({ pos: [-3.75, 1.72, -0.95], kind: 'steam' });
        // Open-Frame Brushed-Brass & Oak Artisan Pastry Display Vitrine (pastries clearly visible!)
        const vitBrass = { color: '#cfa84e', mat: MAT.METAL, roughness: 0.22, metallic: 0.90 };
        const vitWood = { color: '#5c3d26', mat: MAT.WOOD_DARK, roughness: 0.38 };
        // Oak base tray + elevated walnut pastry shelf
        mb.addBeveledBox(-2.25, 1.115, -0.96, 1.16, 0.04, 0.60, 0.01, vitWood);
        mb.addBeveledBox(-2.25, 1.32, -1.02, 1.08, 0.028, 0.44, 0.008, vitWood);
        // 4 slim vertical brushed-brass vitrine corner posts + top perimeter frame rails
        for (const vx of [-2.81, -1.69]) {
          for (const vz of [-1.24, -0.68]) {
            mb.addCylinder(vx, 1.34, vz, 0.014, 0.014, 0.46, 8, vitBrass);
          }
          mb.addCylinder(vx, 1.56, -0.96, 0.013, 0.013, 0.56, 8, vitBrass, [Math.PI * 0.5, 0, 0]);
        }
        mb.addCylinder(-2.25, 1.56, -1.24, 0.013, 0.013, 1.12, 8, vitBrass, [0, 0, Math.PI * 0.5]);
        mb.addCylinder(-2.25, 1.56, -0.68, 0.013, 0.013, 1.12, 8, vitBrass, [0, 0, Math.PI * 0.5]);
        // Warm recessed showcase LED rail beneath top brass crossbar
        mb.addBox(-2.25, 1.545, -1.00, 1.02, 0.014, 0.03, { color: '#ffe0a0', mat: MAT.EMISSIVE, emissive: 1.4 });
        // Lower shelf: flaky golden butter croissants & glazed chocolate eclairs!
        for (let p = 0; p < 4; p++) {
          mb.addEllipsoid(-2.64 + p * 0.26, 1.175, -0.88, 0.095, 0.052, 0.068, 12, 8, {
            color: p % 2 === 0 ? '#d9983e' : '#5e3420',
            mat: MAT.MATTE,
            roughness: 0.55,
          });
        }
        // Upper shelf: domed blueberry muffins & porcelain cake plate with berry tart!
        for (let p = 0; p < 3; p++) {
          mb.addCylinder(-2.60 + p * 0.25, 1.365, -1.00, 0.044, 0.056, 0.055, 10, { color: '#c88c48', mat: MAT.MATTE, roughness: 0.72 });
          mb.addEllipsoid(-2.60 + p * 0.25, 1.40, -1.00, 0.062, 0.042, 0.062, 10, 8, { color: p === 1 ? '#b85c38' : '#d49a4c', mat: MAT.MATTE, roughness: 0.60 });
        }
        mb.addCylinder(-1.90, 1.35, -1.00, 0.13, 0.14, 0.016, 16, { color: '#f4f0e8', mat: MAT.CERAMIC, roughness: 0.12 });
        mb.addCylinder(-1.90, 1.39, -1.00, 0.10, 0.105, 0.06, 14, { color: '#9c2c38', mat: MAT.CERAMIC, roughness: 0.22 });
        // Hand-lettered Cafe Menu Chalkboard behind bar (anim: 1.0 switches chalkboard shader to cafe menu!)
        mb.addBeveledBox(-3.35, 2.25, -2.90, 1.95, 1.15, 0.08, 0.02, { color: '#593d28', mat: MAT.WOOD_DARK, roughness: 0.5 });
        mb.addQuad(-3.35, 2.25, -2.85, 1.78, 0.98, { color: '#222b26', mat: MAT.CHALKBOARD, roughness: 0.9, anim: 1.0 });
      } else {
        // Bakery: Brick Wood-Fired Hearth Oven with Glowing Fire + Wooden Bread Peel & Racks!
        mb.addBeveledBox(-3.65, 1.15, -2.35, 1.85, 2.30, 1.15, 0.06, { color: '#8f4734', mat: MAT.BRICK, roughness: 0.85 });
        mb.addArch(-3.65, 1.05, -1.76, 0.42, 0.64, 0.22, 14, { color: '#6b3324', mat: MAT.BRICK, roughness: 0.85 });
        mb.addBox(-3.65, 1.24, -1.86, 0.82, 0.46, 0.14, { color: '#ff9632', mat: MAT.FLAME, emissive: 2.2, anim: 2.1 });
        // Leaning hardwood bread peel resting against hearth corner
        mb.addLimb([-2.62, 0.0, -1.75], [-2.70, 1.65, -2.18], 0.020, 0.018, 6, { color: '#8c643c', mat: MAT.WOOD_DARK, roughness: 0.48 }, false);
        mb.addBeveledBox(-2.60, 0.22, -1.80, 0.30, 0.38, 0.025, 0.008, { color: '#9c7246', mat: MAT.WOOD_DARK, roughness: 0.52 }, [0.24, 0.1, 0]);
        lights.push({ pos: [-3.65, 1.28, -1.45], radius: 5.5, color: hexToRgb('#ff9238'), intensity: 2.5 });
        emitters.push({ pos: [-3.65, 1.65, -1.65], kind: 'steam' });
        // Golden Sourdough Boules & Baguettes on counter
        for (let b = 0; b < 5; b++) {
          mb.addEllipsoid(-4.2 + b * 0.58, 1.16, -0.96, 0.16, 0.09, 0.12, 12, 8, { color: '#d69745', mat: MAT.MATTE, roughness: 0.65 });
        }
        // Tall Wooden Bread Rack on right
        addBookshelf(mb, 3.65, -2.35, 1.65, 2.25, 3, 7);
      }

      // Bistro Seating on Right over Woven Cafe Rug + Porcelain Saucers & Steaming Ceramic Mugs!
      mb.addDisk(2.45, 0.013, -0.15, 1.48, 1.15, 32, { color: '#644432', mat: MAT.RUG, roughness: 0.90 });
      addRugSurface(2.45, -0.15, 1.48, 1.15);
      addTable(mb, 2.45, -0.15, 0.58, 0.76, '#e2dbd0', '#2b3036');
      addChair(mb, 1.70, -0.15, Math.PI * 0.5, '#593c28', '#8c5a3c');
      addChair(mb, 3.20, -0.15, -Math.PI * 0.5, '#593c28', '#8c5a3c');
      mb.addCylinder(2.35, 0.795, -0.15, 0.078, 0.088, 0.014, 14, { color: '#f3efe6', mat: MAT.CERAMIC, roughness: 0.12 });
      mb.addMug(2.35, 0.80, -0.15, 0.95, '#f3efe6', 0.6);
      mb.addCylinder(2.68, 0.795, -0.05, 0.075, 0.085, 0.014, 14, { color: '#f3efe6', mat: MAT.CERAMIC, roughness: 0.12 });
      mb.addMug(2.68, 0.80, -0.05, 0.92, '#4a6b5e', -0.9);
      addTableCaddy3D(mb, 2.50, 0.79, -0.32, '#8c5a3c', true);
      emitters.push({ pos: [2.35, 0.94, -0.15], kind: 'steam' });
      addPottedPlant(mb, 4.25, 0, -2.1, 1.05, 4.2);

      addPendantLamp(mb, vb, lights, -2.6, 3.05, -0.85, 3.9, warmLights, coneAlpha, true, '#b58d4c', '#ffe29c');
      addPendantLamp(mb, vb, lights, 2.4, 3.05, -0.20, 3.9, warmLights, coneAlpha, true, '#b58d4c', '#ffe29c');
      mainPos = [0.15, 0, 0.62];
      walkLaneZ = 0.78;
      npcSlots = [
        { pos: [-1.75, 0, 0.45], yaw: 0.55 },
        { pos: [1.35, 0, 0.72], yaw: -0.45 },
        { pos: [-3.25, 0, 0.62], yaw: 0.65 },
        { pos: [3.55, 0, 0.75], yaw: -0.68 },
        { pos: [0.95, 0, -0.85], yaw: -0.30 },
      ];
      stations = isBakery
        ? [
            { id: 'bake_work_oven', tag: 'work_oven', pos: [-2.25, 0, -1.92], yaw: -1.15, isWork: true, zone: 'behind_counter' },
            { id: 'bake_work_counter', tag: 'work_counter', pos: [-3.05, 0, -0.18], yaw: Math.PI, isWork: true, zone: 'floor' },
            { id: 'bake_work_rack', tag: 'work_shelf', pos: [3.55, 0, -1.65], yaw: Math.PI, isWork: true, zone: 'floor' },
            { id: 'bake_seat_l', tag: 'seat_cafe', pos: [1.70, 0, -0.15], yaw: Math.PI * 0.5, seatHeight: 0.53, zone: 'floor' },
            { id: 'bake_seat_r', tag: 'seat_cafe', pos: [3.20, 0, -0.15], yaw: -Math.PI * 0.5, seatHeight: 0.53, zone: 'floor' },
            { id: 'bake_browse', tag: 'stand_browse', pos: [-2.35, 0, 0.05], yaw: Math.PI, zone: 'floor' },
            { id: 'bake_win', tag: 'stand_window', pos: [0.0, 0, -1.95], yaw: Math.PI, zone: 'floor' },
          ]
        : [
            { id: 'cafe_work_espresso', tag: 'work_espresso', pos: [-3.72, 0, -1.92], yaw: 0.08, isWork: true, zone: 'behind_counter' },
            { id: 'cafe_work_pastry', tag: 'work_counter', pos: [-2.28, 0, -1.92], yaw: 0.12, isWork: true, zone: 'behind_counter' },
            { id: 'cafe_seat_l', tag: 'seat_cafe', pos: [1.70, 0, -0.15], yaw: Math.PI * 0.5, seatHeight: 0.53, zone: 'floor' },
            { id: 'cafe_seat_r', tag: 'seat_cafe', pos: [3.20, 0, -0.15], yaw: -Math.PI * 0.5, seatHeight: 0.53, zone: 'floor' },
            { id: 'cafe_order', tag: 'stand_browse', pos: [-2.35, 0, -0.02], yaw: Math.PI, zone: 'floor' },
            { id: 'cafe_win', tag: 'stand_window', pos: [0.05, 0, -1.95], yaw: Math.PI, zone: 'floor' },
            { id: 'cafe_chat', tag: 'stand_table', pos: [0.35, 0, 0.65], yaw: -0.35, zone: 'floor' },
          ];
    } else if (kind === 'office') {
      addIndoorShell(mb, {
        wallHex: '#212932',
        wainscotHex: '#1b222a',
        floorHex: '#353d47',
        floorMat: MAT.MARBLE,
        ceilingHex: '#161b22',
        signAccent: '#5bc0eb',
      });
      // Hero Dual-Monitor Workstation Desk
      mb.addBeveledBox(0.0, 0.76, -1.15, 2.65, 0.08, 1.15, 0.02, { color: '#6b533e', mat: MAT.WOOD_DARK, roughness: 0.36 });
      for (const sx of [-1.18, 1.18]) {
        mb.addBox(sx, 0.38, -1.15, 0.08, 0.76, 0.96, { color: '#272d35', mat: MAT.METAL, roughness: 0.35, metallic: 0.75 });
      }
      // Dual Widescreen Monitors with Live Animated GLSL Code/Telemetry Shaders!
      for (const [mx, yaw] of [[-0.52, 0.14], [0.52, -0.14]]) {
        mb.addBox(mx, 0.88, -1.42, 0.14, 0.22, 0.08, { color: '#242a32', mat: MAT.METAL, roughness: 0.3, metallic: 0.8 });
        mb.addBeveledBox(mx, 1.24, -1.38, 0.94, 0.56, 0.05, 0.015, { color: '#1b2026', mat: MAT.METAL, roughness: 0.3, metallic: 0.6 }, [0, yaw, 0]);
        mb.addQuad(mx, 1.24, -1.345, 0.86, 0.48, { color: '#ffffff', mat: MAT.SCREEN, anim: mx * 3.0 }, [0, yaw, 0]);
      }
      lights.push({ pos: [0, 1.35, -0.85], radius: 4.5, color: hexToRgb('#64c8f5'), intensity: 1.5 });
      // Keyboard + Ceramic Desk Coffee Mug + Ergonomic Chair
      mb.addBox(0, 0.815, -0.86, 0.58, 0.025, 0.20, { color: '#262c33', mat: MAT.MATTE, roughness: 0.5 });
      mb.addMug(0.92, 0.80, -0.88, 0.92, '#ede6d8', -0.4);
      addChair(mb, 0.0, -0.22, Math.PI, '#262d35', '#34495e');

      // Glass Whiteboard on left wall + Filing Credenza + Fiddle-leaf Fig!
      mb.addBeveledBox(-3.55, 1.95, -2.86, 2.25, 1.28, 0.06, 0.02, { color: '#c4cdd6', mat: MAT.METAL, roughness: 0.25, metallic: 0.8 });
      mb.addQuad(-3.55, 1.95, -2.82, 2.12, 1.16, { color: '#e6edf2', mat: MAT.CHALKBOARD, roughness: 0.2 });
      addBookshelf(mb, 3.65, -2.42, 1.65, 2.15, 3, 21);
      addPottedPlant(mb, -4.35, 0, -1.65, 1.15, 8.8);

      // Architectural Linear Ceiling Fixtures
      for (const lx of [-2.4, 2.4]) {
        mb.addBox(lx, 3.42, -0.55, 2.25, 0.07, 0.18, { color: '#e8f2ff', mat: MAT.EMISSIVE, emissive: 1.55 });
        addVolumetricCone(vb, lx, 3.38, -0.55, 0.28, 1.85, 3.1, '#dceeff', 0.065);
        lights.push({ pos: [lx, 3.25, -0.55], radius: 7.0, color: hexToRgb('#e4efff'), intensity: 2.0 });
      }
      mainPos = [0.0, 0, 0.58];
      walkLaneZ = 0.72;
      stations = [
        { id: 'off_work_desk', tag: 'work_desk', pos: [0.0, 0, -0.22], yaw: Math.PI, seatHeight: 0.53, isWork: true, zone: 'floor' },
        { id: 'off_work_board', tag: 'work_board', pos: [-3.35, 0, -2.18], yaw: Math.PI, isWork: true, zone: 'floor' },
        { id: 'off_work_shelf', tag: 'work_shelf', pos: [3.55, 0, -1.72], yaw: Math.PI, isWork: true, zone: 'floor' },
        { id: 'off_coffee_l', tag: 'stand_table', pos: [-2.15, 0, 0.35], yaw: 0.55, zone: 'floor' },
        { id: 'off_coffee_r', tag: 'stand_table', pos: [2.15, 0, 0.35], yaw: -0.55, zone: 'floor' },
        { id: 'off_win', tag: 'stand_window', pos: [-1.65, 0, -1.95], yaw: Math.PI, zone: 'floor' },
      ];
    } else if (kind === 'library' || kind === 'bookstore') {
      const isBookstore = kind === 'bookstore';
      addIndoorShell(mb, {
        wallHex: '#2c2219',
        wainscotHex: '#3f2c1e',
        floorHex: '#593d26',
        floorMat: MAT.WOOD_FLOOR,
        curtainHex: isBookstore ? '#5e2c2a' : '#2d4a3c',
        sconces: true,
        sconcesWarm: true,
        signAccent: '#e9c46a',
      });
      // Heritage Woven Persian Library Area Rug!
      mb.addDisk(0, 0.013, -0.45, 2.45, 1.55, 36, { color: isBookstore ? '#662b27' : '#2d4a3a', mat: MAT.RUG, roughness: 0.90 });
      addRugSurface(0, -0.45, 2.45, 1.55);
      // Towering Symmetrical Oak Bookshelves!
      addBookshelf(mb, -3.95, -2.42, 2.15, 2.95, 5, 101);
      addBookshelf(mb, 3.95, -2.42, 2.15, 2.95, 5, 202);
      addBookshelf(mb, -4.85, -0.55, 0.45, 2.85, 5, 303);

      if (isBookstore) {
        // Leaning Wooden Rolling Library Ladder on left stacks!
        mb.addLimb([-4.35, 0.0, -1.65], [-4.35, 2.82, -2.22], 0.028, 0.028, 6, { color: '#754f30', mat: MAT.WOOD_DARK, roughness: 0.45 }, false);
        mb.addLimb([-3.80, 0.0, -1.65], [-3.80, 2.82, -2.22], 0.028, 0.028, 6, { color: '#754f30', mat: MAT.WOOD_DARK, roughness: 0.45 }, false);
        for (let r = 0; r < 7; r++) {
          const frac = (r + 1) / 8;
          const ry = frac * 2.82;
          const rz = -1.65 - frac * 0.57;
          mb.addLimb([-4.35, ry, rz], [-3.80, ry, rz], 0.018, 0.018, 6, { color: '#754f30', mat: MAT.WOOD_DARK, roughness: 0.45 }, false);
        }
        // Central Tiered Featured-Book Display Table
        mb.addBeveledBox(0.0, 0.42, -0.95, 2.10, 0.84, 1.15, 0.025, { color: '#5c3f28', mat: MAT.WOOD_DARK, roughness: 0.45 });
        const stackColors = ['#c94a3f', '#4285b4', '#d8a638', '#4f8c5c', '#9c6ade'];
        for (let st = 0; st < 5; st++) {
          for (let lv = 0; lv < 3; lv++) {
            mb.addBox(-0.72 + st * 0.36, 0.87 + lv * 0.045, -0.95 + (st % 2) * 0.16, 0.24, 0.04, 0.32, {
              color: stackColors[(st + lv) % stackColors.length],
              mat: MAT.MATTE,
              roughness: 0.6,
            }, [0, (st - 2) * 0.09, 0]);
          }
        }
      } else {
        // Heavy Library Study Table + Iconic Emerald-Green Banker's Lamps!
        mb.addBeveledBox(0.0, 0.78, -1.05, 2.85, 0.09, 1.25, 0.025, { color: '#4d321e', mat: MAT.WOOD_DARK, roughness: 0.36 });
        for (const sx of [-1.25, 1.25]) {
          for (const sz of [-1.52, -0.58]) {
            mb.addCylinder(sx, 0.39, sz, 0.045, 0.055, 0.78, 8, { color: '#3b2616', mat: MAT.WOOD_DARK, roughness: 0.45 });
          }
        }
        for (const lx of [-0.72, 0.72]) {
          mb.addCylinder(lx, 0.85, -1.15, 0.11, 0.08, 0.05, 12, { color: '#c9a64c', mat: MAT.METAL, roughness: 0.25, metallic: 0.85 });
          mb.addCylinder(lx, 1.05, -1.15, 0.018, 0.018, 0.38, 8, { color: '#c9a64c', mat: MAT.METAL, roughness: 0.25, metallic: 0.85 });
          mb.addBeveledBox(lx, 1.26, -1.12, 0.32, 0.13, 0.18, 0.03, { color: '#2ea865', mat: MAT.EMISSIVE, emissive: 1.45 });
          addVolumetricCone(vb, lx, 1.20, -1.12, 0.12, 0.65, 0.42, '#b8ffaa', 0.10);
          lights.push({ pos: [lx, 1.18, -1.12], radius: 4.0, color: hexToRgb('#94e898'), intensity: 1.65 });
        }
        addChair(mb, -0.72, -0.25, Math.PI, '#4c321f', '#365947');
        addChair(mb, 0.72, -0.25, Math.PI, '#4c321f', '#365947');
        // Open hardcover study volume + glazed ceramic mug on reading table
        mb.addBox(-0.18, 0.835, -0.78, 0.34, 0.025, 0.24, { color: '#f2ead8', mat: MAT.MATTE, roughness: 0.85 }, [0, 0.14, 0]);
        mb.addMug(0.24, 0.825, -0.76, 0.88, '#e8e0d0', -0.6);
      }
      addPendantLamp(mb, vb, lights, -2.0, 3.15, -0.45, 3.9, true, coneAlpha, true, '#7a5c32', '#ffdc8a');
      addPendantLamp(mb, vb, lights, 2.0, 3.15, -0.45, 3.9, true, coneAlpha, true, '#7a5c32', '#ffdc8a');
      emitters.push({ pos: [0, 2.1, -0.6], kind: 'dust' });
      mainPos = [0.0, 0, 0.65];
      walkLaneZ = 0.75;
      stations = isBookstore
        ? [
            { id: 'bk_shelf_l', tag: 'work_shelf', pos: [-3.15, 0, -1.68], yaw: Math.PI, isWork: true, zone: 'floor' },
            { id: 'bk_shelf_r', tag: 'work_shelf', pos: [3.85, 0, -1.72], yaw: Math.PI, isWork: true, zone: 'floor' },
            { id: 'bk_disp_l', tag: 'stand_browse', pos: [-0.62, 0, -0.02], yaw: Math.PI, zone: 'floor' },
            { id: 'bk_disp_r', tag: 'stand_browse', pos: [0.68, 0, -0.02], yaw: Math.PI, zone: 'floor' },
            { id: 'bk_browse_side', tag: 'stand_browse', pos: [-2.15, 0, 0.45], yaw: 0.45, zone: 'floor' },
            { id: 'bk_win', tag: 'stand_window', pos: [0.0, 0, -2.05], yaw: Math.PI, zone: 'floor' },
          ]
        : [
            { id: 'lib_seat_l', tag: 'seat_study', pos: [-0.72, 0, -0.25], yaw: Math.PI, seatHeight: 0.53, zone: 'floor' },
            { id: 'lib_seat_r', tag: 'seat_study', pos: [0.72, 0, -0.25], yaw: Math.PI, seatHeight: 0.53, zone: 'floor' },
            { id: 'lib_shelf_l', tag: 'work_shelf', pos: [-3.85, 0, -1.72], yaw: Math.PI, isWork: true, zone: 'floor' },
            { id: 'lib_shelf_r', tag: 'work_shelf', pos: [3.85, 0, -1.72], yaw: Math.PI, isWork: true, zone: 'floor' },
            { id: 'lib_shelf_side', tag: 'stand_browse', pos: [-4.05, 0, -0.52], yaw: -Math.PI * 0.5, zone: 'floor' },
            { id: 'lib_win', tag: 'stand_window', pos: [0.0, 0, -2.05], yaw: Math.PI, zone: 'floor' },
          ];
    } else if (kind === 'museum' || kind === 'culture') {
      const isMuseum = kind === 'museum';
      addIndoorShell(mb, {
        wallHex: isMuseum ? '#2a2d34' : '#232028',
        wainscotHex: '#1b1d22',
        floorHex: isMuseum ? '#c8c3b8' : '#3a383e',
        floorMat: MAT.MARBLE,
        ceilingHex: '#121318',
        hasWindow: isMuseum,
        signAccent: '#d8c27a',
      });
      // Large Framed Modernist Procedural GLSL Artworks on Back Wall!
      const artPositions: [number, number][] = isMuseum ? [[-3.45, 1.95], [3.45, 1.95]] : [[-3.35, 1.98], [0.0, 1.98], [3.35, 1.98]];
      artPositions.forEach(([ax, ay], idx) => {
        mb.addBeveledBox(ax, ay, -2.90, 1.85, 1.38, 0.09, 0.02, { color: '#c4ab6a', mat: MAT.METAL, roughness: 0.28, metallic: 0.80 });
        mb.addQuad(ax, ay, -2.845, 1.66, 1.18, { color: '#ffffff', mat: MAT.ART_CANVAS, anim: idx * 3.7 + opts.residentIdx * 0.5 });
        // Brushed brass museum wall placard beneath artwork
        mb.addBox(ax, ay - 0.82, -2.93, 0.32, 0.12, 0.02, { color: '#d4b45c', mat: MAT.METAL, roughness: 0.22, metallic: 0.90 });
        // Gallery ceiling track spotlight + volumetric cone illuminating painting!
        mb.addCylinder(ax, 3.56, -2.05, 0.06, 0.08, 0.22, 12, { color: '#1b1d22', mat: MAT.METAL, roughness: 0.35, metallic: 0.7 }, [0.55, 0, 0]);
        addVolumetricCone(vb, ax, 3.45, -2.18, 0.10, 1.15, 2.4, '#fff4dc', 0.09);
        if (lights.length < 8) {
          lights.push({ pos: [ax, 3.2, -1.95], radius: 5.5, color: hexToRgb('#fff1d4'), intensity: 2.0 });
        }
      });

      // Pure Mathematical Sculptures on Stepped Marble Museum Plinths!
      mb.addBeveledBox(-2.45, 0.05, -0.85, 0.86, 0.10, 0.86, 0.015, { color: '#ccc6b9', mat: MAT.MARBLE, roughness: 0.18 });
      mb.addBeveledBox(-2.45, 0.56, -0.85, 0.76, 1.12, 0.76, 0.02, { color: '#ded9ce', mat: MAT.MARBLE, roughness: 0.16 });
      mb.addBeveledBox(-2.45, 1.13, -0.85, 0.82, 0.05, 0.82, 0.012, { color: '#e6e1d6', mat: MAT.MARBLE, roughness: 0.14 });
      // Sculptural Golden (3,2) Torus Knot!
      mb.addTorusKnot(-2.45, 1.62, -0.85, 0.26, 0.058, 3, 2, 56, 12, { color: '#e6c15c', mat: MAT.METAL, roughness: 0.14, metallic: 0.95 });

      mb.addBeveledBox(2.45, 0.05, -0.85, 0.86, 0.10, 0.86, 0.015, { color: '#ccc6b9', mat: MAT.MARBLE, roughness: 0.18 });
      mb.addBeveledBox(2.45, 0.56, -0.85, 0.76, 1.12, 0.76, 0.02, { color: '#ded9ce', mat: MAT.MARBLE, roughness: 0.16 });
      mb.addBeveledBox(2.45, 1.13, -0.85, 0.82, 0.05, 0.82, 0.012, { color: '#e6e1d6', mat: MAT.MARBLE, roughness: 0.14 });
      // Faceted Amethyst Crystal Sculpture!
      mb.addCrystal(2.45, 1.58, -0.85, 0.26, 0.42, 8, { color: '#b482ff', mat: MAT.PLUMBOB, emissive: 1.1 }, 0.4);

      // Velvet Stanchion Posts + Catenary Rope guarding centerpiece
      for (const sx of [-3.25, -1.65]) {
        mb.addCylinder(sx, 0.46, -0.10, 0.025, 0.025, 0.92, 8, { color: '#d4af52', mat: MAT.METAL, roughness: 0.2, metallic: 0.9 });
        mb.addCylinder(sx, 0.02, -0.10, 0.14, 0.14, 0.04, 12, { color: '#d4af52', mat: MAT.METAL, roughness: 0.2, metallic: 0.9 });
        mb.addEllipsoid(sx, 0.94, -0.10, 0.05, 0.05, 0.05, 8, 6, { color: '#d4af52', mat: MAT.METAL, roughness: 0.2, metallic: 0.9 });
      }
      mb.addCatenary([-3.25, 0.86, -0.10], [-1.65, 0.86, -0.10], 0.24, 0.022, 12, { color: '#9c2630', mat: MAT.FABRIC, roughness: 0.8 });

      // Tufted Gallery Bench
      mb.addBeveledBox(0.0, 0.42, -1.05, 1.85, 0.16, 0.68, 0.04, { color: '#2b282d', mat: MAT.FABRIC, roughness: 0.62 });
      for (const sx of [-0.76, 0.76]) mb.addBox(sx, 0.20, -1.05, 0.08, 0.40, 0.56, { color: '#c4cdd6', mat: MAT.METAL, roughness: 0.2, metallic: 0.85 });
      mainPos = [0.0, 0, 0.58];
      walkLaneZ = 0.75;
      stations = [
        { id: 'mus_art_l', tag: 'stand_art', pos: [-3.45, 0, -1.85], yaw: Math.PI, isWork: true, zone: 'floor' },
        { id: 'mus_art_r', tag: 'stand_art', pos: [3.45, 0, -1.85], yaw: Math.PI, isWork: true, zone: 'floor' },
        { id: 'mus_sculp_l', tag: 'work_patrol', pos: [-2.45, 0, 0.42], yaw: Math.PI, isWork: true, zone: 'floor' },
        { id: 'mus_sculp_r', tag: 'work_patrol', pos: [2.45, 0, 0.22], yaw: Math.PI, isWork: true, zone: 'floor' },
        { id: 'mus_bench_l', tag: 'seat_bench', pos: [-0.46, 0, -1.00], yaw: 0.08, seatHeight: 0.50, zone: 'floor' },
        { id: 'mus_bench_r', tag: 'seat_bench', pos: [0.46, 0, -1.00], yaw: -0.08, seatHeight: 0.50, zone: 'floor' },
        { id: 'mus_center', tag: 'stand_art', pos: [0.0, 0, 0.65], yaw: Math.PI, zone: 'floor' },
      ];
    } else if (kind === 'gym') {
      addIndoorShell(mb, {
        wallHex: '#1f262e',
        wainscotHex: '#161b21',
        floorHex: '#252a30',
        floorMat: MAT.ASPHALT,
        signAccent: '#5bc0eb',
      });
      // Power / Squat Rack + Loaded Barbell on left!
      const steel = { color: '#2e3640', mat: MAT.METAL, roughness: 0.35, metallic: 0.8 };
      for (const sx of [-4.05, -2.55]) {
        for (const sz of [-1.75, -0.85]) mb.addBox(sx, 1.25, sz, 0.09, 2.50, 0.09, steel);
        mb.addBox(sx, 2.46, -1.30, 0.09, 0.09, 0.96, steel);
      }
      mb.addBox(-3.30, 2.46, -1.75, 1.58, 0.09, 0.09, { color: '#5bc0eb', mat: MAT.METAL, roughness: 0.3, metallic: 0.7 });
      // Chrome Barbell + Graduated Weight Plates
      mb.addCylinder(-3.30, 1.38, -0.85, 0.024, 0.024, 2.35, 10, { color: '#d6dee6', mat: MAT.METAL, roughness: 0.16, metallic: 0.95 }, [0, 0, Math.PI * 0.5]);
      for (const side of [-1, 1]) {
        mb.addCylinder(-3.30 + side * 0.94, 1.38, -0.85, 0.26, 0.26, 0.06, 16, { color: '#1b1f24', mat: MAT.MATTE, roughness: 0.6 }, [0, 0, Math.PI * 0.5]);
        mb.addCylinder(-3.30 + side * 1.03, 1.38, -0.85, 0.21, 0.21, 0.05, 16, { color: '#4588c9', mat: MAT.MATTE, roughness: 0.5 }, [0, 0, Math.PI * 0.5]);
      }

      // Teal Yoga Mat on floor center
      mb.addBeveledBox(-0.2, 0.02, 0.25, 1.95, 0.035, 0.85, 0.01, { color: '#2b7a6e', mat: MAT.FABRIC, roughness: 0.88 });

      // Full-Height Silvered Studio Wall Mirror on Back-Right Wall!
      mb.addBeveledBox(3.45, 1.72, -2.93, 2.35, 1.96, 0.06, 0.015, { color: '#252b32', mat: MAT.METAL, roughness: 0.34, metallic: 0.75 });
      mb.addQuad(3.45, 1.72, -2.89, 2.18, 1.80, { color: '#9ab4ca', mat: MAT.MIRROR, roughness: 0.04 });
      // Chrome Dumbbell Rack on back-left
      mb.addBeveledBox(-3.30, 0.44, -2.42, 1.38, 0.06, 0.34, 0.01, steel);
      for (let d = 0; d < 4; d++) {
        const dx = -3.78 + d * 0.32;
        mb.addCylinder(dx, 0.52, -2.42, 0.016, 0.016, 0.22, 8, { color: '#d0d8e0', mat: MAT.METAL, roughness: 0.16, metallic: 0.92 }, [Math.PI * 0.5, 0, 0]);
        mb.addCylinder(dx, 0.52, -2.52, 0.055, 0.055, 0.04, 10, { color: '#1b1f24', mat: MAT.MATTE, roughness: 0.55 }, [Math.PI * 0.5, 0, 0]);
        mb.addCylinder(dx, 0.52, -2.32, 0.055, 0.055, 0.04, 10, { color: '#1b1f24', mat: MAT.MATTE, roughness: 0.55 }, [Math.PI * 0.5, 0, 0]);
      }

      // Detailed 3D Treadmill on right!
      mb.addBeveledBox(2.85, 0.14, -0.85, 1.92, 0.22, 0.88, 0.03, { color: '#2b323b', mat: MAT.METAL, roughness: 0.4, metallic: 0.6 });
      mb.addBox(2.75, 0.26, -0.85, 1.52, 0.03, 0.66, { color: '#171a1e', mat: MAT.ASPHALT, roughness: 0.85 });
      for (const sz of [-1.22, -0.48]) {
        mb.addLimb([3.65, 0.20, sz], [3.50, 1.38, sz], 0.045, 0.04, 8, steel, false);
        mb.addLimb([3.50, 1.12, sz], [2.95, 1.04, sz], 0.03, 0.03, 8, steel, false);
      }
      mb.addBeveledBox(3.45, 1.40, -0.85, 0.28, 0.44, 0.82, 0.02, steel, [0, 0, 0.35]);
      mb.addQuad(3.31, 1.44, -0.85, 0.62, 0.30, { color: '#ffffff', mat: MAT.SCREEN, anim: 4.5 }, [0, -Math.PI * 0.5, 0]);

      // Industrial High-Bay Lights
      for (const lx of [-2.5, 2.5]) {
        addPendantLamp(mb, vb, lights, lx, 3.35, -0.55, 3.9, false, 0.085, true, '#3a424c', '#eef6ff');
      }
      mainPos = [-0.2, 0, 0.32];
      walkLaneZ = 0.92;
      stations = [
        { id: 'gym_treadmill', tag: 'gym_treadmill', pos: [2.65, 0.275, -0.85], yaw: Math.PI * 0.5, zone: 'floor' },
        { id: 'gym_mat', tag: 'gym_mat', pos: [-0.20, 0.038, 0.25], yaw: 0.14, isWork: true, zone: 'floor' },
        { id: 'gym_rack', tag: 'gym_rack', pos: [-3.30, 0, -0.22], yaw: Math.PI, isWork: true, zone: 'floor' },
        { id: 'gym_coach_l', tag: 'work_patrol', pos: [-1.85, 0, 0.72], yaw: -0.65, isWork: true, zone: 'floor' },
        { id: 'gym_coach_r', tag: 'work_patrol', pos: [1.45, 0, 0.68], yaw: 0.58, isWork: true, zone: 'floor' },
        { id: 'gym_win', tag: 'stand_window', pos: [0.0, 0, -2.05], yaw: Math.PI, zone: 'floor' },
      ];
    } else if (kind === 'market' || kind === 'grocery' || kind === 'shop') {
      const isGrocery = kind === 'grocery';
      const isShop = kind === 'shop';
      addIndoorShell(mb, {
        wallHex: isGrocery ? '#262d2b' : isShop ? '#2e2624' : '#30271e',
        wainscotHex: '#473423',
        floorHex: isGrocery ? '#a8a69e' : '#634832',
        floorMat: isGrocery ? MAT.MARBLE : MAT.WOOD_FLOOR,
        signAccent: isShop ? '#f0a6ca' : '#d8ff3e',
      });
      // Iconic Red-and-Cream Striped Canopy Awning Strip across upper back!
      for (let a = 0; a < 10; a++) {
        mb.addBox(-4.5 + a * 1.0, 2.95, -2.55, 0.99, 0.24, 0.78, {
          color: a % 2 ? '#efe9dc' : '#bd4330',
          mat: MAT.FABRIC,
          roughness: 0.8,
        }, [0.32, 0, 0]);
      }

      if (isShop) {
        // Boutique Woven Persian Rug + Glazed Ceramic Lathe Vases + Dressing Mirror + Brass Clothing Rack!
        mb.addDisk(0.0, 0.013, -0.55, 2.05, 1.38, 34, { color: '#6b3a3a', mat: MAT.RUG, roughness: 0.90 });
        addRugSurface(0.0, -0.55, 2.05, 1.38);
        mb.addBeveledBox(0.0, 0.42, -1.05, 2.25, 0.84, 1.05, 0.025, { color: '#6b4e36', mat: MAT.WOOD_DARK, roughness: 0.4 });
        const vaseCols = ['#d9826c', '#3c7a72', '#e3bd64'];
        for (let v = 0; v < 3; v++) {
          mb.addLathe(-0.68 + v * 0.68, 0.84, -1.05, [[0, 0], [0.09, 0], [0.14, 0.14], [0.08, 0.28], [0.11, 0.36]], 14, { color: vaseCols[v], mat: MAT.CERAMIC, roughness: 0.14 });
        }
        // Full-length gilt-framed boutique dressing mirror on back-right wall
        mb.addBeveledBox(3.45, 1.52, -2.92, 0.98, 1.88, 0.06, 0.02, { color: '#cfa84e', mat: MAT.METAL, roughness: 0.24, metallic: 0.88 });
        mb.addQuad(3.45, 1.52, -2.88, 0.84, 1.72, { color: '#9ab4ca', mat: MAT.MIRROR, roughness: 0.04 });
        // Brass garment rack on left
        const brass = { color: '#d4af52', mat: MAT.METAL, roughness: 0.22, metallic: 0.9 };
        mb.addCylinder(-3.65, 0.95, -1.25, 0.025, 0.025, 1.9, 8, brass);
        mb.addCylinder(-2.05, 0.95, -1.25, 0.025, 0.025, 1.9, 8, brass);
        mb.addCylinder(-2.85, 1.88, -1.25, 0.025, 0.025, 1.65, 8, brass, [0, 0, Math.PI * 0.5]);
        const garments = ['#c95b4e', '#46749e', '#d9b552', '#528765', '#966eb8'];
        for (let g = 0; g < 5; g++) {
          mb.addBeveledBox(-3.45 + g * 0.30, 1.36, -1.25, 0.18, 0.86, 0.42, 0.03, { color: garments[g], mat: MAT.FABRIC, roughness: 0.82 });
        }
        // Checkout counter right
        mb.addBeveledBox(3.25, 0.52, -1.15, 1.65, 1.04, 0.78, 0.02, { color: '#4d3626', mat: MAT.WOOD_DARK, roughness: 0.4 });
      } else {
        // Produce Crates Overflowing with Procedural 3D Fruit & Greens!
        const crateFruits = ['#d94a38', '#e8962e', '#65a352', '#e8c448'];
        for (let c = 0; c < 4; c++) {
          const cx = -3.75 + c * 1.48;
          const cz = -1.25 + (c % 2) * 0.28;
          mb.addBeveledBox(cx, 0.38, cz, 1.15, 0.76, 0.82, 0.02, { color: '#6b492c', mat: MAT.WOOD_DARK, roughness: 0.65 });
          for (let f = 0; f < 9; f++) {
            const fx = cx - 0.34 + (f % 3) * 0.34;
            const fz = cz - 0.22 + Math.floor(f / 3) * 0.22;
            mb.addEllipsoid(fx, 0.82 + (f % 2) * 0.04, fz, 0.11, 0.10, 0.11, 8, 6, {
              color: crateFruits[c % crateFruits.length],
              mat: MAT.MATTE,
              roughness: 0.42,
            });
          }
        }
        if (isGrocery) {
          // Illuminated Glass-Door Beverage Cooler on right!
          mb.addBeveledBox(3.45, 1.35, -2.35, 2.25, 2.55, 0.85, 0.03, { color: '#dce4ea', mat: MAT.METAL, roughness: 0.3, metallic: 0.5 });
          mb.addBox(3.45, 1.42, -1.91, 2.02, 2.05, 0.05, { color: '#b4e6ff', mat: MAT.EMISSIVE, emissive: 0.95 });
          lights.push({ pos: [3.45, 1.55, -1.35], radius: 5.0, color: hexToRgb('#bce8ff'), intensity: 1.8 });
        } else {
          // Farmers market rustic oak barrel with forged iron hoops + hanging brass scale
          mb.addLathe(3.35, 0, -1.15, [[0, 0], [0.34, 0], [0.42, 0.45], [0.36, 0.92], [0, 0.92]], 16, { color: '#5e3d24', mat: MAT.WOOD_DARK, roughness: 0.65 });
          mb.addTorus(3.35, 0.24, -1.15, 0.385, 0.015, 18, 6, { color: '#2b3036', mat: MAT.METAL, roughness: 0.38, metallic: 0.82 });
          mb.addTorus(3.35, 0.68, -1.15, 0.395, 0.015, 18, 6, { color: '#2b3036', mat: MAT.METAL, roughness: 0.38, metallic: 0.82 });
          mb.addCylinder(2.15, 2.75, -1.05, 0.014, 0.014, 2.2, 6, { color: '#c4a04a', mat: MAT.METAL, roughness: 0.25, metallic: 0.85 });
          mb.addCylinder(2.15, 1.62, -1.05, 0.24, 0.16, 0.10, 14, { color: '#c4a04a', mat: MAT.METAL, roughness: 0.25, metallic: 0.85 });
        }
      }
      addPendantLamp(mb, vb, lights, -2.2, 3.10, -0.45, 3.9, warmLights, coneAlpha, true);
      addPendantLamp(mb, vb, lights, 2.2, 3.10, -0.45, 3.9, warmLights, coneAlpha, true);
      mainPos = [0.25, 0, 0.62];
      walkLaneZ = 0.75;
      stations = isShop
        ? [
            { id: 'shop_work_reg', tag: 'work_counter', pos: [3.25, 0, -1.86], yaw: 0.08, isWork: true, zone: 'behind_counter' },
            { id: 'shop_rack', tag: 'stand_browse', pos: [-2.85, 0, -0.38], yaw: Math.PI, isWork: true, zone: 'floor' },
            { id: 'shop_disp_l', tag: 'stand_browse', pos: [-0.62, 0, -0.15], yaw: Math.PI, zone: 'floor' },
            { id: 'shop_disp_r', tag: 'stand_browse', pos: [0.68, 0, -0.15], yaw: Math.PI, zone: 'floor' },
            { id: 'shop_checkout', tag: 'stand_browse', pos: [3.15, 0, -0.25], yaw: Math.PI, zone: 'floor' },
            { id: 'shop_win', tag: 'stand_window', pos: [0.0, 0, -2.05], yaw: Math.PI, zone: 'floor' },
          ]
        : [
            { id: 'mkt_crate_0', tag: 'work_produce', pos: [-3.72, 0, -0.35], yaw: Math.PI, isWork: true, zone: 'floor' },
            { id: 'mkt_crate_1', tag: 'work_produce', pos: [-2.25, 0, -0.12], yaw: Math.PI, isWork: true, zone: 'floor' },
            { id: 'mkt_crate_2', tag: 'stand_browse', pos: [-0.78, 0, -0.35], yaw: Math.PI, zone: 'floor' },
            { id: 'mkt_crate_3', tag: 'stand_browse', pos: [0.72, 0, -0.12], yaw: Math.PI, zone: 'floor' },
            {
              id: 'mkt_right',
              tag: isGrocery ? 'stand_browse' : 'work_counter',
              pos: isGrocery ? [3.35, 0, -1.18] : [2.15, 0, -0.25],
              yaw: Math.PI,
              isWork: !isGrocery,
              zone: 'floor',
            },
            { id: 'mkt_chat', tag: 'stand_table', pos: [1.35, 0, 0.72], yaw: -0.5, zone: 'floor' },
          ];
    } else if (kind === 'church') {
      // ===== HISTORIC CAROLINAS SANCTUARY WITH GOTHIC ROSE STAINED-GLASS WINDOW! =====
      addIndoorShell(mb, {
        wallHex: '#332b24',
        wainscotHex: '#4a3322',
        floorHex: '#593d28',
        floorMat: MAT.WOOD_FLOOR,
        hasWindow: false,
        signAccent: '#e6c25c',
      });
      // Centerpiece Circular Gothic Rose Stained-Glass Window + Carved Stone Surround!
      const roseY = 2.15;
      mb.addTorus(0, roseY, -2.92, 0.96, 0.12, 28, 10, { color: '#6b655c', mat: MAT.PLASTER, roughness: 0.78 }, [Math.PI * 0.5, 0, 0]);
      mb.addDisk(0, roseY, -2.94, 0.94, 0.94, 28, { color: '#ffffff', mat: MAT.STAINED_GLASS }, [Math.PI * 0.5, 0, 0]);
      // Volumetric jewel-toned light shaft pouring from the rose window into the nave!
      addVolumetricCone(vb, 0, roseY, -2.75, 0.75, 2.25, 3.4, opts.daylight > 0.25 ? '#ffe29c' : '#7ea8ff', opts.daylight > 0.25 ? 0.14 : 0.08);
      lights.push({ pos: [0, roseY, -2.2], radius: 7.5, color: hexToRgb(opts.daylight > 0.25 ? '#ffd485' : '#6c92e8'), intensity: 2.3 });

      // Vaulted Timber Sanctuary Arches overhead!
      for (const az of [-2.1, -0.4, 1.3]) {
        mb.addArch(0, 2.35, az, 4.95, 5.25, 0.24, 16, { color: '#452e1e', mat: MAT.WOOD_DARK, roughness: 0.55 });
      }
      // Crimson Woven Sanctuary Aisle Runner (MAT.RUG!)
      mb.addBox(0, 0.012, -0.35, 1.38, 0.02, 5.2, { color: '#7d262b', mat: MAT.RUG, roughness: 0.90 });
      addRugSurface(0, -0.35, 1.38, 5.2);

      // Carved Walnut Pews in 3D Perspective Rows (Left & Right of Aisle)!
      for (let row = 0; row < 3; row++) {
        const pz = -1.35 + row * 1.15;
        for (const side of [-1, 1]) {
          const px = side * 2.55;
          mb.addBeveledBox(px, 0.45, pz, 2.55, 0.09, 0.52, 0.02, { color: '#543824', mat: MAT.WOOD_DARK, roughness: 0.46 });
          mb.addBeveledBox(px, 0.82, pz + 0.22, 2.55, 0.56, 0.08, 0.02, { color: '#61412a', mat: MAT.WOOD_DARK, roughness: 0.44 });
          mb.addBeveledBox(px - 1.24, 0.50, pz + 0.02, 0.10, 1.00, 0.58, 0.02, { color: '#472f1e', mat: MAT.WOOD_DARK, roughness: 0.5 });
          mb.addBeveledBox(px + 1.24, 0.50, pz + 0.02, 0.10, 1.00, 0.58, 0.02, { color: '#472f1e', mat: MAT.WOOD_DARK, roughness: 0.5 });
        }
      }
      // Carved Oak Pulpit + Brass Altar Cross + Flickering Altar Candles!
      mb.addBeveledBox(-2.15, 0.68, -2.08, 1.05, 1.36, 0.72, 0.03, { color: '#5e3f27', mat: MAT.WOOD_DARK, roughness: 0.42 });
      const altarBrass = { color: '#dfb850', mat: MAT.METAL, roughness: 0.18, metallic: 0.92 };
      mb.addBox(-2.15, 1.62, -2.26, 0.045, 0.46, 0.04, altarBrass);
      mb.addBox(-2.15, 1.72, -2.26, 0.28, 0.045, 0.04, altarBrass);
      addCandle(mb, lights, -2.55, 1.36, -1.98, 0.7, true);
      addCandle(mb, lights, -1.75, 1.36, -1.98, 2.9, true);
      emitters.push({ pos: [0, 1.85, -1.2], kind: 'dust' });
      mainPos = [0.0, 0, 0.52];
      walkLaneZ = 0.0;
      stations = [
        { id: 'ch_pulpit', tag: 'work_pulpit', pos: [-2.15, 0, -2.62], yaw: 0.16, isWork: true, zone: 'behind_counter' },
        { id: 'ch_aisle_greet', tag: 'work_patrol', pos: [0.0, 0, -1.55], yaw: 0.05, isWork: true, zone: 'floor' },
        { id: 'ch_pew_l0', tag: 'seat_pew', pos: [-2.05, 0, -1.35], yaw: Math.PI, seatHeight: 0.49, zone: 'floor' },
        { id: 'ch_pew_r0', tag: 'seat_pew', pos: [2.05, 0, -1.35], yaw: Math.PI, seatHeight: 0.49, zone: 'floor' },
        { id: 'ch_pew_l1', tag: 'seat_pew', pos: [-2.65, 0, -0.20], yaw: Math.PI, seatHeight: 0.49, zone: 'floor' },
        { id: 'ch_pew_r1', tag: 'seat_pew', pos: [2.35, 0, -0.20], yaw: Math.PI, seatHeight: 0.49, zone: 'floor' },
        { id: 'ch_pew_l2', tag: 'seat_pew', pos: [-2.15, 0, 0.95], yaw: Math.PI, seatHeight: 0.49, zone: 'floor' },
        { id: 'ch_pew_r2', tag: 'seat_pew', pos: [2.65, 0, 0.95], yaw: Math.PI, seatHeight: 0.49, zone: 'floor' },
      ];
    } else if (kind === 'school') {
      addIndoorShell(mb, {
        wallHex: '#2e332e',
        wainscotHex: '#593f28',
        floorHex: '#735436',
        floorMat: MAT.WOOD_FLOOR,
        hasWindow: false,
        signAccent: '#e9c46a',
      });
      // Giant Framed Schoolhouse Chalkboard with Procedural Math & Geometry!
      mb.addBeveledBox(0, 1.98, -2.90, 4.65, 1.68, 0.10, 0.025, { color: '#6b4829', mat: MAT.WOOD_DARK, roughness: 0.45 });
      mb.addQuad(0, 1.98, -2.84, 4.38, 1.44, { color: '#2b4435', mat: MAT.CHALKBOARD, roughness: 0.88 });
      mb.addBox(0, 1.16, -2.76, 4.45, 0.07, 0.16, { color: '#6b4829', mat: MAT.WOOD_DARK, roughness: 0.45 });
      addWallClock3D(mb, 3.65, 2.55, -2.96, 0.28);

      // Teacher's Desk with 3D Tilted Brass-Meridian Globe, Red Apple & Ceramic Mug!
      mb.addBeveledBox(-3.35, 0.40, -1.85, 1.65, 0.80, 0.86, 0.02, { color: '#634328', mat: MAT.WOOD_DARK, roughness: 0.45 });
      mb.addCylinder(-3.82, 0.84, -1.82, 0.12, 0.09, 0.06, 14, { color: '#b59246', mat: MAT.METAL, roughness: 0.25, metallic: 0.88 });
      mb.addEllipsoid(-3.82, 1.12, -1.82, 0.18, 0.18, 0.18, 16, 12, { color: '#4588b8', mat: MAT.CERAMIC, roughness: 0.26 }, [0.35, 0.5, 0]);
      mb.addTorus(-3.82, 1.12, -1.82, 0.205, 0.011, 20, 6, { color: '#cfa84e', mat: MAT.METAL, roughness: 0.22, metallic: 0.9 }, [Math.PI * 0.5, 0.35, 0]);
      mb.addEllipsoid(-2.95, 0.86, -1.72, 0.055, 0.052, 0.055, 10, 8, { color: '#d63e32', mat: MAT.CERAMIC, roughness: 0.18 });
      mb.addMug(-2.72, 0.80, -1.94, 0.88, '#efe8dc', 0.4);

      // 2x3 Grid of 3D Student Desks
      for (let r = 0; r < 2; r++) {
        for (let c = 0; c < 3; c++) {
          const dx = -2.25 + c * 2.25;
          const dz = -0.65 + r * 1.25;
          mb.addBeveledBox(dx, 0.72, dz, 0.96, 0.06, 0.64, 0.015, { color: '#785434', mat: MAT.WOOD_DARK, roughness: 0.46 });
          for (const lx of [-0.42, 0.42]) {
            for (const lz of [-0.26, 0.26]) mb.addCylinder(dx + lx, 0.36, dz + lz, 0.018, 0.018, 0.72, 6, { color: '#3b4048', mat: MAT.METAL, roughness: 0.35, metallic: 0.75 });
          }
        }
      }
      addPendantLamp(mb, vb, lights, -2.0, 3.30, -0.45, 3.9, false, 0.065, true, '#d8dde2', '#fff7e6');
      addPendantLamp(mb, vb, lights, 2.0, 3.30, -0.45, 3.9, false, 0.065, true, '#d8dde2', '#fff7e6');
      mainPos = [0.0, 0, 0.95];
      walkLaneZ = -1.25;
      stations = [
        { id: 'sch_board', tag: 'work_board', pos: [0.35, 0, -2.22], yaw: Math.PI, isWork: true, zone: 'floor' },
        { id: 'sch_teach_desk', tag: 'work_desk', pos: [-3.35, 0, -2.42], yaw: 0.22, isWork: true, zone: 'behind_counter' },
        { id: 'sch_teach_walk', tag: 'work_patrol', pos: [-1.15, 0, -1.35], yaw: 0.15, isWork: true, zone: 'floor' },
        { id: 'sch_stud_0', tag: 'seat_student', pos: [-2.25, 0, -0.18], yaw: Math.PI, seatHeight: 0.48, zone: 'floor' },
        { id: 'sch_stud_1', tag: 'seat_student', pos: [0.0, 0, -0.18], yaw: Math.PI, seatHeight: 0.48, zone: 'floor' },
        { id: 'sch_stud_2', tag: 'seat_student', pos: [2.25, 0, -0.18], yaw: Math.PI, seatHeight: 0.48, zone: 'floor' },
        { id: 'sch_stud_3', tag: 'seat_student', pos: [-2.25, 0, 1.07], yaw: Math.PI, seatHeight: 0.48, zone: 'floor' },
        { id: 'sch_stud_4', tag: 'seat_student', pos: [0.0, 0, 1.07], yaw: Math.PI, seatHeight: 0.48, zone: 'floor' },
      ];
    } else if (kind === 'hotel') {
      addIndoorShell(mb, {
        wallHex: '#282220',
        wainscotHex: '#422c1d',
        floorHex: '#cec7ba',
        floorMat: MAT.MARBLE,
        curtainHex: '#6e502a',
        sconces: true,
        sconcesWarm: true,
        signAccent: '#e6c25c',
      });
      // Ornate Crimson & Gold Woven Persian Lobby Carpet!
      mb.addBox(0, 0.014, 0.35, 2.85, 0.02, 4.6, { color: '#7d282e', mat: MAT.RUG, roughness: 0.88 });
      addRugSurface(0, 0.35, 2.85, 4.6);
      // Mahogany Reception Desk with Raised Front Millwork Panels + Gleaming Brass Call Bell!
      mb.addBeveledBox(0.0, 0.58, -1.45, 3.45, 1.16, 0.92, 0.03, { color: '#4c301e', mat: MAT.WOOD_DARK, roughness: 0.34 });
      for (const px of [-1.06, 0.0, 1.06]) {
        mb.addBeveledBox(px, 0.58, -0.98, 0.88, 0.72, 0.03, 0.012, { color: '#5c3a24', mat: MAT.WOOD_DARK, roughness: 0.30 });
      }
      mb.addBeveledBox(0.0, 1.18, -1.42, 3.62, 0.08, 1.04, 0.02, { color: '#d8d2c6', mat: MAT.MARBLE, roughness: 0.14 });
      // Glazed Porcelain Lobby Urn beside desk
      mb.addLathe(-2.15, 0, -1.45, [[0, 0], [0.16, 0], [0.22, 0.26], [0.24, 0.44], [0.14, 0.62], [0.18, 0.70]], 16, { color: '#2b4d5c', mat: MAT.CERAMIC, roughness: 0.14 });
      // Lathe Brass Call Bell
      mb.addLathe(0.65, 1.22, -1.20, [[0, 0], [0.10, 0], [0.095, 0.03], [0.08, 0.075], [0.03, 0.10], [0.015, 0.12]], 16, { color: '#e6be50', mat: MAT.METAL, roughness: 0.14, metallic: 0.95 });

      // Classic Numbered Room-Key Cubby Rack on Back-Left Wall
      mb.addBeveledBox(-3.55, 1.85, -2.84, 1.85, 1.48, 0.22, 0.02, { color: '#3b2619', mat: MAT.WOOD_DARK, roughness: 0.42 });
      for (let r = 0; r < 4; r++) {
        for (let k = 0; k < 4; k++) {
          const kx = -4.18 + k * 0.42;
          const ky = 1.32 + r * 0.34;
          mb.addBox(kx, ky, -2.72, 0.12, 0.16, 0.04, { color: '#e6be50', mat: MAT.METAL, roughness: 0.2, metallic: 0.9 });
        }
      }

      // Gleaming Brass Bellhop Luggage Cart + Leather Suitcases on Right!
      const brass = { color: '#dfba54', mat: MAT.METAL, roughness: 0.18, metallic: 0.95 };
      mb.addBeveledBox(3.55, 0.16, -0.65, 1.28, 0.12, 0.78, 0.02, { color: '#7d282e', mat: MAT.FABRIC, roughness: 0.85 });
      mb.addArch(3.55, 1.05, -0.65, 0.56, 0.62, 0.06, 14, brass);
      mb.addCylinder(2.96, 0.62, -0.65, 0.026, 0.026, 0.92, 8, brass);
      mb.addCylinder(4.14, 0.62, -0.65, 0.026, 0.026, 0.92, 8, brass);
      // Stacked vintage leather suitcases
      mb.addBeveledBox(3.45, 0.46, -0.65, 0.68, 0.48, 0.44, 0.03, { color: '#7d4b2d', mat: MAT.MATTE, roughness: 0.52 });
      mb.addBeveledBox(3.55, 0.84, -0.62, 0.48, 0.30, 0.36, 0.025, { color: '#394b5e', mat: MAT.MATTE, roughness: 0.55 }, [0, 0.22, 0]);

      // Ornate Multi-Globe Brass Chandelier
      mb.addCylinder(0, 3.45, -0.25, 0.025, 0.025, 0.9, 8, brass);
      mb.addTorus(0, 3.05, -0.25, 0.58, 0.03, 20, 8, brass);
      for (let g = 0; g < 6; g++) {
        const a = (g / 6) * Math.PI * 2;
        mb.addEllipsoid(Math.cos(a) * 0.58, 3.16, -0.25 + Math.sin(a) * 0.58, 0.10, 0.10, 0.10, 10, 8, { color: '#ffe29c', mat: MAT.EMISSIVE, emissive: 2.0 });
      }
      addVolumetricCone(vb, 0, 3.02, -0.25, 0.52, 2.25, 2.95, '#ffda8a', 0.11);
      lights.push({ pos: [0, 2.95, -0.25], radius: 8.5, color: hexToRgb('#ffd080'), intensity: 2.8 });
      mainPos = [0.0, 0, 0.65];
      walkLaneZ = 0.65;
      stations = [
        { id: 'hot_desk', tag: 'work_counter', pos: [0.0, 0, -2.22], yaw: 0.05, isWork: true, zone: 'behind_counter' },
        { id: 'hot_keys', tag: 'work_shelf', pos: [-3.45, 0, -2.18], yaw: Math.PI, isWork: true, zone: 'behind_counter' },
        { id: 'hot_cart', tag: 'work_cart', pos: [2.42, 0, -0.58], yaw: Math.PI * 0.48, isWork: true, zone: 'floor' },
        { id: 'hot_guest_desk', tag: 'stand_browse', pos: [0.22, 0, -0.32], yaw: Math.PI, zone: 'floor' },
        { id: 'hot_wait_l', tag: 'stand_table', pos: [-2.15, 0, 0.48], yaw: 0.45, zone: 'floor' },
        { id: 'hot_wait_r', tag: 'stand_table', pos: [1.95, 0, 0.65], yaw: -0.45, zone: 'floor' },
      ];
    } else if (kind === 'health') {
      addIndoorShell(mb, {
        wallHex: '#202e2e',
        wainscotHex: '#2b3e3e',
        floorHex: '#d4dcde',
        floorMat: MAT.MARBLE,
        signAccent: '#48c78e',
      });
      // Symmetrical Apothecary Bottle Cabinets!
      for (const sx of [-3.65, 3.65]) {
        mb.addBeveledBox(sx, 1.35, -2.55, 2.15, 2.55, 0.52, 0.02, { color: '#314545', mat: MAT.WOOD_DARK, roughness: 0.42 });
        const medCols = ['#e6f2f5', '#b8e3c4', '#f2dfb4', '#a8d4f0'];
        for (let r = 0; r < 3; r++) {
          const ry = 0.72 + r * 0.62;
          mb.addBox(sx, ry, -2.42, 1.98, 0.04, 0.42, { color: '#455e5e', mat: MAT.MATTE, roughness: 0.45 });
          for (let b = 0; b < 6; b++) {
            addBottle(mb, sx - 0.78 + b * 0.31, ry + 0.02, -2.40, medCols[(b + r) % 4], 0.72, 0.55);
          }
        }
      }
      // Clean Pharmacy / Reception Counter + Glazed Porcelain Mortar & Pestle + Glowing Emerald Medical Cross!
      mb.addBeveledBox(0.0, 0.52, -1.25, 2.85, 1.04, 0.82, 0.03, { color: '#e6ecef', mat: MAT.CERAMIC, roughness: 0.22 });
      mb.addLathe(-0.82, 1.04, -1.16, [[0, 0], [0.06, 0], [0.095, 0.08], [0.105, 0.13], [0.088, 0.13], [0.072, 0.06]], 14, { color: '#f4f2ec', mat: MAT.CERAMIC, roughness: 0.14 });
      mb.addLimb([-0.82, 1.08, -1.16], [-0.74, 1.24, -1.12], 0.016, 0.012, 8, { color: '#efeae0', mat: MAT.CERAMIC, roughness: 0.14 });
      mb.addBox(0, 2.18, -2.74, 0.66, 0.18, 0.08, { color: '#38c97e', mat: MAT.EMISSIVE, emissive: 1.75 });
      mb.addBox(0, 2.18, -2.74, 0.18, 0.66, 0.08, { color: '#38c97e', mat: MAT.EMISSIVE, emissive: 1.75 });
      lights.push({ pos: [0, 2.18, -2.15], radius: 5.5, color: hexToRgb('#64e8a4'), intensity: 1.6 });
      addPottedPlant(mb, -2.15, 0, -1.25, 0.95, 5.1);
      addPendantLamp(mb, vb, lights, -2.0, 3.32, -0.35, 3.9, false, 0.065, true, '#d8e0e4', '#f2faff');
      addPendantLamp(mb, vb, lights, 2.0, 3.32, -0.35, 3.9, false, 0.065, true, '#d8e0e4', '#f2faff');
      mainPos = [0.0, 0, 0.62];
      walkLaneZ = 0.62;
      stations = [
        { id: 'hlth_counter', tag: 'work_counter', pos: [0.0, 0, -2.02], yaw: 0.05, isWork: true, zone: 'behind_counter' },
        { id: 'hlth_shelf_l', tag: 'work_shelf', pos: [-3.55, 0, -1.88], yaw: Math.PI, isWork: true, zone: 'behind_counter' },
        { id: 'hlth_shelf_r', tag: 'work_shelf', pos: [3.55, 0, -1.88], yaw: Math.PI, isWork: true, zone: 'behind_counter' },
        { id: 'hlth_patient', tag: 'stand_browse', pos: [0.18, 0, -0.22], yaw: Math.PI, zone: 'floor' },
        { id: 'hlth_wait_l', tag: 'stand_table', pos: [-2.05, 0, 0.55], yaw: 0.45, zone: 'floor' },
        { id: 'hlth_wait_r', tag: 'stand_table', pos: [2.05, 0, 0.55], yaw: -0.45, zone: 'floor' },
      ];
    } else if (kind === 'community') {
      addIndoorShell(mb, {
        wallHex: '#2f2b25',
        wainscotHex: '#4a3d2f',
        floorHex: '#6e563c',
        floorMat: MAT.WOOD_FLOOR,
        signAccent: '#e9c46a',
      });
      // Giant Cork Notice Board with Colorful Pinned Community Flyers!
      mb.addBeveledBox(-3.45, 1.92, -2.86, 2.35, 1.52, 0.09, 0.02, { color: '#543c27', mat: MAT.WOOD_DARK, roughness: 0.5 });
      mb.addBox(-3.45, 1.92, -2.81, 2.15, 1.32, 0.04, { color: '#9c7852', mat: MAT.FABRIC, roughness: 0.95 });
      const flyerCols = ['#e9b949', '#d8ff3e', '#e07a5f', '#9fc9e8', '#f2e8d4', '#b98cff'];
      for (let f = 0; f < 6; f++) {
        const fx = -4.15 + (f % 3) * 0.70;
        const fy = 1.62 + Math.floor(f / 3) * 0.58;
        mb.addBox(fx, fy, -2.78, 0.44, 0.46, 0.015, { color: flyerCols[f], mat: MAT.MATTE, roughness: 0.78 }, [0, 0, ((f % 3) - 1) * 0.08]);
      }
      // Civic Folding Table + Stainless Coffee Urn + Stacked Cups!
      mb.addBeveledBox(1.85, 0.76, -1.15, 2.65, 0.07, 0.98, 0.02, { color: '#7a6349', mat: MAT.WOOD_DARK, roughness: 0.55 });
      for (const sx of [0.68, 3.02]) {
        for (const sz of [-1.52, -0.78]) mb.addCylinder(sx, 0.38, sz, 0.02, 0.02, 0.76, 6, { color: '#3b4048', mat: MAT.METAL, roughness: 0.4, metallic: 0.75 });
      }
      mb.addLathe(2.55, 0.80, -1.15, [[0, 0], [0.16, 0], [0.18, 0.48], [0.19, 0.54], [0.06, 0.62], [0, 0.64]], 16, { color: '#bec6ce', mat: MAT.METAL, roughness: 0.18, metallic: 0.92 });
      emitters.push({ pos: [2.55, 1.48, -1.15], kind: 'steam' });
      for (let cp = 0; cp < 4; cp++) mb.addMug(1.58 + cp * 0.19, 0.795, -1.05, 0.92, cp % 2 ? '#e6dcc8' : '#f2ede2', cp * 0.5);

      // Festive Overhead Catenary Bunting Pennants!
      mb.addCatenary([-4.8, 3.55, -0.6], [4.8, 3.55, -0.6], 0.58, 0.014, 16, { color: '#3a342c', mat: MAT.MATTE });
      for (let p = 0; p < 9; p++) {
        const t = (p + 1) / 10;
        const px = -4.8 + t * 9.6;
        const drop = 0.58 * (1 - Math.pow(2 * t - 1, 2));
        mb.addCrystal(px, 3.38 - drop, -0.6, 0.13, 0.16, 4, { color: flyerCols[p % flyerCols.length], mat: MAT.FABRIC, roughness: 0.8 });
      }
      addPendantLamp(mb, vb, lights, -2.2, 3.22, -0.45, 3.9, warmLights, coneAlpha, true);
      addPendantLamp(mb, vb, lights, 2.2, 3.22, -0.45, 3.9, warmLights, coneAlpha, true);
      mainPos = [-0.25, 0, 0.62];
      walkLaneZ = 0.65;
      npcSlots = [
        { pos: [-2.15, 0, 0.55], yaw: 0.55 },
        { pos: [1.45, 0, 0.58], yaw: -0.52 },
        { pos: [-3.45, 0, 0.95], yaw: 0.65 },
        { pos: [2.85, 0, 0.85], yaw: -0.65 },
      ];
      stations = [
        { id: 'com_board', tag: 'work_board', pos: [-3.42, 0, -2.10], yaw: Math.PI, isWork: true, zone: 'floor' },
        { id: 'com_urn', tag: 'work_counter', pos: [2.52, 0, -0.28], yaw: Math.PI, isWork: true, zone: 'floor' },
        { id: 'com_table', tag: 'stand_table', pos: [1.25, 0, -0.28], yaw: Math.PI, zone: 'floor' },
        { id: 'com_chat_l', tag: 'stand_table', pos: [-1.35, 0, 0.52], yaw: 0.55, zone: 'floor' },
        { id: 'com_chat_r', tag: 'stand_table', pos: [0.85, 0, 0.62], yaw: -0.52, zone: 'floor' },
        { id: 'com_win', tag: 'stand_window', pos: [0.0, 0, -2.05], yaw: Math.PI, zone: 'floor' },
      ];
    } else {
      // Generic Carolinas Venue Lounge (graceful rich fallback)
      addIndoorShell(mb, {
        wallHex: '#252930',
        wainscotHex: '#333842',
        floorHex: '#594434',
        floorMat: MAT.WOOD_FLOOR,
        signAccent: '#d8ff3e',
      });
      mb.addBeveledBox(0.0, 0.52, -1.25, 2.75, 1.04, 0.85, 0.025, { color: '#424c56', mat: MAT.WOOD_DARK, roughness: 0.45 });
      addPottedPlant(mb, -3.55, 0, -1.85, 1.1, 2.2);
      addPottedPlant(mb, 3.55, 0, -1.85, 1.0, 6.4);
      addPendantLamp(mb, vb, lights, -2.15, 3.18, -0.45, 3.9, warmLights, coneAlpha, true);
      addPendantLamp(mb, vb, lights, 2.15, 3.18, -0.45, 3.9, warmLights, coneAlpha, true);
      mainPos = [0.0, 0, 0.62];
      walkLaneZ = 0.65;
      stations = [
        { id: 'gen_counter', tag: 'work_counter', pos: [0.0, 0, -2.05], yaw: 0.05, isWork: true, zone: 'behind_counter' },
        { id: 'gen_front', tag: 'stand_browse', pos: [0.15, 0, -0.25], yaw: Math.PI, zone: 'floor' },
        { id: 'gen_plant_l', tag: 'stand_plant', pos: [-2.85, 0, -1.35], yaw: -0.95, zone: 'floor' },
        { id: 'gen_plant_r', tag: 'stand_plant', pos: [2.85, 0, -1.35], yaw: 0.95, zone: 'floor' },
        { id: 'gen_chat_l', tag: 'stand_table', pos: [-1.45, 0, 0.58], yaw: 0.48, zone: 'floor' },
        { id: 'gen_chat_r', tag: 'stand_table', pos: [1.45, 0, 0.58], yaw: -0.48, zone: 'floor' },
      ];
    }
  } else if (kind === 'park') {
    // ==================== OUTDOOR: CAROLINAS GREENWAY PARK ====================
    const terrainFn = (x: number, z: number) => {
      // Keep the central greenway path flat at y = 0, gently roll hills behind z < -1.5
      const pathMask = smoothstep(0.95, 2.8, Math.abs(z - 0.15));
      const hill = (0.55 * Math.sin(x * 0.22 + 0.8) + 0.35 * Math.cos(z * 0.28) + Math.max(0, -z - 2.5) * 0.12) * pathMask;
      return hill;
    };
    mb.addTerrain(-26, 26, -24, 12, 42, 32, terrainFn, {
      color: opts.daylight > 0.25 ? rKit.foliageMainHex : '#18301e',
      mat: MAT.GRASS,
      roughness: 0.88,
    });
    // Paved Concrete Greenway Footpath with Regional Stone/Tabby/Granite Curb Edging (Layer 5 concrete photogrammetry!)
    mb.addBox(0, 0.025, 0.20, 52, 0.05, 2.15, { color: rKit.sidewalkHex, mat: MAT.CONCRETE_POLISHED, roughness: 0.66 });
    mb.addBox(0, 0.045, -0.90, 52, 0.07, 0.14, { color: rKit.curbHex, mat: MAT.PLASTER, roughness: 0.76 });
    mb.addBox(0, 0.045, 1.30, 52, 0.07, 0.14, { color: rKit.curbHex, mat: MAT.PLASTER, roughness: 0.76 });

    // Sculpted Multi-Tier Wind-Swaying Regional Carolinas Botanical Trees!
    const treeSpecs: [number, number, number, number][] = [
      [-4.6, -2.5, 1.15, 1.1],
      [-1.4, -4.4, 1.32, 2.1],
      [3.8, -2.8, 1.18, 4.3],
      [7.5, -5.2, 1.38, 5.1],
      [-8.5, -5.0, 1.35, 7.1],
      [0.8, -8.5, 1.55, 8.6],
    ];
    for (const [tx, tz, sc, sd] of treeSpecs) {
      addParkTree(mb, tx, terrainFn(tx, tz) - 0.05, tz, sc, sd, opts.daylight, rKit, region);
    }

    // CL1 Regional Trail Accent behind footpath (mountain river-stone cairn vs coastal marsh reeds vs piedmont brick plinth)
    if (rKit.zone === 'mountain') {
      mb.addEllipsoid(-0.25, 0.16, -1.58, 0.34, 0.18, 0.26, 10, 8, { color: '#6b675f', mat: MAT.PLASTER, roughness: 0.88 });
      mb.addEllipsoid(-0.22, 0.34, -1.56, 0.22, 0.12, 0.18, 10, 8, { color: '#7a756c', mat: MAT.PLASTER, roughness: 0.86 });
    } else if (rKit.zone === 'coastal') {
      for (let rd = 0; rd < 4; rd++) {
        mb.addCylinder(-0.42 + rd * 0.14, 0.28, -1.56 + (rd % 2) * 0.08, 0.018, 0.008, 0.56, 6, {
          color: '#5f7d4e',
          mat: MAT.FOLIAGE,
          roughness: 0.78,
          anim: 0.45,
        });
      }
    } else {
      mb.addBeveledBox(-0.28, 0.18, -1.56, 0.42, 0.36, 0.32, 0.02, { color: rKit.vergeHex, mat: MAT.BRICK, roughness: 0.82 });
    }

    // Two Regional Wrought-Iron / Cast-Iron & Timber Park Benches + Greenway Trail Signpost & Botanical Shrub/Wildflower Borders!
    addParkBench(mb, 2.65, 0.03, -1.28, -0.12, rKit.benchWoodHex, rKit.ironHex);
    addParkBench(mb, -3.15, 0.03, -1.32, 0.16, rKit.benchWoodHex, rKit.ironHex);
    mb.addCylinder(0.92, 0.72, -1.24, 0.052, 0.048, 1.45, 8, { color: '#543a24', mat: MAT.WOOD_DARK, roughness: 0.88 });
    mb.addBeveledBox(1.12, 1.24, -1.24, 0.58, 0.18, 0.045, 0.01, { color: '#6b4a2e', mat: MAT.WOOD_DARK, roughness: 0.55 }, [0, 0.18, 0]);
    mb.addBeveledBox(0.76, 1.00, -1.24, 0.52, 0.16, 0.045, 0.01, { color: '#6b4a2e', mat: MAT.WOOD_DARK, roughness: 0.55 }, [0, -0.25, 0]);
    const bloomCols = ['#e6c24c', '#d87a84', '#e8e4dc', '#9c86d8'];
    for (let fl = 0; fl < 8; fl++) {
      const fx = -4.2 + fl * 1.18;
      const fz = fl % 2 === 0 ? -1.06 : 1.48;
      mb.addBotanicalShrub(fx, 0.02, fz, 0.19, 0.23, fl * 2.3 + 1.1, { color: '#2f6a3c', roughness: 0.60 }, 0.25);
      mb.addEllipsoid(fx + 0.04, 0.21, fz, 0.044, 0.044, 0.044, 6, 5, { color: bloomCols[fl % bloomCols.length], mat: MAT.MATTE, roughness: 0.55 });
    }
    mb.addBotanicalShrub(-4.45, terrainFn(-4.45, -3.65) - 0.02, -3.65, 0.46, 0.58, 11.4, { color: rKit.foliageMainHex, roughness: 0.60 }, 0.28);
    mb.addBotanicalShrub(3.95, terrainFn(3.95, -1.85) - 0.02, -1.85, 0.42, 0.52, 15.7, { color: rKit.foliageHiHex, roughness: 0.60 }, 0.28);

    // RS-103 / K1: Always emit park lamppost heads, cones & warm 2200K point lights so u_nightLamps scales smoothly
    const lit = opts.daylight < 0.55;
    addStreetLamp(mb, vb, lights, -2.05, 0.02, -1.18, true, true, rKit.ironHex);
    addStreetLamp(mb, vb, lights, 4.45, 0.02, -1.18, true, true, rKit.ironHex);

    // Overhead Festoon String-Light Catenaries strung between park lampposts & flanking trees + Scenic Gazebo + Brass Plaque!
    addOutdoorFestoonSpan(mb, [-2.05, 3.16, -1.18], [4.45, 3.16, -1.18], 0.46, 9, lit);
    addOutdoorFestoonSpan(mb, [-4.55, 2.92, -2.42], [-2.05, 3.16, -1.18], 0.30, 5, lit);
    addOutdoorFestoonSpan(mb, [4.45, 3.16, -1.18], [3.82, 2.95, -2.72], 0.28, 4, lit);
    addHangingFloralBasket(mb, -2.05, 2.74, -1.18, 1, rKit.ironHex, 3.4);
    addHangingFloralBasket(mb, 4.45, 2.74, -1.18, 1, rKit.ironHex, 7.8);
    addHeritageGazebo3D(
      mb,
      -6.25,
      terrainFn(-6.25, -4.35) - 0.04,
      -4.35,
      1.68,
      rKit.zone === 'coastal' ? '#dcd5c8' : rKit.benchWoodHex,
      rKit.zone === 'mountain' ? '#3d584a' : '#4a685e',
      rKit.curbHex,
      rKit.ironHex,
    );
    addBrassPlaquePedestal3D(mb, -1.48, 0.02, -1.52, 0.26, rKit.curbHex);

    // Real OpenStreetMap Surrounding Town Skyline peeking cleanly behind the park trees!
    const parkSkyline = realLoc?.neighborBuildings ?? [];
    if (parkSkyline.length > 0) {
      const count = Math.min(5, parkSkyline.length);
      const parkWinSeed = opts.residentIdx * 29 + region * 11;
      let parkWinIdx = 0;
      for (let i = 0; i < count; i++) {
        const nb = parkSkyline[i];
        const bx = -10.5 + i * 5.25 + ((i % 2) * 0.4);
        const bz = -13.2 - (i % 2) * 1.4;
        const bh = clamp(3.2 + (nb.levels || 2) * 1.35, 3.8, 9.6);
        const bw = clamp((nb.widthM || 12) * 0.34, 3.4, 4.8);
        const baseY = terrainFn(bx, bz) - 0.15;
        mb.addBeveledBox(bx, baseY + bh * 0.5, bz, bw, bh, 2.8, 0.04, {
          color: nb.color || realLoc?.hub.palette[i % (realLoc.hub.palette.length || 1)] || rKit.facadePalette[i % rKit.facadePalette.length],
          mat: osmMatTo3D(nb.material),
          roughness: 0.84,
        });
        addOsmRoof(mb, bx, baseY + bh, bz, bw, 2.8, nb.roofShape);
        const floors = Math.min(4, Math.max(1, nb.levels || 2));
        for (let fl = 0; fl < floors; fl++) {
          const wy = baseY + 1.55 + fl * 1.55;
          if (wy > baseY + bh - 0.55) break;
          for (const wx of [-bw * 0.25, bw * 0.25]) {
            const wLit =
              opts.minOfDay !== undefined
                ? isNeighborWindowLit(parkWinIdx, opts.minOfDay, parkWinSeed)
                : lit && isNeighborWindowLit(parkWinIdx, 1260, parkWinSeed);
            mb.addQuad(bx + wx, wy, bz + 1.42, 0.62, 0.85, {
              color: wLit ? neighborWindowColor(parkWinIdx, parkWinSeed) : '#6588ab',
              mat: MAT.SHOP_WINDOW,
              emissive: wLit ? 0.90 : 0.22,
            });
            parkWinIdx++;
          }
        }
      }
    }

    // Magical Fireflies drifting over warm Carolinas meadow at dusk/night!
    if (opts.daylight < 0.5) {
      emitters.push({ pos: [-2.8, 1.1, -2.2], kind: 'firefly' }, { pos: [2.6, 1.2, -2.4], kind: 'firefly' });
    }
    mainPos = [0.0, 0.05, 0.25];
    mainYaw = 0.28;
    walkLaneZ = 0.28;
    npcSlots = [
      { pos: [-2.5, 0.05, 0.05], yaw: Math.PI * 0.5 },
      { pos: [2.6, 0.05, 0.45], yaw: -Math.PI * 0.5 },
      { pos: [-4.0, 0.05, 0.55], yaw: Math.PI * 0.5 },
      { pos: [1.3, 0.05, -0.25], yaw: -Math.PI * 0.45 },
      { pos: [4.0, 0.05, 0.15], yaw: -Math.PI * 0.5 },
    ];
    stations = [
      { id: 'park_bench_r', tag: 'seat_bench', pos: [2.65, 0.03, -1.22], yaw: -0.12, seatHeight: 0.48, zone: 'floor' },
      { id: 'park_bench_l', tag: 'seat_bench', pos: [-3.15, 0.03, -1.26], yaw: 0.16, seatHeight: 0.48, zone: 'floor' },
      { id: 'park_path_l', tag: 'outdoor_walk', pos: [-2.85, 0.05, 0.15], yaw: Math.PI * 0.5, zone: 'floor' },
      { id: 'park_path_c', tag: 'outdoor_walk', pos: [0.0, 0.05, 0.35], yaw: 0.22, zone: 'floor' },
      { id: 'park_path_r', tag: 'outdoor_walk', pos: [2.95, 0.05, 0.22], yaw: -Math.PI * 0.5, zone: 'floor' },
      { id: 'park_stretch', tag: 'gym_mat', pos: [-0.85, 0.05, -0.35], yaw: 0.15, zone: 'floor' },
    ];
  } else if (kind === 'street') {
    // ==================== OUTDOOR: GTA-GRADE CAROLINAS DOWNTOWN MAIN STREET BLOCK ====================
    // Stationary regional concrete-paver sidewalk + full-depth urban horizon foundation + curbs + wet-reactive asphalt road
    mb.addBox(0, -0.025, -21.5, 96, 0.05, 35.0, { color: '#1d2129', mat: MAT.ASPHALT, roughness: 0.78 });
    mb.addBox(0, 0.02, -5.35, 64, 0.08, 4.6, { color: '#383430', mat: MAT.CONCRETE_POLISHED, roughness: 0.78 });
    mb.addBox(0, 0.04, -1.15, 64, 0.12, 4.65, { color: rKit.sidewalkHex, mat: MAT.CONCRETE_POLISHED, roughness: 0.66 });
    mb.addBox(0, 0.06, 1.22, 64, 0.14, 0.24, { color: rKit.curbHex, mat: MAT.PLASTER, roughness: 0.74 });
    mb.addBox(0, -0.02, 7.2, 64, 0.06, 12.6, { color: '#22262e', mat: MAT.ASPHALT, roughness: 0.60 });
    // Opposite south-side granite curb & boulevard sidewalk edge framing the two-lane roadway
    mb.addBox(0, 0.05, 5.86, 64, 0.13, 0.24, { color: rKit.curbHex, mat: MAT.PLASTER, roughness: 0.74 });
    mb.addBox(0, 0.035, 7.35, 64, 0.10, 2.75, { color: rKit.sidewalkHex, mat: MAT.CONCRETE_POLISHED, roughness: 0.68 });
    // Sidewalk concrete paver expansion joints & regional stone/brick verge strip so walking motion reads crisply
    for (let jx = -24; jx <= 24; jx += 1.8) {
      mb.addBox(jx, 0.102, -0.85, 0.026, 0.008, 4.0, { color: '#43474f', mat: MAT.PLASTER, roughness: 0.86 });
    }
    mb.addBox(0, 0.103, 0.96, 56, 0.01, 0.34, {
      color: rKit.vergeHex,
      mat: rKit.vergeIsStone ? MAT.PLASTER : MAT.BRICK,
      roughness: 0.80,
    });

    // Stationary 3D Storefront Block (tiled seamlessly at [-1,0,1] * 18.0m = 54m of bespoke Carolinas block!)
    const sb = SCENE_SCROLL_MB;
    sb.clear();
    scrollTileWidth = 18.0;
    const realPalette = realLoc?.hub.palette?.length ? realLoc.hub.palette : rKit.facadePalette;
    const awCols =
      realLoc?.archStyle === 'lowcountry_pastel' || realLoc?.archStyle === 'coastal_cottage'
        ? ['#2d6b68', '#c46c56', '#3d5e80', '#4f7a58', '#8c6244']
        : rKit.awningPalette;
    const lit = opts.daylight < 0.55;
    const osmBldgs = realLoc?.neighborBuildings ?? [];
    const neighborSeed = opts.residentIdx * 31 + region * 7;
    let upperWinIdx = 0;

    let hubSlugHash = 2166136261;
    for (let i = 0; i < opts.hubSlug.length; i++) {
      hubSlugHash = Math.imul(hubSlugHash ^ opts.hubSlug.charCodeAt(i), 16777619);
    }
    const hubH = hash32(hubSlugHash >>> 0);
    const blockSeed = hash32(hubH + opts.residentIdx * 2654435761);

    // Q1: authored delivery lane on the eastbound travel lane (same z as StreetTrafficSim) plus
    // 1-3 flagged loading bays, spaced clear of the parked curb slots. The hub hash picks how
    // many bays this block runs, so every hub has a stable, different delivery rhythm.
    const dockSlots = [-15, 6.5, 27.5];
    const dockCount = 1 + (hubH % 3);
    const dockXs = dockSlots.slice(0, dockCount);
    const laneId = `street_${opts.hubSlug}_east`;
    streetLayout = {
      lanes: [
        {
          id: laneId,
          z: STREET_EASTBOUND_Z,
          dir: 1,
          halfSpan: STREET_HALF_SPAN,
          speedLimit: 5.2,
          docks: dockXs,
        },
      ],
      docks: dockXs.map((x) => ({ laneId, x, z: STREET_EASTBOUND_Z, yaw: Math.PI * 0.5 })),
    };
    const bayY = 0.006;
    const bayPaint: MatSpec = { color: '#d8b13c', mat: MAT.PLASTER, roughness: 0.74 };
    for (const dx of dockXs) {
      mb.addBox(dx, bayY, STREET_EASTBOUND_Z - 1.3, 5.6, 0.012, 0.14, bayPaint);
      mb.addBox(dx, bayY, STREET_EASTBOUND_Z + 1.3, 5.6, 0.012, 0.14, bayPaint);
      mb.addBox(dx - 2.73, bayY, STREET_EASTBOUND_Z, 0.14, 0.012, 2.74, bayPaint);
      mb.addBox(dx + 2.73, bayY, STREET_EASTBOUND_Z, 0.14, 0.012, 2.74, bayPaint);
      // Loading platform on the sidewalk with two pallet crates waiting for the van.
      mb.addBox(dx, 0.13, -1.05, 3.4, 0.14, 1.1, {
        color: '#6d6a63',
        mat: MAT.CONCRETE_POLISHED,
        roughness: 0.82,
      });
      mb.addBox(dx - 0.9, 0.49, -1.05, 0.8, 0.58, 0.7, {
        color: '#8a6a45',
        mat: MAT.WOOD_FLOOR,
        roughness: 0.86,
      });
      mb.addBox(dx + 0.75, 0.4, -1.08, 0.7, 0.42, 0.62, {
        color: '#9a7a52',
        mat: MAT.WOOD_FLOOR,
        roughness: 0.88,
      });
    }

    // ---- World-Locked Multi-Block Background Urban Skyline (inside `sb` so it never snaps with groundSnapX!) ----
    mb.addBox(0, 0.005, -9.8, 64, 0.05, 5.4, { color: '#20242c', mat: MAT.ASPHALT, roughness: 0.72 });
    mb.addBox(0, 0.055, -12.6, 64, 0.10, 1.1, { color: rKit.sidewalkHex, mat: MAT.CONCRETE_POLISHED, roughness: 0.70 });

    const skySlots: readonly { x: number; z: number; w: number; d: number; stories: number; role: number }[] = [
      { x: -6.05, z: -15.6, w: 5.2, d: 3.8, stories: 5, role: 1 },
      { x: -0.15, z: -20.2, w: 6.1, d: 4.5, stories: 7, role: 3 },
      { x: 5.95, z: -16.4, w: 5.3, d: 4.0, stories: 6, role: 5 },
    ];
    let skyWinIdx = 40;
    const isMtnSkyline = rKit.zone === 'mountain' || region === 0;
    const isCoastSkyline = rKit.zone === 'coastal' || region === 1;
    const skyDarkMetal: MatSpec = { color: '#262b32', mat: MAT.METAL, roughness: 0.40, metallic: 0.76 };
    const skyStone: MatSpec = { color: '#cfc7b8', mat: MAT.PLASTER, roughness: 0.66 };

    for (let si = 0; si < skySlots.length; si++) {
      const sl = skySlots[si];
      const storyVary = ((blockSeed >>> (si * 2)) & 1) === 1 ? 1 : 0;
      const stCount = clamp(sl.stories + (si % 2 === 0 ? storyVary : -storyVary), 4, 8);
      const sh = 2.8 + stCount * 2.15;
      const sFrontZ = sl.z + sl.d * 0.5;
      const rawSkyCol = realPalette[(si + opts.residentIdx + 2) % realPalette.length];

      let bMat: MatId = MAT.BRICK;
      let bCol = shiftHue(rawSkyCol, ((si * 7) % 11) - 5, 0.92, 0.88);
      let bRough = 0.82;
      if (isCoastSkyline) {
        const coastalSkyPal = ['#cbbba4', '#bfa090', '#9ab0ae', '#d2c29e', '#a3afa2', '#b89684'];
        bCol = coastalSkyPal[(si + hubH) % coastalSkyPal.length];
        bMat = si % 2 === 0 ? MAT.BRICK : MAT.PLASTER;
        bRough = 0.74;
      } else if (isMtnSkyline) {
        bMat = sl.role === 3 ? MAT.MARBLE : si === 0 ? MAT.BRICK : MAT.PLASTER;
        bCol = sl.role === 3 ? '#c8bfb0' : si === 0 ? '#8c4b3c' : '#9c6e58';
        bRough = 0.56;
      } else {
        bMat = sl.role === 3 ? MAT.MARBLE : MAT.PLASTER;
        bCol = sl.role === 3 ? '#8c949e' : '#b8afa0';
        bRough = 0.58;
      }

      sb.addBox(sl.x, sh * 0.5, sl.z, sl.w, sh, sl.d, { color: bCol, mat: bMat, roughness: bRough });
      // Projecting masonry parapet & cornice belt
      sb.addBox(sl.x, sh + 0.14, sl.z, sl.w + 0.24, 0.28, sl.d + 0.24, skyStone);

      if (isMtnSkyline && sl.role === 3) {
        // Art Deco stepped ziggurat crown + copper spire lantern
        sb.addBox(sl.x, sh + 1.35, sl.z, sl.w * 0.68, 2.2, sl.d * 0.68, { color: '#cfc6b6', mat: MAT.MARBLE, roughness: 0.52 });
        sb.addBox(sl.x, sh + 2.85, sl.z, sl.w * 0.38, 1.1, sl.d * 0.38, { color: '#56786a', mat: MAT.METAL, roughness: 0.36, metallic: 0.72 });
      } else if (isCoastSkyline && sl.role === 3) {
        // Iconic Charleston / Beaufort Historic White Church Steeple Spire Silhouette!
        const steepleWood: MatSpec = { color: '#e6e0d4', mat: MAT.PLASTER, roughness: 0.62 };
        sb.addBox(sl.x, sh + 1.15, sl.z, 2.25, 2.1, 2.25, steepleWood);
        sb.addCylinder(sl.x, sh + 2.95, sl.z, 0.92, 0.82, 1.55, 8, steepleWood);
        sb.addCylinder(sl.x, sh + 5.35, sl.z, 0.78, 0.04, 3.35, 8, { color: '#d8d2c6', mat: MAT.PLASTER, roughness: 0.58 });
        sb.addCylinder(sl.x, sh + 7.22, sl.z, 0.025, 0.008, 0.55, 6, { color: '#9e8244', mat: MAT.METAL, roughness: 0.32, metallic: 0.86 });
      } else if (isCoastSkyline && sl.role === 5) {
        // Historic Lowcountry slate mansard roof cap
        sb.addBox(sl.x, sh + 0.68, sl.z, sl.w * 0.88, 0.95, sl.d * 0.86, { color: '#323840', mat: MAT.WOOD_DARK, roughness: 0.68 });
      } else if (!isCoastSkyline && sl.role === 5) {
        // Classic Piedmont / Urban Wooden Stave Rooftop Water Tank on Steel Trestle Legs!
        for (const lx of [-0.62, 0.62]) {
          for (const lz of [-0.62, 0.62]) {
            sb.addCylinder(sl.x + lx, sh + 0.95, sl.z + lz, 0.05, 0.04, 1.55, 6, skyDarkMetal);
          }
        }
        sb.addCylinder(sl.x, sh + 2.42, sl.z, 0.92, 0.88, 1.52, 10, { color: '#6b4c35', mat: MAT.WOOD_DARK, roughness: 0.88 });
        sb.addCylinder(sl.x, sh + 3.44, sl.z, 1.02, 0.05, 0.56, 10, skyDarkMetal);
      } else {
        // Rooftop mechanical elevator/HVAC penthouse
        sb.addBox(sl.x + (si % 2 === 0 ? -0.6 : 0.6), sh + 0.68, sl.z - 0.2, sl.w * 0.38, 0.95, sl.d * 0.42, skyDarkMetal);
      }

      // Recessed multi-story window grid with circadian neighbor glow
      const cols = sl.w >= 5.6 ? 3 : 2;
      const colSpan = sl.w * 0.62;
      for (let fl = 1; fl < stCount; fl++) {
        const wy = 2.1 + fl * 2.05;
        if (wy > sh - 0.85) break;
        for (let c = 0; c < cols; c++) {
          const wx = sl.x - colSpan * 0.5 + (c / (cols - 1)) * colSpan;
          const wLit =
            opts.minOfDay !== undefined
              ? isNeighborWindowLit(skyWinIdx, opts.minOfDay, neighborSeed + 37)
              : lit && isNeighborWindowLit(skyWinIdx, 1260, neighborSeed + 37);
          const wHex = wLit ? neighborWindowColor(skyWinIdx, neighborSeed + 37) : '#33485e';
          sb.addQuad(wx, wy, sFrontZ + 0.03, 0.82, 1.18, {
            color: wHex,
            mat: MAT.SHOP_WINDOW,
            emissive: wLit ? 0.86 : 0.18,
          });
          skyWinIdx++;
        }
      }
    }

    // 5 Varied Building Footprints across [-8.90, +8.41] with sunlit brick alleyway / courtyard gaps!
    const slotDefs: readonly { bx: number; bw: number; bd: number; bz: number }[] =
      (blockSeed & 1) === 0
        ? [
            { bx: -7.32, bw: 3.16, bd: 2.66, bz: -4.64 },
            { bx: -3.52, bw: 3.08, bd: 2.52, bz: -4.70 },
            { bx: -0.18, bw: 3.50, bd: 2.72, bz: -4.60 },
            { bx: 3.68, bw: 2.86, bd: 2.56, bz: -4.68 },
            { bx: 6.82, bw: 3.18, bd: 2.68, bz: -4.62 },
          ]
        : [
            { bx: -7.38, bw: 3.04, bd: 2.58, bz: -4.68 },
            { bx: -3.48, bw: 3.28, bd: 2.70, bz: -4.61 },
            { bx: -0.12, bw: 3.30, bd: 2.62, bz: -4.64 },
            { bx: 3.64, bw: 2.94, bd: 2.54, bz: -4.70 },
            { bx: 6.82, bw: 3.18, bd: 2.66, bz: -4.63 },
          ];

    // Stepped 1-to-3 story historic Main Street rhythms revealing high-rise skyline towers, clouds & tree crowns overhead!
    const storyPatterns: readonly (readonly number[])[] = [
      [2, 1, 3, 2, 2],
      [1, 3, 2, 1, 3],
      [2, 2, 1, 3, 2],
      [3, 1, 2, 2, 3],
    ];
    const storyRow = storyPatterns[blockSeed % storyPatterns.length];

    const brassSpec: MatSpec = { color: '#cfa84e', mat: MAT.METAL, roughness: 0.20, metallic: 0.92 };
    // Toned-down realistic tarnished architectural brass (#9e8244, roughness: 0.32) for door kickplates & threshold hardware
    const tarnishedBrassSpec: MatSpec = { color: '#9e8244', mat: MAT.METAL, roughness: 0.32, metallic: 0.84 };
    const darkIronSpec: MatSpec = { color: rKit.ironHex, mat: MAT.METAL, roughness: 0.38, metallic: 0.76 };
    const limestoneSpec: MatSpec = { color: '#d6cec0', mat: MAT.PLASTER, roughness: 0.62 };

    for (let b = 0; b < 5; b++) {
      const { bx, bw, bd, bz } = slotDefs[b];
      const frontZ = bz + bd * 0.5; // ~ -3.24..-3.43
      const nb = osmBldgs.length ? osmBldgs[b % osmBldgs.length] : null;
      // Preserve low 1-story sightline slots while honoring OSM neighbor levels on multi-story slots
      const baseStories = storyRow[b];
      const levels = baseStories === 1 ? 1 : clamp(nb?.levels ? Math.min(nb.levels, baseStories) : baseStories, 2, 3);
      const bh =
        levels === 1
          ? 3.75 + ((b * 5 + opts.residentIdx) % 3) * 0.16
          : clamp(2.40 + levels * 1.35 + (((b * 7 + blockSeed) % 3) * 0.14), 4.85, 6.65);

      // Deterministic selection of the 5 Carolinas Architectural Facade Archetypes per (b + opts.residentIdx + hash32(hubSlug))
      // Bijection mod 5 guarantees all 5 distinct archetypes appear on every block with zero identical neighbors!
      const archType = (b + opts.residentIdx + (hubH % 5)) % 5;
      const rawColor = nb?.color || realPalette[(b + opts.residentIdx) % realPalette.length];
      const awCol = awCols[(b + (hubH % 5)) % awCols.length];

      let facadeColor = rawColor;
      let facadeMat: MatId = nb?.material ? osmMatTo3D(nb.material) : MAT.BRICK;
      let facadeRough = 0.80;
      if (archType === 0) {
        // 1) Historic Brick Mercantile
        facadeMat = MAT.BRICK;
        facadeColor = shiftHue(rawColor, -4, 1.08, 0.94);
        facadeRough = 0.82;
      } else if (archType === 1) {
        // 2) Charleston / Lowcountry Plaster Townhouse
        facadeMat = MAT.PLASTER;
        const pastelBank = ['#d8b8a6', '#b8cfc8', '#dfd0ac', '#c6cad6', '#dcbeb4'];
        facadeColor = pastelBank[(b + opts.residentIdx + hubH) % pastelBank.length];
        facadeRough = 0.72;
      } else if (archType === 2) {
        // 3) Art Deco / Civic Limestone
        facadeMat = MAT.MARBLE;
        facadeColor = shiftHue('#cec5b4', ((b * 7) % 9) - 4, 0.65, 1.0);
        facadeRough = 0.48;
      } else if (archType === 3) {
        // 4) Blue Ridge Timber & Stone Storefront
        facadeMat = MAT.SHIPLAP;
        facadeColor = shiftHue('#6e4e35', ((b * 5) % 9) - 4, 1.02, 0.96);
        facadeRough = 0.68;
      } else {
        // 5) Industrial Brick & Steel Loft
        facadeMat = MAT.BRICK;
        facadeColor = shiftHue('#6a392c', ((b * 3) % 7) - 3, 1.05, 0.88);
        facadeRough = 0.84;
      }

      // Main 3D architectural building mass
      sb.addBeveledBox(bx, bh * 0.5, bz, bw, bh, bd, 0.035, {
        color: facadeColor,
        mat: facadeMat,
        roughness: facadeRough,
      });

      // Doorway & display window horizontal layout scaled cleanly to building width bw
      const doorOnLeft = archType === 1 || archType === 3;
      const doorX = doorOnLeft ? bx - bw * 0.30 : bx + bw * 0.30;
      const winX = doorOnLeft ? bx + bw * 0.16 : bx - bw * 0.16;
      const shopWinW = clamp(bw * 0.52, 1.38, 1.88);

      // Ground-floor Storefront Display Window + Recessed Timber/Bronze Entry Door
      const frameMat: MatSpec =
        archType === 2
          ? { color: '#6e5634', mat: MAT.METAL, roughness: 0.28, metallic: 0.82 }
          : archType === 3
            ? { color: '#4f3522', mat: MAT.WOOD_DARK, roughness: 0.46 }
            : darkIronSpec;
      sb.addBox(winX, 1.34, frontZ + 0.02, shopWinW, 1.62, 0.10, frameMat);
      sb.addQuad(winX, 1.34, frontZ + 0.075, shopWinW - 0.18, 1.42, {
        color: lit ? '#cf8e42' : '#5e88ad',
        mat: MAT.SHOP_WINDOW,
        emissive: lit ? 0.96 : 0.45,
      });
      if (archType === 4) {
        // Industrial divided-light steel factory muntin grid on storefront window
        for (const gx of [-shopWinW * 0.17, shopWinW * 0.17]) {
          sb.addBox(winX + gx, 1.34, frontZ + 0.085, 0.032, 1.44, 0.03, darkIronSpec);
        }
        for (const gy of [1.08, 1.60]) {
          sb.addBox(winX, gy, frontZ + 0.085, shopWinW - 0.16, 0.032, 0.03, darkIronSpec);
        }
      } else {
        sb.addBox(winX, 1.68, frontZ + 0.085, shopWinW - 0.16, 0.042, 0.035, frameMat);
      }

      // Entry Door Casing, Recessed Threshold Sill & Coir Doormat + Toned-Down Tarnished Brass Kickplates (#9e8244)
      const doorW = archType === 0 ? 0.94 : 0.82;
      sb.addBox(doorX, 1.16, frontZ + 0.01, doorW, 2.24, 0.10, { color: '#2b1f17', mat: MAT.WOOD_DARK, roughness: 0.48 });
      // Tarnished brass threshold sill + woven coir welcome doormat in recessed entry apron (z ≈ -3.02, far behind walkLaneZ = -0.05)
      sb.addBox(doorX, 0.108, frontZ + 0.065, doorW - 0.04, 0.016, 0.08, tarnishedBrassSpec);
      sb.addBeveledBox(doorX, 0.108, frontZ + 0.23, doorW - 0.08, 0.016, 0.28, 0.004, {
        color: '#463628',
        mat: MAT.RUG,
        roughness: 0.94,
      });
      sb.addBox(doorX, 0.117, frontZ + 0.23, doorW - 0.18, 0.004, 0.20, {
        color: '#2d2219',
        mat: MAT.RUG,
        roughness: 0.96,
      });
      if (archType === 0) {
        // Double-leaf timber door + overhead transom window
        for (const leafS of [-0.20, 0.20]) {
          sb.addBox(doorX + leafS, 0.96, frontZ + 0.04, 0.37, 1.82, 0.04, { color: '#4d3120', mat: MAT.WOOD_DARK, roughness: 0.42 });
          sb.addQuad(doorX + leafS, 1.28, frontZ + 0.065, 0.24, 0.74, {
            color: lit ? '#d4964a' : '#587c9c',
            mat: MAT.SHOP_WINDOW,
            emissive: lit ? 0.88 : 0.36,
          });
          sb.addBox(doorX + leafS, 0.20, frontZ + 0.065, 0.33, 0.20, 0.014, tarnishedBrassSpec);
        }
        sb.addCylinder(doorX - 0.04, 0.98, frontZ + 0.08, 0.012, 0.012, 0.18, 6, tarnishedBrassSpec);
        sb.addCylinder(doorX + 0.04, 0.98, frontZ + 0.08, 0.012, 0.012, 0.18, 6, tarnishedBrassSpec);
        // Transom window above double doors
        sb.addQuad(doorX, 2.04, frontZ + 0.055, doorW - 0.14, 0.28, {
          color: lit ? '#ffd284' : '#668caf',
          mat: MAT.SHOP_WINDOW,
          emissive: lit ? 1.05 : 0.40,
        });
      } else {
        sb.addBox(doorX, 1.06, frontZ + 0.04, doorW - 0.12, 2.02, 0.04, {
          color: archType === 2 ? '#59442a' : '#4c3222',
          mat: archType === 2 ? MAT.METAL : MAT.WOOD_DARK,
          roughness: 0.40,
          metallic: archType === 2 ? 0.68 : 0.0,
        });
        sb.addQuad(doorX, 1.46, frontZ + 0.065, doorW - 0.32, 0.82, {
          color: lit ? '#cf9246' : '#567a99',
          mat: MAT.SHOP_WINDOW,
          emissive: lit ? 0.85 : 0.35,
        });
        sb.addBox(doorX, 0.23, frontZ + 0.065, doorW - 0.18, 0.24, 0.015, tarnishedBrassSpec);
        sb.addCylinder(doorX - 0.22, 1.02, frontZ + 0.085, 0.015, 0.015, 0.18, 6, tarnishedBrassSpec);
      }

      // ---- Archetype-Specific Architectural Details, Canopies & Rooflines ----
      if (archType === 0) {
        // 1) HISTORIC BRICK MERCANTILE: Corbelled brick cornice + striped sloped canvas awning
        const brickTrim: MatSpec = { color: shiftHue(facadeColor, 0, 1.05, 0.82), mat: MAT.BRICK, roughness: 0.80 };
        sb.addBox(bx, bh - 0.18, frontZ + 0.06, bw + 0.06, 0.12, 0.14, brickTrim);
        sb.addBox(bx, bh - 0.04, frontZ + 0.11, bw + 0.12, 0.14, 0.22, brickTrim);
        sb.addBeveledBox(bx, bh + 0.10, frontZ + 0.14, bw + 0.18, 0.14, 0.28, 0.02, limestoneSpec);
        const dentils = Math.max(5, Math.floor(bw / 0.38));
        for (let d = 0; d < dentils; d++) {
          const dxCorb = bx - bw * 0.44 + (d / Math.max(1, dentils - 1)) * (bw * 0.88);
          sb.addBox(dxCorb, bh - 0.30, frontZ + 0.05, 0.11, 0.12, 0.10, limestoneSpec);
        }
        // Striped sloped canvas awning + wrought-iron tie rods
        const stripes = 7;
        const awW = bw * 0.88;
        const stW = awW / stripes;
        for (let st = 0; st < stripes; st++) {
          const sx = bx - awW * 0.5 + (st + 0.5) * stW;
          sb.addBox(
            sx,
            2.28,
            frontZ + 0.36,
            stW + 0.006,
            0.09,
            0.84,
            { color: st % 2 === 0 ? awCol : '#efe9dc', mat: MAT.FABRIC, roughness: 0.80 },
            [0.36, 0, 0],
          );
          // Front valance scallop tab
          sb.addBox(sx, 2.09, frontZ + 0.74, stW * 0.92, 0.14, 0.03, {
            color: st % 2 === 0 ? awCol : '#efe9dc',
            mat: MAT.FABRIC,
            roughness: 0.82,
          });
        }
        for (const side of [-1, 1] as const) {
          sb.addLimb([bx + side * (awW * 0.46), 2.52, frontZ + 0.02], [bx + side * (awW * 0.46), 2.14, frontZ + 0.70], 0.011, 0.011, 6, darkIronSpec, false);
        }
      } else if (archType === 1) {
        // 2) CHARLESTON / LOWCOUNTRY PLASTER TOWNHOUSE: Limestone quoins, classical entablature, curved canopy & Juliette balcony
        addOsmRoof(sb, bx, bh, bz, bw, bd, levels <= 2 ? 'hipped' : 'flat', '#3a3c42');
        sb.addBox(bx, 2.58, frontZ + 0.05, bw + 0.06, 0.10, 0.11, limestoneSpec);
        sb.addBeveledBox(bx, bh - 0.10, frontZ + 0.10, bw + 0.16, 0.18, 0.22, 0.018, limestoneSpec);
        // Sculpted alternating limestone corner quoins framing the plaster facade
        const quoinCount = Math.max(4, Math.floor(bh / 0.62));
        for (let qi = 0; qi < quoinCount; qi++) {
          const qy = 0.34 + qi * 0.60;
          if (qy > bh - 0.30) break;
          const qw = qi % 2 === 0 ? 0.22 : 0.15;
          sb.addBox(bx - bw * 0.5 + qw * 0.5 - 0.01, qy, frontZ + 0.03, qw, 0.24, 0.06, limestoneSpec);
          sb.addBox(bx + bw * 0.5 - qw * 0.5 + 0.01, qy, frontZ + 0.03, qw, 0.24, 0.06, limestoneSpec);
        }
        // Curved bullnose bistro canopy over storefront window + brass carriage lantern beside doorway
        const canopySpec: MatSpec = { color: '#214d48', mat: MAT.FABRIC, roughness: 0.78 };
        sb.addCylinder(winX, 2.16, frontZ + 0.28, 0.34, 0.34, shopWinW + 0.16, 14, canopySpec, [0, 0, Math.PI * 0.5]);
        const lanX = doorX + (doorOnLeft ? -doorW * 0.5 - 0.12 : doorW * 0.5 + 0.12);
        sb.addBox(lanX, 1.78, frontZ + 0.06, 0.08, 0.22, 0.08, darkIronSpec);
        sb.addEllipsoid(lanX, 1.80, frontZ + 0.12, 0.052, 0.068, 0.052, 8, 6, {
          color: lit ? '#ffe09c' : '#e8ecee',
          mat: lit ? MAT.EMISSIVE : MAT.CERAMIC,
          emissive: lit ? 1.45 : 0.15,
        });
        // Wrought-iron Juliette balcony on 2nd floor (when levels >= 2)
        if (levels >= 2) {
          const balY = 2.82;
          const balW = bw * 0.76;
          sb.addBeveledBox(bx, balY, frontZ + 0.18, balW + 0.12, 0.09, 0.38, 0.015, limestoneSpec);
          sb.addBox(bx, balY + 0.62, frontZ + 0.34, balW, 0.035, 0.035, darkIronSpec);
          sb.addBox(bx, balY + 0.08, frontZ + 0.34, balW, 0.03, 0.03, darkIronSpec);
          for (const sx of [-balW * 0.5, balW * 0.5]) {
            sb.addBox(bx + sx, balY + 0.35, frontZ + 0.18, 0.035, 0.56, 0.34, darkIronSpec);
          }
          const spindles = Math.max(7, Math.floor(balW / 0.18));
          for (let sp = 0; sp <= spindles; sp++) {
            const spX = bx - balW * 0.48 + (sp / spindles) * (balW * 0.96);
            sb.addCylinder(spX, balY + 0.35, frontZ + 0.34, 0.011, 0.011, 0.54, 6, darkIronSpec);
          }
          sb.addTorus(bx, balY + 0.35, frontZ + 0.34, 0.14, 0.012, 12, 5, darkIronSpec);
        }
      } else if (archType === 2) {
        // 3) ART DECO / CIVIC LIMESTONE: Stepped geometric ziggurat parapet, vertical pilaster ribs, sleek bronze marquee & globe sconces
        const bronzeSpec: MatSpec = { color: '#785c38', mat: MAT.METAL, roughness: 0.26, metallic: 0.86 };
        // Full-height vertical pilasters
        for (const px of [bx - bw * 0.45, bx, bx + bw * 0.45]) {
          sb.addBeveledBox(px, bh * 0.5, frontZ + 0.05, 0.18, bh, 0.12, 0.015, limestoneSpec);
        }
        // Stepped geometric ziggurat parapet crown + bronze chevron flutes
        sb.addBeveledBox(bx, bh + 0.14, frontZ + 0.04, bw * 0.88, 0.28, 0.32, 0.02, limestoneSpec);
        sb.addBeveledBox(bx, bh + 0.36, frontZ + 0.05, bw * 0.56, 0.24, 0.28, 0.02, limestoneSpec);
        sb.addBeveledBox(bx, bh + 0.54, frontZ + 0.06, bw * 0.28, 0.18, 0.24, 0.015, bronzeSpec);
        for (const rx of [-0.18, 0, 0.18]) {
          sb.addBox(bx + rx, bh + 0.32, frontZ + 0.20, 0.045, 0.42, 0.04, bronzeSpec);
        }
        // Cantilevered sleek bronze marquee canopy + glowing soffit strip
        sb.addBeveledBox(bx, 2.34, frontZ + 0.42, bw * 0.90, 0.15, 0.86, 0.02, bronzeSpec);
        sb.addBox(bx, 2.255, frontZ + 0.44, bw * 0.78, 0.02, 0.56, {
          color: '#ffe2a2',
          mat: MAT.EMISSIVE,
          emissive: lit ? 1.35 : 0.35,
        });
        // Twin Art Deco opal globe sconces flanking entry door
        for (const side of [-1, 1] as const) {
          const scX = doorX + side * (doorW * 0.5 + 0.11);
          sb.addBox(scX, 1.66, frontZ + 0.05, 0.06, 0.18, 0.04, bronzeSpec);
          sb.addEllipsoid(scX, 1.72, frontZ + 0.11, 0.062, 0.072, 0.062, 10, 8, {
            color: lit ? '#ffe09c' : '#ebeef2',
            mat: lit ? MAT.EMISSIVE : MAT.CERAMIC,
            emissive: lit ? 1.55 : 0.15,
          });
        }
      } else if (archType === 3) {
        // 4) BLUE RIDGE TIMBER & STONE STOREFRONT: Stone wainscot base (y < 1.1m), cedar fascia, timber pergola awning & potted evergreens
        const stoneBase: MatSpec = { color: '#6d675e', mat: MAT.PLASTER, roughness: 0.86 };
        const cedarSpec: MatSpec = { color: '#8c5834', mat: MAT.WOOD_DARK, roughness: 0.46 };
        const winSpanL = winX - shopWinW * 0.5;
        // Stone wainscot base beneath storefront window & piers (y < 1.06m) + limestone water-table ledge
        sb.addBeveledBox(winX, 0.26, frontZ + 0.06, shopWinW + 0.22, 0.52, 0.14, 0.02, stoneBase);
        for (const pierX of [bx - bw * 0.44, bx + bw * 0.44, (winX + doorX) * 0.5]) {
          sb.addBeveledBox(pierX, 0.53, frontZ + 0.06, 0.30, 1.06, 0.15, 0.02, stoneBase);
          sb.addBox(pierX, 1.08, frontZ + 0.08, 0.34, 0.06, 0.18, limestoneSpec);
        }
        void winSpanL;
        sb.addBox(bx, 2.48, frontZ + 0.06, bw + 0.04, 0.18, 0.10, cedarSpec);
        addOsmRoof(sb, bx, bh, bz, bw, bd, 'gabled', '#3a2b20');
        // Projecting heavy-timber pergola awning with cedar cross-rafter tails & purlins
        const pergW = bw * 0.88;
        sb.addBox(bx, 2.34, frontZ + 0.66, pergW, 0.09, 0.09, cedarSpec);
        const rafters = 6;
        for (let rf = 0; rf < rafters; rf++) {
          const rx = bx - pergW * 0.46 + (rf / (rafters - 1)) * (pergW * 0.92);
          sb.addBox(rx, 2.41, frontZ + 0.40, 0.065, 0.085, 0.82, cedarSpec);
        }
        for (const side of [-1, 1] as const) {
          sb.addLimb([bx + side * (pergW * 0.42), 1.98, frontZ + 0.04], [bx + side * (pergW * 0.42), 2.34, frontZ + 0.62], 0.024, 0.022, 6, cedarSpec, false);
        }
        // Twin potted mountain botanical shrubs flanking storefront
        for (const px of [bx - bw * 0.40, bx + bw * 0.40]) {
          sb.addCylinder(px, 0.24, frontZ + 0.34, 0.17, 0.21, 0.32, 10, { color: '#5c554c', mat: MAT.PLASTER, roughness: 0.82 });
          sb.addDisk(px, 0.39, frontZ + 0.34, 0.18, 0.18, 10, { color: '#261d15', mat: MAT.MATTE, roughness: 0.95 });
          sb.addBotanicalShrub(px, 0.38, frontZ + 0.34, 0.23, 0.56, b + px, { color: '#2b5e38', roughness: 0.60 }, 0.18);
        }
      } else {
        // 5) INDUSTRIAL BRICK & STEEL LOFT: Black steel I-beam lintel, copper rain downspout + collector box, rooftop brick chimney & HVAC unit
        const steelBeam: MatSpec = { color: '#1d2228', mat: MAT.METAL, roughness: 0.36, metallic: 0.82 };
        const copperPipe: MatSpec = { color: '#9c6240', mat: MAT.METAL, roughness: 0.28, metallic: 0.86 };
        // Exposed black steel I-beam lintel (top/bottom flanges + recessed web + bolt plates)
        sb.addBox(bx, 2.36, frontZ + 0.09, bw * 0.94, 0.22, 0.08, steelBeam);
        sb.addBox(bx, 2.47, frontZ + 0.10, bw * 0.96, 0.035, 0.16, steelBeam);
        sb.addBox(bx, 2.25, frontZ + 0.10, bw * 0.96, 0.035, 0.16, steelBeam);
        addOsmRoof(sb, bx, bh, bz, bw, bd, 'flat', '#25282e');
        // Patinaed copper rain downspout + ornate collector leader box along right seam
        const pipeX = bx + bw * 0.46;
        sb.addBeveledBox(pipeX, bh - 0.28, frontZ + 0.11, 0.20, 0.24, 0.16, 0.015, copperPipe);
        sb.addCylinder(pipeX, bh * 0.5 - 0.05, frontZ + 0.10, 0.036, 0.036, bh - 0.32, 8, copperPipe);
        for (let cl = 1; cl < 4; cl++) {
          sb.addBox(pipeX, (bh * cl) / 4, frontZ + 0.09, 0.11, 0.035, 0.09, darkIronSpec);
        }
        // Rooftop brick chimney with terra-cotta flue pot + louvered galvanized steel HVAC unit!
        sb.addBeveledBox(bx - bw * 0.28, bh + 0.52, bz - 0.25, 0.56, 0.92, 0.56, 0.02, {
          color: shiftHue(facadeColor, 0, 1.0, 0.86),
          mat: MAT.BRICK,
          roughness: 0.84,
        });
        sb.addCylinder(bx - bw * 0.28, bh + 1.06, bz - 0.25, 0.11, 0.12, 0.22, 10, { color: '#b56342', mat: MAT.CERAMIC, roughness: 0.5 });
        sb.addBeveledBox(bx + bw * 0.20, bh + 0.34, bz + 0.10, 0.92, 0.54, 0.76, 0.02, {
          color: '#7c8690',
          mat: MAT.METAL,
          roughness: 0.38,
          metallic: 0.78,
        });
        sb.addCylinder(bx + bw * 0.20, bh + 0.62, bz + 0.10, 0.26, 0.26, 0.04, 12, darkIronSpec);
      }

      // Upper-story windows with archetype-specific trims (keystones, Charleston shutters, steel loft grids)
      const upperFloors = levels <= 1 ? 0 : Math.min(3, levels - 1);
      const winXOff = clamp(bw * 0.24, 0.62, 0.86);
      for (let uf = 0; uf < upperFloors; uf++) {
        const wy = 3.30 + uf * 1.44;
        if (wy > bh - 0.56) break;
        for (const wx of [-winXOff, winXOff]) {
          // RS-111 / K3: Circadian neighbor upper-story window glow with warm color variance
          const winLit =
            opts.minOfDay !== undefined
              ? isNeighborWindowLit(upperWinIdx, opts.minOfDay, neighborSeed)
              : lit && isNeighborWindowLit(upperWinIdx, 1260, neighborSeed);
          const winHex = winLit ? neighborWindowColor(upperWinIdx, neighborSeed) : '#354b62';
          const winEmis = winLit ? 0.82 + ((hash32(upperWinIdx * 19 + neighborSeed) % 5) * 0.06) : 0.20;
          const uwW = archType === 4 ? 0.82 : 0.68;
          const uwH = archType === 4 ? 1.06 : 0.94;

          sb.addBox(bx + wx, wy, frontZ + 0.02, uwW + 0.10, uwH + 0.08, 0.08, {
            color: archType === 4 ? '#22262c' : '#c8c2b6',
            mat: archType === 4 ? MAT.METAL : MAT.WOOD_DARK,
            roughness: 0.48,
          });
          sb.addQuad(bx + wx, wy, frontZ + 0.065, uwW - 0.04, uwH - 0.08, {
            color: winHex,
            mat: MAT.SHOP_WINDOW,
            emissive: winEmis,
          });

          if (archType === 0) {
            // Limestone sill + lintel + raised keystone
            sb.addBeveledBox(bx + wx, wy - uwH * 0.5 - 0.05, frontZ + 0.08, uwW + 0.20, 0.07, 0.14, 0.012, limestoneSpec);
            sb.addBox(bx + wx, wy + uwH * 0.5 + 0.06, frontZ + 0.06, uwW + 0.16, 0.10, 0.10, limestoneSpec);
            sb.addBeveledBox(bx + wx, wy + uwH * 0.5 + 0.09, frontZ + 0.09, 0.16, 0.18, 0.12, 0.012, limestoneSpec);
          } else if (archType === 1) {
            // Dark Charleston-green louvered shutters flanking window!
            const shutterMat: MatSpec = { color: '#1a382c', mat: MAT.WOOD_DARK, roughness: 0.48 };
            for (const shSide of [-1, 1] as const) {
              sb.addBeveledBox(bx + wx + shSide * (uwW * 0.5 + 0.14), wy, frontZ + 0.06, 0.22, uwH + 0.02, 0.04, 0.008, shutterMat);
            }
          }

          if (archType === 4) {
            // Divided-light factory muntins
            sb.addBox(bx + wx - 0.14, wy, frontZ + 0.075, 0.025, uwH - 0.06, 0.025, darkIronSpec);
            sb.addBox(bx + wx + 0.14, wy, frontZ + 0.075, 0.025, uwH - 0.06, 0.025, darkIronSpec);
            sb.addBox(bx + wx, wy - 0.16, frontZ + 0.075, uwW - 0.04, 0.025, 0.025, darkIronSpec);
            sb.addBox(bx + wx, wy + 0.16, frontZ + 0.075, uwW - 0.04, 0.025, 0.025, darkIronSpec);
          } else {
            sb.addBox(bx + wx, wy, frontZ + 0.075, 0.032, uwH - 0.06, 0.025, darkIronSpec);
            sb.addBox(bx + wx, wy, frontZ + 0.075, uwW - 0.04, 0.032, 0.025, darkIronSpec);
          }
          upperWinIdx++;
        }
      }

      // Hanging floral planter baskets on alternating building pilasters (z ≈ -3.05, y = 2.52)
      if (b === 0 || b === 2 || b === 4) {
        addHangingFloralBasket(sb, bx - bw * 0.42, 2.48, frontZ + 0.04, 1, rKit.ironHex, b * 3.7 + 1.2);
      }
    }

    // ---- Sunlit Brick Alleyway & Courtyard Sightline Gaps (between b=0..1, b=2..3, and tile seam b=4..next b=0) ----
    for (let ag = 0; ag < 3; ag++) {
      const gapL = ag === 2 ? slotDefs[4].bx + slotDefs[4].bw * 0.5 : slotDefs[ag === 0 ? 0 : 2].bx + slotDefs[ag === 0 ? 0 : 2].bw * 0.5;
      const gapR = ag === 2 ? slotDefs[0].bx - slotDefs[0].bw * 0.5 + 18.0 : slotDefs[ag === 0 ? 1 : 3].bx - slotDefs[ag === 0 ? 1 : 3].bw * 0.5;
      const gapCx = (gapL + gapR) * 0.5;
      const gapW = Math.max(0.54, gapR - gapL);
      // Sunlit brick/cobblestone alley floor receding seamlessly from sidewalk back to rear courtyard wall
      sb.addBox(gapCx, 0.09, -5.35, gapW + 0.48, 0.04, 4.9, {
        color: ag === 1 ? '#7a7266' : '#784838',
        mat: MAT.BRICK,
        roughness: 0.82,
      });
      // Recessed rear brick courtyard garden wall + stone coping sealing horizon sightlines cleanly
      sb.addBox(gapCx, 1.48, -6.95, gapW + 0.56, 2.96, 0.28, {
        color: ag === 1 ? '#6e473b' : '#7c4c3c',
        mat: MAT.BRICK,
        roughness: 0.84,
      });
      sb.addBox(gapCx, 3.00, -6.95, gapW + 0.62, 0.10, 0.34, limestoneSpec);
      // Ornamental wrought-iron alley gate + arched crest + spear finials
      const gateZ = -3.48;
      sb.addBox(gapCx, 1.98, gateZ, gapW, 0.038, 0.038, darkIronSpec);
      sb.addBox(gapCx, 0.24, gateZ, gapW, 0.035, 0.035, darkIronSpec);
      sb.addArch(gapCx, 1.98, gateZ, gapW * 0.36, gapW * 0.44, 0.04, 10, darkIronSpec);
      const bars = 5;
      for (let br = 0; br < bars; br++) {
        const bxGate = gapL + 0.07 + (br / (bars - 1)) * (gapW - 0.14);
        sb.addCylinder(bxGate, 1.14, gateZ, 0.012, 0.012, 1.92, 6, darkIronSpec);
        sb.addCrystal(bxGate, 2.13, gateZ, 0.022, 0.048, 4, brassSpec);
      }
      // Overhead alley festoon string-light catenaries glowing between building walls!
      addOutdoorFestoonSpan(sb, [gapL + 0.02, 3.35, -3.45], [gapR - 0.02, 3.35, -3.45], 0.12, 3, lit);
      addOutdoorFestoonSpan(sb, [gapL + 0.02, 3.45, -4.35], [gapR - 0.02, 3.45, -4.35], 0.12, 3, lit);
    }

    // ---- Rich Sidewalk Apron (z ≈ -2.68..-2.95) & Curbside Verge (z ≈ 0.85..1.18) Micro-Architecture ----
    // (100% clear of the walkLaneZ = -0.05 pedestrian promenade!)
    const svb = SCENE_SCROLL_VOL_MB;
    svb.clear();
    // Road center yellow lane dashes & intersection zebra crosswalk (+8.65m)
    for (let s = 0; s < 8; s++) {
      sb.addBox(-7.8 + s * 2.25, 0.025, 3.65, 1.15, 0.02, 0.16, { color: '#e6b842', mat: MAT.MATTE, roughness: 0.65 });
    }
    for (let cw = -0.35; cw <= 5.85; cw += 0.92) {
      sb.addBox(8.65, 0.026, cw, 1.10, 0.02, 0.42, { color: '#e8e4da', mat: MAT.MATTE, roughness: 0.68 });
    }

    // 1. Hanging destination shop blade sign above central doorway
    sb.addBox(0.95, 2.86, -3.12, 0.08, 0.08, 0.56, darkIronSpec);
    sb.addBeveledBox(0.95, 2.58, -2.92, 1.32, 0.44, 0.08, 0.02, { color: '#1b2028', mat: MAT.METAL, roughness: 0.35, metallic: 0.7 });
    sb.addQuad(0.95, 2.58, -2.875, 1.20, 0.36, {
      color: '#ffffff',
      mat: MAT.SIGNBOARD,
      emissive: lit ? 1.55 : 0.85,
    });

    // 2. A-Frame Chalkboard Sandwich Sign outside storefront (x = -2.75, z = -2.76)
    const sandwichWood: MatSpec = { color: '#5c3c24', mat: MAT.WOOD_DARK, roughness: 0.48 };
    sb.addBeveledBox(-2.75, 0.48, -2.84, 0.56, 0.86, 0.04, 0.01, sandwichWood, [-0.18, 0.18, 0]);
    sb.addBeveledBox(-2.75, 0.48, -2.68, 0.56, 0.86, 0.04, 0.01, sandwichWood, [0.18, 0.18, 0]);
    sb.addQuad(-2.74, 0.50, -2.65, 0.46, 0.66, { color: '#202a24', mat: MAT.CHALKBOARD, roughness: 0.88, anim: 1.0 }, [0.18, 0.18, 0]);

    // 3. Sidewalk Bistro Cafe Table + Outdoor Patio Umbrella + Table Caddy + 2 Chairs (x = 3.55, z = -2.68)
    addTable(sb, 3.55, -2.68, 0.34, 0.72, '#e4ddd0', rKit.ironHex);
    sb.addMug(3.46, 0.82, -2.66, 0.78, '#f4efe6', 0.4);
    sb.addMug(3.66, 0.82, -2.70, 0.76, '#3d685e', -0.7);
    addTableCaddy3D(sb, 3.55, 0.75, -2.82, awCols[0], true);
    // Tailored octagonal bistro patio umbrella shading the sidewalk cafe table!
    sb.addCylinder(3.55, 1.54, -2.68, 0.022, 0.020, 1.62, 8, { color: '#4d3522', mat: MAT.WOOD_DARK, roughness: 0.46 });
    sb.addCylinder(3.55, 2.28, -2.68, 0.94, 0.06, 0.28, 8, { color: awCols[0], mat: MAT.FABRIC, roughness: 0.78 });
    sb.addCylinder(3.55, 2.13, -2.68, 0.95, 0.94, 0.06, 8, { color: '#efe9dc', mat: MAT.FABRIC, roughness: 0.82 }, undefined, false, false);
    for (let rb = 0; rb < 6; rb++) {
      const ra = (rb / 6) * Math.PI * 2;
      sb.addLimb([3.55, 2.02, -2.68], [3.55 + Math.cos(ra) * 0.76, 2.18, -2.68 + Math.sin(ra) * 0.76], 0.008, 0.007, 4, { color: '#5c3f28', mat: MAT.WOOD_DARK, roughness: 0.5 }, false);
    }
    sb.addEllipsoid(3.55, 2.45, -2.68, 0.030, 0.042, 0.030, 8, 6, tarnishedBrassSpec);
    addChair(sb, 3.04, -2.68, Math.PI * 0.5, rKit.benchWoodHex, awCols[0]);
    addChair(sb, 4.06, -2.68, -Math.PI * 0.5, rKit.benchWoodHex, awCols[0]);

    // 4. Crimson & Brass Municipal Fire Hydrant on curb verge (x = -7.60, z = 0.96)
    const hydrantRed: MatSpec = { color: '#b82822', mat: MAT.METAL, roughness: 0.30, metallic: 0.55 };
    sb.addCylinder(-7.60, 0.14, 0.96, 0.15, 0.13, 0.08, 12, darkIronSpec);
    sb.addLathe(-7.60, 0.18, 0.96, [[0.11, 0], [0.115, 0.42], [0.135, 0.46], [0.11, 0.52], [0.095, 0.62], [0.04, 0.68]], 12, hydrantRed);
    sb.addCylinder(-7.60, 0.54, 0.96, 0.048, 0.048, 0.34, 10, tarnishedBrassSpec, [0, 0, Math.PI * 0.5]);
    sb.addCylinder(-7.60, 0.50, 1.06, 0.062, 0.062, 0.10, 10, tarnishedBrassSpec, [Math.PI * 0.5, 0, 0]);
    sb.addCylinder(-7.60, 0.88, 0.96, 0.032, 0.032, 0.05, 5, tarnishedBrassSpec);

    // 4b. Parked 3D Commuter Bicycle Locked to Galvanized Steel U-Rack (x = -3.85, z = 0.96)
    const uRackSpec: MatSpec = { color: '#2b3138', mat: MAT.METAL, roughness: 0.34, metallic: 0.80 };
    sb.addCylinder(-4.12, 0.38, 0.98, 0.022, 0.022, 0.56, 8, uRackSpec);
    sb.addCylinder(-3.58, 0.38, 0.98, 0.022, 0.022, 0.56, 8, uRackSpec);
    sb.addArch(-3.85, 0.66, 0.98, 0.25, 0.29, 0.042, 10, uRackSpec);
    const bikePaint: MatSpec = { color: '#2e6f78', mat: MAT.METAL, roughness: 0.22, metallic: 0.82 };
    const bikeTire: MatSpec = { color: '#191c20', mat: MAT.MATTE, roughness: 0.78 };
    const bikeChrome: MatSpec = { color: '#cdd5de', mat: MAT.METAL, roughness: 0.18, metallic: 0.90 };
    const bikeLeather: MatSpec = { color: '#5e3922', mat: MAT.WOOD_DARK, roughness: 0.48 };
    const bikeZ = 0.89;
    for (const wx of [-4.28, -3.42]) {
      sb.addTorus(wx, 0.40, bikeZ, 0.28, 0.024, 16, 6, bikeTire, [Math.PI * 0.5, 0, 0]);
      sb.addTorus(wx, 0.40, bikeZ, 0.25, 0.011, 16, 4, bikeChrome, [Math.PI * 0.5, 0, 0]);
      for (let sp = 0; sp < 4; sp++) {
        const sa = (sp / 4) * Math.PI;
        sb.addLimb(
          [wx + Math.cos(sa) * 0.24, 0.40 + Math.sin(sa) * 0.24, bikeZ],
          [wx - Math.cos(sa) * 0.24, 0.40 - Math.sin(sa) * 0.24, bikeZ],
          0.004,
          0.004,
          4,
          bikeChrome,
          false,
        );
      }
    }
    // Diamond bicycle frame, fork, crankset, handlebars, saddle & steel U-lock
    sb.addLimb([-4.12, 0.72, bikeZ], [-3.62, 0.72, bikeZ], 0.015, 0.015, 6, bikePaint, false);
    sb.addLimb([-3.86, 0.38, bikeZ], [-3.60, 0.78, bikeZ], 0.015, 0.014, 6, bikePaint, false);
    sb.addLimb([-3.86, 0.38, bikeZ], [-4.12, 0.72, bikeZ], 0.016, 0.015, 6, bikePaint, false);
    sb.addLimb([-3.42, 0.40, bikeZ], [-3.62, 0.72, bikeZ], 0.011, 0.011, 5, bikePaint, false);
    sb.addLimb([-3.42, 0.40, bikeZ], [-3.86, 0.38, bikeZ], 0.011, 0.011, 5, bikePaint, false);
    sb.addLimb([-4.28, 0.40, bikeZ], [-4.10, 0.84, bikeZ], 0.013, 0.012, 6, bikePaint, false);
    sb.addCylinder(-4.10, 0.86, bikeZ, 0.011, 0.011, 0.42, 6, bikeChrome, [Math.PI * 0.5, 0, 0]);
    sb.addCylinder(-4.10, 0.86, bikeZ - 0.18, 0.015, 0.015, 0.09, 6, bikeLeather, [Math.PI * 0.5, 0, 0]);
    sb.addCylinder(-4.10, 0.86, bikeZ + 0.18, 0.015, 0.015, 0.09, 6, bikeLeather, [Math.PI * 0.5, 0, 0]);
    sb.addBeveledBox(-3.58, 0.81, bikeZ, 0.22, 0.042, 0.10, 0.012, bikeLeather);
    sb.addTorus(-3.86, 0.38, bikeZ + 0.02, 0.065, 0.008, 10, 4, bikeChrome, [Math.PI * 0.5, 0, 0]);
    sb.addBox(-3.72, 0.62, 0.94, 0.025, 0.14, 0.12, { color: '#1b1e24', mat: MAT.METAL, roughness: 0.4 });

    // 5. Historic Dark-Green Metal Newspaper / Post Dispatch Box (x = -1.15, z = 0.96)
    const postGreen: MatSpec = { color: '#214534', mat: MAT.METAL, roughness: 0.36, metallic: 0.68 };
    for (const lx of [-1.32, -0.98]) {
      for (const lz of [0.85, 1.07]) sb.addBox(lx, 0.22, lz, 0.045, 0.24, 0.045, postGreen);
    }
    sb.addBeveledBox(-1.15, 0.62, 0.96, 0.44, 0.62, 0.34, 0.025, postGreen);
    sb.addCylinder(-1.15, 0.93, 0.96, 0.17, 0.17, 0.44, 12, postGreen, [0, 0, Math.PI * 0.5]);
    sb.addBox(-1.15, 0.78, 0.785, 0.30, 0.12, 0.02, tarnishedBrassSpec);

    // 6. Slatted Cast-Iron & Hardwood Street Trash Receptacle (x = 2.15, z = 0.96)
    sb.addCylinder(2.15, 0.48, 0.96, 0.21, 0.23, 0.74, 12, { color: '#1b1f24', mat: MAT.METAL, roughness: 0.5, metallic: 0.6 });
    for (let sl = 0; sl < 10; sl++) {
      const a = (sl / 10) * Math.PI * 2;
      sb.addBox(2.15 + Math.cos(a) * 0.225, 0.48, 0.96 + Math.sin(a) * 0.225, 0.038, 0.68, 0.038, {
        color: rKit.benchWoodHex,
        mat: MAT.WOOD_DARK,
        roughness: 0.52,
      }, [0, -a, 0]);
    }
    sb.addTorus(2.15, 0.84, 0.96, 0.235, 0.018, 14, 6, darkIronSpec);
    sb.addEllipsoid(2.15, 0.98, 0.96, 0.24, 0.08, 0.24, 12, 6, darkIronSpec, undefined, 0, Math.PI * 0.5);

    // 7. Storm-Drain Cast-Iron Curb Grate (x = 6.55, z = 1.18) + Flush Roadway Manhole Cover (x = -2.2, y = 0.018, z = 4.2)
    sb.addBox(6.55, 0.128, 1.12, 0.86, 0.02, 0.18, darkIronSpec);
    sb.addBox(6.55, 0.015, 1.42, 0.86, 0.016, 0.38, { color: '#15181d', mat: MAT.METAL, roughness: 0.45, metallic: 0.75 });
    for (let gb = -3; gb <= 3; gb++) {
      sb.addBox(6.55 + gb * 0.11, 0.024, 1.42, 0.035, 0.014, 0.34, darkIronSpec);
    }
    const manholeIron: MatSpec = { color: '#2b2e34', mat: MAT.METAL, roughness: 0.52, metallic: 0.74 };
    sb.addCylinder(-2.2, 0.014, 4.2, 0.43, 0.43, 0.012, 16, darkIronSpec);
    sb.addCylinder(-2.2, 0.018, 4.2, 0.37, 0.37, 0.012, 16, manholeIron);
    sb.addTorus(-2.2, 0.024, 4.2, 0.24, 0.012, 14, 4, darkIronSpec);
    for (let mr = 0; mr < 4; mr++) {
      sb.addBox(-2.2, 0.025, 4.2, 0.68, 0.008, 0.024, darkIronSpec, [0, (mr / 4) * Math.PI, 0]);
    }

    // 8. Cantilevered Steel Traffic Signal Mast Arm anchored at corner setback (x = 8.48, z = -2.68, behind walkLaneZ!)
    const mastGalv: MatSpec = { color: '#2d333b', mat: MAT.METAL, roughness: 0.34, metallic: 0.82 };
    const sigYellow: MatSpec = { color: '#c89226', mat: MAT.METAL, roughness: 0.36, metallic: 0.45 };
    const sigVisor: MatSpec = { color: '#16191e', mat: MAT.METAL, roughness: 0.46, metallic: 0.65 };
    const signGreen: MatSpec = { color: '#1b563c', mat: MAT.METAL, roughness: 0.32, metallic: 0.55 };
    const signBorder: MatSpec = { color: '#f0ece2', mat: MAT.MATTE, roughness: 0.45 };
    const mastX = 8.48;
    const mastBaseZ = -2.68;

    sb.addCylinder(mastX, 0.15, mastBaseZ, 0.17, 0.14, 0.12, 10, darkIronSpec);
    sb.addCylinder(mastX, 2.85, mastBaseZ, 0.118, 0.080, 5.40, 10, mastGalv);
    sb.addEllipsoid(mastX, 5.58, mastBaseZ, 0.090, 0.068, 0.090, 8, 6, mastGalv);
    // Tapered horizontal mast arm cantilevering from building corner out over roadway (z = -2.68 -> 4.55) + tie rod
    sb.addLimb([mastX, 5.02, mastBaseZ], [mastX, 5.22, 4.55], 0.088, 0.048, 8, mastGalv, false);
    sb.addLimb([mastX, 5.46, mastBaseZ], [mastX, 5.18, 3.10], 0.015, 0.012, 5, mastGalv, false);
    // Illuminated street-name blade mounted on mast arm + cross-street blade on post
    sb.addBeveledBox(mastX, 5.13, 1.45, 0.045, 0.22, 1.18, 0.008, signBorder);
    sb.addBox(mastX, 5.13, 1.45, 0.052, 0.17, 1.10, signGreen);
    sb.addBeveledBox(mastX, 3.12, mastBaseZ + 0.12, 0.88, 0.18, 0.034, 0.008, signBorder);
    sb.addBox(mastX, 3.12, mastBaseZ + 0.12, 0.82, 0.14, 0.040, signGreen);
    // Two 3-aspect traffic signal housings with glowing Red / Amber / Green LED lenses over the lanes
    for (const [sigZ, activeIdx] of [[2.85, 2], [4.35, 2]] as [number, number][]) {
      const sigY = 4.66;
      sb.addCylinder(mastX, 5.02, sigZ, 0.018, 0.018, 0.26, 6, mastGalv);
      sb.addBox(mastX, sigY, sigZ, 0.18, 0.76, 0.30, sigVisor);
      sb.addBeveledBox(mastX, sigY, sigZ, 0.16, 0.70, 0.24, 0.015, sigYellow);
      const lensSpecs: [number, string, number][] = [
        [0.21, '#ff281e', activeIdx === 0 ? 1.85 : 0.12],
        [0.0, '#ff9e1b', activeIdx === 1 ? 1.75 : 0.10],
        [-0.21, '#24e86a', activeIdx === 2 ? 1.90 : 0.12],
      ];
      for (const [lyOff, lHex, lEmis] of lensSpecs) {
        for (const faceX of [-1, 1] as const) {
          sb.addDisk(mastX + faceX * 0.095, sigY + lyOff, sigZ, 0.072, 0.072, 8, {
            color: lHex,
            mat: lEmis > 0.5 ? MAT.EMISSIVE : MAT.GLASS_BOTTLE,
            emissive: lEmis,
            roughness: 0.12,
          }, [0, 0, faceX > 0 ? -Math.PI * 0.5 : Math.PI * 0.5]);
        }
      }
    }
    // Pedestrian WALK countdown signal housing + brass ADA push-button box at corner apron
    sb.addBeveledBox(mastX, 2.32, mastBaseZ + 0.16, 0.24, 0.30, 0.22, 0.015, sigVisor);
    sb.addQuad(mastX - 0.125, 2.32, mastBaseZ + 0.16, 0.17, 0.22, { color: '#d6f4ff', mat: MAT.EMISSIVE, emissive: 1.35 }, [0, -Math.PI * 0.5, 0]);
    sb.addBox(mastX, 1.08, mastBaseZ + 0.12, 0.10, 0.15, 0.08, sigYellow);

    // 9. Rear Service-Alley Utility Pole & Overhead Catenary / Storefront Festoon Lines (x = -5.40, z = -6.35, zero sidewalk clutter!)
    const poleWood: MatSpec = { color: '#4a3828', mat: MAT.WOOD_DARK, roughness: 0.88 };
    sb.addCylinder(-5.40, 3.15, -6.35, 0.105, 0.075, 6.10, 8, poleWood);
    sb.addBox(-5.40, 5.95, -6.35, 0.09, 0.09, 1.08, poleWood);
    for (const iz of [-6.79, -6.35, -5.91]) {
      sb.addCylinder(-5.40, 6.04, iz, 0.028, 0.022, 0.08, 6, { color: '#dce6ec', mat: MAT.CERAMIC, roughness: 0.20 });
    }
    sb.addCatenary([-9.0, 6.05, -6.79], [9.0, 6.05, -6.79], 0.24, 0.009, 10, { color: '#1b1f26', mat: MAT.METAL, roughness: 0.5 });
    sb.addCatenary([-9.0, 6.05, -5.91], [9.0, 6.05, -5.91], 0.26, 0.009, 10, { color: '#1b1f26', mat: MAT.METAL, roughness: 0.5 });
    addOutdoorFestoonSpan(sb, [-5.4, 3.45, -3.18], [5.15, 3.45, -3.18], 0.34, 7, lit);

    // 10. Flush Cast-Iron Tree Pit Grates + Regional Botanical Street Trees & Storefront Bench
    for (const [txTree, sdTree, scTree] of [[-5.4, 1.7, 0.54], [5.15, 4.3, 0.56]] as [number, number, number][]) {
      sb.addBox(txTree, 0.104, 0.88, 1.08, 0.012, 0.62, { color: '#241b13', mat: MAT.MATTE, roughness: 0.95 });
      // Slotted cast-iron tree pit grate surround flush with concrete sidewalk
      sb.addBox(txTree, 0.109, 0.58, 1.12, 0.014, 0.055, darkIronSpec);
      sb.addBox(txTree, 0.109, 1.18, 1.12, 0.014, 0.055, darkIronSpec);
      for (let gb = -4; gb <= 4; gb++) {
        if (gb === 0) continue;
        sb.addBox(txTree + gb * 0.12, 0.109, 0.88, 0.036, 0.014, 0.58, darkIronSpec);
      }
      sb.addTorus(txTree, 0.112, 0.88, 0.22, 0.016, 12, 4, darkIronSpec);
      addParkTree(sb, txTree, 0.08, 0.88, scTree, sdTree, opts.daylight, rKit, region);
    }
    addParkBench(sb, -1.45, 0.10, -2.65, 0.0, rKit.benchWoodHex, rKit.ironHex);

    // RS-103 / J3 + RS-104 / K1: World-locked cast-iron streetlamps inside `sb`/`svb` (every 9.0m: -4.5, +4.5 per 18m tile)
    // paired with 4 tile-shifted PointLight3Ds so neither lamp posts nor volumetric cones ever jump with groundSnapX!
    const tileLampLightsScratch: PointLight3D[] = [];
    for (const tileLampX of [-4.5, 4.5]) {
      addStreetLamp(sb, svb, tileLampLightsScratch, tileLampX, 0.08, 0.85, true, true, rKit.ironHex);
    }
    for (const worldLampX of [-13.5, -4.5, 4.5, 13.5]) {
      lights.push({
        pos: [worldLampX, 2.74, 0.85],
        color: [1.0, 0.76, 0.44],
        intensity: 1.55,
        radius: 6.8,
      });
    }
    scrollMesh = sb.buildChunked(6400, 3);
    scrollVolumetricMesh = svb.build();

    mainPos = [0.0, 0.10, -0.05];
    mainYaw = Math.PI * 0.48; // Striding smoothly rightward down Main Street!
    walkLaneZ = -0.05;
    npcSlots = [
      { pos: [-2.6, 0.10, -0.65], yaw: Math.PI * 0.5 },
      { pos: [2.8, 0.10, -0.45], yaw: -Math.PI * 0.5 },
      { pos: [-4.2, 0.10, 0.25], yaw: Math.PI * 0.5 },
      { pos: [1.4, 0.10, -1.15], yaw: -Math.PI * 0.5 },
      { pos: [4.1, 0.10, 0.30], yaw: -Math.PI * 0.5 },
    ];
    stations = [
      { id: 'st_walk_main', tag: 'outdoor_walk', pos: [0.0, 0.10, -0.05], yaw: Math.PI * 0.48, zone: 'floor' },
      { id: 'st_walk_1', tag: 'outdoor_walk', pos: [-2.6, 0.10, -0.65], yaw: Math.PI * 0.5, zone: 'floor' },
      { id: 'st_walk_2', tag: 'outdoor_walk', pos: [2.8, 0.10, -0.45], yaw: -Math.PI * 0.5, zone: 'floor' },
    ];
    fogDensity = 0.018;
  } else {
    // ==================== OUTDOOR: HISTORIC LANDMARK PLAZA ('attraction') ====================
    mb.addBox(0, -0.05, -1.0, 48, 0.10, 28, {
      color: rKit.plazaHex,
      mat: rKit.zone === 'mountain' ? MAT.PLASTER : MAT.BRICK,
      roughness: 0.72,
    });
    // Centerpiece Sculpted 3-Tier Stone Fountain with Octagonal Plinth, Bronze Spouts & Custom GLSL Rippling Water!
    const stone = { color: '#b5afa4', mat: MAT.PLASTER, roughness: 0.62 };
    mb.addCylinder(0, 0.045, -2.35, 1.82, 1.76, 0.09, 8, { color: '#9c968c', mat: MAT.MARBLE, roughness: 0.42 });
    mb.addLathe(
      0,
      0,
      -2.35,
      [
        [0, 0],
        [1.55, 0],
        [1.62, 0.45],
        [1.45, 0.52],
        [1.36, 0.16],
        [0.42, 0.16],
        [0.32, 0.95],
        [0.86, 1.18],
        [0.74, 1.24],
        [0.20, 1.12],
        [0.16, 1.68],
        [0.44, 1.82],
        [0.12, 1.98],
        [0, 2.08],
      ],
      22,
      stone,
    );
    // Carved limestone basin coping rim + 8 relief corner bosses + 4 bronze lion-head water spouts & arcs!
    mb.addTorus(0, 0.48, -2.35, 1.54, 0.068, 28, 10, { color: '#c8c2b6', mat: MAT.MARBLE, roughness: 0.32 });
    for (let cb = 0; cb < 8; cb++) {
      const a = (cb / 8) * Math.PI * 2;
      mb.addBeveledBox(Math.cos(a) * 1.58, 0.49, -2.35 + Math.sin(a) * 1.58, 0.18, 0.12, 0.18, 0.02, {
        color: '#d4cec2',
        mat: MAT.MARBLE,
        roughness: 0.34,
      }, [0, -a, 0]);
    }
    const verdigrisBronze: MatSpec = { color: '#5c7862', mat: MAT.METAL, roughness: 0.28, metallic: 0.85 };
    for (let sp = 0; sp < 4; sp++) {
      const a = (sp / 4) * Math.PI * 2 + Math.PI * 0.25;
      mb.addEllipsoid(Math.cos(a) * 0.42, 0.96, -2.35 + Math.sin(a) * 0.42, 0.075, 0.085, 0.075, 8, 6, verdigrisBronze);
      mb.addLimb(
        [Math.cos(a) * 0.48, 0.94, -2.35 + Math.sin(a) * 0.48],
        [Math.cos(a) * 1.05, 0.42, -2.35 + Math.sin(a) * 1.05],
        0.018,
        0.032,
        8,
        { color: '#a8e4ff', mat: MAT.EMISSIVE, emissive: 0.75 },
        false,
      );
    }
    mb.addLathe(0, 1.96, -2.35, [[0, 0], [0.09, 0], [0.065, 0.14], [0.08, 0.22], [0.035, 0.30], [0, 0.34]], 14, verdigrisBronze);
    // Animated Rippling Fountain Water Surface!
    mb.addDisk(0, 0.40, -2.35, 1.42, 1.42, 28, { color: '#2b7899', mat: MAT.WATER, roughness: 0.05 });
    mb.addDisk(0, 1.16, -2.35, 0.76, 0.76, 20, { color: '#3890b5', mat: MAT.WATER, roughness: 0.05 });
    // Rising sparkling fountain water plume
    mb.addCylinder(0, 2.48, -2.35, 0.035, 0.12, 0.48, 12, { color: '#a8e4ff', mat: MAT.EMISSIVE, emissive: 0.85 });

    // Terraced Regional Masonry Planters with Swaying Ornamental Botanical Trees & Shrubs (CL1)
    for (const px of [-3.95, 3.95]) {
      mb.addBeveledBox(px, 0.32, -2.05, 1.45, 0.64, 1.45, 0.03, {
        color: rKit.planterHex,
        mat: rKit.planterIsStone ? MAT.PLASTER : MAT.BRICK,
        roughness: 0.78,
      });
      addParkTree(mb, px, 0.58, -2.05, 0.68, px + 5.0, opts.daylight, rKit, region);
      mb.addBotanicalShrub(px - 0.38, 0.62, -1.68, 0.24, 0.28, px + 1.4, { color: rKit.foliageHiHex, roughness: 0.60 }, 0.22);
      mb.addBotanicalShrub(px + 0.38, 0.62, -1.68, 0.24, 0.28, px + 3.8, { color: rKit.foliageMainHex, roughness: 0.60 }, 0.22);
    }
    // Wrought-iron Plaza Benches + Vintage Globe Streetlamps
    addParkBench(mb, -2.85, 0, 0.25, 0.35, rKit.benchWoodHex, rKit.ironHex);
    addParkBench(mb, 2.85, 0, 0.25, -0.35, rKit.benchWoodHex, rKit.ironHex);
    const lit = opts.daylight < 0.55;
    addStreetLamp(mb, vb, lights, -3.45, 0, -0.65, true, true, rKit.ironHex);
    addStreetLamp(mb, vb, lights, 3.45, 0, -0.65, true, true, rKit.ironHex);

    // Overhead Plaza Festoon String-Light Catenaries + Historic Bandstand Gazebo + Directional Brass Landmark Plaque!
    for (const poleX of [-4.65, 4.65]) {
      mb.addCylinder(poleX, 1.72, -3.25, 0.038, 0.030, 3.44, 8, { color: rKit.ironHex, mat: MAT.METAL, roughness: 0.38, metallic: 0.75 });
    }
    addOutdoorFestoonSpan(mb, [-3.45, 3.16, -0.65], [3.45, 3.16, -0.65], 0.52, 9, lit);
    addOutdoorFestoonSpan(mb, [-3.45, 3.16, -0.65], [-4.65, 3.42, -3.25], 0.28, 5, lit);
    addOutdoorFestoonSpan(mb, [3.45, 3.16, -0.65], [4.65, 3.42, -3.25], 0.28, 5, lit);
    addHangingFloralBasket(mb, -3.45, 2.72, -0.65, 1, rKit.ironHex, 2.1);
    addHangingFloralBasket(mb, 3.45, 2.72, -0.65, 1, rKit.ironHex, 5.9);
    addHeritageGazebo3D(
      mb,
      -6.45,
      0.0,
      -4.65,
      1.72,
      rKit.zone === 'coastal' ? '#e4ded2' : '#cfc6b6',
      '#4f7568',
      rKit.curbHex,
      rKit.ironHex,
    );
    addBrassPlaquePedestal3D(mb, 2.08, 0.0, -1.52, -0.32, '#b5afa4');

    // Distant Real-OSM Carolinas Facades framing the historic plaza!
    const plazaBldgs = realLoc?.neighborBuildings ?? [];
    const plazaPal = realLoc?.hub.palette?.length ? realLoc.hub.palette : rKit.facadePalette;
    const plazaWinSeed = opts.residentIdx * 17 + region * 13;
    let plazaWinIdx = 0;
    for (let b = -2; b <= 2; b++) {
      const idx = b + 2;
      const nb = plazaBldgs.length ? plazaBldgs[idx % plazaBldgs.length] : null;
      const bx = b * 4.2;
      const levels = nb?.levels ?? (2 + (Math.abs(b) % 2));
      const bh = clamp(2.8 + levels * 1.4, 4.4, 8.6);
      mb.addBeveledBox(bx, bh * 0.5, -8.5, 3.9, bh, 2.8, 0.05, {
        color: nb?.color || plazaPal[idx % plazaPal.length],
        mat: nb?.material ? osmMatTo3D(nb.material) : rKit.zone === 'coastal' ? MAT.PLASTER : MAT.BRICK,
        roughness: 0.82,
      });
      addOsmRoof(mb, bx, bh, -8.5, 3.9, 2.8, nb?.roofShape);
      const floors = Math.min(4, Math.max(1, levels));
      for (let fl = 0; fl < floors; fl++) {
        const wy = 1.85 + fl * 1.55;
        if (wy > bh - 0.55) break;
        for (const wx of [-0.95, 0.95]) {
          const wLit =
            opts.minOfDay !== undefined
              ? isNeighborWindowLit(plazaWinIdx, opts.minOfDay, plazaWinSeed)
              : lit && isNeighborWindowLit(plazaWinIdx, 1260, plazaWinSeed);
          mb.addQuad(bx + wx, wy, -7.08, 0.72, 1.02, {
            color: wLit ? neighborWindowColor(plazaWinIdx, plazaWinSeed) : '#6588ab',
            mat: MAT.SHOP_WINDOW,
            emissive: wLit ? 0.90 : 0.25,
          });
          plazaWinIdx++;
        }
      }
    }
    mainPos = [0.0, 0, 0.52];
    mainYaw = 0.14;
    walkLaneZ = 0.65;
    stations = [
      { id: 'att_bench_l', tag: 'seat_bench', pos: [-2.82, 0, 0.28], yaw: 0.35, seatHeight: 0.48, zone: 'floor' },
      { id: 'att_bench_r', tag: 'seat_bench', pos: [2.82, 0, 0.28], yaw: -0.35, seatHeight: 0.48, zone: 'floor' },
      { id: 'att_fount_l', tag: 'stand_art', pos: [-0.95, 0, -0.45], yaw: Math.PI - 0.38, zone: 'floor' },
      { id: 'att_fount_r', tag: 'stand_art', pos: [0.95, 0, -0.45], yaw: Math.PI + 0.38, zone: 'floor' },
      { id: 'att_stroll_l', tag: 'outdoor_walk', pos: [-1.45, 0, 0.72], yaw: 0.65, zone: 'floor' },
      { id: 'att_stroll_r', tag: 'outdoor_walk', pos: [1.45, 0, 0.72], yaw: -0.65, zone: 'floor' },
    ];
  }

  // G2: annotate stations with approach slots + furniture footprints before returning.
  annotateStations(stations, colliders, isOutdoor, 0.28, roomBounds);

  // G1: derive the remaining walkable surfaces from the annotated stations — beds (zone
  // 'bed', top = bed top), seats (top = seat height) and horizontal counter-like work
  // stations — so groundYAt / groundAt sees every structural surface, including cloned venues.
  const WALKABLE_TOP_Y: Partial<Record<StationTag, number>> = {
    work_bar: 0.92,
    work_counter: 0.92,
    work_espresso: 0.92,
    work_oven: 0.92,
    work_pass: 0.92,
    work_desk: 0.74,
    work_host: 0.92,
    work_produce: 0.85,
    work_cart: 0.85,
    work_taps: 0.95,
    home_kitchen: 0.92,
    home_dresser: 0.8,
    gym_rack: 0.9,
    gym_treadmill: 0.18,
  };
  for (const st of stations) {
    let topY: number | undefined;
    let kind: SceneSurface['kind'] | undefined;
    if (st.zone === 'bed') {
      topY = st.pos[1];
      kind = 'bed';
    } else if (st.seatHeight !== undefined) {
      topY = st.seatHeight;
      kind = 'seat';
    } else {
      topY = WALKABLE_TOP_Y[st.tag];
      kind = 'counter';
    }
    if (topY === undefined || kind === undefined) continue;
    const fp = st.footprint;
    if (!fp) continue;
    surfaces.push({ kind, minX: fp.minX, maxX: fp.maxX, minZ: fp.minZ, maxZ: fp.maxZ, topY });
  }
  const groundAt = (x: number, z: number): number => {
    let gy = isOutdoor ? mainPos[1] : 0;
    for (let i = 0; i < surfaces.length; i++) {
      const s = surfaces[i];
      if (x >= s.minX && x <= s.maxX && z >= s.minZ && z <= s.maxZ && s.topY > gy) gy = s.topY;
    }
    return gy;
  };

  return {
    kind,
    isOutdoor,
    region,
    staticMesh: kind === 'street' ? mb.buildChunked(2000, 4) : mb.build(),
    scrollMesh,
    scrollVolumetricMesh,
    scrollTileWidth,
    volumetricMesh: vb.build(),
    lights,
    emitters,
    mainPos,
    mainYaw,
    sleepSpot,
    npcSlots,
    stations,
    colliders,
    surfaces,
    groundAt,
    roomBounds,
    walkLaneZ,
    defaultCam,
    signIsNeon,
    signAccent,
    fogDensity,
    street: streetLayout,
  };
}
