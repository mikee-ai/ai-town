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
 */

import { clamp, hashFloat, type Vec3 } from './math';
import { CrowdTieBreaker, SpatialHash } from './crowd';
import { gaitStridePerCycle } from './characters';

export type BoxCollider2D = {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  tag?: string;
};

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
  lastSeenFrame: number;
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

  step(
    root: Vec3,
    dt: number,
    gravityY: number,
    wind: Vec3,
    damping = 0.94,
    sphereCollider?: { c: Vec3; r: number },
  ): void {
    const dt2 = dt * dt;
    const n0 = this.nodes[0];
    n0.x = n0.px = root[0];
    n0.y = n0.py = root[1];
    n0.z = n0.pz = root[2];

    for (let i = 1; i < this.nodes.length; i++) {
      const nd = this.nodes[i];
      const vx = (nd.x - nd.px) * damping;
      const vy = (nd.y - nd.py) * damping;
      const vz = (nd.z - nd.pz) * damping;
      nd.px = nd.x;
      nd.py = nd.y;
      nd.pz = nd.z;
      nd.x += vx + wind[0] * dt2;
      nd.y += vy + (gravityY + wind[1]) * dt2;
      nd.z += vz + wind[2] * dt2;
    }

    // 3 PBD distance constraint + optional sphere pushout iterations
    for (let iter = 0; iter < 3; iter++) {
      n0.x = root[0];
      n0.y = root[1];
      n0.z = root[2];
      for (let i = 1; i < this.nodes.length; i++) {
        const a = this.nodes[i - 1];
        const b = this.nodes[i];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dz = b.z - a.z;
        const dist = Math.hypot(dx, dy, dz) || 1e-5;
        const diff = (dist - this.segLen) / dist;
        if (i === 1) {
          b.x -= dx * diff;
          b.y -= dy * diff;
          b.z -= dz * diff;
        } else {
          a.x += dx * diff * 0.5;
          a.y += dy * diff * 0.5;
          a.z += dz * diff * 0.5;
          b.x -= dx * diff * 0.5;
          b.y -= dy * diff * 0.5;
          b.z -= dz * diff * 0.5;
        }
        if (sphereCollider) {
          const sx = b.x - sphereCollider.c[0];
          const sy = b.y - sphereCollider.c[1];
          const sz = b.z - sphereCollider.c[2];
          const sd = Math.hypot(sx, sy, sz);
          if (sd < sphereCollider.r && sd > 1e-5) {
            const push = (sphereCollider.r - sd) / sd;
            b.x += sx * push;
            b.y += sy * push;
            b.z += sz * push;
          }
        }
      }
    }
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
    const gOverL = 9.81 / Math.max(length, 0.2);
    const alphaX = -gOverL * Math.sin(this.thetaX) - damping * this.omegaX + windForceX;
    const alphaZ = -gOverL * Math.sin(this.thetaZ) - damping * this.omegaZ + windForceZ;
    this.omegaX += alphaX * dt;
    this.omegaZ += alphaZ * dt;
    this.thetaX = clamp(this.thetaX + this.omegaX * dt, -0.35, 0.35);
    this.thetaZ = clamp(this.thetaZ + this.omegaZ * dt, -0.35, 0.35);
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

/** Resolve 2D circle (actor capsule) against a static 2D AABB furniture collider. */
export function resolveCircleAABB2D(
  x: number,
  z: number,
  radius: number,
  box: BoxCollider2D,
): [number, number, boolean] {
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
  age: number;
  life: number;
  size: number;
  r: number;
  g: number;
  b: number;
  a: number;
  kind: number; // 0 = dust/firefly, 1 = rain/splash, 2 = steam
  isSplash: boolean;
};

export class StagePhysicsWorld {
  private readonly actors = new Map<number, ActorPhysicsState>();
  private readonly particles: SimParticle[] = [];
  private readonly crowdHash = new SpatialHash(1.0);
  private readonly tieBreaker = new CrowdTieBreaker();
  private particleCursor = 0;
  private frameCounter = 0;
  private accum = 0;
  private rngState = 1337;
  readonly lampPendulum = new Pendulum2D();

  // Critically-damped camera spring velocities
  camAzVel = 0;
  camElVel = 0;
  camDistVel = 0;
  camTargetVel: Vec3 = [0, 0, 0];

  constructor(maxParticles = 420) {
    for (let i = 0; i < maxParticles; i++) {
      this.particles.push({
        active: false,
        x: 0,
        y: 0,
        z: 0,
        vx: 0,
        vy: 0,
        vz: 0,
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

  private rand(): number {
    this.rngState = (Math.imul(this.rngState, 1664525) + 1013904223) >>> 0;
    return this.rngState / 4294967296;
  }

  resetScene(): void {
    this.actors.clear();
    this.tieBreaker.reset();
    for (let i = 0; i < this.particles.length; i++) this.particles[i].active = false;
    this.lampPendulum.thetaX = 0;
    this.lampPendulum.thetaZ = 0;
    this.lampPendulum.omegaX = 0.08;
    this.lampPendulum.omegaZ = -0.05;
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
    const dt = clamp(dtIn, 0.001, 0.05);
    const windAccelX = isOutdoor ? -(windMph * 0.14) : 0;

    // 1. Ensure every active target has a persistent physical state
    for (const tg of targets) {
      let st = this.actors.get(tg.id);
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
          lastSeenFrame: this.frameCounter,
        };
        this.actors.set(tg.id, st);
      } else {
        st.lastSeenFrame = this.frameCounter;
        // Snap if actor switched venues / jumped > 3.5m in one tick
        if (Math.hypot(tg.x - st.x, tg.z - st.z) > 3.5) {
          st.x = tg.x;
          st.y = tg.y;
          st.z = tg.z;
          st.vx = 0;
          st.vz = 0;
          st.yaw = tg.yaw;
        }
      }
    }

    // Prune stale actors no longer in the scene
    for (const [id, st] of this.actors.entries()) {
      if (this.frameCounter - st.lastSeenFrame > 30) {
        this.actors.delete(id);
      }
    }

    // 2. Fixed-timestep integration (substepped cleanly at 1/60s)
    const FIXED_DT = 1 / 60;
    this.accum = Math.min(this.accum + dt, 0.06);
    const steps = Math.max(1, Math.floor(this.accum / FIXED_DT));
    const subDt = this.accum / steps;
    this.accum = 0;

    const windGust = Math.sin(this.frameCounter * 0.035) * (isOutdoor ? windMph * 0.025 : 0.04);
    this.lampPendulum.step(dt, windGust * 0.35, Math.cos(this.frameCounter * 0.027) * 0.02);

    const activeList = targets.map((tg) => ({ tg, st: this.actors.get(tg.id)! }));
    const targetById = new Map<number, ActorPhysicsTarget>();
    for (const tg of targets) targetById.set(tg.id, tg);

    for (let s = 0; s < steps; s++) {
      // G3: rebuild the 1 m spatial hash for this substep (moving actors only).
      this.crowdHash.build(
        activeList
          .filter((a) => !a.tg.sleeping)
          .map((a) => ({ id: a.st.id, x: a.st.x, z: a.st.z })),
      );
      this.tieBreaker.prune();
      for (let i = 0; i < activeList.length; i++) {
        const { tg, st } = activeList[i];
        // G1: stand/walk actors follow the scene's highest walkable surface under their
        // feet (floor, rug, bed, counter, curb) so they never sink through rugs or beds;
        // seated/sleeping actors keep the behaviour y (seat shell / bed top).
        if (!tg.seated && !tg.sleeping) {
          const groundY = groundYAt ? groundYAt(st.x, st.z) : tg.y;
          const yTarget = Math.max(tg.y, groundY);
          st.y += (yTarget - st.y) * Math.min(1, subDt * 12);
        } else {
          st.y += (tg.y - st.y) * Math.min(1, subDt * 12);
        }

        if (tg.seated || tg.sleeping) {
          // Smoothly settle onto seat/bed without furniture pushout fighting the chair collider
          const [nx, nvx] = stepCriticalSpring(st.x, st.vx, tg.x, 9.0, subDt);
          const [nz, nvz] = stepCriticalSpring(st.z, st.vz, tg.z, 9.0, subDt);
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
          // Goal-seeking steering force + velocity damping
          const dx = tg.x - st.x;
          const dz = tg.z - st.z;
          const dist = Math.hypot(dx, dz);
          const maxSpd = 1.65 * tg.energyPace;
          const desiredVx = dist > 0.02 ? (dx / dist) * Math.min(maxSpd, dist * 4.2) : 0;
          const desiredVz = dist > 0.02 ? (dz / dist) * Math.min(maxSpd, dist * 4.2) : 0;

          let fx = (desiredVx - st.vx) * 7.5;
          let fz = (desiredVz - st.vz) * 7.5;

          // G3: spatial-hash neighbours + mass-weighted social-force repulsion (main
          // resident 3× mass so incidental NPCs yield), with the deterministic deadlock
          // tie-break — replaces the symmetric O(n²) scan that let pairs push forever.
          const candidates = this.crowdHash.neighbors(st.x, st.z);
          for (let j = 0; j < candidates.length; j++) {
            const other = this.actors.get(candidates[j]);
            if (!other || other.id === st.id) continue;
            const otg = targetById.get(candidates[j]);
            if (!otg || otg.sleeping) continue;
            const rx = st.x - other.x;
            const rz = st.z - other.z;
            const rDist = Math.hypot(rx, rz);
            const minSep = 0.78;
            if (rDist < minSep && rDist > 1e-4) {
              const otherMass = otg.isMain ? 3 : 1;
              const myMass = tg.isMain ? 3 : 1;
              const w = (otherMass / (otherMass + myMass)) * 1.6; // heavier partner pushes me harder
              const strength = ((minSep - rDist) / minSep) * 14.0 * w;
              fx += (rx / rDist) * strength;
              fz += (rz / rDist) * strength;
              // G3: deadlock tie-break — if this pair stops separating for 1.2 s, the
              // higher id sidesteps along the contact tangent.
              const nx = rx / rDist;
              const nz = rz / rDist;
              const sepSpeed = (other.vx - st.vx) * nx + (other.vz - st.vz) * nz;
              const tb = this.tieBreaker.update(st.id, other.id, sepSpeed, -nz, nx, subDt);
              if (tb.sidestepId === st.id) {
                st.vx += tb.ix;
                st.vz += tb.iz;
              }
            }
          }

          st.ax = clamp(fx, -12, 12);
          st.az = clamp(fz, -12, 12);
          st.vx = clamp(st.vx + st.ax * subDt, -maxSpd * 1.2, maxSpd * 1.2);
          st.vz = clamp(st.vz + st.az * subDt, -maxSpd * 1.2, maxSpd * 1.2);
          st.x += st.vx * subDt;
          st.z += st.vz * subDt;

          // G2: capsule-vs-AABB furniture sliding collisions — per-actor radius from build
          // width, correction clamped to 0.12 m/substep (slide, never teleport through
          // furniture), 2 passes so a pushout from one box cannot leave the actor inside
          // another.
          const actorRadius = clamp(tg.radius ?? 0.28, 0.2, 0.36);
          for (let pass = 0; pass < 2; pass++) {
            let moved = false;
            for (let c = 0; c < colliders.length; c++) {
              const [cx, cz, hit] = resolveCircleAABB2D(st.x, st.z, actorRadius, colliders[c]);
              if (hit) {
                const cdx = cx - st.x;
                const cdz = cz - st.z;
                const cDist = Math.hypot(cdx, cdz);
                const maxCorrection = 0.12;
                if (cDist > maxCorrection) {
                  const k = maxCorrection / cDist;
                  st.x += cdx * k;
                  st.z += cdz * k;
                } else {
                  st.x = cx;
                  st.z = cz;
                }
                moved = true;
              }
            }
            if (!moved) break;
          }

          // Room boundary clamp
          if (roomBounds) {
            st.x = clamp(st.x, roomBounds.minX + 0.38, roomBounds.maxX - 0.38);
            st.z = clamp(st.z, roomBounds.minZ + 0.38, roomBounds.maxZ - 0.35);
          }

          st.speed = Math.hypot(st.vx, st.vz);
          // Velocity-coupled zero-slide gait phase: cadence = speed / stridePerCycle, so
          // the H1 linear stance sweep always matches the body speed exactly.
          if (tg.isTreadmill) {
            st.gaitPhase += 10.6 * tg.energyPace * subDt;
          } else if (st.speed > 0.04) {
            st.gaitPhase += (st.speed / gaitStridePerCycle('walk')) * Math.PI * 2 * subDt;
          }

          // Forward acceleration lean & centripetal turn banking
          const cy = Math.cos(st.yaw);
          const sy = Math.sin(st.yaw);
          const fwdAccel = st.ax * sy + st.az * cy;
          const latAccel = st.ax * cy - st.az * sy;
          st.leanAccel += (clamp(fwdAccel * 0.018, -0.06, 0.09) - st.leanAccel) * Math.min(1, subDt * 8);
          st.bankRoll += (clamp(-latAccel * 0.016, -0.07, 0.07) - st.bankRoll) * Math.min(1, subDt * 8);
        }

        // Smooth angular spring for yaw
        const yawErr = shortestAngleDiff(st.yaw, tg.yaw);
        const [newYaw, newYawVel] = stepCriticalSpring(st.yaw, st.yawVel, st.yaw + yawErr, 7.5, subDt);
        st.yaw = newYaw;
        st.yawVel = newYawVel;

        // Secondary 2nd-order damped spring for hair & apron hem reacting to inertia + wind!
        const hairTargetX = clamp(-st.ax * 0.008 + windAccelX * 0.012, -0.045, 0.045);
        const hairTargetZ = clamp(-st.az * 0.008 - st.speed * 0.018, -0.055, 0.045);
        [st.hairSwayX, st.hairVelX] = stepCriticalSpring(st.hairSwayX, st.hairVelX, hairTargetX, 6.2, subDt);
        [st.hairSwayZ, st.hairVelZ] = stepCriticalSpring(st.hairSwayZ, st.hairVelZ, hairTargetZ, 6.2, subDt);

        const apronTarget = clamp(Math.sin(st.gaitPhase) * Math.min(1, st.speed) * 0.032 + st.leanAccel * 0.35, -0.04, 0.05);
        [st.apronSwing, st.apronVel] = stepCriticalSpring(st.apronSwing, st.apronVel, apronTarget, 7.0, subDt);
      }
    }

    return this.actors;
  }

  private spawnParticle(spec: Omit<SimParticle, 'active' | 'age'>): void {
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
    p.life = spec.life;
    p.size = spec.size;
    p.r = spec.r;
    p.g = spec.g;
    p.b = spec.b;
    p.a = spec.a;
    p.kind = spec.kind;
    p.isSplash = spec.isSplash;
  }

  /** Step stateful 3D particles with real gravity, wind drag, floor splashes, and buoyant steam curls. */
  stepParticles(
    outBuffer: Float32Array,
    maxOut: number,
    dtIn: number,
    t: number,
    opts: {
      isOutdoor: boolean;
      isRaining: boolean;
      windMph: number;
      emitters: { pos: Vec3; kind: 'steam' | 'dust' | 'firefly' }[];
      dynamicSteams: Vec3[];
      /** G6: umbrella-rim drip emitters (world positions), reusing the rain droplet path. */
      dynamicDrips?: Vec3[];
    },
  ): number {
    const dt = clamp(dtIn, 0.001, 0.05);
    const windVx = -(0.55 + opts.windMph * 0.09);

    // 1. Spawn outdoor rain with true downward gravity + wind drag
    if (opts.isOutdoor && opts.isRaining) {
      const toSpawn = Math.min(8, Math.max(2, Math.round(dt * 240)));
      for (let i = 0; i < toSpawn; i++) {
        this.spawnParticle({
          x: (this.rand() - 0.5) * 14.5 + opts.windMph * 0.08,
          y: 5.4 + this.rand() * 1.4,
          z: (this.rand() - 0.5) * 9.5,
          vx: windVx * (0.85 + this.rand() * 0.3),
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
    for (let i = 0; i < this.particles.length; i++) {
      const p = this.particles[i];
      if (!p.active) continue;
      p.age += dt;
      if (p.age >= p.life) {
        p.active = false;
        continue;
      }

      if (p.kind === 1.0) {
        // Rain & splash droplets under gravity + aerodynamic drag
        p.vy -= 9.81 * dt;
        if (!p.isSplash) {
          p.vx += (windVx - p.vx) * Math.min(1, dt * 1.8);
        }
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.z += p.vz * dt;
        // Ground impact splash!
        if (p.y <= 0.02) {
          if (!p.isSplash && this.rand() < 0.38) {
            p.y = 0.03;
            p.isSplash = true;
            p.age = 0;
            p.life = 0.24 + this.rand() * 0.14;
            const ang = this.rand() * Math.PI * 2;
            const spd = 0.45 + this.rand() * 0.65;
            p.vx = Math.cos(ang) * spd;
            p.vy = 0.95 + this.rand() * 0.65;
            p.vz = Math.sin(ang) * spd;
            p.size = 4.2;
            p.a = 0.52;
          } else {
            p.active = false;
            continue;
          }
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
        const fade = p.kind === 1.0 ? 1 - lifeT * 0.7 : Math.sin(lifeT * Math.PI);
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
