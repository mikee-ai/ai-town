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

  constructor(private readonly cell = 1.0) {}

  private key(cx: number, cz: number): number {
    // Deterministic 32-bit mix of the integer cell coordinates.
    return ((cx & 0xffff) << 16) | (cz & 0xffff);
  }

  /** Rebuild the grid for one substep (clears the previous frame's buckets). */
  build(items: { id: number; x: number; z: number }[]): void {
    this.cells.clear();
    for (const it of items) {
      const k = this.key(Math.floor(it.x / this.cell), Math.floor(it.z / this.cell));
      const bucket = this.cells.get(k);
      if (bucket) bucket.push(it.id);
      else this.cells.set(k, [it.id]);
    }
  }

  /** Candidate neighbour ids for a point: the 3×3 cell neighbourhood (dedup caller-side). */
  neighbors(x: number, z: number): number[] {
    const cx = Math.floor(x / this.cell);
    const cz = Math.floor(z / this.cell);
    const out: number[] = [];
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const bucket = this.cells.get(this.key(cx + dx, cz + dz));
        if (bucket) out.push(...bucket);
      }
    }
    return out;
  }
}

const DEADLOCK_SPEED = 0.02; // m/s separating speed under which a pair counts as stuck
const DEADLOCK_TIME = 1.2; // s of stuck before the tie-break fires
const SIDESTEP = 0.35; // m along the contact tangent

type PairState = { stuckFor: number; lastSeen: number };

/** Deterministic pairwise deadlock detector: higher id sidesteps along the tangent. */
export class CrowdTieBreaker {
  private readonly pairs = new Map<string, PairState>();
  private frame = 0;

  reset(): void {
    this.pairs.clear();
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
    const lo = Math.min(idA, idB);
    const hi = Math.max(idA, idB);
    const key = `${lo}:${hi}`;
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
      // Impulse spreads the 0.35 m sidestep over ~0.4 s of applied lateral velocity.
      const impulse = (SIDESTEP / 0.4) * 0.25;
      return { sidestepId: hi, ix: tangentX * impulse, iz: tangentZ * impulse };
    }
    return { sidestepId: 0, ix: 0, iz: 0 };
  }

  /** Drop pairs not seen this frame (actors left the scene). */
  prune(): void {
    for (const [key, st] of this.pairs.entries()) {
      if (st.lastSeen !== this.frame) this.pairs.delete(key);
    }
  }
}
