/**
 * Pure WebGL2 Multi-Pass 3D Stage Renderer (zero external 3D libraries).
 *
 * Pipeline per frame:
 *  1. Shadow Depth Map Pass (1024x1024 DEPTH_COMPONENT24)
 *  2. HDR Offscreen Scene Pass:
 *      a) Physical Atmospheric Sky Dome (Rayleigh/Mie + FBM clouds + stars/sun/moon)
 *      b) Static Venue Architecture + Dynamic Scrolling Main Street + Articulated 3D Characters (PBR + PCF Shadows)
 *      c) Additive Volumetric Light Shafts / God Rays
 *      d) 3D Weather & Atmospheric Particles (rain, steam, dust motes, fireflies)
 *  3. Dual-Pass Separable HDR Bloom (half-res ping-pong FBOs)
 *  4. Final Composite (ACES Filmic Tone Mapping + Cinematic Vignette + Anti-Banding Dither)
 */

import { computeFogLevel, curtainStateFor, seasonForHub, venueLightingRegime } from '../environment';
import {
  MAT,
  appendCar3D,
  extractFrustumPlanes,
  isAabbInFrustum,
  partitionMeshChunks,
  type BuiltMesh,
  type MeshChunk,
  type MeshChunkSpan,
  MeshBuilder,
  VERTEX_STRIDE,
} from './geometry';
import { type ActorLod, ragdollBodyTilt } from './humanMesh';
import {
  CrowdInstancer,
  IDLE_WALK_PHASE,
  Lod2CrowdGpuInstancer,
  crowdBucketForSomatotype,
  lod2BucketForSomatotype,
} from './instancer';
import {
  type Mat4,
  type Vec3,
  clamp,
  hashFloat,
  mat3NormalFromMat4,
  mat4Identity,
  mat4Invert,
  mat4LookAt,
  mat4Multiply,
  mat4Ortho,
  mat4Perspective,
  mat4TRS,
  projectPoint3D,
  rayIntersectAABB,
  screenPointToRay,
  transformPointMat4,
  v3Add,
  v3Norm,
  v3Scale,
} from './math';
import {
  BLOOM_BLUR_FS,
  COMPOSITE_FS,
  PARTICLE_FS,
  PARTICLE_VS,
  POST_VS,
  SCENE_FS,
  SCENE_VS,
  SHADOW_FS,
  SHADOW_VS,
  SKY_FS,
  SKY_VS,
  SSAO_BLUR_FS,
  SSAO_FS,
  VOLUMETRIC_FS,
  VOLUMETRIC_VS,
} from './shaders';
import { type BuiltScene3D, buildScene3D, computeSkyState } from './scenes';
import { resolveCharacterDna } from './faceDna';
import {
  RAGDOLL_POSE_FOR_KIND,
  type CharacterDrawSpec,
  type Pose,
  appendBedReader3D,
  appendCharacter3D,
  appendSleeper3D,
} from './characters';
import {
  GAZE_BUCKETS,
  RebuildBudget,
  characterCacheKey,
  hashIndices,
  keyBlendWeight,
  nextBlendWindowMs,
  T_BUCKET_S,
  hScaleFor,
  localBuildSpec,
  plumbobAnchor,
  quantizePhase,
  transformAabb,
} from './meshCache';
import { resolveSceneActors, type StageActorInput } from './behavior';
import {
  BUDGET,
  StagedSceneSwap,
  TIER_SPECS,
  computeActorLodTransition,
  createInitialTierState,
  parseQualityTierOverride,
  stepQualityTierInPlace,
  type PassTimingsMs,
  type QualityTier,
} from './budgets';
import {
  type BoxCollider2D,
  type RagdollKind,
  StagePhysicsWorld,
  isSnowingWeather,
  resolveCircleAABB2D,
} from './physics';
import { computeFreeCameraGroundPan } from './mobileViewport';
import type { ResolvedRealLocation, VenueBlueprint } from './realworld';
import { StreetTrafficSim, type StreetCar, type TrafficActorObstacle } from './traffic';
import {
  DeliveryFleet,
  buildStreetLane,
  dockArcLength,
  hashSeed,
  vehicleCollider,
  type VehicleActor,
  type VehicleBody,
} from './vehicles';
import {
  StreamRecorder,
  parseRoamConfig,
  sampleRoamPath,
  type RoamConfig,
  type RoamSample,
  type StageStreamSnapshot,
} from './streamTest';

export type CameraMode = 'cinema' | 'diorama' | 'close';

// ==================== H6: camera framing constants + pure helpers (US-021) ====================
// Vertical FOV is fixed at 42° in renderFrame (see baseFov). All framing math is
// expressed against the frustum half-height at the target plane: r = dist·tan(fov/2).
export const H6_FOV_DEG = 42;
export const H6_FRAME_TAN = Math.tan(((H6_FOV_DEG / 2) * Math.PI) / 180); // ≈ 0.3839
/** Cinema: the main actor occupies 45 % of frame height (acceptance band). */
export const H6_CINEMA_BODY_FRACTION = 0.45;
/** Cinema: 1.2 m of headroom above the actor's crown inside the frame. */
export const H6_CINEMA_HEADROOM_M = 1.2;
/** Close: head height is 22–28 % of frame; we aim mid-band at 25 %. */
export const H6_CLOSE_HEAD_FRACTION = 0.25;
export const H6_CLOSE_HEAD_HEIGHT_M = 0.24; // sculpted head + hair, metres
/** Seated actors present ~62 % of standing height above the seat base. */
export const H6_SEATED_HEIGHT_FACTOR = 0.62;

/**
 * H6 pure framing goal: distance + target height so the star is framed per the
 * mode contract. Cinema frames the full body at 45 % of frame height with 1.2 m
 * headroom; Close frames head + shoulders with head height at 25 % of frame
 * (inside the 22–28 % acceptance band).
 */
export function cameraFramingGoal(
  mode: 'cinema' | 'close',
  heightM: number,
  actorBaseY: number,
  seated: boolean,
): { dist: number; targetY: number } {
  const top = actorBaseY + (seated ? heightM * H6_SEATED_HEIGHT_FACTOR : heightM);
  if (mode === 'cinema') {
    const frameH = heightM / H6_CINEMA_BODY_FRACTION;
    const dist = frameH / (2 * H6_FRAME_TAN);
    // Frame top sits H6_CINEMA_HEADROOM_M above the crown: top + headroom = targetY + frameH/2.
    return { dist, targetY: top + H6_CINEMA_HEADROOM_M - frameH / 2 };
  }
  const frameH = H6_CLOSE_HEAD_HEIGHT_M / H6_CLOSE_HEAD_FRACTION;
  const dist = frameH / (2 * H6_FRAME_TAN);
  // Head centre sits 28 % of frame below frame top (head spans ≈ 15.5–40.5 %).
  const headCenterY = top - H6_CLOSE_HEAD_HEIGHT_M * 0.5;
  return { dist, targetY: headCenterY - frameH * (0.5 - 0.28) };
}

/** Head height as a fraction of the frame for a Close framing (for the 22–28 % band test). */
export function closeHeadFrameFraction(): number {
  return H6_CLOSE_HEAD_HEIGHT_M / (H6_CLOSE_HEAD_HEIGHT_M / H6_CLOSE_HEAD_FRACTION);
}

/**
 * H6 handheld noise: deterministic, non-repeating-feeling drift of ≈0.3 % of the
 * frame height in camera space (az/el/dist). The render loop applies it only
 * when !reduceMotion && !userOrbited, so this stays a pure function of time.
 */
export function handheldNoise(t: number): { az: number; el: number; distFrac: number } {
  // 0.006·FRAME_TAN rad ≈ 0.3 % of frame height laterally at the target plane.
  const amp = 0.006 * H6_FRAME_TAN;
  return {
    az: Math.sin(t * 0.9) * amp + Math.sin(t * 2.31 + 0.7) * amp * 0.4,
    el: Math.sin(t * 1.13 + 0.4) * amp * 0.7,
    distFrac: 0.003 * Math.sin(t * 0.77 + 1.3),
  };
}

/**
 * RS-115 (M2): Deterministic storm lightning flash [0..0.85] gated on WMO >= 95 thunderstorm
 * while raining, suppressed under prefers-reduced-motion.
 */
export function computeStormFlash(
  t: number,
  isRaining: boolean,
  weatherCode?: number,
  reduceMotion = false,
): number {
  if (reduceMotion || !isRaining || (weatherCode ?? 0) < 95) return 0;
  const period = 11.0;
  const cell = Math.floor(t / period);
  const h = hashFloat(cell * 131 + 17);
  if (h < 0.38) return 0;
  const offset = (0.12 + hashFloat(cell * 73 + 5) * 0.72) * period;
  const dt = t - cell * period - offset;
  if (dt < 0 || dt > 0.85) return 0;
  const strike1 = dt < 0.14 ? Math.exp(-Math.pow((dt - 0.025) / 0.038, 2)) * 0.85 : 0;
  const hasRestrike = hashFloat(cell * 197 + 31) > 0.35;
  const strike2 = hasRestrike && dt > 0.13 && dt < 0.36 ? Math.exp(-Math.pow((dt - 0.185) / 0.048, 2)) * 0.54 : 0;
  const afterglow = Math.exp(-dt * 6.5) * 0.16;
  return clamp(Math.max(strike1, strike2) + afterglow, 0, 0.85);
}

export type StageCharacterInput = StageActorInput;

export type StageFrameInput = {
  t: number;
  dt: number;
  kind: string;
  hubSlug: string;
  placeTitle: string;
  residentIdx: number;
  minOfDay: number;
  isRaining: boolean;
  weatherCode?: number;
  tempF?: number;
  windMph: number;
  reduceMotion: boolean;
  hoveredCh: number | null;
  characters: StageCharacterInput[];
  crowdAllowed: boolean;
  realLoc?: ResolvedRealLocation | null;
  /** Sponsored venue sign accent. Absent means the venue renders as it does today. */
  sponsorAccent?: string | null;
};

export type ProjectedOverlayItem = {
  x: number;
  y: number;
  name: string;
  channelNumber: number;
  isMain: boolean;
  hovered: boolean;
  showBubble: boolean;
  sleeping: boolean;
  /** Head position in scene metres; the bubble scheduler pairs by this. */
  wx?: number;
  wz?: number;
  role?: string;
  archetype?: string;
  traits?: string[];
};

export type StagePerfReport = {
  buildMs: number;
  uploadMs: number;
  drawMs: number;
  frameMs: number;
  actors: number;
  rebuilds: number;
  rebuildsPerSec: number;
  /** Actors drawn mid keyframe cross-fade this frame (0 = every pose settled). */
  blends: number;
  buildP95Ms: number;
  frameP95Ms: number;
  passMs: PassTimingsMs;
  drawCalls: number;
  verts: number;
  dpr: number;
  tier: QualityTier;
};

type PickBox = {
  minB: Vec3;
  maxB: Vec3;
  ch: number;
  name: string;
};

export { extractFrustumPlanes };

/**
 * RS-120 / N3: Test whether a world-space AABB `[min, max]` intersects all 6 normalized
 * Gribb-Hartmann frustum planes (`planes` = 24 floats), expanded by optional `margin` (metres).
 */
export function aabbIntersectsFrustum(
  min: Vec3,
  max: Vec3,
  planes: Float32Array,
  margin = 0,
): boolean {
  const x0 = min[0];
  const y0 = min[1];
  const z0 = min[2];
  const x1 = max[0];
  const y1 = max[1];
  const z1 = max[2];

  for (let i = 0; i < 6; i++) {
    const o = i * 4;
    const nx = planes[o];
    const ny = planes[o + 1];
    const nz = planes[o + 2];
    const d = planes[o + 3];
    const px = nx >= 0 ? x1 : x0;
    const py = ny >= 0 ? y1 : y0;
    const pz = nz >= 0 ? z1 : z0;
    if (nx * px + ny * py + nz * pz + d < -margin) {
      return false;
    }
  }
  return true;
}

export type ChunkDrawRun = { byteOffset: number; count: number };

/**
 * RS-120 / N3: Frustum-test sub-chunks translated by `(tx, ty, tz)` and merge adjacent visible
 * chunks into single contiguous `(byteOffset, count)` `drawElements` spans.
 */
export function mergeVisibleChunkRuns(
  chunks: readonly MeshChunkSpan[],
  tx: number,
  ty: number,
  tz: number,
  planes: Float32Array,
  margin = 2.5,
  out: ChunkDrawRun[] = [],
): ChunkDrawRun[] {
  let writeIdx = 0;
  let runStart = -1;
  let runCount = 0;
  const wMin: Vec3 = [0, 0, 0];
  const wMax: Vec3 = [0, 0, 0];

  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    wMin[0] = c.min[0] + tx;
    wMin[1] = c.min[1] + ty;
    wMin[2] = c.min[2] + tz;
    wMax[0] = c.max[0] + tx;
    wMax[1] = c.max[1] + ty;
    wMax[2] = c.max[2] + tz;

    if (aabbIntersectsFrustum(wMin, wMax, planes, margin)) {
      if (runStart < 0) {
        runStart = c.indexByteOffset;
        runCount = c.indexCount;
      } else if (runStart + runCount * 4 === c.indexByteOffset) {
        runCount += c.indexCount;
      } else {
        const slot = out[writeIdx];
        if (slot) {
          slot.byteOffset = runStart;
          slot.count = runCount;
        } else {
          out[writeIdx] = { byteOffset: runStart, count: runCount };
        }
        writeIdx++;
        runStart = c.indexByteOffset;
        runCount = c.indexCount;
      }
    } else if (runStart >= 0) {
      const slot = out[writeIdx];
      if (slot) {
        slot.byteOffset = runStart;
        slot.count = runCount;
      } else {
        out[writeIdx] = { byteOffset: runStart, count: runCount };
      }
      writeIdx++;
      runStart = -1;
      runCount = 0;
    }
  }

  if (runStart >= 0) {
    const slot = out[writeIdx];
    if (slot) {
      slot.byteOffset = runStart;
      slot.count = runCount;
    } else {
      out[writeIdx] = { byteOffset: runStart, count: runCount };
    }
    writeIdx++;
  }

  out.length = writeIdx;
  return out;
}

/** W-S9: Hard 64 MB GPU budget for real-world street/venue photo & RGBD textures. */
export const REAL_TEX_BUDGET_BYTES = 64 * 1024 * 1024;

/** RS-121 / J4: Defer secondary GPU mesh & sign uploads by 1 frame when buildScene3D > 7.5 ms. */
export const SCENE_AMORTIZE_THRESHOLD_MS = 7.5;

export function shouldDeferSecondarySceneUpload(
  hasExistingScene: boolean,
  buildMs: number,
): boolean {
  return hasExistingScene && buildMs > SCENE_AMORTIZE_THRESHOLD_MS;
}

export function estimateRgbaMipBytes(width: number, height: number): number {
  const w = width > 0 ? width : 1024;
  const h = height > 0 ? height : 1024;
  return Math.ceil((w * h * 4 * 4) / 3);
}

export type RealTexCacheRecord<T = WebGLTexture> = {
  tex: T;
  bytes: number;
  lastUsedFrame: number;
  isRgbd: boolean;
};

/**
 * W-S9: Bounded LRU GPU texture cache tracking approximate byte size and `lastUsedFrame`.
 * Evicts oldest unused entries first (photos before RGBD on frame ties), never evicting
 * textures actively bound by the current scene.
 */
export class RealTextureLruCache<T = WebGLTexture> {
  private readonly map = new Map<string, RealTexCacheRecord<T>>();
  private totalBytes = 0;

  get size(): number {
    return this.map.size;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  has(url: string): boolean {
    return this.map.has(url);
  }

  touch(url: string, frameNo: number): T | null {
    const rec = this.map.get(url);
    if (!rec) return null;
    rec.lastUsedFrame = frameNo;
    return rec.tex;
  }

  set(url: string, tex: T, bytes: number, frameNo: number): void {
    const prev = this.map.get(url);
    if (prev) {
      this.totalBytes = Math.max(0, this.totalBytes - prev.bytes);
    }
    const safeBytes = Math.max(0, Math.floor(bytes));
    this.map.set(url, {
      tex,
      bytes: safeBytes,
      lastUsedFrame: frameNo,
      isRgbd: url.includes('/rgbd/') || url.includes('_int.') || url.includes('_ext.'),
    });
    this.totalBytes += safeBytes;
  }

  evictToBudget(
    budgetBytes: number,
    activeUrls: ReadonlySet<string>,
    onDelete?: (tex: T, url: string) => void,
  ): string[] {
    const evicted: string[] = [];
    const cap = Math.max(0, budgetBytes);
    while (this.totalBytes > cap) {
      let victimUrl: string | null = null;
      let victimRec: RealTexCacheRecord<T> | null = null;

      for (const [url, rec] of this.map) {
        if (activeUrls.has(url)) continue;
        if (!victimRec) {
          victimUrl = url;
          victimRec = rec;
          continue;
        }
        if (rec.lastUsedFrame < victimRec.lastUsedFrame) {
          victimUrl = url;
          victimRec = rec;
        } else if (rec.lastUsedFrame === victimRec.lastUsedFrame) {
          if (!rec.isRgbd && victimRec.isRgbd) {
            victimUrl = url;
            victimRec = rec;
          } else if (rec.isRgbd === victimRec.isRgbd && url < victimUrl!) {
            victimUrl = url;
            victimRec = rec;
          }
        }
      }

      if (!victimUrl || !victimRec) break;
      this.map.delete(victimUrl);
      this.totalBytes = Math.max(0, this.totalBytes - victimRec.bytes);
      onDelete?.(victimRec.tex, victimUrl);
      evicted.push(victimUrl);
    }
    return evicted;
  }

  clear(onDelete?: (tex: T, url: string) => void): void {
    if (onDelete) {
      for (const [url, rec] of this.map) {
        onDelete(rec.tex, url);
      }
    }
    this.map.clear();
    this.totalBytes = 0;
  }
}

/**
 * W-S13: Clamp a viewer roam target `(wx, wz)` cleanly against `roomBounds` and `colliders`.
 */
export function clampRoamPosition(
  wx: number,
  wz: number,
  colliders: readonly BoxCollider2D[],
  roomBounds: { minX: number; maxX: number; minZ: number; maxZ: number } | null,
  radius = 0.32,
): [number, number] {
  let x = wx;
  let z = wz;
  if (roomBounds) {
    x = clamp(x, roomBounds.minX + radius, roomBounds.maxX - radius);
    z = clamp(z, roomBounds.minZ + radius, roomBounds.maxZ - radius);
  }
  for (let pass = 0; pass < 2; pass++) {
    let moved = false;
    for (let i = 0; i < colliders.length; i++) {
      const [nx, nz, hit] = resolveCircleAABB2D(x, z, radius, colliders[i]);
      if (hit) {
        x = nx;
        z = nz;
        moved = true;
      }
    }
    if (roomBounds) {
      x = clamp(x, roomBounds.minX + radius, roomBounds.maxX - radius);
      z = clamp(z, roomBounds.minZ + radius, roomBounds.maxZ - radius);
    }
    if (!moved) break;
  }
  return [x, z];
}

type GpuMesh = {
  vao: WebGLVertexArrayObject;
  vbo: WebGLBuffer;
  ibo: WebGLBuffer;
  indexCount: number;
  vertexCount: number;
  /** Hash of the index buffer: equal means two keyframes share a topology (blendable). */
  indexHash: number;
  byteSize: number;
  chunks?: (MeshChunk & Partial<MeshChunkSpan>)[];
};

/** Cached local-space character mesh (story I1) — drawn through a per-actor model matrix. */
type ActorCacheEntry = {
  /** Geometry key of the CURRENT keyframe: changes only when the emitted mesh must change. */
  key: string;
  /** Current (displayed base) keyframe. */
  gpu: GpuMesh;
  /** Incoming keyframe while a cross-fade is in flight, else null. */
  nextGpu: GpuMesh | null;
  nextKey: string;
  /** VAO binding loc 0..4/10 to `gpu` and loc 11 (next-keyframe position) to `nextGpu`. */
  blendVao: WebGLVertexArrayObject;
  blendStartMs: number;
  blendWindowMs: number;
  blendEmaMs: number;
  installedAtMs: number;
  localHead: Vec3;
  localAabbMin: Vec3;
  localAabbMax: Vec3;
  localSteam: Vec3 | null;
  localBreath: Vec3 | null;
  hScale: number;
  lastFrame: number;
};

/** Rolling window size for the `window.__stagePerf` p95 readouts. */
const PERF_HIST = 240;
/** H3: poses whose actors gaze at a chat partner (standing + seated conversation). */
const CHAT_GAZE_POSES = new Set<Pose>(['chat', 'sit_chat', 'coffee', 'sit_coffee', 'sit_drink', 'sit_relax']);
/** Max cached character meshes before LRU eviction. */
const ACTOR_CACHE_CAP = 48;
/** Hard ceiling on character-mesh rebuilds per rolling second (story I1: under 8 actors x 2). */
const REBUILD_CAP_PER_S = 15;

const nowMs = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/** 95th percentile of a rolling sample window (0 when empty). */
function p95(samples: number[]): number {
  if (samples.length === 0) return 0;
  const sorted = samples.slice().sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type);
  if (!sh) throw new Error('Failed to create WebGL shader');
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh) || 'Unknown shader compile error';
    gl.deleteShader(sh);
    throw new Error(`Shader compile error: ${log}`);
  }
  return sh;
}

function linkProgram(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  const prog = gl.createProgram();
  if (!prog) throw new Error('Failed to create WebGL program');
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog) || 'Unknown program link error';
    gl.deleteProgram(prog);
    throw new Error(`Program link error: ${log}`);
  }
  return prog;
}

function createGpuMesh(gl: WebGL2RenderingContext, dynamic = false): GpuMesh {
  const vao = gl.createVertexArray()!;
  const vbo = gl.createBuffer()!;
  const ibo = gl.createBuffer()!;
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);

  const strideBytes = VERTEX_STRIDE * 4;
  // 0: a_pos (vec3)
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, strideBytes, 0);
  // 1: a_norm (vec3)
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 3, gl.FLOAT, false, strideBytes, 12);
  // 2: a_uv (vec2)
  gl.enableVertexAttribArray(2);
  gl.vertexAttribPointer(2, 2, gl.FLOAT, false, strideBytes, 24);
  // 3: a_color (vec3)
  gl.enableVertexAttribArray(3);
  gl.vertexAttribPointer(3, 3, gl.FLOAT, false, strideBytes, 32);
  // 4: a_params (vec4)
  gl.enableVertexAttribArray(4);
  gl.vertexAttribPointer(4, 4, gl.FLOAT, false, strideBytes, 44);
  // 10: a_anim (float — locs 5..9 are reserved for instanced CrowdInstancer attributes!)
  gl.enableVertexAttribArray(10);
  gl.vertexAttribPointer(10, 1, gl.FLOAT, false, strideBytes, 60);

  gl.bindVertexArray(null);
  void dynamic;
  return { vao, vbo, ibo, indexCount: 0, vertexCount: 0, indexHash: 0, byteSize: 0 };
}

function uploadGpuMesh(
  gl: WebGL2RenderingContext,
  target: GpuMesh,
  mesh: BuiltMesh,
  dynamic = false,
  chunks?: (MeshChunk & Partial<MeshChunkSpan>)[],
): void {
  const usage = dynamic ? gl.DYNAMIC_DRAW : gl.STATIC_DRAW;
  gl.bindBuffer(gl.ARRAY_BUFFER, target.vbo);
  gl.bufferData(gl.ARRAY_BUFFER, mesh.vertices, usage);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, target.ibo);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, usage);
  target.indexCount = mesh.indexCount;
  target.vertexCount = mesh.vertexCount;
  target.indexHash = hashIndices(mesh.indices);
  target.byteSize = mesh.vertices.byteLength + mesh.indices.byteLength;
  target.chunks = chunks ?? mesh.chunks;
}

function deleteGpuMesh(gl: WebGL2RenderingContext, m: GpuMesh | null): void {
  if (!m) return;
  gl.deleteVertexArray(m.vao);
  gl.deleteBuffer(m.vbo);
  gl.deleteBuffer(m.ibo);
  m.indexCount = 0;
  m.vertexCount = 0;
  m.indexHash = 0;
  m.byteSize = 0;
  m.chunks = undefined;
}

/**
 * Point a character blend VAO at a keyframe pair: loc 0..4 + a_anim come from `cur`
 * (uv/colour/material/normals), loc 11 comes from `next` (positions only). The scene
 * shader mixes the two positions, so a new baked pose fades in instead of popping.
 * Both meshes share topology, so `cur`'s index buffer is safe for the pair.
 */
function updateBlendVao(
  gl: WebGL2RenderingContext,
  vao: WebGLVertexArrayObject,
  cur: GpuMesh,
  next: GpuMesh,
): void {
  const strideBytes = VERTEX_STRIDE * 4;
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, cur.vbo);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, strideBytes, 0);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 3, gl.FLOAT, false, strideBytes, 12);
  gl.enableVertexAttribArray(2);
  gl.vertexAttribPointer(2, 2, gl.FLOAT, false, strideBytes, 24);
  gl.enableVertexAttribArray(3);
  gl.vertexAttribPointer(3, 3, gl.FLOAT, false, strideBytes, 32);
  gl.enableVertexAttribArray(4);
  gl.vertexAttribPointer(4, 4, gl.FLOAT, false, strideBytes, 44);
  gl.enableVertexAttribArray(10);
  gl.vertexAttribPointer(10, 1, gl.FLOAT, false, strideBytes, 60);
  gl.bindBuffer(gl.ARRAY_BUFFER, next.vbo);
  gl.enableVertexAttribArray(11);
  gl.vertexAttribPointer(11, 3, gl.FLOAT, false, strideBytes, 0);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, cur.ibo);
  gl.bindVertexArray(null);
}

export class Stage3DRenderer {
  private canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext;
  private width = 1;
  private height = 1;
  private dpr = 1;
  private rawDpr = 1;

  // Compiled GLSL Programs
  private shadowProg: WebGLProgram;
  private skyProg: WebGLProgram;
  private sceneProg: WebGLProgram;
  private ssaoProg: WebGLProgram;
  private ssaoBlurProg: WebGLProgram;
  private volProg: WebGLProgram;
  private partProg: WebGLProgram;
  private blurProg: WebGLProgram;
  private compProg: WebGLProgram;
  private uLocCache = new WeakMap<WebGLProgram, Map<string, WebGLUniformLocation | null>>();

  // Empty VAO for fullscreen triangle passes (WebGL2 requires a bound VAO)
  private emptyVao: WebGLVertexArrayObject;

  // High-Resolution 2048x2048 Shadow Map resources (drops to 512 on Tier T2)
  private shadowFbo: WebGLFramebuffer;
  private shadowTex: WebGLTexture;
  private shadowSize = 2048;
  private smoothOutdoorShadowSpan = 0;

  // Direct MRT HDR Scene FBO (Color + WorldNormal/Roughness + Hardware Depth) + Half-Res GTAO/SSR + Bloom FBOs
  private useHdrFbo = false;
  private useMsaa = false;
  private hasSceneMrt = false;
  private aoReady = false;
  private fboReady = false;
  private msaaSceneFbo: WebGLFramebuffer | null = null;
  private msaaColorRbo: WebGLRenderbuffer | null = null;
  private msaaDepthRbo: WebGLRenderbuffer | null = null;
  private sceneFbo: WebGLFramebuffer | null = null;
  private sceneColorTex: WebGLTexture | null = null;
  private sceneNormRoughTex: WebGLTexture | null = null;
  private sceneDepthTex: WebGLTexture | null = null;
  private sceneDepthRbo: WebGLRenderbuffer | null = null;
  private aoFboA: WebGLFramebuffer | null = null;
  private aoTexA: WebGLTexture | null = null;
  private aoFboB: WebGLFramebuffer | null = null;
  private aoTexB: WebGLTexture | null = null;
  private bloomFboA: WebGLFramebuffer | null = null;
  private bloomTexA: WebGLTexture | null = null;
  private bloomFboB: WebGLFramebuffer | null = null;
  private bloomTexB: WebGLTexture | null = null;
  private bloomW = 1;
  private bloomH = 1;
  private readonly clearColorVec = new Float32Array([0.03, 0.035, 0.05, 1.0]);
  private readonly clearNormRoughVec = new Float32Array([0.5, 0.5, 1.0, 1.0]);
  private anisoExt: EXT_texture_filter_anisotropic | null = null;
  private maxAniso = 1;

  // Dynamic Signboard Texture
  private signTex: WebGLTexture;
  private signCanvas: HTMLCanvasElement;
  private lastSignKey = '';

  // Geometry GPU Buffers
  private staticGpu: GpuMesh;
  private scrollGpu: GpuMesh;
  private scrollVolGpu: GpuMesh;
  private volGpu: GpuMesh;
  private dynGpu: GpuMesh;
  private crowdInstancer: Lod2CrowdGpuInstancer;
  private sceneSwap = new StagedSceneSwap<BuiltScene3D>();
  private frustumScratch = new Float32Array(24);
  private dynBuilder = new MeshBuilder(16384, 49152);

  // --- Story I1: per-actor character mesh cache (local-space builds + per-actor matrices) ---
  private actorCache = new Map<string, ActorCacheEntry>();
  private gpuPool: GpuMesh[] = [];
  private cacheBuilder = new MeshBuilder(16384, 49152);
  private frameActorDraws: {
    gpu: GpuMesh;
    /** Blend VAO when this actor is mid cross-fade, else null (draw `gpu.vao`). */
    blendVao: WebGLVertexArrayObject | null;
    /** Cross-fade weight handed to the scene shader (0 = settled keyframe). */
    keyLerp: number;
    model: Mat4;
    norm: Float32Array;
    x: number;
    lod: ActorLod;
    lodDither: number;
  }[] = [];
  private frameNo = 0;
  /** Geometry rebuilds already spent this frame (at most one, so spikes never stack). */
  private frameRebuilds = 0;
  private perf = { buildMs: 0, uploadMs: 0, drawMs: 0, frameMs: 0, actors: 0, rebuilds: 0, blends: 0 };
  private perfHistBuild: number[] = [];
  private perfHistDraw: number[] = [];
  private perfHistFrame: number[] = [];
  /** Timestamps of character-mesh rebuilds inside the rolling 1 s budget window. */
  private rebuildBudget = new RebuildBudget(REBUILD_CAP_PER_S);
  private perfChip: HTMLElement | null = null;
  private perfChipAt = 0;
  private perfFrameT0 = 0;

  // RS-101 / RS-102 / RS-105 / RS-119 / W-S1 zero-garbage scratch state
  private tierOverride: string | null = null;
  private tierState = createInitialTierState();
  private passMsScratch: PassTimingsMs = {
    shadow: 0,
    sky: 0,
    scene: 0,
    volumetric: 0,
    particles: 0,
    ssao: 0,
    bloom: 0,
    composite: 0,
  };
  private passMsOut: PassTimingsMs = {
    shadow: 0,
    sky: 0,
    scene: 0,
    volumetric: 0,
    particles: 0,
    ssao: 0,
    bloom: 0,
    composite: 0,
  };
  private perfReportOut: StagePerfReport = {
    buildMs: 0,
    uploadMs: 0,
    drawMs: 0,
    frameMs: 0,
    actors: 0,
    rebuilds: 0,
    rebuildsPerSec: 0,
    blends: 0,
    buildP95Ms: 0,
    frameP95Ms: 0,
    passMs: this.passMsOut,
    drawCalls: 0,
    verts: 0,
    dpr: 1,
    tier: 'T0',
  };
  private camTargetOut: [number, number, number] = [0, 0, 0];
  private camReportOut = {
    mode: 'cinema' as CameraMode,
    az: 0,
    el: 0,
    dist: 0,
    target: this.camTargetOut,
    starFramed: false,
    reduceMotion: false,
  };
  private actorStepScratch: {
    id: number;
    x: number;
    y: number;
    z: number;
    yaw: number;
    seated: boolean;
    sleeping: boolean;
    radius: number;
    isMain: boolean;
    isTreadmill: boolean;
    energyPace: number;
    hasLongHair?: boolean;
    hasHairChain?: boolean;
    hasApron?: boolean;
    hasApronChain?: boolean;
  }[] = [];
  private lPosScratch = new Float32Array(32);
  private lColScratch = new Float32Array(32);
  private contactPosScratch = new Float32Array(48);
  private contactAlphaScratch = new Float32Array(12);
  private lightOrderScratch: number[] = [];
  private lightScoreScratch: number[] = [];
  private tieredCharsScratch: StageCharacterInput[] = [];
  private wetness = 0;
  private wetnessBooted = false;
  private lastWetMinOfDay = -1;
  private snowAccum = 0;
  private snowBooted = false;
  private trafficSim = new StreetTrafficSim();
  private trafficActorsScratch: TrafficActorObstacle[] = [];
  private deliveryFleet: DeliveryFleet | null = null;
  private deliveryFleetKey = '';
  private deliveryVans: VehicleBody[] = [];
  private deliveryActorsScratch: VehicleActor[] = [];
  private combinedCollidersScratch: BoxCollider2D[] = [];
  private carLightsScratch: { pos: Vec3; radius: number; color: Vec3; intensity: number }[] = [];
  private roamConfig: RoamConfig = { enabled: false, path: 'straight-block' };
  private roamScratch: RoamSample = {
    path: 'straight-block',
    t: 0,
    offsetX: 0,
    offsetZ: 0,
    az: 0.08,
    el: 0.22,
    dist: 8.2,
  };
  private roamOffsetX = 0;
  private roamOffsetZ = 0;
  private hasManualRoamOffset = false;
  private streamRecorder: StreamRecorder;
  private chunkRunsScratch: ChunkDrawRun[] = [];
  private pendingGpuUpload: {
    built: BuiltScene3D;
    placeTitle: string;
    bp: VenueBlueprint | null;
    oldGpus: GpuMesh[];
  } | null = null;
  private gpuBytesOut = { static: 0, vol: 0, textures: 0 };
  private readonly signTexBytes = estimateRgbaMipBytes(1536, 512);

  // Particle Buffer (pos3, size1, rgba4, kind1 = 9 floats per particle) + Fixed-Step Physics World
  private partVao: WebGLVertexArrayObject;
  private partVbo: WebGLBuffer;
  private partData = new Float32Array(420 * 9);
  private physics = new StagePhysicsWorld(420);

  // Cached Scene + US-020 / H5 Smooth Scene Cut Exposure Fade
  private scene: BuiltScene3D | null = null;
  private lastSceneKey = '';
  private sceneCutFade = 0;

  // Interactive Camera Orbit State
  private camMode: CameraMode = 'cinema';
  private az = 0.09;
  private el = 0.16;
  private dist = 7.4;
  private targetAz = 0.09;
  private targetEl = 0.16;
  private targetDist = 7.4;
  private camTarget: Vec3 = [0, 1.38, -0.55];
  private userOrbited = false;
  private lastViewProj: Mat4 = mat4Identity();
  private lastInvViewProj: Mat4 = mat4Identity();
  private lastCssW = 1;
  private lastCssH = 1;
  private pickBoxes: PickBox[] = [];

  // Real-World Self-Hosted Photo & RGBD GPU Texture Cache (same-origin /realview/*, <= 64 MB LRU)
  private dummyTex: WebGLTexture;
  private realTexLru = new RealTextureLruCache<WebGLTexture>();
  private activeTexUrlsScratch = new Set<string>();
  private realTexLoading = new Set<string>();
  private logoImgCache = new Map<string, HTMLImageElement>();
  private logoImgLoading = new Set<string>();
  // 12-Layer WebGL2 2D Texture Array (`u_faceArray`, 256x256x12) for De-Lit Biometric UV Skin Maps!
  private faceScratchCanvas: HTMLCanvasElement;
  private faceScratchCtx: CanvasRenderingContext2D | null;
  private faceArrayTex: WebGLTexture;
  private faceLayerCh: number[] = new Array(12).fill(-1);
  private faceLayerReady = false;
  private faceMipDirty = false;
  private faceImgCache = new Map<number, HTMLImageElement>();
  private faceImgLoading = new Set<number>();
  // 8-Layer 1024x1024x8 WebGL2 CC0 Photogrammetry Texture Arrays (`u_pbrDiffArray` unit 6, `u_pbrNorArray` unit 7) + RGBM HDRI (`u_envHdri` unit 8)
  private pbrTexSize = 1024;
  private pbrScratchCanvas: HTMLCanvasElement;
  private pbrScratchCtx: CanvasRenderingContext2D | null;
  private pbrRoughCanvas: HTMLCanvasElement;
  private pbrRoughCtx: CanvasRenderingContext2D | null;
  private pbrDiffArrayTex: WebGLTexture;
  private pbrNorArrayTex: WebGLTexture;
  private pbrDiffMask = 0;
  private pbrNorMask = 0;
  private pbrNorImgs: (HTMLImageElement | null)[] = new Array(8).fill(null);
  private pbrRoughImgs: (HTMLImageElement | null)[] = new Array(8).fill(null);
  private envHdriTex: WebGLTexture | null = null;
  private hasEnvHdri = false;
  private disposed = false;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    // R1 QA hook (dormant by default): `__ragdoll('faint', 110)` in the console starts
    // one scripted ragdoll on that channel. Nothing on the stream triggers one by itself.
    if (typeof window !== 'undefined') {
      (window as unknown as Record<string, unknown>).__ragdoll = (
        kind: RagdollKind,
        channelNumber: number,
      ) => {
        const id = channelNumber > 0 ? channelNumber : 1;
        return this.physics.startRagdoll(id, kind, (Date.now() & 0xffff) + id) !== null;
      };
      const w = window as unknown as Record<string, unknown>;
      w.__ragdollLegacy = (kind: RagdollKind, channelNumber: number) => {
        const id = channelNumber > 0 ? channelNumber : 1;
        return this.physics.startRagdoll(id, kind, (Date.now() & 0xffff) + id) !== null;
      };
      w.__ragdollStateLegacy = (channelNumber: number) => {
        const rig = this.physics.ragdollFor(channelNumber);
        return rig ? { t: rig.t, blend: rig.blend, tilt: ragdollBodyTilt(rig.up, rig.yaw) } : null;
      };
    }
    const search = typeof window !== 'undefined' ? window.location.search : '';
    this.tierOverride = search ? new URLSearchParams(search).get('perf') : null;
    this.tierState = createInitialTierState(this.tierOverride);
    this.shadowSize = TIER_SPECS[this.tierState.tier].shadowSize;
    this.roamConfig = parseRoamConfig(search);
    this.streamRecorder = new StreamRecorder(this.roamConfig);

    const gl = canvas.getContext('webgl2', {
      antialias: true,
      alpha: false,
      depth: true,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: false,
    });
    if (!gl) {
      throw new Error('WebGL2 context unavailable');
    }
    this.gl = gl;
    this.useHdrFbo = Boolean(gl.getExtension('EXT_color_buffer_float'));
    this.anisoExt =
      gl.getExtension('EXT_texture_filter_anisotropic') ||
      gl.getExtension('MOZ_EXT_texture_filter_anisotropic') ||
      gl.getExtension('WEBKIT_EXT_texture_filter_anisotropic');
    if (this.anisoExt) {
      this.maxAniso = Math.min(8, gl.getParameter(this.anisoExt.MAX_TEXTURE_MAX_ANISOTROPY_EXT) || 1);
    }

    // Compile all 9 custom GLSL ES 3.00 shader programs
    this.shadowProg = linkProgram(gl, SHADOW_VS, SHADOW_FS);
    this.skyProg = linkProgram(gl, SKY_VS, SKY_FS);
    this.sceneProg = linkProgram(gl, SCENE_VS, SCENE_FS);
    this.ssaoProg = linkProgram(gl, POST_VS, SSAO_FS);
    this.ssaoBlurProg = linkProgram(gl, POST_VS, SSAO_BLUR_FS);
    this.volProg = linkProgram(gl, VOLUMETRIC_VS, VOLUMETRIC_FS);
    this.partProg = linkProgram(gl, PARTICLE_VS, PARTICLE_FS);
    this.blurProg = linkProgram(gl, POST_VS, BLOOM_BLUR_FS);
    this.compProg = linkProgram(gl, POST_VS, COMPOSITE_FS);

    this.emptyVao = gl.createVertexArray()!;

    // 1x1 fallback neutral texture so real-world texture samplers stay WebGL2-complete before async load
    this.dummyTex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, this.dummyTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([32, 36, 44, 255]));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

    // 12-Layer Biometric De-Lit Canonical UV Skin Texture Array (256x256x12 RGBA8 + 5 mip levels)
    this.faceScratchCanvas = document.createElement('canvas');
    this.faceScratchCanvas.width = 256;
    this.faceScratchCanvas.height = 256;
    this.faceScratchCtx = this.faceScratchCanvas.getContext('2d');
    this.faceArrayTex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.faceArrayTex);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 5, gl.RGBA8, 256, 256, 12);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    // 8-Layer 1024x1024x8 (10 mips on T0/T1, 512x512 9 mips if MAX_TEXTURE_SIZE < 2048 or T2) CC0 Photogrammetry Arrays (Units 6 & 7)
    const maxTexSize = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || 2048;
    this.pbrTexSize = this.tierState.tier === 'T2' || maxTexSize < 2048 ? 512 : 1024;
    const pbrMips = this.pbrTexSize === 1024 ? 10 : 9;
    this.pbrScratchCanvas = document.createElement('canvas');
    this.pbrScratchCanvas.width = this.pbrTexSize;
    this.pbrScratchCanvas.height = this.pbrTexSize;
    this.pbrScratchCtx = this.pbrScratchCanvas.getContext('2d', { willReadFrequently: true });
    this.pbrRoughCanvas = document.createElement('canvas');
    this.pbrRoughCanvas.width = this.pbrTexSize;
    this.pbrRoughCanvas.height = this.pbrTexSize;
    this.pbrRoughCtx = this.pbrRoughCanvas.getContext('2d', { willReadFrequently: true });

    const initPbrArrayTex = (): WebGLTexture => {
      const tex = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, tex);
      gl.texStorage3D(gl.TEXTURE_2D_ARRAY, pbrMips, gl.RGBA8, this.pbrTexSize, this.pbrTexSize, 8);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.REPEAT);
      if (this.anisoExt && this.maxAniso > 1) {
        gl.texParameterf(gl.TEXTURE_2D_ARRAY, this.anisoExt.TEXTURE_MAX_ANISOTROPY_EXT, this.maxAniso);
      }
      return tex;
    };
    this.pbrDiffArrayTex = initPbrArrayTex();
    this.pbrNorArrayTex = initPbrArrayTex();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);

    // High-Resolution Shadow Map FBO (2048x2048 DEPTH_COMPONENT24)
    this.shadowFbo = gl.createFramebuffer()!;
    this.shadowTex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, this.shadowTex);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.DEPTH_COMPONENT24,
      this.shadowSize,
      this.shadowSize,
      0,
      gl.DEPTH_COMPONENT,
      gl.UNSIGNED_INT,
      null,
    );
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadowFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, this.shadowTex, 0);
    gl.drawBuffers([gl.NONE]);
    gl.readBuffer(gl.NONE);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    // Ultra-High-Res Dynamic Brand / Menu / Logo Atlas Texture (1536x512 + Anisotropic Mipmaps)
    this.signTex = gl.createTexture()!;
    this.signCanvas = document.createElement('canvas');
    this.signCanvas.width = 1536;
    this.signCanvas.height = 512;
    this.updateSignTexture('AI Town · Carolinas', false, '#d8ff3e', null);

    // Static & Dynamic Mesh VAOs + GPU Instanced LOD2 Crowd Prototypes
    this.staticGpu = createGpuMesh(gl, false);
    this.scrollGpu = createGpuMesh(gl, false);
    this.scrollVolGpu = createGpuMesh(gl, false);
    this.volGpu = createGpuMesh(gl, false);
    this.dynGpu = createGpuMesh(gl, true);
    this.crowdInstancer = new Lod2CrowdGpuInstancer(gl);

    // Story I1 + RS-101/RS-102 + W-S2: ?perf=1|tier* or ?roam=1 shows live HUD telemetry.
    const showPerfHud =
      typeof document !== 'undefined' &&
      (Boolean(this.tierOverride) || this.roamConfig.enabled);
    if (showPerfHud) {
      const chip = document.createElement('div');
      chip.style.cssText =
        'position:fixed;left:10px;bottom:10px;z-index:2000;pointer-events:none;' +
        'font:11px/1.45 ui-monospace,Menlo,monospace;color:#d8ff3e;background:rgba(8,10,12,0.82);' +
        'border:1px solid rgba(216,255,62,0.35);border-radius:6px;padding:6px 9px;white-space:pre;';
      document.body.appendChild(chip);
      this.perfChip = chip;
    }

    // Kick off async preload of all 8 self-hosted CC0 Poly Haven photogrammetry layers + real /world/hdri/env.hdr IBL.
    this.preloadPbrArrays();
    this.preloadEnvHdri();

    // Particle VAO/VBO
    this.partVao = gl.createVertexArray()!;
    this.partVbo = gl.createBuffer()!;
    gl.bindVertexArray(this.partVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.partVbo);
    const pStride = 9 * 4;
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, pStride, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 1, gl.FLOAT, false, pStride, 12);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, pStride, 16);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 1, gl.FLOAT, false, pStride, 32);
    gl.bindVertexArray(null);
  }

  resize(cssWidth: number, cssHeight: number, dpr: number): void {
    this.lastCssW = Math.max(1, cssWidth);
    this.lastCssH = Math.max(1, cssHeight);
    this.rawDpr = Math.max(0.5, dpr);
    this.applyEffectiveViewport();
  }

  private applyEffectiveViewport(): void {
    const maxDpr = TIER_SPECS[this.tierState.tier].maxDpr;
    const effDpr = Math.min(this.rawDpr, maxDpr);
    const w = Math.max(2, Math.round(this.lastCssW * effDpr));
    const h = Math.max(2, Math.round(this.lastCssH * effDpr));
    this.dpr = effDpr;
    if (this.canvas.width !== w) this.canvas.width = w;
    if (this.canvas.height !== h) this.canvas.height = h;
    if (w === this.width && h === this.height && this.fboReady) return;
    this.width = w;
    this.height = h;
    this.rebuildPostFbos();
  }

  private ensureShadowMapSize(targetSize: number): void {
    if (this.shadowSize === targetSize) return;
    this.shadowSize = targetSize;
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.shadowTex);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.DEPTH_COMPONENT24,
      targetSize,
      targetSize,
      0,
      gl.DEPTH_COMPONENT,
      gl.UNSIGNED_INT,
      null,
    );
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  private uLoc(prog: WebGLProgram, name: string): WebGLUniformLocation | null {
    let map = this.uLocCache.get(prog);
    if (!map) {
      map = new Map();
      this.uLocCache.set(prog, map);
    }
    if (map.has(name)) return map.get(name) ?? null;
    const loc = this.gl.getUniformLocation(prog, name);
    map.set(name, loc);
    return loc;
  }

  private rebuildPostFbos(): void {
    const gl = this.gl;
    const destroy = () => {
      if (this.msaaSceneFbo) gl.deleteFramebuffer(this.msaaSceneFbo);
      if (this.msaaColorRbo) gl.deleteRenderbuffer(this.msaaColorRbo);
      if (this.msaaDepthRbo) gl.deleteRenderbuffer(this.msaaDepthRbo);
      if (this.sceneFbo) gl.deleteFramebuffer(this.sceneFbo);
      if (this.sceneColorTex) gl.deleteTexture(this.sceneColorTex);
      if (this.sceneNormRoughTex) gl.deleteTexture(this.sceneNormRoughTex);
      if (this.sceneDepthTex) gl.deleteTexture(this.sceneDepthTex);
      if (this.sceneDepthRbo) gl.deleteRenderbuffer(this.sceneDepthRbo);
      if (this.aoFboA) gl.deleteFramebuffer(this.aoFboA);
      if (this.aoTexA) gl.deleteTexture(this.aoTexA);
      if (this.aoFboB) gl.deleteFramebuffer(this.aoFboB);
      if (this.aoTexB) gl.deleteTexture(this.aoTexB);
      if (this.bloomFboA) gl.deleteFramebuffer(this.bloomFboA);
      if (this.bloomTexA) gl.deleteTexture(this.bloomTexA);
      if (this.bloomFboB) gl.deleteFramebuffer(this.bloomFboB);
      if (this.bloomTexB) gl.deleteTexture(this.bloomTexB);
      this.msaaSceneFbo = null;
      this.msaaColorRbo = null;
      this.msaaDepthRbo = null;
      this.sceneFbo = null;
      this.sceneColorTex = null;
      this.sceneNormRoughTex = null;
      this.sceneDepthTex = null;
      this.sceneDepthRbo = null;
      this.aoFboA = null;
      this.aoTexA = null;
      this.aoFboB = null;
      this.aoTexB = null;
      this.bloomFboA = null;
      this.bloomTexA = null;
      this.bloomFboB = null;
      this.bloomTexB = null;
      this.useMsaa = false;
      this.hasSceneMrt = false;
      this.aoReady = false;
    };
    destroy();

    const makeColorTex = (w: number, h: number, hdr: boolean, nearest = false): WebGLTexture => {
      const tex = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        hdr ? gl.RGBA16F : gl.RGBA8,
        w,
        h,
        0,
        gl.RGBA,
        hdr ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE,
        null,
      );
      const flt = nearest ? gl.NEAREST : gl.LINEAR;
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, flt);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, flt);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return tex;
    };

    const makeDepthTex = (w: number, h: number): WebGLTexture => {
      const tex = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT24, w, h, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return tex;
    };

    const tryInit = (hdr: boolean): boolean => {
      this.sceneFbo = gl.createFramebuffer()!;
      this.sceneColorTex = makeColorTex(this.width, this.height, hdr);
      this.sceneNormRoughTex = makeColorTex(this.width, this.height, false, true);
      this.sceneDepthTex = makeDepthTex(this.width, this.height);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.sceneFbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.sceneColorTex, 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, this.sceneNormRoughTex, 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, this.sceneDepthTex, 0);
      let okScene = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
      let hasDepthTex = okScene;
      this.hasSceneMrt = okScene;

      if (!okScene) {
        // Fallback if MRT or DEPTH_COMPONENT24 texture attachment is unsupported on legacy driver
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, null, 0);
        gl.deleteTexture(this.sceneNormRoughTex);
        this.sceneNormRoughTex = null;
        this.hasSceneMrt = false;
        gl.deleteTexture(this.sceneDepthTex);
        this.sceneDepthTex = null;
        this.sceneDepthRbo = gl.createRenderbuffer()!;
        gl.bindRenderbuffer(gl.RENDERBUFFER, this.sceneDepthRbo);
        gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, this.width, this.height);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, this.sceneDepthRbo);
        okScene = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
        hasDepthTex = false;
      }

      // Render directly into sceneFbo when hardware depth + MRT are active (avoids ANGLE/Metal multisample depth blit failure!)
      this.useMsaa = false;
      const maxSamples = Math.min(4, Number(gl.getParameter(gl.MAX_SAMPLES)) || 0);
      if (okScene && !hasDepthTex && maxSamples >= 2) {
        this.msaaSceneFbo = gl.createFramebuffer()!;
        this.msaaColorRbo = gl.createRenderbuffer()!;
        this.msaaDepthRbo = gl.createRenderbuffer()!;
        gl.bindRenderbuffer(gl.RENDERBUFFER, this.msaaColorRbo);
        gl.renderbufferStorageMultisample(gl.RENDERBUFFER, maxSamples, hdr ? gl.RGBA16F : gl.RGBA8, this.width, this.height);
        gl.bindRenderbuffer(gl.RENDERBUFFER, this.msaaDepthRbo);
        gl.renderbufferStorageMultisample(gl.RENDERBUFFER, maxSamples, gl.DEPTH_COMPONENT24, this.width, this.height);
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.msaaSceneFbo);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, this.msaaColorRbo);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, this.msaaDepthRbo);
        if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE) {
          this.useMsaa = true;
        } else {
          gl.deleteFramebuffer(this.msaaSceneFbo);
          gl.deleteRenderbuffer(this.msaaColorRbo);
          gl.deleteRenderbuffer(this.msaaDepthRbo);
          this.msaaSceneFbo = null;
          this.msaaColorRbo = null;
          this.msaaDepthRbo = null;
          this.useMsaa = false;
        }
      }

      this.bloomW = Math.max(2, this.width >> 1);
      this.bloomH = Math.max(2, this.height >> 1);
      this.bloomFboA = gl.createFramebuffer()!;
      this.bloomTexA = makeColorTex(this.bloomW, this.bloomH, hdr);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.bloomFboA);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.bloomTexA, 0);
      const okA = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;

      this.bloomFboB = gl.createFramebuffer()!;
      this.bloomTexB = makeColorTex(this.bloomW, this.bloomH, hdr);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.bloomFboB);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.bloomTexB, 0);
      const okB = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;

      // Half-res Combined SSR (.rgb) + Dual-Scale GTAO (.a) Ping-Pong FBOs (RGBA16F when hdr, fallback RGBA8)
      if (hasDepthTex) {
        const initAoPair = (aoHdr: boolean): boolean => {
          if (this.aoFboA) gl.deleteFramebuffer(this.aoFboA);
          if (this.aoTexA) gl.deleteTexture(this.aoTexA);
          if (this.aoFboB) gl.deleteFramebuffer(this.aoFboB);
          if (this.aoTexB) gl.deleteTexture(this.aoTexB);
          this.aoFboA = gl.createFramebuffer()!;
          this.aoTexA = makeColorTex(this.bloomW, this.bloomH, aoHdr);
          gl.bindFramebuffer(gl.FRAMEBUFFER, this.aoFboA);
          gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.aoTexA, 0);
          const okAoA = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;

          this.aoFboB = gl.createFramebuffer()!;
          this.aoTexB = makeColorTex(this.bloomW, this.bloomH, aoHdr);
          gl.bindFramebuffer(gl.FRAMEBUFFER, this.aoFboB);
          gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.aoTexB, 0);
          const okAoB = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
          return okAoA && okAoB;
        };
        this.aoReady = (hdr && initAoPair(true)) || initAoPair(false);
      }

      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return okScene && okA && okB;
    };

    if (this.useHdrFbo && tryInit(true)) {
      this.fboReady = true;
    } else {
      destroy();
      this.useHdrFbo = false;
      if (tryInit(false)) {
        this.fboReady = true;
      } else {
        destroy();
        this.fboReady = false;
      }
    }
  }

  private getLogoImage(logoPath?: string | null): HTMLImageElement | null {
    if (!logoPath || typeof Image === 'undefined') return null;
    const hit = this.logoImgCache.get(logoPath);
    if (hit) return hit;
    if (this.logoImgLoading.has(logoPath)) return null;
    this.logoImgLoading.add(logoPath);
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      this.logoImgLoading.delete(logoPath);
      if (!this.disposed) {
        this.logoImgCache.set(logoPath, img);
        this.lastSignKey = ''; // Trigger Brand/Menu/Logo Atlas re-render with real logo!
      }
    };
    img.onerror = () => {
      this.logoImgLoading.delete(logoPath);
    };
    img.src = logoPath;
    return null;
  }

  private updateSignTexture(
    title: string,
    isNeon: boolean,
    accent: string,
    bp: VenueBlueprint | null,
  ): void {
    const logoImg = this.getLogoImage(bp?.brand.logoPath);
    const key = `${title}|${isNeon ? 1 : 0}|${accent}|${bp?.key ?? ''}|${logoImg ? 1 : 0}`;
    if (key === this.lastSignKey) return;
    this.lastSignKey = key;

    const c = this.signCanvas;
    const ctx = c.getContext('2d');
    if (!ctx) return;

    const w = c.width; // 1536
    const h = c.height; // 512
    const topH = 256;
    ctx.clearRect(0, 0, w, h);

    const fontMood = bp?.brand.wordmarkFont ?? 'sans';
    const fontFamily =
      fontMood === 'serif'
        ? 'Georgia, "Times New Roman", serif'
        : fontMood === 'slab'
          ? 'Rockwell, Georgia, serif'
          : fontMood === 'script'
            ? '"Snell Roundhand", Georgia, cursive, serif'
            : fontMood === 'mono'
              ? 'ui-monospace, SFMono-Regular, Menlo, monospace'
              : 'system-ui, -apple-system, BlinkMacSystemFont, sans-serif';

    // ==================== ZONE 1 (y: 0..256): ARCHITECTURAL BRAND SIGNBOARD ====================
    const bg = ctx.createLinearGradient(0, 0, 0, topH);
    bg.addColorStop(0, isNeon ? '#26102c' : '#131920');
    bg.addColorStop(1, isNeon ? '#14091a' : '#0a0d12');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, topH);

    ctx.strokeStyle = accent;
    ctx.lineWidth = 7;
    ctx.strokeRect(12, 12, w - 24, topH - 24);
    ctx.strokeStyle = 'rgba(255,255,255,0.18)';
    ctx.lineWidth = 2;
    ctx.strokeRect(24, 24, w - 48, topH - 48);

    let textStartX = 64;
    if (logoImg && logoImg.naturalWidth > 0) {
      const boxW = 240;
      const boxH = 176;
      const scale = Math.min(boxW / logoImg.naturalWidth, boxH / Math.max(1, logoImg.naturalHeight));
      const dw = logoImg.naturalWidth * scale;
      const dh = logoImg.naturalHeight * scale;
      ctx.save();
      ctx.beginPath();
      ctx.roundRect(44, 40, boxW, boxH, 18);
      ctx.fillStyle = 'rgba(255,255,255,0.06)';
      ctx.fill();
      ctx.clip();
      ctx.drawImage(logoImg, 44 + (boxW - dw) * 0.5, 40 + (boxH - dh) * 0.5, dw, dh);
      ctx.restore();
      textStartX = 308;
    }

    const clean = (bp?.name || title).slice(0, 32);
    const availW = w - textStartX - 64;
    let fontSize = 92;
    ctx.font = `700 ${fontSize}px ${fontFamily}`;
    while (ctx.measureText(clean).width > availW && fontSize > 42) {
      fontSize -= 5;
      ctx.font = `700 ${fontSize}px ${fontFamily}`;
    }
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.shadowColor = accent;
    ctx.shadowBlur = isNeon ? 26 : 12;
    ctx.fillStyle = isNeon ? '#ffd6f6' : '#f7f4ea';
    ctx.fillText(clean, textStartX + availW * 0.5, bp?.city ? 114 : 130);
    ctx.shadowBlur = 0;

    if (bp?.city) {
      ctx.font = '600 24px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.fillStyle = accent;
      const sub = `${bp.city.toUpperCase()}, ${bp.state.toUpperCase()}${bp.brand.rating ? `  ·  ★ ${bp.brand.rating.toFixed(1)}` : ''}`;
      ctx.fillText(sub, textStartX + availW * 0.5, 198);
    }

    // ==================== ZONE 2 (x: 0..998, y: 256..512): SIGNATURE MENU BOARD ====================
    const menuW = 998;
    const mBg = ctx.createLinearGradient(0, topH, 0, h);
    mBg.addColorStop(0, '#161b20');
    mBg.addColorStop(1, '#0e1216');
    ctx.fillStyle = mBg;
    ctx.fillRect(0, topH, menuW, 256);

    ctx.strokeStyle = accent;
    ctx.lineWidth = 4;
    ctx.strokeRect(14, topH + 14, menuW - 28, 228);

    ctx.textAlign = 'center';
    ctx.font = `700 26px ${fontFamily}`;
    ctx.fillStyle = accent;
    ctx.fillText(`${clean.toUpperCase().slice(0, 24)} · MENU & FAVORITES`, menuW * 0.5, topH + 46);

    ctx.strokeStyle = 'rgba(255,255,255,0.16)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(46, topH + 68);
    ctx.lineTo(menuW - 46, topH + 68);
    ctx.stroke();

    const items = bp?.brand.signatureItems?.length
      ? bp.brand.signatureItems.slice(0, 4)
      : ['House Pour Over · $4.50', 'Artisan Sourdough Toast · $8.00', 'Seasonal Carolinas Plate · $15.00', 'Local Cold Brew · $5.25'];

    ctx.font = '600 24px system-ui, -apple-system, sans-serif';
    for (let idx = 0; idx < items.length; idx++) {
      const raw = items[idx];
      const parts = raw.split('·').map((s) => s.trim());
      const label = parts[0] || raw;
      const price = parts[1] || '';
      const ry = topH + 98 + idx * 38;

      ctx.textAlign = 'left';
      ctx.fillStyle = '#f2efe6';
      ctx.fillText(label.slice(0, 36), 44, ry);

      if (price) {
        ctx.textAlign = 'right';
        ctx.fillStyle = accent;
        ctx.fillText(price, menuW - 44, ry);
      }
    }

    // ==================== ZONE 3 (x: 998..1536, y: 256..512): ALPHA-MASKED LOGO DECAL ====================
    const decX = 998;
    const decW = w - decX; // 538
    ctx.clearRect(decX, topH, decW, 256);

    if (logoImg && logoImg.naturalWidth > 0) {
      const padX = 34;
      const padY = 22;
      const maxW = decW - padX * 2;
      const maxH = 256 - padY * 2;
      const sc = Math.min(maxW / logoImg.naturalWidth, maxH / Math.max(1, logoImg.naturalHeight));
      const dw = logoImg.naturalWidth * sc;
      const dh = logoImg.naturalHeight * sc;
      const dx = decX + (decW - dw) * 0.5;
      const dy = topH + (256 - dh) * 0.5;
      ctx.save();
      ctx.beginPath();
      ctx.roundRect(dx, dy, dw, dh, 22);
      ctx.clip();
      ctx.drawImage(logoImg, dx, dy, dw, dh);
      ctx.restore();
    } else {
      // Die-cut circular architectural brand crest when external image hasn't arrived yet
      const cx = decX + decW * 0.5;
      const cy = topH + 128;
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, 92, 0, Math.PI * 2);
      ctx.fillStyle = '#141920';
      ctx.fill();
      ctx.lineWidth = 6;
      ctx.strokeStyle = accent;
      ctx.stroke();

      const initials = clean
        .split(/\s+/)
        .filter((p) => p && p.toLowerCase() !== 'the')
        .slice(0, 2)
        .map((p) => p[0]?.toUpperCase() ?? '')
        .join('') || 'NC';
      ctx.font = `800 66px ${fontFamily}`;
      ctx.fillStyle = '#f6f3ea';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(initials, cx, cy + 3);
      ctx.restore();
    }

    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.signTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, c);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    if (this.anisoExt && this.maxAniso > 1) {
      gl.texParameterf(gl.TEXTURE_2D, this.anisoExt.TEXTURE_MAX_ANISOTROPY_EXT, this.maxAniso);
    }
  }

  // ---------- Interactive Orbit / Zoom / Camera Presets ----------

  orbitBy(deltaX: number, deltaY: number): void {
    const cam = this.scene?.defaultCam;
    this.userOrbited = true;
    this.targetAz = clamp(this.targetAz - deltaX * 0.0055, cam?.minAz ?? -0.65, cam?.maxAz ?? 0.65);
    this.targetEl = clamp(this.targetEl + deltaY * 0.0042, cam?.minEl ?? 0.04, cam?.maxEl ?? 0.60);
  }

  zoomBy(deltaY: number): void {
    const cam = this.scene?.defaultCam;
    if (!this.userOrbited) {
      this.targetDist = this.dist;
      this.targetAz = this.az;
      this.targetEl = this.el;
    }
    this.userOrbited = true;
    const minDist = Math.min(cam?.minDist ?? 2.0, 2.0);
    const maxDist = Math.max(cam?.maxDist ?? 16.0, 16.0);
    this.targetDist = clamp(this.targetDist + deltaY * 0.0045, minDist, maxDist);
  }

  setCameraMode(mode: CameraMode = 'cinema'): void {
    this.camMode = mode;
    this.userOrbited = false;
    const base = this.scene?.defaultCam;
    if (!base) return;
    if (mode === 'cinema') {
      this.targetAz = base.azimuth;
      // H6: keep indoor lens above furniture height while preserving low Steadicam horizon framing outdoors!
      this.targetEl = this.scene?.isOutdoor ? base.elevation : Math.max(base.elevation, 0.25);
      this.targetDist = base.distance;
    } else if (mode === 'diorama') {
      this.targetAz = 0.36;
      this.targetEl = Math.min(base.maxEl, 0.44);
      this.targetDist = Math.min(base.maxDist, base.distance + 1.4);
    } else if (mode === 'close') {
      this.targetAz = -0.14;
      this.targetEl = 0.09;
      this.targetDist = Math.max(2.65, base.distance - 4.45);
    }
  }

  resetCamera(): void {
    this.roamOffsetX = 0;
    this.roamOffsetZ = 0;
    this.hasManualRoamOffset = false;
    this.setCameraMode('cinema');
  }

  /**
   * W-S13: Set viewer walk offset `(dx, dz)` relative to the scene's default camera target,
   * clamped cleanly against `sc.colliders` and `sc.roomBounds`.
   */
  setRoamTargetOffset(dx: number, dz: number): void {
    if (!Number.isFinite(dx) || !Number.isFinite(dz)) return;
    this.hasManualRoamOffset = true;
    const sc = this.scene;
    if (!sc) {
      this.roamOffsetX = dx;
      this.roamOffsetZ = dz;
      return;
    }
    const bt = sc.defaultCam.target;
    const [cx, cz] = clampRoamPosition(bt[0] + dx, bt[2] + dz, sc.colliders, sc.roomBounds);
    this.roamOffsetX = cx - bt[0];
    this.roamOffsetZ = cz - bt[2];
  }

  /** W-S13: Read current collider-clamped viewer walk offset `[dx, dz]`. */
  getRoamTargetOffset(): [number, number] {
    return [this.roamOffsetX, this.roamOffsetZ];
  }

  getCameraAzimuth(): number {
    return this.az;
  }

  panBy(screenDx: number, screenDy: number): void {
    this.userOrbited = true;
    const { worldDx, worldDz } = computeFreeCameraGroundPan(
      screenDx,
      screenDy,
      this.az,
      this.targetDist,
      44,
      Math.max(1, this.lastCssH),
    );
    this.setRoamTargetOffset(this.roamOffsetX + worldDx, this.roamOffsetZ + worldDz);
  }

  raycastNpc(cssX: number, cssY: number): { ch: number; name: string } | null {
    if (!this.pickBoxes.length) return null;
    const { origin, dir } = screenPointToRay(cssX, cssY, this.lastCssW, this.lastCssH, this.lastInvViewProj);
    let bestT = Infinity;
    let hit: PickBox | null = null;
    for (const box of this.pickBoxes) {
      const t = rayIntersectAABB(origin, dir, box.minB, box.maxB);
      if (t !== null && t < bestT) {
        bestT = t;
        hit = box;
      }
    }
    return hit ? { ch: hit.ch, name: hit.name } : null;
  }

  // ---------- Main Per-Frame Render Loop ----------

  renderFrame(input: StageFrameInput): ProjectedOverlayItem[] {
    const gl = this.gl;
    const frameT0 = nowMs();
    const isOutdoorPreview = input.kind === 'street' || input.kind === 'park' || input.kind === 'attraction';
    const sky = computeSkyState(
      input.minOfDay,
      input.isRaining,
      isOutdoorPreview,
      seasonForHub(input.hubSlug),
    );
    const bp = input.realLoc?.blueprint ?? null;
    const snowing = isOutdoorPreview && isSnowingWeather(input.tempF, input.weatherCode);

    // RS-103 (J3): smooth night-lamp curve [0..1] over sky.daylight 0.68 -> 0.28 (zero geometry pop!).
    const nightT = clamp((0.68 - sky.daylight) / (0.68 - 0.28), 0, 1);
    const nightLamps = nightT * nightT * (3 - 2 * nightT);

    // RS-119 (M4) + RS-109 (M1): stateful surface wetness & winter snow accumulation [0..1].
    if (!this.wetnessBooted) {
      this.wetnessBooted = true;
      if (input.isRaining) this.wetness = 0.65;
    }
    if (!this.snowBooted) {
      this.snowBooted = true;
      if (snowing) this.snowAccum = 0.35;
    }
    const simMinDelta =
      this.lastWetMinOfDay >= 0 ? (input.minOfDay - this.lastWetMinOfDay + 1440) % 1440 : 0;
    this.lastWetMinOfDay = input.minOfDay;
    const wetElapsedMin = simMinDelta > 1.5 && simMinDelta <= 120 ? simMinDelta : input.dt / 60;
    this.wetness = clamp(this.wetness + wetElapsedMin * (input.isRaining ? 0.08 : -0.04), 0, 1);
    this.snowAccum = clamp(this.snowAccum + wetElapsedMin * (snowing ? 0.01 : -0.02), 0, 1);

    // RS-102 (J2): enforce current quality tier viewport DPR & shadow map resolution.
    const tierSpec = TIER_SPECS[this.tierState.tier];
    this.applyEffectiveViewport();
    this.ensureShadowMapSize(tierSpec.shadowSize);

    // EN2: Circadian & venue-hours curtain state (always 'open' outdoors so street scenes never rebuild on dawn/dusk!).
    let mainSleeping = false;
    let mainBedPrep = false;
    for (let i = 0; i < input.characters.length; i++) {
      const c = input.characters[i];
      if (c.isMain) {
        const moodL = (c.vitalsMood ?? '').toLowerCase();
        mainSleeping = c.pose === 'sleep' || moodL === 'asleep';
        mainBedPrep =
          c.pose === 'get_ready_bed' ||
          c.pose === 'read_in_bed' ||
          moodL === 'sleepy' ||
          moodL === 'drowsy';
        break;
      }
    }
    const curtainState = curtainStateFor({
      kind: input.kind,
      residentIdx: input.residentIdx,
      minOfDay: input.minOfDay,
      sleeping: mainSleeping,
      bedtimePrep: mainBedPrep,
    });

    // RS-103 (J3): dayBucket removed from sceneKey so dawn/dusk transitions NEVER rebuild static geometry!
    // All 1,620 residents receive their own unique home scene key (`input.residentIdx`).
    const realKey = input.realLoc
      ? `${input.realLoc.place?.id || input.realLoc.hub.slug}|${bp?.key ?? ''}|${input.realLoc.neighborBuildings.length}`
      : '0';
    const sceneKey = `${input.kind}|${input.hubSlug}|${input.residentIdx}|${input.isRaining ? 1 : 0}|${curtainState}|${realKey}`;
    if (this.sceneCutFade > 0) {
      this.sceneCutFade = input.reduceMotion
        ? 0
        : Math.max(0, this.sceneCutFade - Math.max(0, input.dt) / 0.32);
    }
    // RS-121 / J4: Flush Frame N+1 deferred secondary GPU uploads + old-VBO disposal
    if (this.pendingGpuUpload && sceneKey === this.lastSceneKey && this.scene) {
      const pending = this.pendingGpuUpload;
      this.pendingGpuUpload = null;
      const pBuilt = pending.built;
      uploadGpuMesh(gl, this.volGpu, pBuilt.volumetricMesh, false);
      if (pBuilt.scrollMesh) {
        if (pBuilt.isOutdoor) {
          const sp = partitionMeshChunks(pBuilt.scrollMesh, 2048);
          uploadGpuMesh(gl, this.scrollGpu, sp.mesh, false, sp.chunks);
        } else {
          uploadGpuMesh(gl, this.scrollGpu, pBuilt.scrollMesh, false);
        }
      } else {
        this.scrollGpu.indexCount = 0;
        this.scrollGpu.byteSize = 0;
        this.scrollGpu.chunks = undefined;
      }
      if (pBuilt.scrollVolumetricMesh) {
        uploadGpuMesh(gl, this.scrollVolGpu, pBuilt.scrollVolumetricMesh, false);
      } else {
        this.scrollVolGpu.indexCount = 0;
        this.scrollVolGpu.byteSize = 0;
      }
      this.updateSignTexture(pending.placeTitle, pBuilt.signIsNeon, pBuilt.signAccent, pending.bp);
      for (let i = 0; i < pending.oldGpus.length; i++) {
        deleteGpuMesh(gl, pending.oldGpus[i]);
      }
    }

    let sceneRebuilt = false;
    const commitBuiltScene = (built: BuiltScene3D, deferSecondary: boolean) => {
      this.scene = built;
      this.smoothOutdoorShadowSpan = 0;
      if (input.isRaining && this.wetness < 0.65) {
        this.wetness = 0.65;
      }
      this.physics.resetScene();
      this.trafficSim.reset();
      this.deliveryFleet = null;
      this.deliveryFleetKey = '';
      this.deliveryVans.length = 0;
      this.clearActorCache();
      const staticPart = built.isOutdoor ? partitionMeshChunks(built.staticMesh, 2048) : null;
      if (deferSecondary) {
        const oldGpus = [this.staticGpu, this.volGpu, this.scrollGpu, this.scrollVolGpu];
        this.staticGpu = createGpuMesh(gl, false);
        this.volGpu = createGpuMesh(gl, false);
        this.scrollGpu = createGpuMesh(gl, false);
        this.scrollVolGpu = createGpuMesh(gl, false);
        if (staticPart) {
          uploadGpuMesh(gl, this.staticGpu, staticPart.mesh, false, staticPart.chunks);
        } else {
          uploadGpuMesh(gl, this.staticGpu, built.staticMesh, false);
        }
        this.pendingGpuUpload = {
          built,
          placeTitle: input.placeTitle,
          bp,
          oldGpus,
        };
      } else {
        if (staticPart) {
          uploadGpuMesh(gl, this.staticGpu, staticPart.mesh, false, staticPart.chunks);
        } else {
          uploadGpuMesh(gl, this.staticGpu, built.staticMesh, false);
        }
        uploadGpuMesh(gl, this.volGpu, built.volumetricMesh, false);
        if (built.scrollMesh) {
          if (built.isOutdoor) {
            const sp = partitionMeshChunks(built.scrollMesh, 2048);
            uploadGpuMesh(gl, this.scrollGpu, sp.mesh, false, sp.chunks);
          } else {
            uploadGpuMesh(gl, this.scrollGpu, built.scrollMesh, false);
          }
        } else {
          this.scrollGpu.indexCount = 0;
          this.scrollGpu.byteSize = 0;
          this.scrollGpu.chunks = undefined;
        }
        if (built.scrollVolumetricMesh) {
          uploadGpuMesh(gl, this.scrollVolGpu, built.scrollVolumetricMesh, false);
        } else {
          this.scrollVolGpu.indexCount = 0;
          this.scrollVolGpu.byteSize = 0;
        }
      }
      if (!this.userOrbited) {
        this.setCameraMode(this.camMode);
        this.az = this.targetAz;
        this.el = this.targetEl;
        this.dist = this.targetDist;
        this.camTarget = [built.defaultCam.target[0], built.defaultCam.target[1], built.defaultCam.target[2]];
        this.physics.resetCameraSpring();
      }
    };

    const deferredScene = this.sceneSwap.pollCommit();
    if (deferredScene) {
      sceneRebuilt = true;
      commitBuiltScene(deferredScene, false);
    }

    if (sceneKey !== this.lastSceneKey || !this.scene) {
      if (this.pendingGpuUpload) {
        for (let i = 0; i < this.pendingGpuUpload.oldGpus.length; i++) {
          deleteGpuMesh(gl, this.pendingGpuUpload.oldGpus[i]);
        }
        this.pendingGpuUpload = null;
      }
      this.sceneSwap.clear();
      const hadExistingScene = this.scene !== null;
      if (!input.reduceMotion && this.frameNo > 2) {
        this.sceneCutFade = 1.0;
      }
      this.lastSceneKey = sceneKey;
      const buildSceneT0 = nowMs();
      const built = buildScene3D({
        kind: input.kind,
        hubSlug: input.hubSlug,
        residentIdx: input.residentIdx,
        daylight: sky.daylight,
        isRaining: input.isRaining,
        realLoc: input.realLoc,
        minOfDay: input.minOfDay,
        curtainState,
      });
      const sceneBuildMs = nowMs() - buildSceneT0;
      sceneRebuilt = true;
      commitBuiltScene(built, shouldDeferSecondarySceneUpload(hadExistingScene, sceneBuildMs));
    }

    const sc = this.scene!;
    if (!this.pendingGpuUpload) {
      this.updateSignTexture(input.placeTitle, sc.signIsNeon, sc.signAccent, bp);
    }

    // RS-102 (J2): cap active actor inputs to BUDGET.crowdByTier[tier] (preserving main + direct neighbors first).
    const tieredChars = this.tieredCharsScratch;
    tieredChars.length = 0;
    const maxNonMain = Math.max(1, tierSpec.maxCrowd - 1);
    let nonMainKept = 0;
    for (let i = 0; i < input.characters.length; i++) {
      const c = input.characters[i];
      if (!c.isMain && !c.incidental && nonMainKept < maxNonMain) {
        tieredChars.push(c);
        nonMainKept++;
      }
    }
    for (let i = 0; i < input.characters.length; i++) {
      const c = input.characters[i];
      if (!c.isMain && c.incidental && nonMainKept < maxNonMain) {
        tieredChars.push(c);
        nonMainKept++;
      }
    }
    for (let i = 0; i < input.characters.length; i++) {
      const c = input.characters[i];
      if (c.isMain) tieredChars.push(c);
    }

    // Resolve autonomous character positions first so Close camera smoothly frames the star resident!
    const actors = resolveSceneActors(
      {
        scene: sc,
        placeTitle: input.placeTitle,
        minOfDay: input.minOfDay,
        t: input.t,
        reduceMotion: input.reduceMotion,
        crowdAllowed: input.crowdAllowed,
        isRaining: input.isRaining,
        crowdBudget: tierSpec.maxCrowd,
      },
      tieredChars,
    );

    // RS-117 (O3) + RS-124 (O4): Step street traffic (parked curb cars + cruising lane cars with 3.5m braking)
    // and merge vehicle colliders into activeColliders before stepping actor physics!
    let streetCars: StreetCar[] | null = null;
    let streetAnchorX = 0;
    let carHeadlights = false;
    this.deliveryVans.length = 0;
    let activeColliders: BoxCollider2D[] = sc.colliders;
    const carLights = this.carLightsScratch;
    carLights.length = 0;
    if (sc.kind === 'street') {
      const tActors = this.trafficActorsScratch;
      tActors.length = actors.length;
      for (let i = 0; i < actors.length; i++) {
        const a = actors[i];
        const prevObs = tActors[i];
        if (prevObs) {
          prevObs.x = a.x;
          prevObs.z = a.z;
          prevObs.radius = a.capsuleRadius;
        } else {
          tActors[i] = { x: a.x, z: a.z, radius: a.capsuleRadius };
        }
      }
      carHeadlights = nightLamps > 0.25 || input.isRaining;
      streetCars = this.trafficSim.step({
        t: input.t,
        dt: input.reduceMotion ? 0 : input.isRaining ? input.dt * 0.8 : input.dt,
        anchorX: this.camTarget[0],
        seed: bp?.key || input.hubSlug,
        actors: tActors,
        headlightsOn: carHeadlights,
        wetness: this.wetness,
        snowAccum: this.snowAccum,
      });
      // Q1: delivery runs on the authored lane, kept in block-local metres and shifted to the
      // camera anchor here so a van keeps its dock as the street scrolls.
      streetAnchorX = this.camTarget[0];
      if (sc.street && sc.street.lanes.length > 0) {
        const spec = sc.street.lanes[0];
        const key = `${spec.id}:${spec.docks.join(',')}`;
        if (!this.deliveryFleet || this.deliveryFleetKey !== key) {
          this.deliveryFleet = new DeliveryFleet({
            lane: buildStreetLane(spec),
            docks: spec.docks.map((x) => dockArcLength(spec, x)),
            seed: hashSeed(spec.id),
          });
          this.deliveryFleetKey = key;
        }
        if (!input.reduceMotion) {
          const localActors = this.deliveryActorsScratch;
          localActors.length = tActors.length;
          for (let i = 0; i < tActors.length; i++) {
            const a = tActors[i];
            const prev = localActors[i];
            if (prev) {
              prev.x = a.x - streetAnchorX;
              prev.z = a.z;
              prev.radius = a.radius;
            } else {
              localActors[i] = { x: a.x - streetAnchorX, z: a.z, radius: a.radius };
            }
          }
          const vans = this.deliveryFleet.step(input.dt, localActors);
          for (let i = 0; i < vans.length; i++) this.deliveryVans.push(vans[i]);
        }
      }

      const merged = this.combinedCollidersScratch;
      merged.length = 0;
      for (let i = 0; i < sc.colliders.length; i++) merged.push(sc.colliders[i]);
      for (let i = 0; i < streetCars.length; i++) {
        const car = streetCars[i];
        merged.push(car.collider);
        if (car.headlightsOn && car.role === 'cruising') {
          const beamInt = 1.25 * Math.max(nightLamps, input.isRaining ? 0.55 : 0);
          if (beamInt > 0.05) {
            carLights.push({
              pos: [car.x + car.dir * (car.halfLength + 1.4), 0.72, car.z],
              radius: 6.5,
              color: [1.0, 0.95, 0.82],
              intensity: beamInt,
            });
          }
        }
      }
      for (let i = 0; i < this.deliveryVans.length; i++) {
        const col = vehicleCollider(this.deliveryVans[i]);
        merged.push({
          minX: col.minX + streetAnchorX,
          maxX: col.maxX + streetAnchorX,
          minZ: col.minZ,
          maxZ: col.maxZ,
          tag: col.tag,
          layer: col.layer,
        });
      }
      activeColliders = merged;
    }

    // Step stateful 60Hz actor steering, furniture/vehicle AABB collisions, zero-slide gait & Verlet secondary springs!
    const stepArr = this.actorStepScratch;
    stepArr.length = actors.length;
    for (let i = 0; i < actors.length; i++) {
      const a = actors[i];
      const dnaForCloth = resolveCharacterDna({
        channelNumber: a.input.channelNumber,
        idx: a.input.idx,
        name: a.input.name,
        traits: a.input.traits,
      });
      const sil = dnaForCloth.hairSilhouette;
      const hasLongHair =
        sil === 'wavy_lob' ||
        sil === 'long_straight' ||
        sil === 'long_wavy' ||
        sil === 'ponytail' ||
        sil === 'curly_coils';
      const hasClothChain = Boolean(a.isApron || (sc.isOutdoor && (input.tempF ?? 65) < 48));
      const prev = stepArr[i];
      if (prev) {
        prev.id = a.input.channelNumber || a.input.idx + 1;
        prev.x = a.x;
        prev.y = a.y;
        prev.z = a.z;
        prev.yaw = a.yaw;
        prev.seated = a.seatHeight !== undefined;
        prev.sleeping = Boolean(a.sleeping || a.readingInBed);
        prev.radius = a.capsuleRadius;
        prev.isMain = a.input.isMain;
        prev.isTreadmill = a.pose === 'treadmill_run';
        prev.energyPace = a.energyPace;
        prev.hasLongHair = hasLongHair;
        prev.hasHairChain = hasLongHair;
        prev.hasApron = Boolean(a.isApron);
        prev.hasApronChain = hasClothChain;
      } else {
        stepArr[i] = {
          id: a.input.channelNumber || a.input.idx + 1,
          x: a.x,
          y: a.y,
          z: a.z,
          yaw: a.yaw,
          seated: a.seatHeight !== undefined,
          sleeping: Boolean(a.sleeping || a.readingInBed),
          radius: a.capsuleRadius,
          isMain: a.input.isMain,
          isTreadmill: a.pose === 'treadmill_run',
          energyPace: a.energyPace,
          hasLongHair,
          hasHairChain: hasLongHair,
          hasApron: Boolean(a.isApron),
          hasApronChain: hasClothChain,
        };
      }
    }
    const physMap = this.physics.stepActors(
      stepArr,
      activeColliders,
      sc.roomBounds,
      input.dt,
      input.windMph,
      sc.isOutdoor,
      sc.groundAt, // G1: stand/walk actors follow rugs, beds, counters and the curb
    );
    // T1: step projectiles after the actors so a body in the air uses this frame's poses.
    this.physics.stepProjectiles(input.dt, activeColliders, sc.groundAt);

    const baseTarget = sc.defaultCam.target;
    let desiredTarget: Vec3 = [baseTarget[0], baseTarget[1], baseTarget[2]];
    // H6: framing distance override for cinema/close (null → keep the mode preset).
    let framingDist: number | null = null;
    // H6: star height via the same FaceDNA the mesh builder uses (cached lookup).
    const framingStar = !this.userOrbited ? actors.find((a) => a.input.isMain) : undefined;
    let starWorldPos: Vec3 = [baseTarget[0], baseTarget[1], baseTarget[2]];
    let starHeight = 1.7;
    if (framingStar) {
      const fch = framingStar.input;
      const fsp = physMap.get(fch.channelNumber || fch.idx + 1);
      starWorldPos = [
        fsp ? fsp.x : framingStar.x,
        fsp ? fsp.y : framingStar.y,
        fsp ? fsp.z : framingStar.z,
      ];
      starHeight = resolveCharacterDna({
        channelNumber: fch.channelNumber,
        idx: fch.idx,
        name: fch.name,
        traits: fch.traits,
      }).heightM;
    } else {
      const mainAny = actors.find((a) => a.input.isMain);
      if (mainAny) {
        const msp = physMap.get(mainAny.input.channelNumber || mainAny.input.idx + 1);
        starWorldPos = [msp ? msp.x : mainAny.x, msp ? msp.y : mainAny.y, msp ? msp.z : mainAny.z];
      }
    }

    const manualRoam = this.hasManualRoamOffset;
    const roamActive = manualRoam || (this.roamConfig.enabled && !this.userOrbited);
    const groundFn =
      (sc as BuiltScene3D & { groundYAt?: (x: number, z: number) => number }).groundYAt ?? sc.groundAt;
    const eyeLift = Math.max(1.25, baseTarget[1] - sc.mainPos[1]);
    let roamSample: RoamSample | null = null;
    if (manualRoam) {
      const [cx, cz] = clampRoamPosition(
        baseTarget[0] + this.roamOffsetX,
        baseTarget[2] + this.roamOffsetZ,
        activeColliders,
        sc.roomBounds,
      );
      this.roamOffsetX = cx - baseTarget[0];
      this.roamOffsetZ = cz - baseTarget[2];
      const gy = groundFn ? groundFn(cx, cz) : sc.mainPos[1];
      desiredTarget = [cx, gy + eyeLift, cz];
    } else if (roamActive) {
      roamSample = sampleRoamPath(this.roamConfig.path, input.t, this.roamScratch);
      const [cx, cz] = clampRoamPosition(
        baseTarget[0] + roamSample.offsetX,
        baseTarget[2] + roamSample.offsetZ,
        activeColliders,
        sc.roomBounds,
      );
      const gy = groundFn ? groundFn(cx, cz) : sc.mainPos[1];
      desiredTarget = [cx, gy + eyeLift + 0.05, cz];
      framingDist = roamSample.dist;
    } else if (sc.kind === 'street' && !this.userOrbited) {
      const star = framingStar;
      if (star) {
        const sp = physMap.get(star.input.channelNumber || star.input.idx + 1);
        const sx = sp ? sp.x : star.x;
        const sy = sp ? sp.y : star.y;
        const sz = sp ? sp.z : star.z;
        desiredTarget = [
          sx,
          sy + (this.camMode === 'close' ? 1.32 : 1.52),
          this.camMode === 'close' ? clamp(sz, -2.2, 1.3) : baseTarget[2],
        ];
      }
    } else if (!this.userOrbited && framingStar) {
      const star = framingStar;
      const sp = physMap.get(star.input.channelNumber || star.input.idx + 1);
      const sx = sp ? sp.x : star.x;
      const sy = sp ? sp.y : star.y;
      const sz = sp ? sp.z : star.z;
      if (this.camMode === 'close') {
        if ((star.sleeping || star.readingInBed) && sc.sleepSpot) {
          desiredTarget = [
            clamp(sc.sleepSpot.x, -3.6, 3.6),
            sc.sleepSpot.bedTopY + 0.42,
            clamp(sc.sleepSpot.z, -2.0, 1.2),
          ];
        } else {
          // H6: Close frames head + shoulders — head height 25 % of frame (22–28 % band).
          const f = cameraFramingGoal('close', starHeight, sy, star.seatHeight !== undefined);
          desiredTarget = [clamp(sx, -3.8, 3.8), f.targetY, clamp(sz, -2.2, 1.3)];
          framingDist = f.dist;
        }
      } else if (this.camMode === 'cinema') {
        // H6: Cinema frames the main actor at 45 % of frame height with 1.2 m headroom
        // instead of parking the target at the static room preset.
        const f = cameraFramingGoal('cinema', starHeight, sy, star.seatHeight !== undefined);
        desiredTarget = [clamp(sx, -4.2, 4.2), f.targetY, clamp(sz, -2.6, 1.6)];
        framingDist = f.dist;
      }
    }

    const driftOn =
      !roamActive && this.camMode === 'cinema' && sc.kind !== 'street' && !this.userOrbited && !input.reduceMotion;
    // H6: when the framing camera pulls in, raise the elevation so the lens stays
    // above counter/furniture height (old wide preset looked over the room from ~2.5 m).
    const framingEl =
      !roamActive && !this.userOrbited && framingDist != null && this.camMode === 'cinema'
        ? Math.max(this.targetEl, 0.3)
        : null;
    // H6: 0.3 % handheld noise on cinema + close follow, disabled under reduceMotion.
    const handheldOn =
      !roamActive &&
      (this.camMode === 'cinema' || this.camMode === 'close') &&
      sc.kind !== 'street' &&
      !this.userOrbited &&
      !input.reduceMotion;
    const hh = handheldOn ? handheldNoise(input.t) : { az: 0, el: 0, distFrac: 0 };
    const goalAz = roamSample
      ? roamSample.az
      : this.targetAz + (driftOn ? Math.sin(input.t * 0.24) * 0.11 : 0) + hh.az;
    const goalEl = roamSample
      ? roamSample.el
      : (framingEl ?? this.targetEl) + (driftOn ? Math.sin(input.t * 0.17 + 1.1) * 0.022 : 0) + hh.el;
    const baseGoalDist = !this.userOrbited && framingDist != null ? framingDist : this.targetDist;
    const goalDist = roamSample
      ? roamSample.dist
      : baseGoalDist * (1 + hh.distFrac) + (driftOn ? Math.sin(input.t * 0.19) * 0.22 : 0);

    // Critically-damped 2nd-order spring camera + indoor room-wall clamping!
    const camStep = this.physics.stepCamera(
      { az: this.az, el: this.el, dist: this.dist, target: this.camTarget },
      { az: goalAz, el: goalEl, dist: goalDist, target: desiredTarget },
      input.dt,
      sc.roomBounds,
      sc.isOutdoor || roamActive,
    );
    this.az = camStep.az;
    this.el = camStep.el;
    this.dist = camStep.dist;
    this.camTarget = camStep.target;
    const target = camStep.target;
    const camPos: Vec3 = camStep.camPos;

    const aspect = this.width / Math.max(1, this.height);
    const baseFov = (42 * Math.PI) / 180;
    const effFov =
      aspect < 1.25
        ? Math.min((68 * Math.PI) / 180, 2 * Math.atan(Math.tan(baseFov * 0.5) * (1.25 / Math.max(aspect, 0.5))))
        : baseFov;
    const halfFovTan = Math.tan(effFov * 0.5);
    const camFwd = v3Norm([target[0] - camPos[0], target[1] - camPos[1], target[2] - camPos[2]]);
    const proj = mat4Perspective(effFov, aspect, 0.15, 95.0);
    const invProj = mat4Invert(proj) ?? mat4Identity();
    const view = mat4LookAt(camPos, target, [0, 1, 0]);
    const viewProj = mat4Multiply(proj, view);
    const invViewProj = mat4Invert(viewProj) ?? mat4Identity();
    this.lastViewProj = viewProj;
    this.lastInvViewProj = invViewProj;

    // RS-112 (K4): Shadow Light View-Projection Matrix with actor-fit outdoor orthoSpan [8.5, 15.5]
    // quantized to 0.5m steps to prevent shadow-edge shimmer!
    const shAnchorX = sc.isOutdoor ? Math.round(target[0] * 2) * 0.5 : 0;
    const lDir = v3Norm(sky.keyDir);
    const lEye = v3Add([shAnchorX, 1.0, -0.5], v3Scale(lDir, 14.0));
    const lView = mat4LookAt(lEye, [shAnchorX, 1.0, -0.5], [0, 1, 0]);
    let orthoSpan = 7.8;
    if (sc.isOutdoor) {
      let maxActorExtent = 0;
      for (let i = 0; i < actors.length; i++) {
        const a = actors[i];
        const p = physMap.get(a.input.channelNumber || a.input.idx + 1);
        const ax = p ? p.x : a.x;
        const azPos = p ? p.z : a.z;
        const ext = Math.max(Math.abs(ax - shAnchorX), Math.abs(azPos + 0.5));
        if (ext > maxActorExtent) maxActorExtent = ext;
      }
      const desiredSpan = clamp(maxActorExtent + 3.5, 8.5, 15.5);
      this.smoothOutdoorShadowSpan =
        this.smoothOutdoorShadowSpan <= 0
          ? desiredSpan
          : this.smoothOutdoorShadowSpan +
            (desiredSpan - this.smoothOutdoorShadowSpan) * Math.min(1, input.dt * 3.0);
      orthoSpan = clamp(Math.round(this.smoothOutdoorShadowSpan * 2) * 0.5, 8.5, 15.5);
    }
    const lProj = mat4Ortho(-orthoSpan, orthoSpan, -orthoSpan, orthoSpan, 1.0, 32.0);
    const lightVP = mat4Multiply(lProj, lView);

    // --- Rebuild Dynamic Articulated 3D Characters + Street Vehicles via Autonomous Choreography ---
    const dyn = this.dynBuilder;
    dyn.clear();
    const venueBrandHex = bp?.brand.primaryHex;
    if (streetCars) {
      for (let cIdx = 0; cIdx < streetCars.length; cIdx++) {
        const car = streetCars[cIdx];
        if (venueBrandHex && (car.variant === 'van' || car.variant === 'box_truck')) {
          appendCar3D(dyn, { ...car, brandHex: venueBrandHex });
        } else {
          appendCar3D(dyn, car);
        }
      }
    }
    for (let vIdx = 0; vIdx < this.deliveryVans.length; vIdx++) {
      const van = this.deliveryVans[vIdx];
      appendCar3D(dyn, {
        variant: 'van',
        x: van.x + streetAnchorX,
        y: 0,
        z: van.z,
        yaw: van.heading,
        bodyHex: '#e7e1d3',
        brandHex: venueBrandHex,
        wheelSpin: van.wheelSpin,
        headlightsOn: carHeadlights,
        braking: van.braking,
        wetness: this.wetness,
        snowAccum: this.snowAccum,
      });
    }
    this.pickBoxes.length = 0;
    this.frameActorDraws.length = 0;
    this.crowdInstancer.clear();
    this.frameNo++;
    this.frameRebuilds = 0;
    const overlays: ProjectedOverlayItem[] = [];
    const dynamicSteams: Vec3[] = [];

    let roomLighting: 'normal' | 'bedside' | 'lights_out' = 'normal';
    // G6: umbrella-rim drip emitters (world space) for outdoor walkers in the rain.
    const dynamicDrips: Vec3[] = [];

    for (let i = 0; i < actors.length; i++) {
      const act = actors[i];
      const ch = act.input;
      if (act.roomLighting) roomLighting = act.roomLighting;

      if (ch.isMain && act.sleeping && sc.sleepSpot) {
        const { headPos } = appendSleeper3D(dyn, {
          x: sc.sleepSpot.x,
          bedTopY: sc.sleepSpot.bedTopY,
          z: sc.sleepSpot.z,
          idx: ch.idx,
          channelNumber: ch.channelNumber,
          name: ch.name,
          color: ch.color,
          plumbob: ch.plumbob ?? '',
          t: input.t,
          facingX: sc.sleepSpot.facingX,
          faceSlot: i < 12 ? this.assignFaceSlot(i, ch.channelNumber) : -1,
          pillow: sc.sleepSpot.pillow,
          blanketEdgeX: sc.sleepSpot.blanketEdgeX,
          duvetHex: sc.sleepSpot.duvetHex,
        });
        const pr = projectPoint3D(headPos, viewProj, this.lastCssW, this.lastCssH);
        if (pr.visible) {
          overlays.push({
            x: pr.x,
            y: pr.y,
            name: ch.name,
            channelNumber: ch.channelNumber,
            isMain: true,
            hovered: false,
            showBubble: false,
            sleeping: true,
            wx: sc.sleepSpot.x,
            wz: sc.sleepSpot.z,
            role: ch.role,
            archetype: ch.archetype,
            traits: ch.traits,
          });
        }
        continue;
      }

      if (ch.isMain && act.readingInBed && sc.sleepSpot) {
        appendBedReader3D(dyn, {
          x: sc.sleepSpot.x,
          bedTopY: sc.sleepSpot.bedTopY,
          z: sc.sleepSpot.z,
          idx: ch.idx,
          channelNumber: ch.channelNumber,
          name: ch.name,
          color: ch.color,
          plumbob: ch.plumbob ?? '',
          t: input.t,
          facingX: sc.sleepSpot.facingX,
          traits: ch.traits,
          faceSlot: i < 12 ? this.assignFaceSlot(i, ch.channelNumber) : -1,
        });
        continue;
      }

      const isHovered = !ch.isMain && input.hoveredCh === ch.channelNumber;
      const phys = physMap.get(ch.channelNumber || ch.idx + 1);
      // R1: while a scripted ragdoll owns this actor the rig supplies the silhouette.
      const ragdoll = this.physics.ragdollFor(ch.channelNumber || ch.idx + 1);
      const drawX = phys ? phys.x : act.x;
      const drawY = phys ? phys.y : act.y;
      const drawZ = phys ? phys.z : act.z;
      const drawYaw = phys ? phys.yaw : act.yaw;

      // RS-107 (N2) + RS-106 (N1) + US-009 (F2): camera-space depth, frustum/micro culling,
      // 3-tier ActorLod (star always LOD0, crowd LOD1/LOD2), and camDistM facial readability.
      const dxCam = drawX - camPos[0];
      const dyCam = drawY + 0.85 - camPos[1];
      const dzCam = drawZ - camPos[2];
      const camDistM = Math.hypot(dxCam, dyCam, dzCam);
      const camDepth = dxCam * camFwd[0] + dyCam * camFwd[1] + dzCam * camFwd[2];
      const actorWorldH = act.seatHeight !== undefined ? 1.1 : 1.72;
      const screenPxH =
        camDepth > 0.25 && this.lastCssH >= 32
          ? (actorWorldH / (2 * camDepth * halfFovTan)) * this.lastCssH
          : 320;
      if (!ch.isMain) {
        if (camDepth < -12.0) continue;
        if (camDepth > 0.5 && this.lastCssH >= 32 && screenPxH < 6.0) continue;
      }
      const lodTrans = computeActorLodTransition(camDistM, screenPxH, ch.isMain, Boolean(ch.incidental));
      const actorLod: ActorLod = lodTrans.primaryLod;
      const actorDna = resolveCharacterDna({
        channelNumber: ch.channelNumber,
        idx: ch.idx,
        name: ch.name,
        age: ch.age,
        role: ch.role,
        traits: ch.traits,
      });

      // RS-118 (O2): Route LOD2 distant crowd members into GPU instancer (zero dynGpu vertices)!
      if (actorLod === 2 && !ch.isMain && lodTrans.secondaryLod === null) {
        const hScale = (actorDna.heightM / 1.70) * 0.96;
        const isWalking =
          act.pose === 'walk' ||
          act.pose === 'jog' ||
          act.pose === 'treadmill_run' ||
          (phys !== undefined && phys.speed > 0.06);
        this.crowdInstancer.pushInstance(
          crowdBucketForSomatotype(actorDna.somatotype),
          drawX,
          drawY,
          drawZ,
          drawYaw,
          hScale,
          ch.color || '#4a5568',
          isWalking ? (phys?.gaitPhase ?? input.t * 6.4) : IDLE_WALK_PHASE,
        );
        this.pickBoxes.push({
          minB: [drawX - 0.25 * hScale, drawY, drawZ - 0.25 * hScale],
          maxB: [drawX + 0.25 * hScale, drawY + 1.72 * hScale, drawZ + 0.25 * hScale],
          ch: ch.channelNumber,
          name: ch.name,
        });
        continue;
      }
      // H3: conversational gaze — the nearest chatting neighbour within 3 m becomes the
      // gaze target (their head); pre-quantized onto GAZE_BUCKETS (15° steps, inside the
      // 20°/frame snap budget) so the mesh cache key and the baked head turn agree and a
      // standing chat rebuilds nothing extra. Alone, gaze stays the t-driven wander.
      let chatGazeYaw: number | undefined;
      if (CHAT_GAZE_POSES.has(act.pose)) {
        let bestD = 3.0;
        for (const other of actors) {
          if (other === act || other.sleeping || other.readingInBed) continue;
          if (!CHAT_GAZE_POSES.has(other.pose)) continue;
          const op = physMap.get(other.input.channelNumber || other.input.idx + 1);
          const ox = op ? op.x : other.x;
          const oz = op ? op.z : other.z;
          const d = Math.hypot(ox - drawX, oz - drawZ);
          if (d > 0.35 && d < bestD) {
            bestD = d;
            let rel = Math.atan2(ox - drawX, oz - drawZ) - drawYaw;
            rel = ((rel + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
            chatGazeYaw = quantizePhase(rel + Math.PI, GAZE_BUCKETS) - Math.PI;
          }
        }
      }
      // A ragdolled body holds still: freeze the pose clock so limbs stop cycling.
      const actorT = ragdoll ? 0 : input.t + (ch.isMain ? 0 : i * 1.15);
      // Story I1: build the body once in local space and place it with a model matrix.
      const spec: CharacterDrawSpec = {
        idx: ch.idx,
        channelNumber: ch.channelNumber,
        name: ch.name,
        age: ch.age,
        role: ch.role,
        color: ch.color,
        pose: ragdoll ? RAGDOLL_POSE_FOR_KIND[ragdoll.kind] : act.pose,
        poseBlend: (act as { poseBlend?: CharacterDrawSpec['poseBlend'] }).poseBlend,
        t: actorT,
        x: drawX,
        y: drawY,
        z: drawZ,
        yaw: drawYaw,
        scale: ch.isMain ? 1.02 : 0.96,
        isRaining: input.isRaining && sc.isOutdoor,
        isOutdoor: sc.isOutdoor,
        tempF: input.tempF,
        windMph: input.windMph,
        isMain: ch.isMain,
        hovered: isHovered,
        traits: ch.traits,
        seatHeight: act.seatHeight,
        isPajamas: act.isPajamas,
        isApron: act.isApron,
        apronColor: bp?.brand.apronHex ?? act.apronColor,
        cupColor: bp?.brand.cupHex,
        hasVenueLogo: Boolean(bp),
        energyPace: act.energyPace,
        faceSlot: actorLod < 2 && i < 12 ? this.assignFaceSlot(i, ch.channelNumber) : -1,
        moodScore: ch.moodScore,
        isTalking: act.showBubble,
        gaitPhase: phys?.gaitPhase,
        moveSpeed: phys?.speed,
        leanAccel: phys?.leanAccel,
        bankRoll: phys?.bankRoll,
        hairSway: actorLod < 2 && phys ? [phys.hairSwayX, phys.hairSwayZ] : undefined,
        hairChain: actorLod < 2 ? phys?.hairChain : undefined,
        hairChainOffsets: actorLod < 2 ? phys?.hairVerletOffsets : undefined,
        apronSwing: actorLod < 2 ? phys?.apronSwing : undefined,
        apronChainOffset: actorLod < 2 ? phys?.apronVerletOffset : undefined,
        chatGazeYaw,
        lod: actorLod,
        camDistM,
      };
      const { entry, lerp: keyLerp } = this.actorMeshFor(spec, actorT);
      const model = ragdoll
        ? (() => {
            const tilt = ragdollBodyTilt(ragdoll.up, drawYaw);
            return mat4TRS(drawX, drawY, drawZ, tilt.pitch, drawYaw, tilt.roll);
          })()
        : mat4TRS(drawX, drawY, drawZ, 0, drawYaw, 0);
      const normMat = mat3NormalFromMat4(model);
      const res = {
        headPos: transformPointMat4(model, entry.localHead),
        aabbMin: transformAabb(model, entry.localAabbMin, entry.localAabbMax).min,
        aabbMax: transformAabb(model, entry.localAabbMin, entry.localAabbMax).max,
      };
      this.frameActorDraws.push({
        gpu: entry.gpu,
        blendVao: keyLerp > 0 ? entry.blendVao : null,
        keyLerp: keyLerp > 0 ? keyLerp : 0,
        model,
        norm: normMat,
        x: drawX,
        lod: actorLod,
        lodDither: lodTrans.secondaryLod !== null ? lodTrans.alpha : 0,
      });
      if (lodTrans.secondaryLod !== null) {
        const sec = this.actorMeshFor(
          { ...spec, lod: lodTrans.secondaryLod, hairChain: undefined, hairChainOffsets: undefined, apronChainOffset: undefined },
          actorT,
        );
        this.frameActorDraws.push({
          gpu: sec.entry.gpu,
          blendVao: sec.lerp > 0 ? sec.entry.blendVao : null,
          keyLerp: sec.lerp > 0 ? sec.lerp : 0,
          model,
          norm: normMat,
          x: drawX,
          lod: lodTrans.secondaryLod,
          lodDither: -lodTrans.alpha,
        });
      }
      if (entry.localSteam) dynamicSteams.push(transformPointMat4(model, entry.localSteam));
      if (
        sc.isOutdoor &&
        (input.tempF ?? 65) < 45 &&
        entry.localBreath &&
        ((actorT + ch.idx * 0.91) % 3.6) < 0.75
      ) {
        dynamicSteams.push(transformPointMat4(model, entry.localBreath));
      }
      // G6: two rim drips under the leaning umbrella of a walking actor in the rain.
      if (sc.isOutdoor && input.isRaining && act.pose === 'walk') {
        const h = entry.hScale;
        const rimY = (0.85 + 0.96) * h - 0.14 * h;
        for (const rimX of [-0.40 * h, 0.40 * h]) {
          dynamicDrips.push(transformPointMat4(model, [rimX, rimY, 0.21]));
        }
      }
      // Plumbob spin/bob stays fully dynamic so it keeps turning while the body is cached.
      if (ch.isMain && ch.plumbob) {
        const anchor = plumbobAnchor(entry.localHead, entry.hScale, actorT);
        const wp = transformPointMat4(model, [anchor.x, anchor.y, anchor.z]);
        dyn.addCrystal(
          wp[0],
          wp[1],
          wp[2],
          anchor.rx,
          anchor.ry,
          6,
          { color: ch.plumbob, mat: MAT.PLUMBOB, roughness: 0.08, emissive: 1.4 },
          actorT * 1.4,
        );
      }

      if (!ch.isMain) {
        this.pickBoxes.push({
          minB: res.aabbMin,
          maxB: res.aabbMax,
          ch: ch.channelNumber,
          name: ch.name,
        });
        const pr = projectPoint3D(res.headPos, viewProj, this.lastCssW, this.lastCssH);
        if (pr.visible) {
          overlays.push({
            x: pr.x,
            y: pr.y,
            name: ch.name,
            channelNumber: ch.channelNumber,
            isMain: false,
            hovered: isHovered,
            showBubble: act.showBubble,
            sleeping: false,
            wx: res.headPos[0],
            wz: res.headPos[2],
            role: ch.role,
            archetype: ch.archetype,
            traits: ch.traits,
          });
        }
      } else {
        // Always report the star's head. The bubble scheduler learns that the
        // star is on screen from this list; gating it on `showBubble` would
        // deadlock the pairing that is supposed to set it.
        const pr = projectPoint3D(res.headPos, viewProj, this.lastCssW, this.lastCssH);
        if (pr.visible) {
          overlays.push({
            x: pr.x,
            y: pr.y,
            name: ch.name,
            channelNumber: ch.channelNumber,
            isMain: true,
            hovered: false,
            showBubble: act.showBubble,
            sleeping: false,
            wx: res.headPos[0],
            wz: res.headPos[2],
            role: ch.role,
            archetype: ch.archetype,
            traits: ch.traits,
          });
        }
      }
    }

    const uploadT0 = nowMs();
    uploadGpuMesh(gl, this.dynGpu, dyn.build(), true);
    this.crowdInstancer.upload();
    this.perf.uploadMs = nowMs() - uploadT0;
    const frustumPlanes = extractFrustumPlanes(viewProj, this.frustumScratch);

    // Buildings and street geometry stay locked to fixed integer world-space grid cells (never sliding!)
    const tileW = sc.scrollTileWidth ?? 18.0;
    const baseCell = sc.kind === 'street' || roamActive ? Math.round(target[0] / tileW) : 0;
    const groundSnapX = sc.kind === 'street' ? Math.round(target[0] / 1.8) * 1.8 : 0;
    const idMat = mat4Identity();
    const groundMat = sc.kind === 'street' ? mat4TRS(groundSnapX, 0, 0) : idMat;
    const idNorm = mat3NormalFromMat4(idMat);

    const pMs = this.passMsScratch;
    pMs.shadow = 0;
    pMs.sky = 0;
    pMs.scene = 0;
    pMs.volumetric = 0;
    pMs.particles = 0;
    pMs.ssao = 0;
    pMs.bloom = 0;
    pMs.composite = 0;
    let drawCalls = 0;
    let verts = 0;

    // ==================== PASS 1: SHADOW DEPTH MAP ====================
    const shadowT0 = nowMs();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadowFbo);
    gl.viewport(0, 0, this.shadowSize, this.shadowSize);
    gl.enable(gl.DEPTH_TEST);
    gl.depthMask(true);
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.FRONT); // Front-face culling reduces shadow acne cleanly
    gl.clear(gl.DEPTH_BUFFER_BIT);

    gl.useProgram(this.shadowProg);
    gl.uniformMatrix4fv(this.uLoc(this.shadowProg, 'u_lightVP'), false, lightVP);
    gl.uniform1f(this.uLoc(this.shadowProg, 'u_time'), input.t);
    gl.uniform1f(this.uLoc(this.shadowProg, 'u_wind'), input.windMph);
    const shModelLoc = this.uLoc(this.shadowProg, 'u_model');
    const shInstLoc = this.uLoc(this.shadowProg, 'u_instanced');
    gl.uniform1f(shInstLoc, 0.0);

    const drawShadowMesh = (gpu: GpuMesh, model: Mat4) => {
      if (gpu.indexCount <= 0) return;
      gl.uniformMatrix4fv(shModelLoc, false, model);
      gl.bindVertexArray(gpu.vao);
      gl.drawElements(gl.TRIANGLES, gpu.indexCount, gl.UNSIGNED_INT, 0);
      drawCalls++;
      verts += gpu.indexCount;
    };

    drawShadowMesh(this.staticGpu, groundMat);
    drawShadowMesh(this.dynGpu, idMat);
    for (const ad of this.frameActorDraws) {
      if (ad.lod < 2 && ad.lodDither >= 0 && (!sc.isOutdoor || Math.abs(ad.x - shAnchorX) <= orthoSpan + 1.5)) {
        drawShadowMesh(ad.gpu, ad.model);
      }
    }
    const shInst = this.crowdInstancer.draw(gl, shInstLoc);
    drawCalls += shInst.drawCalls;
    verts += shInst.verts;
    if (this.scrollGpu.indexCount > 0) {
      for (const k of [-1, 0, 1]) {
        const cellCenterX = (baseCell + k) * tileW;
        if (Math.abs(cellCenterX - shAnchorX) <= tileW * 0.5 + orthoSpan - 1.6) {
          drawShadowMesh(this.scrollGpu, mat4TRS(cellCenterX, 0, 0));
        }
      }
    }
    gl.cullFace(gl.BACK);
    pMs.shadow = nowMs() - shadowT0;

    // ==================== PASS 2: DIRECT MRT HDR SCENE RENDER ====================
    const skyT0 = nowMs();
    const targetSceneFbo = this.fboReady ? (this.useMsaa && this.msaaSceneFbo ? this.msaaSceneFbo : this.sceneFbo) : null;
    const mrtActive = Boolean(this.fboReady && this.hasSceneMrt && targetSceneFbo === this.sceneFbo);
    gl.bindFramebuffer(gl.FRAMEBUFFER, targetSceneFbo);
    gl.viewport(0, 0, this.width, this.height);
    if (mrtActive) {
      gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
      gl.clearBufferfv(gl.COLOR, 0, this.clearColorVec);
      gl.clearBufferfv(gl.COLOR, 1, this.clearNormRoughVec);
      gl.clear(gl.DEPTH_BUFFER_BIT);
      gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
    } else {
      gl.clearColor(0.03, 0.035, 0.05, 1.0);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    }

    // W-S9: Track active scene textures and enforce <= 64 MB LRU GPU texture budget
    const extTexPath = bp?.interior.exteriorRgbdPath || input.realLoc?.primaryPhoto?.path;
    const intTexPath = bp?.interior.interiorRgbdPath || null;
    const artTexPath = input.realLoc?.artPhoto?.path || null;
    const activeUrls = this.activeTexUrlsScratch;
    activeUrls.clear();
    if (extTexPath) activeUrls.add(extTexPath);
    if (intTexPath) activeUrls.add(intTexPath);
    if (artTexPath) activeUrls.add(artTexPath);
    const realMainTex = this.getRealPhotoTexture(extTexPath);
    const realIntTex = this.getRealPhotoTexture(intTexPath);
    const realArtTex = this.getRealPhotoTexture(artTexPath);
    this.evictRealTexturesIfNeeded();

    // --- 2a. Physical Atmospheric Sky Dome (+ Real-World Carolina Horizon Backdrop) ---
    gl.disable(gl.CULL_FACE);
    gl.depthFunc(gl.LEQUAL);
    gl.depthMask(false);
    gl.useProgram(this.skyProg);
    gl.uniformMatrix4fv(this.uLoc(this.skyProg, 'u_invViewProj'), false, invViewProj);
    gl.uniform3fv(this.uLoc(this.skyProg, 'u_camPos'), camPos);
    gl.uniform3fv(this.uLoc(this.skyProg, 'u_sunDir'), sky.sunDir);
    gl.uniform3fv(this.uLoc(this.skyProg, 'u_skyTop'), sky.skyTop);
    gl.uniform3fv(this.uLoc(this.skyProg, 'u_skyBot'), sky.skyBot);
    gl.uniform3fv(this.uLoc(this.skyProg, 'u_horizonTint'), sky.horizonTint);
    gl.uniform1f(this.uLoc(this.skyProg, 'u_daylight'), sky.daylight);
    gl.uniform1f(this.uLoc(this.skyProg, 'u_dusk'), sky.dusk);
    gl.uniform1f(this.uLoc(this.skyProg, 'u_rain'), input.isRaining ? 1.0 : 0.0);
    gl.uniform1f(this.uLoc(this.skyProg, 'u_time'), input.t);
    gl.uniform1f(this.uLoc(this.skyProg, 'u_wind'), input.windMph);
    gl.uniform1f(this.uLoc(this.skyProg, 'u_region'), sc.region);
    gl.uniform1f(this.uLoc(this.skyProg, 'u_isOutdoor'), sc.isOutdoor ? 1.0 : 0.0);
    gl.uniform1f(this.uLoc(this.skyProg, 'u_moonBrightness'), sky.moonBrightness);
    gl.uniform1f(this.uLoc(this.skyProg, 'u_starAlpha'), sky.starAlpha);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, realMainTex ?? this.dummyTex);
    gl.uniform1i(this.uLoc(this.skyProg, 'u_realTex'), 2);
    gl.uniform1f(this.uLoc(this.skyProg, 'u_hasRealTex'), realMainTex ? 1.0 : 0.0);
    gl.bindVertexArray(this.emptyVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    drawCalls++;
    verts += 3;
    pMs.sky = nowMs() - skyT0;

    // --- 2b. Main PBR + Procedural GLSL Materials + CC0 Normal Maps + Soft Shadows ---
    const sceneT0 = nowMs();
    const drawT0 = sceneT0;
    if (mrtActive) {
      gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
    }
    gl.depthFunc(gl.LESS);
    gl.depthMask(true);
    gl.enable(gl.CULL_FACE);
    gl.useProgram(this.sceneProg);

    gl.uniformMatrix4fv(this.uLoc(this.sceneProg, 'u_viewProj'), false, viewProj);
    gl.uniformMatrix4fv(this.uLoc(this.sceneProg, 'u_lightVP'), false, lightVP);
    gl.uniform3fv(this.uLoc(this.sceneProg, 'u_camPos'), camPos);
    gl.uniform1f(this.uLoc(this.sceneProg, 'u_time'), input.t);
    gl.uniform1f(this.uLoc(this.sceneProg, 'u_minOfDay'), input.minOfDay);
    gl.uniform1f(this.uLoc(this.sceneProg, 'u_daylight'), sky.daylight);
    gl.uniform1f(this.uLoc(this.sceneProg, 'u_dusk'), sky.dusk);
    gl.uniform1f(this.uLoc(this.sceneProg, 'u_rain'), input.isRaining ? 1.0 : 0.0);
    gl.uniform1f(this.uLoc(this.sceneProg, 'u_wetness'), this.wetness);
    gl.uniform1f(this.uLoc(this.sceneProg, 'u_snowAccum'), this.snowAccum);
    gl.uniform1f(this.uLoc(this.sceneProg, 'u_nightLamps'), nightLamps);
    gl.uniform1f(this.uLoc(this.sceneProg, 'u_shadowTexel'), 1 / this.shadowSize);
    gl.uniform1f(this.uLoc(this.sceneProg, 'u_wind'), input.windMph);
    gl.uniform1f(this.uLoc(this.sceneProg, 'u_isOutdoor'), sc.isOutdoor ? 1.0 : 0.0);
    gl.uniform1f(this.uLoc(this.sceneProg, 'u_region'), sc.region);

    // RS-113 (L2 + EN3): True dark lights_out bedroom with cool moonlight hemiSky spill!
    const isLightsOut = sc.kind === 'home' && roomLighting === 'lights_out';
    const isBedside = sc.kind === 'home' && roomLighting === 'bedside';
    const effKeyColor: Vec3 = isLightsOut
      ? [sky.keyColor[0] * 0.14, sky.keyColor[1] * 0.18, sky.keyColor[2] * 0.28]
      : isBedside
        ? [sky.keyColor[0] * 0.65, sky.keyColor[1] * 0.65, sky.keyColor[2] * 0.68]
        : sky.keyColor;
    const effHemiSky: Vec3 = isLightsOut
      ? [
          Math.min(sky.hemiSky[0] * 0.20, 0.026),
          Math.min(sky.hemiSky[1] * 0.26, 0.038),
          Math.max(sky.hemiSky[2] * 0.42, 0.052),
        ]
      : isBedside
        ? [sky.hemiSky[0] * 0.82, sky.hemiSky[1] * 0.82, sky.hemiSky[2] * 0.86]
        : sky.hemiSky;
    const effHemiGround: Vec3 = isLightsOut
      ? [sky.hemiGround[0] * 0.16, sky.hemiGround[1] * 0.18, sky.hemiGround[2] * 0.24]
      : sky.hemiGround;

    const giCoolWindow: Vec3 = isLightsOut
      ? [0.008, 0.014, 0.028]
      : sc.isOutdoor
        ? [sky.horizonTint[0] * 0.06, sky.horizonTint[1] * 0.06, sky.horizonTint[2] * 0.06]
        : [effHemiSky[0] * 0.24, effHemiSky[1] * 0.28, effHemiSky[2] * 0.34];
    const giWarmBounce: Vec3 = isLightsOut
      ? [0.0, 0.0, 0.0]
      : sc.isOutdoor
        ? [effHemiGround[0] * 0.14 + nightLamps * 0.03, effHemiGround[1] * 0.12 + nightLamps * 0.02, effHemiGround[2] * 0.08]
        : [0.038, 0.026, 0.015];

    // EW1: Coastal & mountain morning valley radiation fog (gentle mist burning off after sunrise)
    const fogLevel = sc.isOutdoor
      ? computeFogLevel({
          hubSlug: input.hubSlug,
          minOfDay: input.minOfDay,
          tempF: input.tempF,
          isRaining: input.isRaining,
          windMph: input.windMph,
        })
      : 0;
    const effFogColor: Vec3 =
      fogLevel > 0.005
        ? [
            sky.fogColor[0] + (sky.skyBot[0] * 0.92 + 0.08 - sky.fogColor[0]) * fogLevel * 0.55,
            sky.fogColor[1] + (sky.skyBot[1] * 0.94 + 0.08 - sky.fogColor[1]) * fogLevel * 0.55,
            sky.fogColor[2] + (sky.skyBot[2] * 0.96 + 0.09 - sky.fogColor[2]) * fogLevel * 0.55,
          ]
        : sky.fogColor;
    const effFogDensity = sc.fogDensity * (1 + fogLevel * 1.45);
    const venueRegime =
      !sc.isOutdoor && sc.kind !== 'home'
        ? venueLightingRegime({
            kind: sc.kind,
            placeId: input.realLoc?.place?.id,
            minOfDay: input.minOfDay,
          })
        : null;
    const closedVenueGain = venueRegime
      ? Math.max(venueRegime.interiorGain, actors.length > 0 ? 0.65 : 0.08)
      : 1.0;

    gl.uniform3fv(this.uLoc(this.sceneProg, 'u_keyDir'), sky.keyDir);
    gl.uniform3fv(this.uLoc(this.sceneProg, 'u_keyColor'), effKeyColor);
    gl.uniform3fv(this.uLoc(this.sceneProg, 'u_hemiSky'), effHemiSky);
    gl.uniform3fv(this.uLoc(this.sceneProg, 'u_hemiGround'), effHemiGround);
    gl.uniform3fv(this.uLoc(this.sceneProg, 'u_giWarmBounce'), giWarmBounce);
    gl.uniform3fv(this.uLoc(this.sceneProg, 'u_giCoolWindow'), giCoolWindow);
    gl.uniform3fv(this.uLoc(this.sceneProg, 'u_fogColor'), effFogColor);
    gl.uniform1f(this.uLoc(this.sceneProg, 'u_fogDensity'), effFogDensity);

    // RS-105 (K2) + RS-113 (L2): Nearest-8 Lights prioritized within 2 m of star,
    // or true-dark lights_out dropping ceiling/table lamps to 0.0 and leaving a 0.12 bedside glow.
    const lPosArr = this.lPosScratch;
    const lColArr = this.lColScratch;
    let lCount = 0;
    if (isLightsOut) {
      const nightX = sc.sleepSpot ? sc.sleepSpot.x + (sc.sleepSpot.facingX ?? 1) * 0.52 : 0;
      const nightY = sc.sleepSpot ? sc.sleepSpot.bedTopY + 0.28 : 0.72;
      const nightZ = sc.sleepSpot ? sc.sleepSpot.z - 0.52 : -1.2;
      lPosArr[0] = nightX;
      lPosArr[1] = nightY;
      lPosArr[2] = nightZ;
      lPosArr[3] = 2.4;
      lColArr[0] = 0.72;
      lColArr[1] = 0.80;
      lColArr[2] = 1.0;
      lColArr[3] = 0.12;
      lCount = 1;
    } else if (sc.lights.length > 0 || carLights.length > 0) {
      const streetShiftX = sc.kind === 'street' ? baseCell * tileW : 0;
      const totalLights = sc.lights.length + carLights.length;
      const order = this.lightOrderScratch;
      const scores = this.lightScoreScratch;
      order.length = totalLights;
      scores.length = totalLights;
      for (let i = 0; i < totalLights; i++) {
        order[i] = i;
        if (totalLights > BUDGET.maxLights) {
          const isStatic = i < sc.lights.length;
          const lt = isStatic ? sc.lights[i] : carLights[i - sc.lights.length];
          const lx = lt.pos[0] + (isStatic ? streetShiftX : 0);
          const ly = lt.pos[1];
          const lz = lt.pos[2];
          const dsx = lx - starWorldPos[0];
          const dsy = ly - starWorldPos[1];
          const dsz = lz - starWorldPos[2];
          const dStarSq = dsx * dsx + dsy * dsy + dsz * dsz;
          const dtx = lx - target[0];
          const dty = ly - target[1];
          const dtz = lz - target[2];
          const dTargetSq = dtx * dtx + dty * dty + dtz * dtz;
          scores[i] = dStarSq <= 4.0 ? dStarSq - 1_000_000 : dTargetSq;
        }
      }
      if (totalLights > BUDGET.maxLights) {
        order.sort((a, b) => scores[a] - scores[b]);
      }
      const cap = Math.min(BUDGET.maxLights, order.length);
      for (let k = 0; k < cap; k++) {
        const idx = order[k];
        const isStatic = idx < sc.lights.length;
        const lt = isStatic ? sc.lights[idx] : carLights[idx - sc.lights.length];
        let ltMult = isStatic ? (sc.isOutdoor ? nightLamps : closedVenueGain) : 1.0;
        if (isBedside && isStatic) {
          ltMult *= lt.pos[1] > 2.2 ? 0.25 : 1.15;
        }
        const effInt = lt.intensity * ltMult;
        if (effInt <= 0.0005) continue;
        lPosArr[lCount * 4] = lt.pos[0] + (isStatic ? streetShiftX : 0);
        lPosArr[lCount * 4 + 1] = lt.pos[1];
        lPosArr[lCount * 4 + 2] = lt.pos[2];
        lPosArr[lCount * 4 + 3] = lt.radius;
        lColArr[lCount * 4] = lt.color[0];
        lColArr[lCount * 4 + 1] = lt.color[1];
        lColArr[lCount * 4 + 2] = lt.color[2];
        lColArr[lCount * 4 + 3] = effInt;
        lCount++;
      }
    }
    gl.uniform1i(this.uLoc(this.sceneProg, 'u_lightCount'), lCount);
    const lPosLoc = this.uLoc(this.sceneProg, 'u_lightPos[0]') ?? this.uLoc(this.sceneProg, 'u_lightPos');
    const lColLoc = this.uLoc(this.sceneProg, 'u_lightCol[0]') ?? this.uLoc(this.sceneProg, 'u_lightCol');
    gl.uniform4fv(lPosLoc, lPosArr, 0, 32);
    gl.uniform4fv(lColLoc, lColArr, 0, 32);

    // US-016 (F6): Soft elliptical contact shadows anchored directly under physics-stepped actor feet!
    const contactArr = this.contactPosScratch;
    const contactAlphaArr = this.contactAlphaScratch;
    let cCount = 0;
    for (let i = 0; i < actors.length && cCount < 12; i++) {
      const a = actors[i];
      const lying = Boolean(a.sleeping || a.readingInBed);
      const seated = Boolean(a.seatHeight);
      const phys = physMap.get(a.input.channelNumber || a.input.idx + 1);
      const cx = lying && sc.sleepSpot ? sc.sleepSpot.x : phys ? phys.x : a.x;
      const cy = lying && sc.sleepSpot ? sc.sleepSpot.bedTopY : phys ? phys.y : a.y;
      const cz = lying && sc.sleepSpot ? sc.sleepSpot.z : phys ? phys.z : a.z;
      contactArr[cCount * 4] = cx;
      contactArr[cCount * 4 + 1] = cy;
      contactArr[cCount * 4 + 2] = cz;
      contactArr[cCount * 4 + 3] = lying ? 0.52 : seated ? 0.34 : 0.39;
      contactAlphaArr[cCount] = lying ? 0.12 : seated ? 0.22 : 0.38;
      cCount++;
    }
    gl.uniform1i(this.uLoc(this.sceneProg, 'u_contactCount'), cCount);
    const cPosLoc = this.uLoc(this.sceneProg, 'u_contactPos[0]') ?? this.uLoc(this.sceneProg, 'u_contactPos');
    gl.uniform4fv(cPosLoc, contactArr, 0, 48);
    const cAlphaLoc = this.uLoc(this.sceneProg, 'u_contactAlpha[0]') ?? this.uLoc(this.sceneProg, 'u_contactAlpha');
    gl.uniform1fv(cAlphaLoc, contactAlphaArr, 0, 12);

    // Bind shadow map (0), signboard (1), real RGBD/art (2, 3, 5), Face DNA array (4), CC0 PBR normals (6, 7)
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.shadowTex);
    gl.uniform1i(this.uLoc(this.sceneProg, 'u_shadowMap'), 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.signTex);
    gl.uniform1i(this.uLoc(this.sceneProg, 'u_signTex'), 1);

    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, realMainTex ?? this.dummyTex);
    gl.uniform1i(this.uLoc(this.sceneProg, 'u_realTex'), 2);
    gl.uniform1f(this.uLoc(this.sceneProg, 'u_hasRealTex'), realMainTex ? 1.0 : 0.0);

    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, realArtTex ?? this.dummyTex);
    gl.uniform1i(this.uLoc(this.sceneProg, 'u_realArtTex'), 3);
    gl.uniform1f(this.uLoc(this.sceneProg, 'u_hasRealArtTex'), realArtTex ? 1.0 : 0.0);

    if (this.faceMipDirty) {
      this.faceMipDirty = false;
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.faceArrayTex);
      gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
    }
    gl.activeTexture(gl.TEXTURE4);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.faceArrayTex);
    gl.uniform1i(this.uLoc(this.sceneProg, 'u_faceArray'), 4);
    gl.uniform1f(this.uLoc(this.sceneProg, 'u_hasFaceArray'), this.faceLayerReady ? 1.0 : 0.0);

    gl.activeTexture(gl.TEXTURE5);
    gl.bindTexture(gl.TEXTURE_2D, realIntTex ?? this.dummyTex);
    gl.uniform1i(this.uLoc(this.sceneProg, 'u_realIntTex'), 5);
    gl.uniform1f(this.uLoc(this.sceneProg, 'u_hasRealIntTex'), realIntTex ? 1.0 : 0.0);

    gl.activeTexture(gl.TEXTURE6);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.pbrDiffArrayTex);
    gl.uniform1i(this.uLoc(this.sceneProg, 'u_pbrDiffArray'), 6);
    gl.uniform1i(this.uLoc(this.sceneProg, 'u_pbrDiffMask'), this.pbrDiffMask);

    gl.activeTexture(gl.TEXTURE7);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.pbrNorArrayTex);
    gl.uniform1i(this.uLoc(this.sceneProg, 'u_pbrNorArray'), 7);
    gl.uniform1i(this.uLoc(this.sceneProg, 'u_pbrNorMask'), this.pbrNorMask);

    gl.activeTexture(gl.TEXTURE8);
    gl.bindTexture(gl.TEXTURE_2D, this.envHdriTex ?? this.dummyTex);
    gl.uniform1i(this.uLoc(this.sceneProg, 'u_envHdri'), 8);
    gl.uniform1f(this.uLoc(this.sceneProg, 'u_hasEnvHdri'), this.hasEnvHdri && this.envHdriTex ? 1.0 : 0.0);

    const scModelLoc = this.uLoc(this.sceneProg, 'u_model');
    const scNormLoc = this.uLoc(this.sceneProg, 'u_normalMat');
    const scInstLoc = this.uLoc(this.sceneProg, 'u_instanced');
    const scDitherLoc = this.uLoc(this.sceneProg, 'u_lodDither');
    const scKeyLoc = this.uLoc(this.sceneProg, 'u_keyLerp');
    gl.uniform1f(scInstLoc, 0.0);
    gl.uniform1f(scDitherLoc, 0.0);
    gl.uniform1f(scKeyLoc, 0.0);

    const drawSceneMesh = (
      gpu: GpuMesh,
      model: Mat4,
      nMat: Float32Array,
      offsetX = 0,
      vao?: WebGLVertexArrayObject,
    ) => {
      if (gpu.indexCount <= 0) return;
      gl.uniformMatrix4fv(scModelLoc, false, model);
      gl.uniformMatrix3fv(scNormLoc, false, nMat);
      gl.bindVertexArray(vao ?? gpu.vao);
      const chunks = gpu.chunks;
      if (!sc.isOutdoor || !chunks || chunks.length <= 1) {
        gl.drawElements(gl.TRIANGLES, gpu.indexCount, gl.UNSIGNED_INT, 0);
        drawCalls++;
        verts += gpu.indexCount;
        return;
      }
      // RS-120 (N3): Frustum-test each spatial chunk (with 2.5m guard margin) and coalesce contiguous visible ranges!
      let runStartByte = -1;
      let runCount = 0;
      const wMin: Vec3 = [0, 0, 0];
      const wMax: Vec3 = [0, 0, 0];
      for (let ci = 0; ci < chunks.length; ci++) {
        const ch = chunks[ci];
        const cMin = ch.min ?? ch.aabbMin;
        const cMax = ch.max ?? ch.aabbMax;
        wMin[0] = cMin[0] + offsetX;
        wMin[1] = cMin[1];
        wMin[2] = cMin[2];
        wMax[0] = cMax[0] + offsetX;
        wMax[1] = cMax[1];
        wMax[2] = cMax[2];
        const byteOff = ch.indexByteOffset ?? ch.indexOffset * 4;
        if (aabbIntersectsFrustum(wMin, wMax, frustumPlanes, 2.5) || isAabbInFrustum(cMin, cMax, frustumPlanes, offsetX)) {
          if (runStartByte < 0) {
            runStartByte = byteOff;
            runCount = ch.indexCount;
          } else if (runStartByte + runCount * 4 === byteOff) {
            runCount += ch.indexCount;
          } else {
            gl.drawElements(gl.TRIANGLES, runCount, gl.UNSIGNED_INT, runStartByte);
            drawCalls++;
            verts += runCount;
            runStartByte = byteOff;
            runCount = ch.indexCount;
          }
        } else if (runCount > 0) {
          gl.drawElements(gl.TRIANGLES, runCount, gl.UNSIGNED_INT, runStartByte);
          drawCalls++;
          verts += runCount;
          runStartByte = -1;
          runCount = 0;
        }
      }
      if (runCount > 0) {
        gl.drawElements(gl.TRIANGLES, runCount, gl.UNSIGNED_INT, runStartByte);
        drawCalls++;
        verts += runCount;
      }
    };

    drawSceneMesh(this.staticGpu, groundMat, idNorm, groundSnapX);
    drawSceneMesh(this.dynGpu, idMat, idNorm);
    let lastDither = 0;
    let lastKey = 0;
    this.perf.blends = 0;
    for (const ad of this.frameActorDraws) {
      if (ad.lodDither !== lastDither) {
        gl.uniform1f(scDitherLoc, ad.lodDither);
        lastDither = ad.lodDither;
      }
      if (ad.keyLerp !== lastKey) {
        gl.uniform1f(scKeyLoc, ad.keyLerp);
        lastKey = ad.keyLerp;
      }
      if (ad.keyLerp > 0) this.perf.blends++;
      drawSceneMesh(ad.gpu, ad.model, ad.norm, 0, ad.blendVao ?? undefined);
    }
    if (lastDither !== 0) {
      gl.uniform1f(scDitherLoc, 0.0);
    }
    if (lastKey !== 0) {
      gl.uniform1f(scKeyLoc, 0.0);
    }
    const scInst = this.crowdInstancer.draw(gl, scInstLoc);
    drawCalls += scInst.drawCalls;
    verts += scInst.verts;
    this.perf.drawMs = nowMs() - drawT0;
    if (this.scrollGpu.indexCount > 0) {
      for (const k of [-1, 0, 1]) {
        const cellX = (baseCell + k) * tileW;
        const m = mat4TRS(cellX, 0, 0);
        drawSceneMesh(this.scrollGpu, m, idNorm, cellX);
      }
    }
    if (mrtActive) {
      // Switch back to COLOR_ATTACHMENT0 so additive transparent volumetrics/particles preserve surface normals & roughness!
      gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
    }
    pMs.scene = nowMs() - sceneT0;

    // --- 2c. Additive Volumetric Light Shafts / God Rays ---
    const volT0 = nowMs();
    const showVol =
      tierSpec.volumetric &&
      !isLightsOut &&
      (!sc.isOutdoor || nightLamps > 0.005 || sky.dusk > 0.32);
    if (showVol && (this.volGpu.indexCount > 0 || this.scrollVolGpu.indexCount > 0)) {
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      gl.depthMask(false);
      gl.enable(gl.CULL_FACE);
      gl.cullFace(gl.BACK);

      gl.useProgram(this.volProg);
      gl.uniformMatrix4fv(this.uLoc(this.volProg, 'u_viewProj'), false, viewProj);
      gl.uniform3fv(this.uLoc(this.volProg, 'u_camPos'), camPos);
      gl.uniform1f(this.uLoc(this.volProg, 'u_time'), input.t);
      gl.uniform1f(this.uLoc(this.volProg, 'u_nightLamps'), nightLamps);
      gl.uniform1f(this.uLoc(this.volProg, 'u_isOutdoor'), sc.isOutdoor ? 1.0 : 0.0);
      gl.uniform1f(this.uLoc(this.volProg, 'u_dusk'), sky.dusk);
      gl.uniform1f(this.uLoc(this.volProg, 'u_daylight'), sky.daylight);
      const volModelLoc = this.uLoc(this.volProg, 'u_model');

      if (this.volGpu.indexCount > 0) {
        gl.uniformMatrix4fv(volModelLoc, false, idMat);
        gl.bindVertexArray(this.volGpu.vao);
        gl.drawElements(gl.TRIANGLES, this.volGpu.indexCount, gl.UNSIGNED_INT, 0);
        drawCalls++;
        verts += this.volGpu.indexCount;
      }
      if (this.scrollVolGpu.indexCount > 0) {
        gl.bindVertexArray(this.scrollVolGpu.vao);
        for (const k of [-1, 0, 1]) {
          const volCellX = (baseCell + k) * tileW;
          if (!aabbIntersectsFrustum([volCellX - tileW * 0.5, 0, -4.5], [volCellX + tileW * 0.5, 3.6, 2.2], frustumPlanes, 1.5)) {
            continue;
          }
          gl.uniformMatrix4fv(volModelLoc, false, mat4TRS(volCellX, 0, 0));
          gl.drawElements(gl.TRIANGLES, this.scrollVolGpu.indexCount, gl.UNSIGNED_INT, 0);
          drawCalls++;
          verts += this.scrollVolGpu.indexCount;
        }
      }
    }
    pMs.volumetric = nowMs() - volT0;

    // --- 2d. Stateful 3D Physics Particles (Gravity Rain + Ground Splashes, Buoyant Steam, Dust, Fireflies) ---
    const partT0 = nowMs();
    const pCount = this.physics.stepParticles(this.partData, 420, input.dt, input.t, {
      isOutdoor: sc.isOutdoor,
      isRaining: input.isRaining,
      isSnowing: snowing,
      windMph: input.windMph,
      emitters: sc.emitters,
      dynamicSteams,
      dynamicDrips,
    });
    // T1: projectiles ride the same additive point-sprite batch, after the weather points.
    const pointCount =
      pCount + this.physics.packProjectilePoints(this.partData, Math.max(0, 420 - pCount), pCount);
    if (pointCount > 0) {
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
      gl.depthMask(false);
      gl.useProgram(this.partProg);
      gl.uniformMatrix4fv(this.uLoc(this.partProg, 'u_viewProj'), false, viewProj);
      gl.uniform1f(this.uLoc(this.partProg, 'u_dpr'), this.dpr);
      gl.bindVertexArray(this.partVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.partVbo);
      gl.bufferData(gl.ARRAY_BUFFER, this.partData.subarray(0, pointCount * 9), gl.DYNAMIC_DRAW);
      gl.drawArrays(gl.POINTS, 0, pointCount);
      drawCalls++;
      verts += pointCount;
    }

    gl.disable(gl.BLEND);
    gl.depthMask(true);
    gl.bindVertexArray(null);

    // Resolve Hardware 4x MSAA Color & Depth into Resolved Texture FBO
    if (this.fboReady && this.useMsaa && this.msaaSceneFbo && this.sceneFbo) {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.msaaSceneFbo);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.sceneFbo);
      gl.blitFramebuffer(0, 0, this.width, this.height, 0, 0, this.width, this.height, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      if (this.sceneDepthTex) {
        gl.blitFramebuffer(0, 0, this.width, this.height, 0, 0, this.width, this.height, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
      }
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    }
    pMs.particles = nowMs() - partT0;

    // ==================== PASS 3: REAL DEPTH-BUFFER SSAO + BILATERAL BLUR ====================
    if (this.fboReady && this.sceneColorTex && this.bloomFboA && this.bloomTexA && this.bloomFboB && this.bloomTexB) {
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.CULL_FACE);
      gl.bindVertexArray(this.emptyVao);

      const ssaoT0 = nowMs();
      const runAo = Boolean(
        tierSpec.ssao &&
          this.aoReady &&
          this.sceneDepthTex &&
          this.aoFboA &&
          this.aoTexA &&
          this.aoFboB &&
          this.aoTexB,
      );
      if (runAo) {
        // 3a. Half-res Combined Dual-Scale GTAO (.a) + Screen-Space Raymarched Reflections (.rgb)
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.aoFboA);
        gl.viewport(0, 0, this.bloomW, this.bloomH);
        gl.useProgram(this.ssaoProg);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.sceneDepthTex);
        gl.uniform1i(this.uLoc(this.ssaoProg, 'u_depthTex'), 0);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, this.sceneNormRoughTex ?? this.dummyTex);
        gl.uniform1i(this.uLoc(this.ssaoProg, 'u_normRoughTex'), 1);
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, this.sceneColorTex);
        gl.uniform1i(this.uLoc(this.ssaoProg, 'u_sceneTex'), 2);
        gl.uniformMatrix4fv(this.uLoc(this.ssaoProg, 'u_view'), false, view);
        gl.uniformMatrix4fv(this.uLoc(this.ssaoProg, 'u_invProj'), false, invProj);
        gl.uniformMatrix4fv(this.uLoc(this.ssaoProg, 'u_proj'), false, proj);
        gl.uniform2f(this.uLoc(this.ssaoProg, 'u_texel'), 1 / this.width, 1 / this.height);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        drawCalls++;
        verts += 3;

        // 3b. Depth + Normal-Aware 5x5 Contact-Hardening Bilateral Blur: aoA -> aoB
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.aoFboB);
        gl.useProgram(this.ssaoBlurProg);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.aoTexA);
        gl.uniform1i(this.uLoc(this.ssaoBlurProg, 'u_aoTex'), 0);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, this.sceneDepthTex);
        gl.uniform1i(this.uLoc(this.ssaoBlurProg, 'u_depthTex'), 1);
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, this.sceneNormRoughTex ?? this.dummyTex);
        gl.uniform1i(this.uLoc(this.ssaoBlurProg, 'u_normRoughTex'), 2);
        gl.uniform2f(this.uLoc(this.ssaoBlurProg, 'u_texel'), 1 / this.bloomW, 1 / this.bloomH);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        drawCalls++;
        verts += 3;
      }
      pMs.ssao = nowMs() - ssaoT0;

      // ==================== PASS 4: DUAL-CYCLE WIDE HDR BLOOM ====================
      const bloomT0 = nowMs();
      if (tierSpec.bloom) {
        // 4a. Karis anti-firefly bright-pass extract into Bloom A (half-res)
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.bloomFboA);
        gl.viewport(0, 0, this.bloomW, this.bloomH);
        gl.useProgram(this.blurProg);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.sceneColorTex);
        gl.uniform1i(this.uLoc(this.blurProg, 'u_tex'), 0);
        gl.uniform2f(this.uLoc(this.blurProg, 'u_texel'), 1 / this.width, 1 / this.height);
        gl.uniform2f(this.uLoc(this.blurProg, 'u_dir'), 1, 0);
        gl.uniform1f(this.uLoc(this.blurProg, 'u_threshold'), this.useHdrFbo ? 0.94 : 0.76);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        drawCalls++;
        verts += 3;

        // 4b. Wide 11-tap separable Gaussian blur (keeps total frame drawCalls <= BUDGET.maxDrawCalls=24)
        const radiusMul = 1.35;
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.bloomFboB);
        gl.bindTexture(gl.TEXTURE_2D, this.bloomTexA);
        gl.uniform2f(this.uLoc(this.blurProg, 'u_texel'), radiusMul / this.bloomW, radiusMul / this.bloomH);
        gl.uniform2f(this.uLoc(this.blurProg, 'u_dir'), 1, 0);
        gl.uniform1f(this.uLoc(this.blurProg, 'u_threshold'), 0.0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        drawCalls++;
        verts += 3;

        gl.bindFramebuffer(gl.FRAMEBUFFER, this.bloomFboA);
        gl.bindTexture(gl.TEXTURE_2D, this.bloomTexB);
        gl.uniform2f(this.uLoc(this.blurProg, 'u_dir'), 0, 1);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        drawCalls++;
        verts += 3;
      }
      pMs.bloom = nowMs() - bloomT0;

      // ==================== PASS 5: GTAO/SSR + 35mm BOKEH DOF + FXAA/CAS + AGX COMPOSITE ====================
      const compT0 = nowMs();
      const stormFlash = computeStormFlash(input.t, input.isRaining, input.weatherCode, input.reduceMotion);
      const focusDist = Math.hypot(
        target[0] - camPos[0],
        target[1] - camPos[1],
        target[2] - camPos[2],
      );
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, this.width, this.height);
      gl.useProgram(this.compProg);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.sceneColorTex);
      gl.uniform1i(this.uLoc(this.compProg, 'u_sceneTex'), 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.bloomTexA);
      gl.uniform1i(this.uLoc(this.compProg, 'u_bloomTex'), 1);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, runAo ? this.aoTexB : this.sceneColorTex);
      gl.uniform1i(this.uLoc(this.compProg, 'u_aoTex'), 2);
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, this.sceneDepthTex ?? this.dummyTex);
      gl.uniform1i(this.uLoc(this.compProg, 'u_depthTex'), 3);
      gl.uniform2f(this.uLoc(this.compProg, 'u_texel'), 1 / this.width, 1 / this.height);
      gl.uniform1f(
        this.uLoc(this.compProg, 'u_bloomStrength'),
        tierSpec.bloom ? (sc.signIsNeon ? 0.50 : 0.36) : 0.0,
      );
      const cutSmooth = this.sceneCutFade * this.sceneCutFade * (3.0 - 2.0 * this.sceneCutFade);
      const effExposure = sky.exposure * (1.0 - 0.28 * cutSmooth);
      gl.uniform1f(this.uLoc(this.compProg, 'u_exposure'), effExposure);
      gl.uniform1f(this.uLoc(this.compProg, 'u_daylight'), sky.daylight);
      gl.uniform1f(this.uLoc(this.compProg, 'u_dusk'), sky.dusk);
      gl.uniform1f(this.uLoc(this.compProg, 'u_wetness'), sc.isOutdoor ? this.wetness : 0.0);
      gl.uniform1f(this.uLoc(this.compProg, 'u_aoEnabled'), runAo ? 1.0 : 0.0);
      gl.uniform1f(this.uLoc(this.compProg, 'u_flash'), stormFlash);
      gl.uniform1f(this.uLoc(this.compProg, 'u_focusDist'), focusDist);
      gl.uniform1f(
        this.uLoc(this.compProg, 'u_dofAmount'),
        this.camMode === 'close' && this.sceneDepthTex ? 1.0 : 0.0,
      );
      gl.uniform1f(this.uLoc(this.compProg, 'u_near'), 0.15);
      gl.uniform1f(this.uLoc(this.compProg, 'u_far'), 95.0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      drawCalls++;
      verts += 3;
      pMs.composite = nowMs() - compT0;

      gl.bindVertexArray(null);
      gl.enable(gl.DEPTH_TEST);
    }

    // ---------- Story I1 + RS-101/RS-102 + W-S1: Budgets, Quality Tiers & Streaming Telemetry ----------
    const frameMs = nowMs() - frameT0;
    this.perf.frameMs = frameMs;
    this.perf.actors = actors.length;
    this.perfHistBuild.push(this.perf.buildMs);
    if (this.perfHistBuild.length > PERF_HIST) this.perfHistBuild.shift();
    this.perfHistFrame.push(frameMs);
    if (this.perfHistFrame.length > PERF_HIST) this.perfHistFrame.shift();

    // Advance hysteresis quality tier after 8 initial warmup frames so shader link spikes don't downshift.
    if (this.frameNo > 8 || parseQualityTierOverride(this.tierOverride)) {
      stepQualityTierInPlace(this.tierState, frameMs, this.tierOverride);
    }

    const streamSnap = this.streamRecorder.recordFrame({
      tSec: input.t,
      frameMs,
      cell: baseCell,
      sceneRebuilt,
      actorRebuilds: this.frameRebuilds,
      actorCacheSize: this.actorCache.size,
      texCacheSize: this.realTexLru.size,
    });
    this.gpuBytesOut.static =
      this.staticGpu.byteSize +
      (this.scrollGpu.indexCount > 0 ? this.scrollGpu.byteSize : 0) +
      this.crowdInstancer.gpuBytes();
    this.gpuBytesOut.vol =
      (this.volGpu.indexCount > 0 ? this.volGpu.byteSize : 0) +
      (this.scrollVolGpu.indexCount > 0 ? this.scrollVolGpu.byteSize : 0);
    this.gpuBytesOut.textures = this.realTexLru.bytes + this.signTexBytes;
    (
      streamSnap as StageStreamSnapshot & {
        gpuBytes: { static: number; vol: number; textures: number };
      }
    ).gpuBytes = this.gpuBytesOut;

    if (typeof window !== 'undefined') {
      const g = window as unknown as {
        __stagePerf?: StagePerfReport;
        __stageStream?: StageStreamSnapshot;
        __stageCam?: Record<string, unknown>;
      };
      const rebuildsPerSec = this.rebuildsPerSec();
      const buildP95 = round2(p95(this.perfHistBuild));
      const frameP95 = round2(p95(this.perfHistFrame));

      // Mutate reused passMsOut & perfReportOut in-place (zero per-frame allocations!).
      this.passMsOut.shadow = round2(pMs.shadow);
      this.passMsOut.sky = round2(pMs.sky);
      this.passMsOut.scene = round2(pMs.scene);
      this.passMsOut.volumetric = round2(pMs.volumetric);
      this.passMsOut.particles = round2(pMs.particles);
      this.passMsOut.ssao = round2(pMs.ssao);
      this.passMsOut.bloom = round2(pMs.bloom);
      this.passMsOut.composite = round2(pMs.composite);

      const out = this.perfReportOut;
      out.buildMs = round2(this.perf.buildMs);
      out.uploadMs = round2(this.perf.uploadMs);
      out.drawMs = round2(this.perf.drawMs);
      out.frameMs = round2(frameMs);
      out.actors = this.perf.actors;
      out.rebuilds = this.perf.rebuilds;
      out.rebuildsPerSec = rebuildsPerSec;
      out.blends = this.perf.blends;
      out.buildP95Ms = buildP95;
      out.frameP95Ms = frameP95;
      out.drawCalls = drawCalls;
      out.verts = verts;
      out.dpr = round2(this.dpr);
      out.tier = this.tierState.tier;
      g.__stagePerf = out;
      g.__stageStream = streamSnap;

      // H6 QA hook: live camera state mutated in-place (zero allocations)
      this.camTargetOut[0] = round2(target[0]);
      this.camTargetOut[1] = round2(target[1]);
      this.camTargetOut[2] = round2(target[2]);
      const camOut = this.camReportOut;
      camOut.mode = this.camMode;
      camOut.az = round2(this.az);
      camOut.el = round2(this.el);
      camOut.dist = round2(this.dist);
      camOut.starFramed = framingDist != null;
      camOut.reduceMotion = input.reduceMotion;
      (g as unknown as { __stageCam?: Record<string, unknown> }).__stageCam = camOut;

      if (this.perfChip && input.t - this.perfChipAt >= 0.5) {
        this.perfChipAt = input.t;
        this.perfChip.textContent =
          `stage perf · tier ${out.tier} · dpr ${out.dpr.toFixed(2)}\n` +
          `frame   ${out.frameMs.toFixed(2)} / ${BUDGET.frameMs} ms (p95 ${frameP95.toFixed(2)})\n` +
          `passes  sh ${this.passMsOut.shadow.toFixed(2)}/${BUDGET.shadowMs} · sc ${this.passMsOut.scene.toFixed(2)}/${BUDGET.sceneMs} · vol ${this.passMsOut.volumetric.toFixed(2)}/${BUDGET.volumetricMs}\n` +
          `        pt ${this.passMsOut.particles.toFixed(2)}/${BUDGET.particlesMs} · ao ${this.passMsOut.ssao.toFixed(2)}/${BUDGET.ssaoMs} · bl ${this.passMsOut.bloom.toFixed(2)}/${BUDGET.bloomMs} · cp ${this.passMsOut.composite.toFixed(2)}/${BUDGET.compositeMs}\n` +
          `draws   ${drawCalls}/${BUDGET.maxDrawCalls} · verts ${verts} · actors ${out.actors}\n` +
          `build   ${out.buildMs.toFixed(2)} ms (p95 ${buildP95.toFixed(2)}) · rebuild ${out.rebuilds} (${rebuildsPerSec}/s) · fade ${out.blends}\n` +
          `stream  cell ${streamSnap.activeCell} (vis ${streamSnap.cellsVisited}) · hitches ${streamSnap.hitchCount}${streamSnap.roam ? ` · roam ${streamSnap.path}` : ''}`;
      }
    }

    return overlays;
  }

  private populateParticles(input: StageFrameInput, sc: BuiltScene3D, dynamicSteams: Vec3[]): number {
    const out = this.partData;
    let n = 0;
    const maxP = 320;
    const t = input.t;

    const push = (x: number, y: number, z: number, size: number, r: number, g: number, b: number, a: number, kind: number) => {
      if (n >= maxP) return;
      const o = n * 9;
      out[o] = x;
      out[o + 1] = y;
      out[o + 2] = z;
      out[o + 3] = size;
      out[o + 4] = r;
      out[o + 5] = g;
      out[o + 6] = b;
      out[o + 7] = a;
      out[o + 8] = kind;
      n++;
    };

    // 1. Outdoor 3D Slanted Rain Streaks
    if (sc.isOutdoor && input.isRaining) {
      for (let i = 0; i < 140; i++) {
        const s1 = hashFloat(i * 19 + 1);
        const s2 = hashFloat(i * 37 + 7);
        const s3 = hashFloat(i * 53 + 13);
        const fall = (t * (6.5 + s3 * 2.5) + s2 * 7.0) % 6.2;
        const rx = (s1 - 0.5) * 14.0 - fall * (0.22 + input.windMph * 0.012);
        const ry = 5.8 - fall;
        const rz = (s3 - 0.5) * 9.0;
        push(rx, ry, rz, 14.0, 0.72, 0.86, 1.0, 0.48, 1.0);
      }
    }

    // 2. Scene Emitters: Steam, Warm Indoor Dust Motes, Evening Park Fireflies
    for (let e = 0; e < sc.emitters.length; e++) {
      const em = sc.emitters[e];
      if (em.kind === 'steam') {
        for (let i = 0; i < 12; i++) {
          const p = (t * 0.55 + i / 12 + e * 0.3) % 1.0;
          const sx = em.pos[0] + Math.sin(t * 2.4 + i * 1.7) * 0.08 * p;
          const sy = em.pos[1] + p * 0.75;
          const sz = em.pos[2] + Math.cos(t * 2.0 + i) * 0.05 * p;
          push(sx, sy, sz, 11.0 + p * 12.0, 0.92, 0.94, 0.98, (1.0 - p) * 0.34, 2.0);
        }
      } else if (em.kind === 'dust') {
        for (let i = 0; i < 18; i++) {
          const r1 = hashFloat(i * 23 + e * 71);
          const r2 = hashFloat(i * 41 + e * 97);
          const r3 = hashFloat(i * 67 + e * 13);
          const dx = em.pos[0] + (r1 - 0.5) * 4.2 + Math.sin(t * 0.45 + i) * 0.25;
          const dy = 0.55 + ((r2 * 2.6 + t * 0.08) % 2.8);
          const dz = em.pos[2] + (r3 - 0.5) * 2.6;
          const tw = 0.45 + 0.55 * Math.sin(t * 1.6 + i * 2.3);
          push(dx, dy, dz, 4.5, 1.0, 0.88, 0.65, 0.38 * tw, 0.0);
        }
      } else if (em.kind === 'firefly') {
        for (let i = 0; i < 14; i++) {
          const r1 = hashFloat(i * 31 + e * 59);
          const r2 = hashFloat(i * 47 + e * 83);
          const r3 = hashFloat(i * 73 + e * 17);
          const fx = em.pos[0] + (r1 - 0.5) * 5.2 + Math.sin(t * 0.9 + i * 2.1) * 0.45;
          const fy = 0.45 + r2 * 1.65 + Math.cos(t * 1.2 + i) * 0.22;
          const fz = em.pos[2] + (r3 - 0.5) * 3.8;
          const pulse = Math.pow(0.5 + 0.5 * Math.sin(t * 2.8 + i * 3.7), 2.5);
          push(fx, fy, fz, 7.5, 0.92, 1.0, 0.42, 0.85 * pulse, 0.0);
        }
      }
    }

    // 3. Handheld Coffee Mug Steam
    for (let s = 0; s < dynamicSteams.length; s++) {
      const orig = dynamicSteams[s];
      for (let i = 0; i < 6; i++) {
        const p = (t * 0.65 + i / 6) % 1.0;
        push(
          orig[0] + Math.sin(t * 3.0 + i) * 0.03 * p,
          orig[1] + p * 0.36,
          orig[2],
          7.0 + p * 7.0,
          0.95,
          0.96,
          1.0,
          (1.0 - p) * 0.32,
          2.0,
        );
      }
    }

    return n;
  }

  private evictRealTexturesIfNeeded(): void {
    const cap = Math.max(0, REAL_TEX_BUDGET_BYTES - this.signTexBytes);
    if (this.realTexLru.bytes <= cap) return;
    const gl = this.gl;
    this.realTexLru.evictToBudget(cap, this.activeTexUrlsScratch, (tex) => {
      gl.deleteTexture(tex);
    });
  }

  private getRealPhotoTexture(url?: string | null): WebGLTexture | null {
    if (!url || typeof Image === 'undefined') return null;
    const hit = this.realTexLru.touch(url, this.frameNo);
    if (hit) return hit;
    if (this.realTexLoading.has(url)) return null;
    this.realTexLoading.add(url);

    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      this.realTexLoading.delete(url);
      if (this.disposed) return;
      const gl = this.gl;
      const tex = gl.createTexture();
      if (!tex) return;
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      if (this.anisoExt && this.maxAniso > 1) {
        gl.texParameterf(gl.TEXTURE_2D, this.anisoExt.TEXTURE_MAX_ANISOTROPY_EXT, this.maxAniso);
      }
      const approxBytes = estimateRgbaMipBytes(img.naturalWidth || img.width, img.naturalHeight || img.height);
      this.realTexLru.set(url, tex, approxBytes, this.frameNo);
      this.evictRealTexturesIfNeeded();
    };
    img.onerror = () => {
      this.realTexLoading.delete(url);
    };
    img.src = url;
    return null;
  }

  private preloadPbrArrays(): void {
    if (typeof Image === 'undefined') return;
    const sz = this.pbrTexSize;
    const layers: { dir: string; hasDiff: boolean }[] = [
      { dir: 'brick', hasDiff: true },
      { dir: 'plaster', hasDiff: true },
      { dir: 'wood', hasDiff: true },
      { dir: 'asphalt', hasDiff: true },
      { dir: 'fabric', hasDiff: true },
      { dir: 'concrete', hasDiff: true },
      { dir: 'bark', hasDiff: true },
      { dir: 'stone', hasDiff: true },
    ];

    for (let layer = 0; layer < layers.length; layer++) {
      const { dir, hasDiff } = layers[layer];
      if (hasDiff) {
        const diffImg = new Image();
        diffImg.crossOrigin = 'anonymous';
        diffImg.onload = () => {
          if (this.disposed || !this.pbrScratchCtx) return;
          this.pbrScratchCtx.clearRect(0, 0, sz, sz);
          this.pbrScratchCtx.drawImage(diffImg, 0, 0, sz, sz);
          const gl = this.gl;
          gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.pbrDiffArrayTex);
          gl.texSubImage3D(
            gl.TEXTURE_2D_ARRAY,
            0,
            0,
            0,
            layer,
            sz,
            sz,
            1,
            gl.RGBA,
            gl.UNSIGNED_BYTE,
            this.pbrScratchCanvas,
          );
          gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
          gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
          this.pbrDiffMask |= 1 << layer;
        };
        diffImg.src = `/world/pbr/${dir}/diff.jpg`;
      }

      const norImg = new Image();
      norImg.crossOrigin = 'anonymous';
      norImg.onload = () => {
        if (this.disposed) return;
        this.pbrNorImgs[layer] = norImg;
        this.uploadPbrNorLayer(layer);
      };
      norImg.src = `/world/pbr/${dir}/nor.jpg`;

      const roughImg = new Image();
      roughImg.crossOrigin = 'anonymous';
      roughImg.onload = () => {
        if (this.disposed) return;
        this.pbrRoughImgs[layer] = roughImg;
        if (this.pbrNorImgs[layer]) {
          this.uploadPbrNorLayer(layer);
        }
      };
      roughImg.src = `/world/pbr/${dir}/rough.jpg`;
    }
  }

  private uploadPbrNorLayer(layer: number): void {
    const norImg = this.pbrNorImgs[layer];
    if (!norImg || !this.pbrScratchCtx || this.disposed) return;
    const sz = this.pbrTexSize;

    this.pbrScratchCtx.clearRect(0, 0, sz, sz);
    this.pbrScratchCtx.drawImage(norImg, 0, 0, sz, sz);
    const norData = this.pbrScratchCtx.getImageData(0, 0, sz, sz);
    const dst = norData.data;

    const roughImg = this.pbrRoughImgs[layer];
    if (roughImg && this.pbrRoughCtx) {
      this.pbrRoughCtx.clearRect(0, 0, sz, sz);
      this.pbrRoughCtx.drawImage(roughImg, 0, 0, sz, sz);
      const roughData = this.pbrRoughCtx.getImageData(0, 0, sz, sz).data;
      for (let px = 0, len = dst.length; px < len; px += 4) {
        dst[px + 3] = (roughData[px] * 77 + roughData[px + 1] * 150 + roughData[px + 2] * 29) >> 8;
      }
    } else {
      for (let px = 3, len = dst.length; px < len; px += 4) {
        dst[px] = 180;
      }
    }

    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.pbrNorArrayTex);
    gl.texSubImage3D(
      gl.TEXTURE_2D_ARRAY,
      0,
      0,
      0,
      layer,
      sz,
      sz,
      1,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      norData,
    );
    gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
    this.pbrNorMask |= 1 << layer;
  }

  private preloadEnvHdri(): void {
    if (typeof fetch === 'undefined') return;
    fetch('/world/hdri/env.hdr')
      .then((res) => (res.ok ? res.arrayBuffer() : null))
      .then((buf) => {
        if (!buf || this.disposed) return;
        const decoded = decodeRadianceHdrToRgbmMips(buf, 8.0);
        if (!decoded || decoded.mips.length === 0 || this.disposed) return;
        const gl = this.gl;
        const tex = gl.createTexture();
        if (!tex) return;
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
        for (let level = 0; level < decoded.mips.length; level++) {
          const mip = decoded.mips[level];
          gl.texImage2D(
            gl.TEXTURE_2D,
            level,
            gl.RGBA8,
            mip.width,
            mip.height,
            0,
            gl.RGBA,
            gl.UNSIGNED_BYTE,
            mip.data,
          );
        }
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.bindTexture(gl.TEXTURE_2D, null);
        if (this.envHdriTex) {
          gl.deleteTexture(this.envHdriTex);
        }
        this.envHdriTex = tex;
        this.hasEnvHdri = true;
      })
      .catch(() => {
        // Analytical sky IBL remains active if env.hdr is unavailable in offline/test environments.
      });
  }

  // ---------- Story I1: per-actor character mesh cache + rebuild budget ----------

  /** Drop every cached actor mesh (scene change or dispose) and recycle their VAOs. */
  private clearActorCache(): void {
    for (const entry of this.actorCache.values()) {
      deleteGpuMesh(this.gl, entry.gpu);
      deleteGpuMesh(this.gl, entry.nextGpu);
      this.gl.deleteVertexArray(entry.blendVao);
    }
    this.actorCache.clear();
    for (const gpu of this.gpuPool) deleteGpuMesh(this.gl, gpu);
    this.gpuPool.length = 0;
    this.frameActorDraws.length = 0;
    this.rebuildBudget.reset();
  }

  /** Character-mesh rebuilds inside the rolling 1 s window. */
  private rebuildsPerSec(): number {
    return this.rebuildBudget.count(nowMs());
  }

  /** Claim one rebuild slot if the rolling-second budget still has room. */
  private rebuildAllowed(now: number): boolean {
    return this.rebuildBudget.tryClaim(now);
  }

  /** Drop one actor's keyframes and blend VAO (LRU eviction). */
  private evictActor(id: string): void {
    const e = this.actorCache.get(id);
    if (!e) return;
    deleteGpuMesh(this.gl, e.gpu);
    deleteGpuMesh(this.gl, e.nextGpu);
    this.gl.deleteVertexArray(e.blendVao);
    this.actorCache.delete(id);
  }

  /** Keep the cache under ACTOR_CACHE_CAP by evicting the least recently drawn actor. */
  private trimActorCache(): void {
    if (this.actorCache.size < ACTOR_CACHE_CAP) return;
    let oldestId = '';
    let oldestFrame = Infinity;
    for (const [k, v] of this.actorCache) {
      if (v.lastFrame < oldestFrame) {
        oldestFrame = v.lastFrame;
        oldestId = k;
      }
    }
    if (oldestId) this.evictActor(oldestId);
  }

  /** Build one character in local space and upload it into a recycled GPU buffer. */
  private buildActorKeyframe(spec: CharacterDrawSpec, t: number) {
    const buildT0 = nowMs();
    const mb = this.cacheBuilder;
    mb.clear();
    const built = appendCharacter3D(mb, localBuildSpec({ ...spec, t }));
    const gpu = this.gpuPool.pop() ?? createGpuMesh(this.gl, true);
    uploadGpuMesh(this.gl, gpu, mb.build(), true);
    this.perf.buildMs = nowMs() - buildT0;
    return { gpu, built };
  }

  /** Cross-fade weight of the actor's in-flight keyframe blend (0 = settled). */
  private actorBlendLerp(e: ActorCacheEntry, now: number): number {
    if (!e.nextGpu) return 0;
    return keyBlendWeight(now - e.blendStartMs, e.blendWindowMs);
  }

  /** Adopt the pending keyframe as the current one (the cross-fade reached it). */
  private promoteActorKeyframe(e: ActorCacheEntry): void {
    if (!e.nextGpu) return;
    deleteGpuMesh(this.gl, e.gpu);
    e.gpu = e.nextGpu;
    e.key = e.nextKey;
    e.nextGpu = null;
    e.nextKey = '';
  }

  /** Build the next keyframe and start fading the current pose into it. */
  private installActorKeyframe(
    e: ActorCacheEntry,
    spec: CharacterDrawSpec,
    t: number,
    key: string,
    now: number,
  ): void {
    const built = this.buildActorKeyframe(spec, t);
    this.perf.rebuilds++;
    this.frameRebuilds++;
    e.localHead = built.built.headPos;
    e.localAabbMin = built.built.aabbMin;
    e.localAabbMax = built.built.aabbMax;
    e.localSteam = built.built.steamOrigin ?? null;
    e.localBreath = built.built.breathOrigin ?? null;

    if (built.gpu.vertexCount !== e.gpu.vertexCount || built.gpu.indexHash !== e.gpu.indexHash) {
      // Different topology (pose / wardrobe / LOD change): a hard cut is correct — fading
      // between unrelated vertex layouts has no meaning.
      deleteGpuMesh(this.gl, e.gpu);
      e.gpu = built.gpu;
      e.key = key;
      e.nextGpu = null;
      e.nextKey = '';
      e.installedAtMs = now;
      e.blendWindowMs = 0;
      return;
    }

    // Fade over the interval keyframes actually arrive at (a walker's gait bucket lands
    // far more often than an idle-sway bucket), so each fade finishes before the next
    // keyframe: the drawn pose is continuous instead of stepping 2x a second.
    const interval = e.installedAtMs > 0 ? now - e.installedAtMs : T_BUCKET_S * 1000;
    const next = nextBlendWindowMs(e.blendEmaMs, interval);
    e.blendEmaMs = next.ema;
    e.blendWindowMs = next.window;
    e.blendStartMs = now;
    e.installedAtMs = now;
    e.nextGpu = built.gpu;
    e.nextKey = key;
    // Track the target key, not the still-displayed base: otherwise the next frame sees a
    // "newer keyframe" and promotes immediately, which turns every fade into a hard cut.
    e.key = key;
    updateBlendVao(this.gl, e.blendVao, e.gpu, e.nextGpu);
  }

  /**
   * Return this actor's cached local-space body mesh plus the weight of an in-flight
   * keyframe cross-fade. A t-bucket hands every resident a new baked pose twice a second;
   * swapping meshes on that frame was a visible step (blink, gaze, idle sway all snapped
   * in unison), so a new keyframe is faded in over the observed keyframe interval instead.
   * Rebuild cost is unchanged: exactly one build per key change, still budget-capped.
   * The caller places the mesh with a per-actor model matrix, so translation and yaw never
   * invalidate the cache.
   */
  private actorMeshFor(spec: CharacterDrawSpec, t: number): { entry: ActorCacheEntry; lerp: number } {
    const id = String(spec.channelNumber || spec.idx + 1);
    const key = characterCacheKey(spec);
    const now = nowMs();
    let e = this.actorCache.get(id);

    if (!e) {
      // First sighting: there is no previous keyframe to fade from.
      this.trimActorCache();
      this.rebuildAllowed(now);
      const built = this.buildActorKeyframe(spec, t);
      this.perf.rebuilds++;
      this.frameRebuilds++;
      e = {
        key,
        gpu: built.gpu,
        nextGpu: null,
        nextKey: '',
        blendVao: this.gl.createVertexArray()!,
        blendStartMs: now,
        blendWindowMs: 0,
        blendEmaMs: 0,
        installedAtMs: now,
        localHead: built.built.headPos,
        localAabbMin: built.built.aabbMin,
        localAabbMax: built.built.aabbMax,
        localSteam: built.built.steamOrigin ?? null,
        localBreath: built.built.breathOrigin ?? null,
        hScale: hScaleFor(spec),
        lastFrame: this.frameNo,
      };
      this.actorCache.set(id, e);
      return { entry: e, lerp: 0 };
    }

    e.lastFrame = this.frameNo;
    if (e.key === key) {
      const lerp = this.actorBlendLerp(e, now);
      // Fade finished: adopt the target as the base and free the old mesh.
      if (lerp >= 1) {
        this.promoteActorKeyframe(e);
        return { entry: e, lerp: 0 };
      }
      return { entry: e, lerp };
    }

    // A newer keyframe arrived. Adopt the in-flight target as the base (the pose is
    // already most of the way there) rather than stretching the fade to the bucket
    // length, which would leave fast animators trailing in slow motion.
    if (e.nextGpu) this.promoteActorKeyframe(e);
    if (e.key === key) return { entry: e, lerp: 0 };

    // Out of this frame's (and this second's) rebuild budget: hold the current pose.
    // One rebuild per frame keeps a single ~13 ms character build from stacking with
    // another; a brief hold reads as stillness, never as a pop.
    if (this.frameRebuilds >= 1 || !this.rebuildAllowed(now)) return { entry: e, lerp: 0 };

    this.installActorKeyframe(e, spec, t, key, now);
    return { entry: e, lerp: 0 };
  }

  private assignFaceSlot(slotIdx: number, ch: number): number {
    if (slotIdx < 0 || slotIdx >= 12 || !ch || typeof Image === 'undefined') return -1;
    const cached = this.faceImgCache.get(ch);
    if (cached) {
      if (this.faceLayerCh[slotIdx] !== ch && this.faceScratchCtx) {
        this.faceScratchCtx.clearRect(0, 0, 256, 256);
        this.faceScratchCtx.save();
        // Flip Y explicitly in 2D canvas so chin row -> t=0 and forehead row -> t=1 across all WebGL2 drivers
        this.faceScratchCtx.translate(0, 256);
        this.faceScratchCtx.scale(1, -1);
        this.faceScratchCtx.drawImage(cached, 0, 0, 256, 256);
        this.faceScratchCtx.restore();
        const gl = this.gl;
        gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.faceArrayTex);
        gl.texSubImage3D(
          gl.TEXTURE_2D_ARRAY,
          0,
          0,
          0,
          slotIdx,
          256,
          256,
          1,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          this.faceScratchCanvas,
        );
        this.faceLayerCh[slotIdx] = ch;
        this.faceLayerReady = true;
        this.faceMipDirty = true;
      }
      return slotIdx;
    }
    if (!this.faceImgLoading.has(ch)) {
      this.faceImgLoading.add(ch);
      const img = new Image();
      img.crossOrigin = 'anonymous';
      let triedFallback = false;
      img.onload = () => {
        this.faceImgLoading.delete(ch);
        if (!this.disposed) this.faceImgCache.set(ch, img);
      };
      img.onerror = () => {
        if (!triedFallback) {
          triedFallback = true;
          img.src = `/faces/${ch}.jpg`;
          return;
        }
        this.faceImgLoading.delete(ch);
      };
      img.src = `/faces/uv/${ch}.webp`;
    }
    return -1;
  }

  dispose(): void {
    this.disposed = true;
    if (this.perfChip) {
      this.perfChip.remove();
      this.perfChip = null;
    }
    const gl = this.gl;
    gl.deleteTexture(this.dummyTex);
    gl.deleteTexture(this.faceArrayTex);
    gl.deleteTexture(this.pbrDiffArrayTex);
    gl.deleteTexture(this.pbrNorArrayTex);
    if (this.envHdriTex) {
      gl.deleteTexture(this.envHdriTex);
      this.envHdriTex = null;
    }
    this.hasEnvHdri = false;
    this.pbrNorImgs.fill(null);
    this.pbrRoughImgs.fill(null);
    this.logoImgCache.clear();
    this.faceImgCache.clear();
    this.realTexLru.clear((tex) => {
      gl.deleteTexture(tex);
    });
    if (this.pendingGpuUpload) {
      for (let i = 0; i < this.pendingGpuUpload.oldGpus.length; i++) {
        deleteGpuMesh(gl, this.pendingGpuUpload.oldGpus[i]);
      }
      this.pendingGpuUpload = null;
    }
    this.crowdInstancer.dispose(gl);
    gl.deleteProgram(this.shadowProg);
    gl.deleteProgram(this.skyProg);
    gl.deleteProgram(this.sceneProg);
    gl.deleteProgram(this.ssaoProg);
    gl.deleteProgram(this.ssaoBlurProg);
    gl.deleteProgram(this.volProg);
    gl.deleteProgram(this.partProg);
    gl.deleteProgram(this.blurProg);
    gl.deleteProgram(this.compProg);
    gl.deleteVertexArray(this.emptyVao);
    gl.deleteFramebuffer(this.shadowFbo);
    gl.deleteTexture(this.shadowTex);
    gl.deleteTexture(this.signTex);
    deleteGpuMesh(gl, this.staticGpu);
    deleteGpuMesh(gl, this.scrollGpu);
    deleteGpuMesh(gl, this.scrollVolGpu);
    deleteGpuMesh(gl, this.volGpu);
    this.clearActorCache();
    deleteGpuMesh(gl, this.dynGpu);
    gl.deleteVertexArray(this.partVao);
    gl.deleteBuffer(this.partVbo);
    if (this.msaaSceneFbo) gl.deleteFramebuffer(this.msaaSceneFbo);
    if (this.msaaColorRbo) gl.deleteRenderbuffer(this.msaaColorRbo);
    if (this.msaaDepthRbo) gl.deleteRenderbuffer(this.msaaDepthRbo);
    if (this.sceneFbo) gl.deleteFramebuffer(this.sceneFbo);
    if (this.sceneColorTex) gl.deleteTexture(this.sceneColorTex);
    if (this.sceneNormRoughTex) gl.deleteTexture(this.sceneNormRoughTex);
    if (this.sceneDepthTex) gl.deleteTexture(this.sceneDepthTex);
    if (this.sceneDepthRbo) gl.deleteRenderbuffer(this.sceneDepthRbo);
    if (this.aoFboA) gl.deleteFramebuffer(this.aoFboA);
    if (this.aoTexA) gl.deleteTexture(this.aoTexA);
    if (this.aoFboB) gl.deleteFramebuffer(this.aoFboB);
    if (this.aoTexB) gl.deleteTexture(this.aoTexB);
    if (this.bloomFboA) gl.deleteFramebuffer(this.bloomFboA);
    if (this.bloomTexA) gl.deleteTexture(this.bloomTexA);
    if (this.bloomFboB) gl.deleteFramebuffer(this.bloomFboB);
    if (this.bloomTexB) gl.deleteTexture(this.bloomTexB);
  }
}

export type RgbmMipLevel = {
  width: number;
  height: number;
  data: Uint8Array;
};

/**
 * Pure TypeScript Radiance `.hdr` (32-bit_rle_rgbe) decoder + linear-space prefiltered
 * RGBM `RGBA8` (`rgb = clamp(lin / (maxRange * m), 0, 1)`, `a = m`) mipmap chain generator.
 * Works on 100% of WebGL2 GPUs with `LINEAR_MIPMAP_LINEAR` trilinear roughness filtering!
 */
export function decodeRadianceHdrToRgbmMips(
  buffer: ArrayBuffer,
  maxRange = 8.0,
): { width: number; height: number; mips: RgbmMipLevel[] } | null {
  const bytes = new Uint8Array(buffer);
  const len = bytes.length;
  if (len < 16) return null;

  // 1. Scan past ASCII header until blank line (\n\n or \r\n\r\n)
  let pos = 0;
  let foundBlank = false;
  while (pos < len - 1) {
    if (bytes[pos] === 10 && bytes[pos + 1] === 10) {
      pos += 2;
      foundBlank = true;
      break;
    }
    if (
      pos + 3 < len &&
      bytes[pos] === 13 &&
      bytes[pos + 1] === 10 &&
      bytes[pos + 2] === 13 &&
      bytes[pos + 3] === 10
    ) {
      pos += 4;
      foundBlank = true;
      break;
    }
    pos++;
  }
  if (!foundBlank) return null;

  // 2. Read resolution line (e.g., "-Y 512 +X 1024")
  let resLine = '';
  while (pos < len && bytes[pos] !== 10) {
    if (bytes[pos] !== 13) resLine += String.fromCharCode(bytes[pos]);
    pos++;
  }
  if (pos < len && bytes[pos] === 10) pos++;

  const match = resLine.match(/-Y\s+(\d+)\s+\+X\s+(\d+)/i) ?? resLine.match(/\+Y\s+(\d+)\s+\+X\s+(\d+)/i);
  if (!match) return null;
  const height = Number(match[1]);
  const width = Number(match[2]);
  if (!(width > 0 && height > 0 && width <= 8192 && height <= 8192)) return null;

  // Precompute RGBE exponent scale table: 2^(e - 128 - 8)
  const expScale = new Float32Array(256);
  expScale[0] = 0;
  for (let e = 1; e < 256; e++) {
    expScale[e] = Math.pow(2, e - 136);
  }

  const lin0 = new Float32Array(width * height * 3);
  const scanline = new Uint8Array(width * 4);

  for (let y = 0; y < height; y++) {
    if (pos + 4 > len) return null;
    const b0 = bytes[pos];
    const b1 = bytes[pos + 1];
    const b2 = bytes[pos + 2];
    const b3 = bytes[pos + 3];

    if (width >= 8 && width <= 0x7fff && b0 === 2 && b1 === 2 && ((b2 << 8) | b3) === width) {
      pos += 4;
      for (let ch = 0; ch < 4; ch++) {
        const chBase = ch * width;
        let x = 0;
        while (x < width) {
          if (pos >= len) return null;
          const code = bytes[pos++];
          if (code > 128) {
            const count = code - 128;
            if (pos >= len || x + count > width) return null;
            const val = bytes[pos++];
            scanline.fill(val, chBase + x, chBase + x + count);
            x += count;
          } else {
            const count = code;
            if (count === 0 || pos + count > len || x + count > width) return null;
            scanline.set(bytes.subarray(pos, pos + count), chBase + x);
            pos += count;
            x += count;
          }
        }
      }
      const rowBase = y * width * 3;
      for (let x = 0; x < width; x++) {
        const e = scanline[3 * width + x];
        if (e > 0) {
          const s = expScale[e];
          const o = rowBase + x * 3;
          lin0[o] = scanline[x] * s;
          lin0[o + 1] = scanline[width + x] * s;
          lin0[o + 2] = scanline[2 * width + x] * s;
        }
      }
    } else {
      // Uncompressed RGBE scanline fallback
      const rowBase = y * width * 3;
      for (let x = 0; x < width; x++) {
        if (pos + 4 > len) return null;
        const r = bytes[pos++];
        const g = bytes[pos++];
        const b = bytes[pos++];
        const e = bytes[pos++];
        if (e > 0) {
          const s = expScale[e];
          const o = rowBase + x * 3;
          lin0[o] = r * s;
          lin0[o + 1] = g * s;
          lin0[o + 2] = b * s;
        }
      }
    }
  }

  const encodeRgbm = (lin: Float32Array, w: number, h: number): Uint8Array => {
    const out = new Uint8Array(w * h * 4);
    const invRange = 1 / maxRange;
    for (let i = 0, p = 0, n = w * h; i < n; i++, p += 4) {
      const o = i * 3;
      let lr = lin[o];
      let lg = lin[o + 1];
      let lb = lin[o + 2];
      // Preserve solar hue when clamping extreme >maxRange sun-disc texels
      const peak = Math.max(lr, lg, lb);
      if (peak > maxRange) {
        const k = maxRange / peak;
        lr *= k;
        lg *= k;
        lb *= k;
      }
      let m = Math.max(lr, lg, lb, 1e-6) * invRange;
      m = Math.min(1, Math.max(1 / 255, Math.ceil(m * 255) / 255));
      const denom = maxRange * m;
      out[p] = Math.min(255, Math.round((lr / denom) * 255));
      out[p + 1] = Math.min(255, Math.round((lg / denom) * 255));
      out[p + 2] = Math.min(255, Math.round((lb / denom) * 255));
      out[p + 3] = Math.min(255, Math.round(m * 255));
    }
    return out;
  };

  const mips: RgbmMipLevel[] = [{ width, height, data: encodeRgbm(lin0, width, height) }];
  let curLin = lin0;
  let curW = width;
  let curH = height;

  // Build full linear-light prefiltered mip chain down to 1x1 (horizontal S-wrap, vertical T-clamp)
  while (curW > 1 || curH > 1) {
    const nextW = Math.max(1, curW >> 1);
    const nextH = Math.max(1, curH >> 1);
    const nextLin = new Float32Array(nextW * nextH * 3);

    for (let y = 0; y < nextH; y++) {
      const sy0 = Math.min(curH - 1, y * 2);
      const sy1 = Math.min(curH - 1, y * 2 + 1);
      const syM = Math.max(0, sy0 - 1);
      const syP = Math.min(curH - 1, sy1 + 1);
      for (let x = 0; x < nextW; x++) {
        const sx0 = x * 2;
        const sx1 = (x * 2 + 1) % curW;
        const sxM = (sx0 - 1 + curW) % curW;
        const sxP = (sx1 + 1) % curW;

        // 4x4 tent-weighted prefilter in linear HDR space for smooth glossy IBL roughness mips
        let sr = 0;
        let sg = 0;
        let sb = 0;
        let wSum = 0;
        const ys = [syM, sy0, sy1, syP];
        const xs = [sxM, sx0, sx1, sxP];
        const wyArr = [1, 3, 3, 1];
        const wxArr = [1, 3, 3, 1];
        for (let ky = 0; ky < 4; ky++) {
          const rowOff = ys[ky] * curW * 3;
          const wy = wyArr[ky];
          for (let kx = 0; kx < 4; kx++) {
            const w = wy * wxArr[kx];
            const idx = rowOff + xs[kx] * 3;
            sr += curLin[idx] * w;
            sg += curLin[idx + 1] * w;
            sb += curLin[idx + 2] * w;
            wSum += w;
          }
        }
        const dstIdx = (y * nextW + x) * 3;
        const invW = 1 / wSum;
        nextLin[dstIdx] = sr * invW;
        nextLin[dstIdx + 1] = sg * invW;
        nextLin[dstIdx + 2] = sb * invW;
      }
    }

    mips.push({ width: nextW, height: nextH, data: encodeRgbm(nextLin, nextW, nextH) });
    curLin = nextLin;
    curW = nextW;
    curH = nextH;
  }

  return { width, height, mips };
}
