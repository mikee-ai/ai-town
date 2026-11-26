/**
 * All 22+ bespoke 3D location architectures, furniture sets, dynamic lighting rigs,
 * volumetric light shafts, particle emitters, and hub-aware backdrops for AI Town · Carolinas.
 *
 * Every indoor and outdoor venue is constructed purely from analytical 3D geometry
 * and paired with custom procedural GLSL materials and live time-of-day / weather lighting.
 */

import { type BuiltMesh, MAT, type MatId, MeshBuilder } from './geometry';
import { type Vec3, clamp, hash32, hexToRgb, smoothstep } from './math';
import { type BoxCollider2D, type RoomBounds, resolveCircleAABB2D } from './physics';
import type { ResolvedRealLocation } from './realworld';
import { buildClonedVenueInterior3D } from './venueCloner';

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
  zone?: 'behind_bar' | 'behind_counter' | 'floor' | 'bed';
  /** G2: standing/approach slot clear of every furniture collider; actors rest here at indoor stations. */
  approach?: { x: number; z: number; yaw: number };
  /** G2: structural furniture AABB this station is anchored to (counters, bars, beds, big seats). */
  footprint?: BoxCollider2D;
};

/** G1: a horizontal walkable surface — the highest one containing a point is its ground. */
export type SceneSurface = {
  kind: 'rug' | 'bed' | 'counter' | 'seat';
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
};

const MOUNTAIN_HUBS = new Set(['asheville', 'greenville', 'spartanburg']);
const COASTAL_HUBS = new Set(['charleston', 'beaufort', 'bluffton', 'mount-pleasant', 'lake-norman']);

export function regionForHub(hubSlug: string): number {
  const s = hubSlug.toLowerCase();
  if (MOUNTAIN_HUBS.has(s)) return 0;
  if (COASTAL_HUBS.has(s)) return 1;
  return 2;
}

/** Continuous physical time-of-day sky & lighting model driven by real town minute (0..1440). */
export function computeSkyState(minOfDay: number, isRaining: boolean, isOutdoor: boolean): SkyState {
  // Smooth continuous daylight curve across dawn (5:30-7:45) and dusk (17:00-19:30)
  const dawnUp = smoothstep(330, 465, minOfDay);
  const duskDown = 1.0 - smoothstep(1020, 1170, minOfDay);
  const rawDay = clamp(dawnUp * duskDown, 0, 1);
  const daylight = rawDay * (isRaining ? 0.72 : 1.0);

  // Golden hour bell curve peaks at sunrise (~405) and sunset (~1080)
  const dawnGlow = Math.exp(-Math.pow((minOfDay - 405) / 58, 2));
  const duskGlow = Math.exp(-Math.pow((minOfDay - 1080) / 68, 2));
  const dusk = clamp((dawnGlow + duskGlow) * (isRaining ? 0.35 : 1.0), 0, 1);

  // Sun arc from East (+X) through overhead (+Y) to West (-X)
  const sunT = clamp((minOfDay - 350) / 790, 0, 1);
  const sunAngle = sunT * Math.PI;
  const sunDir: Vec3 = [
    Math.cos(sunAngle) * 0.82,
    Math.max(0.08, Math.sin(sunAngle) * 0.86),
    -0.55,
  ];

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

  // Primary directional key light (casts shadows)
  const keyDir: Vec3 = isOutdoor
    ? daylight > 0.18
      ? sunDir
      : [0.35, 0.68, -0.64] // Moonlit directional shadows at night
    : [0.22, 0.88, 0.42]; // Architectural interior ceiling/window key

  let keyColor: Vec3;
  if (isOutdoor) {
    const moonCol: Vec3 = [0.46, 0.62, 1.05];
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
  const exposure = isOutdoor ? (daylight > 0.3 ? 1.24 : 1.34) : 1.38;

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
  // Woody branched stem + rich 4-lobe botanical foliage
  mb.addCylinder(x, y + 0.62 * scale, z, 0.03 * scale, 0.02 * scale, 0.48 * scale, 8, { color: '#4d3724', mat: MAT.WOOD_DARK, roughness: 0.8 });
  mb.addLimb([x, y + 0.62 * scale, z], [x - 0.14 * scale, y + 0.78 * scale, z + 0.08 * scale], 0.016 * scale, 0.01 * scale, 6, { color: '#4d3724', mat: MAT.WOOD_DARK, roughness: 0.8 }, false);
  mb.addLimb([x, y + 0.64 * scale, z], [x + 0.14 * scale, y + 0.80 * scale, z - 0.08 * scale], 0.016 * scale, 0.01 * scale, 6, { color: '#4d3724', mat: MAT.WOOD_DARK, roughness: 0.8 }, false);
  mb.addFoliageLobe(x, y + 0.95 * scale, z, 0.30 * scale, 0.28 * scale, 0.28 * scale, seed, { color: '#3b7c4a', roughness: 0.72 }, 0.18);
  mb.addFoliageLobe(x - 0.15 * scale, y + 0.79 * scale, z + 0.10 * scale, 0.21 * scale, 0.18 * scale, 0.19 * scale, seed + 2.3, { color: '#4d9258', roughness: 0.72 }, 0.16);
  mb.addFoliageLobe(x + 0.15 * scale, y + 0.80 * scale, z - 0.08 * scale, 0.20 * scale, 0.18 * scale, 0.18 * scale, seed + 4.7, { color: '#2f6a3d', roughness: 0.72 }, 0.16);
  mb.addFoliageLobe(x + 0.03 * scale, y + 1.12 * scale, z + 0.04 * scale, 0.18 * scale, 0.15 * scale, 0.17 * scale, seed + 6.9, { color: '#569c60', roughness: 0.70 }, 0.22);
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
  // 4 tapered turned legs + horizontal rung stretchers for craftsman silhouette
  for (const [lx, lz] of [[-0.20, -0.19], [0.20, -0.19], [-0.20, 0.19], [0.20, 0.19]]) {
    const p = pt(lx, 0.23, lz);
    mb.addCylinder(p[0], p[1], p[2], 0.020, 0.027, 0.46, 8, wood);
  }
  const sL = pt(-0.20, 0.16, 0), sR = pt(0.20, 0.16, 0);
  mb.addBox(sL[0], sL[1], sL[2], 0.024, 0.024, 0.36, wood, [0, yaw, 0]);
  mb.addBox(sR[0], sR[1], sR[2], 0.024, 0.024, 0.36, wood, [0, yaw, 0]);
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
): { bedTopY: number; pillow: { x: number; y: number; z: number; topY: number }; blanketEdgeX: number } {
  const bedW = 1.92;
  const bedD = 1.24;
  const wood = { color: '#4f3723', mat: MAT.WOOD_DARK, roughness: 0.44 };
  const headWood = { color: '#6b4c32', mat: MAT.WOOD_DARK, roughness: 0.38 };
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
  mb.addBeveledBox(hbX + facingX * 0.045, 0.88, z, 0.03, 0.38, bedD - 0.18, 0.01, { color: '#583d26', mat: MAT.WOOD_DARK, roughness: 0.42 });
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
  mb.addBeveledBox(x + facingX * 0.62, 0.54, z, 0.44, 0.12, bedD + 0.02, 0.04, { color: '#c4ab8a', mat: MAT.FABRIC, roughness: 0.90 });
  // Folded-down crisp cream sheet cuff
  mb.addBeveledBox(x - facingX * 0.36, 0.56, z, 0.26, 0.07, bedD - 0.06, 0.025, { color: '#efeae0', mat: MAT.FABRIC, roughness: 0.85 });
  // Two plush sleeping pillows + center decorative bolster cushion
  const pX = x - facingX * 0.68;
  mb.addEllipsoid(pX, 0.61, z - 0.28, 0.22, 0.11, 0.28, 12, 8, { color: '#f4f0e8', mat: MAT.FABRIC, roughness: 0.88 });
  mb.addEllipsoid(pX, 0.61, z + 0.28, 0.22, 0.11, 0.28, 12, 8, { color: '#f4f0e8', mat: MAT.FABRIC, roughness: 0.88 });
  mb.addCylinder(pX + facingX * 0.18, 0.61, z, 0.068, 0.068, 0.44, 12, { color: duvetHex, mat: MAT.FABRIC, roughness: 0.84 }, [Math.PI * 0.5, 0, 0]);
  return {
    bedTopY: 0.55,
    // G5 bed socket: the north pillow (z − 0.28) — mattress top 0.55, pillow top 0.61+0.11.
    pillow: { x: x - facingX * 0.68, y: 0.61, z: z - 0.28, topY: 0.72 },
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
): void {
  const brass = { color: '#d4af52', mat: MAT.METAL, roughness: 0.22, metallic: 0.90 };
  mb.addBeveledBox(x, 0.30, z, 0.56, 0.60, 0.50, 0.02, { color: '#543d29', mat: MAT.WOOD_DARK, roughness: 0.46 });
  // Subtle recessed drawer face panels
  mb.addBeveledBox(x, 0.44, z + 0.245, 0.46, 0.20, 0.025, 0.008, { color: '#5e452f', mat: MAT.WOOD_DARK, roughness: 0.42 });
  mb.addBeveledBox(x, 0.20, z + 0.245, 0.46, 0.20, 0.025, 0.008, { color: '#5e452f', mat: MAT.WOOD_DARK, roughness: 0.42 });
  mb.addBeveledBox(x, 0.62, z, 0.62, 0.05, 0.55, 0.015, { color: '#6b5036', mat: MAT.WOOD_DARK, roughness: 0.36 });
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
    { color: '#2b4452', mat: MAT.CERAMIC, roughness: 0.16 },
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

function addIndoorShell(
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
    sconces?: boolean;
    sconcesWarm?: boolean;
    hasSign?: boolean;
    signIsNeon?: boolean;
    signAccent?: string;
  },
): void {
  const roomW = 11.2;
  const roomD = 6.8;
  const wallH = 3.95;
  const backZ = -3.0;
  const wallSpec = { color: opts.wallHex, mat: opts.wallMat ?? MAT.PLASTER, roughness: 0.82 };
  const trimSpec = { color: opts.wainscotHex ?? '#2b241f', mat: MAT.WOOD_DARK, roughness: 0.44 };
  const panelSpec = { color: opts.wainscotHex ?? '#2b241f', mat: MAT.WOOD_DARK, roughness: 0.52 };

  // Solid architectural Floor Slab
  mb.addBox(0, -0.10, 0.2, roomW + 0.6, 0.20, roomD + 0.8, {
    color: opts.floorHex,
    mat: opts.floorMat,
    roughness: opts.floorMat === MAT.MARBLE ? 0.16 : 0.40,
  });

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

    // Optional Architectural Brass Curtain Rod & Analytically Pleated Draped Curtains!
    if (opts.curtainHex) {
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
      // Left & Right tailored pleated fabric curtains framing the window cleanly!
      mb.addDrapedCurtain(-1.68, rodY - 0.02, rodZ - 0.01, 0.52, 2.74, 4, 0.042, {
        color: opts.curtainHex,
        mat: MAT.FABRIC,
        roughness: 0.86,
      });
      mb.addDrapedCurtain(1.68, rodY - 0.02, rodZ - 0.01, 0.52, 2.74, 4, 0.042, {
        color: opts.curtainHex,
        mat: MAT.FABRIC,
        roughness: 0.86,
      });
    }
  } else {
    mb.addBox(0, wallH * 0.5, backZ - 0.16, roomW, wallH, 0.32, wallSpec);
  }

  // Left & Right Architectural Side Walls (extending forward to z=+2.1 for rich 3D framing!)
  const sideD = 5.3;
  const sideCz = backZ + sideD * 0.5 - 0.16;
  mb.addBox(-roomW * 0.5 + 0.12, wallH * 0.5, sideCz, 0.24, wallH, sideD, wallSpec);
  mb.addBox(roomW * 0.5 - 0.12, wallH * 0.5, sideCz, 0.24, wallH, sideD, wallSpec);

  // Baseboards + Wainscot Chair Rail + Craftsman Raised-Panel Wainscoting Frames!
  mb.addBox(0, 0.10, backZ + 0.03, roomW - 0.2, 0.20, 0.06, trimSpec);
  mb.addBox(0, 1.02, backZ + 0.025, roomW - 0.2, 0.065, 0.06, trimSpec);
  // Recessed raised wainscoting panels along the lower back wall
  for (let px = -4.6; px <= 4.65; px += 1.32) {
    mb.addBeveledBox(px, 0.60, backZ + 0.016, 1.08, 0.56, 0.032, 0.012, panelSpec);
  }
  // Side wall baseboards, chair rails, & wainscoting panels
  mb.addBox(-roomW * 0.5 + 0.26, 0.10, sideCz, 0.06, 0.20, sideD, trimSpec);
  mb.addBox(roomW * 0.5 - 0.26, 0.10, sideCz, 0.06, 0.20, sideD, trimSpec);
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

  // Ceiling slab + Architectural Timber/Steel Ceiling Beams + Perimeter Crown Molding
  mb.addBox(0, wallH + 0.10, sideCz, roomW + 0.2, 0.20, sideD + 0.3, {
    color: opts.ceilingHex ?? '#16181e',
    mat: MAT.PLASTER,
    roughness: 0.9,
  });
  for (let bx = -3.8; bx <= 3.85; bx += 2.53) {
    mb.addBox(bx, wallH - 0.07, sideCz, 0.16, 0.16, sideD, trimSpec);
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

function addParkTree(mb: MeshBuilder, x: number, y: number, z: number, scale: number, seed: number, daylight: number): void {
  const trunkH = 2.0 * scale;
  const trunkMat = { color: '#4d3624', mat: MAT.WOOD_DARK, roughness: 0.85 };
  mb.addCylinder(x, y + trunkH * 0.5, z, 0.18 * scale, 0.11 * scale, trunkH, 10, trunkMat);
  // Forked boughs
  mb.addLimb([x, y + trunkH * 0.72, z], [x - 0.45 * scale, y + trunkH * 1.08, z + 0.2 * scale], 0.09 * scale, 0.05 * scale, 7, trunkMat, false);
  mb.addLimb([x, y + trunkH * 0.76, z], [x + 0.48 * scale, y + trunkH * 1.12, z - 0.18 * scale], 0.09 * scale, 0.05 * scale, 7, trunkMat, false);

  const cMain = daylight > 0.25 ? '#356f3f' : '#1b3824';
  const cHi = daylight > 0.25 ? '#48884f' : '#23472e';
  const cDeep = daylight > 0.25 ? '#265830' : '#142c1c';
  mb.addFoliageLobe(x, y + trunkH + 0.65 * scale, z, 1.15 * scale, 0.88 * scale, 1.08 * scale, seed, { color: cMain, roughness: 0.76 }, 0.72);
  mb.addFoliageLobe(x - 0.65 * scale, y + trunkH + 0.30 * scale, z + 0.28 * scale, 0.76 * scale, 0.62 * scale, 0.74 * scale, seed + 1.9, { color: cHi, roughness: 0.76 }, 0.62);
  mb.addFoliageLobe(x + 0.68 * scale, y + trunkH + 0.35 * scale, z - 0.24 * scale, 0.78 * scale, 0.64 * scale, 0.72 * scale, seed + 3.7, { color: cDeep, roughness: 0.76 }, 0.64);
  mb.addFoliageLobe(x + 0.08 * scale, y + trunkH + 1.12 * scale, z - 0.06 * scale, 0.72 * scale, 0.56 * scale, 0.68 * scale, seed + 5.2, { color: cHi, roughness: 0.76 }, 0.85);
}

function addParkBench(mb: MeshBuilder, x: number, y: number, z: number, yaw = 0): void {
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  const pt = (lx: number, ly: number, lz: number): Vec3 => [x + lx * cy + lz * sy, y + ly, z - lx * sy + lz * cy];
  const wood = { color: '#754e32', mat: MAT.WOOD_DARK, roughness: 0.55 };
  const iron = { color: '#24292e', mat: MAT.METAL, roughness: 0.42, metallic: 0.7 };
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
): void {
  const iron = { color: '#252b32', mat: MAT.METAL, roughness: 0.38, metallic: 0.72 };
  mb.addLathe(
    x,
    y,
    z,
    [
      [0.0, 0.0],
      [0.18, 0.0],
      [0.15, 0.12],
      [0.10, 0.45],
      [0.055, 0.65],
      [0.042, 3.05],
      [0.09, 3.16],
      [0.06, 3.22],
    ],
    10,
    iron,
  );
  // Vintage luminous globe framed by a 4-ribbed wrought-iron lantern cage + scroll crossbar
  mb.addCylinder(x, y + 2.94, z, 0.015, 0.015, 0.44, 6, iron, [0, 0, Math.PI * 0.5]);
  mb.addEllipsoid(x, y + 3.42, z, 0.19, 0.22, 0.19, 14, 10, {
    color: lit ? '#ffe296' : '#cfd7df',
    mat: lit ? MAT.EMISSIVE : MAT.MATTE,
    emissive: lit ? 2.3 : 0.0,
    roughness: 0.2,
  });
  // Wrought-iron lantern cage ribs & upper collar ring
  mb.addTorus(x, y + 3.58, z, 0.16, 0.014, 16, 6, iron);
  for (let r = 0; r < 4; r++) {
    const a = (r / 4) * Math.PI * 2 + Math.PI * 0.25;
    mb.addLimb(
      [x + Math.cos(a) * 0.08, y + 3.20, z + Math.sin(a) * 0.08],
      [x + Math.cos(a) * 0.18, y + 3.58, z + Math.sin(a) * 0.18],
      0.010,
      0.010,
      6,
      iron,
      false,
    );
  }
  // Finial cap
  mb.addCylinder(x, y + 3.66, z, 0.16, 0.01, 0.15, 12, iron);

  if (lit) {
    addVolumetricCone(vb, x, y + 3.28, z, 0.16, 1.85, 3.25, '#ffd07a', 0.11);
    if (addLight && lights.length < 8) {
      lights.push({ pos: [x, y + 3.32, z], radius: 8.5, color: hexToRgb('#ffbe66'), intensity: 2.8 });
    }
  }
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
  if (isOutdoor) return null;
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

export function buildScene3D(opts: {
  kind: string;
  hubSlug: string;
  residentIdx: number;
  daylight: number;
  isRaining: boolean;
  realLoc?: ResolvedRealLocation | null;
}): BuiltScene3D {
  const kind = (opts.kind || 'home').toLowerCase();
  const realLoc = opts.realLoc ?? null;
  const region = regionForHub(opts.hubSlug);
  const isOutdoor = kind === 'street' || kind === 'park' || kind === 'attraction';
  const warmLights = opts.daylight < 0.58;
  const coneAlpha = warmLights ? 0.11 : 0.045;

  const mb = new MeshBuilder(6000, 12000);
  const vb = new MeshBuilder(512, 1024);
  const lights: PointLight3D[] = [];
  const emitters: EmitterAnchor[] = [];

  let scrollMesh: BuiltMesh | undefined;
  let scrollVolumetricMesh: BuiltMesh | undefined;
  let scrollTileWidth: number | undefined;
  let mainPos: Vec3 = [0.2, 0, 0.45];
  let mainYaw = 0.18;
  let sleepSpot:
    | { x: number; bedTopY: number; z: number; facingX: 1 | -1; pillow: { x: number; y: number; z: number; topY: number }; blanketEdgeX: number }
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

  const defaultCam: CameraPreset = isOutdoor
    ? {
        target: [0, 1.38, -0.4],
        azimuth: 0.10,
        elevation: 0.14,
        distance: 8.5,
        minAz: -1.22,
        maxAz: 1.22,
        minEl: 0.04,
        maxEl: 0.65,
        minDist: 2.5,
        maxDist: 13.5,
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
    } else if (kind === 'home') {
      const homeLayout = opts.residentIdx % 3;
      const curtainPal = ['#5c463d', '#3e5063', '#495a46'];
      const rugPal = ['#6e3228', '#2d4358', '#3c543e'];
      addIndoorShell(mb, {
        wallHex: homeLayout === 1 ? '#292c34' : homeLayout === 2 ? '#2e2720' : '#252830',
        wainscotHex: '#3c2c20',
        floorHex: '#634731',
        floorMat: MAT.WOOD_FLOOR,
        curtainHex: curtainPal[homeLayout],
        sconces: true,
        sconcesWarm: warmLights,
        signAccent: '#d8ff3e',
      });
      // Ornate Woven Persian / Craftsman Medallion Area Rug (MAT.RUG procedural knot pile!)
      mb.addDisk(0, 0.014, 0.25, 2.38, 1.44, 36, { color: rugPal[homeLayout], mat: MAT.RUG, roughness: 0.90 });
      addRugSurface(0, 0.25, 2.38, 1.44);

      // 4-Panel Craftsman Interior Door on far right back wall with stepped casing & brass lever!
      mb.addBeveledBox(4.35, 1.18, -2.93, 1.14, 2.38, 0.12, 0.015, { color: '#33241a', mat: MAT.WOOD_DARK, roughness: 0.46 });
      mb.addBeveledBox(4.35, 2.40, -2.91, 1.24, 0.08, 0.14, 0.015, { color: '#3b291d', mat: MAT.WOOD_DARK, roughness: 0.44 });
      mb.addBox(4.35, 1.16, -2.86, 0.94, 2.22, 0.04, {
        color: warmLights ? '#5c462e' : '#3d332a',
        mat: MAT.WOOD_DARK,
        roughness: 0.50,
        emissive: warmLights ? 0.16 : 0,
      });
      // 4 raised craftsman door panels
      for (const px of [4.13, 4.57]) {
        mb.addBeveledBox(px, 1.66, -2.835, 0.34, 0.72, 0.02, 0.008, { color: '#4c3824', mat: MAT.WOOD_DARK, roughness: 0.48 });
        mb.addBeveledBox(px, 0.64, -2.835, 0.34, 0.62, 0.02, 0.008, { color: '#4c3824', mat: MAT.WOOD_DARK, roughness: 0.48 });
      }
      // Brass doorknob + escutcheon plate
      mb.addBox(3.98, 1.05, -2.83, 0.055, 0.14, 0.015, { color: '#cfa84e', mat: MAT.METAL, roughness: 0.22, metallic: 0.9 });
      mb.addEllipsoid(3.98, 1.05, -2.80, 0.042, 0.042, 0.042, 10, 8, { color: '#d4af52', mat: MAT.METAL, roughness: 0.20, metallic: 0.9 });

      // Live Real-Time Wall Clock!
      addWallClock3D(mb, 3.0, 2.55, -2.96, 0.26);
      addPendantLamp(mb, vb, lights, -2.25, 3.22, -0.35, 3.9, warmLights, coneAlpha * 0.85, true);
      addPendantLamp(mb, vb, lights, 2.25, 3.22, -0.35, 3.9, warmLights, coneAlpha * 0.85, true);
      emitters.push({ pos: [0, 2.2, -0.3], kind: 'dust' });

      if (homeLayout === 1) {
        // Layout B: Studio Apartment (Kitchenette left, Sofa center-back, Bed right)
        mb.addBeveledBox(-3.65, 0.45, -2.42, 2.55, 0.90, 0.78, 0.02, { color: '#453324', mat: MAT.WOOD_DARK, roughness: 0.46 });
        mb.addBeveledBox(-3.65, 0.93, -2.40, 2.65, 0.07, 0.84, 0.015, { color: '#dcd5ca', mat: MAT.MARBLE, roughness: 0.18 });
        // Glazed subway ceramic backsplash behind kitchen counter
        mb.addBox(-3.65, 1.44, -2.94, 2.52, 0.92, 0.03, { color: '#d8d5cc', mat: MAT.CERAMIC, roughness: 0.18 });
        // Upper cabinets + brass door pulls
        mb.addBeveledBox(-3.70, 2.30, -2.66, 2.35, 0.78, 0.44, 0.02, { color: '#4f3a2a', mat: MAT.WOOD_DARK, roughness: 0.48 });
        for (const kx of [-4.25, -3.70, -3.15]) {
          mb.addCylinder(kx, 2.08, -2.43, 0.010, 0.010, 0.14, 6, { color: '#d4af52', mat: MAT.METAL, roughness: 0.22, metallic: 0.9 });
          mb.addCylinder(kx, 0.70, -2.02, 0.010, 0.010, 0.14, 6, { color: '#d4af52', mat: MAT.METAL, roughness: 0.22, metallic: 0.9 });
        }
        // Brushed steel kettle with live steam!
        mb.addLathe(-4.15, 0.96, -2.30, [[0, 0], [0.13, 0], [0.14, 0.12], [0.10, 0.24], [0.06, 0.28]], 14, { color: '#bcc4cc', mat: MAT.METAL, roughness: 0.20, metallic: 0.85 });
        emitters.push({ pos: [-4.15, 1.32, -2.30], kind: 'steam' });
        // Two sculpted glazed ceramic mugs with handles!
        mb.addMug(-3.45, 0.965, -2.26, 1.0, '#f2ede2', 0.35);
        mb.addMug(-3.16, 0.965, -2.26, 1.0, '#e07a5f', -0.55);
        // Mid-century sofa facing front + tapered walnut legs + accent throw pillows
        mb.addBeveledBox(-0.4, 0.36, -1.95, 2.15, 0.38, 0.86, 0.05, { color: '#3f5368', mat: MAT.FABRIC, roughness: 0.84 });
        mb.addBeveledBox(-0.4, 0.74, -2.28, 2.15, 0.48, 0.22, 0.05, { color: '#4d657c', mat: MAT.FABRIC, roughness: 0.84 });
        mb.addBeveledBox(-1.42, 0.52, -1.95, 0.18, 0.46, 0.86, 0.04, { color: '#394b5e', mat: MAT.FABRIC, roughness: 0.84 });
        mb.addBeveledBox(0.62, 0.52, -1.95, 0.18, 0.46, 0.86, 0.04, { color: '#394b5e', mat: MAT.FABRIC, roughness: 0.84 });
        // Plush contrast throw pillows tucked into sofa corners
        mb.addEllipsoid(-1.14, 0.64, -2.06, 0.17, 0.18, 0.11, 10, 8, { color: '#d89b48', mat: MAT.FABRIC, roughness: 0.86 }, [0.15, 0.35, -0.18]);
        mb.addEllipsoid(0.34, 0.64, -2.06, 0.17, 0.18, 0.11, 10, 8, { color: '#c45b48', mat: MAT.FABRIC, roughness: 0.86 }, [0.15, -0.35, 0.18]);
        // Bed on right
        const { bedTopY, pillow, blanketEdgeX } = addHomeBed3D(mb, 3.05, -1.35, -1, '#5a4a68');
        addNightstandLamp(mb, vb, lights, 1.72, -1.78, warmLights);
        sleepSpot = { x: 3.05, bedTopY, z: -1.35, facingX: -1, pillow, blanketEdgeX };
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
        addBookshelf(mb, -4.35, -2.42, 1.55, 2.55, 4, opts.residentIdx + 3);
        const { bedTopY, pillow, blanketEdgeX } = addHomeBed3D(mb, -2.10, -1.45, 1, '#4a6852');
        addNightstandLamp(mb, vb, lights, -0.76, -1.85, warmLights);
        sleepSpot = { x: -2.10, bedTopY, z: -1.45, facingX: 1, pillow, blanketEdgeX };
        // Potted windowsill herb plant near center-right
        addPottedPlant(mb, 0.65, 0, -2.35, 0.78, opts.residentIdx + 5);
        // Plush cognac armchair + lumbar accent pillow
        mb.addBeveledBox(2.25, 0.38, -1.45, 1.05, 0.38, 0.96, 0.06, { color: '#784c38', mat: MAT.FABRIC, roughness: 0.78 });
        mb.addBeveledBox(2.25, 0.78, -1.82, 1.05, 0.56, 0.24, 0.06, { color: '#875741', mat: MAT.FABRIC, roughness: 0.78 });
        mb.addBeveledBox(1.78, 0.56, -1.45, 0.18, 0.44, 0.92, 0.04, { color: '#6b4230', mat: MAT.FABRIC, roughness: 0.78 });
        mb.addBeveledBox(2.72, 0.56, -1.45, 0.18, 0.44, 0.92, 0.04, { color: '#6b4230', mat: MAT.FABRIC, roughness: 0.78 });
        mb.addEllipsoid(2.25, 0.64, -1.62, 0.24, 0.14, 0.10, 10, 8, { color: '#dfd1b8', mat: MAT.FABRIC, roughness: 0.86 }, [0.18, 0, 0]);
        // Small round walnut side table + steaming ceramic tea mug beside armchair
        addTable(mb, 3.08, -1.10, 0.26, 0.54, '#5e4029', '#2b241d');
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
          lights.push({ pos: [3.15, 1.98, -1.75], radius: 5.0, color: hexToRgb('#ffbe6e'), intensity: 2.0 });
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
        const { bedTopY, pillow, blanketEdgeX } = addHomeBed3D(mb, -3.25, -1.42, 1, '#3b506b');
        addNightstandLamp(mb, vb, lights, -1.85, -1.82, warmLights);
        sleepSpot = { x: -3.25, bedTopY, z: -1.42, facingX: 1, pillow, blanketEdgeX };
        // Right wooden dresser with paneled drawers, brass pulls & real silvered glass vanity mirror!
        mb.addBeveledBox(2.55, 0.46, -2.42, 1.65, 0.92, 0.62, 0.025, { color: '#563e2a', mat: MAT.WOOD_DARK, roughness: 0.44 });
        for (const dy of [0.24, 0.50, 0.74]) {
          mb.addBeveledBox(2.55, dy, -2.10, 1.48, 0.20, 0.025, 0.008, { color: '#634730', mat: MAT.WOOD_DARK, roughness: 0.40 });
          mb.addEllipsoid(2.15, dy, -2.08, 0.022, 0.022, 0.022, 8, 6, { color: '#d4af52', mat: MAT.METAL, roughness: 0.20, metallic: 0.9 });
          mb.addEllipsoid(2.95, dy, -2.08, 0.022, 0.022, 0.022, 8, 6, { color: '#d4af52', mat: MAT.METAL, roughness: 0.20, metallic: 0.9 });
        }
        mb.addBeveledBox(2.55, 0.94, -2.40, 1.74, 0.06, 0.68, 0.015, { color: '#6c5036', mat: MAT.WOOD_DARK, roughness: 0.36 });
        // Mitered walnut mirror frame + real reflective MAT.MIRROR glass!
        mb.addBeveledBox(2.60, 1.88, -2.93, 1.18, 0.94, 0.07, 0.022, { color: '#5d4129', mat: MAT.WOOD_DARK, roughness: 0.38 });
        mb.addQuad(2.60, 1.88, -2.885, 1.00, 0.78, { color: '#9ab4ca', mat: MAT.MIRROR, roughness: 0.05 });
        // Framed tabletop painting, glazed ceramic vase & stacked books
        mb.addBox(2.02, 1.22, -2.42, 0.38, 0.44, 0.05, { color: '#c4ae7c', mat: MAT.WOOD_DARK, roughness: 0.4 });
        mb.addQuad(2.02, 1.22, -2.39, 0.30, 0.36, { color: '#ffffff', mat: MAT.ART_CANVAS, anim: opts.residentIdx + 1.5 });
        mb.addLathe(2.48, 0.97, -2.38, [[0, 0], [0.055, 0], [0.082, 0.09], [0.048, 0.19], [0.062, 0.23]], 12, { color: '#42737c', mat: MAT.CERAMIC, roughness: 0.14 });
        mb.addBox(2.92, 1.00, -2.36, 0.34, 0.06, 0.24, { color: '#9c78d4', mat: MAT.MATTE, roughness: 0.65 });
        mb.addBox(2.90, 1.06, -2.36, 0.30, 0.06, 0.22, { color: '#d97659', mat: MAT.MATTE, roughness: 0.65 }, [0, 0.18, 0]);
        addPottedPlant(mb, 3.85, 0, -2.15, 0.85, opts.residentIdx);
        // Cozy bedroom reading armchair + accent cushion on front-right
        mb.addBeveledBox(3.45, 0.36, -0.35, 0.92, 0.34, 0.84, 0.05, { color: '#51667a', mat: MAT.FABRIC, roughness: 0.82 }, [0, -0.62, 0]);
        mb.addBeveledBox(3.68, 0.72, -0.58, 0.92, 0.48, 0.20, 0.05, { color: '#5f768c', mat: MAT.FABRIC, roughness: 0.82 }, [0, -0.62, 0]);
        mb.addEllipsoid(3.52, 0.61, -0.45, 0.19, 0.15, 0.10, 10, 8, { color: '#d8b47c', mat: MAT.FABRIC, roughness: 0.86 }, [0.16, -0.62, 0]);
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

      // Cozy High-top Lounge Table + Brass Candlestick + Stemmed Cocktail & Rocks Glass on Right!
      addTable(mb, 3.25, -0.75, 0.54, 0.96, '#543322', '#262930');
      addCandle(mb, lights, 3.25, 0.99, -0.75, 1.3, true);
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
      color: opts.daylight > 0.25 ? '#356639' : '#18301e',
      mat: MAT.GRASS,
      roughness: 0.88,
    });
    // Paved Greenway Footpath with Granite Curb Edging
    mb.addBox(0, 0.025, 0.20, 52, 0.05, 2.15, { color: '#585c56', mat: MAT.ASPHALT, roughness: 0.78 });
    mb.addBox(0, 0.045, -0.90, 52, 0.07, 0.14, { color: '#7b7d76', mat: MAT.PLASTER, roughness: 0.82 });
    mb.addBox(0, 0.045, 1.30, 52, 0.07, 0.14, { color: '#7b7d76', mat: MAT.PLASTER, roughness: 0.82 });

    // Sculpted Multi-Tier Wind-Swaying Carolinas Trees!
    const treeSpecs: [number, number, number, number][] = [
      [-4.6, -2.5, 1.15, 1.1],
      [-1.4, -4.4, 1.32, 2.7],
      [3.8, -2.8, 1.18, 4.3],
      [7.5, -5.2, 1.38, 5.9],
      [-8.5, -5.0, 1.35, 7.1],
      [0.8, -8.5, 1.55, 8.6],
    ];
    for (const [tx, tz, sc, sd] of treeSpecs) {
      addParkTree(mb, tx, terrainFn(tx, tz) - 0.05, tz, sc, sd, opts.daylight);
    }

    // Two Cast-Iron & Timber Park Benches + Timber Greenway Trail Signpost & Wildflower Clusters!
    addParkBench(mb, 2.65, 0.03, -1.28, -0.12);
    addParkBench(mb, -3.15, 0.03, -1.32, 0.16);
    mb.addCylinder(0.92, 0.72, -1.24, 0.052, 0.048, 1.45, 8, { color: '#543a24', mat: MAT.WOOD_DARK, roughness: 0.65 });
    mb.addBeveledBox(1.12, 1.24, -1.24, 0.58, 0.18, 0.045, 0.01, { color: '#6b4a2e', mat: MAT.WOOD_DARK, roughness: 0.55 }, [0, 0.18, 0]);
    mb.addBeveledBox(0.76, 1.00, -1.24, 0.52, 0.16, 0.045, 0.01, { color: '#6b4a2e', mat: MAT.WOOD_DARK, roughness: 0.55 }, [0, -0.25, 0]);
    const bloomCols = ['#e6c24c', '#d87a84', '#e8e4dc', '#9c86d8'];
    for (let fl = 0; fl < 8; fl++) {
      const fx = -4.2 + fl * 1.18;
      const fz = fl % 2 === 0 ? -1.06 : 1.48;
      mb.addEllipsoid(fx, 0.11, fz, 0.14, 0.10, 0.14, 8, 6, { color: '#2f6a3c', mat: MAT.FOLIAGE, roughness: 0.76, anim: 0.25 });
      mb.addEllipsoid(fx + 0.04, 0.21, fz, 0.048, 0.048, 0.048, 6, 5, { color: bloomCols[fl % bloomCols.length], mat: MAT.MATTE, roughness: 0.55 });
    }

    // Vintage Park Lampposts (ignite at dusk/night!)
    const lit = opts.daylight < 0.55;
    addStreetLamp(mb, vb, lights, -2.05, 0.02, -1.18, lit, true);
    addStreetLamp(mb, vb, lights, 4.45, 0.02, -1.18, lit, true);

    // Real OpenStreetMap Surrounding Town Skyline peeking cleanly behind the park trees!
    const parkSkyline = realLoc?.neighborBuildings ?? [];
    if (parkSkyline.length > 0) {
      const count = Math.min(5, parkSkyline.length);
      for (let i = 0; i < count; i++) {
        const nb = parkSkyline[i];
        const bx = -10.5 + i * 5.25 + ((i % 2) * 0.4);
        const bz = -13.2 - (i % 2) * 1.4;
        const bh = clamp(3.2 + (nb.levels || 2) * 1.35, 3.8, 9.6);
        const bw = clamp((nb.widthM || 12) * 0.34, 3.4, 4.8);
        const baseY = terrainFn(bx, bz) - 0.15;
        mb.addBeveledBox(bx, baseY + bh * 0.5, bz, bw, bh, 2.8, 0.04, {
          color: nb.color || realLoc?.hub.palette[i % (realLoc.hub.palette.length || 1)] || '#8a4a3a',
          mat: osmMatTo3D(nb.material),
          roughness: 0.84,
        });
        addOsmRoof(mb, bx, baseY + bh, bz, bw, 2.8, nb.roofShape);
        const floors = Math.min(4, Math.max(1, nb.levels || 2));
        for (let fl = 0; fl < floors; fl++) {
          const wy = baseY + 1.55 + fl * 1.55;
          if (wy > baseY + bh - 0.55) break;
          for (const wx of [-bw * 0.25, bw * 0.25]) {
            mb.addQuad(bx + wx, wy, bz + 1.42, 0.62, 0.85, {
              color: lit ? '#f2ba62' : '#6588ab',
              mat: MAT.SHOP_WINDOW,
              emissive: lit ? 0.90 : 0.22,
            });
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
    // ==================== OUTDOOR: STATIONARY 3D CAROLINAS MAIN STREET BLOCK ====================
    // Stationary granite sidewalk + curb + wet-reactive asphalt road
    mb.addBox(0, 0.04, -1.15, 64, 0.12, 4.65, { color: '#595e66', mat: MAT.ASPHALT, roughness: 0.72 });
    mb.addBox(0, 0.06, 1.22, 64, 0.14, 0.24, { color: '#7c8086', mat: MAT.PLASTER, roughness: 0.78 });
    mb.addBox(0, -0.02, 7.2, 64, 0.06, 12.0, { color: '#242830', mat: MAT.ASPHALT, roughness: 0.62 });
    // Sidewalk expansion joints & brick verge strip so walking motion across stationary pavement reads crisply
    for (let jx = -24; jx <= 24; jx += 1.8) {
      mb.addBox(jx, 0.102, -0.85, 0.028, 0.008, 4.0, { color: '#43474f', mat: MAT.ASPHALT, roughness: 0.88 });
    }
    mb.addBox(0, 0.103, 0.96, 56, 0.01, 0.34, { color: '#78483b', mat: MAT.BRICK, roughness: 0.80 });

    // Stationary 3D Storefront Block driven by REAL OpenStreetMap buildings (tiled at [-1,0,1] * 18.0m = 54m of distinct block!)
    const sb = new MeshBuilder(4800, 9600);
    scrollTileWidth = 18.0;
    const realPalette = realLoc?.hub.palette?.length ? realLoc.hub.palette : ['#7b4338', '#465463', '#8a684e', '#455b56', '#6e4e3a'];
    const awCols =
      realLoc?.archStyle === 'lowcountry_pastel' || realLoc?.archStyle === 'coastal_cottage'
        ? ['#2d6b68', '#c46c56', '#3d5e80', '#4f7a58', '#8c6244']
        : ['#b54132', '#2e5d4b', '#39557a', '#8c5a32', '#4a5568'];
    const lit = opts.daylight < 0.55;
    const osmBldgs = realLoc?.neighborBuildings ?? [];

    for (let b = 0; b < 5; b++) {
      const bx = -7.2 + b * 3.6;
      const nb = osmBldgs.length ? osmBldgs[b % osmBldgs.length] : null;
      const levels = nb?.levels ?? (2 + ((b + opts.residentIdx) % 3 === 0 ? 1 : 0));
      const bh = clamp(2.55 + levels * 1.36 + ((b * 7) % 3) * 0.22, 4.1, 8.1);
      const bw = 3.48;
      const facadeColor = nb?.color || realPalette[(b + opts.residentIdx) % realPalette.length];
      const facadeMat = nb?.material ? osmMatTo3D(nb.material) : b % 2 === 0 ? MAT.BRICK : MAT.PLASTER;
      // Solid stationary 3D Real-OSM Brick / Stucco / Timber / Stone Storefront Building
      sb.addBeveledBox(bx, bh * 0.5, -4.65, bw, bh, 2.6, 0.04, {
        color: facadeColor,
        mat: facadeMat,
        roughness: 0.80,
      });
      // Real-OSM Roofline
      addOsmRoof(sb, bx, bh, -4.65, bw, 2.6, nb?.roofShape || (realLoc?.archStyle.includes('cottage') ? 'gabled' : 'flat'));
      // Ground-floor glowing storefront display window + recessed wooden entry door with brass kickplate!
      sb.addBox(bx - 0.42, 1.32, -3.32, 1.92, 1.62, 0.10, { color: '#22262c', mat: MAT.METAL, roughness: 0.4, metallic: 0.6 });
      sb.addQuad(bx - 0.42, 1.32, -3.26, 1.72, 1.40, {
        color: lit ? '#c4863c' : '#5e88ad',
        mat: MAT.SHOP_WINDOW,
        emissive: lit ? 0.95 : 0.45,
      });
      sb.addBox(bx - 0.42, 1.32, -3.24, 0.05, 1.44, 0.04, { color: '#252930', mat: MAT.METAL, roughness: 0.45 });
      sb.addBox(bx - 0.42, 1.66, -3.24, 1.74, 0.048, 0.04, { color: '#252930', mat: MAT.METAL, roughness: 0.45 });
      const dx = bx + 1.02;
      sb.addBox(dx, 1.12, -3.32, 0.84, 2.16, 0.10, { color: '#2e2118', mat: MAT.WOOD_DARK, roughness: 0.48 });
      sb.addBox(dx, 1.06, -3.28, 0.72, 2.02, 0.04, { color: '#4c3222', mat: MAT.WOOD_DARK, roughness: 0.44 });
      sb.addQuad(dx, 1.46, -3.255, 0.50, 0.82, {
        color: lit ? '#cf9246' : '#567a99',
        mat: MAT.SHOP_WINDOW,
        emissive: lit ? 0.85 : 0.35,
      });
      sb.addBox(dx, 0.24, -3.255, 0.64, 0.24, 0.015, { color: '#cfa84e', mat: MAT.METAL, roughness: 0.22, metallic: 0.90 });
      sb.addCylinder(dx - 0.26, 1.02, -3.23, 0.015, 0.015, 0.18, 6, { color: '#d4af52', mat: MAT.METAL, roughness: 0.20, metallic: 0.92 });
      if (b % 2 === 0) {
        addPottedPlant(sb, bx - 1.42, 0.10, -2.92, 0.72, b + 3.1);
      }
      sb.addBox(bx, 2.24, -3.02, 2.85, 0.14, 0.85, { color: awCols[b % awCols.length], mat: MAT.FABRIC, roughness: 0.78 }, [0.34, 0, 0]);
      const upperFloors = Math.min(3, Math.max(1, levels - 1));
      for (let uf = 0; uf < upperFloors; uf++) {
        const wy = 3.25 + uf * 1.42;
        if (wy > bh - 0.52) break;
        for (const wx of [-0.78, 0.78]) {
          const winLit = lit && (b + uf + (wx > 0 ? 1 : 0)) % 2 === 0;
          sb.addBox(bx + wx, wy, -3.33, 0.76, 0.98, 0.08, { color: '#c8c2b6', mat: MAT.WOOD_DARK, roughness: 0.5 });
          sb.addQuad(bx + wx, wy, -3.28, 0.60, 0.82, {
            color: winLit ? '#c9883a' : '#354b62',
            mat: MAT.SHOP_WINDOW,
            emissive: winLit ? 0.90 : 0.20,
          });
          sb.addBox(bx + wx, wy, -3.26, 0.035, 0.84, 0.03, { color: '#2a2e34', mat: MAT.WOOD_DARK, roughness: 0.5 });
          sb.addBox(bx + wx, wy, -3.26, 0.62, 0.035, 0.03, { color: '#2a2e34', mat: MAT.WOOD_DARK, roughness: 0.5 });
        }
      }
    }
    // Stationary curb trees, benches, streetlamps, alley gap & destination marquee sign along the block!
    const svb = new MeshBuilder(320, 640);
    for (let s = 0; s < 8; s++) {
      sb.addBox(-7.8 + s * 2.25, 0.025, 3.65, 1.15, 0.02, 0.16, { color: '#e6b842', mat: MAT.MATTE, roughness: 0.65 });
    }
    // Crosswalk zebra stripes at the block seam (+8.6m) so each 18m block reads as a real city intersection
    for (let cw = -0.35; cw <= 5.85; cw += 0.92) {
      sb.addBox(8.65, 0.026, cw, 1.10, 0.02, 0.42, { color: '#e8e4da', mat: MAT.MATTE, roughness: 0.68 });
    }
    // Hanging destination shop blade sign above the central doorway so walkers have a visible landmark target!
    sb.addBox(0.95, 2.86, -3.12, 0.08, 0.08, 0.56, { color: '#242830', mat: MAT.METAL, roughness: 0.35, metallic: 0.8 });
    sb.addBeveledBox(0.95, 2.58, -2.92, 1.32, 0.44, 0.08, 0.02, { color: '#1b2028', mat: MAT.METAL, roughness: 0.35, metallic: 0.7 });
    sb.addQuad(0.95, 2.58, -2.875, 1.20, 0.36, {
      color: '#ffffff',
      mat: MAT.SIGNBOARD,
      emissive: lit ? 1.55 : 0.85,
    });
    addParkTree(sb, -5.4, 0.08, 0.82, 0.54, 1.7, opts.daylight);
    addParkTree(sb, 5.4, 0.08, 0.82, 0.56, 4.3, opts.daylight);
    addParkBench(sb, -1.8, 0.10, -2.55, 0.0);
    addStreetLamp(sb, svb, lights, -3.6, 0.08, 0.85, lit, false);
    addStreetLamp(sb, svb, lights, 3.6, 0.08, 0.85, lit, false);
    scrollMesh = sb.build();
    scrollVolumetricMesh = svb.build();

    if (lit) {
      lights.push({ pos: [-3.2, 3.2, 0.8], radius: 9.0, color: hexToRgb('#ffbe66'), intensity: 2.6 });
      lights.push({ pos: [3.2, 3.2, 0.8], radius: 9.0, color: hexToRgb('#ffbe66'), intensity: 2.6 });
      lights.push({ pos: [0.0, 1.6, -2.4], radius: 6.5, color: hexToRgb('#ffd082'), intensity: 1.5 });
    }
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
    mb.addBox(0, -0.05, -1.0, 48, 0.10, 28, { color: '#7a5244', mat: MAT.BRICK, roughness: 0.72 });
    // Centerpiece Sculpted 3-Tier Stone Fountain with Custom GLSL Animated Rippling Water!
    const stone = { color: '#b5afa4', mat: MAT.PLASTER, roughness: 0.62 };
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
    // Carved limestone basin coping rim + bronze finial spout atop fountain
    mb.addTorus(0, 0.48, -2.35, 1.54, 0.068, 28, 10, { color: '#c8c2b6', mat: MAT.MARBLE, roughness: 0.32 });
    mb.addLathe(0, 1.96, -2.35, [[0, 0], [0.09, 0], [0.065, 0.14], [0.08, 0.22], [0.035, 0.30], [0, 0.34]], 14, { color: '#5c7862', mat: MAT.METAL, roughness: 0.28, metallic: 0.85 });
    // Animated Rippling Fountain Water Surface!
    mb.addDisk(0, 0.40, -2.35, 1.42, 1.42, 28, { color: '#2b7899', mat: MAT.WATER, roughness: 0.05 });
    mb.addDisk(0, 1.16, -2.35, 0.76, 0.76, 20, { color: '#3890b5', mat: MAT.WATER, roughness: 0.05 });
    // Rising sparkling fountain water plume
    mb.addCylinder(0, 2.48, -2.35, 0.035, 0.12, 0.48, 12, { color: '#a8e4ff', mat: MAT.EMISSIVE, emissive: 0.85 });

    // Terraced Brick Planters with Swaying Ornamental Trees
    for (const px of [-3.95, 3.95]) {
      mb.addBeveledBox(px, 0.32, -2.05, 1.45, 0.64, 1.45, 0.03, { color: '#8c4936', mat: MAT.BRICK, roughness: 0.78 });
      addParkTree(mb, px, 0.58, -2.05, 0.68, px + 5.0, opts.daylight);
    }
    // Wrought-iron Plaza Benches + Vintage Globe Streetlamps
    addParkBench(mb, -2.85, 0, 0.25, 0.35);
    addParkBench(mb, 2.85, 0, 0.25, -0.35);
    const lit = opts.daylight < 0.55;
    addStreetLamp(mb, vb, lights, -3.45, 0, -0.65, lit, true);
    addStreetLamp(mb, vb, lights, 3.45, 0, -0.65, lit, true);

    // Distant Real-OSM Carolinas Facades framing the historic plaza!
    const plazaBldgs = realLoc?.neighborBuildings ?? [];
    const plazaPal = realLoc?.hub.palette?.length ? realLoc.hub.palette : ['#6b3e33', '#524b44', '#825544'];
    for (let b = -2; b <= 2; b++) {
      const idx = b + 2;
      const nb = plazaBldgs.length ? plazaBldgs[idx % plazaBldgs.length] : null;
      const bx = b * 4.2;
      const levels = nb?.levels ?? (2 + (Math.abs(b) % 2));
      const bh = clamp(2.8 + levels * 1.4, 4.4, 8.6);
      mb.addBeveledBox(bx, bh * 0.5, -8.5, 3.9, bh, 2.8, 0.05, {
        color: nb?.color || plazaPal[idx % plazaPal.length],
        mat: nb?.material ? osmMatTo3D(nb.material) : MAT.BRICK,
        roughness: 0.82,
      });
      addOsmRoof(mb, bx, bh, -8.5, 3.9, 2.8, nb?.roofShape);
      const floors = Math.min(4, Math.max(1, levels));
      for (let fl = 0; fl < floors; fl++) {
        const wy = 1.85 + fl * 1.55;
        if (wy > bh - 0.55) break;
        for (const wx of [-0.95, 0.95]) {
          mb.addQuad(bx + wx, wy, -7.08, 0.72, 1.02, {
            color: lit ? '#f2ba62' : '#6588ab',
            mat: MAT.SHOP_WINDOW,
            emissive: lit ? 0.90 : 0.25,
          });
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
    staticMesh: mb.build(),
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
  };
}
