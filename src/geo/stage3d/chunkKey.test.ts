/**
 * Story W-S3 — Jest baselines for pure streaming math.
 *
 * Chunk indexing, ring sets, eviction and LOD selection must never be debugged
 * in a browser. This file pins them as pure functions: ring shape at chunk
 * borders, LRU eviction with keep-set hysteresis, and determinism (same
 * inputs, same outputs, 1,000 iterations).
 */

import {
  CHUNK_TILE_M,
  type LruState,
  chunkCoord,
  chunkKey,
  evictionOrder,
  lodTierFor,
  ringOfChunks,
} from './streaming/chunkKey';

const describeBlock = 'W-S3 streaming math';

describe(describeBlock, () => {
  describe('chunkKey', () => {
    it('floors world metres onto 48 m integer tiles', () => {
      expect(CHUNK_TILE_M).toBe(48);
      expect(chunkCoord(0)).toBe(0);
      expect(chunkCoord(47.999)).toBe(0);
      expect(chunkCoord(48)).toBe(1);
      expect(chunkCoord(48.001)).toBe(1);
      expect(chunkCoord(-1)).toBe(0); // clamped: world space is non-negative
      expect(chunkCoord(95.9)).toBe(1);
      expect(chunkCoord(96)).toBe(2);
    });

    it('encodes chunk coords and tier in a stable key', () => {
      expect(chunkKey(10, 20, 'full')).toBe('0:0:full');
      expect(chunkKey(47.9, 48.1, 'mid')).toBe('0:1:mid');
      expect(chunkKey(48, 48, 'far')).toBe('1:1:far');
      // Different tiers on the same tile are different chunks (different draws).
      expect(chunkKey(10, 10, 'full')).not.toBe(chunkKey(10, 10, 'impostor'));
      expect(chunkKey(10, 10, 'full')).not.toBe(chunkKey(10, 48, 'full')); // z: tile 0 vs tile 1
      // Non-finite metrics degrade to chunk 0 rather than "NaN".
      expect(chunkKey(NaN, 10, 'full')).toBe('0:0:full');
      expect(chunkKey(10, Infinity, 'full')).toBe('0:0:full');
    });
  });

  describe('ringOfChunks', () => {
    it('produces the exact chebyshev square counts (mid-world)', () => {
      const { keep, preload } = ringOfChunks(120, 120, { evict: 0, keep: 1, preload: 2 });
      // Camera chunk (2,2), away from the world edge: keep ring r=1 → 3×3 = 9;
      // preload ring r=2 → 5×5 = 25 total, so 16 ahead.
      expect(keep).toHaveLength(9);
      expect(preload).toHaveLength(16);
      // All keys are distinct across the union.
      expect(new Set([...keep, ...preload]).size).toBe(25);
    });

    it('is border-safe: a camera standing on a tile boundary belongs to the next tile', () => {
      const atEdge = ringOfChunks(48, 0, { evict: 0, keep: 1, preload: 1 });
      // Camera chunk (1,0): neighbours are (0..2)x(0..1).
      expect(atEdge.keep).toContain('1:0:full');
      expect(atEdge.keep).toContain('0:1:full');
      // The world is non-negative: z=0 edge clamps instead of spawning z=-1 chunks.
      expect(atEdge.keep).not.toContain('0:-1:full');
      expect(atEdge.keep).not.toContain('1:-1:full');
      const counts = ringOfChunks(47.999999, 47.999999, { evict: 0, keep: 2, preload: 2 });
      // World corner (chunk 0,0): the ring clamps onto the edge, so the 5×5
      // square collapses to the 3×3 of real (non-negative) chunks — no phantom
      // negative chunk keys, no duplicates.
      expect(counts.keep).toHaveLength(9);
      expect(counts.preload).toHaveLength(0);
      expect(counts.keep.every((k) => !k.split(':').some((c) => +c < 0))).toBe(true);
    });

    it('radii are clamped, never reordered, and the output is ring-sorted and deterministic', () => {
      const a = ringOfChunks(100, 100, { evict: 0, keep: 2, preload: 3 });
      const b = ringOfChunks(100, 100, { evict: 0, keep: 2, preload: 3 });
      expect(a).toEqual(b);
      // keep ⊂ preload union: keep chunks never appear in the preload list.
      expect(a.preload.some((k) => a.keep.includes(k))).toBe(false);
      // Sorting: first keep entry is the camera's own chunk.
      expect(a.keep[0]).toBe(`${chunkCoord(100)}:${chunkCoord(100)}:full`);
      // Radii clamping: keep > preload collapses onto each other.
      const c = ringOfChunks(0, 0, { evict: 5, keep: 1, preload: 2 });
      const d = ringOfChunks(0, 0, { evict: 5, keep: 5, preload: 5 });
      expect(c).toEqual(d);
    });
  });

  describe('evictionOrder', () => {
    const lru = (entries: Array<[string, number]>): LruState => new Map(entries);

    it('never evicts a chunk in the keep set', () => {
      const l: LruState = lru([
        ['1:1:full', 10],
        ['2:1:full', 20],
        ['3:1:full', 30],
      ]);
      const order = evictionOrder(l, new Set(['2:1:full']));
      expect(order).toEqual(['1:1:full', '3:1:full']);
      expect(order).not.toContain('2:1:full');
    });

    it('evicts oldest-first and breaks ties by key for determinism', () => {
      const l: LruState = lru([
        ['5:0:full', 4],
        ['4:0:full', 4],
        ['2:0:full', 1],
        ['0:0:full', 4],
        ['9:9:full', 2],
      ]);
      expect(evictionOrder(l, new Set())).toEqual([
        '2:0:full',
        '9:9:full',
        '0:0:full', // tie at t=4: lexicographic
        '4:0:full',
        '5:0:full',
      ]);
      // Same input map in a different insertion order ⇒ identical output.
      const shuffled: LruState = lru(
        [...l.entries()].sort(() => Math.random() - 0.5),
      );
      expect(evictionOrder(shuffled, new Set())).toEqual(
        evictionOrder(l, new Set()),
      );
    });

    it('hysteresis: a chunk is evictable only after it leaves the keep set', () => {
      const l: LruState = lru([
        ['0:0:full', 1],
        ['1:0:full', 2],
      ]);
      // While the camera ring keeps 1:0, it is never evicted.
      expect(evictionOrder(l, new Set(['1:0:full']))).toEqual(['0:0:full']);
      // Once the ring moves away, it returns to the eviction queue (oldest first).
      expect(evictionOrder(l, new Set(['0:0:full']))).toEqual(['1:0:full']);
    });
  });

  describe('lodTierFor', () => {
    it('steps full → mid → far → impostor at fixed distances on T0', () => {
      expect(lodTierFor(0, 'T0')).toBe('full');
      expect(lodTierFor(24, 'T0')).toBe('full');
      expect(lodTierFor(24.0001, 'T0')).toBe('mid');
      expect(lodTierFor(60, 'T0')).toBe('mid');
      expect(lodTierFor(60.0001, 'T0')).toBe('far');
      expect(lodTierFor(120, 'T0')).toBe('far');
      expect(lodTierFor(120.0001, 'T0')).toBe('impostor');
      expect(lodTierFor(1000, 'T0')).toBe('impostor');
    });

    it('lower quality tiers degrade sooner, never the reverse', () => {
      expect(lodTierFor(30, 'T0')).toBe('mid');
      expect(lodTierFor(30, 'T2')).toBe('full'); // 30×0.6=18 ≤ 24
      expect(lodTierFor(48, 'T0')).toBe('mid');
      expect(lodTierFor(48, 'T2')).toBe('mid'); // 48×0.6=28.8 → mid
      expect(lodTierFor(90, 'T0')).toBe('far');
      expect(lodTierFor(90, 'T2')).toBe('mid'); // 90×0.6=54 → mid: low tier degrades sooner
      expect(lodTierFor(100, 'T1')).toBe('far'); // 100×0.8=80
      // Monotonicity per tier: farther never returns a finer tier.
      for (const t of ['T0', 'T1', 'T2'] as const) {
        let prev = 'full';
        for (let d = 0; d <= 200; d += 5) {
          const cur = lodTierFor(d, t);
          const rank = ['full', 'mid', 'far', 'impostor'].indexOf(cur);
          expect(rank).toBeGreaterThanOrEqual(['full', 'mid', 'far', 'impostor'].indexOf(prev as never));
          prev = cur;
        }
      }
      // Non-finite/NaN degrade to the finest tier (closest chunk).
      expect(lodTierFor(NaN, 'T0')).toBe('full');
    });
  });

  describe('determinism (1,000 iterations)', () => {
    it('same inputs ⇒ identical outputs for every pure function, 1,000 times', () => {
      const expected = {
        key: chunkKey(173.2, 89.7, 'mid'),
        rings: ringOfChunks(173.2, 89.7, { evict: 1, keep: 2, preload: 3 }),
        lod: lodTierFor(73.3, 'T1'),
      };
      const seededLru: LruState = new Map();
      for (let i = 0; i < 40; i++) {
        seededLru.set(`${i % 7}:${i % 5}:full`, (i * 37) % 100);
      }
      const expectedEvict = evictionOrder(seededLru, new Set(['1:2:full']));

      for (let i = 0; i < 1000; i++) {
        expect(chunkKey(173.2, 89.7, 'mid')).toBe(expected.key);
        expect(ringOfChunks(173.2, 89.7, { evict: 1, keep: 2, preload: 3 })).toEqual(expected.rings);
        expect(lodTierFor(73.3, 'T1')).toBe(expected.lod);
        expect(evictionOrder(seededLru, new Set(['1:2:full']))).toEqual(expectedEvict);
      }
    });
  });
});
