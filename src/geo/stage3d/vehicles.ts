/**
 * Q1 — kinematic vehicles that actually drive (US-002).
 *
 * The street layer already had `StreetTrafficSim` (`traffic.ts`): fixed-lane cruisers,
 * 3.5 m smooth pedestrian braking and car colliders over a wrapping 96 m loop. What it did
 * not have is a vehicle that is *driven*: a body with a steering angle following an authored
 * lane polyline, stopping behind people, exchanging momentum with other vehicles, and running
 * delivery trips that spawn at the street edge, dwell at a dock and despawn.
 *
 * This module is the pure, deterministic half of that (no three.js, no scene): it is imported
 * by the renderer layer, never the other way round. Conventions:
 *  - planar metres, `x` east, `z` north; heading `θ` with forward = (sin θ, cos θ);
 *  - a positive `steerAngle` turns left in that frame and increases `θ`
 *    (turn radius `R = wheelBase / tan(steerAngle)`).
 */

import { clamp, hashFloat } from './math';
import { CollisionLayer, type BoxCollider2D } from './physics';

export type Vec2 = { x: number; z: number };

export type LaneKind = 'lane' | 'dock';

/** An authored centre-line. `closed` lanes wrap (street loops); open lanes end at a despawn. */
export type Lane = {
  id: string;
  kind?: LaneKind;
  points: readonly Vec2[];
  closed: boolean;
  /** Cruise speed for this lane, m/s. */
  speedLimit: number;
};

export type PreparedLane = {
  id: string;
  kind: LaneKind;
  pts: readonly Vec2[];
  /** Cumulative arc length at each point; `cum[n]` is the total. */
  cum: Float64Array;
  length: number;
  closed: boolean;
  speedLimit: number;
};

export const VEHICLE_WHEELBASE = 3.2;
export const VEHICLE_HALF_LENGTH = 2.5;
export const VEHICLE_HALF_WIDTH = 0.95;
export const VEHICLE_MASS = 2200;
export const VEHICLE_STOP_DISTANCE = 3.5;
export const VEHICLE_LOOKAHEAD = 4.5;
export const VEHICLE_MAX_ACCEL = 2.4;
export const VEHICLE_MAX_BRAKE = 6;
export const VEHICLE_MAX_STEER = 0.55;
export const VEHICLE_RESTITUTION = 0.2;
export const DELIVERY_DWELL_MIN_S = 20;
export const DELIVERY_DWELL_MAX_S = 40;

export function prepareLane(lane: Lane): PreparedLane {
  const pts = lane.points;
  const n = pts.length;
  if (n < 2) throw new Error(`lane ${lane.id}: needs at least 2 points`);
  const segCount = lane.closed ? n : n - 1;
  const cum = new Float64Array(n + 1);
  for (let i = 0; i < segCount; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    cum[i + 1] = cum[i] + Math.hypot(b.x - a.x, b.z - a.z);
  }
  return {
    id: lane.id,
    kind: lane.kind ?? 'lane',
    pts,
    cum,
    length: cum[segCount],
    closed: lane.closed,
    speedLimit: lane.speedLimit,
  };
}

export function prepareLanes(lanes: readonly Lane[]): PreparedLane[] {
  return lanes.map(prepareLane);
}

export function wrapLaneS(lane: PreparedLane, s: number): number {
  if (!lane.closed) return clamp(s, 0, lane.length);
  if (lane.length <= 1e-9) return 0;
  const m = s % lane.length;
  return m < 0 ? m + lane.length : m;
}

/** Point + tangent heading at arc length `s` along the lane. */
export function sampleLane(lane: PreparedLane, s: number): { x: number; z: number; heading: number } {
  const ss = wrapLaneS(lane, s);
  const n = lane.pts.length;
  const segCount = lane.closed ? n : n - 1;
  // Last segment whose start is <= ss.
  let lo = 0;
  let hi = segCount - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lane.cum[mid] <= ss) lo = mid;
    else hi = mid - 1;
  }
  const a = lane.pts[lo];
  const b = lane.pts[(lo + 1) % n];
  const segLen = Math.max(1e-9, lane.cum[lo + 1] - lane.cum[lo]);
  const t = clamp((ss - lane.cum[lo]) / segLen, 0, 1);
  return {
    x: a.x + (b.x - a.x) * t,
    z: a.z + (b.z - a.z) * t,
    heading: Math.atan2(b.x - a.x, b.z - a.z),
  };
}

/** Perpendicular distance from a point to the lane centre-line (m). */
export function crossTrackError(lane: PreparedLane, x: number, z: number): number {
  const n = lane.pts.length;
  const segCount = lane.closed ? n : n - 1;
  let best = Infinity;
  for (let i = 0; i < segCount; i++) {
    const a = lane.pts[i];
    const b = lane.pts[(i + 1) % n];
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const l2 = dx * dx + dz * dz;
    const t = l2 > 1e-12 ? clamp(((x - a.x) * dx + (z - a.z) * dz) / l2, 0, 1) : 0;
    const d = Math.hypot(x - (a.x + dx * t), z - (a.z + dz * t));
    if (d < best) best = d;
  }
  return best;
}

export type VehicleRole = 'cruise' | 'delivery';
export type VehiclePhase = 'drive' | 'dwell' | 'done';

export type VehicleBody = {
  id: string;
  laneId: string;
  /** Arc length along the lane, m. */
  laneS: number;
  x: number;
  z: number;
  /** Radians; forward = (sin θ, cos θ). */
  heading: number;
  /** m/s along the heading. */
  speed: number;
  /** Radians, + = left. */
  steerAngle: number;
  wheelBase: number;
  halfLength: number;
  halfWidth: number;
  wheelRadius: number;
  mass: number;
  wheelSpin: number;
  braking: boolean;
  role: VehicleRole;
  phase: VehiclePhase;
  /** Seconds spent in the current phase. */
  phaseT: number;
  /** Dock arc length for delivery runs (m), null for through traffic. */
  dockS: number | null;
  /** How long this run dwells at its dock (20–40 s, deterministic per run). */
  dwellSeconds: number;
  /** True once the dock visit has happened, so a closed lane does not re-trigger it. */
  docked: boolean;
};

export type VehicleSpawn = {
  id: string;
  lane: PreparedLane;
  /** Arc length to start at; delivery runs start at the lane's entry edge. */
  laneS?: number;
  role?: VehicleRole;
  /** Deterministic seed for this run's dwell length. */
  seed?: number;
  /** Arc length of the loading dock, for delivery runs. */
  dockS?: number | null;
  speed?: number;
};

function dwellFor(seed: number): number {
  const span = DELIVERY_DWELL_MAX_S - DELIVERY_DWELL_MIN_S;
  return DELIVERY_DWELL_MIN_S + clamp(hashFloat(seed | 0), 0, 1) * span;
}

export function spawnVehicle(spawn: VehicleSpawn): VehicleBody {
  const s = wrapLaneS(spawn.lane, spawn.laneS ?? 0);
  const at = sampleLane(spawn.lane, s);
  const role = spawn.role ?? 'cruise';
  return {
    id: spawn.id,
    laneId: spawn.lane.id,
    laneS: s,
    x: at.x,
    z: at.z,
    heading: at.heading,
    speed: spawn.speed ?? (role === 'delivery' ? 0 : spawn.lane.speedLimit),
    steerAngle: 0,
    wheelBase: VEHICLE_WHEELBASE,
    halfLength: VEHICLE_HALF_LENGTH,
    halfWidth: VEHICLE_HALF_WIDTH,
    wheelRadius: 0.36,
    mass: VEHICLE_MASS,
    wheelSpin: 0,
    braking: false,
    role,
    phase: 'drive',
    phaseT: 0,
    dockS: spawn.dockS ?? null,
    dwellSeconds: dwellFor(spawn.seed ?? 1),
    docked: false,
  };
}

/** A delivery run: spawns at the lane entry, drives to the dock, dwells, then leaves. */
export function spawnDeliveryRun(
  lane: PreparedLane,
  seed: number,
  dockS: number,
  id = `delivery_${seed}`,
): VehicleBody {
  return spawnVehicle({ id, lane, laneS: 0, role: 'delivery', seed, dockS, speed: 0 });
}

/**
 * A lane authored by the street scene, in block-local metres (origin = block centre).
 * `docks` are local x offsets of the flagged loading bays on this lane.
 */
export type StreetLaneSpec = {
  id: string;
  z: number;
  dir: 1 | -1;
  halfSpan: number;
  speedLimit: number;
  docks: readonly number[];
};

/** Build the drivable polyline for an authored street lane (local coordinates). */
export function buildStreetLane(spec: StreetLaneSpec): PreparedLane {
  const a = spec.dir === 1 ? -spec.halfSpan : spec.halfSpan;
  const b = -a;
  return prepareLane({
    id: spec.id,
    points: [
      { x: a, z: spec.z },
      { x: b, z: spec.z },
    ],
    closed: false,
    speedLimit: spec.speedLimit,
  });
}

/** Arc length of a local dock x offset on this lane. */
export function dockArcLength(spec: StreetLaneSpec, dockX: number): number {
  const s = spec.dir === 1 ? dockX + spec.halfSpan : spec.halfSpan - dockX;
  return clamp(s, 0, spec.halfSpan * 2);
}

/** Planar AABB a van body occupies, for merging into the actor collision set. */
export function vehicleCollider(body: VehicleBody): BoxCollider2D {
  const cos = Math.abs(Math.cos(body.heading));
  const sin = Math.abs(Math.sin(body.heading));
  const extX = body.halfWidth * cos + body.halfLength * sin;
  const extZ = body.halfWidth * sin + body.halfLength * cos;
  return {
    minX: body.x - extX,
    maxX: body.x + extX,
    minZ: body.z - extZ,
    maxZ: body.z + extZ,
    tag: 'car_van',
    layer: CollisionLayer.VEHICLE,
  };
}

/** Stable 32-bit seed from a lane id, so a hub always runs the same delivery schedule. */
export function hashSeed(text: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h || 1;
}

export type DeliveryFleetOpts = {
  lane: PreparedLane;
  /** Arc lengths of the flagged docks on this lane. */
  docks: readonly number[];
  seed: number;
  /** 1-3 runs per hub; derived from the seed when omitted. */
  runs?: number;
};

/**
 * Q1 delivery schedule: 1-3 runs per hub. Each run spawns at the lane's entry edge, drives to
 * its dock, dwells 20-40 s, then leaves and despawns. Bodies stay in lane-local coordinates so
 * the renderer can drop the whole fleet at the camera anchor without rebuilding anything.
 */
export class DeliveryFleet {
  readonly lane: PreparedLane;
  readonly runs: number;
  private readonly docks: readonly number[];
  private readonly seed: number;
  private bodies: VehicleBody[] = [];
  private spawned = 0;
  private timer = 0;

  constructor(opts: DeliveryFleetOpts) {
    if (opts.docks.length === 0) throw new Error(`delivery fleet ${opts.lane.id}: no docks`);
    this.lane = opts.lane;
    this.docks = opts.docks;
    this.seed = opts.seed | 0;
    this.runs = clamp(opts.runs ?? 1 + Math.floor(hashFloat(this.seed + 17) * 3), 1, 3);
  }

  get vans(): readonly VehicleBody[] {
    return this.bodies;
  }

  get spawnedRuns(): number {
    return this.spawned;
  }

  step(dt: number, actors: readonly VehicleActor[] = []): VehicleBody[] {
    if (this.spawned < this.runs) {
      this.timer -= clamp(dt, 0, 0.1);
      if (this.timer <= 0) {
        const idx = this.spawned++;
        const dockS = this.docks[idx % this.docks.length];
        this.bodies.push(
          spawnDeliveryRun(this.lane, this.seed + idx * 7919, dockS, `van_${this.seed}_${idx}`),
        );
        this.timer = 18 + hashFloat(this.seed + idx * 131) * 14;
      }
    }
    stepVehicles(this.bodies, [this.lane], { dt, actors });
    for (let i = this.bodies.length - 1; i >= 0; i--) {
      if (this.bodies[i].phase === 'done') this.bodies.splice(i, 1);
    }
    return this.bodies;
  }
}

export type VehicleActor = { x: number; z: number; radius?: number };

export type StepVehiclesOpts = {
  dt: number;
  actors?: readonly VehicleActor[];
  stopDistance?: number;
  lookahead?: number;
  maxAccel?: number;
  maxBrake?: number;
  restitution?: number;
};

/**
 * Integrate one kinematic bicycle step. Exported so the steering-radius invariant can be
 * asserted directly against the closed-form `R = wheelBase / tan(steerAngle)`.
 */
export function integrateBicycleModel(body: VehicleBody, dt: number): void {
  body.heading += (body.speed / body.wheelBase) * Math.tan(body.steerAngle) * dt;
  body.x += Math.sin(body.heading) * body.speed * dt;
  body.z += Math.cos(body.heading) * body.speed * dt;
  body.wheelSpin += (body.speed * dt) / body.wheelRadius;
}

/** Pure-pursuit steering angle toward the lookahead point on `lane`. */
export function purePursuitSteer(body: VehicleBody, lane: PreparedLane, lookahead: number): number {
  const ld = Math.max(1, lookahead);
  const target = sampleLane(lane, body.laneS + ld);
  const dx = target.x - body.x;
  const dz = target.z - body.z;
  const cosH = Math.cos(body.heading);
  const sinH = Math.sin(body.heading);
  const forward = dx * sinH + dz * cosH;
  const left = dx * cosH - dz * sinH;
  if (forward <= 0.05) return 0;
  const alpha = Math.atan2(left, forward);
  const delta = Math.atan2((2 * body.wheelBase * Math.sin(alpha)) / ld, 1);
  return clamp(delta, -VEHICLE_MAX_STEER, VEHICLE_MAX_STEER);
}

/** Largest clear gap ahead of the front bumper along the lane, clamped to `stopDistance`. */
function clearanceAhead(
  body: VehicleBody,
  lane: PreparedLane,
  actors: readonly VehicleActor[],
  bodyLength: readonly VehicleBody[],
  stopDistance: number,
  dockHold: boolean,
): number {
  let gap = stopDistance;
  const bumper = body.laneS + body.halfLength;
  for (let i = 0; i < actors.length; i++) {
    const a = actors[i];
    const r = clamp(a.radius ?? 0.3, 0.15, 0.8);
    const near = laneLateral(lane, a.x, a.z);
    // Ignore people who are not actually in this lane's corridor.
    if (Math.abs(near.lateral) > body.halfWidth + r + 0.25) continue;
    const ahead = near.s - bumper;
    if (ahead < -body.halfLength * 2) continue;
    gap = Math.min(gap, Math.max(0, ahead - r));
  }
  for (let i = 0; i < bodyLength.length; i++) {
    const other = bodyLength[i];
    if (other === body || other.laneId !== body.laneId) continue;
    const ahead = other.laneS - other.halfLength - bumper;
    if (ahead < 0) continue;
    gap = Math.min(gap, ahead);
  }
  if (dockHold) gap = 0;
  return gap;
}

/** Nearest station on the lane and the signed lateral offset from its centre-line. */
export function laneLateral(lane: PreparedLane, x: number, z: number): { s: number; lateral: number } {
  const n = lane.pts.length;
  const segCount = lane.closed ? n : n - 1;
  let bestS = 0;
  let bestAbs = Infinity;
  let bestSigned = 0;
  for (let i = 0; i < segCount; i++) {
    const a = lane.pts[i];
    const b = lane.pts[(i + 1) % n];
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const l2 = dx * dx + dz * dz;
    const t = l2 > 1e-12 ? clamp(((x - a.x) * dx + (z - a.z) * dz) / l2, 0, 1) : 0;
    const px = a.x + dx * t;
    const pz = a.z + dz * t;
    const ox = x - px;
    const oz = z - pz;
    const segLen = Math.sqrt(l2);
    const signed = segLen > 1e-12 ? (ox * (dz / segLen) - oz * (dx / segLen)) : 0;
    const abs = Math.abs(signed);
    if (abs < bestAbs) {
      bestAbs = abs;
      bestSigned = signed;
      bestS = lane.cum[i] + segLen * t;
    }
  }
  return { s: bestS, lateral: bestSigned };
}

/**
 * Advance every vehicle one fixed step: dock phases, clearance braking, pure-pursuit steering,
 * bicycle integration and finally vehicle-vs-vehicle impulses (restitution 0.2).
 * Bodies are updated in place and returned.
 */
export function stepVehicles(
  bodies: VehicleBody[],
  lanes: readonly PreparedLane[],
  opts: StepVehiclesOpts,
): VehicleBody[] {
  const dt = clamp(opts.dt, 1e-4, 0.1);
  const actors = opts.actors ?? [];
  const stopDistance = opts.stopDistance ?? VEHICLE_STOP_DISTANCE;
  const lookahead = opts.lookahead ?? VEHICLE_LOOKAHEAD;
  const maxAccel = opts.maxAccel ?? VEHICLE_MAX_ACCEL;
  const maxBrake = opts.maxBrake ?? VEHICLE_MAX_BRAKE;
  const restitution = opts.restitution ?? VEHICLE_RESTITUTION;

  const byId = new Map<string, PreparedLane>();
  for (let i = 0; i < lanes.length; i++) byId.set(lanes[i].id, lanes[i]);

  for (let i = 0; i < bodies.length; i++) {
    const body = bodies[i];
    const lane = byId.get(body.laneId);
    if (!lane || body.phase === 'done') continue;
    body.phaseT += dt;

    // 1. Delivery phases: arrive at the dock, hold for the run's dwell, then go.
    if (body.role === 'delivery' && body.dockS !== null && !body.docked) {
      const dock = body.dockS;
      if (body.laneS + body.halfLength >= dock - 0.15) {
        if (body.phase !== 'dwell') {
          body.phase = 'dwell';
          body.phaseT = 0;
        }
      }
      if (body.phase === 'dwell' && body.phaseT >= body.dwellSeconds) {
        body.phase = 'drive';
        body.phaseT = 0;
        body.docked = true;
      }
    }

    const dockHold = body.phase === 'dwell';
    // 2. Target speed from lane limit and the clearance ahead.
    const gap = clearanceAhead(body, lane, actors, bodies, stopDistance, dockHold);
    let target: number;
    if (dockHold) target = 0;
    else if (gap >= stopDistance) target = lane.speedLimit;
    else if (gap <= 0.05) target = 0;
    else {
      // Creep-to-stop: full stop at the bumper, full speed at the stop distance.
      target = lane.speedLimit * clamp((gap - 0.05) / (stopDistance - 0.05), 0, 1);
    }
    // Delivery runs bleed speed on the way in so they park at the dock, not past it.
    if (body.role === 'delivery' && body.dockS !== null && !body.docked && !dockHold) {
      const remaining = Math.max(0, body.dockS - (body.laneS + body.halfLength));
      if (remaining < 10) {
        target = Math.min(target, Math.max(0.5, Math.sqrt(2 * 3 * remaining)));
      }
    }

    // 3. Accelerate/brake within the vehicle's limits.
    if (target > body.speed) body.speed = Math.min(target, body.speed + maxAccel * dt);
    else body.speed = Math.max(target, body.speed - maxBrake * dt);
    body.braking = target < body.speed - 1e-6 || (target === 0 && body.speed > 0.05);

    // 4. Steering: pure pursuit along the lane, rate-limited by the steering actuator.
    const want = body.phase === 'dwell' ? 0 : purePursuitSteer(body, lane, lookahead);
    const slew = 3.2 * dt;
    body.steerAngle += clamp(want - body.steerAngle, -slew, slew);

    // 5. Integrate.
    integrateBicycleModel(body, dt);
    if (body.speed > 0) {
      body.laneS = wrapLaneS(lane, body.laneS + body.speed * dt);
    }

    // 6. Despawn past the end of an open lane.
    if (!lane.closed && body.laneS >= lane.length - 0.05) {
      body.phase = 'done';
      body.speed = 0;
      body.steerAngle = 0;
    }
  }

  // 7. Vehicle-vs-vehicle impulse exchange (2D discs, mass-weighted, restitution 0.2).
  for (let i = 0; i < bodies.length; i++) {
    const a = bodies[i];
    if (a.phase === 'done') continue;
    for (let j = i + 1; j < bodies.length; j++) {
      const b = bodies[j];
      if (b.phase === 'done') continue;
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const dist = Math.hypot(dx, dz);
      const minDist = (a.halfLength + b.halfLength) * 0.62;
      if (dist >= minDist || dist < 1e-6) continue;
      const nx = dx / dist;
      const nz = dz / dist;
      const overlap = minDist - dist;
      const totalMass = a.mass + b.mass;
      a.x -= nx * overlap * (b.mass / totalMass);
      a.z -= nz * overlap * (b.mass / totalMass);
      b.x += nx * overlap * (a.mass / totalMass);
      b.z += nz * overlap * (a.mass / totalMass);

      const avx = Math.sin(a.heading) * a.speed;
      const avz = Math.cos(a.heading) * a.speed;
      const bvx = Math.sin(b.heading) * b.speed;
      const bvz = Math.cos(b.heading) * b.speed;
      const closing = (bvx - avx) * nx + (bvz - avz) * nz;
      if (closing > 0) continue;
      const impulse = (-(1 + restitution) * closing) / (1 / a.mass + 1 / b.mass);
      const newA = avx - (impulse / a.mass) * nx;
      const newAz = avz - (impulse / a.mass) * nz;
      const newB = bvx + (impulse / b.mass) * nx;
      const newBz = bvz + (impulse / b.mass) * nz;
      a.speed = Math.hypot(newA, newAz);
      b.speed = Math.hypot(newB, newBz);
      if (a.speed > 1e-6) a.heading = Math.atan2(newA, newAz);
      if (b.speed > 1e-6) b.heading = Math.atan2(newB, newBz);
    }
  }

  return bodies;
}
