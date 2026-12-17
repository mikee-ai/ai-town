/**
 * WORLD_STREAMING W-S1 + W-S2: Deterministic Roam Autopilot (`?roam=1&path=...`)
 * and Zero-Allocation Rolling 120s Hitch Recorder (`> 50ms` frames) for `window.__stageStream`.
 */

export type RoamPathName = 'straight-block' | 'cross-town' | 'revisit';

export const HITCH_THRESHOLD_MS = 50;
export const STREAM_WINDOW_SEC = 120;
export const HITCH_RING_CAPACITY = 256;

export interface RoamConfig {
  readonly enabled: boolean;
  readonly path: RoamPathName;
}

export interface RoamSample {
  path: RoamPathName;
  t: number;
  offsetX: number;
  offsetZ: number;
  az: number;
  el: number;
  dist: number;
}

export interface StreamHitch {
  tSec: number;
  frameMs: number;
  cell: number;
  sceneRebuilt: boolean;
  actorRebuilds: number;
}

export interface StageStreamSnapshot {
  roam: boolean;
  path: RoamPathName | null;
  elapsedSec: number;
  windowSec: number;
  hitchThresholdMs: number;
  activeCell: number;
  cellsVisited: number;
  cellTransitions: number;
  sceneRebuilds: number;
  actorCacheSize: number;
  texCacheSize: number;
  hitchCount: number;
  maxFrameMs: number;
  lastFrameMs: number;
  hitches: StreamHitch[];
}

export function parseRoamConfig(search?: string): RoamConfig {
  const raw =
    search !== undefined
      ? search
      : typeof window !== 'undefined'
        ? window.location.search
        : '';
  if (!raw) return { enabled: false, path: 'straight-block' };
  const params = new URLSearchParams(raw);
  const roamRaw = params.get('roam');
  const enabled = roamRaw === '1' || roamRaw === 'true';
  const pathRaw = params.get('path');
  const path: RoamPathName =
    pathRaw === 'cross-town' || pathRaw === 'revisit' || pathRaw === 'straight-block'
      ? pathRaw
      : 'straight-block';
  return { enabled, path };
}

function smoothCosineLerp(a: number, b: number, u: number): number {
  const clamped = u < 0 ? 0 : u > 1 ? 1 : u;
  const k = 0.5 - 0.5 * Math.cos(clamped * Math.PI);
  return a + (b - a) * k;
}

/**
 * Pure deterministic camera/world-offset autopilot for streaming soak & hitch benchmarks.
 * Writes into optional `out` to avoid per-frame object allocation.
 */
export function sampleRoamPath(path: RoamPathName, tSec: number, out?: RoamSample): RoamSample {
  const dst: RoamSample = out ?? {
    path,
    t: tSec,
    offsetX: 0,
    offsetZ: 0,
    az: 0.08,
    el: 0.22,
    dist: 8.2,
  };
  dst.path = path;
  dst.t = tSec;

  if (path === 'straight-block') {
    // Steady 2.4 m/s advance down Main Street (~288 m / 16 tiles per 120 s cycle).
    const cyc = ((tSec % STREAM_WINDOW_SEC) + STREAM_WINDOW_SEC) % STREAM_WINDOW_SEC;
    dst.offsetX = -18.0 + cyc * 2.4;
    dst.offsetZ = Math.sin(tSec * 0.25) * 0.35;
    dst.az = 0.10 + Math.sin(tSec * 0.14) * 0.06;
    dst.el = 0.22;
    dst.dist = 8.2;
    return dst;
  }

  if (path === 'cross-town') {
    // High-velocity multi-neighborhood sweep (~6.4 m/s, ~42 street cells per 120 s) + lateral pan.
    const cyc = ((tSec % STREAM_WINDOW_SEC) + STREAM_WINDOW_SEC) % STREAM_WINDOW_SEC;
    dst.offsetX = -36.0 + cyc * 6.4;
    dst.offsetZ = Math.sin(tSec * 0.22) * 1.15;
    dst.az = 0.14 + Math.sin(tSec * 0.19) * 0.24;
    dst.el = 0.24 + Math.sin(tSec * 0.11) * 0.06;
    dst.dist = 9.0 + Math.sin(tSec * 0.17) * 0.8;
    return dst;
  }

  // 'revisit': deterministic A -> B (+108 m) -> A (0 m) -> C (-72 m) -> A (0 m) over 120 s
  // to verify warm cache hits, bounded LRU eviction, and zero memory creep on revisited blocks.
  const cyc = ((tSec % STREAM_WINDOW_SEC) + STREAM_WINDOW_SEC) % STREAM_WINDOW_SEC;
  let x = 0;
  if (cyc < 35) {
    x = smoothCosineLerp(0, 108, cyc / 35);
  } else if (cyc < 70) {
    x = smoothCosineLerp(108, 0, (cyc - 35) / 35);
  } else if (cyc < 95) {
    x = smoothCosineLerp(0, -72, (cyc - 70) / 25);
  } else {
    x = smoothCosineLerp(-72, 0, (cyc - 95) / 25);
  }
  dst.offsetX = x;
  dst.offsetZ = Math.sin(cyc * 0.18) * 0.55;
  dst.az = 0.09 + Math.sin(cyc * 0.12) * 0.18;
  dst.el = 0.22;
  dst.dist = 8.0;
  return dst;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

export class StreamRecorder {
  private readonly ring: StreamHitch[];
  private head = 0;
  private count = 0;
  private hitchesDirty = false;
  private visitedCells = new Set<number>();
  private lastCell: number | null = null;
  private transitions = 0;
  private sceneRebuilds = 0;
  private maxWindowMs = 0;

  readonly snapshot: StageStreamSnapshot;

  constructor(private readonly config: RoamConfig) {
    this.ring = new Array<StreamHitch>(HITCH_RING_CAPACITY);
    for (let i = 0; i < HITCH_RING_CAPACITY; i++) {
      this.ring[i] = { tSec: 0, frameMs: 0, cell: 0, sceneRebuilt: false, actorRebuilds: 0 };
    }
    this.snapshot = {
      roam: config.enabled,
      path: config.enabled ? config.path : null,
      elapsedSec: 0,
      windowSec: STREAM_WINDOW_SEC,
      hitchThresholdMs: HITCH_THRESHOLD_MS,
      activeCell: 0,
      cellsVisited: 0,
      cellTransitions: 0,
      sceneRebuilds: 0,
      actorCacheSize: 0,
      texCacheSize: 0,
      hitchCount: 0,
      maxFrameMs: 0,
      lastFrameMs: 0,
      hitches: [],
    };
  }

  recordFrame(params: {
    tSec: number;
    frameMs: number;
    cell: number;
    sceneRebuilt: boolean;
    actorRebuilds: number;
    actorCacheSize: number;
    texCacheSize: number;
  }): StageStreamSnapshot {
    const { tSec, frameMs, cell, sceneRebuilt, actorRebuilds, actorCacheSize, texCacheSize } = params;

    if (sceneRebuilt) this.sceneRebuilds++;
    if (this.lastCell === null) {
      this.lastCell = cell;
      this.visitedCells.add(cell);
    } else if (cell !== this.lastCell) {
      this.lastCell = cell;
      this.transitions++;
      this.visitedCells.add(cell);
    }

    // Evict expired hitches older than 120s from the ring head.
    const cutoff = tSec - STREAM_WINDOW_SEC;
    while (this.count > 0 && this.ring[this.head].tSec < cutoff) {
      this.head = (this.head + 1) % HITCH_RING_CAPACITY;
      this.count--;
      this.hitchesDirty = true;
    }

    // Ignore frame 0 cold-boot shader link spike if tSec === 0, record all runtime > 50ms hitches.
    if (frameMs > HITCH_THRESHOLD_MS && this.snapshot.elapsedSec > 0) {
      let writeIdx: number;
      if (this.count < HITCH_RING_CAPACITY) {
        writeIdx = (this.head + this.count) % HITCH_RING_CAPACITY;
        this.count++;
      } else {
        writeIdx = this.head;
        this.head = (this.head + 1) % HITCH_RING_CAPACITY;
      }
      const slot = this.ring[writeIdx];
      slot.tSec = round2(tSec);
      slot.frameMs = round2(frameMs);
      slot.cell = cell;
      slot.sceneRebuilt = sceneRebuilt;
      slot.actorRebuilds = actorRebuilds;
      this.hitchesDirty = true;
    }

    if (frameMs > this.maxWindowMs && this.snapshot.elapsedSec > 0) {
      this.maxWindowMs = frameMs;
    }

    if (this.hitchesDirty) {
      this.hitchesDirty = false;
      const list = this.snapshot.hitches;
      list.length = this.count;
      let peak = 0;
      for (let i = 0; i < this.count; i++) {
        const entry = this.ring[(this.head + i) % HITCH_RING_CAPACITY];
        list[i] = entry;
        if (entry.frameMs > peak) peak = entry.frameMs;
      }
      if (peak > 0 && this.maxWindowMs < peak) this.maxWindowMs = peak;
    }

    const s = this.snapshot;
    s.elapsedSec = round2(tSec);
    s.activeCell = cell;
    s.cellsVisited = this.visitedCells.size;
    s.cellTransitions = this.transitions;
    s.sceneRebuilds = this.sceneRebuilds;
    s.actorCacheSize = actorCacheSize;
    s.texCacheSize = texCacheSize;
    s.hitchCount = this.count;
    s.maxFrameMs = round2(this.maxWindowMs);
    s.lastFrameMs = round2(frameMs);
    return s;
  }
}
