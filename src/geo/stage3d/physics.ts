/**
 * Pure Mathematical Fixed-Timestep 3D Physics Engine (`physics.ts`) for AI Town TV · Carolinas.
 *
 * Zero external dependencies, < 0.4 ms/frame CPU budget at 60 FPS:
 *  - P1: Stateful Actor Dynamics + Social-Force Repulsion + Capsule-vs-AABB Furniture Collisions
 *  - P2: 4-Node Position-Based Verlet Chains for Hair, Ponytails, Scarves & Apron Hems
 *  - P3: Velocity-Coupled Zero-Slide Gait Phase + Acceleration Lean & Turn Banking
 *  - P4: Stateful 3D Particle Integrator (Gravity Rain + Ground Splashes, Buoyant Trailing Steam, Dust, Fireflies)
 *  - P5: 2-DOF Damped Spherical Pendulums for Hanging Lamps & Chandeliers
 *  - P6: Critically-Damped 2nd-Order Spring Camera + Indoor Room-Wall Clamping
 *  - T1: Pooled Projectile Integrator (gravity + quadratic drag, bounce, walls, props, actors)
 */

import { clamp, hashFloat, type Vec3 } from './math';
import { CrowdTieBreaker, SpatialHash } from './crowd';
import { gaitStridePerCycle } from './characters';

export const CollisionLayer = {
  WALL: 1,
  FURNITURE: 2,
  PROP: 4,
  ACTOR: 8,
  VEHICLE: 16,
  DEBRIS: 32,
} as const;

export type CollisionLayerMask = number;

export const DEFAULT_COLLIDER_LAYER = CollisionLayer.WALL | CollisionLayer.FURNITURE;
export const DEFAULT_COLLIDER_MASK =
  CollisionLayer.ACTOR | CollisionLayer.PROP | CollisionLayer.VEHICLE | CollisionLayer.DEBRIS;
export const DEFAULT_ACTOR_MASK =
  CollisionLayer.WALL | CollisionLayer.FURNITURE | CollisionLayer.PROP | CollisionLayer.VEHICLE;

export type BoxCollider2D = {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  tag?: string;
  layer?: number;
  mask?: number;
};

export function layersCollide(layerA: number, maskA: number, layerB: number, maskB: number): boolean {
  return (layerA & maskB) !== 0 && (layerB & maskA) !== 0;
}

export type CircleAABBHit2D = {
  x: number;
  z: number;
  hit: boolean;
  nx: number;
  nz: number;
  penetration: number;
};

/**
 * Uniform 1.5 m X/Z spatial grid indexing `BoxCollider2D[]` by integer index without cloning
 * or duplicating collider objects. Uses stamped flat typed-array buckets for O(1) rebuilds
 * and zero-allocation deduplicated queries.
 */
export class Broadphase {
  readonly cellSize: number;
  private readonly invCellSize: number;
  private static readonly BUCKETS = 4096;
  private static readonly BUCKET_MASK = Broadphase.BUCKETS - 1;

  private colliders: readonly BoxCollider2D[] = [];
  private readonly cellStamp = new Int32Array(Broadphase.BUCKETS);
  private readonly cellHead = new Int32Array(Broadphase.BUCKETS);
  private nodeCollider = new Int32Array(256);
  private nodeNext = new Int32Array(256);
  private nodeCx = new Int32Array(256);
  private nodeCz = new Int32Array(256);
  private seenStamp = new Int32Array(64);

  private buildStamp = 1;
  private queryStamp = 1;
  private nodeCount = 0;
  private activeCellCount = 0;

  constructor(cellSize = 1.5) {
    this.cellSize = Math.max(0.25, cellSize);
    this.invCellSize = 1 / this.cellSize;
  }

  get colliderCount(): number {
    return this.colliders.length;
  }

  get cellCount(): number {
    return this.activeCellCount;
  }

  get entryCount(): number {
    return this.nodeCount;
  }

  clear(): void {
    this.colliders = [];
    this.nodeCount = 0;
    this.activeCellCount = 0;
    this.nextBuildStamp();
  }

  private nextBuildStamp(): void {
    this.buildStamp = (this.buildStamp + 1) | 0;
    if (this.buildStamp <= 0) {
      this.cellStamp.fill(0);
      this.buildStamp = 1;
    }
  }

  private nextQueryStamp(): void {
    this.queryStamp = (this.queryStamp + 1) | 0;
    if (this.queryStamp <= 0) {
      this.seenStamp.fill(0);
      this.queryStamp = 1;
    }
  }

  private ensureNodeCapacity(needed: number): void {
    if (needed <= this.nodeCollider.length) return;
    let nextLen = this.nodeCollider.length * 2;
    while (nextLen < needed) nextLen *= 2;
    const nc = new Int32Array(nextLen);
    const nn = new Int32Array(nextLen);
    const ncx = new Int32Array(nextLen);
    const ncz = new Int32Array(nextLen);
    nc.set(this.nodeCollider);
    nn.set(this.nodeNext);
    ncx.set(this.nodeCx);
    ncz.set(this.nodeCz);
    this.nodeCollider = nc;
    this.nodeNext = nn;
    this.nodeCx = ncx;
    this.nodeCz = ncz;
  }

  private hashCell(cx: number, cz: number): number {
    return (Math.imul(cx, 73856093) ^ Math.imul(cz, 19349663)) & Broadphase.BUCKET_MASK;
  }

  build(colliders: readonly BoxCollider2D[]): void {
    this.colliders = colliders;
    this.nodeCount = 0;
    this.activeCellCount = 0;
    this.nextBuildStamp();

    if (colliders.length > this.seenStamp.length) {
      let nextSeen = this.seenStamp.length * 2;
      while (nextSeen < colliders.length) nextSeen *= 2;
      this.seenStamp = new Int32Array(nextSeen);
      this.queryStamp = 1;
    }

    const inv = this.invCellSize;
    const stamp = this.buildStamp;

    // Insert in reverse collider order so linked-list traversal preserves original ascending order
    for (let i = colliders.length - 1; i >= 0; i--) {
      const b = colliders[i];
      const minCx = Math.floor(b.minX * inv);
      const maxCx = Math.floor(b.maxX * inv);
      const minCz = Math.floor(b.minZ * inv);
      const maxCz = Math.floor(b.maxZ * inv);
      const spanCells = (maxCx - minCx + 1) * (maxCz - minCz + 1);
      this.ensureNodeCapacity(this.nodeCount + Math.max(1, spanCells));

      for (let cz = minCz; cz <= maxCz; cz++) {
        for (let cx = minCx; cx <= maxCx; cx++) {
          const slot = this.hashCell(cx, cz);
          if (this.cellStamp[slot] !== stamp) {
            this.cellStamp[slot] = stamp;
            this.cellHead[slot] = -1;
            this.activeCellCount++;
          }
          const n = this.nodeCount++;
          this.nodeCollider[n] = i;
          this.nodeCx[n] = cx;
          this.nodeCz[n] = cz;
          this.nodeNext[n] = this.cellHead[slot];
          this.cellHead[slot] = n;
        }
      }
    }
  }

  query(
    minX: number,
    minZ: number,
    maxX: number,
    maxZ: number,
    mask?: number,
    out?: BoxCollider2D[],
  ): BoxCollider2D[] {
    const res = out ?? [];
    res.length = 0;
    if (this.colliders.length === 0 || this.nodeCount === 0) return res;

    this.nextQueryStamp();
    const qStamp = this.queryStamp;
    const bStamp = this.buildStamp;
    const inv = this.invCellSize;
    const minCx = Math.floor(minX * inv);
    const maxCx = Math.floor(maxX * inv);
    const minCz = Math.floor(minZ * inv);
    const maxCz = Math.floor(maxZ * inv);

    for (let cz = minCz; cz <= maxCz; cz++) {
      for (let cx = minCx; cx <= maxCx; cx++) {
        const slot = this.hashCell(cx, cz);
        if (this.cellStamp[slot] !== bStamp) continue;
        let n = this.cellHead[slot];
        while (n !== -1) {
          if (this.nodeCx[n] === cx && this.nodeCz[n] === cz) {
            const idx = this.nodeCollider[n];
            if (this.seenStamp[idx] !== qStamp) {
              this.seenStamp[idx] = qStamp;
              const box = this.colliders[idx];
              if (
                box.maxX >= minX &&
                box.minX <= maxX &&
                box.maxZ >= minZ &&
                box.minZ <= maxZ &&
                (mask === undefined || ((box.layer ?? DEFAULT_COLLIDER_LAYER) & mask) !== 0)
              ) {
                res.push(box);
              }
            }
          }
          n = this.nodeNext[n];
        }
      }
    }
    return res;
  }

  queryCircle(
    x: number,
    z: number,
    radius: number,
    mask?: number,
    out?: BoxCollider2D[],
  ): BoxCollider2D[] {
    return this.query(x - radius, z - radius, x + radius, z + radius, mask, out);
  }
}

export const MAX_PROP_BODIES = 64;
export const PROP_SLEEP_SPEED = 0.025;
export const PROP_SLEEP_FRAMES = 30;

export type PropBodyState = 'resting' | 'nudged' | 'sliding' | 'settling';

export type PropBody = {
  id: number;
  active: boolean;
  state: PropBodyState;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  mass: number;
  radius: number;
  friction: number;
  restitution: number;
  sleepFrames: number;
  groundY: number;
  tag?: string;
};

export type PropBodyInit = {
  id?: number;
  x: number;
  y?: number;
  z: number;
  vx?: number;
  vy?: number;
  vz?: number;
  mass?: number;
  radius?: number;
  friction?: number;
  restitution?: number;
  tag?: string;
};

const SNOW_WEATHER_CODES = new Set([71, 73, 75, 77, 85, 86]);

/**
 * RS-109 / M1: Pure winter snow weather predicate.
 * Accepts Fahrenheit `<= 34` (which naturally covers Celsius `<= 1` as well) paired with WMO snow codes.
 */
export function isSnowingWeather(tempF?: number, weatherCode?: number): boolean {
  return (
    tempF !== undefined &&
    Number.isFinite(tempF) &&
    tempF <= 34 &&
    weatherCode !== undefined &&
    SNOW_WEATHER_CODES.has(weatherCode)
  );
}

/**
 * RS-116 / M3: Smooth dual-sine wind gust multiplier bounded strictly inside `[0.35, 0.75]`.
 */
export function rainGustMultiplier(t: number, seed = 0): number {
  const raw = 0.55 + 0.125 * Math.sin(t / 3.1 + seed) + 0.075 * Math.sin(t / 7.7 + seed * 1.7);
  return clamp(raw, 0.35, 0.75);
}

export type RoomBounds = {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  maxY: number;
};

export type ActorPhysicsTarget = {
  id: number;
  x: number;
  y: number;
  z: number;
  yaw: number;
  seated: boolean;
  sleeping: boolean;
  isTreadmill: boolean;
  energyPace: number;
  /** G2: capsule radius from the actor's build width (0.24–0.32 m); defaults to 0.28. */
  radius?: number;
  /** G3: the main resident carries 3× mass so incidental NPCs yield. */
  isMain?: boolean;
  /** US-019 (G4): route actor through the 16-slot 3-node hair VerletChain pool. */
  hasHairChain?: boolean;
  hasLongHair?: boolean;
  /** US-019 (G4): route actor through the 16-slot 4-node apron/scarf VerletChain pool. */
  hasApronChain?: boolean;
  hasApron?: boolean;
};

export type ActorPhysicsState = {
  id: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  vz: number;
  ax: number;
  az: number;
  yaw: number;
  yawVel: number;
  gaitPhase: number;
  speed: number;
  leanAccel: number;
  bankRoll: number;
  hairSwayX: number;
  hairSwayZ: number;
  hairVelX: number;
  hairVelZ: number;
  apronSwing: number;
  apronVel: number;
  /** US-019 (G4): relative [dx, dy, dz] displacements of nodes 1 & 2 from neutral hang (<= 0.04 m horiz). */
  hairVerletOffsets?: [Vec3, Vec3];
  /** US-019 (G4): relative [dx, dz] tip sway of 4-node cloth apron/scarf chain. */
  apronVerletOffset?: [number, number];
  /** US-019 (G4): 3-node local-space `(dx, dz)` hair chain displacements (metres, clamped < 4 cm). */
  hairChain?: [[number, number], [number, number], [number, number]];
  /** US-019 (G4): lowest chain node Y relative to crown root (shoulder-clearance invariant). */
  hairMinRelY?: number;
  hairSlotIdx: number;
  clothSlotIdx: number;
  lastSeenFrame: number;
  _sleeping?: boolean;
  _mass?: number;
  _cosYaw?: number;
  _sinYaw?: number;
};

export const MAX_HAIR_CHAINS = 16;
export const MAX_CLOTH_CHAINS = 16;
export const HAIR_CHAIN_SEG_LEN = 0.055;
export const CLOTH_CHAIN_SEG_LEN = 0.065;
export const HAIR_MAX_HORIZ_AMP = 0.04;
export const HAIR_CROWN_ROOT: Vec3 = [0, 0, -0.098];
export const HAIR_HEAD_COLLIDER: { readonly c: Vec3; readonly r: number } = {
  c: [0, -0.095, 0.01],
  r: 0.105,
};
export const HAIR_SHOULDER_COLLIDER: { readonly c: Vec3; readonly r: number } = {
  c: [0, -0.215, -0.02],
  r: 0.115,
};
export const CLOTH_ROOT: Vec3 = [0, 0, 0.115];
export const CLOTH_PELVIS_COLLIDER: { readonly c: Vec3; readonly r: number } = {
  c: [0, -0.10, 0.01],
  r: 0.095,
};

export type VerletNode = {
  x: number;
  y: number;
  z: number;
  px: number;
  py: number;
  pz: number;
};

export class VerletChain {
  readonly nodes: VerletNode[];
  readonly segLen: number;

  constructor(count: number, segLen: number, root: Vec3) {
    this.segLen = segLen;
    this.nodes = [];
    for (let i = 0; i < count; i++) {
      const y = root[1] - i * segLen;
      this.nodes.push({ x: root[0], y, z: root[2], px: root[0], py: y, pz: root[2] });
    }
  }

  reset(root: Vec3): void {
    for (let i = 0; i < this.nodes.length; i++) {
      const nd = this.nodes[i];
      const y = root[1] - i * this.segLen;
      nd.x = nd.px = root[0];
      nd.y = nd.py = y;
      nd.z = nd.pz = root[2];
    }
  }

  step(
    root: Vec3,
    dt: number,
    gravityY: number,
    wind: Vec3,
    damping = 0.94,
    sphereCollider?: { readonly c: Vec3; readonly r: number },
    secondaryCollider?: { readonly c: Vec3; readonly r: number },
  ): void {
    const safeDt = dt > 0 && dt <= 0.05 ? dt : 1 / 60;
    const dt2 = safeDt * safeDt;
    const n0 = this.nodes[0];
    n0.x = n0.px = root[0];
    n0.y = n0.py = root[1];
    n0.z = n0.pz = root[2];

    const nLen = this.nodes.length;
    const nodes = this.nodes;
    const wxDt2 = wind[0] * dt2;
    const wyDt2 = (gravityY + wind[1]) * dt2;
    const wzDt2 = wind[2] * dt2;
    for (let i = 1; i < nLen; i++) {
      const nd = nodes[i];
      const x = nd.x;
      const y = nd.y;
      const z = nd.z;
      const vx = (x - nd.px) * damping;
      const vy = (y - nd.py) * damping;
      const vz = (z - nd.pz) * damping;
      nd.px = x;
      nd.py = y;
      nd.pz = z;
      nd.x = x + vx + wxDt2;
      nd.y = y + vy + wyDt2;
      nd.z = z + vz + wzDt2;
    }

    // 2-pass exact root-to-tip PBD solver: Pass 0 relaxes interior tension + collider pushout;
    // Pass 1 enforces exact segment length from root->tip (with an extra sphere-chord resolve
    // only on actual sphere contact), achieving <0.1% length error at minimal CPU cost.
    const seg = this.segLen;
    const hasC1 = sphereCollider !== undefined;
    const c1x = hasC1 ? sphereCollider.c[0] : 0;
    const c1y = hasC1 ? sphereCollider.c[1] : 0;
    const c1z = hasC1 ? sphereCollider.c[2] : 0;
    const r1 = hasC1 ? sphereCollider.r + 2e-4 : 0;
    const r1Sq = r1 * r1;
    const r1Raw = hasC1 ? sphereCollider.r + 1e-4 : 0;
    const r1RawSq = r1Raw * r1Raw;

    const hasC2 = secondaryCollider !== undefined;
    const c2x = hasC2 ? secondaryCollider.c[0] : 0;
    const c2y = hasC2 ? secondaryCollider.c[1] : 0;
    const c2z = hasC2 ? secondaryCollider.c[2] : 0;
    const r2 = hasC2 ? secondaryCollider.r + 2e-4 : 0;
    const r2Sq = r2 * r2;
    const r2Raw = hasC2 ? secondaryCollider.r + 1e-4 : 0;
    const r2RawSq = r2Raw * r2Raw;

    // Pass 0: coupled Gauss-Seidel tension relaxation (Pass 1 enforces exact sphere pushout + segment length)
    for (let i = 1; i < nLen; i++) {
      const a = nodes[i - 1];
      const b = nodes[i];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const dz = b.z - a.z;
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1e-5;
      const diff = (dist - seg) / dist;
      if (i === 1) {
        b.x -= dx * diff;
        b.y -= dy * diff;
        b.z -= dz * diff;
      } else {
        const half = diff * 0.5;
        a.x += dx * half;
        a.y += dy * half;
        a.z += dz * half;
        b.x -= dx * half;
        b.y -= dy * half;
        b.z -= dz * half;
      }
    }

    // Pass 1: exact root-to-tip inextensible projection + contact-only sphere slide
    n0.x = root[0];
    n0.y = root[1];
    n0.z = root[2];
    for (let i = 1; i < nLen; i++) {
      const a = nodes[i - 1];
      const b = nodes[i];
      let dx = b.x - a.x;
      let dy = b.y - a.y;
      let dz = b.z - a.z;
      let inv = seg / (Math.sqrt(dx * dx + dy * dy + dz * dz) || 1e-5);
      let bx = a.x + dx * inv;
      let by = a.y + dy * inv;
      let bz = a.z + dz * inv;

      let hitSphere = false;
      if (hasC1) {
        const sx = bx - c1x;
        const sy = by - c1y;
        const sz = bz - c1z;
        const sdSq = sx * sx + sy * sy + sz * sz;
        if (sdSq < r1Sq) {
          hitSphere = true;
          if (sdSq > 1e-10) {
            const sd = Math.sqrt(sdSq);
            const push = (r1 + 5e-4 - sd) / sd;
            bx += sx * push;
            by += sy * push;
            bz += sz * push;
          } else {
            bz = c1z - r1;
          }
        }
      }
      if (hasC2) {
        const sx = bx - c2x;
        const sy = by - c2y;
        const sz = bz - c2z;
        const sdSq = sx * sx + sy * sy + sz * sz;
        if (sdSq < r2Sq) {
          hitSphere = true;
          if (sdSq > 1e-10) {
            const sd = Math.sqrt(sdSq);
            const push = (r2 + 5e-4 - sd) / sd;
            bx += sx * push;
            by += sy * push;
            bz += sz * push;
          } else {
            bz = c2z - r2;
          }
        }
      }
      if (hitSphere) {
        dx = bx - a.x;
        dy = by - a.y;
        dz = bz - a.z;
        inv = seg / (Math.sqrt(dx * dx + dy * dy + dz * dz) || 1e-5);
        bx = a.x + dx * inv;
        by = a.y + dy * inv;
        bz = a.z + dz * inv;
        if (hasC1) {
          const sx = bx - c1x;
          const sy = by - c1y;
          const sz = bz - c1z;
          const sdSq = sx * sx + sy * sy + sz * sz;
          if (sdSq < r1RawSq) {
            if (sdSq > 1e-10) {
              const sd = Math.sqrt(sdSq);
              const push = (r1Raw - sd) / sd;
              bx += sx * push;
              by += sy * push;
              bz += sz * push;
            } else {
              bz = c1z - r1Raw;
            }
          }
        }
        if (hasC2) {
          const sx = bx - c2x;
          const sy = by - c2y;
          const sz = bz - c2z;
          const sdSq = sx * sx + sy * sy + sz * sz;
          if (sdSq < r2RawSq) {
            if (sdSq > 1e-10) {
              const sd = Math.sqrt(sdSq);
              const push = (r2Raw - sd) / sd;
              bx += sx * push;
              by += sy * push;
              bz += sz * push;
            } else {
              bz = c2z - r2Raw;
            }
          }
        }
      }
      b.x = bx;
      b.y = by;
      b.z = bz;
    }
  }
}

const _rigForceScratch: Vec3 = [0, 0, 0];

/**
 * G4: Zero-allocation character Verlet step in actor-local space (facing +Z, +Y up, +X right).
 * Applies gravity `[0, -9.81, 0]`, rotated world wind + actor velocity inertia `[-vx*0.45, 0, -vz*0.45]`,
 * gait cadence bounce, head sphere `{ c: [0, -0.095, 0.01], r: 0.105 }` + shoulder guard, and writes
 * clamped `[dx, dy, dz]` node displacements into `outOffsets`.
 */
export function stepCharacterVerletRig(
  hairChain: VerletChain,
  dt: number,
  vx: number,
  vz: number,
  yaw: number,
  gaitPhase: number,
  windMph: number,
  isOutdoor: boolean,
  outOffsets: [Vec3, Vec3],
  clothChain?: VerletChain,
  outApron?: [number, number],
  preCosYaw?: number,
  preSinYaw?: number,
  preSpeed?: number,
): void {
  const cy = preCosYaw !== undefined ? preCosYaw : Math.cos(yaw);
  const sy = preSinYaw !== undefined ? preSinYaw : Math.sin(yaw);
  const rawWind = -(windMph * 0.055);
  const worldWindX = isOutdoor ? (rawWind < -1.65 ? -1.65 : rawWind > 1.65 ? 1.65 : rawWind) : 0;
  const wx = worldWindX - vx * 0.45;
  const wz = -vz * 0.45;
  const rawFx = wx * cy - wz * sy;
  const localFx = rawFx < -2.4 ? -2.4 : rawFx > 2.4 ? 2.4 : rawFx;
  const spd = preSpeed !== undefined ? preSpeed : Math.sqrt(vx * vx + vz * vz);
  const capSpd = spd < 3.2 ? spd : 3.2;
  let gaitPulse = 0;
  let gaitLift = 0;
  if (spd > 0.05) {
    const sinG = Math.sin(gaitPhase);
    const cosG = Math.cos(gaitPhase);
    gaitPulse = sinG * capSpd * 0.22;
    gaitLift = 2 * sinG * cosG * capSpd * 0.28;
  }
  const rawFz = wx * sy + wz * cy - gaitPulse * 0.35;
  const localFz = rawFz < -2.6 ? -2.6 : rawFz > 2.4 ? 2.4 : rawFz;

  _rigForceScratch[0] = localFx;
  _rigForceScratch[1] = gaitLift;
  _rigForceScratch[2] = localFz;
  hairChain.step(
    HAIR_CROWN_ROOT,
    dt,
    -9.81,
    _rigForceScratch,
    0.91,
    HAIR_HEAD_COLLIDER,
    HAIR_SHOULDER_COLLIDER,
  );

  const r0 = hairChain.nodes[0];
  for (let idx = 0; idx < 2; idx++) {
    const nd = hairChain.nodes[idx + 1];
    let dx = nd.x - r0.x;
    const rawDy = nd.y - (r0.y - (idx + 1) * hairChain.segLen);
    const dy = rawDy < -0.04 ? -0.04 : rawDy > 0.04 ? 0.04 : rawDy;
    let dz = nd.z - r0.z;
    const hMag = Math.sqrt(dx * dx + dz * dz);
    if (hMag > HAIR_MAX_HORIZ_AMP) {
      const k = HAIR_MAX_HORIZ_AMP / hMag;
      dx *= k;
      dz *= k;
    }
    const dst = outOffsets[idx];
    dst[0] = dx;
    dst[1] = dy;
    dst[2] = dz;
  }

  if (clothChain && outApron) {
    _rigForceScratch[0] = localFx * 0.9;
    _rigForceScratch[1] = gaitLift * 0.5;
    const rawCfz = localFz * 0.85 + Math.abs(gaitPulse) * 1.15;
    _rigForceScratch[2] = rawCfz < -2.2 ? -2.2 : rawCfz > 2.6 ? 2.6 : rawCfz;
    clothChain.step(CLOTH_ROOT, dt, -9.81, _rigForceScratch, 0.9, CLOTH_PELVIS_COLLIDER);
    const c0 = clothChain.nodes[0];
    const tip = clothChain.nodes[clothChain.nodes.length - 1];
    const ax = tip.x - c0.x;
    const az = tip.z - c0.z;
    outApron[0] = ax < -0.045 ? -0.045 : ax > 0.045 ? 0.045 : ax;
    outApron[1] = az < -0.045 ? -0.045 : az > 0.05 ? 0.05 : az;
  }
}

export class Pendulum2D {
  thetaX = 0;
  thetaZ = 0;
  omegaX = 0;
  omegaZ = 0;

  impulse(ix: number, iz: number): void {
    this.omegaX = clamp(this.omegaX + ix, -2.2, 2.2);
    this.omegaZ = clamp(this.omegaZ + iz, -2.2, 2.2);
  }

  step(dt: number, windForceX: number, windForceZ: number, length = 0.85, damping = 1.65): void {
    const safeL = length > 0.2 ? length : 0.2;
    const gOverL = 9.81 / safeL;
    const alphaX = -gOverL * Math.sin(this.thetaX) - damping * this.omegaX + windForceX;
    const alphaZ = -gOverL * Math.sin(this.thetaZ) - damping * this.omegaZ + windForceZ;
    this.omegaX += alphaX * dt;
    this.omegaZ += alphaZ * dt;
    const nextTx = this.thetaX + this.omegaX * dt;
    const nextTz = this.thetaZ + this.omegaZ * dt;
    this.thetaX = nextTx < -0.35 ? -0.35 : nextTx > 0.35 ? 0.35 : nextTx;
    this.thetaZ = nextTz < -0.35 ? -0.35 : nextTz > 0.35 ? 0.35 : nextTz;
  }
}

/** Critically-damped 1D spring step (zero overshoot, smooth momentum). */
export function stepCriticalSpring(
  val: number,
  vel: number,
  target: number,
  omega: number,
  dt: number,
): [number, number] {
  const f = 1 + 2 * dt * omega;
  const oo = omega * omega;
  const hoo = dt * oo;
  const hhoo = dt * hoo;
  const detInv = 1 / (f + hhoo);
  const detX = f * val + dt * vel + hhoo * target;
  const detV = vel + hoo * (target - val);
  return [detX * detInv, detV * detInv];
}

let _sprX = 0;
let _sprV = 0;
function stepSpringFast(val: number, vel: number, target: number, omega: number, dt: number): void {
  const f = 1 + 2 * dt * omega;
  const oo = omega * omega;
  const hoo = dt * oo;
  const hhoo = dt * hoo;
  const detInv = 1 / (f + hhoo);
  _sprX = (f * val + dt * vel + hhoo * target) * detInv;
  _sprV = (vel + hoo * (target - val)) * detInv;
}

let _hitX = 0;
let _hitZ = 0;
function resolveCircleAABBFast(
  x: number,
  z: number,
  radius: number,
  box: BoxCollider2D,
  layer: number,
  mask: number,
): boolean {
  const boxLayer = box.layer ?? DEFAULT_COLLIDER_LAYER;
  const boxMask = box.mask ?? DEFAULT_COLLIDER_MASK;
  if ((layer & boxMask) === 0 || (boxLayer & mask) === 0) return false;

  const closestX = x < box.minX ? box.minX : x > box.maxX ? box.maxX : x;
  const closestZ = z < box.minZ ? box.minZ : z > box.maxZ ? box.maxZ : z;
  const dx = x - closestX;
  const dz = z - closestZ;
  const distSq = dx * dx + dz * dz;
  if (distSq >= radius * radius) return false;

  if (distSq > 1e-8) {
    const dist = Math.sqrt(distSq);
    const k = (radius - dist) / dist;
    _hitX = x + dx * k;
    _hitZ = z + dz * k;
    return true;
  }
  const penLeft = Math.abs(x - box.minX);
  const penRight = Math.abs(box.maxX - x);
  const penBack = Math.abs(z - box.minZ);
  const penFront = Math.abs(box.maxZ - z);
  const minPen = Math.min(penLeft, penRight, penBack, penFront);
  if (minPen === penLeft) {
    _hitX = box.minX - radius;
    _hitZ = z;
  } else if (minPen === penRight) {
    _hitX = box.maxX + radius;
    _hitZ = z;
  } else if (minPen === penBack) {
    _hitX = x;
    _hitZ = box.minZ - radius;
  } else {
    _hitX = x;
    _hitZ = box.maxZ + radius;
  }
  return true;
}

/**
 * Resolve 2D circle against a 2D AABB collider while respecting `CollisionLayer` / `mask`
 * bitmasks and returning the outward contact normal `(nx, nz)` + penetration depth.
 */
export function resolveCircleAABB2DWithNormal(
  x: number,
  z: number,
  radius: number,
  box: BoxCollider2D,
  layer: number = CollisionLayer.ACTOR,
  mask: number = DEFAULT_ACTOR_MASK,
): CircleAABBHit2D {
  const boxLayer = box.layer ?? DEFAULT_COLLIDER_LAYER;
  const boxMask = box.mask ?? DEFAULT_COLLIDER_MASK;
  if (!layersCollide(layer, mask, boxLayer, boxMask)) {
    return { x, z, hit: false, nx: 0, nz: 0, penetration: 0 };
  }

  const closestX = clamp(x, box.minX, box.maxX);
  const closestZ = clamp(z, box.minZ, box.maxZ);
  const dx = x - closestX;
  const dz = z - closestZ;
  const distSq = dx * dx + dz * dz;
  if (distSq >= radius * radius) {
    return { x, z, hit: false, nx: 0, nz: 0, penetration: 0 };
  }

  if (distSq > 1e-8) {
    const dist = Math.sqrt(distSq);
    const nx = dx / dist;
    const nz = dz / dist;
    const push = radius - dist;
    return {
      x: x + nx * push,
      z: z + nz * push,
      hit: true,
      nx,
      nz,
      penetration: push,
    };
  }

  // Center is inside AABB: push out along shallowest penetration axis
  const penLeft = Math.abs(x - box.minX);
  const penRight = Math.abs(box.maxX - x);
  const penBack = Math.abs(z - box.minZ);
  const penFront = Math.abs(box.maxZ - z);
  const minPen = Math.min(penLeft, penRight, penBack, penFront);
  if (minPen === penLeft) {
    return { x: box.minX - radius, z, hit: true, nx: -1, nz: 0, penetration: penLeft + radius };
  }
  if (minPen === penRight) {
    return { x: box.maxX + radius, z, hit: true, nx: 1, nz: 0, penetration: penRight + radius };
  }
  if (minPen === penBack) {
    return { x, z: box.minZ - radius, hit: true, nx: 0, nz: -1, penetration: penBack + radius };
  }
  return { x, z: box.maxZ + radius, hit: true, nx: 0, nz: 1, penetration: penFront + radius };
}

/** Resolve 2D circle (actor capsule) against a static 2D AABB furniture collider. */
export function resolveCircleAABB2D(
  x: number,
  z: number,
  radius: number,
  box: BoxCollider2D,
  layer: number = CollisionLayer.ACTOR,
  mask: number = DEFAULT_ACTOR_MASK,
): [number, number, boolean] {
  const boxLayer = box.layer ?? DEFAULT_COLLIDER_LAYER;
  const boxMask = box.mask ?? DEFAULT_COLLIDER_MASK;
  if (!layersCollide(layer, mask, boxLayer, boxMask)) return [x, z, false];

  const closestX = clamp(x, box.minX, box.maxX);
  const closestZ = clamp(z, box.minZ, box.maxZ);
  const dx = x - closestX;
  const dz = z - closestZ;
  const distSq = dx * dx + dz * dz;
  if (distSq >= radius * radius) return [x, z, false];

  if (distSq > 1e-8) {
    const dist = Math.sqrt(distSq);
    const push = radius - dist;
    return [x + (dx / dist) * push, z + (dz / dist) * push, true];
  }
  // Center is inside AABB: push out along shallowest penetration axis
  const penLeft = Math.abs(x - box.minX);
  const penRight = Math.abs(box.maxX - x);
  const penBack = Math.abs(z - box.minZ);
  const penFront = Math.abs(box.maxZ - z);
  const minPen = Math.min(penLeft, penRight, penBack, penFront);
  if (minPen === penLeft) return [box.minX - radius, z, true];
  if (minPen === penRight) return [box.maxX + radius, z, true];
  if (minPen === penBack) return [x, box.minZ - radius, true];
  return [x, box.maxZ + radius, true];
}

function shortestAngleDiff(from: number, to: number): number {
  let d = ((to - from + Math.PI) % (Math.PI * 2)) - Math.PI;
  if (d < -Math.PI) d += Math.PI * 2;
  return d;
}

type SimParticle = {
  active: boolean;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  baseVy: number;
  phase: number;
  age: number;
  life: number;
  size: number;
  r: number;
  g: number;
  b: number;
  a: number;
  kind: number; // 0 = dust/firefly/splash, 1 = rain, 2 = steam, 3 = snow
  isSplash: boolean;
};

// ============================================================================
// T1 — Projectile core: gravity, quadratic drag, bounce.
//
// One pooled integrator for everything that flies: thrown balls (T3), firework shells
// (T2) and the hits that knock someone down (R2). Explicit Euler at the fixed
// timestep, at most three ground bounces, then rest and despawn into a small particle
// splash. Dormant by default: only an explicit `spawnProjectile` call puts a body in
// the air, so the stream is unchanged until a consumer story turns it on.
// ============================================================================

export const MAX_PROJECTILES = 128;
export const PROJECTILE_MAX_BOUNCES = 3;
/** Tangential velocity kept after a ground bounce (asphalt / grass grip). */
export const PROJECTILE_GROUND_FRICTION = 0.78;
/** A spent projectile sits still this long after its third bounce, then despawns. */
export const PROJECTILE_REST_S = 0.15;
/** Actor capsule used by sphere-vs-capsule tests (metres). */
export const PROJECTILE_ACTOR_RADIUS = 0.28;
export const PROJECTILE_ACTOR_HEIGHT = 1.7;

export type ProjectilePayload = 'ball' | 'shell' | 'debris';
export type ProjectileHit = 'none' | 'ground' | 'wall' | 'prop' | 'actor';

export type Projectile = {
  id: number;
  active: boolean;
  payload: ProjectilePayload;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  /** Sphere radius (metres). */
  radius: number;
  mass: number;
  /** Quadratic drag coefficient: `a = -dragK·|v|·v`. 0 = vacuum. */
  dragK: number;
  restitution: number;
  /** Seconds until despawn; a resting body also ages out. */
  life: number;
  age: number;
  /** Ground contacts so far; at `PROJECTILE_MAX_BOUNCES` the body despawns. */
  bounces: number;
  groundY: number;
  lastHit: ProjectileHit;
  /** Actor id from the last capsule contact (-1 when none) — R2 consumes this. */
  hitActorId: number;
  /** Outward normal and normal-impulse magnitude (kg·m/s) of that actor contact. */
  hitNormal: Vec3;
  hitImpulse: number;
  /** After the third bounce the body sits still for `restT` seconds, then despawns. */
  resting: boolean;
  restT: number;
};

export type ProjectileInit = {
  origin: Vec3;
  velocity: Vec3;
  radius?: number;
  mass?: number;
  dragK?: number;
  restitution?: number;
  life?: number;
  payload?: ProjectilePayload;
};

// ============================================================================
// R1 — Scripted ragdoll: stumbles, faints and getting back up.
//
// One rig per event, never per resident: the pool stays asleep until a scene asks for
// it, a rig lives for one scripted beat (0.9–9 s), and it hands the body back to the
// animation system with a 0.4 s blend so there is no pop. The skeleton is six Verlet
// particles (pelvis, head, both hands, both feet) held together by distance constraints,
// which is the same invariant `VerletChain` enforces — no rigid-body solver, no new deps.
// ============================================================================

export type RagdollKind = 'stumble' | 'faint' | 'overload-drop' | 'knockdown';

export const RAGDOLL_MAX_ACTIVE = 2;
export const RAGDOLL_PARTICLES = 6;
export const RAGDOLL_PELVIS = 0;
export const RAGDOLL_HEAD = 1;
export const RAGDOLL_HAND_L = 2;
export const RAGDOLL_HAND_R = 3;
export const RAGDOLL_FOOT_L = 4;
export const RAGDOLL_FOOT_R = 5;
/** Pelvis height of a standing resident (metres above the feet plane). */
export const RAGDOLL_STAND_PELVIS_Y = 0.95;
/** Seconds the last stretch of recovery spends blending back onto normal animation. */
export const RAGDOLL_BLEND_S = 0.4;
/** Per-step tangential damping for particles touching the floor. */
export const RAGDOLL_GROUND_FRICTION = 0.76;
/** Particle half-thickness so hands and feet rest on the floor, not inside it. */
export const RAGDOLL_GROUND_RADIUS = 0.04;

/** Rest skeleton in body space: feet at the origin, +Z forward. */
const RAGDOLL_REST: readonly Vec3[] = [
  [0, RAGDOLL_STAND_PELVIS_Y, 0],
  [0, 1.62, 0],
  [-0.24, 1.2, 0.01],
  [0.24, 1.2, 0.01],
  [-0.11, 0.06, 0],
  [0.11, 0.06, 0],
];

/** Skeleton edges: spine, arms, legs, plus the diagonals that stop it folding through itself. */
const RAGDOLL_BONES: readonly (readonly [number, number])[] = [
  [RAGDOLL_PELVIS, RAGDOLL_HEAD],
  [RAGDOLL_PELVIS, RAGDOLL_HAND_L],
  [RAGDOLL_PELVIS, RAGDOLL_HAND_R],
  [RAGDOLL_PELVIS, RAGDOLL_FOOT_L],
  [RAGDOLL_PELVIS, RAGDOLL_FOOT_R],
  [RAGDOLL_HEAD, RAGDOLL_HAND_L],
  [RAGDOLL_HEAD, RAGDOLL_HAND_R],
  [RAGDOLL_HAND_L, RAGDOLL_HAND_R],
  [RAGDOLL_FOOT_L, RAGDOLL_FOOT_R],
  [RAGDOLL_HEAD, RAGDOLL_FOOT_L],
  [RAGDOLL_HEAD, RAGDOLL_FOOT_R],
];

export type RagdollBone = { a: number; b: number; len: number };

export type RagdollState = {
  active: boolean;
  actorId: number;
  kind: RagdollKind;
  seed: number;
  /** Seconds since the rig started. */
  t: number;
  /** Seconds at which the get-up window opens. */
  downUntil: number;
  /** Total lifetime; at `life` the rig deactivates and animation owns the body again. */
  life: number;
  /** 0 = full ragdoll pose, 1 = normal animation (ramps over the last `RAGDOLL_BLEND_S`). */
  blend: number;
  /** Feet-plane origin (world metres) the mesh is still rooted at. */
  origin: Vec3;
  groundY: number;
  yaw: number;
  /** Standing pelvis position captured at claim time — the get-up target. */
  stand: Vec3;
  particles: VerletNode[];
  bones: RagdollBone[];
  /** World-space unit axis from pelvis to head; renderers turn this into pitch/roll. */
  up: Vec3;
  pelvis: Vec3;
  head: Vec3;
  handL: Vec3;
  handR: Vec3;
  footL: Vec3;
  footR: Vec3;
  /** Per-rig LCG so the same event + seed replays the same fall. */
  rng: number;
};

function createRagdollRig(): RagdollState {
  const particles: VerletNode[] = [];
  for (let i = 0; i < RAGDOLL_PARTICLES; i++) {
    particles.push({ x: 0, y: 0, z: 0, px: 0, py: 0, pz: 0 });
  }
  const bones: RagdollBone[] = [];
  for (let i = 0; i < RAGDOLL_BONES.length; i++) {
    bones.push({ a: RAGDOLL_BONES[i][0], b: RAGDOLL_BONES[i][1], len: 0 });
  }
  return {
    active: false,
    actorId: -1,
    kind: 'stumble',
    seed: 0,
    t: 0,
    downUntil: 0,
    life: 0,
    blend: 1,
    origin: [0, 0, 0],
    groundY: 0,
    yaw: 0,
    stand: [0, 0, 0],
    particles,
    bones,
    up: [0, 1, 0],
    pelvis: [0, 0, 0],
    head: [0, 0, 0],
    handL: [0, 0, 0],
    handR: [0, 0, 0],
    footL: [0, 0, 0],
    footR: [0, 0, 0],
    rng: 1,
  };
}

/** `faint` stays down 4.5–7.5 s; the others are short scripted beats. */
function ragdollTiming(kind: RagdollKind, roll: number): { down: number; life: number } {
  switch (kind) {
    case 'faint': {
      const down = 4.5 + roll * 3.0;
      return { down, life: down + 1.1 + RAGDOLL_BLEND_S };
    }
    case 'overload-drop':
      return { down: 0.85, life: 1.55 + RAGDOLL_BLEND_S };
    case 'knockdown':
      return { down: 1.6, life: 2.6 + RAGDOLL_BLEND_S };
    case 'stumble':
    default:
      return { down: 0.55, life: 1.15 + RAGDOLL_BLEND_S };
  }
}

function syncRagdollOutputs(rig: RagdollState): void {
  const p = rig.particles;
  rig.pelvis[0] = p[RAGDOLL_PELVIS].x;
  rig.pelvis[1] = p[RAGDOLL_PELVIS].y;
  rig.pelvis[2] = p[RAGDOLL_PELVIS].z;
  rig.head[0] = p[RAGDOLL_HEAD].x;
  rig.head[1] = p[RAGDOLL_HEAD].y;
  rig.head[2] = p[RAGDOLL_HEAD].z;
  rig.handL[0] = p[RAGDOLL_HAND_L].x;
  rig.handL[1] = p[RAGDOLL_HAND_L].y;
  rig.handL[2] = p[RAGDOLL_HAND_L].z;
  rig.handR[0] = p[RAGDOLL_HAND_R].x;
  rig.handR[1] = p[RAGDOLL_HAND_R].y;
  rig.handR[2] = p[RAGDOLL_HAND_R].z;
  rig.footL[0] = p[RAGDOLL_FOOT_L].x;
  rig.footL[1] = p[RAGDOLL_FOOT_L].y;
  rig.footL[2] = p[RAGDOLL_FOOT_L].z;
  rig.footR[0] = p[RAGDOLL_FOOT_R].x;
  rig.footR[1] = p[RAGDOLL_FOOT_R].y;
  rig.footR[2] = p[RAGDOLL_FOOT_R].z;
  const dx = p[RAGDOLL_HEAD].x - p[RAGDOLL_PELVIS].x;
  const dy = p[RAGDOLL_HEAD].y - p[RAGDOLL_PELVIS].y;
  const dz = p[RAGDOLL_HEAD].z - p[RAGDOLL_PELVIS].z;
  const len = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1e-6;
  rig.up[0] = dx / len;
  rig.up[1] = dy / len;
  rig.up[2] = dz / len;
}

export class StagePhysicsWorld {
  private readonly actors = new Map<number, ActorPhysicsState>();
  private readonly fastActors: (ActorPhysicsState | undefined)[] = new Array(32);
  private readonly particles: SimParticle[] = [];
  private readonly crowdHash = new SpatialHash(1.0);
  private readonly tieBreaker = new CrowdTieBreaker();
  readonly broadphase = new Broadphase(1.5);
  readonly props: PropBody[] = [];
  readonly projectiles: Projectile[] = [];
  private readonly ragdolls: RagdollState[] = [];

  private readonly broadphaseHits: BoxCollider2D[] = [];
  private readonly activeTargets: ActorPhysicsTarget[] = [];
  private readonly activeStates: ActorPhysicsState[] = [];
  private readonly targetById = new Map<number, ActorPhysicsTarget>();
  private readonly crowdPool: { id: number; x: number; z: number }[] = [];
  private readonly crowdSlice: { id: number; x: number; z: number }[] = [];

  private particleCursor = 0;
  private nextPropId = 1;
  private nextProjectileId = 1;
  private projectileAccum = 0;
  private snowSpawnAccum = 0;
  private frameCounter = 0;
  private accum = 0;
  private rngState = 1337;
  private readonly neighborScratch: number[] = [];
  private readonly fastTieStuck = new Float64Array(1024);
  private readonly maxParticlesCap: number;
  private hasActiveTieBreaks = false;
  private lastBroadphaseLen = -1;
  private lastBroadphaseSig = NaN;
  readonly lampPendulum = new Pendulum2D();
  private readonly hairChainPool: {
    ownerId: number;
    lastFrame: number;
    chain: VerletChain;
    offsets3: [Vec3, Vec3];
    chain2d: [[number, number], [number, number], [number, number]];
  }[] = [];
  private readonly clothChainPool: {
    ownerId: number;
    lastFrame: number;
    chain: VerletChain;
    offset2: [number, number];
  }[] = [];

  // Critically-damped camera spring velocities
  camAzVel = 0;
  camElVel = 0;
  camDistVel = 0;
  camTargetVel: Vec3 = [0, 0, 0];

  constructor(maxParticles = 420) {
    this.maxParticlesCap = Math.max(1, maxParticles);
    for (let i = 0; i < MAX_HAIR_CHAINS; i++) {
      this.hairChainPool.push({
        ownerId: -1,
        lastFrame: -1,
        chain: new VerletChain(3, HAIR_CHAIN_SEG_LEN, HAIR_CROWN_ROOT),
        offsets3: [
          [0, 0, 0],
          [0, 0, 0],
        ],
        chain2d: [
          [0, 0],
          [0, 0],
          [0, 0],
        ],
      });
    }
    for (let i = 0; i < MAX_CLOTH_CHAINS; i++) {
      this.clothChainPool.push({
        ownerId: -1,
        lastFrame: -1,
        chain: new VerletChain(4, CLOTH_CHAIN_SEG_LEN, CLOTH_ROOT),
        offset2: [0, 0],
      });
    }
    for (let i = 0; i < RAGDOLL_MAX_ACTIVE; i++) {
      this.ragdolls.push(createRagdollRig());
    }
    for (let i = 0; i < MAX_PROJECTILES; i++) {
      this.projectiles.push({
        id: i + 1,
        active: false,
        payload: 'ball',
        x: 0,
        y: 0,
        z: 0,
        vx: 0,
        vy: 0,
        vz: 0,
        radius: 0.09,
        mass: 0.45,
        dragK: 0,
        restitution: 0.45,
        life: 12,
        age: 0,
        bounces: 0,
        groundY: 0,
        lastHit: 'none',
        hitActorId: -1,
        hitNormal: [0, 1, 0],
        hitImpulse: 0,
        resting: false,
        restT: 0,
      });
    }
    for (let i = 0; i < MAX_PROP_BODIES; i++) {
      this.props.push({
        id: i + 1,
        active: false,
        state: 'resting',
        x: 0,
        y: 0,
        z: 0,
        vx: 0,
        vy: 0,
        vz: 0,
        mass: 1.0,
        radius: 0.22,
        friction: 4.5,
        restitution: 0.28,
        sleepFrames: PROP_SLEEP_FRAMES,
        groundY: 0,
      });
    }
  }

  private rand(): number {
    this.rngState = (Math.imul(this.rngState, 1664525) + 1013904223) >>> 0;
    return this.rngState / 4294967296;
  }

  /** Rebuild the shared 1.5 m collider index only when the collider layout changed. */
  private ensureBroadphase(colliders: readonly BoxCollider2D[]): void {
    let sig = colliders.length * 31;
    for (let i = 0; i < colliders.length; i++) {
      const b = colliders[i];
      sig += (b.minX + b.maxX * 1.7 + b.minZ * 2.3 + b.maxZ * 3.1) * (i + 1);
    }
    if (colliders.length !== this.lastBroadphaseLen || sig !== this.lastBroadphaseSig) {
      this.broadphase.build(colliders);
      this.lastBroadphaseLen = colliders.length;
      this.lastBroadphaseSig = sig;
    }
  }

  resetScene(): void {
    this.actors.clear();
    this.activeStates.length = 0;
    this.activeTargets.length = 0;
    this.fastActors.fill(undefined);
    for (let i = 0; i < MAX_HAIR_CHAINS; i++) {
      this.hairChainPool[i].ownerId = -1;
      this.hairChainPool[i].lastFrame = -1;
    }
    for (let i = 0; i < MAX_CLOTH_CHAINS; i++) {
      this.clothChainPool[i].ownerId = -1;
      this.clothChainPool[i].lastFrame = -1;
    }
    this.tieBreaker.reset();
    this.fastTieStuck.fill(0);
    this.hasActiveTieBreaks = false;
    this.broadphase.clear();
    this.lastBroadphaseLen = -1;
    this.lastBroadphaseSig = NaN;
    this.clearProps();
    this.projectileAccum = 0;
    for (let i = 0; i < this.projectiles.length; i++) {
      this.projectiles[i].active = false;
      this.projectiles[i].age = 0;
      this.projectiles[i].bounces = 0;
      this.projectiles[i].resting = false;
      this.projectiles[i].restT = 0;
    }
    for (let i = 0; i < this.ragdolls.length; i++) {
      this.ragdolls[i].active = false;
      this.ragdolls[i].blend = 1;
    }
    this.snowSpawnAccum = 0;
    for (let i = 0; i < this.particles.length; i++) this.particles[i].active = false;
    this.lampPendulum.thetaX = 0;
    this.lampPendulum.thetaZ = 0;
    this.lampPendulum.omegaX = 0.08;
    this.lampPendulum.omegaZ = -0.05;
  }

  clearProps(): void {
    for (let i = 0; i < this.props.length; i++) {
      const p = this.props[i];
      p.active = false;
      p.state = 'resting';
      p.vx = 0;
      p.vy = 0;
      p.vz = 0;
      p.sleepFrames = PROP_SLEEP_FRAMES;
      p.tag = undefined;
    }
  }

  /** Allocate or update a dynamic pushable prop in the 64-slot pool (`MAX_PROP_BODIES`). */
  spawnProp(init: PropBodyInit): PropBody {
    let slot: PropBody | undefined;
    if (init.id !== undefined) {
      for (let i = 0; i < this.props.length; i++) {
        if (this.props[i].active && this.props[i].id === init.id) {
          slot = this.props[i];
          break;
        }
      }
    }
    if (!slot) {
      for (let i = 0; i < this.props.length; i++) {
        if (!this.props[i].active) {
          slot = this.props[i];
          break;
        }
      }
    }
    if (!slot) {
      // Pool full: recycle first resting prop, or slot 0
      slot = this.props[0];
      for (let i = 0; i < this.props.length; i++) {
        if (this.props[i].state === 'resting') {
          slot = this.props[i];
          break;
        }
      }
    }

    const id = init.id ?? this.nextPropId++;
    if (id >= this.nextPropId) this.nextPropId = id + 1;
    const vx = init.vx ?? 0;
    const vy = init.vy ?? 0;
    const vz = init.vz ?? 0;
    const initSpd = Math.hypot(vx, vz) + Math.abs(vy);

    slot.id = id;
    slot.active = true;
    slot.x = init.x;
    slot.y = init.y ?? 0;
    slot.z = init.z;
    slot.groundY = init.y ?? 0;
    slot.vx = vx;
    slot.vy = vy;
    slot.vz = vz;
    slot.mass = Math.max(0.05, init.mass ?? 1.0);
    slot.radius = clamp(init.radius ?? 0.22, 0.05, 1.2);
    slot.friction = clamp(init.friction ?? 4.5, 0.1, 25);
    slot.restitution = clamp(init.restitution ?? 0.28, 0, 0.95);
    slot.tag = init.tag;

    if (initSpd > 0.45) {
      slot.state = 'sliding';
      slot.sleepFrames = 0;
    } else if (initSpd >= PROP_SLEEP_SPEED) {
      slot.state = 'nudged';
      slot.sleepFrames = 0;
    } else if (initSpd > 0) {
      slot.state = 'settling';
      slot.sleepFrames = 0;
    } else {
      slot.state = 'resting';
      slot.sleepFrames = PROP_SLEEP_FRAMES;
    }
    return slot;
  }

  getProp(id: number): PropBody | undefined {
    for (let i = 0; i < this.props.length; i++) {
      if (this.props[i].active && this.props[i].id === id) return this.props[i];
    }
    return undefined;
  }

  getActiveProps(): PropBody[] {
    const res: PropBody[] = [];
    for (let i = 0; i < this.props.length; i++) {
      if (this.props[i].active) res.push(this.props[i]);
    }
    return res;
  }

  impulseProp(propOrId: PropBody | number, ix: number, iz: number, iy = 0): void {
    const p = typeof propOrId === 'number' ? this.getProp(propOrId) : propOrId;
    if (!p || !p.active) return;
    const invMass = 1 / Math.max(0.05, p.mass);
    p.vx += ix * invMass;
    p.vy += iy * invMass;
    p.vz += iz * invMass;
    p.sleepFrames = 0;
    const spd = Math.hypot(p.vx, p.vz) + Math.abs(p.vy);
    p.state = spd > 0.45 ? 'sliding' : 'nudged';
  }

  /**
   * P2: Step dynamic pushable props.
   *  - Actor capsule overlap transfers impulse proportional to `actorSpeed / prop.mass`.
   *  - Props below `PROP_SLEEP_SPEED` for 30 consecutive frames transition to `'resting'`
   *    so sleeping props bypass integration and cost ~0 ms.
   */
  stepProps(
    dtIn: number,
    colliders: readonly BoxCollider2D[] = [],
    roomBounds: RoomBounds | null = null,
    groundYAt?: (x: number, z: number) => number,
    actorsOverride?: Iterable<ActorPhysicsState>,
  ): PropBody[] {
    const dt = clamp(dtIn, 0.001, 0.05);
    const actorIter = actorsOverride ?? this.actors.values();

    // 1. Actor -> Prop overlap & momentum transfer (wakes resting props on contact)
    for (const act of actorIter) {
      const actR = clamp(this.targetById.get(act.id)?.radius ?? 0.28, 0.2, 0.36);
      const actSpeed = Math.hypot(act.vx, act.vz) || act.speed || 0;
      for (let i = 0; i < this.props.length; i++) {
        const p = this.props[i];
        if (!p.active) continue;
        const minSep = actR + p.radius;
        const dx = p.x - act.x;
        if (dx > minSep || dx < -minSep) continue;
        const dz = p.z - act.z;
        if (dz > minSep || dz < -minSep) continue;

        const distSq = dx * dx + dz * dz;
        if (distSq >= minSep * minSep) continue;

        let nx = 1;
        let nz = 0;
        let dist = 0;
        if (distSq > 1e-8) {
          dist = Math.sqrt(distSq);
          nx = dx / dist;
          nz = dz / dist;
        } else if (actSpeed > 1e-4) {
          nx = act.vx / actSpeed;
          nz = act.vz / actSpeed;
        } else {
          nx = Math.sin(act.yaw);
          nz = Math.cos(act.yaw);
        }

        const pen = minSep - dist;
        p.x += nx * pen;
        p.z += nz * pen;

        // Impulse strictly proportional to actor speed / prop mass (with gentle overlap floor)
        const effectiveSpeed = Math.max(actSpeed, 0.08);
        const impulse = (effectiveSpeed * (1 + p.restitution)) / Math.max(0.05, p.mass);
        p.vx += nx * impulse;
        p.vz += nz * impulse;
        if (p.mass < 0.8 && p.y <= p.groundY + 0.01) {
          p.vy = Math.max(p.vy, Math.min(0.65, impulse * 0.1));
        }
        p.sleepFrames = 0;
        const newSpd = Math.hypot(p.vx, p.vz);
        p.state = newSpd > 0.45 ? 'sliding' : 'nudged';
      }
    }

    // Check if any prop is awake before building broadphase
    let anyAwake = false;
    for (let i = 0; i < this.props.length; i++) {
      if (this.props[i].active && this.props[i].state !== 'resting') {
        anyAwake = true;
        break;
      }
    }
    if (!anyAwake) return this.props;

    if (colliders.length > 0) this.ensureBroadphase(colliders);

    const propMask = CollisionLayer.WALL | CollisionLayer.FURNITURE | CollisionLayer.VEHICLE;

    // 2. Integrate awake props only (resting props cost ~0 ms)
    for (let i = 0; i < this.props.length; i++) {
      const p = this.props[i];
      if (!p.active || p.state === 'resting') continue;

      const floorY = groundYAt ? groundYAt(p.x, p.z) : p.groundY;
      p.groundY = floorY;
      if (p.y > floorY || p.vy !== 0) {
        p.vy -= 9.81 * dt;
        p.y += p.vy * dt;
        if (p.y <= floorY) {
          p.y = floorY;
          p.vy = Math.abs(p.vy) > 0.25 ? -p.vy * p.restitution : 0;
        }
      }

      p.x += p.vx * dt;
      p.z += p.vz * dt;
      const damp = Math.exp(-p.friction * dt);
      p.vx *= damp;
      p.vz *= damp;

      if (colliders.length > 0) {
        const hits = this.broadphase.queryCircle(p.x, p.z, p.radius, propMask, this.broadphaseHits);
        for (let c = 0; c < hits.length; c++) {
          const res = resolveCircleAABB2DWithNormal(
            p.x,
            p.z,
            p.radius,
            hits[c],
            CollisionLayer.PROP,
            propMask,
          );
          if (res.hit) {
            p.x = res.x;
            p.z = res.z;
            const vn = p.vx * res.nx + p.vz * res.nz;
            if (vn < 0) {
              p.vx -= (1 + p.restitution) * vn * res.nx;
              p.vz -= (1 + p.restitution) * vn * res.nz;
            }
          }
        }
      }

      // Prop-vs-prop elastic impulse & pushout
      for (let j = 0; j < this.props.length; j++) {
        if (i === j) continue;
        const q = this.props[j];
        if (!q.active) continue;
        const minSep = p.radius + q.radius;
        const dx = p.x - q.x;
        if (dx > minSep || dx < -minSep) continue;
        const dz = p.z - q.z;
        if (dz > minSep || dz < -minSep) continue;
        const dSq = dx * dx + dz * dz;
        if (dSq >= minSep * minSep || dSq < 1e-8) continue;

        const d = Math.sqrt(dSq);
        const nx = dx / d;
        const nz = dz / d;
        const pen = minSep - d;
        const totalMass = p.mass + q.mass;
        const wP = q.mass / totalMass;
        const wQ = p.mass / totalMass;
        p.x += nx * pen * wP;
        p.z += nz * pen * wP;
        q.x -= nx * pen * wQ;
        q.z -= nz * pen * wQ;

        const rvx = p.vx - q.vx;
        const rvz = p.vz - q.vz;
        const relVn = rvx * nx + rvz * nz;
        if (relVn < 0) {
          const e = Math.min(p.restitution, q.restitution);
          const jImp = (-(1 + e) * relVn) / (1 / p.mass + 1 / q.mass);
          p.vx += (jImp / p.mass) * nx;
          p.vz += (jImp / p.mass) * nz;
          q.vx -= (jImp / q.mass) * nx;
          q.vz -= (jImp / q.mass) * nz;
          if (Math.hypot(q.vx, q.vz) >= PROP_SLEEP_SPEED) {
            q.sleepFrames = 0;
            q.state = Math.hypot(q.vx, q.vz) > 0.45 ? 'sliding' : 'nudged';
          }
        }
      }

      if (roomBounds) {
        const minX = roomBounds.minX + p.radius;
        const maxX = roomBounds.maxX - p.radius;
        const minZ = roomBounds.minZ + p.radius;
        const maxZ = roomBounds.maxZ - p.radius;
        if (p.x < minX) {
          p.x = minX;
          if (p.vx < 0) p.vx = -p.vx * p.restitution;
        } else if (p.x > maxX) {
          p.x = maxX;
          if (p.vx > 0) p.vx = -p.vx * p.restitution;
        }
        if (p.z < minZ) {
          p.z = minZ;
          if (p.vz < 0) p.vz = -p.vz * p.restitution;
        } else if (p.z > maxZ) {
          p.z = maxZ;
          if (p.vz > 0) p.vz = -p.vz * p.restitution;
        }
      }

      const spd = Math.hypot(p.vx, p.vz) + Math.abs(p.vy);
      if (spd < PROP_SLEEP_SPEED) {
        p.sleepFrames++;
        if (p.sleepFrames >= PROP_SLEEP_FRAMES) {
          p.vx = 0;
          p.vy = 0;
          p.vz = 0;
          p.state = 'resting';
        } else {
          p.state = 'settling';
        }
      } else {
        p.sleepFrames = 0;
        if (spd > 0.45) {
          p.state = 'sliding';
        } else if (spd < 0.14) {
          p.state = 'settling';
        }
      }
    }

    return this.props;
  }

  /**
   * T1: allocate one pooled projectile. This is the only entry point — ambient code
   * paths never spawn, so the system stays dormant until a consumer story calls it.
   */
  spawnProjectile(init: ProjectileInit): Projectile {
    let slot: Projectile | undefined;
    for (let i = 0; i < this.projectiles.length; i++) {
      if (!this.projectiles[i].active) {
        slot = this.projectiles[i];
        break;
      }
    }
    if (!slot) slot = this.projectiles[0]; // pool full: recycle the oldest slot

    slot.id = this.nextProjectileId++;
    slot.active = true;
    slot.payload = init.payload ?? 'ball';
    slot.x = init.origin[0];
    slot.y = init.origin[1];
    slot.z = init.origin[2];
    slot.vx = init.velocity[0];
    slot.vy = init.velocity[1];
    slot.vz = init.velocity[2];
    slot.radius = clamp(init.radius ?? 0.09, 0.01, 1.2);
    slot.mass = Math.max(0.02, init.mass ?? 0.45);
    slot.dragK = Math.max(0, init.dragK ?? 0);
    slot.restitution = clamp(init.restitution ?? 0.45, 0, 0.95);
    slot.life = Math.max(0.05, init.life ?? 12);
    slot.age = 0;
    slot.bounces = 0;
    slot.groundY = 0;
    slot.lastHit = 'none';
    slot.hitActorId = -1;
    slot.hitNormal[0] = 0;
    slot.hitNormal[1] = 1;
    slot.hitNormal[2] = 0;
    slot.hitImpulse = 0;
    slot.resting = false;
    slot.restT = 0;
    return slot;
  }

  /**
   * T1: step live projectiles on the shared fixed 60 Hz clock — gravity, quadratic drag,
   * ground bounce with restitution + tangential friction, walls via the P1 broadphase,
   * props by mass ratio and actor capsules as an impulse only (R2 owns the reaction).
   * The frame delta is accumulated into whole 1/60 s ticks, so 30 fps and 60 fps replay
   * the same flight. Dormant cost is one pool scan; nothing allocates per frame.
   */
  stepProjectiles(
    dtIn: number,
    colliders: readonly BoxCollider2D[] = [],
    groundYAt?: (x: number, z: number) => number,
  ): void {
    let live = false;
    for (let i = 0; i < this.projectiles.length; i++) {
      if (this.projectiles[i].active) {
        live = true;
        break;
      }
    }
    if (!live) {
      this.projectileAccum = 0;
      return;
    }

    const FIXED = 1 / 60;
    this.projectileAccum = Math.min(this.projectileAccum + clamp(dtIn, 0.001, 0.05), 0.06);
    let ticks = Math.floor(this.projectileAccum / FIXED + 1e-6);
    if (ticks > 4) ticks = 4;
    this.projectileAccum -= ticks * FIXED;
    if (this.projectileAccum < 0) this.projectileAccum = 0;
    for (let s = 0; s < ticks; s++) this.stepProjectilesFixed(FIXED, colliders, groundYAt);
  }

  private stepProjectilesFixed(
    dt: number,
    colliders: readonly BoxCollider2D[],
    groundYAt?: (x: number, z: number) => number,
  ): void {
    if (colliders.length > 0) this.ensureBroadphase(colliders);
    const wallMask = CollisionLayer.WALL | CollisionLayer.FURNITURE | CollisionLayer.VEHICLE;

    for (let i = 0; i < this.projectiles.length; i++) {
      const p = this.projectiles[i];
      if (!p.active) continue;
      if (p.resting) {
        p.restT -= dt;
        if (p.restT <= 0) this.despawnProjectile(p);
        continue;
      }
      p.age += dt;
      if (p.age >= p.life) {
        p.active = false;
        continue;
      }

      // 1. Gravity + quadratic drag, explicit Euler at the fixed timestep.
      const speed = Math.sqrt(p.vx * p.vx + p.vy * p.vy + p.vz * p.vz);
      const drag = p.dragK > 0 ? p.dragK * speed : 0;
      p.vx -= p.vx * drag * dt;
      p.vy -= (9.81 + p.vy * drag) * dt;
      p.vz -= p.vz * drag * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.z += p.vz * dt;

      // 2. Ground: restitution on the normal, friction on the tangent, max 3 hits.
      const gy = groundYAt ? groundYAt(p.x, p.z) : p.groundY;
      p.groundY = gy;
      const floor = gy + p.radius;
      if (p.y <= floor) {
        p.y = floor;
        if (p.vy < 0) {
          p.vy = -p.vy * p.restitution;
          p.vx *= PROJECTILE_GROUND_FRICTION;
          p.vz *= PROJECTILE_GROUND_FRICTION;
          p.bounces++;
          p.lastHit = 'ground';
          if (p.bounces >= PROJECTILE_MAX_BOUNCES) {
            p.resting = true;
            p.restT = PROJECTILE_REST_S;
            p.vx = 0;
            p.vy = 0;
            p.vz = 0;
          }
        } else {
          p.vy = 0;
        }
      }

      // 3. Walls, furniture and parked vehicles: exact reflection about the contact
      // normal. P1 boxes have no height, so every one of them is a full-height wall.
      if (colliders.length > 0) {
        const hits = this.broadphase.queryCircle(p.x, p.z, p.radius, wallMask, this.broadphaseHits);
        for (let c = 0; c < hits.length; c++) {
          const res = resolveCircleAABB2DWithNormal(
            p.x,
            p.z,
            p.radius,
            hits[c],
            CollisionLayer.DEBRIS,
            wallMask,
          );
          if (!res.hit) continue;
          p.x = res.x;
          p.z = res.z;
          const vn = p.vx * res.nx + p.vz * res.nz;
          if (vn < 0) {
            p.vx -= (1 + p.restitution) * vn * res.nx;
            p.vz -= (1 + p.restitution) * vn * res.nz;
            p.lastHit = 'wall';
          }
        }
      }

      // 4. Dynamic props: sphere vs the prop's grounded sphere, impulse by mass ratio.
      for (let j = 0; j < this.props.length; j++) {
        const q = this.props[j];
        if (!q.active) continue;
        const dx = p.x - q.x;
        const dy = p.y - (q.groundY + q.radius);
        const dz = p.z - q.z;
        const minSep = p.radius + q.radius;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 >= minSep * minSep) continue;
        const d = Math.sqrt(d2) || 1e-5;
        const nx = dx / d;
        const ny = dy / d;
        const nz = dz / d;
        p.x += nx * (minSep - d);
        p.y += ny * (minSep - d);
        p.z += nz * (minSep - d);
        const vn = p.vx * nx + p.vy * ny + p.vz * nz;
        if (vn < 0) {
          const e = Math.min(p.restitution, q.restitution);
          const jImp = (-(1 + e) * vn) / (1 / p.mass + 1 / q.mass);
          p.vx += (jImp / p.mass) * nx;
          p.vy += (jImp / p.mass) * ny;
          p.vz += (jImp / p.mass) * nz;
          q.vx -= (jImp / q.mass) * nx;
          q.vz -= (jImp / q.mass) * nz;
          q.sleepFrames = 0;
          q.state = Math.hypot(q.vx, q.vz) > 0.45 ? 'sliding' : 'nudged';
          p.lastHit = 'prop';
        }
      }

      // 5. Actor capsules: the body reacts, the actor does not. R2 reads the normal and
      // the impulse magnitude; the state itself stays untouched here.
      const actorList = this.activeStates;
      if (actorList.length > 0) {
        for (let a = 0; a < actorList.length; a++) {
          const st = actorList[a];
          const lo = st.y + p.radius;
          const hi = st.y + PROJECTILE_ACTOR_HEIGHT - p.radius;
          const cy = p.y < lo ? lo : p.y > hi ? hi : p.y;
          const dx = p.x - st.x;
          const dy = p.y - cy;
          const dz = p.z - st.z;
          const minSep = p.radius + PROJECTILE_ACTOR_RADIUS;
          const d2 = dx * dx + dy * dy + dz * dz;
          if (d2 >= minSep * minSep) continue;
          const d = Math.sqrt(d2) || 1e-5;
          const nx = dx / d;
          const ny = dy / d;
          const nz = dz / d;
          p.x += nx * (minSep - d);
          p.y += ny * (minSep - d);
          p.z += nz * (minSep - d);
          const vn = p.vx * nx + p.vy * ny + p.vz * nz;
          if (vn < 0) {
            p.vx -= (1 + p.restitution) * vn * nx;
            p.vy -= (1 + p.restitution) * vn * ny;
            p.vz -= (1 + p.restitution) * vn * nz;
            p.hitNormal[0] = nx;
            p.hitNormal[1] = ny;
            p.hitNormal[2] = nz;
            p.hitImpulse = -p.mass * (1 + p.restitution) * vn;
            p.lastHit = 'actor';
            p.hitActorId = st.id;
          }
        }
      }
    }
  }

  /** T1: pack live projectiles into the shared 9-float point-sprite layout, at `offset`. */
  packProjectilePoints(out: Float32Array, maxOut: number, offset = 0): number {
    let count = 0;
    for (let i = 0; i < this.projectiles.length && count < maxOut; i++) {
      const p = this.projectiles[i];
      if (!p.active) continue;
      const o = (offset + count) * 9;
      if (o + 8 >= out.length) break;
      const fade = p.age < p.life ? 1 - p.age / p.life : 0;
      out[o] = p.x;
      out[o + 1] = p.y;
      out[o + 2] = p.z;
      out[o + 3] = p.payload === 'shell' ? 15 : p.payload === 'debris' ? 8 : 11;
      if (p.payload === 'shell') {
        out[o + 4] = 1.0;
        out[o + 5] = 0.78;
        out[o + 6] = 0.34;
      } else if (p.payload === 'debris') {
        out[o + 4] = 0.74;
        out[o + 5] = 0.68;
        out[o + 6] = 0.6;
      } else {
        out[o + 4] = 0.97;
        out[o + 5] = 0.95;
        out[o + 6] = 0.86;
      }
      out[o + 7] = 0.9 * Math.max(0, fade);
      out[o + 8] = 0; // soft round sprite (dust / firefly kind)
      count++;
    }
    return count;
  }

  /** T1: end one projectile into a three-particle impact splash. */
  private despawnProjectile(p: Projectile): void {
    this.ensureParticles();
    for (let i = 0; i < 3; i++) {
      const ang = (i / 3) * Math.PI * 2 + this.rand() * 0.6;
      const spd = 0.35 + this.rand() * 0.5;
      this.spawnParticle({
        x: p.x,
        y: p.groundY + 0.26, // above the dust particle's 0.25 m floor clamp
        z: p.z,
        vx: Math.cos(ang) * spd,
        vy: 0.45 + this.rand() * 0.4,
        vz: Math.sin(ang) * spd,
        life: 0.28 + this.rand() * 0.16,
        size: 5.5,
        r: 0.86,
        g: 0.82,
        b: 0.72,
        a: 0.5,
        kind: 0.0,
        isSplash: true,
      });
    }
    p.active = false;
  }

  /** Step stateful actor steering, furniture AABB collisions, zero-slide gait, and secondary spring motion. */
  stepActors(
    targets: ActorPhysicsTarget[],
    colliders: BoxCollider2D[],
    roomBounds: RoomBounds | null,
    dtIn: number,
    windMph: number,
    isOutdoor: boolean,
    groundYAt?: (x: number, z: number) => number,
  ): Map<number, ActorPhysicsState> {
    this.frameCounter++;
    const dt = dtIn < 0.001 ? 0.001 : dtIn > 0.05 ? 0.05 : dtIn;
    const windAccelX = isOutdoor ? -(windMph * 0.14) : 0;

    // 1. Ensure every active target has a persistent physical state (zero per-frame allocations)
    this.activeTargets.length = 0;
    this.activeStates.length = 0;
    const useSpatialCrowdHash = targets.length > 24;
    if (useSpatialCrowdHash) {
      this.targetById.clear();
    }

    for (let i = 0; i < targets.length; i++) {
      const tg = targets[i];
      if (useSpatialCrowdHash) {
        this.targetById.set(tg.id, tg);
      }
      const fastSlot = tg.id >= 0 && tg.id < 32 && (tg.id | 0) === tg.id ? tg.id : -1;
      let st = fastSlot >= 0 ? this.fastActors[fastSlot] : this.actors.get(tg.id);
      if (!st) {
        st = {
          id: tg.id,
          x: tg.x,
          y: tg.y,
          z: tg.z,
          vx: 0,
          vz: 0,
          ax: 0,
          az: 0,
          yaw: tg.yaw,
          yawVel: 0,
          gaitPhase: hashFloat(tg.id * 17) * Math.PI * 2,
          speed: 0,
          leanAccel: 0,
          bankRoll: 0,
          hairSwayX: 0,
          hairSwayZ: 0,
          hairVelX: 0,
          hairVelZ: 0,
          apronSwing: 0,
          apronVel: 0,
          hairSlotIdx: -1,
          clothSlotIdx: -1,
          lastSeenFrame: this.frameCounter,
          _sleeping: tg.sleeping,
          _mass: tg.isMain ? 3 : 1,
          _cosYaw: 1,
          _sinYaw: 0,
        };
        this.actors.set(tg.id, st);
        if (fastSlot >= 0) this.fastActors[fastSlot] = st;
      } else {
        st.lastSeenFrame = this.frameCounter;
        st._sleeping = tg.sleeping;
        st._mass = tg.isMain ? 3 : 1;
        // Snap if actor switched venues / jumped > 3.5m in one tick
        const jdx = tg.x - st.x;
        const jdz = tg.z - st.z;
        if (jdx * jdx + jdz * jdz > 12.25) {
          st.x = tg.x;
          st.y = tg.y;
          st.z = tg.z;
          st.vx = 0;
          st.vz = 0;
          st.yaw = tg.yaw;
        }
      }
      this.activeTargets.push(tg);
      this.activeStates.push(st);
    }

    // Prune stale actors no longer in the scene
    if (this.actors.size > targets.length) {
      for (const [id, st] of this.actors.entries()) {
        if (this.frameCounter - st.lastSeenFrame > 30) {
          this.actors.delete(id);
          if (id >= 0 && id < 32 && (id | 0) === id) this.fastActors[id] = undefined;
        }
      }
    }

    // Index colliders into the 1.5 m uniform broadphase grid only when count > 6 and layout changed
    const useBroadphase = colliders.length > 6;
    if (useBroadphase) this.ensureBroadphase(colliders);

    // 2. Fixed-timestep integration (substepped cleanly at 1/60s)
    const FIXED_DT = 1 / 60;
    this.accum = Math.min(this.accum + dt, 0.06);
    const steps = Math.max(1, Math.floor(this.accum / FIXED_DT));
    const subDt = this.accum / steps;
    this.accum = 0;

    const windGust = Math.sin(this.frameCounter * 0.035) * (isOutdoor ? windMph * 0.025 : 0.04);
    this.lampPendulum.step(dt, windGust * 0.35, Math.cos(this.frameCounter * 0.027) * 0.02);

    const nActive = this.activeTargets.length;
    const walkPhasePerM = (Math.PI * 2) / 0.96;

    for (let s = 0; s < steps; s++) {
      // Precompute substep spring coefficients once per substep (omega = 7.5, 6.2, 7.0)
      const f75 = 1 + 15.0 * subDt;
      const hoo75 = subDt * 56.25;
      const hhoo75 = subDt * hoo75;
      const inv75 = 1 / (f75 + hhoo75);

      const f62 = 1 + 12.4 * subDt;
      const hoo62 = subDt * 38.44;
      const hhoo62 = subDt * hoo62;
      const inv62 = 1 / (f62 + hhoo62);

      const f70 = 1 + 14.0 * subDt;
      const hoo70 = subDt * 49.0;
      const hhoo70 = subDt * hoo70;
      const inv70 = 1 / (f70 + hhoo70);
      const lerp12 = subDt * 12 < 1 ? subDt * 12 : 1;
      const lerp8 = subDt * 8 < 1 ? subDt * 8 : 1;

      // G3: rebuild the 1 m spatial hash when > 24 actors; for <= 24 actors, flat array scan avoids all Map overhead.
      if (useSpatialCrowdHash) {
        this.crowdSlice.length = 0;
        for (let i = 0; i < nActive; i++) {
          const tg = this.activeTargets[i];
          if (tg.sleeping) continue;
          const st = this.activeStates[i];
          let node = this.crowdPool[this.crowdSlice.length];
          if (!node) {
            node = { id: st.id, x: st.x, z: st.z };
            this.crowdPool.push(node);
          } else {
            node.id = st.id;
            node.x = st.x;
            node.z = st.z;
          }
          this.crowdSlice.push(node);
        }
        this.crowdHash.build(this.crowdSlice);
      }
      if (this.hasActiveTieBreaks) {
        this.tieBreaker.prune();
      }

      for (let i = 0; i < nActive; i++) {
        const tg = this.activeTargets[i];
        const st = this.activeStates[i];
        // G1: stand/walk actors follow the scene's highest walkable surface under their
        // feet (floor, rug, bed, counter, curb) so they never sink through rugs or beds;
        // seated/sleeping actors keep the behaviour y (seat shell / bed top).
        if (!tg.seated && !tg.sleeping) {
          const groundY = groundYAt ? groundYAt(st.x, st.z) : tg.y;
          const yTarget = tg.y > groundY ? tg.y : groundY;
          st.y += (yTarget - st.y) * lerp12;
        } else {
          st.y += (tg.y - st.y) * lerp12;
        }

        if (tg.seated || tg.sleeping) {
          // Smoothly settle onto seat/bed without furniture pushout fighting the chair collider
          stepSpringFast(st.x, st.vx, tg.x, 9.0, subDt);
          const nx = _sprX;
          const nvx = _sprV;
          stepSpringFast(st.z, st.vz, tg.z, 9.0, subDt);
          const nz = _sprX;
          const nvz = _sprV;
          st.ax = (nvx - st.vx) / subDt;
          st.az = (nvz - st.vz) / subDt;
          st.x = nx;
          st.z = nz;
          st.vx = nvx;
          st.vz = nvz;
          st.speed = 0;
          st.leanAccel *= 0.85;
          st.bankRoll *= 0.85;
        } else {
          // R1: a ragdolled actor stops steering — the rig owns its pose until recovery.
          const ragdolled = this.hasActiveRagdoll(st.id);
          const dx = ragdolled ? 0 : tg.x - st.x;
          const dz = ragdolled ? 0 : tg.z - st.z;
          const distSq = dx * dx + dz * dz;
          const maxSpd = 1.65 * tg.energyPace;
          let desiredVx = 0;
          let desiredVz = 0;
          if (distSq > 0.0004) {
            const dist = Math.sqrt(distSq);
            const s = Math.min(maxSpd, dist * 4.2) / dist;
            desiredVx = dx * s;
            desiredVz = dz * s;
          }

          let fx = (desiredVx - st.vx) * 7.5;
          let fz = (desiredVz - st.vz) * 7.5;

          // G3: mass-weighted social-force repulsion (main resident 3× mass so incidental NPCs
          // yield) + deterministic deadlock tie-break. Uses L1 flat array scan for <= 24 actors
          // (zero Map lookups) and 1 m SpatialHash above 24 actors.
          const minSep = 0.78;
          const minSepSq = minSep * minSep;
          const myMass = tg.isMain ? 3 : 1;
          if (useSpatialCrowdHash) {
            const candidates = this.crowdHash.neighbors(st.x, st.z, this.neighborScratch);
            for (let j = 0; j < candidates.length; j++) {
              const other = this.actors.get(candidates[j]);
              if (!other || other.id === st.id) continue;
              const otg = this.targetById.get(candidates[j]);
              if (!otg || otg.sleeping) continue;
              const rx = st.x - other.x;
              if (rx >= minSep || rx <= -minSep) continue;
              const rz = st.z - other.z;
              if (rz >= minSep || rz <= -minSep) continue;
              const rDistSq = rx * rx + rz * rz;
              if (rDistSq < minSepSq && rDistSq > 1e-8) {
                const rDist = Math.sqrt(rDistSq);
                const otherMass = otg.isMain ? 3 : 1;
                const w = (otherMass / (otherMass + myMass)) * 1.6;
                const strength = ((minSep - rDist) / minSep) * 14.0 * w;
                const nx = rx / rDist;
                const nz = rz / rDist;
                fx += nx * strength;
                fz += nz * strength;
                const sepSpeed = (other.vx - st.vx) * nx + (other.vz - st.vz) * nz;
                const myId = st.id;
                const otId = other.id;
                const lo = myId < otId ? myId : otId;
                const hi = myId < otId ? otId : myId;
                if (lo >= 0 && hi < 32 && (lo | 0) === lo && (hi | 0) === hi) {
                  const tIdx = (lo << 5) | hi;
                  const stuck = sepSpeed < 0.02 ? this.fastTieStuck[tIdx] + subDt : 0;
                  if (stuck >= 1.2) {
                    this.fastTieStuck[tIdx] = 0;
                    if (hi === myId) {
                      st.vx += -nz * 0.21875;
                      st.vz += nx * 0.21875;
                    }
                  } else {
                    this.fastTieStuck[tIdx] = stuck;
                  }
                } else {
                  this.hasActiveTieBreaks = true;
                  const tb = this.tieBreaker.update(myId, otId, sepSpeed, -nz, nx, subDt);
                  if (tb.sidestepId === myId) {
                    st.vx += tb.ix;
                    st.vz += tb.iz;
                  }
                }
              }
            }
          } else {
            const myMassFast = st._mass ?? 1;
            for (let j = 0; j < nActive; j++) {
              if (j === i) continue;
              const other = this.activeStates[j];
              if (other._sleeping) continue;
              const rx = st.x - other.x;
              if (rx >= minSep || rx <= -minSep) continue;
              const rz = st.z - other.z;
              if (rz >= minSep || rz <= -minSep) continue;
              const rDistSq = rx * rx + rz * rz;
              if (rDistSq < minSepSq && rDistSq > 1e-8) {
                const rDist = Math.sqrt(rDistSq);
                const otherMass = other._mass ?? 1;
                const w = (otherMass / (otherMass + myMassFast)) * 1.6;
                const strength = ((minSep - rDist) / minSep) * 14.0 * w;
                const nx = rx / rDist;
                const nz = rz / rDist;
                fx += nx * strength;
                fz += nz * strength;
                const sepSpeed = (other.vx - st.vx) * nx + (other.vz - st.vz) * nz;
                const myId = st.id;
                const otId = other.id;
                const lo = myId < otId ? myId : otId;
                const hi = myId < otId ? otId : myId;
                if (lo >= 0 && hi < 32 && (lo | 0) === lo && (hi | 0) === hi) {
                  const tIdx = (lo << 5) | hi;
                  const stuck = sepSpeed < 0.02 ? this.fastTieStuck[tIdx] + subDt : 0;
                  if (stuck >= 1.2) {
                    this.fastTieStuck[tIdx] = 0;
                    if (hi === myId) {
                      st.vx += -nz * 0.21875;
                      st.vz += nx * 0.21875;
                    }
                  } else {
                    this.fastTieStuck[tIdx] = stuck;
                  }
                } else {
                  this.hasActiveTieBreaks = true;
                  const tb = this.tieBreaker.update(myId, otId, sepSpeed, -nz, nx, subDt);
                  if (tb.sidestepId === myId) {
                    st.vx += tb.ix;
                    st.vz += tb.iz;
                  }
                }
              }
            }
          }

          st.ax = fx < -12 ? -12 : fx > 12 ? 12 : fx;
          st.az = fz < -12 ? -12 : fz > 12 ? 12 : fz;
          const vLim = maxSpd * 1.2;
          const nvx = st.vx + st.ax * subDt;
          const nvz = st.vz + st.az * subDt;
          st.vx = nvx < -vLim ? -vLim : nvx > vLim ? vLim : nvx;
          st.vz = nvz < -vLim ? -vLim : nvz > vLim ? vLim : nvz;
          st.x += st.vx * subDt;
          st.z += st.vz * subDt;

          // P1 + G2: broadphase-accelerated capsule-vs-AABB sliding collisions — per-actor
          // radius from build width, correction clamped to 0.12 m/substep, 2 passes.
          if (colliders.length > 0) {
            const rawR = tg.radius ?? 0.28;
            const actorRadius = rawR < 0.2 ? 0.2 : rawR > 0.36 ? 0.36 : rawR;
            for (let pass = 0; pass < 2; pass++) {
              let moved = false;
              const nearby = useBroadphase
                ? this.broadphase.queryCircle(
                    st.x,
                    st.z,
                    actorRadius,
                    DEFAULT_ACTOR_MASK,
                    this.broadphaseHits,
                  )
                : colliders;
              for (let c = 0; c < nearby.length; c++) {
                if (nearby[c].tag === 'stage_deck' && (tg.y >= 0.5 || st.y >= 0.5)) continue;
                if (
                  resolveCircleAABBFast(
                    st.x,
                    st.z,
                    actorRadius,
                    nearby[c],
                    CollisionLayer.ACTOR,
                    DEFAULT_ACTOR_MASK,
                  )
                ) {
                  const cdx = _hitX - st.x;
                  const cdz = _hitZ - st.z;
                  const cDistSq = cdx * cdx + cdz * cdz;
                  const maxCorrection = 0.12;
                  if (cDistSq > maxCorrection * maxCorrection) {
                    const k = maxCorrection / Math.sqrt(cDistSq);
                    st.x += cdx * k;
                    st.z += cdz * k;
                  } else {
                    st.x = _hitX;
                    st.z = _hitZ;
                  }
                  moved = true;
                }
              }
              if (!moved) break;
            }
          }

          // Room boundary clamp
          if (roomBounds) {
            const bx0 = roomBounds.minX + 0.38;
            const bx1 = roomBounds.maxX - 0.38;
            const bz0 = roomBounds.minZ + 0.38;
            const bz1 = roomBounds.maxZ - 0.35;
            st.x = st.x < bx0 ? bx0 : st.x > bx1 ? bx1 : st.x;
            st.z = st.z < bz0 ? bz0 : st.z > bz1 ? bz1 : st.z;
          }

          st.speed = Math.sqrt(st.vx * st.vx + st.vz * st.vz);
          // Velocity-coupled zero-slide gait phase: cadence = speed / stridePerCycle, so
          // the H1 linear stance sweep always matches the body speed exactly.
          if (tg.isTreadmill) {
            st.gaitPhase += 10.6 * tg.energyPace * subDt;
          } else if (st.speed > 0.04) {
            st.gaitPhase += st.speed * walkPhasePerM * subDt;
          }

          // Forward acceleration lean & centripetal turn banking
          const cy = st.yaw === 0 ? 1 : Math.cos(st.yaw);
          const sy = st.yaw === 0 ? 0 : Math.sin(st.yaw);
          const fwdRaw = (st.ax * sy + st.az * cy) * 0.018;
          const latRaw = -(st.ax * cy - st.az * sy) * 0.016;
          const fwdClamped = fwdRaw < -0.06 ? -0.06 : fwdRaw > 0.09 ? 0.09 : fwdRaw;
          const latClamped = latRaw < -0.07 ? -0.07 : latRaw > 0.07 ? 0.07 : latRaw;
          st.leanAccel += (fwdClamped - st.leanAccel) * lerp8;
          st.bankRoll += (latClamped - st.bankRoll) * lerp8;
        }

        // Smooth angular spring for yaw (inlined angle wrap avoids cross-VM-module call)
        let yawErr = (tg.yaw - st.yaw) % 6.283185307179586;
        if (yawErr > 3.141592653589793) yawErr -= 6.283185307179586;
        else if (yawErr < -3.141592653589793) yawErr += 6.283185307179586;
        const yawTarget = st.yaw + yawErr;
        const nextYaw = (f75 * st.yaw + subDt * st.yawVel + hhoo75 * yawTarget) * inv75;
        st.yawVel = (st.yawVel + hoo75 * yawErr) * inv75;
        st.yaw = nextYaw;
        st._cosYaw = nextYaw === 0 ? 1 : Math.cos(nextYaw);
        st._sinYaw = nextYaw === 0 ? 0 : Math.sin(nextYaw);

        // Secondary 2nd-order damped spring for actors without full Verlet hair/cloth chains
        if (!(tg.hasHairChain || tg.hasLongHair)) {
          const htxRaw = -st.ax * 0.008 + windAccelX * 0.012;
          const htzRaw = -st.az * 0.008 - st.speed * 0.018;
          const hairTargetX = htxRaw < -0.045 ? -0.045 : htxRaw > 0.045 ? 0.045 : htxRaw;
          const hairTargetZ = htzRaw < -0.055 ? -0.055 : htzRaw > 0.045 ? 0.045 : htzRaw;
          const nextHx = (f62 * st.hairSwayX + subDt * st.hairVelX + hhoo62 * hairTargetX) * inv62;
          st.hairVelX = (st.hairVelX + hoo62 * (hairTargetX - st.hairSwayX)) * inv62;
          st.hairSwayX = nextHx;
          const nextHz = (f62 * st.hairSwayZ + subDt * st.hairVelZ + hhoo62 * hairTargetZ) * inv62;
          st.hairVelZ = (st.hairVelZ + hoo62 * (hairTargetZ - st.hairSwayZ)) * inv62;
          st.hairSwayZ = nextHz;
        }

        if (!(tg.hasApronChain || tg.hasApron)) {
          const apRaw = Math.sin(st.gaitPhase) * (st.speed < 1 ? st.speed : 1) * 0.032 + st.leanAccel * 0.35;
          const apronTarget = apRaw < -0.04 ? -0.04 : apRaw > 0.05 ? 0.05 : apRaw;
          const nextAp = (f70 * st.apronSwing + subDt * st.apronVel + hhoo70 * apronTarget) * inv70;
          st.apronVel = (st.apronVel + hoo70 * (apronTarget - st.apronSwing)) * inv70;
          st.apronSwing = nextAp;
        }
      }
    }

    this.stepRagdolls(dt, groundYAt);
    this.stepActorClothChains(dt, windMph, isOutdoor);
    return this.actors;
  }

  /**
   * R1: start a scripted ragdoll for one actor — `stumble`, `faint`, `overload-drop`
   * (and `knockdown`, reserved for R2). Dormant by default: nothing calls this until a
   * scene asks for the beat. Returns the rig, or null when the pool is full.
   */
  startRagdoll(
    actorId: number,
    kind: RagdollKind,
    seed: number,
    opts: { x?: number; y?: number; z?: number; yaw?: number; vx?: number; vz?: number } = {},
  ): RagdollState | null {
    for (let i = 0; i < this.ragdolls.length; i++) {
      const live = this.ragdolls[i];
      if (live.active && live.actorId === actorId) return live;
    }
    let rig: RagdollState | undefined;
    for (let i = 0; i < this.ragdolls.length; i++) {
      if (!this.ragdolls[i].active) {
        rig = this.ragdolls[i];
        break;
      }
    }
    if (!rig) return null;

    const actor = this.actors.get(actorId);
    const ox = opts.x ?? actor?.x ?? 0;
    const oy = opts.y ?? actor?.y ?? 0;
    const oz = opts.z ?? actor?.z ?? 0;
    const yaw = opts.yaw ?? actor?.yaw ?? 0;
    const vx0 = opts.vx ?? actor?.vx ?? 0;
    const vz0 = opts.vz ?? actor?.vz ?? 0;
    const cy = Math.cos(yaw);
    const sy = Math.sin(yaw);

    rig.active = true;
    rig.actorId = actorId;
    rig.kind = kind;
    rig.seed = seed >>> 0;
    rig.rng = (seed >>> 0) || 1;
    rig.t = 0;
    rig.blend = 0;
    rig.origin[0] = ox;
    rig.origin[1] = oy;
    rig.origin[2] = oz;
    rig.groundY = oy;
    rig.yaw = yaw;

    const roll = () => {
      rig!.rng = (Math.imul(rig!.rng, 1664525) + 1013904223) >>> 0;
      return rig!.rng / 4294967296;
    };
    const timing = ragdollTiming(kind, roll());
    rig.downUntil = timing.down;
    rig.life = timing.life;

    // Snapshot the standing skeleton at the actor's current feet position.
    const particles = rig.particles;
    for (let i = 0; i < RAGDOLL_PARTICLES; i++) {
      const rest = RAGDOLL_REST[i];
      const nd = particles[i];
      nd.x = nd.px = ox + rest[0] * cy + rest[2] * sy;
      nd.y = nd.py = oy + rest[1];
      nd.z = nd.pz = oz - rest[0] * sy + rest[2] * cy;
    }
    rig.stand[0] = particles[RAGDOLL_PELVIS].x;
    rig.stand[1] = particles[RAGDOLL_PELVIS].y;
    rig.stand[2] = particles[RAGDOLL_PELVIS].z;

    // Per-kind impulse, in body space (forward, right), then rotated into the world.
    let fwdPush = 0;
    let latPush = 0;
    let headPush = 0;
    let handPush = 0;
    switch (kind) {
      case 'stumble':
        fwdPush = 1.25;
        latPush = (roll() - 0.5) * 0.9;
        headPush = 0.55;
        handPush = 0.5;
        break;
      case 'faint':
        fwdPush = 0.22;
        latPush = (roll() - 0.5) * 0.25;
        headPush = -0.18;
        handPush = 0.85;
        break;
      case 'overload-drop':
        fwdPush = 0.4;
        headPush = 0.7;
        handPush = 1.15;
        break;
      case 'knockdown':
        fwdPush = 2.4;
        latPush = (roll() - 0.5) * 0.8;
        headPush = 1.5;
        handPush = 1.3;
        break;
    }
    const baseVx = fwdPush * sy + latPush * cy + vx0;
    const baseVz = fwdPush * cy - latPush * sy + vz0;
    for (let i = 0; i < RAGDOLL_PARTICLES; i++) {
      const nd = particles[i];
      let vx = baseVx;
      let vz = baseVz;
      let vy = 0;
      if (i === RAGDOLL_HEAD) {
        vx += headPush * sy;
        vz += headPush * cy;
        vy = kind === 'faint' ? -0.25 : 0;
      } else if (i === RAGDOLL_HAND_L || i === RAGDOLL_HAND_R) {
        vx += handPush * sy;
        vz += handPush * cy;
        vy = kind === 'faint' ? -1.1 : -0.25 * handPush;
      }
      nd.px = nd.x - vx / 60;
      nd.py = nd.y - vy / 60;
      nd.pz = nd.z - vz / 60;
    }

    // Bone lengths are whatever the snapshot says, so the fall cannot stretch the body.
    for (let b = 0; b < rig.bones.length; b++) {
      const bone = rig.bones[b];
      const a = particles[bone.a];
      const c = particles[bone.b];
      bone.len = Math.hypot(c.x - a.x, c.y - a.y, c.z - a.z);
    }

    syncRagdollOutputs(rig);
    return rig;
  }

  /** The live rig for an actor, or undefined when that actor is animation-driven. */
  ragdollFor(actorId: number): RagdollState | undefined {
    for (let i = 0; i < this.ragdolls.length; i++) {
      const rig = this.ragdolls[i];
      if (rig.active && rig.blend < 1 && rig.actorId === actorId) return rig;
    }
    return undefined;
  }

  private hasActiveRagdoll(actorId: number): boolean {
    for (let i = 0; i < this.ragdolls.length; i++) {
      const rig = this.ragdolls[i];
      if (rig.active && rig.actorId === actorId) return true;
    }
    return false;
  }

  /** Position-based distance + floor solve; `iterations` is how hard the links hold. */
  private solveRagdollLinks(rig: RagdollState, floor: number, iterations: number): void {
    const nodes = rig.particles;
    for (let iter = 0; iter < iterations; iter++) {
      for (let b = 0; b < rig.bones.length; b++) {
        const bone = rig.bones[b];
        const a = nodes[bone.a];
        const c = nodes[bone.b];
        const dx = c.x - a.x;
        const dy = c.y - a.y;
        const dz = c.z - a.z;
        const dist = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1e-5;
        const diff = ((dist - bone.len) / dist) * 0.5;
        a.x += dx * diff;
        a.y += dy * diff;
        a.z += dz * diff;
        c.x -= dx * diff;
        c.y -= dy * diff;
        c.z -= dz * diff;
      }
      for (let i = 0; i < RAGDOLL_PARTICLES; i++) {
        const nd = nodes[i];
        if (nd.y < floor) {
          nd.y = floor;
          nd.py = floor;
        }
      }
    }
  }

  /**
   * R1: gravity + ground friction, distance constraints on the six particles, then the
   * decaying get-up anchor that walks the pelvis back to its standing position. Costs
   * nothing while no rig is live.
   */
  stepRagdolls(dtIn: number, groundYAt?: (x: number, z: number) => number): void {
    const dt = clamp(dtIn, 0.001, 0.05);
    const dt2 = dt * dt;
    for (let r = 0; r < this.ragdolls.length; r++) {
      const rig = this.ragdolls[r];
      if (!rig.active) continue;

      rig.t += dt;
      const ground = groundYAt ? groundYAt(rig.origin[0], rig.origin[2]) : rig.groundY;
      rig.groundY = ground;
      const floor = ground + RAGDOLL_GROUND_RADIUS;
      const nodes = rig.particles;

      for (let i = 0; i < RAGDOLL_PARTICLES; i++) {
        const nd = nodes[i];
        const vx = (nd.x - nd.px) * 0.985;
        const vy = (nd.y - nd.py) * 0.985;
        const vz = (nd.z - nd.pz) * 0.985;
        nd.px = nd.x;
        nd.py = nd.y;
        nd.pz = nd.z;
        nd.x += vx;
        nd.y += vy - 9.81 * dt2;
        nd.z += vz;
      }

      this.solveRagdollLinks(rig, floor, 6);

      // Ground friction once per step, so a body sliding to rest reads as weight.
      for (let i = 0; i < RAGDOLL_PARTICLES; i++) {
        const nd = nodes[i];
        if (nd.y <= floor + 1e-6) {
          nd.x = nd.px + (nd.x - nd.px) * RAGDOLL_GROUND_FRICTION;
          nd.z = nd.pz + (nd.z - nd.pz) * RAGDOLL_GROUND_FRICTION;
        }
      }

      // Get-up: a decaying anchor walks the pelvis (and then the limbs) home.
      if (rig.t > rig.downUntil) {
        const window = Math.max(1e-3, rig.life - RAGDOLL_BLEND_S - rig.downUntil);
        const raw = (rig.t - rig.downUntil) / window;
        const w = raw > 1 ? 1 : raw;
        const ease = w * w * (3 - 2 * w);
        const pelvis = nodes[RAGDOLL_PELVIS];
        pelvis.x += (rig.stand[0] - pelvis.x) * 0.34 * ease;
        pelvis.y += (rig.stand[1] - pelvis.y) * 0.34 * ease;
        pelvis.z += (rig.stand[2] - pelvis.z) * 0.34 * ease;
        const cy = Math.cos(rig.yaw);
        const sy = Math.sin(rig.yaw);
        for (let i = 1; i < RAGDOLL_PARTICLES; i++) {
          const nd = nodes[i];
          const rest = RAGDOLL_REST[i];
          const tx = rig.origin[0] + rest[0] * cy + rest[2] * sy;
          const ty = ground + rest[1];
          const tz = rig.origin[2] - rest[0] * sy + rest[2] * cy;
          nd.x += (tx - nd.x) * 0.16 * ease;
          nd.y += (ty - nd.y) * 0.16 * ease;
          nd.z += (tz - nd.z) * 0.16 * ease;
        }
      }

      // The anchor pulls the body home; relax the links again so the pull cannot stretch it.
      if (rig.t > rig.downUntil) this.solveRagdollLinks(rig, floor, 4);

      const blend = (rig.t - (rig.life - RAGDOLL_BLEND_S)) / RAGDOLL_BLEND_S;
      rig.blend = blend < 0 ? 0 : blend > 1 ? 1 : blend;
      syncRagdollOutputs(rig);
      if (rig.t >= rig.life) {
        rig.active = false;
        rig.blend = 1;
      }
    }
  }

  private stepActorClothChains(dt: number, windMph: number, isOutdoor: boolean): void {
    const nActive = this.activeTargets.length;
    let hairUsed = 0;
    let apronUsed = 0;
    let freeHairCursor = 0;
    let freeClothCursor = 0;

    // Pass 1: O(1) direct index check to retain pooled chains for actors still active this frame
    for (let i = 0; i < nActive; i++) {
      const tg = this.activeTargets[i];
      const st = this.activeStates[i];
      const hIdx = st.hairSlotIdx;
      if (
        (tg.hasHairChain || tg.hasLongHair) &&
        !tg.sleeping &&
        hIdx >= 0 &&
        this.hairChainPool[hIdx].ownerId === st.id &&
        hairUsed < MAX_HAIR_CHAINS
      ) {
        this.hairChainPool[hIdx].lastFrame = this.frameCounter;
        hairUsed++;
      } else {
        st.hairSlotIdx = -1;
      }
      const cIdx = st.clothSlotIdx;
      if (
        (tg.hasApronChain || tg.hasApron) &&
        !tg.sleeping &&
        cIdx >= 0 &&
        this.clothChainPool[cIdx].ownerId === st.id &&
        apronUsed < MAX_CLOTH_CHAINS
      ) {
        this.clothChainPool[cIdx].lastFrame = this.frameCounter;
        apronUsed++;
      } else {
        st.clothSlotIdx = -1;
      }
    }

    // Pass 2: assign free slots in O(1) amortized cursor scan and step active chains
    for (let i = 0; i < nActive; i++) {
      const tg = this.activeTargets[i];
      const st = this.activeStates[i];
      const wantHair = Boolean(tg.hasHairChain || tg.hasLongHair) && !tg.sleeping;
      const wantApron = Boolean(tg.hasApronChain || tg.hasApron) && !tg.sleeping;
      if (!wantHair && !wantApron) {
        st.hairVerletOffsets = undefined;
        st.hairChain = undefined;
        st.apronVerletOffset = undefined;
        continue;
      }

      if (wantHair && st.hairSlotIdx < 0 && hairUsed < MAX_HAIR_CHAINS) {
        while (freeHairCursor < MAX_HAIR_CHAINS) {
          const cand = this.hairChainPool[freeHairCursor++];
          if (cand.lastFrame !== this.frameCounter) {
            cand.ownerId = st.id;
            cand.lastFrame = this.frameCounter;
            cand.chain.reset(HAIR_CROWN_ROOT);
            st.hairSlotIdx = freeHairCursor - 1;
            hairUsed++;
            break;
          }
        }
      }

      if (wantApron && st.clothSlotIdx < 0 && apronUsed < MAX_CLOTH_CHAINS) {
        while (freeClothCursor < MAX_CLOTH_CHAINS) {
          const cand = this.clothChainPool[freeClothCursor++];
          if (cand.lastFrame !== this.frameCounter) {
            cand.ownerId = st.id;
            cand.lastFrame = this.frameCounter;
            cand.chain.reset(CLOTH_ROOT);
            st.clothSlotIdx = freeClothCursor - 1;
            apronUsed++;
            break;
          }
        }
      }

      const hSlot = st.hairSlotIdx >= 0 ? this.hairChainPool[st.hairSlotIdx] : undefined;
      const cSlot = st.clothSlotIdx >= 0 ? this.clothChainPool[st.clothSlotIdx] : undefined;

      if (hSlot) {
        stepCharacterVerletRig(
          hSlot.chain,
          dt,
          st.vx,
          st.vz,
          st.yaw,
          st.gaitPhase,
          windMph,
          isOutdoor,
          hSlot.offsets3,
          cSlot?.chain,
          cSlot?.offset2,
          st._cosYaw,
          st._sinYaw,
          st.speed,
        );
        st.hairVerletOffsets = hSlot.offsets3;
        const c2d = hSlot.chain2d;
        c2d[0][0] = hSlot.offsets3[0][0] * 0.45;
        c2d[0][1] = hSlot.offsets3[0][2] * 0.45;
        c2d[1][0] = hSlot.offsets3[0][0];
        c2d[1][1] = hSlot.offsets3[0][2];
        c2d[2][0] = hSlot.offsets3[1][0];
        c2d[2][1] = hSlot.offsets3[1][2];
        st.hairChain = c2d;
        const n1y = hSlot.chain.nodes[1].y;
        const n2y = hSlot.chain.nodes[2].y;
        st.hairMinRelY = n2y < n1y ? n2y : n1y;
        st.hairSwayX = hSlot.offsets3[1][0];
        st.hairSwayZ = hSlot.offsets3[1][2];
        if (cSlot) {
          st.apronVerletOffset = cSlot.offset2;
          st.apronSwing = cSlot.offset2[1];
        } else {
          st.apronVerletOffset = undefined;
        }
      } else if (cSlot) {
        const cy = Math.cos(st.yaw);
        const sy = Math.sin(st.yaw);
        const rawW = -(windMph * 0.055);
        const worldWindX = isOutdoor ? (rawW < -1.65 ? -1.65 : rawW > 1.65 ? 1.65 : rawW) : 0;
        const wx = worldWindX - st.vx * 0.45;
        const wz = -st.vz * 0.45;
        const rawFx = wx * cy - wz * sy;
        const localFx = rawFx < -2.0 ? -2.0 : rawFx > 2.0 ? 2.0 : rawFx;
        const capS = st.speed < 3.2 ? st.speed : 3.2;
        const rawFz = (wx * sy + wz * cy) * 0.85 + Math.abs(Math.sin(st.gaitPhase)) * capS * 0.25;
        const localFz = rawFz < -2.2 ? -2.2 : rawFz > 2.6 ? 2.6 : rawFz;
        _rigForceScratch[0] = localFx * 0.9;
        _rigForceScratch[1] = 0;
        _rigForceScratch[2] = localFz;
        cSlot.chain.step(CLOTH_ROOT, dt, -9.81, _rigForceScratch, 0.9, CLOTH_PELVIS_COLLIDER);
        const c0 = cSlot.chain.nodes[0];
        const tip = cSlot.chain.nodes[3];
        const dx = tip.x - c0.x;
        const dz = tip.z - c0.z;
        cSlot.offset2[0] = dx < -0.045 ? -0.045 : dx > 0.045 ? 0.045 : dx;
        cSlot.offset2[1] = dz < -0.045 ? -0.045 : dz > 0.05 ? 0.05 : dz;
        st.apronVerletOffset = cSlot.offset2;
        st.apronSwing = cSlot.offset2[1];
        st.hairVerletOffsets = undefined;
        st.hairChain = undefined;
      } else {
        st.hairVerletOffsets = undefined;
        st.hairChain = undefined;
        st.apronVerletOffset = undefined;
      }
    }
  }

  private spawnParticle(
    spec: Omit<SimParticle, 'active' | 'age' | 'baseVy' | 'phase'> & {
      baseVy?: number;
      phase?: number;
    },
  ): void {
    const p = this.particles[this.particleCursor];
    this.particleCursor = (this.particleCursor + 1) % this.particles.length;
    p.active = true;
    p.age = 0;
    p.x = spec.x;
    p.y = spec.y;
    p.z = spec.z;
    p.vx = spec.vx;
    p.vy = spec.vy;
    p.vz = spec.vz;
    p.baseVy = spec.baseVy ?? spec.vy;
    p.phase = spec.phase ?? 0;
    p.life = spec.life;
    p.size = spec.size;
    p.r = spec.r;
    p.g = spec.g;
    p.b = spec.b;
    p.a = spec.a;
    p.kind = spec.kind;
    p.isSplash = spec.isSplash;
  }

  private ensureParticles(): void {
    if (this.particles.length > 0) return;
    for (let i = 0; i < this.maxParticlesCap; i++) {
      this.particles.push({
        active: false,
        x: 0,
        y: 0,
        z: 0,
        vx: 0,
        vy: 0,
        vz: 0,
        baseVy: 0,
        phase: 0,
        age: 0,
        life: 1,
        size: 6,
        r: 1,
        g: 1,
        b: 1,
        a: 0,
        kind: 0,
        isSplash: false,
      });
    }
  }

  /** Step stateful 3D particles with real gravity, wind-angled rain gusts, snow sway, floor splashes, and buoyant steam curls. */
  stepParticles(
    outBuffer: Float32Array,
    maxOut: number,
    dtIn: number,
    t: number,
    opts: {
      isOutdoor: boolean;
      isRaining: boolean;
      isSnowing?: boolean;
      windMph: number;
      gustSeed?: number;
      emitters: { pos: Vec3; kind: 'steam' | 'dust' | 'firefly' }[];
      dynamicSteams: Vec3[];
      /** G6: umbrella-rim drip emitters (world positions), reusing the rain droplet path. */
      dynamicDrips?: Vec3[];
    },
  ): number {
    this.ensureParticles();
    const dt = clamp(dtIn, 0.001, 0.05);
    const gustSeed = opts.gustSeed ?? 0;
    const gust = rainGustMultiplier(t, gustSeed);
    const windVx = -(0.65 + opts.windMph * 0.32) * gust;

    // 1. Spawn outdoor snow (RS-109 / M1: kind = 3, 0.6x rain rate, 0.9–1.6 m/s fall + sway)
    //    or wind-angled outdoor rain (RS-116 / M3: kind = 1, gust-modulated horizontal drift)
    const rainSpawnBase = Math.min(8, Math.max(2, Math.round(dt * 240)));
    if (opts.isOutdoor && opts.isSnowing) {
      this.snowSpawnAccum += rainSpawnBase * 0.6;
      const snowToSpawn = Math.floor(this.snowSpawnAccum + 1e-6);
      this.snowSpawnAccum = Math.max(0, this.snowSpawnAccum - snowToSpawn);
      const snowWindX = -(opts.windMph * 0.045);
      for (let i = 0; i < snowToSpawn; i++) {
        const fallSpeed = 0.9 + this.rand() * 0.7; // strictly [0.9, 1.6] m/s
        const phase = this.rand() * Math.PI * 2;
        this.spawnParticle({
          x: (this.rand() - 0.5) * 14.5 + opts.windMph * 0.06,
          y: 3.4 + this.rand() * 1.6,
          z: (this.rand() - 0.5) * 9.5,
          vx: snowWindX + Math.sin(t * 2.1 + phase) * 0.42,
          vy: -fallSpeed,
          vz: Math.cos(t * 1.7 + phase * 1.3) * 0.34,
          baseVy: -fallSpeed,
          phase,
          life: 2.6 + this.rand() * 0.9,
          size: 7.5 + this.rand() * 3.5,
          r: 0.96,
          g: 0.98,
          b: 1.0,
          a: 0.84,
          kind: 3.0,
          isSplash: false,
        });
      }
    } else if (opts.isOutdoor && opts.isRaining) {
      for (let i = 0; i < rainSpawnBase; i++) {
        this.spawnParticle({
          // Offset spawn slightly upwind so wind-angled rain sheets land across the stage
          x: (this.rand() - 0.5) * 14.5 - windVx * 0.35,
          y: 5.4 + this.rand() * 1.4,
          z: (this.rand() - 0.5) * 9.5,
          vx: windVx * (0.9 + this.rand() * 0.2),
          vy: -(6.8 + this.rand() * 2.2),
          vz: (this.rand() - 0.5) * 0.25,
          life: 1.4,
          size: 13.5,
          r: 0.74,
          g: 0.87,
          b: 1.0,
          a: 0.46,
          kind: 1.0,
          isSplash: false,
        });
      }
    }

    // 2. Spawn buoyant steam puffs from venue emitters & moving coffee mugs
    for (let e = 0; e < opts.emitters.length; e++) {
      const em = opts.emitters[e];
      if (em.kind === 'steam' && this.rand() < dt * 14) {
        this.spawnParticle({
          x: em.pos[0] + (this.rand() - 0.5) * 0.06,
          y: em.pos[1],
          z: em.pos[2] + (this.rand() - 0.5) * 0.06,
          vx: (this.rand() - 0.5) * 0.08,
          vy: 0.34 + this.rand() * 0.16,
          vz: (this.rand() - 0.5) * 0.08,
          life: 1.55 + this.rand() * 0.55,
          size: 10.5,
          r: 0.93,
          g: 0.95,
          b: 0.99,
          a: 0.32,
          kind: 2.0,
          isSplash: false,
        });
      } else if (em.kind === 'dust' && this.rand() < dt * 7) {
        this.spawnParticle({
          x: em.pos[0] + (this.rand() - 0.5) * 4.4,
          y: 0.65 + this.rand() * 2.5,
          z: em.pos[2] + (this.rand() - 0.5) * 2.6,
          vx: (this.rand() - 0.5) * 0.07,
          vy: 0.02 + (this.rand() - 0.5) * 0.04,
          vz: (this.rand() - 0.5) * 0.07,
          life: 3.4 + this.rand() * 1.8,
          size: 4.5,
          r: 1.0,
          g: 0.88,
          b: 0.65,
          a: 0.34,
          kind: 0.0,
          isSplash: false,
        });
      } else if (em.kind === 'firefly' && this.rand() < dt * 6) {
        this.spawnParticle({
          x: em.pos[0] + (this.rand() - 0.5) * 5.2,
          y: 0.45 + this.rand() * 1.65,
          z: em.pos[2] + (this.rand() - 0.5) * 3.8,
          vx: (this.rand() - 0.5) * 0.25,
          vy: (this.rand() - 0.5) * 0.18,
          vz: (this.rand() - 0.5) * 0.25,
          life: 2.8 + this.rand() * 1.5,
          size: 7.5,
          r: 0.92,
          g: 1.0,
          b: 0.42,
          a: 0.80,
          kind: 0.0,
          isSplash: false,
        });
      }
    }

    for (let s = 0; s < opts.dynamicSteams.length; s++) {
      if (this.rand() < dt * 12) {
        const o = opts.dynamicSteams[s];
        this.spawnParticle({
          x: o[0] + (this.rand() - 0.5) * 0.025,
          y: o[1],
          z: o[2] + (this.rand() - 0.5) * 0.025,
          vx: (this.rand() - 0.5) * 0.05,
          vy: 0.28 + this.rand() * 0.12,
          vz: (this.rand() - 0.5) * 0.05,
          life: 1.05 + this.rand() * 0.35,
          size: 7.2,
          r: 0.95,
          g: 0.96,
          b: 1.0,
          a: 0.30,
          kind: 2.0,
          isSplash: false,
        });
      }
    }

    // G6: 2–3 drips falling from the umbrella rim, reusing the rain droplet + splash path.
    const drips = opts.dynamicDrips;
    if (drips) {
      for (let s = 0; s < drips.length; s++) {
        if (this.rand() < dt * 5.5) {
          const o = drips[s];
          this.spawnParticle({
            x: o[0] + (this.rand() - 0.5) * 0.06,
            y: o[1] - 0.02,
            z: o[2] + (this.rand() - 0.5) * 0.06,
            vx: 0,
            vy: -0.35,
            vz: 0,
            life: 0.9,
            size: 4.2,
            r: 0.74,
            g: 0.87,
            b: 1.0,
            a: 0.5,
            kind: 1.0,
            isSplash: false,
          });
        }
      }
    }

    // 3. Integrate forces + floor splash collisions + pack into GPU buffer
    let count = 0;
    const snowWindX = -(opts.windMph * 0.045);
    for (let i = 0; i < this.particles.length; i++) {
      const p = this.particles[i];
      if (!p.active) continue;
      p.age += dt;
      if (p.age >= p.life) {
        p.active = false;
        continue;
      }

      if (p.kind === 1.0) {
        // Rain & splash droplets under gravity + gust-modulated aerodynamic drag
        p.vy -= 9.81 * dt;
        if (!p.isSplash) {
          p.vx += (windVx - p.vx) * Math.min(1, dt * 3.2);
        }
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.z += p.vz * dt;
        // Ground impact splash shifted downwind by windVx!
        if (p.y <= 0.02) {
          if (!p.isSplash && this.rand() < 0.38) {
            p.x += windVx * 0.04;
            p.y = 0.03;
            p.isSplash = true;
            p.age = 0;
            p.life = 0.24 + this.rand() * 0.14;
            const ang = this.rand() * Math.PI * 2;
            const spd = 0.45 + this.rand() * 0.65;
            p.vx = Math.cos(ang) * spd + windVx * 0.22;
            p.vy = 0.95 + this.rand() * 0.65;
            p.vz = Math.sin(ang) * spd;
            p.size = 4.2;
            p.a = 0.52;
          } else {
            p.active = false;
            continue;
          }
        }
      } else if (p.kind === 3.0) {
        // RS-109 / M1: Snowflakes descending gently at 0.9–1.6 m/s with per-flake sinusoidal sway
        const swayFreq = 1.8 + (i % 5) * 0.31;
        p.vy = clamp(p.baseVy + Math.sin(t * 1.7 + p.phase) * 0.06, -1.6, -0.9);
        p.vx = snowWindX + Math.sin(t * swayFreq + p.phase) * 0.42;
        p.vz = Math.cos(t * (swayFreq * 0.83) + p.phase * 1.37) * 0.34;
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.z += p.vz * dt;
        if (p.y <= 0.02) {
          p.active = false;
          continue;
        }
      } else if (p.kind === 2.0) {
        // Buoyant steam plume with smooth curl turbulence + drag
        p.vx += Math.sin(t * 2.2 + p.y * 5.0 + i) * 0.28 * dt;
        p.vz += Math.cos(t * 1.9 + p.x * 4.5 + i) * 0.22 * dt;
        p.vy += 0.18 * dt;
        p.vx *= 1 - Math.min(0.4, dt * 1.6);
        p.vz *= 1 - Math.min(0.4, dt * 1.6);
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.z += p.vz * dt;
      } else {
        // Dust & fireflies gentle curl drift
        p.vx += Math.sin(t * 1.1 + i * 1.7) * 0.14 * dt;
        p.vy += Math.cos(t * 0.9 + i * 2.1) * 0.08 * dt;
        p.vz += Math.sin(t * 0.8 + i * 1.3) * 0.14 * dt;
        p.vx *= 0.97;
        p.vy *= 0.97;
        p.vz *= 0.97;
        p.x += p.vx * dt;
        p.y = clamp(p.y + p.vy * dt, 0.25, 3.6);
        p.z += p.vz * dt;
      }

      if (count < maxOut) {
        const lifeT = p.age / p.life;
        const fade =
          p.kind === 1.0
            ? 1 - lifeT * 0.7
            : p.kind === 3.0
              ? Math.min(1, lifeT * 6) * (1 - lifeT * 0.45)
              : Math.sin(lifeT * Math.PI);
        const o = count * 9;
        outBuffer[o] = p.x;
        outBuffer[o + 1] = p.y;
        outBuffer[o + 2] = p.z;
        outBuffer[o + 3] = p.kind === 2.0 ? p.size * (1 + lifeT * 1.15) : p.size;
        outBuffer[o + 4] = p.r;
        outBuffer[o + 5] = p.g;
        outBuffer[o + 6] = p.b;
        outBuffer[o + 7] = p.a * fade;
        outBuffer[o + 8] = p.isSplash ? 0.0 : p.kind;
        count++;
      }
    }

    return count;
  }

  /** Critically-damped spring camera step + indoor wall clamping so orbit never clips outside room walls. */
  /** H6: zero all camera spring velocities — used when a scene/channel swap snaps the camera. */
  resetCameraSpring(): void {
    this.camAzVel = 0;
    this.camElVel = 0;
    this.camDistVel = 0;
    this.camTargetVel = [0, 0, 0];
  }

  /** Critically-damped spring camera step + indoor wall clamping so orbit never clips outside room walls. */
  stepCamera(
    cur: { az: number; el: number; dist: number; target: Vec3 },
    goal: { az: number; el: number; dist: number; target: Vec3 },
    dtIn: number,
    roomBounds: RoomBounds | null,
    isOutdoor: boolean,
  ): { az: number; el: number; dist: number; target: Vec3; camPos: Vec3 } {
    const dt = clamp(dtIn, 0.001, 0.05);
    const [az, azV] = stepCriticalSpring(cur.az, this.camAzVel, goal.az, 8.2, dt);
    const [el, elV] = stepCriticalSpring(cur.el, this.camElVel, goal.el, 8.2, dt);
    const [dist, distV] = stepCriticalSpring(cur.dist, this.camDistVel, goal.dist, 7.6, dt);
    const [tx, txV] = stepCriticalSpring(cur.target[0], this.camTargetVel[0], goal.target[0], 7.4, dt);
    const [ty, tyV] = stepCriticalSpring(cur.target[1], this.camTargetVel[1], goal.target[1], 7.4, dt);
    const [tz, tzV] = stepCriticalSpring(cur.target[2], this.camTargetVel[2], goal.target[2], 7.4, dt);

    this.camAzVel = azV;
    this.camElVel = elV;
    this.camDistVel = distV;
    this.camTargetVel = [txV, tyV, tzV];

    const target: Vec3 = [tx, ty, tz];
    const camPos: Vec3 = [
      target[0] + Math.sin(az) * Math.cos(el) * dist,
      target[1] + Math.sin(el) * dist,
      target[2] + Math.cos(az) * Math.cos(el) * dist,
    ];

    // Indoor room-wall collision clamping so camera stays cleanly inside architectural walls
    if (!isOutdoor && roomBounds) {
      camPos[0] = clamp(camPos[0], roomBounds.minX + 0.35, roomBounds.maxX - 0.35);
      camPos[1] = clamp(camPos[1], 0.45, roomBounds.maxY - 0.25);
      camPos[2] = Math.max(camPos[2], roomBounds.minZ + 0.45);
    }

    return { az, el, dist, target, camPos };
  }
}
