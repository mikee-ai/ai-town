/**
 * Story W-S6 — Zero-Allocation Spatial Query Index tests (`spatial.test.ts`).
 *
 * Verifies exact parity with brute-force circle-vs-AABB scan across 5,000
 * seeded random probes (interior, boundary-straddling, out-of-bounds, r=0),
 * zero Array.prototype.map/filter calls in the hot path, `venuesIn` +
 * `firstVenueAhead`, and 10,000 `nearby()` queries well under 50 ms (< 5 us/op).
 */

import { performance } from 'perf_hooks';
import { jest } from '@jest/globals';
import { buildCityManifest, type ChunkContent, type CityManifest } from './manifest';
import { CityIndex } from './spatial';

function seededRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function bruteForceNearby(
  manifest: CityManifest,
  camX: number,
  camZ: number,
  radiusM: number,
): ChunkContent[] {
  if (!Number.isFinite(camX) || !Number.isFinite(camZ) || !Number.isFinite(radiusM) || radiusM < 0) {
    return [];
  }
  const rSq = radiusM * radiusM;
  const out: ChunkContent[] = [];
  for (let i = 0; i < manifest.chunks.length; i++) {
    const c = manifest.chunks[i];
    const b = c.bounds;
    const dx = camX < b.minX ? b.minX - camX : camX > b.maxX ? camX - b.maxX : 0;
    const dz = camZ < b.minZ ? b.minZ - camZ : camZ > b.maxZ ? camZ - b.maxZ : 0;
    if (dx * dx + dz * dz <= rSq) {
      out.push(c);
    }
  }
  return out;
}

describe('W-S6 zero-allocation spatial query index (CityIndex)', () => {
  const charlestonManifest = buildCityManifest('charleston');
  const ashevilleManifest = buildCityManifest('asheville');
  const charlestonIndex = new CityIndex(charlestonManifest);
  const ashevilleIndex = new CityIndex(ashevilleManifest);

  it('matches brute-force scan identically across 5,000 seeded random probes (including hub boundary straddling)', () => {
    const rand = seededRng(0xc0ffee42);
    const scratch: ChunkContent[] = [];

    const cases: Array<{ manifest: CityManifest; index: CityIndex; count: number }> = [
      { manifest: charlestonManifest, index: charlestonIndex, count: 2500 },
      { manifest: ashevilleManifest, index: ashevilleIndex, count: 2500 },
    ];

    let totalProbes = 0;
    for (const { manifest, index, count } of cases) {
      const spanX = manifest.bounds.maxX - manifest.bounds.minX;
      const spanZ = manifest.bounds.maxZ - manifest.bounds.minZ;

      for (let i = 0; i < count; i++) {
        // Sample across [-300m beyond min .. +300m beyond max] so probes cover
        // interior, partial border straddling, and completely outside-hub queries.
        const camX = manifest.bounds.minX - 300 + rand() * (spanX + 600);
        const camZ = manifest.bounds.minZ - 300 + rand() * (spanZ + 600);
        const radiusM = i % 50 === 0 ? 0 : rand() * 260;

        const got = index.nearby(camX, camZ, radiusM, scratch);
        const expected = bruteForceNearby(manifest, camX, camZ, radiusM);

        expect(got).toBe(scratch);
        expect(got.length).toBe(expected.length);
        for (let k = 0; k < expected.length; k++) {
          expect(got[k]).toBe(expected[k]);
        }
        totalProbes++;
      }
    }

    expect(totalProbes).toBe(5000);
    expect(charlestonIndex.nearby(NaN, 0, 100)).toEqual([]);
    expect(charlestonIndex.nearby(16000, 0, -5)).toEqual([]);
    expect(charlestonIndex.nearby(999999, 999999, 120)).toEqual([]);
  });

  it('never invokes Array.prototype.map or Array.prototype.filter inside nearby()', () => {
    const mapSpy = jest.spyOn(Array.prototype, 'map');
    const filterSpy = jest.spyOn(Array.prototype, 'filter');
    const out: ChunkContent[] = [];
    try {
      for (let i = 0; i < 200; i++) {
        charlestonIndex.nearby(15900 + i * 2, -100 + i, 144, out);
      }
      expect(mapSpy).not.toHaveBeenCalled();
      expect(filterSpy).not.toHaveBeenCalled();
    } finally {
      mapSpy.mockRestore();
      filterSpy.mockRestore();
    }
  });

  it('resolves venuesIn(tileKey) and firstVenueAhead(camX, camZ, dirX, dirZ, maxM) accurately', () => {
    for (const v of charlestonManifest.venues) {
      const inTile = charlestonIndex.venuesIn(v.tileKey);
      expect(inTile).toContain(v);
      const bareKey = `${v.tileX}:${v.tileZ}`;
      expect(charlestonIndex.venuesIn(bareKey)).toEqual(inTile);
    }
    expect(charlestonIndex.venuesIn('99999:99999:full')).toEqual([]);

    const target = charlestonManifest.venues[0];
    // Stand 30 m west of target and look east (+X): should find target (or an even closer venue directly ahead).
    const hit = charlestonIndex.firstVenueAhead(target.worldX - 30, target.worldZ, 1, 0, 60);
    expect(hit).not.toBeNull();
    expect(hit!.worldX).toBeGreaterThanOrEqual(target.worldX - 30);
    expect(hit!.worldX).toBeLessThanOrEqual(target.worldX + 30);

    // Looking strictly away from the entire hub returns null.
    const miss = charlestonIndex.firstVenueAhead(
      charlestonManifest.bounds.maxX + 50,
      charlestonManifest.bounds.maxZ + 50,
      1,
      1,
      200,
    );
    expect(miss).toBeNull();
    expect(charlestonIndex.firstVenueAhead(target.worldX, target.worldZ, 0, 0, 100)).toBeNull();
  });

  it('completes 10,000 nearby() queries well under 50 ms (< 5 us/query)', () => {
    const rand = seededRng(0x12345678);
    const xs = new Float64Array(10000);
    const zs = new Float64Array(10000);
    const rs = new Float64Array(10000);
    const minX = charlestonManifest.bounds.minX - 100;
    const minZ = charlestonManifest.bounds.minZ - 100;
    const spanX = charlestonManifest.bounds.maxX - charlestonManifest.bounds.minX + 200;
    const spanZ = charlestonManifest.bounds.maxZ - charlestonManifest.bounds.minZ + 200;

    for (let i = 0; i < 10000; i++) {
      xs[i] = minX + rand() * spanX;
      zs[i] = minZ + rand() * spanZ;
      rs[i] = 48 + rand() * 144;
    }

    const out: ChunkContent[] = [];
    // Warm JIT once before timing.
    for (let i = 0; i < 200; i++) {
      charlestonIndex.nearby(xs[i], zs[i], rs[i], out);
    }

    const t0 = performance.now();
    let totalFound = 0;
    for (let i = 0; i < 10000; i++) {
      totalFound += charlestonIndex.nearby(xs[i], zs[i], rs[i], out).length;
    }
    const elapsedMs = performance.now() - t0;

    expect(totalFound).toBeGreaterThan(0);
    expect(elapsedMs).toBeLessThan(50);
  });
});
