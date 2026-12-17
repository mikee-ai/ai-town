/**
 * Bespoke Real-World Venue 3D Interior Cloner (`venueCloner.ts`)
 *
 * Reconstructs distinct, recognizable 3D architectural interiors for all 282 Carolinas
 * venues from their `VenueBlueprint` (`public/realview/blueprints.json`):
 *  - Authentic wall/floor/ceiling procedural materials (`SUBWAY_TILE`, `SHIPLAP`,
 *    `CONCRETE_POLISHED`, `PRESSED_TIN`, `HEX_TILE`, `TURF`, `BRICK`, `WOOD_FLOOR`)
 *  - Per-venue deterministic architectural dressing (`hash32(bp.key)`): accent walls
 *    from `accentWallMat`/`accentWallHex`, wainscoting, framed local art, potted plants,
 *    area rugs, festoon string lights, and 5 distinct signboard treatments
 *  - All 22 bespoke `VenueLayoutVariant` floorplans: cafes, alley bistros, noodle/ramen
 *    bars, taprooms with fermenters & barrel tables, whiskey lounges, island bars, fine
 *    linen dining, wood-fired hearths/bakeries, classic diners, concert halls, turf &
 *    iron gyms, grand hotel lobbies, apothecary clinics, civic halls, art galleries,
 *    creative studios, indie bookstores, artisan boutiques, and co-op markets.
 */

import type { CurtainState } from '../environment';
import { MAT, type MatId, type MatSpec, MeshBuilder } from './geometry';
import { clamp, hash32, hexToRgb, shiftHue, type Vec3 } from './math';
import type { BoxCollider2D, RoomBounds } from './physics';
import type { VenueBlueprint } from './realworld';
import type { EmitterAnchor, PointLight3D, SceneStation, SceneSurface } from './scenes';

export type ClonedVenueResult = {
  mainPos: Vec3;
  mainYaw: number;
  walkLaneZ: number;
  npcSlots: { pos: Vec3; yaw: number }[];
  stations: SceneStation[];
  colliders: BoxCollider2D[];
  surfaces?: SceneSurface[];
  roomBounds: RoomBounds;
  signIsNeon: boolean;
  signAccent: string;
};

function addVolCone(
  vb: MeshBuilder,
  x: number,
  topY: number,
  z: number,
  rTop: number,
  rBot: number,
  h: number,
  hex: string,
  alpha: number,
): void {
  vb.addCylinder(
    x,
    topY - h * 0.5,
    z,
    rBot,
    rTop,
    h,
    18,
    { color: hex, mat: MAT.EMISSIVE, emissive: alpha },
    undefined,
    false,
    false,
  );
}

function addBlueprintFixtureLight(
  mb: MeshBuilder,
  vb: MeshBuilder,
  lights: PointLight3D[],
  fixture: VenueBlueprint['interior']['lightingFixture'],
  x: number,
  y: number,
  z: number,
  ceilY: number,
  accentHex: string,
  kelvin: number,
  coneAlpha: number,
): void {
  const warm = kelvin <= 3300;
  const bulbHex = warm ? '#ffd480' : '#ebf3ff';
  const cordH = Math.max(0.12, ceilY - y);
  const darkMetal: MatSpec = { color: '#22262c', mat: MAT.METAL, roughness: 0.34, metallic: 0.78 };
  const brass: MatSpec = { color: '#cfa84e', mat: MAT.METAL, roughness: 0.2, metallic: 0.9 };

  if (fixture === 'neon_tube') {
    mb.addCylinder(
      x,
      ceilY - 0.18,
      z,
      0.022,
      0.022,
      1.55,
      8,
      {
        color: accentHex,
        mat: MAT.EMISSIVE,
        emissive: 1.95,
      },
      [0, 0, Math.PI * 0.5],
    );
  } else if (fixture === 'brass_globe') {
    mb.addCylinder(x, y + cordH * 0.5, z, 0.012, 0.012, cordH, 6, brass);
    mb.addEllipsoid(x, y - 0.06, z, 0.16, 0.16, 0.16, 14, 10, {
      color: bulbHex,
      mat: MAT.EMISSIVE,
      emissive: 1.85,
    });
  } else if (fixture === 'industrial_dome') {
    mb.addCylinder(x, y + cordH * 0.5, z, 0.016, 0.016, cordH, 6, darkMetal);
    mb.addLathe(
      x,
      y - 0.04,
      z,
      [
        [0.28, 0.0],
        [0.26, 0.05],
        [0.18, 0.16],
        [0.06, 0.24],
      ],
      16,
      darkMetal,
    );
    mb.addEllipsoid(x, y - 0.05, z, 0.08, 0.07, 0.08, 10, 8, {
      color: bulbHex,
      mat: MAT.EMISSIVE,
      emissive: 1.8,
    });
  } else if (fixture === 'chandelier') {
    mb.addCylinder(x, y + cordH * 0.5, z, 0.018, 0.018, cordH, 8, brass);
    mb.addTorus(x, y, z, 0.42, 0.022, 18, 6, brass);
    for (let g = 0; g < 5; g++) {
      const a = (g / 5) * Math.PI * 2;
      mb.addEllipsoid(
        x + Math.cos(a) * 0.42,
        y + 0.08,
        z + Math.sin(a) * 0.42,
        0.075,
        0.085,
        0.075,
        10,
        8,
        {
          color: '#ffe29c',
          mat: MAT.EMISSIVE,
          emissive: 1.9,
        },
      );
    }
  } else if (fixture === 'track_spot') {
    mb.addCylinder(x, ceilY - 0.16, z, 0.055, 0.068, 0.2, 10, darkMetal, [0.35, 0, 0]);
    mb.addDisk(
      x,
      ceilY - 0.26,
      z + 0.03,
      0.05,
      0.05,
      10,
      { color: bulbHex, mat: MAT.EMISSIVE, emissive: 2.0 },
      [Math.PI + 0.35, 0, 0],
    );
  } else {
    // Classic Edison cage pendant
    mb.addCylinder(x, y + cordH * 0.5, z, 0.011, 0.011, cordH, 6, darkMetal);
    mb.addCylinder(x, y + 0.06, z, 0.032, 0.032, 0.06, 10, brass);
    mb.addTorus(x, y - 0.04, z, 0.11, 0.008, 12, 5, darkMetal, [Math.PI * 0.5, 0, 0]);
    mb.addTorus(x, y - 0.04, z, 0.11, 0.008, 12, 5, darkMetal, [Math.PI * 0.5, Math.PI * 0.5, 0]);
    mb.addEllipsoid(x, y - 0.04, z, 0.055, 0.082, 0.055, 10, 8, {
      color: bulbHex,
      mat: MAT.EMISSIVE,
      emissive: 2.1,
    });
  }

  if (coneAlpha > 0.01) {
    addVolCone(vb, x, y - 0.08, z, 0.16, 1.35, Math.max(1.2, y - 0.15), bulbHex, coneAlpha);
  }
  if (lights.length < 8) {
    lights.push({
      pos: [x, y - 0.15, z],
      radius: 6.2,
      color: hexToRgb(fixture === 'neon_tube' ? accentHex : bulbHex),
      intensity: warm ? 2.25 : 1.75,
    });
  }
}

/* ------------------------------------------------------------------ */
/* Reusable architectural & realism prop builders                      */
/* ------------------------------------------------------------------ */

function addPottedPlant(mb: MeshBuilder, x: number, z: number, scale: number, seed: number): void {
  const potHex = ['#b86240', '#d8d2c6', '#2b323a', '#8c6848', '#3f626a', '#6d4c3d'][(seed >>> 0) % 6];
  const potMat: MatSpec = { color: potHex, mat: MAT.CERAMIC, roughness: 0.38 };
  const h = 0.44 * scale;
  const r = 0.2 * scale;
  const flare = 0.88 + ((seed >>> 4) % 3) * 0.07;
  mb.addLathe(
    x,
    0,
    z,
    [
      [r * 0.72, 0],
      [r * 0.92 * flare, h * 0.65],
      [r * flare, h * 0.92],
      [r * 1.05 * flare, h],
      [r * 0.88 * flare, h],
    ],
    12,
    potMat,
  );
  // Dark soil disk
  mb.addDisk(x, h * 0.92, z, r * 0.86 * flare, r * 0.86 * flare, 10, { color: '#2b2018', mat: MAT.MATTE, roughness: 0.95 });
  const leafHex = ['#2e5c36', '#3a6b3e', '#264d32', '#447240'][(seed >>> 2) % 4];
  const barkMat: MatSpec = { color: '#4e3824', mat: MAT.WOOD_DARK, roughness: 0.88 };
  if ((seed & 1) === 0) {
    // Multi-stemmed indoor Ficus / Olive botanical tree with furrowed bark & leaf-sprig crown
    const stemH = 0.56 * scale;
    mb.addLimb([x, h * 0.90, z], [x + 0.02 * scale, h + stemH, z], 0.026 * scale, 0.013 * scale, 6, barkMat, false);
    const forks = 2 + ((seed >>> 6) % 2);
    for (let lb = 0; lb < forks; lb++) {
      const a = (lb / forks) * Math.PI * 2 + (seed % 7) * 0.4;
      const ex = x + Math.cos(a) * 0.16 * scale;
      const ey = h + stemH * (0.68 + lb * 0.12);
      const ez = z + Math.sin(a) * 0.16 * scale;
      mb.addLimb([x, h + stemH * 0.36, z], [ex, ey, ez], 0.016 * scale, 0.008 * scale, 5, barkMat, false);
      mb.addBotanicalCanopy(
        ex,
        ey + 0.06 * scale,
        ez,
        0.21 * scale,
        0.18 * scale,
        0.21 * scale,
        seed + 7 + lb * 5,
        { color: shiftHue(leafHex, (lb + 1) * 4, 1.04, 1.06), roughness: 0.60 },
        0.12,
        9,
      );
    }
    mb.addBotanicalCanopy(
      x,
      h + stemH * 1.04,
      z,
      0.32 * scale,
      0.28 * scale,
      0.32 * scale,
      seed,
      { color: leafHex, roughness: 0.62 },
      0.14,
      14,
    );
  } else {
    // Lush multi-stemmed indoor botanical shrub / parlor fern
    mb.addBotanicalShrub(
      x,
      h * 0.92,
      z,
      0.34 * scale,
      0.56 * scale,
      seed,
      { color: leafHex, roughness: 0.60 },
      0.12,
    );
  }
}

function addVenueChair3D(
  mb: MeshBuilder,
  x: number,
  z: number,
  yaw: number,
  seatSpec: MatSpec,
  frameSpec: MatSpec,
): void {
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  const pt = (lx: number, ly: number, lz: number): Vec3 => [x + lx * cy + lz * sy, ly, z - lx * sy + lz * cy];
  mb.addBeveledBox(x, 0.46, z, 0.45, 0.06, 0.44, 0.015, seatSpec, [0, yaw, 0]);
  for (const [lx, lz] of [[-0.18, -0.17], [0.18, -0.17], [-0.18, 0.17], [0.18, 0.17]] as [number, number][]) {
    const p = pt(lx, 0.225, lz);
    mb.addCylinder(p[0], p[1], p[2], 0.016, 0.022, 0.45, 6, frameSpec);
  }
  // H-pattern cross-stretchers + front foot rung
  const sL = pt(-0.18, 0.155, 0);
  const sR = pt(0.18, 0.155, 0);
  const sC = pt(0, 0.155, 0);
  const sF = pt(0, 0.175, 0.17);
  mb.addBox(sL[0], sL[1], sL[2], 0.020, 0.020, 0.34, frameSpec, [0, yaw, 0]);
  mb.addBox(sR[0], sR[1], sR[2], 0.020, 0.020, 0.34, frameSpec, [0, yaw, 0]);
  mb.addBox(sC[0], sC[1], sC[2], 0.35, 0.018, 0.018, frameSpec, [0, yaw, 0]);
  mb.addBox(sF[0], sF[1], sF[2], 0.35, 0.018, 0.018, frameSpec, [0, yaw, 0]);
  // Backrest uprights + contoured crest rail
  for (const lx of [-0.18, 0.18]) {
    const bp = pt(lx, 0.66, -0.19);
    mb.addCylinder(bp[0], bp[1], bp[2], 0.018, 0.016, 0.40, 6, frameSpec);
  }
  const back = pt(0, 0.77, -0.19);
  mb.addBeveledBox(back[0], back[1], back[2], 0.44, 0.22, 0.045, 0.014, seatSpec, [0, yaw, 0]);
}

function addVenueTableCaddy3D(
  mb: MeshBuilder,
  x: number,
  y: number,
  z: number,
  accentHex: string,
  includeMenu = true,
): void {
  const caddyWood: MatSpec = { color: '#4f3522', mat: MAT.WOOD_DARK, roughness: 0.42 };
  const capMetal: MatSpec = { color: '#cfd6de', mat: MAT.METAL, roughness: 0.20, metallic: 0.88 };
  mb.addBox(x, y + 0.012, z, 0.12, 0.024, 0.086, caddyWood);
  mb.addBox(x - 0.026, y + 0.036, z, 0.050, 0.034, 0.064, { color: accentHex, mat: MAT.FABRIC, roughness: 0.86 });
  for (const sz of [-0.018, 0.018]) {
    mb.addCylinder(x + 0.030, y + 0.040, z + sz, 0.011, 0.010, 0.038, 8, {
      color: sz < 0 ? '#f2efe8' : '#5a4e44',
      mat: MAT.GLASS_BOTTLE,
      roughness: 0.12,
    });
    mb.addCylinder(x + 0.030, y + 0.063, z + sz, 0.010, 0.009, 0.010, 8, capMetal);
  }
  if (includeMenu) {
    mb.addBox(x - 0.006, y + 0.072, z - 0.026, 0.080, 0.096, 0.012, {
      color: '#efe9dc',
      mat: MAT.MATTE,
      roughness: 0.72,
    }, [-0.14, 0.10, 0]);
  }
}

function addFramedArt(
  mb: MeshBuilder,
  x: number,
  y: number,
  z: number,
  w: number,
  h: number,
  yaw: number,
  frameHex: string,
  tintHex: string,
  animSeed = 0,
  metallicFrame = false,
): void {
  mb.addBeveledBox(
    x,
    y,
    z,
    w + 0.08,
    h + 0.08,
    0.04,
    0.012,
    metallicFrame
      ? { color: frameHex, mat: MAT.METAL, roughness: 0.26, metallic: 0.85 }
      : { color: frameHex, mat: MAT.WOOD_DARK, roughness: 0.42 },
    [0, yaw, 0],
  );
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  mb.addQuad(
    x + sy * 0.024,
    y,
    z + cy * 0.024,
    w,
    h,
    { color: tintHex, mat: MAT.ART_CANVAS, roughness: 0.68, anim: animSeed },
    [0, yaw, 0],
  );
}

function addAreaRug(
  mb: MeshBuilder,
  x: number,
  z: number,
  w: number,
  d: number,
  colorHex: string,
): void {
  mb.addBeveledBox(x, 0.01, z, w, 0.018, d, 0.006, {
    color: colorHex,
    mat: MAT.RUG,
    roughness: 0.92,
  });
}

function addStringLights(
  mb: MeshBuilder,
  p0: Vec3,
  p1: Vec3,
  sag: number,
  bulbCount: number,
  bulbHex = '#ffd88a',
): void {
  mb.addCatenary(p0, p1, sag, 0.008, 12, { color: '#1e2228', mat: MAT.METAL, roughness: 0.5 });
  for (let i = 1; i <= bulbCount; i++) {
    const t = i / (bulbCount + 1);
    const bx = p0[0] + (p1[0] - p0[0]) * t;
    const bz = p0[2] + (p1[2] - p0[2]) * t;
    const by = p0[1] + (p1[1] - p0[1]) * t - 4 * sag * t * (1 - t) - 0.045;
    mb.addEllipsoid(bx, by, bz, 0.032, 0.042, 0.032, 8, 6, {
      color: bulbHex,
      mat: MAT.EMISSIVE,
      emissive: 1.75,
    });
  }
}

function addDinerBooth(
  mb: MeshBuilder,
  cx: number,
  cz: number,
  vinylHex: string,
  tableHex = '#e6dfd3',
): void {
  const upholstery: MatSpec = { color: vinylHex, mat: MAT.FABRIC, roughness: 0.62 };
  const woodBase: MatSpec = { color: '#3b281c', mat: MAT.WOOD_DARK, roughness: 0.48 };
  for (const dir of [-1, 1] as const) {
    const bz = cz + dir * 0.66;
    mb.addBox(cx, 0.22, bz, 1.52, 0.44, 0.52, woodBase);
    mb.addBeveledBox(cx, 0.47, bz - dir * 0.02, 1.54, 0.1, 0.54, 0.03, upholstery);
    mb.addBeveledBox(cx, 0.78, bz + dir * 0.2, 1.54, 0.58, 0.14, 0.03, upholstery);
  }
  mb.addCylinder(cx, 0.37, cz, 0.05, 0.05, 0.74, 10, {
    color: '#bcc4cc',
    mat: MAT.METAL,
    roughness: 0.2,
    metallic: 0.9,
  });
  mb.addBeveledBox(cx, 0.75, cz, 1.38, 0.055, 0.68, 0.018, {
    color: tableHex,
    mat: MAT.MARBLE,
    roughness: 0.18,
  });
  addVenueTableCaddy3D(mb, cx + 0.36, 0.778, cz, vinylHex, true);
}

function addMenuBoard3D(
  mb: MeshBuilder,
  x: number,
  y: number,
  z: number,
  w: number,
  h: number,
  frameHex: string,
  yaw = 0,
): void {
  mb.addBeveledBox(
    x,
    y,
    z,
    w + 0.12,
    h + 0.12,
    0.06,
    0.018,
    { color: frameHex, mat: MAT.WOOD_DARK, roughness: 0.45 },
    [0, yaw, 0],
  );
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  mb.addQuad(
    x + sy * 0.034,
    y,
    z + cy * 0.034,
    w,
    h,
    { color: '#ffffff', mat: MAT.MENU_BOARD, roughness: 0.72 },
    [0, yaw, 0],
  );
}

function addBrandedWelcomeMat(mb: MeshBuilder, x: number, z: number, primaryHex: string): void {
  mb.addBeveledBox(x, 0.012, z, 1.55, 0.022, 0.92, 0.008, {
    color: shiftHue(primaryHex, 0, 0.55, 0.42),
    mat: MAT.FABRIC,
    roughness: 0.92,
  });
  mb.addQuad(
    x,
    0.025,
    z,
    0.92,
    0.46,
    { color: '#ffffff', mat: MAT.LOGO_DECAL, roughness: 0.7 },
    [-Math.PI * 0.5, 0, 0],
  );
}

function addWallBottleShelf(
  mb: MeshBuilder,
  cx: number,
  y: number,
  z: number,
  w: number,
  count: number,
  shelfSpec: MatSpec,
  seed: number,
): void {
  mb.addBeveledBox(cx, y, z, w, 0.04, 0.24, 0.01, shelfSpec);
  const bottleColors = ['#8c4324', '#2c5c3e', '#b88836', '#6b2832', '#3a6278', '#d4a84e'];
  const step = (w - 0.2) / Math.max(1, count - 1);
  for (let i = 0; i < count; i++) {
    const bx = cx - (w - 0.2) * 0.5 + i * step;
    const bh = 0.22 + ((seed + i * 5) % 3) * 0.04;
    mb.addCylinder(bx, y + 0.02 + bh * 0.5, z, 0.036, 0.024, bh, 8, {
      color: bottleColors[(seed + i) % bottleColors.length],
      mat: MAT.GLASS_BOTTLE,
      roughness: 0.14,
    });
  }
}

/**
 * Builds bespoke, blueprint-faithful 3D room shell, ceiling, windows, 2.5D depth bay,
 * branded signage/menus/mats, and modular layout fixtures for a real Carolinas venue.
 */
export function buildClonedVenueInterior3D(
  mb: MeshBuilder,
  vb: MeshBuilder,
  lights: PointLight3D[],
  emitters: EmitterAnchor[],
  bp: VenueBlueprint,
  opts: { daylight: number; residentIdx: number; curtainState?: CurtainState },
): ClonedVenueResult | null {
  const { brand, interior } = bp;
  const kind = bp.kind;
  // Delegate churches, parks, streets, attractions, and residential homes to specialized shells
  if (kind === 'church' || kind === 'park' || kind === 'street' || kind === 'attraction' || kind === 'home') {
    return null;
  }

  const keyStr = bp.key || `${bp.hubSlug}:${bp.placeId}`;
  let keyHash = 2166136261;
  for (let i = 0; i < keyStr.length; i++) {
    keyHash ^= keyStr.charCodeAt(i);
    keyHash = Math.imul(keyHash, 16777619);
  }
  const seed = hash32(keyHash >>> 0);
  const h1 = hash32(seed ^ 0x9e3779b9);
  const h2 = hash32(seed ^ 0x85ebca6b);
  const h3 = hash32(seed ^ 0xc2b2ae35);
  const cState: CurtainState = opts.curtainState ?? 'open';
  const roomW = clamp(interior.roomWidthM || 10.6, 9.2, 12.6);
  const wallH = clamp(interior.ceilingHeightM || 3.9, 3.6, 4.6);
  const backZ = -3.05;
  const sideD = 5.4;
  const sideCz = backZ + sideD * 0.5 - 0.16;

  const wallMat = (interior.wallMat ?? MAT.BRICK) as MatId;
  const accentWallMat = (interior.accentWallMat ?? wallMat) as MatId;
  const floorMat = (interior.floorMat ?? MAT.WOOD_FLOOR) as MatId;
  const wallSpec: MatSpec = { color: interior.wallHex || '#2c231e', mat: wallMat, roughness: 0.76 };
  const accentWallSpec: MatSpec = {
    color: interior.accentWallHex || interior.wallHex || '#3a2b24',
    mat: accentWallMat,
    roughness: 0.72,
  };
  // CL3: Per-place subtle trim hue/luminance & sheen micro-variation keyed from bp.key
  const trimHexVaried = shiftHue(
    interior.trimHex || '#3b2a1e',
    ((h1 % 11) - 5) * 2.2,
    0.95 + (h1 % 5) * 0.025,
    0.92 + ((h1 >>> 3) % 5) * 0.04,
  );
  const trimSpec: MatSpec = {
    color: trimHexVaried,
    mat: MAT.WOOD_DARK,
    roughness: 0.39 + ((h1 >>> 6) % 4) * 0.03,
  };
  const signIsNeon = brand.signStyle === 'exposed_neon';
  const signAccent = brand.primaryHex || '#d8ff3e';
  const coneAlpha = opts.daylight < 0.55 ? 0.105 : 0.045;

  // Deterministic per-venue accent wall placement (left wall, right wall, or wainscoting)
  const accentMode = seed % 3;
  const leftWallSpec = accentMode === 0 ? accentWallSpec : wallSpec;
  const rightWallSpec = accentMode === 1 ? accentWallSpec : wallSpec;

  // 1. Bespoke Floor Slab + Warm Sunlit Floor Bounce near Windows & Foreground Threshold
  const floorHexVal = interior.floorHex || '#59402c';
  const floorRough = floorMat === MAT.MARBLE || floorMat === MAT.CONCRETE_POLISHED ? 0.22 : 0.44;
  mb.addBox(0, -0.1, 0.2, roomW + 0.6, 0.2, sideD + 0.9, {
    color: floorHexVal,
    mat: floorMat,
    roughness: floorRough,
  });

  // 2. Back Wall with Window Portal AND/OR 2.5D Real Interior Depth-Bay Archway
  const isConcertHall = interior.layoutVariant === 'concert_stage_hall';
  const hasIntDepth = Boolean(interior.interiorRgbdPath) && !isConcertHall;
  const centerOpenW = hasIntDepth ? 3.5 : 3.1;
  const openBot = hasIntDepth ? 0.02 : 1.12;
  const openTop = 2.86;
  const sideSlabW = (roomW - centerOpenW) * 0.5;

  mb.addBox(-centerOpenW * 0.5 - sideSlabW * 0.5, wallH * 0.5, backZ - 0.16, sideSlabW, wallH, 0.32, wallSpec);
  mb.addBox(centerOpenW * 0.5 + sideSlabW * 0.5, wallH * 0.5, backZ - 0.16, sideSlabW, wallH, 0.32, wallSpec);
  mb.addBox(0, openTop + (wallH - openTop) * 0.5, backZ - 0.16, centerOpenW, wallH - openTop, 0.32, wallSpec);

  // Back-wall wainscoting + chair rail when accentMode === 2
  if (accentMode === 2 && !isConcertHall) {
    mb.addBox(-centerOpenW * 0.5 - sideSlabW * 0.5, 0.52, backZ + 0.01, sideSlabW - 0.04, 1.04, 0.04, accentWallSpec);
    mb.addBox(centerOpenW * 0.5 + sideSlabW * 0.5, 0.52, backZ + 0.01, sideSlabW - 0.04, 1.04, 0.04, accentWallSpec);
    mb.addBox(-centerOpenW * 0.5 - sideSlabW * 0.5, 1.06, backZ + 0.03, sideSlabW, 0.055, 0.07, trimSpec);
    mb.addBox(centerOpenW * 0.5 + sideSlabW * 0.5, 1.06, backZ + 0.03, sideSlabW, 0.055, 0.07, trimSpec);
  }

  if (isConcertHall) {
    // Solid acoustic stage back wall behind the velvet backdrop curtain (never an office hallway or street window!)
    mb.addBox(0, openTop * 0.5, backZ - 0.16, centerOpenW, openTop, 0.32, {
      color: '#14131a',
      mat: MAT.BRICK,
      roughness: 0.88,
    });
  } else if (hasIntDepth) {
    mb.addBeveledBox(-centerOpenW * 0.5 + 0.08, openTop * 0.5, backZ - 0.04, 0.18, openTop, 0.36, 0.02, trimSpec);
    mb.addBeveledBox(centerOpenW * 0.5 - 0.08, openTop * 0.5, backZ - 0.04, 0.18, openTop, 0.36, 0.02, trimSpec);
    mb.addBeveledBox(0, openTop + 0.04, backZ, centerOpenW + 0.22, 0.14, 0.38, 0.025, trimSpec);
    mb.addQuad(0, openTop * 0.5, backZ - 0.28, centerOpenW - 0.18, openTop - 0.06, {
      color: '#ffffff',
      mat: MAT.DEPTH_BAY,
      roughness: 0.5,
    });
    // Side-wall real street window on right wall for natural daylight
    mb.addBeveledBox(roomW * 0.5 - 0.22, 1.95, -0.55, 0.12, 1.56, 2.25, 0.02, trimSpec);
    mb.addQuad(
      roomW * 0.5 - 0.29,
      1.95,
      -0.55,
      2.08,
      1.38,
      {
        color: '#ffffff',
        mat: MAT.WINDOW_PORTAL,
        roughness: 0.08,
      },
      [0, -Math.PI * 0.5, 0],
    );
  } else {
    mb.addBox(0, openBot * 0.5, backZ - 0.16, centerOpenW, openBot, 0.32, wallSpec);
    const winH = openTop - openBot;
    const winCy = (openBot + openTop) * 0.5;
    mb.addBeveledBox(0, openBot - 0.02, backZ + 0.04, centerOpenW + 0.24, 0.09, 0.28, 0.02, trimSpec);
    mb.addBeveledBox(0, openTop + 0.04, backZ + 0.02, centerOpenW + 0.24, 0.09, 0.16, 0.02, trimSpec);
    mb.addQuad(0, winCy, backZ - 0.22, centerOpenW - 0.1, winH - 0.08, {
      color: '#ffffff',
      mat: MAT.WINDOW_PORTAL,
      roughness: 0.08,
    });
    if (interior.windowStyle === 'steel_grid') {
      const steel: MatSpec = { color: '#1f242b', mat: MAT.METAL, roughness: 0.36, metallic: 0.75 };
      for (const mx of [-0.75, 0, 0.75]) mb.addBox(mx, winCy, backZ - 0.17, 0.04, winH, 0.06, steel);
      for (const my of [openBot + winH * 0.33, openBot + winH * 0.66]) {
        mb.addBox(0, my, backZ - 0.17, centerOpenW, 0.04, 0.06, steel);
      }
    } else if (interior.windowStyle === 'historic_arch') {
      mb.addArch(0, openTop - 0.55, backZ - 0.12, centerOpenW * 0.44, centerOpenW * 0.52, 0.18, 16, trimSpec);
    }

    // EN2: Draped curtains on back window when closed, ajar, or fine_linen layout
    if (cState !== 'open' || interior.layoutVariant === 'fine_linen') {
      const rodSpec: MatSpec = { color: '#c8a24a', mat: MAT.METAL, roughness: 0.24, metallic: 0.88 };
      const rodY = openTop + 0.08;
      const rodZ = backZ + 0.11;
      mb.addCylinder(0, rodY, rodZ, 0.016, 0.016, centerOpenW + 0.85, 10, rodSpec, [0, 0, Math.PI * 0.5]);
      const curtainSpec: MatSpec = {
        color: shiftHue(signAccent, 0, 0.55, 0.44),
        mat: MAT.FABRIC,
        roughness: 0.85,
      };
      if (cState === 'closed') {
        mb.addDrapedCurtain(-0.92, rodY - 0.02, rodZ - 0.01, 1.98, 1.92, 7, 0.04, curtainSpec);
        mb.addDrapedCurtain(0.92, rodY - 0.02, rodZ - 0.002, 1.98, 1.92, 7, 0.04, curtainSpec);
      } else if (cState === 'ajar') {
        // ~15% center slit across 3.1m window
        mb.addDrapedCurtain(-1.02, rodY - 0.02, rodZ - 0.01, 1.66, 1.92, 6, 0.045, curtainSpec);
        mb.addDrapedCurtain(1.02, rodY - 0.02, rodZ - 0.01, 1.66, 1.92, 6, 0.045, curtainSpec);
      } else {
        mb.addDrapedCurtain(-1.62, rodY - 0.02, backZ + 0.08, 0.68, 1.85, 4, 0.08, curtainSpec);
        mb.addDrapedCurtain(1.62, rodY - 0.02, backZ + 0.08, 0.68, 1.85, 4, 0.08, curtainSpec);
      }
    }
  }

  // 3. Left, Right & Back Stepped Architectural Baseboards + Shoe Molding + Crown Molding
  const shoeSpec: MatSpec = { color: shiftHue(trimHexVaried, 0, 1.0, 0.84), mat: MAT.WOOD_DARK, roughness: 0.36 };
  mb.addBox(-roomW * 0.5 + 0.12, wallH * 0.5, sideCz, 0.24, wallH, sideD, leftWallSpec);
  mb.addBox(roomW * 0.5 - 0.12, wallH * 0.5, sideCz, 0.24, wallH, sideD, rightWallSpec);
  mb.addBox(-roomW * 0.5 + 0.26, 0.1, sideCz, 0.06, 0.2, sideD, trimSpec);
  mb.addBox(roomW * 0.5 - 0.26, 0.1, sideCz, 0.06, 0.2, sideD, trimSpec);
  mb.addBox(-roomW * 0.5 + 0.298, 0.018, sideCz, 0.032, 0.036, sideD, shoeSpec);
  mb.addBox(roomW * 0.5 - 0.298, 0.018, sideCz, 0.032, 0.036, sideD, shoeSpec);
  mb.addBox(-centerOpenW * 0.5 - sideSlabW * 0.5, 0.1, backZ + 0.03, sideSlabW, 0.2, 0.06, trimSpec);
  mb.addBox(centerOpenW * 0.5 + sideSlabW * 0.5, 0.1, backZ + 0.03, sideSlabW, 0.2, 0.06, trimSpec);
  if (!hasIntDepth) {
    mb.addBox(0, 0.1, backZ + 0.03, centerOpenW, 0.2, 0.06, trimSpec);
    mb.addBox(0, 0.018, backZ + 0.068, roomW - 0.4, 0.036, 0.032, shoeSpec);
  }
  mb.addBox(-roomW * 0.5 + 0.27, wallH - 0.07, sideCz, 0.08, 0.12, sideD, trimSpec);
  mb.addBox(roomW * 0.5 - 0.27, wallH - 0.07, sideCz, 0.08, 0.12, sideD, trimSpec);

  // 4. Deterministic bp.key-Seeded Overhead Ceiling Architecture + Recessed Warm Downlight Cans (all strictly at y > 3.25 — zero colliders!)
  mb.addBox(0, wallH + 0.1, sideCz, roomW + 0.2, 0.2, sideD + 0.3, {
    color: interior.ceilingHex || '#1a1c22',
    mat: interior.ceilingStyle === 'pressed_tin' ? MAT.PRESSED_TIN : MAT.PLASTER,
    roughness: interior.ceilingStyle === 'pressed_tin' ? 0.36 : 0.88,
  });
  const canBaffle: MatSpec = { color: '#24282f', mat: MAT.METAL, roughness: 0.34, metallic: 0.80 };
  const canGlow: MatSpec = { color: '#ffe0a2', mat: MAT.EMISSIVE, emissive: 1.32 };
  for (const [cxCan, czCan] of [[-3.15, -1.75], [3.15, -1.75], [-3.15, 0.72], [3.15, 0.72]] as [number, number][]) {
    mb.addTorus(cxCan, wallH - 0.012, czCan, 0.084, 0.015, 10, 4, canBaffle);
    mb.addDisk(cxCan, wallH - 0.016, czCan, 0.072, 0.072, 10, canGlow, [Math.PI, 0, 0]);
  }
  const ceilSafeBaseY = Math.max(3.30, wallH - 0.34);
  const ceilVariant =
    interior.ceilingStyle === 'exposed_duct'
      ? 0
      : interior.ceilingStyle === 'acoustic'
        ? 2
        : interior.ceilingStyle === 'coffered' || interior.ceilingStyle === 'pressed_tin'
          ? 3
          : 1; // 'timber_beams'
  if (ceilVariant === 0) {
    // Industrial Spiral Ductwork + Branch Diffusers + Aimed Low-Voltage Track Spot Rails (y > 3.25)
    const galv: MatSpec = { color: '#8f98a2', mat: MAT.METAL, roughness: 0.26, metallic: 0.88 };
    const matteSteel: MatSpec = { color: '#20252c', mat: MAT.METAL, roughness: 0.38, metallic: 0.76 };
    const ductX = (seed & 1) === 0 ? -2.55 : 2.55;
    const ductY = Math.max(3.36, wallH - 0.26);
    mb.addCylinder(ductX, ductY, sideCz, 0.19, 0.19, sideD - 0.35, 10, galv, [Math.PI * 0.5, 0, 0], false, false);
    for (const ringZ of [-1.85, -0.35, 1.15]) {
      mb.addTorus(ductX, ductY, ringZ, 0.196, 0.012, 10, 4, galv, [Math.PI * 0.5, 0, 0]);
      mb.addCylinder(ductX, (wallH + ductY) * 0.5, ringZ, 0.008, 0.008, wallH - ductY, 6, matteSteel, undefined, false, false);
    }
    // Cross branch diffuser duct + steel structural purlins
    mb.addCylinder(ductX * 0.35, ductY + 0.02, -0.55, 0.11, 0.11, 2.6, 8, galv, [0, 0, Math.PI * 0.5]);
    for (const sx of [-3.2, 0, 3.2]) {
      mb.addBox(sx, wallH - 0.08, sideCz, 0.12, 0.14, sideD, matteSteel);
    }
    // Suspended track-spot lighting bar with aimed cans
    const trackX = -ductX * 0.72;
    mb.addBox(trackX, ceilSafeBaseY + 0.08, sideCz, 0.045, 0.04, sideD - 0.8, matteSteel);
    for (const tz of [-1.65, -0.35, 0.95]) {
      mb.addCylinder(trackX, ceilSafeBaseY, tz, 0.042, 0.052, 0.14, 8, matteSteel, [0.32, tz > 0 ? -0.3 : 0.3, 0]);
      mb.addDisk(trackX, ceilSafeBaseY - 0.065, tz + 0.02, 0.038, 0.038, 8, {
        color: '#ffe4a8',
        mat: MAT.EMISSIVE,
        emissive: 1.55,
      }, [Math.PI + 0.32, 0, 0]);
    }
  } else if (ceilVariant === 1) {
    // Historic Carolina Heavy-Timber King-Post Trusses + Forged Iron Gusset Plates (y > 3.25)
    const ironGusset: MatSpec = { color: '#1e2228', mat: MAT.METAL, roughness: 0.42, metallic: 0.78 };
    const chordY = Math.max(3.38, wallH - 0.22);
    const trussCount = 3 + (h1 % 2);
    for (let t = 0; t < trussCount; t++) {
      const tz = -2.15 + (t / Math.max(1, trussCount - 1)) * 3.55;
      mb.addBox(0, chordY, tz, roomW - 0.42, 0.13, 0.15, trimSpec);
      mb.addBox(0, (wallH + chordY) * 0.5, tz, 0.14, wallH - chordY + 0.06, 0.14, trimSpec);
      mb.addBox(0, chordY + 0.02, tz, 0.26, 0.16, 0.17, ironGusset);
      mb.addLimb([-1.85, chordY + 0.02, tz], [0, wallH - 0.04, tz], 0.048, 0.044, 6, trimSpec, false);
      mb.addLimb([1.85, chordY + 0.02, tz], [0, wallH - 0.04, tz], 0.048, 0.044, 6, trimSpec, false);
    }
    for (const bx of [-3.4, 3.4]) {
      mb.addBox(bx, wallH - 0.07, sideCz, 0.14, 0.14, sideD, trimSpec);
    }
  } else if (ceilVariant === 2) {
    // Suspended Fluted Acoustic Wood Slats Cloud + Recessed Linear Accent Glow (y > 3.25)
    const slatSpec: MatSpec = { color: shiftHue(trimHexVaried, 6, 1.05, 1.24), mat: MAT.WOOD_DARK, roughness: 0.38 };
    const slatY = Math.max(3.36, wallH - 0.22);
    const slatCount = 8 + (h2 % 4);
    const cloudW = roomW * 0.74;
    for (let s = 0; s < slatCount; s++) {
      const sx = -cloudW * 0.5 + (s / (slatCount - 1)) * cloudW;
      mb.addBox(sx, slatY, sideCz, 0.055, 0.14, sideD - 0.7, slatSpec);
    }
    for (const lx of [-cloudW * 0.24, cloudW * 0.24]) {
      mb.addBox(lx, slatY + 0.03, sideCz, 0.035, 0.03, sideD - 1.1, {
        color: '#ffe2a6',
        mat: MAT.EMISSIVE,
        emissive: 1.25,
      });
    }
  } else {
    // Ornate Coffered / Pressed-Tin Ceiling Beams + Sculpted Brass/Plaster Ceiling Rose Medallions (y > 3.25)
    const medSpec: MatSpec =
      interior.ceilingStyle === 'pressed_tin'
        ? { color: '#cfa84e', mat: MAT.METAL, roughness: 0.28, metallic: 0.82 }
        : { color: shiftHue(interior.ceilingHex || '#2a2d35', 0, 0.85, 1.35), mat: MAT.PLASTER, roughness: 0.65 };
    for (let bx = -3.6; bx <= 3.65; bx += 2.4) {
      mb.addBox(bx, wallH - 0.08, sideCz, 0.16, 0.16, sideD, trimSpec);
    }
    for (const bz of [-2.0, -0.35, 1.3]) {
      mb.addBox(0, wallH - 0.08, bz, roomW - 0.4, 0.14, 0.14, trimSpec);
    }
    for (const mx of [-2.25, 2.25]) {
      mb.addDisk(mx, wallH - 0.015, -0.45, 0.38, 0.38, 12, medSpec, [Math.PI, 0, 0]);
      mb.addTorus(mx, wallH - 0.025, -0.45, 0.34, 0.022, 12, 4, medSpec);
    }
  }

  // 5. Real Business Signboard with style-specific architectural treatment
  const sy = wallH - 0.46;
  const sz = backZ + 0.11;
  const sw = 3.05;
  const sh = 0.52;
  const signBackSpec: MatSpec =
    brand.signStyle === 'gilt_wood'
      ? { color: '#3b2416', mat: MAT.WOOD_DARK, roughness: 0.36 }
      : brand.signStyle === 'industrial_stencil'
        ? { color: '#24282e', mat: MAT.METAL, roughness: 0.48, metallic: 0.72 }
        : {
            color: signIsNeon ? '#201126' : '#151920',
            mat: MAT.METAL,
            roughness: 0.32,
            metallic: 0.55,
          };
  mb.addBeveledBox(0, sy, sz - 0.04, sw + 0.14, sh + 0.12, 0.09, 0.02, signBackSpec);
  if (brand.signStyle === 'gilt_wood') {
    const brass: MatSpec = { color: '#d4af52', mat: MAT.METAL, roughness: 0.2, metallic: 0.92 };
    mb.addCylinder(0, sy + sh * 0.5 + 0.11, sz + 0.12, 0.014, 0.014, sw * 0.72, 8, brass, [0, 0, Math.PI * 0.5]);
    for (const cx of [-sw * 0.48, sw * 0.48]) {
      for (const cy of [-sh * 0.44, sh * 0.44]) {
        mb.addEllipsoid(cx, sy + cy, sz + 0.02, 0.024, 0.024, 0.018, 8, 6, brass);
      }
    }
  } else if (brand.signStyle === 'awning_script') {
    mb.addBeveledBox(
      0,
      sy + sh * 0.5 + 0.14,
      sz + 0.16,
      sw + 0.24,
      0.16,
      0.34,
      0.02,
      { color: signAccent, mat: MAT.FABRIC, roughness: 0.82 },
      [0.25, 0, 0],
    );
  } else {
    const borderTube: MatSpec = { color: signAccent, mat: MAT.EMISSIVE, emissive: signIsNeon ? 1.85 : 1.2 };
    mb.addCylinder(0, sy + sh * 0.5 + 0.025, sz + 0.015, 0.015, 0.015, sw + 0.06, 8, borderTube, [0, 0, Math.PI * 0.5]);
    mb.addCylinder(0, sy - sh * 0.5 - 0.025, sz + 0.015, 0.015, 0.015, sw + 0.06, 8, borderTube, [0, 0, Math.PI * 0.5]);
  }
  mb.addQuad(0, sy, sz + 0.018, sw, sh, {
    color: '#ffffff',
    mat: MAT.SIGNBOARD,
    emissive: signIsNeon ? 1.22 : 1.06,
  });

  // Branded entrance floor mat in foreground
  addBrandedWelcomeMat(mb, 0.0, 1.52, signAccent);

  // 6. Bespoke Layout Variants, Furniture Colliders & Interactive Stations
  const lv = interior.layoutVariant;
  let stations: SceneStation[] = [];
  const colliders: BoxCollider2D[] = [];
  const surfaces: SceneSurface[] = [];
  const addCol = (cx: number, cz: number, w: number, d: number, tag?: string) => {
    colliders.push({ minX: cx - w * 0.5, maxX: cx + w * 0.5, minZ: cz - d * 0.5, maxZ: cz + d * 0.5, tag });
  };
  const roomBounds: RoomBounds = {
    minX: -roomW * 0.5 + 0.25,
    maxX: roomW * 0.5 - 0.25,
    minZ: backZ + 0.22,
    maxZ: 2.45,
    maxY: wallH,
  };
  let mainPos: Vec3 = [0.1, 0, 0.62];
  let mainYaw = 0.12;
  let walkLaneZ = 0.78;
  const npcSlots: { pos: Vec3; yaw: number }[] = [
    { pos: [-1.85, 0, 0.55], yaw: 0.52 },
    { pos: [1.65, 0, 0.62], yaw: -0.48 },
    { pos: [-3.25, 0, 0.82], yaw: 0.68 },
    { pos: [3.35, 0, 0.78], yaw: -0.68 },
    { pos: [0.65, 0, -0.75], yaw: -0.25 },
  ];

  const counterWood: MatSpec = { color: interior.trimHex || '#4c3322', mat: MAT.WOOD_DARK, roughness: 0.38 };
  const counterTop: MatSpec = { color: brand.secondaryHex || '#ded7cb', mat: MAT.MARBLE, roughness: 0.16 };
  const darkMetal: MatSpec = { color: '#262a30', mat: MAT.METAL, roughness: 0.34, metallic: 0.82 };
  const brassMat: MatSpec = { color: '#cfa84e', mat: MAT.METAL, roughness: 0.18, metallic: 0.92 };

  if (
    lv === 'counter_left_bistro' ||
    lv === 'counter_back_booths' ||
    lv === 'alley_brick_narrow' ||
    (kind === 'cafe' && lv !== 'island_bar')
  ) {
    const backBar = lv === 'counter_back_booths';
    const isAlley = lv === 'alley_brick_narrow';
    const cx = backBar ? -2.95 : -3.15;
    const cz = backBar ? -1.45 : -0.95;
    mb.addBeveledBox(cx, 0.52, cz, 3.05, 1.04, 0.88, 0.025, counterWood);
    mb.addBeveledBox(cx, 1.06, cz + 0.02, 3.18, 0.07, 0.98, 0.015, counterTop);
    addCol(cx, cz, 3.1, 0.92, 'counter');
    mb.addQuad(cx + 0.55, 0.56, cz + 0.455, 0.88, 0.44, { color: '#ffffff', mat: MAT.LOGO_DECAL, roughness: 0.45 });

    // Dual-group espresso machine + pastry tray
    const espBody: MatSpec = { color: '#2b3038', mat: MAT.METAL, roughness: 0.24, metallic: 0.85 };
    mb.addBeveledBox(cx - 0.78, 1.25, cz - 0.06, 0.82, 0.34, 0.44, 0.025, espBody);
    mb.addBeveledBox(cx - 0.78, 1.11, cz + 0.14, 0.78, 0.04, 0.18, 0.008, {
      color: '#9aa4b0',
      mat: MAT.METAL,
      roughness: 0.16,
      metallic: 0.92,
    });
    for (const gx of [-0.96, -0.6]) {
      mb.addCylinder(cx + gx, 1.24, cz + 0.17, 0.042, 0.042, 0.08, 10, brassMat);
    }
    emitters.push({ pos: [cx - 0.78, 1.48, cz], kind: 'steam' });
    mb.addBeveledBox(cx + 0.72, 1.115, cz + 0.04, 1.02, 0.035, 0.48, 0.01, counterWood);
    for (let p = 0; p < 4; p++) {
      mb.addEllipsoid(cx + 0.36 + p * 0.24, 1.175, cz + 0.04, 0.088, 0.048, 0.068, 10, 6, {
        color: p % 2 === 0 ? '#d89b48' : '#b87638',
        mat: MAT.MATTE,
        roughness: 0.62,
      });
    }
    addMenuBoard3D(mb, -3.45, 2.22, backZ + 0.12, 1.92, 1.02, interior.trimHex || '#4c3322');
    // Back-wall floating coffee & mug shelf
    addWallBottleShelf(mb, -3.45, 1.42, backZ + 0.16, 1.85, 5, counterWood, seed);

    if (interior.heroProps.includes('copper_roaster')) {
      const cop: MatSpec = { color: '#c87544', mat: MAT.METAL, roughness: 0.22, metallic: 0.88 };
      mb.addCylinder(-4.35, 0.75, 0.35, 0.34, 0.34, 1.45, 16, cop);
      mb.addCylinder(-4.35, 1.85, 0.35, 0.11, 0.11, 0.95, 12, {
        color: '#2b3036',
        mat: MAT.METAL,
        roughness: 0.35,
        metallic: 0.8,
      });
    }

    if (isAlley || (seed & 3) === 0) {
      addStringLights(mb, [-roomW * 0.44, wallH - 0.65, -0.4], [roomW * 0.44, wallH - 0.65, -0.4], 0.42, 7);
    }

    if (backBar) {
      addDinerBooth(mb, 2.85, -0.35, signAccent);
      stations = [
        { id: 'cf_esp', tag: 'work_espresso', pos: [cx - 0.68, 0, cz - 0.78], yaw: 0.06, isWork: true, zone: 'behind_counter' },
        { id: 'cf_cnt', tag: 'work_counter', pos: [cx + 0.65, 0, cz - 0.78], yaw: 0.1, isWork: true, zone: 'behind_counter' },
        { id: 'cf_bth_1', tag: 'seat_cafe', pos: [2.55, 0, -0.92], yaw: 0.0, seatHeight: 0.5, zone: 'floor' },
        { id: 'cf_bth_2', tag: 'seat_cafe', pos: [2.55, 0, 0.22], yaw: Math.PI, seatHeight: 0.5, zone: 'floor' },
        { id: 'cf_ord', tag: 'stand_browse', pos: [cx + 0.35, 0, cz + 0.95], yaw: Math.PI, zone: 'floor' },
        { id: 'cf_win', tag: 'stand_window', pos: [0.0, 0, -1.95], yaw: Math.PI, zone: 'floor' },
      ];
    } else {
      addAreaRug(mb, 2.65, -0.05, 2.8, 2.1, shiftHue(signAccent, 0.04, 0.45, 0.48));
      for (const [tx, tz] of [
        [1.95, -0.45],
        [3.35, 0.35],
      ] as [number, number][]) {
        addCol(tx, tz, 0.96, 0.96, 'table');
        mb.addCylinder(tx, 0.75, tz, 0.52, 0.52, 0.05, 20, counterTop);
        mb.addCylinder(tx, 0.37, tz, 0.045, 0.045, 0.74, 10, darkMetal);
        mb.addMug(tx - 0.12, 0.78, tz, 0.92, brand.cupHex || '#f2ece0', 0.5);
        addVenueTableCaddy3D(mb, tx + 0.14, 0.775, tz - 0.12, signAccent, true);
        for (const side of [-1, 1] as const) {
          addVenueChair3D(mb, tx + side * 0.68, tz, side < 0 ? Math.PI * 0.5 : -Math.PI * 0.5, counterWood, darkMetal);
        }
      }
      stations = [
        { id: 'cf_esp', tag: 'work_espresso', pos: [cx - 0.68, 0, cz - 0.82], yaw: 0.08, isWork: true, zone: 'behind_counter' },
        { id: 'cf_cnt', tag: 'work_counter', pos: [cx + 0.65, 0, cz - 0.82], yaw: 0.1, isWork: true, zone: 'behind_counter' },
        { id: 'cf_st1', tag: 'seat_cafe', pos: [1.27, 0, -0.45], yaw: Math.PI * 0.5, seatHeight: 0.5, zone: 'floor' },
        { id: 'cf_st2', tag: 'seat_cafe', pos: [2.63, 0, -0.45], yaw: -Math.PI * 0.5, seatHeight: 0.5, zone: 'floor' },
        { id: 'cf_st3', tag: 'seat_cafe', pos: [2.67, 0, 0.35], yaw: Math.PI * 0.5, seatHeight: 0.5, zone: 'floor' },
        { id: 'cf_ord', tag: 'stand_browse', pos: [-2.25, 0, 0.05], yaw: Math.PI, zone: 'floor' },
        { id: 'cf_win', tag: 'stand_window', pos: [0.05, 0, -1.95], yaw: Math.PI, zone: 'floor' },
      ];
    }
  } else if (lv === 'noodle_ramen_bar') {
    const timber: MatSpec = { color: '#8a5d3b', mat: MAT.WOOD_DARK, roughness: 0.36 };
    mb.addBeveledBox(-2.15, 0.54, -1.05, 4.15, 1.08, 0.86, 0.025, timber);
    mb.addBeveledBox(-2.15, 1.1, -1.0, 4.28, 0.07, 0.96, 0.018, {
      color: '#b58456',
      mat: MAT.WOOD_DARK,
      roughness: 0.26,
    });
    addCol(-2.15, -1.05, 4.18, 0.9, 'counter');
    // Hanging split Noren curtains + warm paper lanterns
    for (let n = 0; n < 5; n++) {
      mb.addBeveledBox(-3.75 + n * 0.8, 2.48, -0.82, 0.72, 0.56, 0.025, 0.008, {
        color: signAccent,
        mat: MAT.FABRIC,
        roughness: 0.86,
      });
    }
    for (const lx of [-3.1, -1.1, 2.9]) {
      mb.addCylinder(lx, wallH - 0.35, -0.35, 0.008, 0.008, 0.7, 6, darkMetal);
      mb.addEllipsoid(lx, wallH - 0.82, -0.35, 0.22, 0.28, 0.22, 12, 8, {
        color: '#ffcf86',
        mat: MAT.EMISSIVE,
        emissive: 1.45,
      });
    }
    for (let s = 0; s < 4; s++) {
      const sx = -3.55 + s * 0.94;
      mb.addCylinder(sx, 0.68, -0.15, 0.2, 0.18, 0.08, 14, timber);
      mb.addCylinder(sx, 0.34, -0.15, 0.04, 0.05, 0.68, 8, { color: '#26221e', mat: MAT.WOOD_DARK, roughness: 0.5 });
      mb.addLathe(sx, 1.135, -0.82, [[0, 0], [0.09, 0], [0.14, 0.08], [0.12, 0.08]], 14, {
        color: '#24201e',
        mat: MAT.CERAMIC,
        roughness: 0.16,
      });
    }
    emitters.push({ pos: [-2.85, 1.38, -1.15], kind: 'steam' }, { pos: [-1.45, 1.38, -1.15], kind: 'steam' });
    addDinerBooth(mb, 3.05, -0.25, signAccent, '#b58456');
    addMenuBoard3D(mb, 3.35, 2.18, backZ + 0.12, 1.75, 0.96, '#593b24');
    stations = [
      { id: 'nd_cook', tag: 'work_pass', pos: [-2.65, 0, -1.85], yaw: 0.06, isWork: true, zone: 'behind_counter' },
      { id: 'nd_srv', tag: 'work_counter', pos: [-1.25, 0, -1.85], yaw: 0.08, isWork: true, zone: 'behind_counter' },
      { id: 'nd_st0', tag: 'seat_stool', pos: [-3.55, 0, -0.15], yaw: Math.PI, seatHeight: 0.72, zone: 'floor' },
      { id: 'nd_st1', tag: 'seat_stool', pos: [-2.61, 0, -0.15], yaw: Math.PI, seatHeight: 0.72, zone: 'floor' },
      { id: 'nd_st2', tag: 'seat_stool', pos: [-1.67, 0, -0.15], yaw: Math.PI, seatHeight: 0.72, zone: 'floor' },
      { id: 'nd_bth1', tag: 'seat_dining', pos: [2.85, 0, -0.88], yaw: 0.0, seatHeight: 0.5, zone: 'floor' },
      { id: 'nd_bth2', tag: 'seat_dining', pos: [2.85, 0, 0.38], yaw: Math.PI, seatHeight: 0.5, zone: 'floor' },
    ];
  } else if (lv === 'taproom_tanks' || lv === 'whiskey_mirror_bar' || lv === 'island_bar') {
    const isTaproom = lv === 'taproom_tanks';
    const isWhiskey = lv === 'whiskey_mirror_bar';
    const isIsland = lv === 'island_bar';

    if (isIsland) {
      // Central wrap-around island bar with overhead suspended glass rack
      mb.addBeveledBox(0.0, 0.54, -0.65, 3.6, 1.08, 1.35, 0.025, counterWood);
      mb.addBeveledBox(0.0, 1.1, -0.65, 3.76, 0.08, 1.5, 0.02, counterTop);
      addCol(0.0, -0.65, 3.65, 1.4, 'bar');
      mb.addQuad(0.0, 0.58, 0.04, 0.96, 0.46, { color: '#ffffff', mat: MAT.LOGO_DECAL, roughness: 0.45 });
      // Overhead suspended iron glass rack
      mb.addBeveledBox(0.0, 2.55, -0.65, 3.1, 0.08, 0.95, 0.015, darkMetal);
      for (const rx of [-1.45, 1.45]) {
        mb.addCylinder(rx, (wallH + 2.55) * 0.5, -0.65, 0.018, 0.018, wallH - 2.55, 8, darkMetal);
      }
      // Draft tower on island
      mb.addCylinder(-0.55, 1.36, -0.65, 0.06, 0.06, 0.44, 12, brassMat);
      for (let s = 0; s < 3; s++) {
        const sx = -1.15 + s * 1.15;
        mb.addCylinder(sx, 0.7, 0.42, 0.21, 0.19, 0.08, 14, { color: signAccent, mat: MAT.FABRIC, roughness: 0.68 });
        mb.addCylinder(sx, 0.35, 0.42, 0.035, 0.045, 0.7, 8, darkMetal);
      }
      addMenuBoard3D(mb, -3.45, 2.22, backZ + 0.12, 1.95, 0.98, '#2b3036');
      stations = [
        { id: 'ib_taps', tag: 'work_taps', pos: [-0.55, 0, -1.78], yaw: 0.05, isWork: true, zone: 'behind_bar' },
        { id: 'ib_bar', tag: 'work_bar', pos: [0.65, 0, -1.78], yaw: -0.05, isWork: true, zone: 'behind_bar' },
        { id: 'ib_st0', tag: 'seat_stool', pos: [-1.15, 0, 0.42], yaw: Math.PI, seatHeight: 0.74, zone: 'floor' },
        { id: 'ib_st1', tag: 'seat_stool', pos: [0.0, 0, 0.42], yaw: Math.PI, seatHeight: 0.74, zone: 'floor' },
        { id: 'ib_st2', tag: 'seat_stool', pos: [1.15, 0, 0.42], yaw: Math.PI, seatHeight: 0.74, zone: 'floor' },
        { id: 'ib_std1', tag: 'stand_table', pos: [-2.85, 0, 0.35], yaw: 0.6, zone: 'floor' },
        { id: 'ib_std2', tag: 'stand_table', pos: [2.85, 0, 0.35], yaw: -0.6, zone: 'floor' },
      ];
    } else {
      mb.addBeveledBox(-3.05, 0.54, -0.82, 3.15, 1.08, 0.88, 0.025, counterWood);
      mb.addBeveledBox(
        -3.05,
        1.1,
        -0.78,
        3.28,
        0.08,
        1.02,
        0.02,
        isTaproom ? { color: '#b5c0ca', mat: MAT.METAL, roughness: 0.22, metallic: 0.88 } : counterTop,
      );
      addCol(-3.05, -0.82, 3.2, 0.92, 'bar');
      mb.addQuad(-3.05, 0.58, -0.36, 0.92, 0.46, { color: '#ffffff', mat: MAT.LOGO_DECAL, roughness: 0.45 });

      mb.addCylinder(-3.25, 1.36, -0.8, 0.06, 0.06, 0.44, 12, {
        color: '#d0d8e0',
        mat: MAT.METAL,
        roughness: 0.14,
        metallic: 0.95,
      });
      for (let t = 0; t < 4; t++) {
        mb.addLimb(
          [-3.48 + t * 0.15, 1.48, -0.76],
          [-3.48 + t * 0.15, 1.66, -0.68],
          0.016,
          0.022,
          6,
          { color: t % 2 === 0 ? signAccent : '#242830', mat: MAT.MATTE },
          false,
        );
      }

      if (isTaproom) {
        const tankSteel: MatSpec = { color: '#c6d0da', mat: MAT.METAL, roughness: 0.18, metallic: 0.92 };
        for (const tx of [2.55, 3.95]) {
          mb.addLathe(
            tx,
            0.35,
            -1.85,
            [
              [0.06, 0.0],
              [0.52, 0.62],
              [0.52, 2.25],
              [0.36, 2.52],
              [0.08, 2.62],
            ],
            18,
            tankSteel,
          );
          for (const legA of [0.5, 2.6, 4.7]) {
            mb.addCylinder(
              tx + Math.cos(legA) * 0.44,
              0.48,
              -1.85 + Math.sin(legA) * 0.44,
              0.028,
              0.028,
              0.96,
              8,
              tankSteel,
            );
          }
        }
        // Oak barrel high-top table
        mb.addLathe(
          0.95,
          0,
          0.45,
          [
            [0.28, 0],
            [0.34, 0.45],
            [0.28, 0.92],
          ],
          14,
          counterWood,
        );
        mb.addCylinder(0.95, 0.95, 0.45, 0.48, 0.48, 0.05, 16, counterWood);
        addCol(0.95, 0.45, 0.85, 0.85, 'barrel');
        addMenuBoard3D(mb, -3.35, 2.25, backZ + 0.12, 2.15, 1.05, '#2b3036');
        addStringLights(mb, [-roomW * 0.44, wallH - 0.6, -0.5], [roomW * 0.44, wallH - 0.6, -0.5], 0.4, 7);
      } else {
        // Backlit mirror bottle display + tiered liquor bottles
        mb.addQuad(-3.25, 1.78, backZ + 0.16, 2.35, 1.45, { color: '#788c9e', mat: MAT.MIRROR, roughness: 0.05 });
        addWallBottleShelf(mb, -3.25, 1.32, backZ + 0.24, 2.2, 7, brassMat, seed);
        addWallBottleShelf(mb, -3.25, 1.82, backZ + 0.24, 2.2, 7, brassMat, seed + 13);
      }

      for (let s = 0; s < 3; s++) {
        const sx = -4.0 + s * 0.95;
        mb.addCylinder(sx, 0.7, 0.06, 0.21, 0.19, 0.08, 14, { color: signAccent, mat: MAT.FABRIC, roughness: 0.68 });
        mb.addCylinder(sx, 0.35, 0.06, 0.035, 0.045, 0.7, 8, darkMetal);
      }

      if (isWhiskey) {
        // Plush leather lounge club chairs + low brass cocktail table with stemmed glasses & menu caddy
        addAreaRug(mb, 2.75, 0.05, 2.6, 2.0, shiftHue(signAccent, 0, 0.45, 0.32));
        const leather: MatSpec = { color: '#5c3322', mat: MAT.FABRIC, roughness: 0.55 };
        for (const [lx, lz, lyaw] of [
          [2.05, -0.35, 0.5],
          [3.45, -0.35, -0.5],
        ] as [number, number, number][]) {
          mb.addBeveledBox(lx, 0.32, lz, 0.82, 0.42, 0.78, 0.05, leather, [0, lyaw, 0]);
          mb.addBeveledBox(lx, 0.68, lz - 0.28, 0.82, 0.52, 0.22, 0.05, leather, [0, lyaw, 0]);
        }
        mb.addCylinder(2.75, 0.46, 0.22, 0.48, 0.48, 0.04, 18, counterTop);
        mb.addCylinder(2.75, 0.23, 0.22, 0.04, 0.04, 0.46, 10, brassMat);
        mb.addStemmedGlass(2.62, 0.49, 0.2, 1.0, '#c87228', 0.65);
        mb.addStemmedGlass(2.88, 0.49, 0.24, 1.0, '#8a2234', 0.65);
        addVenueTableCaddy3D(mb, 2.75, 0.48, 0.04, signAccent, true);
        addCol(2.75, 0.22, 0.96, 0.96, 'table');
      } else {
        addDinerBooth(mb, 2.65, 0.25, signAccent);
      }

      stations = [
        { id: 'br_taps', tag: 'work_taps', pos: [-3.25, 0, -1.62], yaw: 0.08, isWork: true, zone: 'behind_bar' },
        { id: 'br_bar', tag: 'work_bar', pos: [-2.15, 0, -1.62], yaw: 0.12, isWork: true, zone: 'behind_bar' },
        { id: 'br_st0', tag: 'seat_stool', pos: [-4.0, 0, 0.06], yaw: Math.PI, seatHeight: 0.74, zone: 'floor' },
        { id: 'br_st1', tag: 'seat_stool', pos: [-3.05, 0, 0.06], yaw: Math.PI, seatHeight: 0.74, zone: 'floor' },
        { id: 'br_st2', tag: 'seat_stool', pos: [-2.1, 0, 0.06], yaw: Math.PI, seatHeight: 0.74, zone: 'floor' },
        { id: 'br_bth', tag: 'seat_dining', pos: [2.65, 0, -0.35], yaw: 0.0, seatHeight: 0.5, zone: 'floor' },
        { id: 'br_stand', tag: 'stand_table', pos: [0.45, 0, 0.65], yaw: -0.45, zone: 'floor' },
      ];
    }
  } else if (lv === 'fine_linen') {
    // Upscale Fine-Dining Room: white-tablecloth round tables, candles, wine glasses, floor-to-ceiling wine rack, draped curtains
    const linen: MatSpec = { color: '#f2eee6', mat: MAT.FABRIC, roughness: 0.78 };
    const chairVelvet: MatSpec = { color: signAccent, mat: MAT.FABRIC, roughness: 0.68 };
    // Tall wine rack on back-left wall
    mb.addBeveledBox(-3.65, 1.32, backZ + 0.24, 1.45, 2.55, 0.42, 0.02, counterWood);
    for (let r = 0; r < 4; r++) {
      addWallBottleShelf(mb, -3.65, 0.45 + r * 0.52, backZ + 0.28, 1.32, 6, counterWood, seed + r * 7);
    }
    // Host podium near back-center-left
    mb.addBeveledBox(-1.45, 0.56, -1.75, 0.72, 1.12, 0.56, 0.02, counterWood);
    mb.addQuad(-1.45, 0.58, -1.46, 0.56, 0.34, { color: '#ffffff', mat: MAT.LOGO_DECAL, roughness: 0.45 });
    addCol(-1.45, -1.75, 0.78, 0.62, 'podium');

    // Two white-tablecloth round dining tables with candles & wine glasses
    for (const [tx, tz] of [
      [-2.55, 0.05],
      [2.55, -0.25],
    ] as [number, number][]) {
      addCol(tx, tz, 1.15, 1.15, 'table');
      mb.addCylinder(tx, 0.38, tz, 0.64, 0.58, 0.76, 20, linen);
      mb.addCylinder(tx, 0.77, tz, 0.64, 0.64, 0.03, 20, linen);
      // Center table candle + wine glasses
      mb.addCylinder(tx, 0.84, tz, 0.025, 0.025, 0.12, 8, { color: '#f5efe0', mat: MAT.MATTE, roughness: 0.5 });
      mb.addEllipsoid(tx, 0.93, tz, 0.022, 0.04, 0.022, 8, 6, { color: '#ffad38', mat: MAT.FLAME, emissive: 2.2, anim: 1.8 });
      mb.addStemmedGlass(tx - 0.24, 0.79, tz + 0.12, 1.0, '#8e1c2e', 0.65);
      mb.addStemmedGlass(tx + 0.24, 0.79, tz - 0.12, 1.0, '#e6d28a', 0.55);
      addVenueTableCaddy3D(mb, tx, 0.785, tz - 0.22, signAccent, true);
      for (const side of [-1, 1] as const) {
        addVenueChair3D(mb, tx + side * 0.84, tz, side < 0 ? Math.PI * 0.5 : -Math.PI * 0.5, chairVelvet, counterWood);
      }
    }
    addMenuBoard3D(mb, 3.35, 2.15, backZ + 0.12, 1.65, 0.92, interior.trimHex || '#4c3322');
    stations = [
      { id: 'fl_host', tag: 'work_host', pos: [-1.45, 0, -2.35], yaw: 0.08, isWork: true, zone: 'behind_counter' },
      { id: 'fl_srv', tag: 'work_pass', pos: [-3.15, 0, -1.75], yaw: 0.25, isWork: true, zone: 'floor' },
      { id: 'fl_st1', tag: 'seat_dining', pos: [-3.39, 0, 0.05], yaw: Math.PI * 0.5, seatHeight: 0.5, zone: 'floor' },
      { id: 'fl_st2', tag: 'seat_dining', pos: [-1.71, 0, 0.05], yaw: -Math.PI * 0.5, seatHeight: 0.5, zone: 'floor' },
      { id: 'fl_st3', tag: 'seat_dining', pos: [1.71, 0, -0.25], yaw: Math.PI * 0.5, seatHeight: 0.5, zone: 'floor' },
      { id: 'fl_st4', tag: 'seat_dining', pos: [3.39, 0, -0.25], yaw: -Math.PI * 0.5, seatHeight: 0.5, zone: 'floor' },
      { id: 'fl_win', tag: 'stand_window', pos: [0.15, 0, -1.95], yaw: Math.PI, zone: 'floor' },
    ];
  } else if (lv === 'concert_stage_hall') {
    const isComedy = /comedy|improv/i.test(bp.name);
    const chromeMat: MatSpec = { color: '#d4dce4', mat: MAT.METAL, roughness: 0.16, metallic: 0.94 };
    const stageBlack: MatSpec = { color: '#17191f', mat: MAT.MATTE, roughness: 0.72 };
    const velvetBackdrop: MatSpec = {
      color: isComedy ? '#4a1822' : '#1d1428',
      mat: MAT.FABRIC,
      roughness: 0.88,
    };

    // 1. Raised 0.64m Hardwood Concert Stage Deck + Brass Lip Nosing + Side Steps + Solid Front Collider
    mb.addBeveledBox(0, 0.32, -1.65, 5.4, 0.64, 2.15, 0.03, { color: '#241d1f', mat: MAT.WOOD_DARK, roughness: 0.44 });
    mb.addBox(0, 0.635, -0.585, 5.38, 0.025, 0.045, brassMat);
    mb.addQuad(0, 0.32, -0.56, 1.35, 0.48, { color: '#ffffff', mat: MAT.LOGO_DECAL, roughness: 0.5 });
    for (const stepSide of [-1, 1] as const) {
      mb.addBeveledBox(stepSide * 2.92, 0.16, -1.85, 0.42, 0.32, 0.68, 0.02, counterWood);
      mb.addBeveledBox(stepSide * 2.82, 0.32, -2.18, 0.42, 0.64, 0.52, 0.02, counterWood);
    }
    addCol(0, -1.65, 5.44, 2.16, 'stage_deck');
    surfaces.push({ kind: 'stage', minX: -2.7, maxX: 2.7, minZ: -2.74, maxZ: -0.57, topY: 0.64 });

    // 2. Pleated Stage Velvet Backdrop Drapery + Glowing Neon Stage Crest & Vertical LED Light Bars
    mb.addDrapedCurtain(-1.42, 2.92, backZ + 0.12, 2.65, 2.32, 8, 0.065, velvetBackdrop);
    mb.addDrapedCurtain(1.42, 2.92, backZ + 0.12, 2.65, 2.32, 8, 0.065, velvetBackdrop);
    for (const [lx, col] of [
      [-2.32, signAccent],
      [-1.18, '#5bc0eb'],
      [1.18, '#5bc0eb'],
      [2.32, signAccent],
    ] as [number, string][]) {
      mb.addCylinder(lx, 1.88, backZ + 0.18, 0.022, 0.022, 1.78, 8, {
        color: col,
        mat: MAT.EMISSIVE,
        emissive: 1.95,
      });
    }
    mb.addTorus(
      0,
      2.18,
      backZ + 0.2,
      0.44,
      0.026,
      24,
      8,
      {
        color: signAccent,
        mat: MAT.EMISSIVE,
        emissive: 2.25,
      },
      [Math.PI * 0.5, 0, 0],
    );

    // 3. Flanking Line-Array PA Speaker Stacks + 3 Slanted Front Stage Monitor Wedges
    for (const sx of [-3.35, 3.35]) {
      mb.addBeveledBox(sx, 1.15, -1.35, 0.84, 2.28, 0.78, 0.03, stageBlack);
      addCol(sx, -1.35, 0.88, 0.82, sx < 0 ? 'pa_l' : 'pa_r');
      for (const coneY of [0.62, 1.24, 1.84]) {
        mb.addDisk(
          sx,
          coneY,
          -0.95,
          0.24,
          0.24,
          14,
          { color: '#2e333c', mat: MAT.METAL, roughness: 0.38, metallic: 0.65 },
          [Math.PI * 0.5, 0, 0],
        );
      }
    }
    for (const mx of [-1.42, 0.0, 1.42]) {
      mb.addBeveledBox(mx, 0.75, -0.78, 0.48, 0.22, 0.32, 0.02, darkMetal, [-0.45, 0, 0]);
    }

    // 4. Overhead Aluminum Box Lighting Truss + 5 Aimed PAR Spotlight Cans + Volumetric Stage Beams
    for (const ty of [3.22, 3.38]) {
      mb.addCylinder(0, ty, -1.18, 0.032, 0.032, 6.2, 10, chromeMat, [0, 0, Math.PI * 0.5]);
    }
    const spotRig: [number, string][] = [
      [-2.05, signAccent],
      [-1.02, '#5bc0eb'],
      [0.0, '#ffbe5c'],
      [1.02, '#ff6ec7'],
      [2.05, signAccent],
    ];
    for (const [spx, spCol] of spotRig) {
      mb.addCylinder(spx, 3.08, -1.16, 0.075, 0.095, 0.24, 10, darkMetal, [0.28, 0, 0]);
      mb.addDisk(
        spx,
        2.97,
        -1.13,
        0.072,
        0.072,
        10,
        { color: spCol, mat: MAT.EMISSIVE, emissive: 2.2 },
        [Math.PI + 0.28, 0, 0],
      );
    }
    addVolCone(vb, -1.46, 3.04, -1.58, 0.13, 1.08, 2.40, signAccent, 0.15);
    addVolCone(vb, 0.0, 3.04, -1.62, 0.13, 1.15, 2.40, '#ffcf75', 0.14);
    addVolCone(vb, 1.46, 3.04, -1.58, 0.13, 1.08, 2.40, '#5bc0eb', 0.15);
    lights.push(
      { pos: [-1.42, 2.9, -1.25], radius: 7.5, color: hexToRgb(signAccent), intensity: 2.5 },
      { pos: [0.0, 2.95, -1.15], radius: 7.5, color: hexToRgb('#ffd896'), intensity: 2.6 },
      { pos: [1.42, 2.9, -1.25], radius: 7.5, color: hexToRgb('#5bc0eb'), intensity: 2.3 },
    );

    // 5. Side Concert Drinks Bar on Left Wall (gives stg_bar an authentic physical counter!)
    mb.addBeveledBox(-4.22, 0.54, -0.15, 0.74, 1.08, 2.18, 0.025, counterWood);
    mb.addBeveledBox(-4.20, 1.10, -0.15, 0.82, 0.07, 2.28, 0.015, counterTop);
    addCol(-4.22, -0.15, 0.8, 2.22, 'concert_bar');

    if (isComedy) {
      // Classic Stand-Up Comedy Club Stage: Exposed Brick Backdrop Panel, Wooden Stool + Water Glass, Center Mic Stand & Cabaret Tables
      mb.addBox(0, 1.72, backZ + 0.17, 2.15, 2.12, 0.06, { color: '#7d3428', mat: MAT.BRICK, roughness: 0.86 });
      mb.addCylinder(0.56, 1.2, -1.52, 0.18, 0.17, 0.06, 14, counterWood);
      mb.addCylinder(0.56, 0.92, -1.52, 0.04, 0.05, 0.56, 8, darkMetal);
      // Center stand-up mic stand + capsule
      mb.addDisk(0, 0.655, -1.06, 0.15, 0.15, 14, darkMetal);
      mb.addCylinder(0, 1.34, -1.06, 0.013, 0.013, 1.36, 8, chromeMat);
      mb.addEllipsoid(0, 2.04, -1.04, 0.028, 0.036, 0.028, 10, 8, chromeMat);

      for (const [tx, tz] of [
        [-1.55, 0.72],
        [1.55, 0.72],
      ] as [number, number][]) {
        mb.addCylinder(tx, 0.74, tz, 0.42, 0.42, 0.04, 16, counterTop);
        mb.addCylinder(tx, 0.37, tz, 0.04, 0.04, 0.74, 8, darkMetal);
        mb.addCylinder(tx + 0.1, 0.8, tz, 0.034, 0.03, 0.09, 10, {
          color: '#e8a238',
          mat: MAT.GLASS_BOTTLE,
          emissive: 0.55,
        });
        addCol(tx, tz, 0.82, 0.82, 'cabaret_table');
      }

      stations = [
        { id: 'stg_mic', tag: 'work_pulpit', pos: [0.0, 0.64, -1.28], yaw: 0.0, isWork: true, zone: 'stage' },
        { id: 'stg_bar', tag: 'work_bar', pos: [-4.68, 0, -0.15], yaw: Math.PI * 0.5, isWork: true, zone: 'behind_bar' },
        { id: 'stg_patrol_r', tag: 'work_patrol', pos: [3.05, 0, 1.05], yaw: 2.65, isWork: true, zone: 'floor' },
        { id: 'stg_crowd_c', tag: 'stand_art', pos: [0.0, 0, 0.42], yaw: Math.PI, zone: 'floor' },
        { id: 'stg_crowd_fl', tag: 'stand_art', pos: [-0.92, 0, 0.58], yaw: Math.PI - 0.25, zone: 'floor' },
        { id: 'stg_crowd_fr', tag: 'stand_art', pos: [0.92, 0, 0.58], yaw: Math.PI + 0.25, zone: 'floor' },
        { id: 'stg_crowd_bl', tag: 'stand_art', pos: [-2.25, 0, 1.08], yaw: Math.PI - 0.42, zone: 'floor' },
        { id: 'stg_crowd_br', tag: 'stand_art', pos: [2.25, 0, 1.08], yaw: Math.PI + 0.42, zone: 'floor' },
        { id: 'stg_drink_l', tag: 'stand_table', pos: [-3.32, 0, -0.15], yaw: -Math.PI * 0.5, zone: 'floor' },
      ];
    } else {
      // Live Music Concert Stage: Carpeted 0.80m Drum Riser + Full 3D Drum Kit + Twin Guitar/Bass Half-Stacks + Stage Synth + 2 Vocal Boom Mics
      mb.addBeveledBox(0, 0.72, -2.14, 1.88, 0.16, 0.94, 0.02, {
        color: '#1b1d24',
        mat: MAT.FABRIC,
        roughness: 0.86,
      });
      surfaces.push({ kind: 'stage', minX: -0.94, maxX: 0.94, minZ: -2.62, maxZ: -1.67, topY: 0.8 });

      // 22" Bass Kick Drum + Resonant Front Drumhead + Snare + Rack Toms + Floor Tom + Spun-Brass Cymbals + Drum Throne
      const shellCol: MatSpec = { color: signAccent, mat: MAT.CERAMIC, roughness: 0.22 };
      const drumHead: MatSpec = { color: '#f4f0e6', mat: MAT.MATTE, roughness: 0.55 };
      mb.addCylinder(0, 1.08, -1.94, 0.28, 0.28, 0.42, 20, shellCol, [Math.PI * 0.5, 0, 0]);
      mb.addDisk(0, 1.08, -1.725, 0.265, 0.265, 20, drumHead, [Math.PI * 0.5, 0, 0]);
      mb.addTorus(0, 1.08, -1.73, 0.275, 0.014, 20, 6, chromeMat, [Math.PI * 0.5, 0, 0]);
      // Snare drum (drummer's left = stage right -X) + Rack toms + Floor tom
      mb.addCylinder(-0.30, 1.24, -2.12, 0.16, 0.16, 0.13, 14, chromeMat);
      mb.addDisk(-0.30, 1.306, -2.12, 0.152, 0.152, 14, drumHead);
      mb.addCylinder(-0.16, 1.38, -1.95, 0.13, 0.13, 0.18, 14, shellCol, [0.28, 0, 0]);
      mb.addCylinder(0.16, 1.36, -1.95, 0.14, 0.14, 0.19, 14, shellCol, [0.28, 0, 0]);
      mb.addCylinder(0.36, 1.14, -2.14, 0.18, 0.18, 0.34, 14, shellCol);
      mb.addDisk(0.36, 1.312, -2.14, 0.172, 0.172, 14, drumHead);
      // Hi-hat + Crash + Ride brass cymbals on chrome stands
      for (const [cx, cy, cz, cr, tilt] of [
        [-0.48, 1.42, -2.06, 0.16, 0.05],
        [-0.46, 1.66, -1.86, 0.22, 0.24],
        [0.50, 1.56, -1.90, 0.24, 0.20],
      ] as [number, number, number, number, number][]) {
        mb.addCylinder(cx, (0.8 + cy) * 0.5, cz, 0.01, 0.012, cy - 0.8, 6, chromeMat);
        mb.addCylinder(cx, cy, cz, cr, cr * 0.18, 0.018, 16, brassMat, [tilt, 0, 0]);
      }
      // Padded round drummer throne at z = -2.42 (top = 1.26m)
      mb.addCylinder(0, 1.02, -2.42, 0.022, 0.028, 0.44, 8, chromeMat);
      mb.addCylinder(0, 1.24, -2.42, 0.17, 0.17, 0.07, 14, stageBlack);

      // Twin Guitar & Bass Tube Amplifier Half-Stacks (Left & Right Backline)
      for (const ax of [-2.05, 2.05]) {
        mb.addBeveledBox(ax, 1.02, -2.12, 0.76, 0.76, 0.42, 0.02, stageBlack);
        mb.addQuad(ax, 1.02, -1.905, 0.66, 0.64, { color: '#383b42', mat: MAT.FABRIC, roughness: 0.85 });
        mb.addBeveledBox(ax, 1.53, -2.12, 0.72, 0.26, 0.36, 0.018, stageBlack);
        mb.addBox(ax, 1.48, -1.935, 0.62, 0.07, 0.02, brassMat);
      }

      // Stage Keyboard / Synth on X-Stand on Stage-Right (+X)
      mb.addLimb([1.18, 0.65, -1.28], [1.86, 1.34, -1.28], 0.016, 0.016, 6, darkMetal, false);
      mb.addLimb([1.86, 0.65, -1.28], [1.18, 1.34, -1.28], 0.016, 0.016, 6, darkMetal, false);
      mb.addBeveledBox(1.52, 1.37, -1.28, 0.92, 0.065, 0.32, 0.015, {
        color: '#9c2630',
        mat: MAT.METAL,
        roughness: 0.28,
        metallic: 0.65,
      });
      mb.addBox(1.52, 1.405, -1.19, 0.82, 0.018, 0.11, { color: '#f5f3ec', mat: MAT.CERAMIC, roughness: 0.2 });

      // Center Lead Vocal Boom Mic + Pedalboard (guitarist uses wireless pack so guitar silhouette stays 100% unobstructed!)
      mb.addBeveledBox(0.0, 0.665, -0.94, 0.44, 0.04, 0.22, 0.01, darkMetal);
      mb.addDisk(0.0, 0.655, -1.0, 0.14, 0.14, 12, darkMetal);
      mb.addCylinder(0.0, 1.28, -1.0, 0.012, 0.012, 1.24, 8, chromeMat);
      mb.addLimb([0.0, 1.88, -0.96], [0.0, 1.98, -1.16], 0.009, 0.009, 6, chromeMat, false);
      mb.addEllipsoid(0.0, 1.99, -1.18, 0.024, 0.032, 0.024, 10, 8, chromeMat);

      stations = [
        { id: 'stg_mic', tag: 'work_pulpit', pos: [0.0, 0.64, -1.30], yaw: 0.0, isWork: true, zone: 'stage' },
        { id: 'stg_guitar', tag: 'work_pulpit', pos: [-1.46, 0.64, -1.36], yaw: 0.18, isWork: true, zone: 'stage' },
        { id: 'stg_drums', tag: 'work_pulpit', pos: [0.0, 0.80, -2.42], yaw: 0.0, seatHeight: 1.26, isWork: true, zone: 'stage' },
        { id: 'stg_keys', tag: 'work_pulpit', pos: [1.52, 0.64, -1.56], yaw: -0.16, isWork: true, zone: 'stage' },
        { id: 'stg_bar', tag: 'work_bar', pos: [-4.68, 0, -0.15], yaw: Math.PI * 0.5, isWork: true, zone: 'behind_bar' },
        { id: 'stg_patrol_l', tag: 'work_patrol', pos: [-1.78, 0, 0.98], yaw: Math.PI - 0.32, isWork: true, zone: 'floor' },
        { id: 'stg_patrol_r', tag: 'work_patrol', pos: [1.78, 0, 0.98], yaw: Math.PI + 0.32, isWork: true, zone: 'floor' },
        { id: 'stg_crowd_c', tag: 'stand_art', pos: [-0.08, 0, 0.46], yaw: Math.PI, zone: 'floor' },
        { id: 'stg_crowd_fl', tag: 'stand_art', pos: [-1.02, 0, 0.54], yaw: Math.PI - 0.22, zone: 'floor' },
        { id: 'stg_crowd_fr', tag: 'stand_art', pos: [0.98, 0, 0.52], yaw: Math.PI + 0.22, zone: 'floor' },
        { id: 'stg_crowd_bl', tag: 'stand_art', pos: [-1.52, 0, 1.12], yaw: Math.PI - 0.30, zone: 'floor' },
        { id: 'stg_crowd_bc', tag: 'stand_art', pos: [0.24, 0, 1.16], yaw: Math.PI + 0.06, zone: 'floor' },
        { id: 'stg_crowd_br', tag: 'stand_art', pos: [1.46, 0, 1.10], yaw: Math.PI + 0.28, zone: 'floor' },
      ];
    }
  } else if (kind === 'gym' || lv === 'boutique_mirror_turf' || lv === 'power_iron_gym') {
    const isTurf = lv === 'boutique_mirror_turf';
    const steel: MatSpec = { color: '#2b333d', mat: MAT.METAL, roughness: 0.32, metallic: 0.82 };
    // Power Squat Cage on left
    for (const sx of [-4.05, -2.65]) {
      for (const sz of [-1.75, -0.85]) mb.addBox(sx, 1.25, sz, 0.085, 2.5, 0.085, steel);
    }
    mb.addBox(-3.35, 2.46, -1.3, 1.5, 0.085, 0.98, { color: signAccent, mat: MAT.METAL, roughness: 0.3, metallic: 0.7 });
    mb.addCylinder(
      -3.35,
      1.38,
      -0.85,
      0.022,
      0.022,
      2.25,
      10,
      { color: '#d8e0e8', mat: MAT.METAL, roughness: 0.16, metallic: 0.95 },
      [0, 0, Math.PI * 0.5],
    );
    for (const side of [-1, 1] as const) {
      mb.addCylinder(
        -3.35 + side * 0.92,
        1.38,
        -0.85,
        0.24,
        0.24,
        0.06,
        16,
        { color: '#1b1f24', mat: MAT.MATTE, roughness: 0.6 },
        [0, 0, Math.PI * 0.5],
      );
    }
    if (isTurf) {
      // Green athletic turf strip + push sled
      mb.addBox(-0.25, 0.015, 0.15, 2.4, 0.03, 3.8, { color: '#2d6e3a', mat: MAT.TURF, roughness: 0.9 });
      mb.addBeveledBox(-0.25, 0.14, -1.15, 0.72, 0.12, 0.95, 0.02, steel);
      for (const sx of [-0.52, 0.02]) {
        mb.addCylinder(sx, 0.55, -0.78, 0.028, 0.028, 0.82, 8, { color: signAccent, mat: MAT.METAL, roughness: 0.3 });
      }
    } else {
      // Iron gym: flat weight bench + 2-tier dumbbell rack
      mb.addBeveledBox(-0.25, 0.44, -0.95, 0.34, 0.09, 1.25, 0.02, { color: '#1e2228', mat: MAT.FABRIC, roughness: 0.6 });
      mb.addBox(-0.25, 0.22, -0.95, 0.26, 0.4, 0.92, steel);
      mb.addBeveledBox(-0.25, 0.42, -2.25, 1.85, 0.78, 0.44, 0.02, steel);
      for (let d = 0; d < 5; d++) {
        mb.addCylinder(-0.95 + d * 0.35, 0.86, -2.25, 0.075, 0.075, 0.22, 8, darkMetal);
      }
    }
    // Full-wall studio mirror on right + treadmill + floor mat
    mb.addBeveledBox(3.35, 1.72, backZ + 0.12, 2.45, 1.96, 0.06, 0.015, steel);
    mb.addQuad(3.35, 1.72, backZ + 0.16, 2.28, 1.8, { color: '#9ab4ca', mat: MAT.MIRROR, roughness: 0.04 });
    mb.addBeveledBox(2.85, 0.14, -0.85, 1.88, 0.22, 0.86, 0.03, steel);
    mb.addCylinder(3.64, 0.78, -0.52, 0.035, 0.035, 1.24, 8, steel);
    mb.addCylinder(3.64, 0.78, -1.18, 0.035, 0.035, 1.24, 8, steel);
    mb.addBeveledBox(3.62, 1.38, -0.85, 0.24, 0.24, 0.78, 0.02, steel, [0, 0, -0.35]);
    mb.addQuad(
      3.49,
      1.44,
      -0.85,
      0.52,
      0.18,
      { color: '#ffffff', mat: MAT.SCREEN, anim: 3.0 },
      [0, -Math.PI * 0.5, 0],
    );
    mb.addBeveledBox(-0.25, 0.02, 0.25, 1.92, 0.032, 0.86, 0.01, {
      color: signAccent,
      mat: MAT.FABRIC,
      roughness: 0.86,
    });
    addMenuBoard3D(mb, -3.55, 2.05, backZ + 0.12, 1.65, 0.88, '#252b32');
    stations = [
      { id: 'gym_tm', tag: 'gym_treadmill', pos: [2.65, 0.26, -0.85], yaw: Math.PI * 0.5, zone: 'floor' },
      { id: 'gym_mt', tag: 'gym_mat', pos: [-0.25, 0.036, 0.25], yaw: 0.14, isWork: true, zone: 'floor' },
      { id: 'gym_rk', tag: 'gym_rack', pos: [-3.35, 0, -0.22], yaw: Math.PI, isWork: true, zone: 'floor' },
      { id: 'gym_c1', tag: 'work_patrol', pos: [-1.75, 0, 0.72], yaw: -0.62, isWork: true, zone: 'floor' },
      { id: 'gym_c2', tag: 'work_patrol', pos: [1.45, 0, 0.68], yaw: 0.58, isWork: true, zone: 'floor' },
    ];
  } else if (kind === 'restaurant' || kind === 'bakery' || lv === 'open_hearth' || lv === 'booth_diner') {
    const isHearth = lv === 'open_hearth' || kind === 'bakery';
    if (isHearth) {
      mb.addBeveledBox(-3.55, 1.15, -2.15, 1.85, 2.3, 1.12, 0.06, { color: '#8f4734', mat: MAT.BRICK, roughness: 0.84 });
      mb.addBox(-3.55, 1.22, -1.58, 0.78, 0.44, 0.12, { color: '#ff9632', mat: MAT.FLAME, emissive: 2.2, anim: 2.1 });
      lights.push({ pos: [-3.55, 1.28, -1.25], radius: 5.5, color: hexToRgb('#ff9238'), intensity: 2.3 });
      // Tiered wooden bread rack stocked with artisan loaves
      mb.addBeveledBox(-3.75, 0.95, 0.05, 1.15, 1.85, 0.48, 0.02, counterWood);
      for (let r = 0; r < 3; r++) {
        const ry = 0.42 + r * 0.52;
        for (let l = 0; l < 3; l++) {
          mb.addEllipsoid(-4.08 + l * 0.33, ry + 0.08, 0.05, 0.12, 0.075, 0.14, 10, 6, {
            color: l % 2 === 0 ? '#c88a42' : '#a86b30',
            mat: MAT.MATTE,
            roughness: 0.7,
          });
        }
      }
      addCol(-3.75, 0.05, 1.2, 0.54, 'bread_rack');
    } else {
      addDinerBooth(mb, -3.05, -0.35, signAccent);
    }
    addDinerBooth(mb, 2.95, -0.35, signAccent);
    mb.addBeveledBox(-1.05, 0.54, -1.75, 1.85, 1.08, 0.76, 0.025, counterWood);
    mb.addQuad(-1.05, 0.56, -1.36, 0.82, 0.42, { color: '#ffffff', mat: MAT.LOGO_DECAL, roughness: 0.45 });
    addCol(-1.05, -1.75, 1.9, 0.8, 'counter');
    addMenuBoard3D(mb, 3.35, 2.18, backZ + 0.12, 1.85, 0.96, interior.trimHex || '#4c3322');
    stations = [
      { id: 'rs_work', tag: isHearth ? 'work_oven' : 'work_pass', pos: [-2.65, 0, -1.65], yaw: -0.6, isWork: true, zone: 'behind_counter' },
      { id: 'rs_host', tag: 'work_host', pos: [-1.05, 0, -2.35], yaw: 0.05, isWork: true, zone: 'behind_counter' },
      { id: 'rs_seat1', tag: 'seat_dining', pos: [2.75, 0, -0.96], yaw: 0.0, seatHeight: 0.5, zone: 'floor' },
      { id: 'rs_seat2', tag: 'seat_dining', pos: [2.75, 0, 0.26], yaw: Math.PI, seatHeight: 0.5, zone: 'floor' },
      { id: 'rs_seat3', tag: 'seat_dining', pos: [-2.85, 0, 0.26], yaw: Math.PI, seatHeight: 0.5, zone: 'floor' },
      { id: 'rs_win', tag: 'stand_window', pos: [0.25, 0, -1.85], yaw: Math.PI, zone: 'floor' },
    ];
  } else if (lv === 'grand_lobby' || kind === 'hotel') {
    // Grand Hotel Lobby: marble reception desk, brass key-cubby wall, bellhop luggage cart, lounge sofa & grand rug
    mb.addBeveledBox(2.85, 0.54, -1.35, 2.65, 1.08, 0.88, 0.025, counterWood);
    mb.addBeveledBox(2.85, 1.1, -1.32, 2.78, 0.08, 0.98, 0.018, counterTop);
    mb.addQuad(2.85, 0.58, -0.9, 0.96, 0.46, { color: '#ffffff', mat: MAT.LOGO_DECAL, roughness: 0.45 });
    // Brass reception bell
    mb.addEllipsoid(2.15, 1.17, -1.05, 0.055, 0.04, 0.055, 10, 6, brassMat);
    addCol(2.85, -1.35, 2.72, 0.94, 'reception');
    // Back-wall brass key/mail cubby grid behind desk
    mb.addBeveledBox(2.95, 1.95, backZ + 0.14, 2.1, 1.25, 0.16, 0.02, counterWood);
    for (let r = 0; r < 4; r++) {
      mb.addBox(2.95, 1.52 + r * 0.28, backZ + 0.22, 1.96, 0.025, 0.14, brassMat);
    }
    // Gold bellhop luggage cart with leather suitcases on far left
    mb.addBeveledBox(-3.65, 0.14, -1.35, 1.15, 0.12, 0.68, 0.02, { color: '#8a2632', mat: MAT.FABRIC, roughness: 0.8 });
    mb.addArch(-3.65, 1.15, -1.35, 0.48, 0.54, 0.05, 14, brassMat);
    mb.addBeveledBox(-3.82, 0.42, -1.35, 0.52, 0.42, 0.24, 0.03, { color: '#6b4226', mat: MAT.FABRIC, roughness: 0.55 });
    mb.addBeveledBox(-3.42, 0.36, -1.35, 0.44, 0.3, 0.22, 0.03, { color: '#2b3e52', mat: MAT.FABRIC, roughness: 0.55 });
    addCol(-3.65, -1.35, 1.2, 0.74, 'luggage_cart');
    // Plush lobby sofa + marble coffee table on grand rug
    addAreaRug(mb, -1.55, 0.05, 3.1, 2.1, shiftHue(signAccent, 0, 0.45, 0.36));
    const sofaMat: MatSpec = { color: signAccent, mat: MAT.FABRIC, roughness: 0.72 };
    mb.addBeveledBox(-1.55, 0.34, -0.58, 2.15, 0.42, 0.82, 0.05, sofaMat);
    mb.addBeveledBox(-1.55, 0.72, -0.88, 2.15, 0.5, 0.22, 0.05, sofaMat);
    mb.addBeveledBox(-1.55, 0.44, 0.35, 1.32, 0.06, 0.68, 0.02, counterTop);
    mb.addBox(-1.55, 0.22, 0.35, 1.05, 0.38, 0.48, brassMat);
    addCol(-1.55, 0.35, 1.36, 0.72, 'coffee_table');
    stations = [
      { id: 'ht_desk', tag: 'work_counter', pos: [2.85, 0, -2.18], yaw: 0.05, isWork: true, zone: 'behind_counter' },
      { id: 'ht_bell', tag: 'work_host', pos: [-2.85, 0, -1.35], yaw: 0.45, isWork: true, zone: 'floor' },
      { id: 'ht_sofa1', tag: 'seat_sofa', pos: [-2.05, 0, -0.58], yaw: 0.0, seatHeight: 0.48, zone: 'floor' },
      { id: 'ht_sofa2', tag: 'seat_sofa', pos: [-1.05, 0, -0.58], yaw: 0.0, seatHeight: 0.48, zone: 'floor' },
      { id: 'ht_chk', tag: 'stand_browse', pos: [2.55, 0, -0.22], yaw: Math.PI, zone: 'floor' },
      { id: 'ht_win', tag: 'stand_window', pos: [0.0, 0, -1.95], yaw: Math.PI, zone: 'floor' },
    ];
  } else if (lv === 'apothecary_clinic' || kind === 'health') {
    // Clinical Reception + Glass-front Apothecary Cabinets + Waiting Chairs + Exam Privacy Screen
    const cleanWhite: MatSpec = { color: '#e6eceb', mat: MAT.MARBLE, roughness: 0.22 };
    const clinicTeal: MatSpec = { color: signAccent || '#58a898', mat: MAT.FABRIC, roughness: 0.68 };
    mb.addBeveledBox(2.95, 0.52, -1.25, 2.35, 1.04, 0.82, 0.025, cleanWhite);
    mb.addBeveledBox(2.95, 1.06, -1.22, 2.46, 0.07, 0.92, 0.015, counterTop);
    mb.addQuad(2.95, 0.56, -0.83, 0.88, 0.44, { color: '#ffffff', mat: MAT.LOGO_DECAL, roughness: 0.45 });
    addCol(2.95, -1.25, 2.4, 0.88, 'counter');
    // Apothecary shelving stocked with amber & teal remedy bottles
    mb.addBeveledBox(-3.35, 1.32, backZ + 0.24, 2.1, 2.55, 0.42, 0.02, cleanWhite);
    for (let r = 0; r < 4; r++) {
      addWallBottleShelf(mb, -3.35, 0.46 + r * 0.52, backZ + 0.3, 1.92, 8, cleanWhite, seed + r * 11);
    }
    // Folding privacy screen on far left
    for (let p = 0; p < 3; p++) {
      mb.addBeveledBox(-4.05 + p * 0.52, 0.98, 0.15 + (p % 2) * 0.14, 0.48, 1.92, 0.04, 0.01, clinicTeal, [
        0,
        p % 2 === 0 ? 0.24 : -0.24,
        0,
      ]);
    }
    // Waiting chairs (4-leg with cross-stretchers)
    for (const cx of [-1.25, -0.25]) {
      addVenueChair3D(mb, cx, -0.35, 0.0, clinicTeal, darkMetal);
    }
    addMenuBoard3D(mb, 3.15, 2.12, backZ + 0.12, 1.72, 0.92, '#2d3a3c');
    stations = [
      { id: 'cl_cnt', tag: 'work_counter', pos: [2.95, 0, -2.02], yaw: 0.06, isWork: true, zone: 'behind_counter' },
      { id: 'cl_shf', tag: 'work_shelf', pos: [-3.25, 0, -1.55], yaw: Math.PI, isWork: true, zone: 'floor' },
      { id: 'cl_wt1', tag: 'seat_study', pos: [-1.25, 0, -0.35], yaw: 0.0, seatHeight: 0.48, zone: 'floor' },
      { id: 'cl_wt2', tag: 'seat_study', pos: [-0.25, 0, -0.35], yaw: 0.0, seatHeight: 0.48, zone: 'floor' },
      { id: 'cl_chk', tag: 'stand_browse', pos: [2.55, 0, -0.18], yaw: Math.PI, zone: 'floor' },
      { id: 'cl_win', tag: 'stand_window', pos: [0.0, 0, -1.95], yaw: Math.PI, zone: 'floor' },
    ];
  } else if (lv === 'civic_hall' || kind === 'school' || kind === 'community') {
    // Civic Hall / Classroom: timber lectern, large chalkboard, study desks & chairs, trophy/archive display case
    mb.addBeveledBox(-2.85, 0.62, -1.65, 0.78, 1.22, 0.62, 0.02, counterWood);
    mb.addQuad(-2.85, 0.66, -1.33, 0.56, 0.34, { color: '#ffffff', mat: MAT.LOGO_DECAL, roughness: 0.45 });
    addCol(-2.85, -1.65, 0.84, 0.68, 'lectern');
    // Framed classroom/civic chalkboard
    mb.addBeveledBox(-3.25, 1.98, backZ + 0.12, 2.35, 1.18, 0.06, 0.02, counterWood);
    mb.addQuad(-3.25, 1.98, backZ + 0.16, 2.18, 1.02, { color: '#1d362c', mat: MAT.CHALKBOARD, roughness: 0.85 });
    // Study/civic desks
    for (const [dx, dz] of [
      [-0.85, -0.35],
      [1.25, -0.35],
    ] as [number, number][]) {
      mb.addBeveledBox(dx, 0.74, dz, 1.52, 0.06, 0.74, 0.015, counterWood);
      for (const lx of [-0.66, 0.66]) {
        mb.addCylinder(dx + lx, 0.36, dz, 0.028, 0.032, 0.72, 8, darkMetal);
      }
      addCol(dx, dz, 1.56, 0.78, 'desk');
      // Chair behind desk (4-leg with cross-stretchers)
      addVenueChair3D(mb, dx, dz + 0.66, Math.PI, { color: signAccent, mat: MAT.FABRIC, roughness: 0.72 }, darkMetal);
    }
    // Trophy / archive display cabinet on right
    mb.addBeveledBox(3.45, 1.18, -1.95, 1.25, 2.32, 0.56, 0.02, counterWood);
    mb.addQuad(3.45, 1.48, -1.66, 1.08, 1.32, { color: '#9ab4ca', mat: MAT.MIRROR, roughness: 0.08 });
    addCol(3.45, -1.95, 1.3, 0.62, 'cabinet');
    addMenuBoard3D(mb, 3.35, 2.25, backZ + 0.12, 1.65, 0.88, interior.trimHex || '#4c3322');
    stations = [
      { id: 'cv_pod', tag: 'work_pulpit', pos: [-2.85, 0, -2.25], yaw: 0.15, isWork: true, zone: 'behind_counter' },
      { id: 'cv_brd', tag: 'work_board', pos: [-3.45, 0, -1.95], yaw: Math.PI, isWork: true, zone: 'floor' },
      { id: 'cv_st1', tag: 'seat_student', pos: [-0.85, 0, 0.31], yaw: Math.PI, seatHeight: 0.48, zone: 'floor' },
      { id: 'cv_st2', tag: 'seat_student', pos: [1.25, 0, 0.31], yaw: Math.PI, seatHeight: 0.48, zone: 'floor' },
      { id: 'cv_arc', tag: 'stand_browse', pos: [3.25, 0, -0.95], yaw: Math.PI, zone: 'floor' },
      { id: 'cv_win', tag: 'stand_window', pos: [0.0, 0, -1.95], yaw: Math.PI, zone: 'floor' },
    ];
  } else if (lv === 'gallery_plinths' || kind === 'museum' || kind === 'culture') {
    // Art Gallery / Museum: white plinths with 3D bronze & crystal sculptures, gallery bench, docent desk
    const plinthWhite: MatSpec = { color: '#ebe8e0', mat: MAT.PLASTER, roughness: 0.42 };
    mb.addBeveledBox(3.15, 0.52, -1.45, 1.95, 1.04, 0.72, 0.02, plinthWhite);
    mb.addQuad(3.15, 0.56, -1.08, 0.84, 0.42, { color: '#ffffff', mat: MAT.LOGO_DECAL, roughness: 0.45 });
    addCol(3.15, -1.45, 2.0, 0.78, 'docent_desk');

    // Left plinth with bronze torus-knot sculpture
    mb.addBeveledBox(-2.95, 0.56, -0.95, 0.78, 1.12, 0.78, 0.02, plinthWhite);
    mb.addTorusKnot(-2.95, 1.48, -0.95, 0.24, 0.065, 2, 3, 28, 8, {
      color: '#b88246',
      mat: MAT.METAL,
      roughness: 0.22,
      metallic: 0.92,
    });
    addCol(-2.95, -0.95, 0.84, 0.84, 'plinth_l');

    // Center-right plinth with faceted crystal sculpture
    mb.addBeveledBox(0.65, 0.56, -1.35, 0.74, 1.12, 0.74, 0.02, plinthWhite);
    mb.addCrystal(0.65, 1.46, -1.35, 0.26, 0.34, 6, {
      color: signAccent,
      mat: MAT.GLASS_BOTTLE,
      roughness: 0.1,
    });
    addCol(0.65, -1.35, 0.8, 0.8, 'plinth_r');

    // Gallery viewing bench
    mb.addBeveledBox(-0.65, 0.44, 0.35, 1.95, 0.12, 0.58, 0.025, { color: '#2b2826', mat: MAT.FABRIC, roughness: 0.65 });
    for (const bx of [-1.42, 0.12]) {
      mb.addBox(bx, 0.2, 0.35, 0.12, 0.4, 0.48, darkMetal);
    }
    addMenuBoard3D(mb, -3.45, 2.15, backZ + 0.12, 1.82, 0.94, '#242428');
    stations = [
      { id: 'gl_doc', tag: 'work_desk', pos: [3.15, 0, -2.18], yaw: 0.05, isWork: true, zone: 'behind_counter' },
      { id: 'gl_art1', tag: 'stand_art', pos: [-2.15, 0, -0.35], yaw: -2.2, zone: 'floor' },
      { id: 'gl_art2', tag: 'stand_art', pos: [1.45, 0, -0.65], yaw: -2.4, zone: 'floor' },
      { id: 'gl_bnc', tag: 'seat_bench', pos: [-0.65, 0, 0.35], yaw: Math.PI, seatHeight: 0.48, zone: 'floor' },
      { id: 'gl_win', tag: 'stand_window', pos: [-0.15, 0, -1.95], yaw: Math.PI, zone: 'floor' },
    ];
  } else if (lv === 'studio_office' || kind === 'office') {
    // Creative Studio Office: reception/ops counter, dual-monitor workstations, wall whiteboard, credenza
    mb.addBeveledBox(2.95, 0.52, -1.25, 2.35, 1.04, 0.82, 0.025, counterWood);
    mb.addBeveledBox(2.95, 1.06, -1.22, 2.46, 0.07, 0.92, 0.015, counterTop);
    addCol(2.95, -1.25, 2.4, 0.88, 'counter');
    mb.addQuad(2.95, 0.56, -0.83, 0.88, 0.44, { color: '#ffffff', mat: MAT.LOGO_DECAL, roughness: 0.45 });

    // Large studio whiteboard on back-left
    mb.addBeveledBox(-3.35, 1.95, backZ + 0.12, 2.25, 1.15, 0.05, 0.015, darkMetal);
    mb.addQuad(-3.35, 1.95, backZ + 0.155, 2.12, 1.02, { color: '#eef2f5', mat: MAT.PLASTER, roughness: 0.3 });

    // Collaborative studio worktable with dual glowing monitors
    mb.addBeveledBox(-0.65, 0.75, -0.45, 2.35, 0.07, 1.05, 0.02, counterWood);
    for (const lx of [-1.65, 0.35]) {
      for (const lz of [-0.85, -0.05]) {
        mb.addCylinder(lx, 0.36, lz, 0.032, 0.038, 0.72, 8, darkMetal);
      }
    }
    addCol(-0.65, -0.45, 2.38, 1.08, 'worktable');
    mb.addQuad(-1.15, 1.16, -0.68, 0.74, 0.42, { color: '#ffffff', mat: MAT.SCREEN, anim: 1.4 });
    mb.addQuad(-0.15, 1.16, -0.68, 0.74, 0.42, { color: '#ffffff', mat: MAT.SCREEN, anim: 2.2 });
    // Ergonomic studio chair (4-leg with cross-stretchers)
    addVenueChair3D(mb, -0.65, 0.32, Math.PI, { color: signAccent, mat: MAT.FABRIC, roughness: 0.72 }, darkMetal);
    // Low credenza on left
    mb.addBeveledBox(-3.55, 0.42, -1.85, 1.85, 0.82, 0.52, 0.02, counterWood);
    addCol(-3.55, -1.85, 1.9, 0.56, 'credenza');
    stations = [
      { id: 'of_cnt', tag: 'work_desk', pos: [2.95, 0, -2.02], yaw: 0.06, isWork: true, zone: 'behind_counter' },
      { id: 'of_brd', tag: 'work_board', pos: [-3.25, 0, -1.15], yaw: Math.PI, isWork: true, zone: 'floor' },
      { id: 'of_st1', tag: 'seat_study', pos: [-0.65, 0, 0.32], yaw: Math.PI, seatHeight: 0.5, zone: 'floor' },
      { id: 'of_br1', tag: 'stand_browse', pos: [2.55, 0, -0.18], yaw: Math.PI, zone: 'floor' },
      { id: 'of_win', tag: 'stand_window', pos: [0.0, 0, -1.95], yaw: Math.PI, zone: 'floor' },
    ];
  } else if (lv === 'artisan_boutique') {
    // Artisan Boutique: brass clothing display rack, marble centerpiece island, leaning mirror, checkout counter
    mb.addBeveledBox(2.95, 0.52, -1.25, 2.25, 1.04, 0.78, 0.025, counterWood);
    mb.addBeveledBox(2.95, 1.06, -1.22, 2.36, 0.07, 0.88, 0.015, counterTop);
    mb.addQuad(2.95, 0.56, -0.85, 0.86, 0.42, { color: '#ffffff', mat: MAT.LOGO_DECAL, roughness: 0.45 });
    addCol(2.95, -1.25, 2.3, 0.84, 'counter');

    // Brass clothing/goods display rack on left
    for (const rx of [-3.95, -2.35]) {
      mb.addCylinder(rx, 0.88, -1.35, 0.022, 0.022, 1.72, 8, brassMat);
    }
    mb.addCylinder(-3.15, 1.72, -1.35, 0.022, 0.022, 1.65, 8, brassMat, [0, 0, Math.PI * 0.5]);
    const garmentColors = [signAccent, '#d8cfc0', '#3a4e62', '#8c4c3e', '#526854'];
    for (let g = 0; g < 5; g++) {
      mb.addBeveledBox(-3.75 + g * 0.3, 1.24, -1.35, 0.16, 0.78, 0.38, 0.02, {
        color: garmentColors[(seed + g) % garmentColors.length],
        mat: MAT.FABRIC,
        roughness: 0.78,
      });
    }
    addCol(-3.15, -1.35, 1.7, 0.54, 'rack');

    // Central marble display island with ceramics & folded textiles
    addAreaRug(mb, -0.35, -0.35, 2.6, 1.9, shiftHue(signAccent, 0.03, 0.4, 0.52));
    mb.addBeveledBox(-0.35, 0.44, -0.35, 1.55, 0.86, 0.86, 0.025, counterTop);
    mb.addLathe(-0.72, 0.88, -0.35, [[0.08, 0], [0.14, 0.16], [0.09, 0.32]], 12, {
      color: '#c87c54',
      mat: MAT.CERAMIC,
      roughness: 0.24,
    });
    mb.addBeveledBox(0.05, 0.94, -0.35, 0.44, 0.12, 0.38, 0.02, { color: signAccent, mat: MAT.FABRIC, roughness: 0.8 });
    addCol(-0.35, -0.35, 1.6, 0.92, 'island');

    // Leaning full-length brass mirror
    mb.addBeveledBox(-4.15, 1.05, 0.15, 0.82, 1.92, 0.06, 0.02, brassMat, [-0.1, 0.42, 0]);
    mb.addQuad(-4.11, 1.05, 0.19, 0.72, 1.8, { color: '#9ab4ca', mat: MAT.MIRROR, roughness: 0.04 }, [-0.1, 0.42, 0]);
    addMenuBoard3D(mb, -3.45, 2.2, backZ + 0.12, 1.72, 0.88, interior.trimHex || '#4c3322');
    stations = [
      { id: 'bt_cnt', tag: 'work_counter', pos: [2.95, 0, -2.02], yaw: 0.06, isWork: true, zone: 'behind_counter' },
      { id: 'bt_rck', tag: 'work_shelf', pos: [-3.15, 0, -0.55], yaw: Math.PI, isWork: true, zone: 'floor' },
      { id: 'bt_br1', tag: 'stand_browse', pos: [-0.35, 0, 0.48], yaw: Math.PI, zone: 'floor' },
      { id: 'bt_br2', tag: 'stand_browse', pos: [2.55, 0, -0.18], yaw: Math.PI, zone: 'floor' },
      { id: 'bt_win', tag: 'stand_window', pos: [0.0, 0, -1.95], yaw: Math.PI, zone: 'floor' },
    ];
  } else {
    // Bespoke Indie Bookstore / Library (`indie_stacks`) OR Co-op Market / Grocery (`coop_aisles`)
    mb.addBeveledBox(2.95, 0.52, -1.25, 2.35, 1.04, 0.82, 0.025, counterWood);
    mb.addBeveledBox(2.95, 1.06, -1.22, 2.46, 0.07, 0.92, 0.015, counterTop);
    addCol(2.95, -1.25, 2.4, 0.88, 'counter');
    mb.addQuad(2.95, 0.56, -0.83, 0.88, 0.44, { color: '#ffffff', mat: MAT.LOGO_DECAL, roughness: 0.45 });

    if (kind === 'bookstore' || kind === 'library' || lv === 'indie_stacks') {
      const bookPal = ['#8c3b32', '#2f4d6b', '#3e6347', '#b5843d', '#5c4266', '#c8beaa', signAccent];
      for (let si = 0; si < 2; si++) {
        const sx = si === 0 ? -3.65 : -2.15;
        mb.addBeveledBox(sx, 1.35, -2.25, 1.32, 2.65, 0.46, 0.02, counterWood);
        for (let r = 0; r < 4; r++) {
          const shelfY = 0.36 + r * 0.58;
          mb.addBox(sx, shelfY, -2.12, 1.22, 0.03, 0.34, counterWood);
          for (let b = 0; b < 9; b++) {
            const bh = 0.21 + ((b * 7 + r * 3 + si * 5) % 4) * 0.032;
            const bx = sx - 0.5 + b * 0.125;
            mb.addBox(bx, shelfY + 0.015 + bh * 0.5, -2.11, 0.095, bh, 0.22, {
              color: bookPal[(b + r * 3 + si * 2) % bookPal.length],
              mat: MAT.MATTE,
              roughness: 0.68,
            });
          }
        }
      }
      // Reading table + green-shaded banker's lamp + woven rug
      addAreaRug(mb, -0.35, -0.15, 2.7, 2.0, shiftHue(signAccent, 0, 0.42, 0.38));
      mb.addBeveledBox(-0.35, 0.75, -0.45, 2.05, 0.07, 0.98, 0.02, counterWood);
      for (const lx of [-1.2, 0.5]) {
        for (const lz of [-0.82, -0.08]) {
          mb.addCylinder(lx, 0.36, lz, 0.032, 0.038, 0.72, 8, darkMetal);
        }
      }
      // Banker's desk lamp
      mb.addCylinder(-0.95, 0.94, -0.55, 0.018, 0.018, 0.32, 8, brassMat);
      mb.addBeveledBox(-0.95, 1.12, -0.55, 0.28, 0.12, 0.16, 0.02, {
        color: '#2e7d4a',
        mat: MAT.EMISSIVE,
        emissive: 1.1,
      });
      addVenueChair3D(mb, -0.35, 0.25, Math.PI, { color: signAccent, mat: MAT.FABRIC, roughness: 0.72 }, darkMetal);
    } else {
      // Farmstead / Co-op Market Display Crates + Illuminated Glass-Front Cooler Wall
      for (let c = 0; c < 3; c++) {
        const cx = -3.65 + c * 1.42;
        mb.addBeveledBox(cx, 0.42, -0.95, 1.12, 0.82, 0.84, 0.02, counterWood);
        addCol(cx, -0.95, 1.16, 0.88, `crate_${c}`);
        for (let f = 0; f < 6; f++) {
          mb.addEllipsoid(
            cx - 0.28 + (f % 3) * 0.28,
            0.88,
            -1.08 + Math.floor(f / 3) * 0.26,
            0.11,
            0.09,
            0.11,
            8,
            6,
            {
              color: f % 2 === 0 ? signAccent : '#65a352',
              mat: MAT.MATTE,
              roughness: 0.45,
            },
          );
        }
      }
      // Illuminated refrigerated cooler cabinet on back-left
      mb.addBeveledBox(-3.35, 1.18, backZ + 0.34, 2.25, 2.28, 0.62, 0.02, darkMetal);
      mb.addQuad(-3.35, 1.24, backZ + 0.66, 2.02, 1.85, { color: '#cfe8f5', mat: MAT.MIRROR, roughness: 0.06 });
    }
    addMenuBoard3D(mb, -3.45, 2.15, backZ + 0.12, 1.82, 0.94, interior.trimHex || '#4c3322');
    stations = [
      { id: 'gn_cnt', tag: 'work_counter', pos: [2.95, 0, -2.02], yaw: 0.06, isWork: true, zone: 'behind_counter' },
      { id: 'gn_shf', tag: 'work_shelf', pos: [-3.25, 0, -1.65], yaw: Math.PI, isWork: true, zone: 'floor' },
      { id: 'gn_br1', tag: 'stand_browse', pos: [-2.15, 0, 0.15], yaw: Math.PI, zone: 'floor' },
      { id: 'gn_br2', tag: 'stand_browse', pos: [2.55, 0, -0.18], yaw: Math.PI, zone: 'floor' },
      { id: 'gn_st1', tag: 'seat_study', pos: [-0.35, 0, 0.25], yaw: Math.PI, seatHeight: 0.5, zone: 'floor' },
      { id: 'gn_win', tag: 'stand_window', pos: [0.0, 0, -1.95], yaw: Math.PI, zone: 'floor' },
    ];
  }

  // 7. CL3 Per-Place Seeded Interior Variation (wainscot millwork, gallery art layouts,
  //    elevated signature wall-shelf vignettes, botanicals & fixture drops — zero floor colliders!)
  const wainscotStyle = h1 % 4;
  const sideWallL = -roomW * 0.5 + 0.255;
  const sideWallR = roomW * 0.5 - 0.255;
  if (wainscotStyle === 0) {
    // Recessed craftsman wainscot panels (3..5 bays per side wall)
    const bays = 3 + (h2 % 3);
    const span = 3.8;
    const step = span / bays;
    mb.addBox(sideWallL, 0.98, sideCz, 0.045, 0.055, sideD - 0.2, trimSpec);
    mb.addBox(sideWallR, 0.98, sideCz, 0.045, 0.055, sideD - 0.2, trimSpec);
    for (let b = 0; b < bays; b++) {
      const pz = -2.1 + (b + 0.5) * step;
      mb.addBeveledBox(sideWallL, 0.56, pz, 0.03, 0.52, step * 0.78, 0.01, trimSpec);
      mb.addBeveledBox(sideWallR, 0.56, pz, 0.03, 0.52, step * 0.78, 0.01, trimSpec);
    }
  } else if (wainscotStyle === 1) {
    // Vertical beadboard / batten strips along lower side walls (6..9 battens)
    const battens = 6 + (h2 % 4);
    mb.addBox(sideWallL, 1.04, sideCz, 0.05, 0.05, sideD - 0.2, trimSpec);
    mb.addBox(sideWallR, 1.04, sideCz, 0.05, 0.05, sideD - 0.2, trimSpec);
    for (let b = 0; b < battens; b++) {
      const pz = -2.2 + (b / Math.max(1, battens - 1)) * 3.9;
      mb.addBox(sideWallL, 0.54, pz, 0.028, 0.86, 0.045, trimSpec);
      mb.addBox(sideWallR, 0.54, pz, 0.028, 0.86, 0.045, trimSpec);
    }
  } else if (wainscotStyle === 2) {
    // Picture-frame dado rail + upper frieze molding
    mb.addBox(sideWallL, 1.08, sideCz, 0.05, 0.06, sideD - 0.2, trimSpec);
    mb.addBox(sideWallR, 1.08, sideCz, 0.05, 0.06, sideD - 0.2, trimSpec);
    mb.addBox(sideWallL, 3.05, sideCz, 0.04, 0.045, sideD - 0.2, trimSpec);
    mb.addBox(sideWallR, 3.05, sideCz, 0.04, 0.045, sideD - 0.2, trimSpec);
  } else {
    // Modern double-reveal shadow-gap rail
    for (const ry of [0.88, 0.98]) {
      mb.addBox(sideWallL, ry, sideCz, 0.038, 0.032, sideD - 0.2, trimSpec);
      mb.addBox(sideWallR, ry, sideCz, 0.038, 0.032, sideD - 0.2, trimSpec);
    }
  }

  // Seeded corner planters (varied side presence + subtle Z offset along wall margin)
  const leftX = -roomW * 0.5 + 0.58;
  const rightX = roomW * 0.5 - 0.58;
  const plantMode = h3 % 4;
  if (plantMode !== 1 || kind === 'hotel' || kind === 'cafe') {
    addPottedPlant(mb, leftX, 1.34 + ((seed >>> 3) % 4) * 0.06, 0.86 + ((seed >>> 5) % 4) * 0.08, seed);
  }
  if (plantMode !== 2 || kind === 'hotel' || kind === 'office') {
    addPottedPlant(mb, rightX, 1.32 + ((h1 >>> 4) % 4) * 0.06, 0.84 + ((h1 >>> 7) % 4) * 0.08, seed + 17);
  }

  // Multi-layout Framed Local Art Gallery on side walls (avoiding right-wall window when hasIntDepth)
  const framePalette = [trimHexVaried, '#cfa84e', '#1e2228', '#6b4a2e'];
  const artFrameHex = framePalette[(h1 >>> 8) % framePalette.length];
  const isGiltFrame = (h1 >>> 8) % framePalette.length === 1;
  const artTintA = shiftHue(signAccent, 18 + (seed % 29), 0.65, 0.85);
  const artTintB = shiftHue(brand.secondaryHex || '#d8cfc0', -22 - (h2 % 25), 0.58, 0.82);
  const artTintC = shiftHue(signAccent, -42 + (h3 % 31), 0.52, 0.78);
  const artAnimBase = (seed % 97) * 0.13;
  const artLayout = (h2 >>> 3) % 5;
  const lxArt = -roomW * 0.5 + 0.27;
  const rxArt = roomW * 0.5 - 0.27;

  if (artLayout === 0) {
    addFramedArt(mb, lxArt, 1.94, -0.65, 1.12, 0.82, Math.PI * 0.5, artFrameHex, artTintA, artAnimBase, isGiltFrame);
  } else if (artLayout === 1) {
    // Curated salon pair
    addFramedArt(mb, lxArt, 1.98, -1.02, 0.88, 0.70, Math.PI * 0.5, artFrameHex, artTintA, artAnimBase, isGiltFrame);
    addFramedArt(mb, lxArt, 1.88, 0.18, 0.72, 0.94, Math.PI * 0.5, artFrameHex, artTintB, artAnimBase + 2.1, isGiltFrame);
  } else if (artLayout === 2) {
    // Symmetrical 3-piece gallery triptych
    for (let t = 0; t < 3; t++) {
      addFramedArt(
        mb,
        lxArt,
        1.94,
        -1.35 + t * 0.82,
        0.60,
        0.78,
        Math.PI * 0.5,
        artFrameHex,
        t === 1 ? artTintB : artTintA,
        artAnimBase + t * 1.7,
        isGiltFrame,
      );
    }
  } else if (artLayout === 3) {
    // Stacked vertical diptych + companion portrait
    addFramedArt(mb, lxArt, 2.28, -0.88, 0.76, 0.52, Math.PI * 0.5, artFrameHex, artTintA, artAnimBase, isGiltFrame);
    addFramedArt(mb, lxArt, 1.56, -0.88, 0.76, 0.52, Math.PI * 0.5, artFrameHex, artTintC, artAnimBase + 1.3, isGiltFrame);
    addFramedArt(mb, lxArt, 1.92, 0.22, 0.68, 0.88, Math.PI * 0.5, artFrameHex, artTintB, artAnimBase + 3.4, isGiltFrame);
  } else {
    // Statement panorama + brass museum placard
    addFramedArt(mb, lxArt, 1.96, -0.45, 1.44, 0.84, Math.PI * 0.5, artFrameHex, artTintA, artAnimBase, isGiltFrame);
    mb.addBox(lxArt + 0.015, 1.38, -0.45, 0.02, 0.10, 0.28, brassMat);
  }

  if (!hasIntDepth) {
    const rightArtCount = 1 + ((h3 >>> 2) % 3); // 1..3 frames on right wall
    for (let r = 0; r < rightArtCount; r++) {
      const rz = rightArtCount === 1 ? -0.55 : -1.25 + r * (1.8 / Math.max(1, rightArtCount - 1));
      const rw = rightArtCount === 1 ? 1.14 : 0.74;
      const rh = r % 2 === 0 ? 0.82 : 0.68;
      addFramedArt(
        mb,
        rxArt,
        1.92 + (r % 2) * 0.06,
        rz,
        rw,
        rh,
        -Math.PI * 0.5,
        artFrameHex,
        r % 2 === 0 ? artTintB : artTintC,
        artAnimBase + 5.1 + r * 1.9,
        isGiltFrame,
      );
    }
  }

  // Optional live wall clock on upper left wall (`MAT.CLOCK`) for 50% of venues
  if ((h2 >>> 7) & 1) {
    mb.addCylinder(lxArt + 0.02, 2.74, 0.95, 0.24, 0.24, 0.05, 18, trimSpec, [0, 0, Math.PI * 0.5]);
    mb.addQuad(lxArt + 0.05, 2.74, 0.95, 0.42, 0.42, { color: '#f0ebe0', mat: MAT.CLOCK, roughness: 0.32 }, [0, Math.PI * 0.5, 0]);
  }

  // Signature elevated wall-corbel vignette (mounted at y = 1.46 on forward left wall — zero floor footprint!)
  const sigProp = (h3 >>> 5) % 5;
  const shX = -roomW * 0.5 + 0.35;
  const shY = 1.44;
  const shZ = 0.92;
  if (sigProp === 0) {
    // Floating corbel ledge + artisanal ceramic amphora vase
    mb.addBeveledBox(shX, shY, shZ, 0.22, 0.04, 0.64, 0.01, trimSpec);
    mb.addLathe(
      shX + 0.02,
      shY + 0.02,
      shZ,
      [
        [0.0, 0.0],
        [0.06, 0.0],
        [0.095, 0.11],
        [0.055, 0.22],
        [0.07, 0.27],
      ],
      12,
      { color: artTintA, mat: MAT.CERAMIC, roughness: 0.18 },
    );
  } else if (sigProp === 1) {
    // Floating ledge + stacked local history volumes (2..4 books) + brass candle
    mb.addBeveledBox(shX, shY, shZ, 0.22, 0.04, 0.72, 0.01, trimSpec);
    const bCount = 2 + (h1 % 3);
    for (let bk = 0; bk < bCount; bk++) {
      mb.addBox(
        shX + 0.02,
        shY + 0.045 + bk * 0.042,
        shZ - 0.12,
        0.16,
        0.038,
        0.24 - bk * 0.015,
        { color: bk % 2 === 0 ? artTintA : artTintB, mat: MAT.MATTE, roughness: 0.66 },
      );
    }
    mb.addCylinder(shX + 0.02, shY + 0.07, shZ + 0.18, 0.024, 0.024, 0.10, 8, { color: '#f2ead8', mat: MAT.CERAMIC, roughness: 0.4 });
    mb.addEllipsoid(shX + 0.02, shY + 0.14, shZ + 0.18, 0.016, 0.036, 0.016, 8, 6, {
      color: '#ffbe52',
      mat: MAT.FLAME,
      emissive: 2.0,
      anim: (seed % 19) * 0.3,
    });
  } else if (sigProp === 2) {
    // Brass wall rail + curated reserve glass bottles (3..5 bottles)
    mb.addBeveledBox(shX, shY, shZ, 0.20, 0.035, 0.78, 0.01, brassMat);
    const botCount = 3 + (h2 % 3);
    for (let b = 0; b < botCount; b++) {
      const bz = shZ - 0.28 + (b / Math.max(1, botCount - 1)) * 0.56;
      mb.addCylinder(shX + 0.02, shY + 0.13, bz, 0.03, 0.022, 0.22, 8, {
        color: b % 2 === 0 ? '#c87c32' : '#2e6b4e',
        mat: MAT.GLASS_BOTTLE,
        roughness: 0.12,
        emissive: 0.55,
      });
    }
  } else if (sigProp === 3) {
    // Architectural fluted timber acoustic wall slats (4..7 fins)
    const fins = 4 + (h1 % 4);
    for (let f = 0; f < fins; f++) {
      mb.addBox(lxArt + 0.018, 1.85, shZ - 0.26 + f * 0.09, 0.032, 1.18, 0.042, trimSpec);
    }
  } else {
    // Convex gilt brass parlor mirror medallion
    mb.addTorus(lxArt + 0.025, 1.88, shZ, 0.28, 0.028, 20, 8, brassMat, [0, 0, Math.PI * 0.5]);
    mb.addDisk(lxArt + 0.03, 1.88, shZ, 0.26, 0.26, 20, { color: '#9ab4ca', mat: MAT.MIRROR, roughness: 0.05 }, [0, 0, -Math.PI * 0.5]);
  }

  // 8. Venue-Kind & bp.key Specific Overhead / Wall Micro-Props (y > 1.25 — ZERO floor colliders!)
  const copperSpec: MatSpec = { color: '#c87242', mat: MAT.METAL, roughness: 0.20, metallic: 0.90 };
  if (kind === 'restaurant' || kind === 'bakery') {
    // Hanging Wrought-Iron & Copper Pan Rack on upper right/back kitchen zone (y = 2.52) + Specials Chalkboard
    const rackX = 2.65 + (((h1 >>> 3) % 3) - 1) * 0.18;
    const rackZ = -1.65;
    mb.addBeveledBox(rackX, 2.62, rackZ, 1.36, 0.045, 0.48, 0.01, darkMetal);
    for (const rx of [-0.56, 0.56]) {
      mb.addCylinder(rackX + rx, (wallH + 2.62) * 0.5, rackZ, 0.012, 0.012, wallH - 2.62, 6, darkMetal, undefined, false, false);
    }
    const panCount = 3 + (seed % 2);
    for (let pn = 0; pn < panCount; pn++) {
      const px = rackX - 0.44 + (pn / Math.max(1, panCount - 1)) * 0.88;
      const panR = 0.105 + (pn % 2) * 0.024;
      mb.addLimb([px, 2.60, rackZ], [px, 2.40, rackZ], 0.008, 0.007, 5, brassMat, false);
      mb.addCylinder(px, 2.28, rackZ, panR, panR, 0.048, 8, copperSpec, [Math.PI * 0.5, 0, 0]);
    }
    // Side-wall hand-lettered daily specials chalkboard
    mb.addBeveledBox(lxArt + 0.015, 1.48, -1.92, 0.04, 0.72, 0.54, 0.01, trimSpec);
    mb.addQuad(lxArt + 0.04, 1.48, -1.92, 0.46, 0.62, { color: '#1f2b24', mat: MAT.CHALKBOARD, roughness: 0.88, anim: 1.0 }, [0, Math.PI * 0.5, 0]);
  } else if (kind === 'bar') {
    // Suspended Brass Stemware Rack with Crystal Glasses + Vintage Local Brewery/Bourbon Memorabilia Plaque
    const gRackX = lv === 'island_bar' ? -2.65 : -2.95;
    const gRackZ = -0.82;
    mb.addBeveledBox(gRackX, 2.54, gRackZ, 1.48, 0.04, 0.46, 0.01, brassMat);
    for (const rx of [-0.62, 0.62]) {
      mb.addCylinder(gRackX + rx, (wallH + 2.54) * 0.5, gRackZ, 0.011, 0.011, wallH - 2.54, 6, brassMat, undefined, false, false);
    }
    for (let gl = 0; gl < 5; gl++) {
      const gx = gRackX - 0.52 + gl * 0.26;
      mb.addCylinder(gx, 2.43, gRackZ, 0.036, 0.010, 0.14, 8, {
        color: '#dcebf2',
        mat: MAT.GLASS_BOTTLE,
        roughness: 0.06,
        emissive: 0.30,
      });
    }
    mb.addBeveledBox(lxArt + 0.015, 2.66, -1.75, 0.04, 0.56, 0.74, 0.01, brassMat);
    mb.addQuad(lxArt + 0.04, 2.66, -1.75, 0.66, 0.48, { color: '#241c18', mat: MAT.CHALKBOARD, roughness: 0.85, anim: 1.0 }, [0, Math.PI * 0.5, 0]);
  } else if (kind === 'cafe') {
    // Roast-Origin Chalkboard Specials + Brass Coffee Canister & Dripper Wall Ledge
    mb.addBeveledBox(lxArt + 0.015, 2.62, -1.78, 0.04, 0.62, 0.82, 0.01, trimSpec);
    mb.addQuad(lxArt + 0.04, 2.62, -1.78, 0.72, 0.52, { color: '#212b26', mat: MAT.CHALKBOARD, roughness: 0.88, anim: 1.0 }, [0, Math.PI * 0.5, 0]);
    mb.addBeveledBox(lxArt + 0.09, 1.38, -1.78, 0.18, 0.035, 0.76, 0.008, trimSpec);
    for (let cj = 0; cj < 3; cj++) {
      mb.addCylinder(lxArt + 0.10, 1.46, -1.98 + cj * 0.20, 0.042, 0.042, 0.12, 8, {
        color: cj === 1 ? signAccent : '#efe8dc',
        mat: MAT.CERAMIC,
        roughness: 0.22,
      });
    }
  } else if (kind === 'health') {
    // Tiered Vintage Glass Apothecary Specimen Jars on Brass Wall Brackets
    const jarPalette = ['#2d5e7c', '#b8782e', '#2f6e52', '#d8e6ec'];
    for (const tierY of [1.48, 1.86]) {
      mb.addBeveledBox(lxArt + 0.09, tierY, -1.82, 0.18, 0.032, 0.86, 0.008, brassMat);
      for (let jr = 0; jr < 4; jr++) {
        const jz = -2.12 + jr * 0.20;
        mb.addCylinder(lxArt + 0.10, tierY + 0.10, jz, 0.040, 0.038, 0.16, 8, {
          color: jarPalette[(seed + jr) % jarPalette.length],
          mat: MAT.GLASS_BOTTLE,
          roughness: 0.10,
          emissive: 0.35,
        });
        mb.addEllipsoid(lxArt + 0.10, tierY + 0.195, jz, 0.022, 0.022, 0.022, 6, 5, brassMat);
      }
    }
  } else {
    // Framed Local Heritage Memorabilia Plaque + Brass Accent Rail on Upper Forward Pier
    const memZ = -1.82;
    addFramedArt(mb, lxArt, 2.58, memZ, 0.62, 0.48, Math.PI * 0.5, '#cfa84e', artTintC, artAnimBase + 8.3, true);
    mb.addBox(lxArt + 0.02, 2.24, memZ, 0.02, 0.09, 0.26, brassMat);
  }

  // 9. Overhead blueprint lighting rig (with subtle per-venue drop height offset)
  const fixtureDropY = wallH - 0.68 - ((h3 >>> 8) % 4) * 0.035;
  addBlueprintFixtureLight(
    mb,
    vb,
    lights,
    interior.lightingFixture,
    -2.25,
    fixtureDropY,
    -0.45,
    wallH,
    signAccent,
    interior.lightKelvin,
    coneAlpha,
  );
  addBlueprintFixtureLight(
    mb,
    vb,
    lights,
    interior.lightingFixture,
    2.25,
    fixtureDropY,
    -0.45,
    wallH,
    signAccent,
    interior.lightKelvin,
    coneAlpha,
  );
  emitters.push({ pos: [0, 2.1, -0.4], kind: 'dust' });

  mainPos = [0.05, 0, 0.65];
  mainYaw = 0.1;
  walkLaneZ = 0.76;

  return {
    mainPos,
    mainYaw,
    walkLaneZ,
    npcSlots,
    stations,
    colliders,
    surfaces,
    roomBounds,
    signIsNeon,
    signAccent,
  };
}
