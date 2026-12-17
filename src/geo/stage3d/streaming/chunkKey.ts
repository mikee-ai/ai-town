/**
 * Pure streaming math for the world-streaming backlog (WORLD_STREAMING_STORIES
 * Epic S). No GL, no DOM, no imports — these functions are the parts that must
 * never be debugged in a browser (story W-S3): chunk indexing, chebyshev ring
 * sets, LRU eviction and LOD-tier selection.
 *
 * World space is integer-chunked on 48 m tiles; the camera lives inside exactly
 * one chunk, and every stream decision (load ahead / keep / evict) is expressed
 * against the camera's chunk by chebyshev distance. All functions are
 * deterministic: same inputs ⇒ same outputs, no clock, no randomness.
 */

/** Chunk edge length in metres. */
export const CHUNK_TILE_M = 48;

export type LodTier = 'full' | 'mid' | 'far' | 'impostor';

/** Quality tiers matching the rendering backlog's J2 tiers (T0 full … T2 low). */
export type QualityTier = 'T0' | 'T1' | 'T2';

/** Quality multiplier applied to every LOD distance threshold. */
const TIER_SCALE: Record<QualityTier, number> = {
  T0: 1.0,
  T1: 0.8,
  T2: 0.6,
};

/** Clamp a finite metric to ≥ 0; non-finite inputs (NaN/±∞) degrade to 0. */
function safeMetric(v: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(v, 0) : 0;
}

/** Integer chunk coordinate (floor division onto the 48 m grid). */
export function chunkCoord(axis: number): number {
  return Math.floor(safeMetric(axis) / CHUNK_TILE_M);
}

/**
 * Stable key for the chunk covering world position (x, z) at LOD `tier`.
 * String keys so they can be used directly in Maps/Sets and sorted for
 * determinism.
 */
export function chunkKey(x: number, z: number, tier: LodTier): string {
  return `${chunkCoord(x)}:${chunkCoord(z)}:${tier}`;
}

/**
 * Chebyshev ring sets around the camera chunk. `radii` must satisfy
 * `evict <= keep <= preload` (clamped, never reordered):
 *   - `keep`  — chunks the stream must never evict while the camera is here;
 *   - `preload` — keep + the ring(s) loaded ahead of travel.
 * The returned arrays are sorted by (chebyshev ring, key) so two identical
 * calls always produce identical order.
 */
export function ringOfChunks(
  camX: number,
  camZ: number,
  radii: { evict: number; keep: number; preload: number },
): { keep: string[]; preload: string[] } {
  const evict = Math.max(0, Math.floor(radii.evict) || 0);
  const keepR = Math.max(evict, Math.floor(radii.keep) || 0);
  const preR = Math.max(keepR, Math.floor(radii.preload) || 0);
  const cx = chunkCoord(camX);
  const cz = chunkCoord(camZ);

  const keep: string[] = [];
  const preload: string[] = [];
  const seen = new Set<string>();
  for (let dz = -preR; dz <= preR; dz++) {
    for (let dx = -preR; dx <= preR; dx++) {
      const ring = Math.max(Math.abs(dx), Math.abs(dz)); // chebyshev distance
      // World space is non-negative, so ring neighbours clamp onto the edge.
      const kx = Math.max(0, cx + dx);
      const kz = Math.max(0, cz + dz);
      const key = `${kx}:${kz}:full`;
      if (seen.has(key)) continue; // clamped neighbours collide at the world edge
      seen.add(key);
      if (ring <= keepR) keep.push(key);
      else if (ring <= preR) preload.push(key);
    }
  }
  const byRing = (k: string): number => {
    const [kx, kz] = k.split(':');
    return Math.max(Math.abs(Math.max(0, +kx) - cx), Math.abs(Math.max(0, +kz) - cz));
  };
  keep.sort((a, b) => byRing(a) - byRing(b) || (a < b ? -1 : 1));
  preload.sort((a, b) => byRing(a) - byRing(b) || (a < b ? -1 : 1));
  return { keep, preload };
}

/** LRU bookkeeping: chunkKey → last-used tick (any monotonically comparable value). */
export type LruState = Map<string, number>;

/**
 * Deterministic eviction order for chunks outside `keepSet`: oldest-used
 * first; ties broken by key string so two identical LRU states always evict
 * in the same order. Chunks inside `keepSet` are never returned — a chunk
 * only becomes evictable once it has left the keep ring (hysteresis).
 */
export function evictionOrder(lru: LruState, keepSet: ReadonlySet<string>): string[] {
  const out: Array<{ k: string; t: number }> = [];
  for (const [k, t] of lru) {
    if (!keepSet.has(k)) out.push({ k, t });
  }
  out.sort((a, b) => a.t - b.t || (a.k < b.k ? -1 : 1));
  return out.map((e) => e.k);
}

/**
 * LOD tier for a chunk `distance` (metres, chebyshev from camera chunk edge)
 * under quality `tier`. Lower quality tiers collapse to coarser tiers sooner
 * (thresholds are scaled by TIER_SCALE), so a slow client spends less on far
 * chunks without ever making near chunks worse than `full` → `mid`.
 */
export function lodTierFor(distance: number, tier: QualityTier): LodTier {
  const s = TIER_SCALE[tier] ?? 1.0;
  const d = safeMetric(distance) * s;
  if (d <= 24) return 'full';
  if (d <= 60) return 'mid';
  if (d <= 120) return 'far';
  return 'impostor';
}
