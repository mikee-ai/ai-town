/**
 * G3 crowd-separation helpers (`crowd.ts`) — pure, zero dependencies.
 *
 * The pairwise social-force repulsion in `StagePhysicsWorld.stepActors` was O(n²) and
 * symmetric, so two actors could push each other forever at a doorway or counter. This
 * module provides:
 *   - `SpatialHash` — 1 m uniform grid neighbour query (build + query ≪ 0.05 ms at 12 actors);
 *   - `CrowdTieBreaker` — deterministic deadlock resolution: when a pair's separating
 *     speed stays < 0.02 m/s for 1.2 s, the HIGHER id sidesteps 0.35 m along the pair's
 *     contact tangent (higher id = stable, seed-free choice).
 * The main resident carries 3× mass (renderer passes `isMain`), so incidental NPCs yield.
 */

export class SpatialHash {
  private readonly cells = new Map<number, number[]>();
  private readonly usedBuckets: number[][] = [];

  constructor(private readonly cell = 1.0) {}

  private key(cx: number, cz: number): number {
    // Deterministic 32-bit mix of the integer cell coordinates.
    return ((cx & 0xffff) << 16) | (cz & 0xffff);
  }

  /** Rebuild the grid for one substep (reuses bucket arrays with zero heap churn). */
  build(items: { id: number; x: number; z: number }[]): void {
    for (let i = 0; i < this.usedBuckets.length; i++) {
      this.usedBuckets[i].length = 0;
    }
    this.usedBuckets.length = 0;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const k = this.key(Math.floor(it.x / this.cell), Math.floor(it.z / this.cell));
      let bucket = this.cells.get(k);
      if (!bucket) {
        bucket = [];
        this.cells.set(k, bucket);
      }
      if (bucket.length === 0) {
        this.usedBuckets.push(bucket);
      }
      bucket.push(it.id);
    }
  }

  /** Candidate neighbour ids for a point: the 3×3 cell neighbourhood (dedup caller-side). */
  neighbors(x: number, z: number, out: number[] = []): number[] {
    out.length = 0;
    const cx = Math.floor(x / this.cell);
    const cz = Math.floor(z / this.cell);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const bucket = this.cells.get(this.key(cx + dx, cz + dz));
        if (bucket && bucket.length > 0) {
          for (let k = 0; k < bucket.length; k++) {
            out.push(bucket[k]);
          }
        }
      }
    }
    return out;
  }
}

const DEADLOCK_SPEED = 0.02; // m/s separating speed under which a pair counts as stuck
const DEADLOCK_TIME = 1.2; // s of stuck before the tie-break fires
const SIDESTEP = 0.35; // m along the contact tangent
const SIDESTEP_IMPULSE = (SIDESTEP / 0.4) * 0.25;
const NO_SIDESTEP = { sidestepId: 0, ix: 0, iz: 0 } as const;
const _sidestepOut = { sidestepId: 0, ix: 0, iz: 0 };

type PairState = { stuckFor: number; lastSeen: number };

/** Deterministic pairwise deadlock detector: higher id sidesteps along the tangent. */
export class CrowdTieBreaker {
  private readonly pairs = new Map<number, PairState>();
  private readonly fastStuck = new Float64Array(1024);
  private frame = 0;

  reset(): void {
    this.pairs.clear();
    this.fastStuck.fill(0);
    this.frame = 0;
  }

  /**
   * Feed one pair per substep. Returns a lateral sidestep impulse (m/s) for the higher
   * id, or 0. `sepSpeed` is the pair's separating speed along the contact normal.
   */
  update(
    idA: number,
    idB: number,
    sepSpeed: number,
    tangentX: number,
    tangentZ: number,
    dt: number,
  ): { sidestepId: number; ix: number; iz: number } {
    this.frame++;
    const lo = idA < idB ? idA : idB;
    const hi = idA < idB ? idB : idA;
    if (lo >= 0 && hi < 32 && (lo | 0) === lo && (hi | 0) === hi) {
      const idx = (lo << 5) | hi;
      const stuck = sepSpeed < DEADLOCK_SPEED ? this.fastStuck[idx] + dt : 0;
      if (stuck >= DEADLOCK_TIME) {
        this.fastStuck[idx] = 0;
        _sidestepOut.sidestepId = hi;
        _sidestepOut.ix = tangentX * SIDESTEP_IMPULSE;
        _sidestepOut.iz = tangentZ * SIDESTEP_IMPULSE;
        return _sidestepOut;
      }
      this.fastStuck[idx] = stuck;
      return NO_SIDESTEP;
    }
    const key = lo * 65536 + hi;
    let st = this.pairs.get(key);
    if (!st) {
      st = { stuckFor: 0, lastSeen: this.frame };
      this.pairs.set(key, st);
    }
    st.lastSeen = this.frame;
    if (sepSpeed < DEADLOCK_SPEED) {
      st.stuckFor += dt;
    } else {
      st.stuckFor = 0;
    }
    if (st.stuckFor >= DEADLOCK_TIME) {
      st.stuckFor = 0;
      _sidestepOut.sidestepId = hi;
      _sidestepOut.ix = tangentX * SIDESTEP_IMPULSE;
      _sidestepOut.iz = tangentZ * SIDESTEP_IMPULSE;
      return _sidestepOut;
    }
    return NO_SIDESTEP;
  }

  /** Drop stale pairs when the table grows beyond active scene capacity (zero per-frame Map churn). */
  prune(): void {
    if (this.pairs.size <= 96) return;
    for (const [key, st] of this.pairs) {
      if (this.frame - st.lastSeen > 256) this.pairs.delete(key);
    }
  }
}
