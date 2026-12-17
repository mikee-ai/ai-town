/**
 * WORLD_STREAMING W-S7 + W-S8 + W-S9 — Headless ChunkStream Lifecycle,
 * Budgeted Slice Scheduler, Reusable VBO Pool & GPU Memory Evictor.
 *
 * Pure TypeScript, zero WebGL / DOM dependencies. Coordinates chunk state
 * transitions (`empty -> manifest -> building -> ready -> evicting -> empty`),
 * Chebyshev keep/preload rings with 1-tile border hysteresis, path-ahead
 * priority scheduling, 3-slice (`shell`, `volumetric`, `interior`) per-frame
 * budgeted builds backed by a reusable `VboPool`, and strict GPU geometry +
 * texture LRU budget enforcement that never frees an actor-occupied chunk.
 */

import { CHUNK_TILE_M, evictionOrder, type LruState } from './chunkKey';
import { formatTileKey, signedTileCoord, type ChunkContent, type CityManifest } from './manifest';
import { CityIndex } from './spatial';

export type ChunkState = 'empty' | 'manifest' | 'building' | 'ready' | 'evicting';

export type BuildSliceKind = 'shell' | 'volumetric' | 'interior';

export type TextureKind = 'photo' | 'rgbd';

export const BUILD_SLICE_ORDER: readonly BuildSliceKind[] = ['shell', 'volumetric', 'interior'];

export const STREAM_BUDGETS = {
  maxGeoBytes: 120 * 1024 * 1024,
  maxTexBytes: 64 * 1024 * 1024,
  defaultFrameBudgetMs: 3.0,
} as const;

export interface StreamBudgetsConfig {
  maxGeoBytes: number;
  maxTexBytes: number;
  defaultFrameBudgetMs: number;
}

export interface VboSlot {
  readonly slotId: number;
  capacityBytes: number;
  usedBytes: number;
  inUse: boolean;
}

const VBO_QUANTUM_BYTES = 16 * 1024;

function roundUpVboCapacity(bytes: number): number {
  const safe = bytes > 0 && Number.isFinite(bytes) ? Math.ceil(bytes) : VBO_QUANTUM_BYTES;
  return Math.max(VBO_QUANTUM_BYTES, Math.ceil(safe / VBO_QUANTUM_BYTES) * VBO_QUANTUM_BYTES);
}

/**
 * Growable reusable VBO slot pool (S8). Reuses freed buffers from evicted
 * chunks so peak slot allocations over long roams remain <= 1.5x the steady
 * working set.
 */
export class VboPool {
  private readonly slots: VboSlot[] = [];
  private readonly byId = new Map<number, VboSlot>();
  private nextId = 1;
  private activeCount = 0;
  private reuseCount = 0;

  acquire(bytes: number): number {
    const needed = bytes > 0 && Number.isFinite(bytes) ? Math.ceil(bytes) : 0;

    // 1. Best-fit idle slot with capacityBytes >= needed.
    let bestFit: VboSlot | null = null;
    let largestIdle: VboSlot | null = null;

    for (let i = 0; i < this.slots.length; i++) {
      const s = this.slots[i];
      if (s.inUse) continue;
      if (s.capacityBytes >= needed) {
        if (bestFit === null || s.capacityBytes < bestFit.capacityBytes) {
          bestFit = s;
        }
      }
      if (largestIdle === null || s.capacityBytes > largestIdle.capacityBytes) {
        largestIdle = s;
      }
    }

    if (bestFit !== null) {
      bestFit.inUse = true;
      bestFit.usedBytes = needed;
      this.activeCount++;
      this.reuseCount++;
      return bestFit.slotId;
    }

    // 2. Grow largest idle slot rather than leaking unused smaller slots.
    if (largestIdle !== null) {
      largestIdle.capacityBytes = roundUpVboCapacity(needed);
      largestIdle.usedBytes = needed;
      largestIdle.inUse = true;
      this.activeCount++;
      this.reuseCount++;
      return largestIdle.slotId;
    }

    // 3. All existing slots are currently active — allocate a new slot.
    const slot: VboSlot = {
      slotId: this.nextId++,
      capacityBytes: roundUpVboCapacity(needed),
      usedBytes: needed,
      inUse: true,
    };
    this.slots.push(slot);
    this.byId.set(slot.slotId, slot);
    this.activeCount++;
    return slot.slotId;
  }

  release(slotId: number): void {
    const slot = this.byId.get(slotId);
    if (!slot || !slot.inUse) return;
    slot.inUse = false;
    slot.usedBytes = 0;
    this.activeCount--;
  }

  get allocatedSlots(): number {
    return this.slots.length;
  }

  get activeSlots(): number {
    return this.activeCount;
  }

  get reusedHits(): number {
    return this.reuseCount;
  }
}

export interface ChunkRecordView {
  readonly key: string;
  readonly tileX: number;
  readonly tileZ: number;
  readonly state: ChunkState;
  readonly content: ChunkContent | null;
  readonly staticBytes: number;
  readonly volBytes: number;
  readonly slicesBuilt: number;
  readonly vboSlots: readonly number[];
}

interface ChunkRecord {
  readonly key: string;
  readonly tileX: number;
  readonly tileZ: number;
  state: ChunkState;
  content: ChunkContent | null;
  staticBytes: number;
  volBytes: number;
  slicesBuilt: number;
  vboSlots: number[];
  onPathAhead: boolean;
  distanceSq: number;
}

interface TextureEntry {
  readonly id: string;
  bytes: number;
  kind: TextureKind;
  chunkKey: string | undefined;
  lastTouchClock: number;
}

export interface BuildSliceContext {
  readonly key: string;
  readonly tileX: number;
  readonly tileZ: number;
  readonly slice: BuildSliceKind;
  readonly content: ChunkContent | null;
}

export interface BuildSliceResult {
  readonly bytes: number;
  readonly costMs?: number;
}

export interface ChunkStreamOptions {
  manifest?: CityManifest;
  index?: CityIndex;
  keepRadius?: number;
  preloadRadius?: number;
  hysteresisTiles?: number;
  budgets?: Partial<StreamBudgetsConfig>;
  vboPool?: VboPool;
  estimatedSliceMs?: number;
  buildSlice?: (ctx: BuildSliceContext) => BuildSliceResult;
  onChunkReady?: (key: string, slot: ChunkRecordView) => void;
  onChunkEvict?: (key: string, slot: ChunkRecordView) => void;
  onChunkStateChange?: (key: string, state: ChunkState) => void;
  onTextureEvict?: (id: string, kind: TextureKind, bytes: number) => void;
}

export interface ChunkStreamUpdateOpts {
  readonly pathAheadDir?: readonly [number, number];
  readonly actorPositions?: readonly (readonly [number, number])[];
}

export interface ChunkStreamStats {
  chunks: {
    loaded: number;
    building: number;
    pending: number;
    evicted: number;
  };
  gpuBytes: {
    static: number;
    vol: number;
    textures: number;
  };
  vboPool: {
    allocatedSlots: number;
    activeSlots: number;
    reusedHits: number;
  };
  buildMs: {
    last: number;
    p50: number;
    p95: number;
    max: number;
  };
  uploadMs: number;
  hitches: Array<{ t: number; ms: number }>;
  sceneRebuilds: number;
}

const BUILD_HIST_CAP = 128;
const HITCH_MS = 50;

function defaultSliceEstimate(content: ChunkContent | null, slice: BuildSliceKind): BuildSliceResult {
  if (slice === 'shell') {
    const streetBytes = (content?.streets.length ?? 8) * 2048;
    const propBytes = (content?.props.length ?? 4) * 1024;
    return { bytes: 48 * 1024 + streetBytes + propBytes, costMs: 1.0 };
  }
  if (slice === 'volumetric') {
    const venueVol = (content?.venues.length ?? 0) * 8192;
    return { bytes: 24 * 1024 + venueVol, costMs: 0.7 };
  }
  const venueInterior = (content?.venues.length ?? 0) * 64 * 1024;
  return { bytes: venueInterior > 0 ? venueInterior : 16 * 1024, costMs: 1.1 };
}

export class ChunkStream {
  readonly vboPool: VboPool;
  readonly index: CityIndex | null;

  private readonly keepRadius: number;
  private readonly preloadRadius: number;
  private readonly evictRadius: number;
  private readonly estimatedSliceMs: number;
  private readonly budgets: StreamBudgetsConfig;

  private readonly buildSliceFn: (ctx: BuildSliceContext) => BuildSliceResult;
  private readonly onChunkReady?: (key: string, slot: ChunkRecordView) => void;
  private readonly onChunkEvict?: (key: string, slot: ChunkRecordView) => void;
  private readonly onChunkStateChange?: (key: string, state: ChunkState) => void;
  private readonly onTextureEvict?: (id: string, kind: TextureKind, bytes: number) => void;

  private readonly records = new Map<string, ChunkRecord>();
  private readonly lru: LruState = new Map();
  private readonly textures = new Map<string, TextureEntry>();
  private readonly internedKeys = new Map<number, string>();

  // Pre-allocated scratch containers reused every update() to keep steady-state zero-alloc.
  private readonly keepSet = new Set<string>();
  private readonly keepList: string[] = [];
  private readonly evictProtectedSet = new Set<string>();
  private readonly actorProtectedSet = new Set<string>();
  private readonly buildCandidates: ChunkRecord[] = [];
  private readonly evictCandidates: ChunkRecord[] = [];

  private tick = 0;
  private texClock = 0;
  private staticBytes = 0;
  private volBytes = 0;
  private texBytes = 0;
  private evictedCount = 0;
  private sceneRebuilds = 0;

  private prevDirX = 0;
  private prevDirZ = 0;
  private steadyPathFrames = 0;

  private readonly buildHist = new Float64Array(BUILD_HIST_CAP);
  private readonly sortScratch = new Float64Array(BUILD_HIST_CAP);
  private buildHistWrite = 0;
  private buildHistCount = 0;
  private buildHistDirty = false;
  private cachedBuildP50 = 0;
  private cachedBuildP95 = 0;
  private lastBuildMs = 0;
  private maxBuildMs = 0;
  private lastUploadMs = 0;

  private readonly statsOut: ChunkStreamStats;

  constructor(options?: ChunkStreamOptions) {
    const keepR = Math.max(0, Math.floor(options?.keepRadius ?? 2));
    const preloadR = Math.max(keepR, Math.floor(options?.preloadRadius ?? 3));
    const hyst = Math.max(0, Math.floor(options?.hysteresisTiles ?? 1));

    this.keepRadius = keepR;
    this.preloadRadius = preloadR;
    this.evictRadius = Math.max(preloadR, keepR + hyst);
    this.estimatedSliceMs = options?.estimatedSliceMs ?? 1.0;

    this.budgets = {
      maxGeoBytes: options?.budgets?.maxGeoBytes ?? STREAM_BUDGETS.maxGeoBytes,
      maxTexBytes: options?.budgets?.maxTexBytes ?? STREAM_BUDGETS.maxTexBytes,
      defaultFrameBudgetMs:
        options?.budgets?.defaultFrameBudgetMs ?? STREAM_BUDGETS.defaultFrameBudgetMs,
    };

    this.vboPool = options?.vboPool ?? new VboPool();
    this.index = options?.index ?? (options?.manifest ? new CityIndex(options.manifest) : null);

    this.buildSliceFn =
      options?.buildSlice ?? ((ctx) => defaultSliceEstimate(ctx.content, ctx.slice));
    this.onChunkReady = options?.onChunkReady;
    this.onChunkEvict = options?.onChunkEvict;
    this.onChunkStateChange = options?.onChunkStateChange;
    this.onTextureEvict = options?.onTextureEvict;

    this.statsOut = {
      chunks: { loaded: 0, building: 0, pending: 0, evicted: 0 },
      gpuBytes: { static: 0, vol: 0, textures: 0 },
      vboPool: { allocatedSlots: 0, activeSlots: 0, reusedHits: 0 },
      buildMs: { last: 0, p50: 0, p95: 0, max: 0 },
      uploadMs: 0,
      hitches: [],
      sceneRebuilds: 0,
    };
  }

  setBudgets(next: Partial<StreamBudgetsConfig>): void {
    if (next.maxGeoBytes !== undefined) this.budgets.maxGeoBytes = next.maxGeoBytes;
    if (next.maxTexBytes !== undefined) this.budgets.maxTexBytes = next.maxTexBytes;
    if (next.defaultFrameBudgetMs !== undefined) {
      this.budgets.defaultFrameBudgetMs = next.defaultFrameBudgetMs;
    }
  }

  chunkKeyAt(worldX: number, worldZ: number): string {
    return this.internTileKey(signedTileCoord(worldX), signedTileCoord(worldZ));
  }

  getChunkState(key: string): ChunkState {
    return this.records.get(key)?.state ?? 'empty';
  }

  getChunk(key: string): ChunkRecordView | undefined {
    return this.records.get(key);
  }

  keepKeys(): readonly string[] {
    return this.keepList;
  }

  readyKeys(): string[] {
    const out: string[] = [];
    for (const [k, rec] of this.records) {
      if (rec.state === 'ready') out.push(k);
    }
    return out;
  }

  touchTexture(id: string, bytes: number, kind: TextureKind, chunkKey?: string): void {
    const cleanBytes = bytes > 0 && Number.isFinite(bytes) ? Math.ceil(bytes) : 0;
    const existing = this.textures.get(id);
    const stamp = ++this.texClock;
    if (existing) {
      this.texBytes += cleanBytes - existing.bytes;
      existing.bytes = cleanBytes;
      existing.kind = kind;
      if (chunkKey !== undefined) existing.chunkKey = chunkKey;
      existing.lastTouchClock = stamp;
    } else {
      this.textures.set(id, {
        id,
        bytes: cleanBytes,
        kind,
        chunkKey,
        lastTouchClock: stamp,
      });
      this.texBytes += cleanBytes;
    }
    this.statsOut.gpuBytes.textures = this.texBytes;
  }

  releaseTexture(id: string): boolean {
    const existing = this.textures.get(id);
    if (!existing) return false;
    this.textures.delete(id);
    this.texBytes = Math.max(0, this.texBytes - existing.bytes);
    this.statsOut.gpuBytes.textures = this.texBytes;
    return true;
  }

  hasTexture(id: string): boolean {
    return this.textures.has(id);
  }

  update(
    camX: number,
    camZ: number,
    budgetMs?: number,
    opts?: ChunkStreamUpdateOpts,
  ): void {
    const safeCamX = Number.isFinite(camX) ? camX : 0;
    const safeCamZ = Number.isFinite(camZ) ? camZ : 0;
    const frameBudgetMs =
      budgetMs !== undefined && Number.isFinite(budgetMs)
        ? budgetMs
        : this.budgets.defaultFrameBudgetMs;

    this.tick++;
    this.lastBuildMs = 0;
    this.lastUploadMs = 0;

    const cx = signedTileCoord(safeCamX);
    const cz = signedTileCoord(safeCamZ);

    // 1. Update actor-protected chunk set (NEVER evicted while an actor stands inside).
    this.actorProtectedSet.clear();
    const actors = opts?.actorPositions;
    if (actors !== undefined) {
      for (let i = 0; i < actors.length; i++) {
        const pos = actors[i];
        const ak = this.internTileKey(signedTileCoord(pos[0]), signedTileCoord(pos[1]));
        this.actorProtectedSet.add(ak);
      }
    }

    // 2. Build Chebyshev keep, hysteresis-protected, and preload sets around (cx, cz).
    this.keepSet.clear();
    this.keepList.length = 0;
    this.evictProtectedSet.clear();

    const keepR = this.keepRadius;
    const preloadR = this.preloadRadius;
    const evictR = this.evictRadius;
    const maxRing = evictR > preloadR ? evictR : preloadR;

    for (let dz = -maxRing; dz <= maxRing; dz++) {
      for (let dx = -maxRing; dx <= maxRing; dx++) {
        const adx = dx < 0 ? -dx : dx;
        const adz = dz < 0 ? -dz : dz;
        const ring = adx > adz ? adx : adz;
        const tx = cx + dx;
        const tz = cz + dz;
        const key = this.internTileKey(tx, tz);

        if (ring <= keepR) {
          this.keepSet.add(key);
          this.keepList.push(key);
          this.evictProtectedSet.add(key);
        } else if (ring <= evictR) {
          this.evictProtectedSet.add(key);
        }

        if (ring <= preloadR) {
          let rec = this.records.get(key);
          if (rec === undefined) {
            rec = this.createManifestRecord(key, tx, tz);
          } else if (ring <= keepR && (rec.state === 'ready' || rec.state === 'building')) {
            this.lru.set(key, this.tick);
          }
        }
      }
    }

    // Ensure actor-occupied chunks exist and are protected from eviction.
    for (const ak of this.actorProtectedSet) {
      this.evictProtectedSet.add(ak);
      if (!this.records.has(ak)) {
        const { tileX, tileZ } = parseTileCoords(ak);
        this.createManifestRecord(ak, tileX, tileZ);
      }
    }

    // Resolve pathAheadDir & forward venue chunk if provided.
    let hasPathDir = false;
    let dirUX = 0;
    let dirUZ = 0;
    const rawDir = opts?.pathAheadDir;
    if (rawDir !== undefined) {
      const len = Math.hypot(rawDir[0], rawDir[1]);
      if (Number.isFinite(len) && len > 1e-6) {
        hasPathDir = true;
        dirUX = rawDir[0] / len;
        dirUZ = rawDir[1] / len;
        if (dirUX * this.prevDirX + dirUZ * this.prevDirZ > 0.7) {
          this.steadyPathFrames++;
        } else {
          this.steadyPathFrames = 1;
        }
        this.prevDirX = dirUX;
        this.prevDirZ = dirUZ;

        if (this.index !== null) {
          const venueAhead = this.index.firstVenueAhead(
            safeCamX,
            safeCamZ,
            dirUX,
            dirUZ,
            preloadR * CHUNK_TILE_M,
          );
          if (venueAhead !== null) {
            this.keepSet.add(venueAhead.tileKey);
            this.evictProtectedSet.add(venueAhead.tileKey);
            if (!this.records.has(venueAhead.tileKey)) {
              this.createManifestRecord(
                venueAhead.tileKey,
                venueAhead.tileX,
                venueAhead.tileZ,
              );
            }
          }
        }
      }
    }
    if (!hasPathDir) {
      this.steadyPathFrames = 0;
      this.prevDirX = 0;
      this.prevDirZ = 0;
    }

    // 3. Evict out-of-range chunks (manifest chunks outside preloadR drop quietly;
    //    built/building chunks outside evictR evict in S3 LRU evictionOrder).
    let hasOutOfRangeBuilt = false;
    for (const [key, rec] of this.records) {
      if (this.evictProtectedSet.has(key)) continue;
      const adx = Math.abs(rec.tileX - cx);
      const adz = Math.abs(rec.tileZ - cz);
      const ring = adx > adz ? adx : adz;
      if (rec.state === 'manifest' && ring > preloadR) {
        rec.state = 'empty';
        this.records.delete(key);
        this.onChunkStateChange?.(key, 'empty');
      } else if ((rec.state === 'ready' || rec.state === 'building') && ring > evictR) {
        hasOutOfRangeBuilt = true;
      }
    }

    if (hasOutOfRangeBuilt) {
      const victims = evictionOrder(this.lru, this.evictProtectedSet);
      for (let i = 0; i < victims.length; i++) {
        const rec = this.records.get(victims[i]);
        if (rec !== undefined) {
          this.evictChunkRecord(rec);
        }
      }
    }

    // 4. S9 Stage 1a: If geometry or texture budget is exceeded, evict far chunks first
    //    (chunks outside keepRadius first, then farthest non-actor chunks if geoBytes > maxGeoBytes).
    this.enforceGeoAndFarChunkBudget(safeCamX, safeCamZ);

    // 5. S8 Priority Queue & Slice Scheduler: at most 1 heavy unit per update() within budgetMs.
    if (frameBudgetMs >= this.estimatedSliceMs && frameBudgetMs > 0) {
      this.scheduleSingleSlice(safeCamX, safeCamZ, cx, cz, hasPathDir, dirUX, dirUZ);
    }

    // 6. S9 Stage 2 & 3: Enforce texture budget (LRU 'photo' textures -> unused 'rgbd' -> unpinned 'rgbd').
    if (this.texBytes > this.budgets.maxTexBytes) {
      this.enforceTextureBudget();
    }
  }

  stats(): ChunkStreamStats {
    this.refreshStatsSnapshot();
    return this.statsOut;
  }

  private internTileKey(tileX: number, tileZ: number): string {
    // Pack signed 15-bit tile coords [-16384..16383] into one 30-bit integer key.
    if (tileX >= -16384 && tileX < 16384 && tileZ >= -16384 && tileZ < 16384) {
      const packed = ((tileX + 16384) << 15) | (tileZ + 16384);
      let cached = this.internedKeys.get(packed);
      if (cached === undefined) {
        cached = formatTileKey(tileX, tileZ);
        this.internedKeys.set(packed, cached);
      }
      return cached;
    }
    return formatTileKey(tileX, tileZ);
  }

  private createManifestRecord(key: string, tileX: number, tileZ: number): ChunkRecord {
    const content = this.index !== null ? this.index.chunkByKey(key) : null;
    const rec: ChunkRecord = {
      key,
      tileX,
      tileZ,
      state: 'manifest',
      content,
      staticBytes: 0,
      volBytes: 0,
      slicesBuilt: 0,
      vboSlots: [],
      onPathAhead: false,
      distanceSq: 0,
    };
    this.records.set(key, rec);
    this.onChunkStateChange?.(key, 'manifest');
    return rec;
  }

  private evictChunkRecord(rec: ChunkRecord): void {
    if (this.actorProtectedSet.has(rec.key)) return;

    rec.state = 'evicting';
    this.onChunkStateChange?.(rec.key, 'evicting');
    this.onChunkEvict?.(rec.key, rec);

    for (let i = 0; i < rec.vboSlots.length; i++) {
      this.vboPool.release(rec.vboSlots[i]);
    }
    rec.vboSlots.length = 0;

    this.staticBytes = Math.max(0, this.staticBytes - rec.staticBytes);
    this.volBytes = Math.max(0, this.volBytes - rec.volBytes);
    rec.staticBytes = 0;
    rec.volBytes = 0;
    rec.slicesBuilt = 0;

    this.lru.delete(rec.key);
    this.records.delete(rec.key);
    rec.state = 'empty';
    this.evictedCount++;
    this.onChunkStateChange?.(rec.key, 'empty');
  }

  private enforceGeoAndFarChunkBudget(camX: number, camZ: number): void {
    const geoOver = () => this.staticBytes + this.volBytes > this.budgets.maxGeoBytes;
    const texOver = () => this.texBytes > this.budgets.maxTexBytes;

    if (!geoOver() && !texOver()) return;

    this.evictCandidates.length = 0;
    for (const [, rec] of this.records) {
      if (rec.state !== 'ready' && rec.state !== 'building') continue;
      if (this.actorProtectedSet.has(rec.key)) continue;
      const cxM = (rec.tileX + 0.5) * CHUNK_TILE_M - camX;
      const czM = (rec.tileZ + 0.5) * CHUNK_TILE_M - camZ;
      rec.distanceSq = cxM * cxM + czM * czM;
      this.evictCandidates.push(rec);
    }

    if (this.evictCandidates.length === 0) return;

    // Sort non-keep (far/hysteresis) chunks BEFORE keep chunks; within each group,
    // evict farthest distanceSq first, then oldest LRU tick, then lexicographic key.
    this.evictCandidates.sort((a, b) => {
      const aInKeep = this.keepSet.has(a.key) ? 1 : 0;
      const bInKeep = this.keepSet.has(b.key) ? 1 : 0;
      if (aInKeep !== bInKeep) return aInKeep - bInKeep;
      if (b.distanceSq !== a.distanceSq) return b.distanceSq - a.distanceSq;
      const lruA = this.lru.get(a.key) ?? 0;
      const lruB = this.lru.get(b.key) ?? 0;
      if (lruA !== lruB) return lruA - lruB;
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    });

    for (let i = 0; i < this.evictCandidates.length; i++) {
      const cand = this.evictCandidates[i];
      const inKeep = this.keepSet.has(cand.key);
      // Texture pressure alone only evicts far chunks outside keepRadius;
      // geometry budget pressure evicts into keepRadius (excluding actor chunks) if required.
      if (inKeep && !geoOver()) break;
      if (!geoOver() && !texOver()) break;
      this.evictChunkRecord(cand);
    }
  }

  private scheduleSingleSlice(
    camX: number,
    camZ: number,
    cx: number,
    cz: number,
    hasPathDir: boolean,
    dirUX: number,
    dirUZ: number,
  ): void {
    this.buildCandidates.length = 0;
    const prebuildForwardRing = hasPathDir && this.steadyPathFrames >= 4;

    for (const [, rec] of this.records) {
      if (rec.state !== 'manifest' && rec.state !== 'building') continue;

      const inKeep = this.keepSet.has(rec.key) || this.actorProtectedSet.has(rec.key);
      const tdx = rec.tileX - cx;
      const tdz = rec.tileZ - cz;
      const forwardTileDot = hasPathDir ? tdx * dirUX + tdz * dirUZ : 0;

      if (!inKeep && !(prebuildForwardRing && forwardTileDot > 0.25)) {
        continue;
      }

      const dxM = (rec.tileX + 0.5) * CHUNK_TILE_M - camX;
      const dzM = (rec.tileZ + 0.5) * CHUNK_TILE_M - camZ;
      const distSq = dxM * dxM + dzM * dzM;
      rec.distanceSq = distSq;

      if (hasPathDir) {
        if (tdx === 0 && tdz === 0) {
          rec.onPathAhead = true;
        } else {
          const dist = Math.sqrt(distSq);
          const dot = dxM * dirUX + dzM * dirUZ;
          rec.onPathAhead = dot > 0 && dot >= 0.5 * dist;
        }
      } else {
        rec.onPathAhead = false;
      }

      this.buildCandidates.push(rec);
    }

    if (this.buildCandidates.length === 0) return;

    // Priority queue ordered by (onPathAhead, distanceSq, key).
    this.buildCandidates.sort((a, b) => {
      if (a.onPathAhead !== b.onPathAhead) return a.onPathAhead ? -1 : 1;
      if (a.distanceSq !== b.distanceSq) return a.distanceSq - b.distanceSq;
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    });

    const target = this.buildCandidates[0];
    const sliceIdx = target.slicesBuilt;
    const sliceKind = BUILD_SLICE_ORDER[sliceIdx];
    const estimate = this.buildSliceFn({
      key: target.key,
      tileX: target.tileX,
      tileZ: target.tileZ,
      slice: sliceKind,
      content: target.content,
    });

    const sliceBytes =
      estimate.bytes > 0 && Number.isFinite(estimate.bytes) ? Math.ceil(estimate.bytes) : 0;
    const sliceCostMs =
      estimate.costMs !== undefined && Number.isFinite(estimate.costMs)
        ? Math.max(0, estimate.costMs)
        : this.estimatedSliceMs;

    // Respect maxGeoBytes before committing the slice (attempting to drop a strictly farther chunk if needed).
    if (
      this.staticBytes + this.volBytes + sliceBytes > this.budgets.maxGeoBytes &&
      !this.actorProtectedSet.has(target.key)
    ) {
      this.tryFreeFartherForSlice(camX, camZ, target.distanceSq, sliceBytes);
      if (this.staticBytes + this.volBytes + sliceBytes > this.budgets.maxGeoBytes) {
        return;
      }
    }

    if (target.state === 'manifest') {
      target.state = 'building';
      this.onChunkStateChange?.(target.key, 'building');
    }

    const slotId = this.vboPool.acquire(sliceBytes);
    target.vboSlots.push(slotId);
    if (sliceKind === 'volumetric') {
      target.volBytes += sliceBytes;
      this.volBytes += sliceBytes;
    } else {
      target.staticBytes += sliceBytes;
      this.staticBytes += sliceBytes;
    }

    target.slicesBuilt = sliceIdx + 1;
    this.lru.set(target.key, this.tick);

    this.recordBuildSample(sliceCostMs);

    if (target.slicesBuilt >= BUILD_SLICE_ORDER.length) {
      target.state = 'ready';
      this.sceneRebuilds++;
      this.onChunkStateChange?.(target.key, 'ready');
      this.onChunkReady?.(target.key, target);
    }
  }

  private tryFreeFartherForSlice(
    camX: number,
    camZ: number,
    targetDistSq: number,
    neededBytes: number,
  ): void {
    this.evictCandidates.length = 0;
    for (const [, rec] of this.records) {
      if (rec.state !== 'ready' && rec.state !== 'building') continue;
      if (this.actorProtectedSet.has(rec.key)) continue;
      const dxM = (rec.tileX + 0.5) * CHUNK_TILE_M - camX;
      const dzM = (rec.tileZ + 0.5) * CHUNK_TILE_M - camZ;
      const distSq = dxM * dxM + dzM * dzM;
      if (distSq <= targetDistSq + 1e-3) continue;
      rec.distanceSq = distSq;
      this.evictCandidates.push(rec);
    }
    if (this.evictCandidates.length === 0) return;

    this.evictCandidates.sort((a, b) => b.distanceSq - a.distanceSq);
    for (let i = 0; i < this.evictCandidates.length; i++) {
      if (this.staticBytes + this.volBytes + neededBytes <= this.budgets.maxGeoBytes) break;
      this.evictChunkRecord(this.evictCandidates[i]);
    }
  }

  private enforceTextureBudget(): void {
    // Stage 2: Evict 'photo' textures first in strict LRU order (oldest lastTouchClock, then id).
    while (this.texBytes > this.budgets.maxTexBytes) {
      let oldestPhoto: TextureEntry | null = null;
      for (const [, entry] of this.textures) {
        if (entry.kind !== 'photo') continue;
        if (
          oldestPhoto === null ||
          entry.lastTouchClock < oldestPhoto.lastTouchClock ||
          (entry.lastTouchClock === oldestPhoto.lastTouchClock && entry.id < oldestPhoto.id)
        ) {
          oldestPhoto = entry;
        }
      }
      if (oldestPhoto === null) break;
      this.evictTextureEntry(oldestPhoto);
    }

    // Stage 3a: Evict unused 'rgbd' textures (not attached to a currently 'ready' chunk), LRU first.
    while (this.texBytes > this.budgets.maxTexBytes) {
      let oldestUnusedRgbd: TextureEntry | null = null;
      for (const [, entry] of this.textures) {
        if (entry.kind !== 'rgbd') continue;
        const ownerReady =
          entry.chunkKey !== undefined && this.records.get(entry.chunkKey)?.state === 'ready';
        if (ownerReady) continue;
        if (
          oldestUnusedRgbd === null ||
          entry.lastTouchClock < oldestUnusedRgbd.lastTouchClock ||
          (entry.lastTouchClock === oldestUnusedRgbd.lastTouchClock &&
            entry.id < oldestUnusedRgbd.id)
        ) {
          oldestUnusedRgbd = entry;
        }
      }
      if (oldestUnusedRgbd === null) break;
      this.evictTextureEntry(oldestUnusedRgbd);
    }

    // Stage 3b: Last resort if still over maxTexBytes — evict unpinned 'rgbd' (never actor-protected).
    while (this.texBytes > this.budgets.maxTexBytes) {
      let oldestRgbd: TextureEntry | null = null;
      for (const [, entry] of this.textures) {
        if (entry.kind !== 'rgbd') continue;
        if (entry.chunkKey !== undefined && this.actorProtectedSet.has(entry.chunkKey)) continue;
        if (
          oldestRgbd === null ||
          entry.lastTouchClock < oldestRgbd.lastTouchClock ||
          (entry.lastTouchClock === oldestRgbd.lastTouchClock && entry.id < oldestRgbd.id)
        ) {
          oldestRgbd = entry;
        }
      }
      if (oldestRgbd === null) break;
      this.evictTextureEntry(oldestRgbd);
    }
  }

  private evictTextureEntry(entry: TextureEntry): void {
    this.textures.delete(entry.id);
    this.texBytes = Math.max(0, this.texBytes - entry.bytes);
    this.onTextureEvict?.(entry.id, entry.kind, entry.bytes);
  }

  private recordBuildSample(costMs: number): void {
    this.lastBuildMs = costMs;
    this.lastUploadMs = Math.round(costMs * 0.15 * 100) / 100;
    if (costMs > this.maxBuildMs) this.maxBuildMs = costMs;

    this.buildHist[this.buildHistWrite] = costMs;
    this.buildHistWrite = (this.buildHistWrite + 1) % BUILD_HIST_CAP;
    if (this.buildHistCount < BUILD_HIST_CAP) this.buildHistCount++;
    this.buildHistDirty = true;

    if (costMs > HITCH_MS) {
      this.statsOut.hitches.push({ t: this.tick / 60, ms: costMs });
      if (this.statsOut.hitches.length > 64) {
        this.statsOut.hitches.shift();
      }
    }
  }

  private refreshStatsSnapshot(): void {
    let loaded = 0;
    let building = 0;
    let pending = 0;

    for (const [, rec] of this.records) {
      if (rec.state === 'ready') loaded++;
      else if (rec.state === 'building') building++;
      else if (rec.state === 'manifest') pending++;
    }

    const s = this.statsOut;
    s.chunks.loaded = loaded;
    s.chunks.building = building;
    s.chunks.pending = pending;
    s.chunks.evicted = this.evictedCount;

    s.gpuBytes.static = this.staticBytes;
    s.gpuBytes.vol = this.volBytes;
    s.gpuBytes.textures = this.texBytes;

    s.vboPool.allocatedSlots = this.vboPool.allocatedSlots;
    s.vboPool.activeSlots = this.vboPool.activeSlots;
    s.vboPool.reusedHits = this.vboPool.reusedHits;

    s.buildMs.last = this.lastBuildMs;
    s.buildMs.max = this.maxBuildMs;
    if (this.buildHistCount > 0) {
      if (this.buildHistDirty) {
        this.buildHistDirty = false;
        const n = this.buildHistCount;
        for (let i = 0; i < n; i++) {
          this.sortScratch[i] = this.buildHist[i];
        }
        // In-place insertion sort over [0..n) with zero subarray view allocation.
        for (let i = 1; i < n; i++) {
          const val = this.sortScratch[i];
          let j = i - 1;
          while (j >= 0 && this.sortScratch[j] > val) {
            this.sortScratch[j + 1] = this.sortScratch[j];
            j--;
          }
          this.sortScratch[j + 1] = val;
        }
        this.cachedBuildP50 = this.sortScratch[Math.floor((n - 1) * 0.5)];
        this.cachedBuildP95 = this.sortScratch[Math.floor((n - 1) * 0.95)];
      }
      s.buildMs.p50 = this.cachedBuildP50;
      s.buildMs.p95 = this.cachedBuildP95;
    } else {
      s.buildMs.p50 = 0;
      s.buildMs.p95 = 0;
    }

    s.uploadMs = this.lastUploadMs;
    s.sceneRebuilds = this.sceneRebuilds;
  }
}

function parseTileCoords(key: string): { tileX: number; tileZ: number } {
  const c1 = key.indexOf(':');
  const c2 = key.indexOf(':', c1 + 1);
  const tx = Number(c1 >= 0 ? key.slice(0, c1) : '0');
  const tz = Number(c1 >= 0 && c2 >= 0 ? key.slice(c1 + 1, c2) : '0');
  return {
    tileX: Number.isFinite(tx) ? tx : 0,
    tileZ: Number.isFinite(tz) ? tz : 0,
  };
}
