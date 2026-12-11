/**
 * Story W-S5 — Persistent City Chunk Manifest tests.
 *
 * Verifies deterministic rebuilds after cache clear, exact 48 m tile bounds,
 * continuous 24 m street spine border endpoints across adjacent tiles, real
 * street naming + seeded prop pools, and >= 95% coverage of realview
 * blueprints for Charleston and Asheville.
 */

import fs from 'fs';
import path from 'path';
import { CHUNK_TILE_M } from './chunkKey';
import { hubBounds, worldPosForPlace } from './worldSpace';
import {
  setRealWorldManifestForTest,
  type VenueBlueprintsManifest,
} from '../realworld';
import {
  buildCityManifest,
  clearCityManifestCache,
  type ChunkContent,
  type PropKind,
} from './manifest';

function loadBlueprintsJson(): VenueBlueprintsManifest {
  const bpPath = path.resolve(process.cwd(), 'public/realview/blueprints.json');
  return JSON.parse(fs.readFileSync(bpPath, 'utf8')) as VenueBlueprintsManifest;
}

describe('W-S5 persistent city chunk manifest', () => {
  const blueprints = loadBlueprintsJson();

  beforeEach(() => {
    clearCityManifestCache();
  });

  it('produces byte-identical manifests across rebuilds for asheville and charleston', () => {
    for (const slug of ['asheville', 'charleston'] as const) {
      const first = buildCityManifest(slug);
      const cached = buildCityManifest(slug);
      expect(cached).toBe(first);

      clearCityManifestCache();
      const rebuilt = buildCityManifest(slug);
      expect(rebuilt).not.toBe(first);
      expect(rebuilt).toEqual(first);
      expect(JSON.stringify(rebuilt)).toBe(JSON.stringify(first));

      const enrichedA = buildCityManifest(slug, { blueprints });
      clearCityManifestCache();
      const enrichedB = buildCityManifest(slug, { blueprints });
      expect(enrichedB).toEqual(enrichedA);
      expect(JSON.stringify(enrichedB)).toBe(JSON.stringify(enrichedA));
    }
  });

  it('assigns every venue exact worldPosForPlace coords, unique placeIds, and 48m integer tile bounds', () => {
    for (const slug of ['asheville', 'charleston'] as const) {
      const manifest = buildCityManifest(slug, { blueprints });
      expect(manifest.tileSizeM).toBe(CHUNK_TILE_M);

      const seenPlaceIds = new Set<string>();
      const outerBounds = hubBounds(slug);
      expect(manifest.hubBounds).toEqual(outerBounds);

      for (const chunk of manifest.chunks) {
        const { minX, maxX, minZ, maxZ } = chunk.bounds;
        expect(minX).toBe(chunk.tileX * CHUNK_TILE_M);
        expect(maxX).toBe((chunk.tileX + 1) * CHUNK_TILE_M);
        expect(minZ).toBe(chunk.tileZ * CHUNK_TILE_M);
        expect(maxZ).toBe((chunk.tileZ + 1) * CHUNK_TILE_M);
        expect(Math.abs(minX % CHUNK_TILE_M)).toBe(0);
        expect(Math.abs(maxX % CHUNK_TILE_M)).toBe(0);
        expect(Math.abs(minZ % CHUNK_TILE_M)).toBe(0);
        expect(Math.abs(maxZ % CHUNK_TILE_M)).toBe(0);
        expect(chunk.tileKey).toBe(`${chunk.tileX}:${chunk.tileZ}:full`);

        for (const v of chunk.venues) {
          expect(seenPlaceIds.has(v.placeId)).toBe(false);
          seenPlaceIds.add(v.placeId);

          const wp = worldPosForPlace(slug, v.placeId);
          expect(wp).not.toBeNull();
          expect(v.worldX).toBe(wp!.worldX);
          expect(v.worldZ).toBe(wp!.worldZ);
          expect(v.worldX).toBeGreaterThanOrEqual(minX);
          expect(v.worldX).toBeLessThan(maxX);
          expect(v.worldZ).toBeGreaterThanOrEqual(minZ);
          expect(v.worldZ).toBeLessThan(maxZ);
          expect(v.tileX).toBe(chunk.tileX);
          expect(v.tileZ).toBe(chunk.tileZ);
          expect(v.tileKey).toBe(chunk.tileKey);
          expect(Number.isFinite(v.yaw)).toBe(true);
          expect(Number.isInteger(v.seed)).toBe(true);
          expect(manifest.venueByPlaceId[v.placeId]).toEqual(v);
        }
      }

      expect(seenPlaceIds.size).toBe(manifest.venues.length);
      expect(manifest.venues.length).toBeGreaterThanOrEqual(20);
    }
  });

  it('shares exact street spine border endpoints (48m multiples) and real street names across adjacent tiles', () => {
    for (const slug of ['asheville', 'charleston'] as const) {
      const manifest = buildCityManifest(slug, { blueprints });
      const byCoord = new Map<string, ChunkContent>();
      for (const c of manifest.chunks) {
        byCoord.set(`${c.tileX}:${c.tileZ}`, c);
        expect(c.streets.length).toBeGreaterThanOrEqual(4);
        for (const seg of c.streets) {
          const len = Math.hypot(seg.x1 - seg.x0, seg.z1 - seg.z0);
          expect(len).toBeCloseTo(24, 6);
          expect(seg.streetName.length).toBeGreaterThan(2);
        }
      }

      let checkedEastBorders = 0;
      let checkedSouthBorders = 0;

      for (const c of manifest.chunks) {
        const east = byCoord.get(`${c.tileX + 1}:${c.tileZ}`);
        if (east) {
          checkedEastBorders++;
          const seamX = (c.tileX + 1) * CHUNK_TILE_M;
          expect(Math.abs(seamX % CHUNK_TILE_M)).toBe(0);
          expect(c.bounds.maxX).toBe(seamX);
          expect(east.bounds.minX).toBe(seamX);

          const leftHits = c.streets
            .filter((s) => s.axis === 'EW' && s.x1 === seamX)
            .map((s) => ({ x: s.x1, z: s.z1, streetName: s.streetName }))
            .sort((a, b) => a.z - b.z);
          const rightHits = east.streets
            .filter((s) => s.axis === 'EW' && s.x0 === seamX)
            .map((s) => ({ x: s.x0, z: s.z0, streetName: s.streetName }))
            .sort((a, b) => a.z - b.z);

          expect(leftHits.length).toBe(2);
          expect(rightHits).toEqual(leftHits);
        }

        const south = byCoord.get(`${c.tileX}:${c.tileZ + 1}`);
        if (south) {
          checkedSouthBorders++;
          const seamZ = (c.tileZ + 1) * CHUNK_TILE_M;
          expect(Math.abs(seamZ % CHUNK_TILE_M)).toBe(0);
          expect(c.bounds.maxZ).toBe(seamZ);
          expect(south.bounds.minZ).toBe(seamZ);

          const northHits = c.streets
            .filter((s) => s.axis === 'NS' && s.z1 === seamZ)
            .map((s) => ({ x: s.x1, z: s.z1, streetName: s.streetName }))
            .sort((a, b) => a.x - b.x);
          const southHits = south.streets
            .filter((s) => s.axis === 'NS' && s.z0 === seamZ)
            .map((s) => ({ x: s.x0, z: s.z0, streetName: s.streetName }))
            .sort((a, b) => a.x - b.x);

          expect(northHits.length).toBe(2);
          expect(southHits).toEqual(northHits);
        }
      }

      expect(checkedEastBorders).toBeGreaterThan(15);
      expect(checkedSouthBorders).toBeGreaterThan(15);
    }
  });

  it('populates deterministic seeded prop pools (tree, lamp, hydrant, bench) inside each chunk', () => {
    const manifest = buildCityManifest('charleston', { blueprints });
    const seenKinds = new Set<PropKind>();

    for (const c of manifest.chunks) {
      expect(c.props.length).toBeGreaterThan(0);
      for (const p of c.props) {
        seenKinds.add(p.kind);
        expect(p.worldX).toBeGreaterThan(c.bounds.minX);
        expect(p.worldX).toBeLessThan(c.bounds.maxX);
        expect(p.worldZ).toBeGreaterThan(c.bounds.minZ);
        expect(p.worldZ).toBeLessThan(c.bounds.maxZ);
      }
    }

    expect(seenKinds).toEqual(new Set<PropKind>(['tree', 'lamp', 'hydrant', 'bench']));
  });

  it('covers >= 95% of public/realview/blueprints.json venues for charleston and asheville', () => {
    for (const slug of ['charleston', 'asheville'] as const) {
      const expectedBp = Object.values(blueprints.venues).filter((v) => v.hubSlug === slug);
      expect(expectedBp.length).toBeGreaterThan(0);

      const manifest = buildCityManifest(slug, { blueprints });
      const manifestBpKeys = new Set(
        manifest.venues.map((v) => v.blueprintKey).filter((k): k is string => Boolean(k)),
      );

      let covered = 0;
      for (const bp of expectedBp) {
        if (manifestBpKeys.has(bp.key)) covered++;
      }

      const ratio = covered / expectedBp.length;
      expect(ratio).toBeGreaterThanOrEqual(0.95);
    }

    // Also verify enrichment via global getVenueBlueprintsSync() hook.
    setRealWorldManifestForTest(null, blueprints.venues);
    try {
      clearCityManifestCache();
      const chs = buildCityManifest('charleston');
      expect(chs.venues.some((v) => v.exteriorRgbdPath !== null || v.logoPath !== null)).toBe(true);
    } finally {
      setRealWorldManifestForTest(null, null);
      clearCityManifestCache();
    }
  });
});
