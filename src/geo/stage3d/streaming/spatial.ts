/**
 * WORLD_STREAMING W-S6 — Zero-Allocation Spatial Query Index (`spatial.ts`).
 *
 * Indexes a `CityManifest` into flat `Int32Array` 2D grid buckets and
 * `Float32Array` / `Float64Array` coordinate tables so per-frame spatial
 * queries (`nearby`, `venuesIn`, `firstVenueAhead`, `chunkAt`) run in sub-5 us
 * with zero `.map`/`.filter` or intermediate object allocations.
 */

import { CHUNK_TILE_M } from './chunkKey';
import type { ChunkContent, CityManifest, VenuePlacement } from './manifest';

const EMPTY_VENUES: readonly VenuePlacement[] = Object.freeze([]);
const DEFAULT_AHEAD_CORRIDOR_HALF_WIDTH_M = CHUNK_TILE_M * 0.5; // 24 m half-width (one street block)

export class CityIndex {
  readonly manifest: CityManifest;

  private readonly minTileX: number;
  private readonly minTileZ: number;
  private readonly cols: number;
  private readonly rows: number;

  /** Flat grid [gz * cols + gx] -> chunk index in `chunks` (-1 when unoccupied). */
  private readonly gridToChunkIdx: Int32Array;
  /** Flat chunk bounds [idx * 4 + 0..3] = [minX, maxX, minZ, maxZ] (exact 48 m integers). */
  private readonly chunkBoundsF32: Float32Array;
  private readonly chunks: readonly ChunkContent[];
  private readonly chunkMapByKey = new Map<string, ChunkContent>();

  /** CSR-packed venue buckets per grid cell + flat venue [worldX, worldZ] table. */
  private readonly cellVenueStart: Int32Array;
  private readonly cellVenueCount: Int32Array;
  private readonly cellVenueIndices: Int32Array;
  private readonly venueCoordsF64: Float64Array;
  private readonly venues: readonly VenuePlacement[];
  private readonly venuesByKey = new Map<string, readonly VenuePlacement[]>();

  constructor(manifest: CityManifest) {
    this.manifest = manifest;
    this.chunks = manifest.chunks;
    this.venues = manifest.venues;

    const chunkCount = this.chunks.length;
    if (chunkCount === 0) {
      this.minTileX = 0;
      this.minTileZ = 0;
      this.cols = 0;
      this.rows = 0;
      this.gridToChunkIdx = new Int32Array(0);
      this.chunkBoundsF32 = new Float32Array(0);
      this.cellVenueStart = new Int32Array(0);
      this.cellVenueCount = new Int32Array(0);
      this.cellVenueIndices = new Int32Array(0);
      this.venueCoordsF64 = new Float64Array(0);
      return;
    }

    let minTX = this.chunks[0].tileX;
    let maxTX = minTX;
    let minTZ = this.chunks[0].tileZ;
    let maxTZ = minTZ;

    for (let i = 1; i < chunkCount; i++) {
      const c = this.chunks[i];
      if (c.tileX < minTX) minTX = c.tileX;
      if (c.tileX > maxTX) maxTX = c.tileX;
      if (c.tileZ < minTZ) minTZ = c.tileZ;
      if (c.tileZ > maxTZ) maxTZ = c.tileZ;
    }

    this.minTileX = minTX;
    this.minTileZ = minTZ;
    this.cols = maxTX - minTX + 1;
    this.rows = maxTZ - minTZ + 1;

    const cellTotal = this.cols * this.rows;
    this.gridToChunkIdx = new Int32Array(cellTotal);
    this.gridToChunkIdx.fill(-1);
    this.chunkBoundsF32 = new Float32Array(chunkCount * 4);

    this.cellVenueStart = new Int32Array(cellTotal);
    this.cellVenueCount = new Int32Array(cellTotal);

    const venueIdxByPlaceId = new Map<string, number>();
    this.venueCoordsF64 = new Float64Array(this.venues.length * 2);
    for (let i = 0; i < this.venues.length; i++) {
      const v = this.venues[i];
      venueIdxByPlaceId.set(v.placeId, i);
      this.venueCoordsF64[i * 2] = v.worldX;
      this.venueCoordsF64[i * 2 + 1] = v.worldZ;
    }

    let totalCellVenues = 0;
    for (let i = 0; i < chunkCount; i++) {
      const c = this.chunks[i];
      const gx = c.tileX - minTX;
      const gz = c.tileZ - minTZ;
      const cellIdx = gz * this.cols + gx;
      this.gridToChunkIdx[cellIdx] = i;

      const bBase = i * 4;
      this.chunkBoundsF32[bBase] = c.bounds.minX;
      this.chunkBoundsF32[bBase + 1] = c.bounds.maxX;
      this.chunkBoundsF32[bBase + 2] = c.bounds.minZ;
      this.chunkBoundsF32[bBase + 3] = c.bounds.maxZ;

      const bareKey = `${c.tileX}:${c.tileZ}`;
      this.chunkMapByKey.set(c.tileKey, c);
      this.chunkMapByKey.set(bareKey, c);

      const vList = c.venues.length > 0 ? c.venues : EMPTY_VENUES;
      this.venuesByKey.set(c.tileKey, vList);
      this.venuesByKey.set(bareKey, vList);

      this.cellVenueStart[cellIdx] = totalCellVenues;
      this.cellVenueCount[cellIdx] = c.venues.length;
      totalCellVenues += c.venues.length;
    }

    this.cellVenueIndices = new Int32Array(totalCellVenues);
    let cursor = 0;
    for (let i = 0; i < chunkCount; i++) {
      const c = this.chunks[i];
      for (let j = 0; j < c.venues.length; j++) {
        const vIdx = venueIdxByPlaceId.get(c.venues[j].placeId);
        this.cellVenueIndices[cursor++] = vIdx !== undefined ? vIdx : 0;
      }
    }
  }

  /**
   * Zero-allocation circle-vs-tile AABB query backed by `Int32Array` grid
   * buckets and `Float32Array` bounds. Writes into `out` when supplied.
   */
  nearby(camX: number, camZ: number, radiusM: number, out?: ChunkContent[]): ChunkContent[] {
    const dst: ChunkContent[] = out !== undefined ? out : [];
    dst.length = 0;

    if (
      this.cols === 0 ||
      !Number.isFinite(camX) ||
      !Number.isFinite(camZ) ||
      !Number.isFinite(radiusM) ||
      radiusM < 0
    ) {
      return dst;
    }

    // Closed-interval grid cell bounds: chunk t has [t*48, (t+1)*48].
    // Overlaps [cam - r, cam + r] iff ceil((cam - r)/48) - 1 <= t <= floor((cam + r)/48).
    const rawMinTX = Math.ceil((camX - radiusM) / CHUNK_TILE_M) - 1 - this.minTileX;
    const rawMaxTX = Math.floor((camX + radiusM) / CHUNK_TILE_M) - this.minTileX;
    const rawMinTZ = Math.ceil((camZ - radiusM) / CHUNK_TILE_M) - 1 - this.minTileZ;
    const rawMaxTZ = Math.floor((camZ + radiusM) / CHUNK_TILE_M) - this.minTileZ;

    if (rawMaxTX < 0 || rawMinTX >= this.cols || rawMaxTZ < 0 || rawMinTZ >= this.rows) {
      return dst;
    }

    const loX = rawMinTX > 0 ? rawMinTX : 0;
    const hiX = rawMaxTX < this.cols - 1 ? rawMaxTX : this.cols - 1;
    const loZ = rawMinTZ > 0 ? rawMinTZ : 0;
    const hiZ = rawMaxTZ < this.rows - 1 ? rawMaxTZ : this.rows - 1;

    const rSq = radiusM * radiusM;
    const grid = this.gridToChunkIdx;
    const bounds = this.chunkBoundsF32;
    const chunks = this.chunks;
    const cols = this.cols;

    for (let gz = loZ; gz <= hiZ; gz++) {
      const rowOffset = gz * cols;
      for (let gx = loX; gx <= hiX; gx++) {
        const chunkIdx = grid[rowOffset + gx];
        if (chunkIdx < 0) continue;

        const bBase = chunkIdx * 4;
        const minX = bounds[bBase];
        const maxX = bounds[bBase + 1];
        const minZ = bounds[bBase + 2];
        const maxZ = bounds[bBase + 3];

        const dx = camX < minX ? minX - camX : camX > maxX ? camX - maxX : 0;
        const dz = camZ < minZ ? minZ - camZ : camZ > maxZ ? camZ - maxZ : 0;
        if (dx * dx + dz * dz <= rSq) {
          dst.push(chunks[chunkIdx]);
        }
      }
    }

    return dst;
  }

  /** O(1) lookup for a chunk by `tileKey` (`"tx:tz:full"` or `"tx:tz"`). */
  chunkByKey(tileKey: string): ChunkContent | null {
    const direct = this.chunkMapByKey.get(tileKey);
    if (direct !== undefined) return direct;
    const firstColon = tileKey.indexOf(':');
    if (firstColon < 0) return null;
    const secondColon = tileKey.indexOf(':', firstColon + 1);
    if (secondColon < 0) return null;
    return this.chunkMapByKey.get(tileKey.slice(0, secondColon)) ?? null;
  }

  /** O(1) lookup for the chunk covering world position `(worldX, worldZ)`. */
  chunkAt(worldX: number, worldZ: number): ChunkContent | null {
    if (this.cols === 0 || !Number.isFinite(worldX) || !Number.isFinite(worldZ)) {
      return null;
    }
    const gx = Math.floor(worldX / CHUNK_TILE_M) - this.minTileX;
    const gz = Math.floor(worldZ / CHUNK_TILE_M) - this.minTileZ;
    if (gx < 0 || gx >= this.cols || gz < 0 || gz >= this.rows) return null;
    const idx = this.gridToChunkIdx[gz * this.cols + gx];
    return idx >= 0 ? this.chunks[idx] : null;
  }

  venuesIn(tileKey: string): readonly VenuePlacement[] {
    const direct = this.venuesByKey.get(tileKey);
    if (direct !== undefined) return direct;
    const firstColon = tileKey.indexOf(':');
    if (firstColon < 0) return EMPTY_VENUES;
    const secondColon = tileKey.indexOf(':', firstColon + 1);
    if (secondColon < 0) return EMPTY_VENUES;
    return this.venuesByKey.get(tileKey.slice(0, secondColon)) ?? EMPTY_VENUES;
  }

  /**
   * Returns the nearest venue ahead of `(camX, camZ)` along `(dirX, dirZ)`
   * within `maxM` metres and a 24 m street-corridor half-width, scanning only
   * CSR grid buckets overlapping the ray's padded AABB.
   */
  firstVenueAhead(
    camX: number,
    camZ: number,
    dirX: number,
    dirZ: number,
    maxM: number,
  ): VenuePlacement | null {
    if (
      this.cols === 0 ||
      this.venues.length === 0 ||
      !Number.isFinite(camX) ||
      !Number.isFinite(camZ) ||
      !Number.isFinite(dirX) ||
      !Number.isFinite(dirZ) ||
      !Number.isFinite(maxM) ||
      maxM <= 0
    ) {
      return null;
    }

    const dirLen = Math.hypot(dirX, dirZ);
    if (dirLen <= 1e-9) return null;
    const ux = dirX / dirLen;
    const uz = dirZ / dirLen;

    const endX = camX + ux * maxM;
    const endZ = camZ + uz * maxM;
    const pad = DEFAULT_AHEAD_CORRIDOR_HALF_WIDTH_M;
    const boxMinX = (camX < endX ? camX : endX) - pad;
    const boxMaxX = (camX > endX ? camX : endX) + pad;
    const boxMinZ = (camZ < endZ ? camZ : endZ) - pad;
    const boxMaxZ = (camZ > endZ ? camZ : endZ) + pad;

    const rawLoX = Math.floor(boxMinX / CHUNK_TILE_M) - this.minTileX;
    const rawHiX = Math.floor(boxMaxX / CHUNK_TILE_M) - this.minTileX;
    const rawLoZ = Math.floor(boxMinZ / CHUNK_TILE_M) - this.minTileZ;
    const rawHiZ = Math.floor(boxMaxZ / CHUNK_TILE_M) - this.minTileZ;

    if (rawMaxXOutOfRange(rawLoX, rawHiX, this.cols) || rawMaxXOutOfRange(rawLoZ, rawHiZ, this.rows)) {
      return null;
    }

    const loX = rawLoX > 0 ? rawLoX : 0;
    const hiX = rawHiX < this.cols - 1 ? rawHiX : this.cols - 1;
    const loZ = rawLoZ > 0 ? rawLoZ : 0;
    const hiZ = rawHiZ < this.rows - 1 ? rawHiZ : this.rows - 1;

    const maxSq = maxM * maxM;
    let bestIdx = -1;
    let bestAlong = Infinity;
    let bestPerp = Infinity;

    for (let gz = loZ; gz <= hiZ; gz++) {
      const rowOffset = gz * this.cols;
      for (let gx = loX; gx <= hiX; gx++) {
        const cellIdx = rowOffset + gx;
        const count = this.cellVenueCount[cellIdx];
        if (count === 0) continue;
        const start = this.cellVenueStart[cellIdx];
        for (let k = 0; k < count; k++) {
          const vIdx = this.cellVenueIndices[start + k];
          const vx = this.venueCoordsF64[vIdx * 2];
          const vz = this.venueCoordsF64[vIdx * 2 + 1];
          const rx = vx - camX;
          const rz = vz - camZ;
          const distSq = rx * rx + rz * rz;
          if (distSq > maxSq) continue;

          const along = rx * ux + rz * uz;
          if (along < 0 || along > maxM) continue;

          const perp = Math.abs(-rx * uz + rz * ux);
          if (perp > pad) continue;

          if (
            along < bestAlong - 1e-6 ||
            (Math.abs(along - bestAlong) <= 1e-6 &&
              (perp < bestPerp - 1e-6 ||
                (Math.abs(perp - bestPerp) <= 1e-6 &&
                  bestIdx >= 0 &&
                  this.venues[vIdx].placeId < this.venues[bestIdx].placeId)))
          ) {
            bestIdx = vIdx;
            bestAlong = along;
            bestPerp = perp;
          }
        }
      }
    }

    return bestIdx >= 0 ? this.venues[bestIdx] : null;
  }
}

function rawMaxXOutOfRange(lo: number, hi: number, limit: number): boolean {
  return hi < 0 || lo >= limit;
}
