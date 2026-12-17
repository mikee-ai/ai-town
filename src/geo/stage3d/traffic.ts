/**
 * Pure deterministic outdoor street traffic synthesizer (`traffic.ts`) for AI Town TV · Carolinas.
 *
 * RS-117 / O3 + RS-124 / O4:
 *  - 2–3 parked curb cars + 2–3 cruising lane cars (`z = 3.2` eastbound, `z = 5.6` westbound)
 *  - Cruising speeds strictly in `[4.2, 6.8]` m/s when unobstructed
 *  - Smooth ease-in / braking curve whenever an actor or leading car is within `3.5 m` ahead
 *    of the front bumper so vehicles NEVER clip pedestrians or rear-end one another
 *  - Seamless periodic wrapping at `+/- 48 m` around `anchorX`
 */

import { clamp, hashFloat } from './math';
import { CollisionLayer, type BoxCollider2D } from './physics';
import type { AppendCar3DOpts, CarVariant } from './geometry';

export const STREET_CURB_PARKED_Z = 2.05;
export const STREET_EASTBOUND_Z = 2.85;
export const STREET_WESTBOUND_Z = 4.55;
export const STREET_HALF_SPAN = 48;
export const STREET_SPAN = STREET_HALF_SPAN * 2;
export const STREET_BRAKE_DIST = 3.5;
const STREET_STOP_BUFFER = 0.52;

export type TrafficActorObstacle = {
  x: number;
  z: number;
  radius?: number;
};

export type StreetCar = AppendCar3DOpts & {
  id: string;
  role: 'parked' | 'cruising';
  dir: 1 | -1;
  speed: number;
  baseSpeed: number;
  halfLength: number;
  halfWidth: number;
  collider: BoxCollider2D;
};

export type StreetTrafficOpts = {
  t: number;
  anchorX?: number;
  seed?: number | string;
  actors?: readonly TrafficActorObstacle[];
  headlightsOn?: boolean;
  wetness?: number;
  snowAccum?: number;
  /** Optional previous frame's cars for stateful smooth velocity easing & halt persistence. */
  prevCars?: readonly StreetCar[];
  /** Optional timestep (seconds) paired with `prevCars`. */
  dt?: number;
};

const CAR_BODY_PALETTE = [
  '#1e3654',
  '#7e2220',
  '#22443c',
  '#525c68',
  '#2d3f54',
  '#383e46',
  '#1a3b58',
  '#5e3d2b',
] as const;

const CAR_BRAND_PALETTE = ['#e08a2e', '#2e86ab', '#3a7d5c', '#c84b31'] as const;

const PARKED_VARIANTS: readonly CarVariant[] = ['sedan', 'pickup', 'van', 'sedan'];
const CRUISING_VARIANTS: readonly CarVariant[] = ['sedan', 'pickup', 'van', 'box_truck'];

export function carDimensions(variant: CarVariant): {
  length: number;
  width: number;
  wheelRadius: number;
} {
  switch (variant) {
    case 'pickup':
      return { length: 5.15, width: 1.94, wheelRadius: 0.38 };
    case 'van':
      return { length: 5.05, width: 1.96, wheelRadius: 0.36 };
    case 'box_truck':
      return { length: 6.4, width: 2.24, wheelRadius: 0.42 };
    case 'sedan':
    default:
      return { length: 4.45, width: 1.82, wheelRadius: 0.33 };
  }
}

function normalizeSeed(seed?: number | string): number {
  if (typeof seed === 'number' && Number.isFinite(seed)) {
    return (Math.imul(Math.floor(seed), 2654435761) >>> 0) || 1;
  }
  if (typeof seed === 'string' && seed.length > 0) {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < seed.length; i++) {
      h ^= seed.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h || 1;
  }
  return 20261127;
}

/** Wrap world X cleanly into `[anchorX - 48, anchorX + 48)`. */
export function wrapStreetX(x: number, anchorX: number): number {
  const rel =
    ((((x - (anchorX - STREET_HALF_SPAN)) % STREET_SPAN) + STREET_SPAN) % STREET_SPAN) -
    STREET_HALF_SPAN;
  return anchorX + rel;
}

/** Signed forward distance along `dir` on the periodic 96 m street loop in `[-48, +48)`. */
function forwardLoopDelta(fromX: number, toX: number, dir: 1 | -1): number {
  const raw = (toX - fromX) * dir;
  return ((((raw + STREET_HALF_SPAN) % STREET_SPAN) + STREET_SPAN) % STREET_SPAN) - STREET_HALF_SPAN;
}

function smoothstep01(s: number): number {
  const u = clamp(s, 0, 1);
  return u * u * (3 - 2 * u);
}

function makeCarCollider(
  x: number,
  z: number,
  yaw: number,
  halfWidth: number,
  halfLength: number,
  variant: CarVariant,
): BoxCollider2D {
  const absCos = Math.abs(Math.cos(yaw));
  const absSin = Math.abs(Math.sin(yaw));
  const extX = halfWidth * absCos + halfLength * absSin;
  const extZ = halfWidth * absSin + halfLength * absCos;
  return {
    minX: x - extX,
    maxX: x + extX,
    minZ: z - extZ,
    maxZ: z + extZ,
    tag: `car_${variant}`,
    layer: CollisionLayer.VEHICLE,
  };
}

/**
 * Pure deterministic street traffic solver:
 *  - 2–3 parked curb cars (`z = 7.85`)
 *  - 2–3 cruising lane cars (`z = 3.2` eastbound, `z = 5.6` westbound, `4.2–6.8 m/s`)
 *  - Smooth ease-in/braking within `3.5 m` ahead of front bumper so no walker or car is ever clipped
 */
export function resolveStreetTraffic(opts: StreetTrafficOpts): StreetCar[] {
  const t = Number.isFinite(opts.t) ? opts.t : 0;
  const anchorX = opts.anchorX ?? 0;
  const seedInt = normalizeSeed(opts.seed);
  const actors = opts.actors ?? [];
  const headlightsOn = opts.headlightsOn ?? false;
  const wetness = clamp(opts.wetness ?? 0, 0, 1);
  const snowAccum = clamp(opts.snowAccum ?? 0, 0, 1);

  const parkedCount = 2 + (seedInt % 2); // 2 or 3
  const cruisingCount = 2 + ((seedInt >>> 3) % 2); // 2 or 3

  const out: StreetCar[] = [];

  // 1. Deterministic parked curb cars along the north curb bay (clear of intersection crosswalks & hydrants)
  const parkedBaseSlots = [-4.2, 13.6, -22.4];
  for (let i = 0; i < parkedCount; i++) {
    const h = seedInt + i * 97 + 13;
    const variant = PARKED_VARIANTS[Math.floor(hashFloat(h) * PARKED_VARIANTS.length) % PARKED_VARIANTS.length];
    const dims = carDimensions(variant);
    const halfLength = dims.length * 0.5;
    const halfWidth = dims.width * 0.5;
    const jitter = (hashFloat(h + 5) - 0.5) * 1.4;
    const x = wrapStreetX(anchorX + parkedBaseSlots[i] + jitter, anchorX);
    const z = STREET_CURB_PARKED_Z;
    const yaw = -Math.PI * 0.5; // parked facing westbound along south curb
    const bodyHex = CAR_BODY_PALETTE[(seedInt + i * 3) % CAR_BODY_PALETTE.length];
    const brandHex =
      variant === 'van' ? CAR_BRAND_PALETTE[(seedInt + i) % CAR_BRAND_PALETTE.length] : undefined;

    out.push({
      id: `parked_${i}`,
      role: 'parked',
      variant,
      x,
      y: 0,
      z,
      yaw,
      dir: -1,
      speed: 0,
      baseSpeed: 0,
      halfLength,
      halfWidth,
      bodyHex,
      brandHex,
      wheelSpin: 0,
      headlightsOn: false,
      braking: false,
      wetness,
      snowAccum,
      collider: makeCarCollider(x, z, yaw, halfWidth, halfLength, variant),
    });
  }

  // 2. Deterministic cruising lane cars (eastbound z = 3.2, westbound z = 5.6)
  // Cars sharing the same lane share the lane's base loop velocity (spaced 48 m apart) so they
  // never overtake one another on an open road while each lane cruises in [4.2, 6.8] m/s.
  const eastLaneSpeed = 4.55 + hashFloat(seedInt + 301) * 1.9; // [4.55, 6.45]
  const westLaneSpeed = 4.35 + hashFloat(seedInt + 619) * 2.25; // [4.35, 6.60]

  const prevById = new Map<string, StreetCar>();
  if (opts.prevCars) {
    for (let i = 0; i < opts.prevCars.length; i++) {
      const pc = opts.prevCars[i];
      if (pc.role === 'cruising') prevById.set(pc.id, pc);
    }
  }
  const hasStepState = prevById.size > 0 && opts.dt !== undefined && opts.dt > 0;
  const stepDt = hasStepState ? clamp(opts.dt!, 0.0005, 0.1) : 0;

  type CruisingDraft = {
    id: string;
    variant: CarVariant;
    laneZ: number;
    dir: 1 | -1;
    yaw: number;
    baseSpeed: number;
    halfLength: number;
    halfWidth: number;
    wheelRadius: number;
    bodyHex: string;
    brandHex?: string;
    x: number;
    speed: number;
    wheelSpin: number;
    braking: boolean;
  };

  const drafts: CruisingDraft[] = [];
  for (let i = 0; i < cruisingCount; i++) {
    const h = seedInt + i * 151 + 41;
    // i = 0 -> eastbound (z = 3.2), i = 1 -> westbound (z = 5.6), i = 2 -> deterministic lane
    const isEast = i === 0 ? true : i === 1 ? false : (seedInt & 2) === 0;
    const laneZ = isEast ? STREET_EASTBOUND_Z : STREET_WESTBOUND_Z;
    const dir: 1 | -1 = isEast ? 1 : -1;
    const yaw = isEast ? Math.PI * 0.5 : -Math.PI * 0.5;
    const variant =
      CRUISING_VARIANTS[Math.floor(hashFloat(h + 2) * CRUISING_VARIANTS.length) % CRUISING_VARIANTS.length];
    const dims = carDimensions(variant);
    const halfLength = dims.length * 0.5;
    const halfWidth = dims.width * 0.5;

    // Partner in same lane (i === 2) sits 48 m opposite on the 96 m loop
    const sameLaneSlot = i >= 2 ? 1 : 0;
    const phaseOffset =
      (hashFloat((isEast ? seedInt + 71 : seedInt + 193)) * 28 - 14) +
      sameLaneSlot * STREET_HALF_SPAN;
    const laneMeanSpeed = isEast ? eastLaneSpeed : westLaneSpeed;
    // Subtle deterministic speed trim kept strictly within [4.2, 6.8] m/s
    const baseSpeed = clamp(laneMeanSpeed, 4.2, 6.8);
    const id = `cruising_${i}`;
    const prev = prevById.get(id);

    const bodyHex = CAR_BODY_PALETTE[(seedInt + i * 5 + 2) % CAR_BODY_PALETTE.length];
    const brandHex =
      variant === 'van' || variant === 'box_truck'
        ? CAR_BRAND_PALETTE[(seedInt + i + 1) % CAR_BRAND_PALETTE.length]
        : undefined;

    const nomX = wrapStreetX(anchorX + phaseOffset + dir * baseSpeed * t, anchorX);
    drafts.push({
      id,
      variant,
      laneZ,
      dir,
      yaw,
      baseSpeed,
      halfLength,
      halfWidth,
      wheelRadius: dims.wheelRadius,
      bodyHex,
      brandHex,
      x: prev ? wrapStreetX(prev.x, anchorX) : nomX,
      speed: prev ? prev.speed : baseSpeed,
      wheelSpin: prev ? (prev.wheelSpin ?? 0) : (baseSpeed * t) / dims.wheelRadius,
      braking: false,
    });
  }

  // 3. Evaluate ahead clearance against walkers + same-lane cars (3.5 m smooth brake + zero-clip guard)
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < drafts.length; i++) {
      const car = drafts[i];
      let minGap = Infinity;
      let clipPushBackX: number | null = null;

      // Check all pedestrian/actor obstacles near this lane
      for (let a = 0; a < actors.length; a++) {
        const act = actors[a];
        const actR = clamp(act.radius ?? 0.3, 0.15, 0.8);
        if (Math.abs(act.z - car.laneZ) > car.halfWidth + actR + 0.32) continue;

        const centerDelta = forwardLoopDelta(car.x, act.x, car.dir);
        const frontGap = centerDelta - car.halfLength - actR;
        const rearClear = -centerDelta - car.halfLength - actR;

        // If actor overlaps car body or sits within stop buffer ahead of front bumper:
        if (frontGap < STREET_BRAKE_DIST && rearClear < 0.25) {
          if (frontGap < minGap) minGap = frontGap;
          if (frontGap < STREET_STOP_BUFFER) {
            const safeCenterX = wrapStreetX(
              act.x - car.dir * (car.halfLength + actR + STREET_STOP_BUFFER),
              anchorX,
            );
            clipPushBackX = safeCenterX;
          }
        }
      }

      // Check leading cruising cars in the same lane
      for (let j = 0; j < drafts.length; j++) {
        if (i === j) continue;
        const other = drafts[j];
        if (Math.abs(other.laneZ - car.laneZ) > 0.5) continue;

        const centerDelta = forwardLoopDelta(car.x, other.x, car.dir);
        if (centerDelta <= -0.1) continue;
        const bumperGap = centerDelta - car.halfLength - other.halfLength;
        if (bumperGap < minGap) minGap = bumperGap;
        if (bumperGap < STREET_STOP_BUFFER) {
          clipPushBackX = wrapStreetX(
            other.x - car.dir * (car.halfLength + other.halfLength + STREET_STOP_BUFFER),
            anchorX,
          );
        }
      }

      if (hasStepState && pass === 0) {
        if (minGap < STREET_BRAKE_DIST) {
          const ease = smoothstep01(
            (minGap - STREET_STOP_BUFFER) / (STREET_BRAKE_DIST - STREET_STOP_BUFFER),
          );
          const targetSpeed = car.baseSpeed * ease;
          // Brake firmly along smoothstep curve; ease-in gently when accelerating
          if (targetSpeed <= car.speed) {
            car.speed = targetSpeed;
          } else {
            car.speed += (targetSpeed - car.speed) * Math.min(1, stepDt * 2.8);
          }
          car.braking = minGap < STREET_BRAKE_DIST && targetSpeed < car.baseSpeed * 0.98;
          const maxAdvance = Math.max(0, minGap - STREET_STOP_BUFFER);
          const stepDist = Math.min(car.speed * stepDt, maxAdvance);
          if (minGap <= STREET_STOP_BUFFER) {
            car.speed = 0;
            car.braking = true;
          }
          car.x = wrapStreetX(car.x + car.dir * stepDist, anchorX);
          car.wheelSpin += stepDist / car.wheelRadius;
        } else {
          // Open lane ahead: smooth ease-in back up to cruising speed
          car.speed += (car.baseSpeed - car.speed) * Math.min(1, stepDt * 2.8);
          car.speed = clamp(car.speed, 0, car.baseSpeed);
          car.braking = false;
          const stepDist = car.speed * stepDt;
          car.x = wrapStreetX(car.x + car.dir * stepDist, anchorX);
          car.wheelSpin += stepDist / car.wheelRadius;
        }
      } else if (!hasStepState) {
        if (clipPushBackX !== null) {
          car.x = clipPushBackX;
          car.speed = 0;
          car.braking = true;
        } else if (minGap < STREET_BRAKE_DIST) {
          const ease = smoothstep01(
            (minGap - STREET_STOP_BUFFER) / (STREET_BRAKE_DIST - STREET_STOP_BUFFER),
          );
          car.speed = car.baseSpeed * ease;
          car.braking = true;
        } else {
          car.speed = car.baseSpeed;
          car.braking = false;
        }
      } else if (hasStepState && pass === 1 && clipPushBackX !== null) {
        // Final safety clamp if an actor stepped directly onto the bumper between passes
        car.x = clipPushBackX;
        car.speed = 0;
        car.braking = true;
      }
    }
  }

  for (let i = 0; i < drafts.length; i++) {
    const c = drafts[i];
    out.push({
      id: c.id,
      role: 'cruising',
      variant: c.variant,
      x: c.x,
      y: 0,
      z: c.laneZ,
      yaw: c.yaw,
      dir: c.dir,
      speed: c.speed,
      baseSpeed: c.baseSpeed,
      halfLength: c.halfLength,
      halfWidth: c.halfWidth,
      bodyHex: c.bodyHex,
      brandHex: c.brandHex,
      wheelSpin: c.wheelSpin,
      headlightsOn,
      braking: c.braking,
      wetness,
      snowAccum,
      collider: makeCarCollider(c.x, c.laneZ, c.yaw, c.halfWidth, c.halfLength, c.variant),
    });
  }

  return out;
}

/**
 * Optional stateful wrapper around `resolveStreetTraffic` for continuous frame-by-frame
 * rendering without managing `prevCars` externally.
 */
export class StreetTrafficSim {
  private cars: StreetCar[] | undefined;
  private lastT: number | undefined;

  reset(): void {
    this.cars = undefined;
    this.lastT = undefined;
  }

  step(opts: Omit<StreetTrafficOpts, 'prevCars'>): StreetCar[] {
    const dt =
      opts.dt !== undefined
        ? opts.dt
        : this.lastT !== undefined && opts.t >= this.lastT
          ? opts.t - this.lastT
          : undefined;
    this.lastT = opts.t;
    this.cars = resolveStreetTraffic({
      ...opts,
      prevCars: dt !== undefined && dt > 0 ? this.cars : undefined,
      dt,
    });
    return this.cars;
  }
}
