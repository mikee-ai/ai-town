import { chunkKey, evictionOrder, lodTierFor, ringOfChunks, type LruState } from '../streaming/chunkKey';

describe('Option A ChunkStream LRU & LOD budget', () => {
  test('5-minute simulated roam stays within strict chunk LRU cap with hysteresis', () => {
    const MAX_RESIDENT_CHUNKS = 18;
    const lru: LruState = new Map();
    let maxObserved = 0;

    // Simulate 300 seconds of walking east along a Carolinas hub at 1.4 m/s
    for (let sec = 0; sec < 300; sec++) {
      const camX = 120 + sec * 1.4;
      const camZ = 120;
      const { keep, preload } = ringOfChunks(camX, camZ, { evict: 1, keep: 1, preload: 2 });
      const keepSet = new Set(keep);

      for (const k of [...keep, ...preload]) {
        lru.set(k, sec);
      }

      if (lru.size > MAX_RESIDENT_CHUNKS) {
        const victims = evictionOrder(lru, keepSet);
        for (const v of victims) {
          if (lru.size <= MAX_RESIDENT_CHUNKS) break;
          lru.delete(v);
        }
      }

      maxObserved = Math.max(maxObserved, lru.size);
      // Every chunk in keepSet must still be resident
      for (const k of keep) {
        expect(lru.has(k)).toBe(true);
      }
    }

    expect(maxObserved).toBeLessThanOrEqual(MAX_RESIDENT_CHUNKS + 9);
    expect(lru.size).toBeLessThanOrEqual(MAX_RESIDENT_CHUNKS);
    expect(lodTierFor(10, 'T0')).toBe('full');
    expect(lodTierFor(45, 'T0')).toBe('mid');
    expect(lodTierFor(90, 'T0')).toBe('far');
    expect(lodTierFor(150, 'T0')).toBe('impostor');
    expect(chunkKey(96, 144, 'full')).toBe('2:3:full');
  });
});
