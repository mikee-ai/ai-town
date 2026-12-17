/**
 * Stories W-S7 + W-S8 + W-S9 — Headless ChunkStream Lifecycle, Slice Scheduler,
 * VboPool & Memory Evictor tests (`chunkStream.test.ts`).
 */

import { jest } from '@jest/globals';
import { CHUNK_TILE_M } from './chunkKey';
import { buildCityManifest } from './manifest';
import {
  ChunkStream,
  STREAM_BUDGETS,
  VboPool,
  type BuildSliceKind,
  type ChunkState,
} from './chunkStream';

describe('W-S7 + W-S8 + W-S9 headless ChunkStream lifecycle, slice scheduler & memory evictor', () => {
  it('exposes canonical STREAM_BUDGETS and S1-compatible stats() shape', () => {
    expect(STREAM_BUDGETS).toEqual({
      maxGeoBytes: 120 * 1024 * 1024,
      maxTexBytes: 64 * 1024 * 1024,
      defaultFrameBudgetMs: 3.0,
    });

    const manifest = buildCityManifest('charleston');
    const stream = new ChunkStream({ manifest });
    const initial = stream.stats();
    expect(initial.chunks).toEqual({ loaded: 0, building: 0, pending: 0, evicted: 0 });
    expect(initial.gpuBytes).toEqual({ static: 0, vol: 0, textures: 0 });
    expect(initial.vboPool.allocatedSlots).toBe(0);
    expect(initial.vboPool.reusedHits).toBe(0);
  });

  it('S7 + S8: 300 m simulated walk at 3 m/s (60 Hz, 3 ms budget) never enters an unready keep chunk after warm-up and runs <= 1 slice/frame', () => {
    const manifest = buildCityManifest('charleston');
    let slicesThisTick = 0;
    const seenSlices: BuildSliceKind[] = [];
    const seenStates = new Set<ChunkState>();

    const stream = new ChunkStream({
      manifest,
      onChunkStateChange: (_key, state) => {
        seenStates.add(state);
      },
      buildSlice: ({ slice, content }) => {
        slicesThisTick++;
        seenSlices.push(slice);
        const base =
          slice === 'shell'
            ? 48 * 1024
            : slice === 'volumetric'
              ? 24 * 1024
              : (content?.venues.length ?? 0) > 0
                ? 64 * 1024
                : 16 * 1024;
        return { bytes: base, costMs: 1.1 };
      },
    });

    const startX = 15800;
    const startZ = 24;
    const speedMps = 3.0;
    const hz = 60;
    const dt = 1 / hz;
    const warmupFrames = 3 * hz; // 3 s warm-up (180 frames)
    const walkFrames = Math.ceil((300 / speedMps) * hz); // 100 s = 6,000 frames

    let overSliceFrames = 0;
    let unreadyCameraFrames = 0;
    let unreadyKeepHits = 0;

    // 3-second warm-up at starting point before stepping along the street.
    for (let f = 0; f < warmupFrames; f++) {
      slicesThisTick = 0;
      stream.update(startX, startZ, 3.0, { pathAheadDir: [1, 0] });
      if (slicesThisTick > 1) overSliceFrames++;
    }

    for (let f = 0; f <= walkFrames; f++) {
      const camX = startX + f * speedMps * dt;
      const camZ = startZ;
      slicesThisTick = 0;
      stream.update(camX, camZ, 3.0, { pathAheadDir: [1, 0] });

      // S8 invariant: at most 1 heavy slice unit per update() call.
      if (slicesThisTick > 1) overSliceFrames++;

      // Camera's current keep chunk (and full keep ring) is ready after warm-up.
      const camKey = stream.chunkKeyAt(camX, camZ);
      if (stream.getChunkState(camKey) !== 'ready') unreadyCameraFrames++;

      const keepKeys = stream.keepKeys();
      for (let k = 0; k < keepKeys.length; k++) {
        if (stream.getChunkState(keepKeys[k]) !== 'ready') unreadyKeepHits++;
      }
    }

    expect(overSliceFrames).toBe(0);
    expect(unreadyCameraFrames).toBe(0);
    expect(unreadyKeepHits).toBe(0);

    expect(new Set(seenSlices)).toEqual(new Set<BuildSliceKind>(['shell', 'volumetric', 'interior']));
    expect(seenStates.has('manifest')).toBe(true);
    expect(seenStates.has('building')).toBe(true);
    expect(seenStates.has('ready')).toBe(true);
    expect(seenStates.has('evicting')).toBe(true);
    expect(seenStates.has('empty')).toBe(true);

    // Budget deferral: passing 0 ms budget executes 0 heavy slices.
    slicesThisTick = 0;
    stream.update(startX + 600, startZ, 0);
    expect(slicesThisTick).toBe(0);
  });

  it('S7 thrash test: oscillating +-0.5 tile (+-24 m) across a chunk border for 10 s (600 frames) causes 0 evictions after warm-up', () => {
    const stream = new ChunkStream();
    const borderX = 4 * CHUNK_TILE_M; // 192 m exact tile seam between tile 3 and tile 4
    const centerZ = 2 * CHUNK_TILE_M + 24;

    // Warm up on both sides of the seam so the working ring around the border is hot.
    for (let i = 0; i < 150; i++) {
      stream.update(borderX - 4, centerZ, 3.0);
    }
    for (let i = 0; i < 150; i++) {
      stream.update(borderX + 4, centerZ, 3.0);
    }

    const evictionsAfterWarmup = stream.stats().chunks.evicted;
    expect(evictionsAfterWarmup).toBe(0);

    // Oscillate +-24 m (+-0.5 tile) across the seam at 60 Hz for 10 s (600 frames).
    for (let frame = 0; frame < 600; frame++) {
      const t = frame / 60;
      const camX = borderX + Math.sin(t * Math.PI * 2) * (CHUNK_TILE_M * 0.49);
      stream.update(camX, centerZ, 3.0);
    }

    expect(stream.stats().chunks.evicted).toBe(evictionsAfterWarmup);

    // Steady-state hot-path check: no Array.prototype.map/filter calls inside update().
    const mapSpy = jest.spyOn(Array.prototype, 'map');
    const filterSpy = jest.spyOn(Array.prototype, 'filter');
    try {
      for (let i = 0; i < 60; i++) {
        stream.update(borderX + 2, centerZ, 3.0);
      }
      expect(mapSpy).not.toHaveBeenCalled();
      expect(filterSpy).not.toHaveBeenCalled();
    } finally {
      mapSpy.mockRestore();
      filterSpy.mockRestore();
    }
  });

  it('S7 + S8 hard eviction + revisit: 60 s walk evicts out-of-range chunks, reuses VboPool slots (<= 1.5x peak active), and rebuilds on revisit', () => {
    const manifest = buildCityManifest('asheville');
    const readyEvents: string[] = [];
    const evictedEvents: string[] = [];
    const pool = new VboPool();

    const stream = new ChunkStream({
      manifest,
      vboPool: pool,
      onChunkReady: (key) => readyEvents.push(key),
      onChunkEvict: (key) => evictedEvents.push(key),
    });

    const startX = 0;
    const startZ = 24;
    const originKey = stream.chunkKeyAt(startX, startZ);

    // Warm up at origin.
    for (let f = 0; f < 180; f++) {
      stream.update(startX, startZ, 3.0, { pathAheadDir: [1, 0] });
    }
    expect(stream.getChunkState(originKey)).toBe('ready');

    let peakActiveLoadedChunks = stream.stats().chunks.loaded;

    // 60 s walk east at 4 m/s (240 m = 5 tiles -> origin moves well past evictRadius=3).
    const hz = 60;
    for (let f = 1; f <= 60 * hz; f++) {
      const camX = startX + (f / hz) * 4.0;
      stream.update(camX, startZ, 3.0, { pathAheadDir: [1, 0] });
      const loaded = stream.stats().chunks.loaded;
      if (loaded > peakActiveLoadedChunks) peakActiveLoadedChunks = loaded;
    }

    // Origin chunk is now out of range and must have been evicted to 'empty'.
    expect(stream.getChunkState(originKey)).toBe('empty');
    expect(evictedEvents).toContain(originKey);
    expect(stream.stats().chunks.evicted).toBeGreaterThan(10);

    // VboPool reuse invariant: total allocated slots <= 1.5x peak steady working set (3 slices/chunk).
    const stAfterOutbound = stream.stats();
    expect(stAfterOutbound.vboPool.reusedHits).toBeGreaterThan(20);
    expect(stAfterOutbound.vboPool.allocatedSlots).toBeLessThanOrEqual(
      Math.ceil(peakActiveLoadedChunks * 3 * 1.5),
    );

    // Walk back to origin and confirm clean rebuild to 'ready'.
    const readyCountBeforeReturn = readyEvents.filter((k) => k === originKey).length;
    expect(readyCountBeforeReturn).toBe(1);

    for (let f = 0; f < 60 * hz; f++) {
      const camX = Math.max(startX, 240 - (f / hz) * 4.0);
      stream.update(camX, startZ, 3.0, { pathAheadDir: [-1, 0] });
      const loaded = stream.stats().chunks.loaded;
      if (loaded > peakActiveLoadedChunks) peakActiveLoadedChunks = loaded;
    }
    // Settle a few frames at origin.
    for (let f = 0; f < 120; f++) {
      stream.update(startX, startZ, 3.0);
    }

    expect(stream.getChunkState(originKey)).toBe('ready');
    const readyCountAfterReturn = readyEvents.filter((k) => k === originKey).length;
    expect(readyCountAfterReturn).toBe(2);

    const finalStats = stream.stats();
    expect(finalStats.vboPool.allocatedSlots).toBeLessThanOrEqual(
      Math.ceil(peakActiveLoadedChunks * 3 * 1.5),
    );
  });

  it('S9 memory-pressure test: evicts far chunks -> LRU photo textures -> rgbd last, and NEVER evicts a chunk containing an active actor', () => {
    const evictionSequence: string[] = [];

    // Start with generous budgets to populate chunks and textures deterministically,
    // then tighten budgets to trigger S9 memory-pressure eviction in a controlled state.
    const stream = new ChunkStream({
      keepRadius: 1,
      preloadRadius: 2,
      hysteresisTiles: 1,
      buildSlice: () => ({ bytes: 10_000, costMs: 0.5 }), // 30,000 bytes per ready chunk
      onChunkEvict: (key) => evictionSequence.push(`chunk:${key}`),
      onTextureEvict: (id, kind) => evictionSequence.push(`tex:${kind}:${id}`),
    });

    // Actor stands at (24, 24) inside chunk 0:0:full.
    const actorPos: [number, number] = [24, 24];
    const actorChunkKey = stream.chunkKeyAt(actorPos[0], actorPos[1]);
    expect(actorChunkKey).toBe('0:0:full');

    // Build ring around (24, 24) (9 keep chunks = 27 slices).
    for (let i = 0; i < 40; i++) {
      stream.update(24, 24, 3.0, { actorPositions: [actorPos] });
    }
    expect(stream.getChunkState(actorChunkKey)).toBe('ready');

    // Move camera 1 tile east to (72, 24) (chunk 1:0:full) so trailing chunks at x=-1
    // sit in the hysteresis band (ring = 2 > keepRadius = 1) as "far chunks".
    for (let i = 0; i < 30; i++) {
      stream.update(72, 24, 3.0, { actorPositions: [actorPos] });
    }

    // Move camera far east to (400, 24) while actor REMAINS at (24, 24):
    // actor's chunk 0:0:full must NEVER be evicted despite being 8 tiles away!
    for (let i = 0; i < 40; i++) {
      stream.update(400, 24, 3.0, { actorPositions: [actorPos] });
    }
    expect(stream.getChunkState(actorChunkKey)).toBe('ready');
    expect(evictionSequence).not.toContain(`chunk:${actorChunkKey}`);

    // Clear previous out-of-range events so we observe pure S9 budget-pressure order.
    evictionSequence.length = 0;

    // Step camera 1 tile further to (448, 24) so chunks from x=400 sit in hysteresis (far chunks),
    // and touch textures in a known LRU sequence: photo-1 (oldest), rgbd-unused, photo-2 (newer), rgbd-pinned.
    for (let i = 0; i < 20; i++) {
      stream.update(448, 24, 3.0, { actorPositions: [actorPos] });
    }

    stream.touchTexture('photo-oldest', 20_000, 'photo');
    stream.touchTexture('rgbd-unused', 20_000, 'rgbd');
    stream.touchTexture('photo-newer', 20_000, 'photo');
    stream.touchTexture('rgbd-active', 20_000, 'rgbd', actorChunkKey);
    expect(stream.stats().gpuBytes.textures).toBe(80_000);

    // Tighten budgets:
    // - maxGeoBytes = 120_000 (forces far non-keep chunks to evict, while keeping actorChunkKey!)
    // - maxTexBytes = 25_000 (forces photo-oldest -> photo-newer -> rgbd-unused to evict, leaving rgbd-active = 20_000 <= 25_000!)
    stream.setBudgets({
      maxGeoBytes: 120_000,
      maxTexBytes: 25_000,
    });

    stream.update(448, 24, 3.0, { actorPositions: [actorPos] });

    // 1. Actor chunk was NEVER evicted!
    expect(stream.getChunkState(actorChunkKey)).toBe('ready');
    expect(evictionSequence).not.toContain(`chunk:${actorChunkKey}`);

    // 2. Budgets are respected.
    const st = stream.stats();
    expect(st.gpuBytes.static + st.gpuBytes.vol).toBeLessThanOrEqual(120_000);
    expect(st.gpuBytes.textures).toBeLessThanOrEqual(25_000);

    // 3. Verify strict eviction cascade order: far chunks -> photo-oldest -> photo-newer -> rgbd-unused!
    const firstTexIdx = evictionSequence.findIndex((e) => e.startsWith('tex:'));
    const lastChunkIdx = evictionSequence.reduce(
      (acc, e, idx) => (e.startsWith('chunk:') ? idx : acc),
      -1,
    );
    expect(lastChunkIdx).toBeGreaterThanOrEqual(0);
    expect(firstTexIdx).toBeGreaterThan(lastChunkIdx);

    const texEvents = evictionSequence.filter((e) => e.startsWith('tex:'));
    expect(texEvents).toEqual([
      'tex:photo:photo-oldest',
      'tex:photo:photo-newer',
      'tex:rgbd:rgbd-unused',
    ]);
    expect(stream.hasTexture('rgbd-active')).toBe(true);

    // 4. Once actor leaves 0:0:full, 0:0:full finally becomes evictable and evicts cleanly.
    stream.update(448, 24, 3.0, { actorPositions: [] });
    expect(stream.getChunkState(actorChunkKey)).toBe('empty');
  });
});
