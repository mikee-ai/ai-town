/**
 * Pure mathematical procedural 3D geometry synthesizer.
 * Every vertex is generated analytically with exact normals, parametric UVs,
 * PBR material parameters, and wind/animation weights — zero external 3D models.
 *
 * Interleaved Vertex Layout (STRIDE = 16 floats = 64 bytes):
 *   0..2  : a_pos    (vec3)
 *   3..5  : a_norm   (vec3)
 *   6..7  : a_uv     (vec2)
 *   8..10 : a_color  (vec3)
 *   11..14: a_params (vec4: matId, roughness, metallic, emissive)
 *   15    : a_anim   (float: wind sway weight or per-object animation phase)
 */

import {
  type Mat4,
  type Vec3,
  hexToRgb,
  mat3NormalFromMat4,
  mat4TRS,
  transformDirMat3,
  transformPointMat4,
  v3Add,
  v3Cross,
  v3Len,
  v3Norm,
  v3Scale,
  v3Sub,
} from './math';
import type { BoxCollider2D, CollisionLayer } from './physics';

let chunkScratchCap = 0;
let chunkScratchCX = new Float32Array(0);
let chunkScratchCZ = new Float32Array(0);
let chunkScratchOrder = new Uint32Array(0);
const chunkScratchCounts = new Uint32Array(513);

export const VERTEX_STRIDE = 16;

export const MAT = {
  MATTE: 0,
  WOOD_FLOOR: 1,
  WOOD_DARK: 2,
  PLASTER: 3,
  BRICK: 4,
  METAL: 5,
  FABRIC: 6,
  MARBLE: 7,
  EMISSIVE: 8,
  STAINED_GLASS: 9,
  SCREEN: 10,
  CHALKBOARD: 11,
  ART_CANVAS: 12,
  GRASS: 13,
  FOLIAGE: 14,
  ASPHALT: 15,
  WATER: 16,
  GLASS_BOTTLE: 17,
  PLUMBOB: 18,
  WINDOW_PORTAL: 19,
  FLAME: 20,
  CLOCK: 21,
  CHARACTER: 22,
  SIGNBOARD: 23,
  MIRROR: 24,
  RUG: 25,
  CERAMIC: 26,
  HAIR: 27,
  SHOP_WINDOW: 28,
  FACE_PHOTO: 29,
  SKIN_FACE: 29,
  EYE_CORNEA: 30,
  DEPTH_BAY: 31,
  LOGO_DECAL: 32,
  SUBWAY_TILE: 33,
  SHIPLAP: 34,
  CONCRETE_POLISHED: 35,
  PRESSED_TIN: 36,
  HEX_TILE: 37,
  TURF: 38,
  MENU_BOARD: 39,
} as const;

export type MatId = (typeof MAT)[keyof typeof MAT];

export type MatSpec = {
  color: Vec3 | string;
  mat?: MatId;
  roughness?: number;
  metallic?: number;
  emissive?: number;
  anim?: number;
};

export type MeshChunk = {
  indexOffset: number;
  indexCount: number;
  aabbMin: Vec3;
  aabbMax: Vec3;
};

export type MeshChunkSpan = {
  indexByteOffset: number;
  indexCount: number;
  min: Vec3;
  max: Vec3;
};

export type UnifiedMeshChunk = MeshChunk & MeshChunkSpan;

export type BuiltMesh = {
  vertices: Float32Array;
  indices: Uint32Array;
  vertexCount: number;
  indexCount: number;
  chunks?: UnifiedMeshChunk[];
};

function makeUnifiedChunk(
  indexOffset: number,
  indexCount: number,
  min: Vec3,
  max: Vec3,
): UnifiedMeshChunk {
  return {
    indexOffset,
    indexByteOffset: indexOffset * 4,
    indexCount,
    min,
    max,
    aabbMin: min,
    aabbMax: max,
  };
}

/**
 * RS-120 / N3: Partition any `BuiltMesh` into spatially coherent triangle sub-chunks
 * (~`targetTris` each) sorted by triangle centroid X (then Z), reordering the index buffer
 * so each spatial bin is a contiguous slice with exact `[min, max]` AABB.
 * If total triangles `<= targetTris * 1.25` (and `minChunks` is not > 1), returns 1 chunk
 * covering `[0, indexCount]` with overall AABB.
 */
export function partitionMeshChunks(
  mesh: BuiltMesh,
  targetTris = 2048,
  minChunks = 1,
): { mesh: BuiltMesh; chunks: UnifiedMeshChunk[] } {
  const triCount = Math.floor(mesh.indexCount / 3);
  if (triCount <= 0 || mesh.vertexCount <= 0) {
    return { mesh, chunks: [] };
  }

  // Reuse already-partitioned chunks if caller didn't request finer splitting
  const safeTarget = Math.max(1, Math.floor(targetTris));
  if (
    mesh.chunks &&
    mesh.chunks.length > 1 &&
    minChunks <= mesh.chunks.length &&
    triCount / mesh.chunks.length <= safeTarget * 1.5
  ) {
    const normalized = mesh.chunks.map((c) => {
      const idxOff =
        typeof c.indexOffset === 'number'
          ? c.indexOffset
          : Math.floor(((c as Partial<MeshChunkSpan>).indexByteOffset ?? 0) / 4);
      const mn = (c as Partial<MeshChunkSpan>).min ?? c.aabbMin;
      const mx = (c as Partial<MeshChunkSpan>).max ?? c.aabbMax;
      return makeUnifiedChunk(idxOff, c.indexCount, mn, mx);
    });
    const outMesh: BuiltMesh = { ...mesh, chunks: normalized };
    return { mesh: outMesh, chunks: normalized };
  }

  const verts = mesh.vertices;
  const inds = mesh.indices;
  const usedIndices = triCount * 3;
  const forceMulti = minChunks > 1 && triCount >= 32;

  if (!forceMulti && triCount <= safeTarget * 1.25) {
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    for (let i = 0; i < usedIndices; i++) {
      const vo = inds[i] * VERTEX_STRIDE;
      const vx = verts[vo];
      const vy = verts[vo + 1];
      const vz = verts[vo + 2];
      if (vx < minX) minX = vx;
      if (vy < minY) minY = vy;
      if (vz < minZ) minZ = vz;
      if (vx > maxX) maxX = vx;
      if (vy > maxY) maxY = vy;
      if (vz > maxZ) maxZ = vz;
    }
    const single = [makeUnifiedChunk(0, usedIndices, [minX, minY, minZ], [maxX, maxY, maxZ])];
    const outMesh: BuiltMesh = {
      vertices: mesh.vertices,
      indices: mesh.indices,
      vertexCount: mesh.vertexCount,
      indexCount: usedIndices,
      chunks: single,
    };
    return { mesh: outMesh, chunks: single };
  }

  const numBins = Math.max(
    forceMulti ? minChunks : 2,
    Math.round(triCount / safeTarget),
  );
  if (chunkScratchCap < triCount) {
    chunkScratchCap = Math.max(triCount, chunkScratchCap * 2, 16384);
    chunkScratchCX = new Float32Array(chunkScratchCap);
    chunkScratchCZ = new Float32Array(chunkScratchCap);
    chunkScratchOrder = new Uint32Array(chunkScratchCap);
  }
  const centX = chunkScratchCX;
  const centZ = chunkScratchCZ;
  const order = chunkScratchOrder;
  const third = 1 / 3;
  let minCX = Infinity;
  let maxCX = -Infinity;
  let minCZ = Infinity;
  let maxCZ = -Infinity;

  for (let t = 0; t < triCount; t++) {
    const b = t * 3;
    const o0 = inds[b] * VERTEX_STRIDE;
    const o1 = inds[b + 1] * VERTEX_STRIDE;
    const o2 = inds[b + 2] * VERTEX_STRIDE;
    const cx = (verts[o0] + verts[o1] + verts[o2]) * third;
    const cz = (verts[o0 + 2] + verts[o1 + 2] + verts[o2 + 2]) * third;
    centX[t] = cx;
    centZ[t] = cz;
    if (cx < minCX) minCX = cx;
    if (cx > maxCX) maxCX = cx;
    if (cz < minCZ) minCZ = cz;
    if (cz > maxCZ) maxCZ = cz;
  }

  // O(N) 512-bucket spatial counting sort along primary span (X, or Z if X is degenerate)
  const BUCKETS = 512;
  const counts = chunkScratchCounts;
  counts.fill(0);
  const spanX = maxCX - minCX;
  const spanZ = maxCZ - minCZ;
  const useX = spanX >= 1e-5 || spanX >= spanZ;
  const primary = useX ? centX : centZ;
  const pMin = useX ? minCX : minCZ;
  const pScale = (useX ? spanX : spanZ) > 1e-6 ? (BUCKETS - 1) / (useX ? spanX : spanZ) : 0;

  for (let t = 0; t < triCount; t++) {
    const bk = Math.min(BUCKETS - 1, Math.max(0, ((primary[t] - pMin) * pScale) | 0));
    counts[bk + 1]++;
  }
  for (let b = 1; b <= BUCKETS; b++) {
    counts[b] += counts[b - 1];
  }
  for (let t = 0; t < triCount; t++) {
    const bk = Math.min(BUCKETS - 1, Math.max(0, ((primary[t] - pMin) * pScale) | 0));
    order[counts[bk]++] = t;
  }

  const reordered = new Uint32Array(usedIndices);
  const chunks: UnifiedMeshChunk[] = [];

  for (let bin = 0; bin < numBins; bin++) {
    const tStart = Math.floor((bin * triCount) / numBins);
    const tEnd = Math.floor(((bin + 1) * triCount) / numBins);
    if (tEnd <= tStart) continue;

    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;

    for (let t = tStart; t < tEnd; t++) {
      const srcBase = order[t] * 3;
      const dstBase = t * 3;
      const i0 = inds[srcBase];
      const i1 = inds[srcBase + 1];
      const i2 = inds[srcBase + 2];
      reordered[dstBase] = i0;
      reordered[dstBase + 1] = i1;
      reordered[dstBase + 2] = i2;

      const o0 = i0 * VERTEX_STRIDE;
      const o1 = i1 * VERTEX_STRIDE;
      const o2 = i2 * VERTEX_STRIDE;

      const x0 = verts[o0], y0 = verts[o0 + 1], z0 = verts[o0 + 2];
      const x1 = verts[o1], y1 = verts[o1 + 1], z1 = verts[o1 + 2];
      const x2 = verts[o2], y2 = verts[o2 + 1], z2 = verts[o2 + 2];

      if (x0 < minX) minX = x0;
      if (x1 < minX) minX = x1;
      if (x2 < minX) minX = x2;
      if (x0 > maxX) maxX = x0;
      if (x1 > maxX) maxX = x1;
      if (x2 > maxX) maxX = x2;

      if (y0 < minY) minY = y0;
      if (y1 < minY) minY = y1;
      if (y2 < minY) minY = y2;
      if (y0 > maxY) maxY = y0;
      if (y1 > maxY) maxY = y1;
      if (y2 > maxY) maxY = y2;

      if (z0 < minZ) minZ = z0;
      if (z1 < minZ) minZ = z1;
      if (z2 < minZ) minZ = z2;
      if (z0 > maxZ) maxZ = z0;
      if (z1 > maxZ) maxZ = z1;
      if (z2 > maxZ) maxZ = z2;
    }

    chunks.push(
      makeUnifiedChunk(
        tStart * 3,
        (tEnd - tStart) * 3,
        [minX, minY, minZ],
        [maxX, maxY, maxZ],
      ),
    );
  }

  const outMesh: BuiltMesh = {
    vertices: mesh.vertices,
    indices: reordered,
    vertexCount: mesh.vertexCount,
    indexCount: usedIndices,
    chunks,
  };
  return { mesh: outMesh, chunks };
}

/**
 * RS-120 (N3): Extract 6 inward-facing Gribb-Hartmann frustum planes `[nx, ny, nz, d]`
 * from a column-major `viewProj` matrix (24 floats total).
 */
export function extractFrustumPlanes(vp: Mat4, out?: Float32Array): Float32Array {
  const p = out && out.length >= 24 ? out : new Float32Array(24);
  // Left: row3 + row0
  p[0] = vp[3] + vp[0];
  p[1] = vp[7] + vp[4];
  p[2] = vp[11] + vp[8];
  p[3] = vp[15] + vp[12];
  // Right: row3 - row0
  p[4] = vp[3] - vp[0];
  p[5] = vp[7] - vp[4];
  p[6] = vp[11] - vp[8];
  p[7] = vp[15] - vp[12];
  // Bottom: row3 + row1
  p[8] = vp[3] + vp[1];
  p[9] = vp[7] + vp[5];
  p[10] = vp[11] + vp[9];
  p[11] = vp[15] + vp[13];
  // Top: row3 - row1
  p[12] = vp[3] - vp[1];
  p[13] = vp[7] - vp[5];
  p[14] = vp[11] - vp[9];
  p[15] = vp[15] - vp[13];
  // Near: row3 + row2
  p[16] = vp[3] + vp[2];
  p[17] = vp[7] + vp[6];
  p[18] = vp[11] + vp[10];
  p[19] = vp[15] + vp[14];
  // Far: row3 - row2
  p[20] = vp[3] - vp[2];
  p[21] = vp[7] - vp[6];
  p[22] = vp[11] - vp[10];
  p[23] = vp[15] - vp[14];

  for (let i = 0; i < 6; i++) {
    const o = i * 4;
    const len = Math.hypot(p[o], p[o + 1], p[o + 2]) || 1;
    p[o] /= len;
    p[o + 1] /= len;
    p[o + 2] /= len;
    p[o + 3] /= len;
  }
  return p;
}

/**
 * RS-120 (N3): Positive-vertex AABB vs 6-plane frustum test (with optional world translation).
 */
export function isAabbInFrustum(
  min: Vec3,
  max: Vec3,
  planes: Float32Array,
  offsetX = 0,
  offsetY = 0,
  offsetZ = 0,
): boolean {
  const x0 = min[0] + offsetX;
  const y0 = min[1] + offsetY;
  const z0 = min[2] + offsetZ;
  const x1 = max[0] + offsetX;
  const y1 = max[1] + offsetY;
  const z1 = max[2] + offsetZ;

  for (let i = 0; i < 6; i++) {
    const o = i * 4;
    const nx = planes[o];
    const ny = planes[o + 1];
    const nz = planes[o + 2];
    const d = planes[o + 3];
    const px = nx >= 0 ? x1 : x0;
    const py = ny >= 0 ? y1 : y0;
    const pz = nz >= 0 ? z1 : z0;
    if (nx * px + ny * py + nz * pz + d < 0) {
      return false;
    }
  }
  return true;
}

function resolveMat(spec: MatSpec): {
  r: number;
  g: number;
  b: number;
  mat: number;
  rough: number;
  metal: number;
  emis: number;
  anim: number;
} {
  const rgb = typeof spec.color === 'string' ? hexToRgb(spec.color) : spec.color;
  return {
    r: rgb[0],
    g: rgb[1],
    b: rgb[2],
    mat: spec.mat ?? MAT.MATTE,
    rough: spec.roughness ?? 0.65,
    metal: spec.metallic ?? 0.0,
    emis: spec.emissive ?? 0.0,
    anim: spec.anim ?? 0.0,
  };
}

export class MeshBuilder {
  private verts: Float32Array;
  private inds: Uint32Array;
  private vCount = 0;
  private iCount = 0;

  constructor(initialVerts = 4096, initialInds = 8192) {
    this.verts = new Float32Array(initialVerts * VERTEX_STRIDE);
    this.inds = new Uint32Array(initialInds);
  }

  get vertexCount(): number {
    return this.vCount;
  }

  get indexCount(): number {
    return this.iCount;
  }

  clear(): void {
    this.vCount = 0;
    this.iCount = 0;
  }

  private ensureVerts(extra: number): void {
    const needed = (this.vCount + extra) * VERTEX_STRIDE;
    if (needed <= this.verts.length) return;
    let nextLen = this.verts.length * 2;
    while (nextLen < needed) nextLen *= 2;
    const next = new Float32Array(nextLen);
    next.set(this.verts);
    this.verts = next;
  }

  private ensureInds(extra: number): void {
    const needed = this.iCount + extra;
    if (needed <= this.inds.length) return;
    let nextLen = this.inds.length * 2;
    while (nextLen < needed) nextLen *= 2;
    const next = new Uint32Array(nextLen);
    next.set(this.inds);
    this.inds = next;
  }

  pushVertex(
    x: number,
    y: number,
    z: number,
    nx: number,
    ny: number,
    nz: number,
    u: number,
    v: number,
    r: number,
    g: number,
    b: number,
    mat: number,
    rough: number,
    metal: number,
    emis: number,
    anim: number,
  ): number {
    this.ensureVerts(1);
    const idx = this.vCount;
    const o = idx * VERTEX_STRIDE;
    const vd = this.verts;
    vd[o] = x;
    vd[o + 1] = y;
    vd[o + 2] = z;
    vd[o + 3] = nx;
    vd[o + 4] = ny;
    vd[o + 5] = nz;
    vd[o + 6] = u;
    vd[o + 7] = v;
    vd[o + 8] = r;
    vd[o + 9] = g;
    vd[o + 10] = b;
    vd[o + 11] = mat;
    vd[o + 12] = rough;
    vd[o + 13] = metal;
    vd[o + 14] = emis;
    vd[o + 15] = anim;
    this.vCount++;
    return idx;
  }

  pushTri(a: number, b: number, c: number): void {
    this.ensureInds(3);
    this.inds[this.iCount++] = a;
    this.inds[this.iCount++] = b;
    this.inds[this.iCount++] = c;
  }

  pushQuad(a: number, b: number, c: number, d: number): void {
    this.ensureInds(6);
    this.inds[this.iCount++] = a;
    this.inds[this.iCount++] = b;
    this.inds[this.iCount++] = c;
    this.inds[this.iCount++] = a;
    this.inds[this.iCount++] = c;
    this.inds[this.iCount++] = d;
  }

  /** Append a transformed copy of another built mesh (for instancing/compositing). */
  appendMesh(mesh: BuiltMesh, xform?: Mat4, animOverride?: number): void {
    const base = this.vCount;
    const nMat = xform ? mat3NormalFromMat4(xform) : null;
    this.ensureVerts(mesh.vertexCount);
    const src = mesh.vertices;
    const dst = this.verts;
    for (let i = 0; i < mesh.vertexCount; i++) {
      const so = i * VERTEX_STRIDE;
      const doff = (base + i) * VERTEX_STRIDE;
      if (xform && nMat) {
        const p = transformPointMat4(xform, [src[so], src[so + 1], src[so + 2]]);
        const n = transformDirMat3(nMat, [src[so + 3], src[so + 4], src[so + 5]]);
        dst[doff] = p[0];
        dst[doff + 1] = p[1];
        dst[doff + 2] = p[2];
        dst[doff + 3] = n[0];
        dst[doff + 4] = n[1];
        dst[doff + 5] = n[2];
      } else {
        for (let k = 0; k < 6; k++) dst[doff + k] = src[so + k];
      }
      for (let k = 6; k < 15; k++) dst[doff + k] = src[so + k];
      dst[doff + 15] = animOverride !== undefined ? animOverride : src[so + 15];
    }
    this.vCount += mesh.vertexCount;
    this.ensureInds(mesh.indexCount);
    const si = mesh.indices;
    const di = this.inds;
    for (let i = 0; i < mesh.indexCount; i++) {
      di[this.iCount++] = si[i] + base;
    }
  }

  build(): BuiltMesh {
    return {
      vertices: this.verts.slice(0, this.vCount * VERTEX_STRIDE),
      indices: this.inds.slice(0, this.iCount),
      vertexCount: this.vCount,
      indexCount: this.iCount,
    };
  }

  /**
   * RS-120 (N3): Spatially partition triangles along world X/Z into frustum-cullable sub-chunks.
   * Supports both `{ mesh, chunks } = mb.buildChunked(targetTris)` and `BuiltMesh` return shape
   * (`mb.buildChunked(targetTris, minChunks)`).
   */
  buildChunked(
    targetTrisPerChunk?: number,
  ): BuiltMesh & { mesh: BuiltMesh; chunks: UnifiedMeshChunk[] };
  buildChunked(
    targetTrisPerChunk: number,
    minChunks: number,
  ): BuiltMesh & { mesh: BuiltMesh; chunks: UnifiedMeshChunk[] };
  buildChunked(
    targetTrisPerChunk = 2048,
    minChunks = 1,
  ): BuiltMesh & { mesh: BuiltMesh; chunks: UnifiedMeshChunk[] } {
    const raw = this.build();
    const { mesh, chunks } = partitionMeshChunks(raw, targetTrisPerChunk, minChunks);
    return {
      vertices: mesh.vertices,
      indices: mesh.indices,
      vertexCount: mesh.vertexCount,
      indexCount: mesh.indexCount,
      chunks,
      mesh,
    };
  }

  /** Axis-aligned or oriented 3D box centered at (cx, cy, cz) with dimensions (w, h, d). */
  addBox(
    cx: number,
    cy: number,
    cz: number,
    w: number,
    h: number,
    d: number,
    spec: MatSpec,
    rot?: Vec3,
    uvScale = 1,
  ): void {
    const m = resolveMat(spec);
    const hx = w * 0.5;
    const hy = h * 0.5;
    const hz = d * 0.5;

    if (!rot) {
      this.ensureVerts(24);
      this.ensureInds(36);
      const x0 = cx - hx, x1 = cx + hx;
      const y0 = cy - hy, y1 = cy + hy;
      const z0 = cz - hz, z1 = cz + hz;
      const uw = w * uvScale;
      const uh = h * uvScale;
      const ud = d * uvScale;
      const emitAFace = (
        ax: number, ay: number, az: number,
        bx: number, by: number, bz: number,
        cxp: number, cyp: number, czp: number,
        dx: number, dy: number, dz: number,
        nx: number, ny: number, nz: number,
        uMax: number, vMax: number,
      ) => {
        const base = this.vCount;
        this.pushVertex(ax, ay, az, nx, ny, nz, 0, 0, m.r, m.g, m.b, m.mat, m.rough, m.metal, m.emis, m.anim);
        this.pushVertex(bx, by, bz, nx, ny, nz, uMax, 0, m.r, m.g, m.b, m.mat, m.rough, m.metal, m.emis, m.anim);
        this.pushVertex(cxp, cyp, czp, nx, ny, nz, uMax, vMax, m.r, m.g, m.b, m.mat, m.rough, m.metal, m.emis, m.anim);
        this.pushVertex(dx, dy, dz, nx, ny, nz, 0, vMax, m.r, m.g, m.b, m.mat, m.rough, m.metal, m.emis, m.anim);
        this.pushQuad(base, base + 1, base + 2, base + 3);
      };
      emitAFace(x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1, 0, 0, 1, uw, uh);
      emitAFace(x1, y0, z0, x0, y0, z0, x0, y1, z0, x1, y1, z0, 0, 0, -1, uw, uh);
      emitAFace(x1, y0, z1, x1, y0, z0, x1, y1, z0, x1, y1, z1, 1, 0, 0, ud, uh);
      emitAFace(x0, y0, z0, x0, y0, z1, x0, y1, z1, x0, y1, z0, -1, 0, 0, ud, uh);
      emitAFace(x0, y1, z1, x1, y1, z1, x1, y1, z0, x0, y1, z0, 0, 1, 0, uw, ud);
      emitAFace(x0, y0, z0, x1, y0, z0, x1, y0, z1, x0, y0, z1, 0, -1, 0, uw, ud);
      return;
    }

    const xform = mat4TRS(cx, cy, cz, rot[0], rot[1], rot[2]);
    const nMat = mat3NormalFromMat4(xform);

    const emitFace = (p0: Vec3, p1: Vec3, p2: Vec3, p3: Vec3, n: Vec3, uLen: number, vLen: number) => {
      const pts = [p0, p1, p2, p3];
      const uvs: [number, number][] = [
        [0, 0],
        [uLen * uvScale, 0],
        [uLen * uvScale, vLen * uvScale],
        [0, vLen * uvScale],
      ];
      const tn = transformDirMat3(nMat, n);
      const base = this.vCount;
      for (let i = 0; i < 4; i++) {
        const tp = transformPointMat4(xform, pts[i]);
        this.pushVertex(
          tp[0], tp[1], tp[2],
          tn[0], tn[1], tn[2],
          uvs[i][0], uvs[i][1],
          m.r, m.g, m.b, m.mat, m.rough, m.metal, m.emis, m.anim,
        );
      }
      this.pushQuad(base, base + 1, base + 2, base + 3);
    };

    // +Z front
    emitFace([-hx, -hy, hz], [hx, -hy, hz], [hx, hy, hz], [-hx, hy, hz], [0, 0, 1], w, h);
    // -Z back
    emitFace([hx, -hy, -hz], [-hx, -hy, -hz], [-hx, hy, -hz], [hx, hy, -hz], [0, 0, -1], w, h);
    // +X right
    emitFace([hx, -hy, hz], [hx, -hy, -hz], [hx, hy, -hz], [hx, hy, hz], [1, 0, 0], d, h);
    // -X left
    emitFace([-hx, -hy, -hz], [-hx, -hy, hz], [-hx, hy, hz], [-hx, hy, -hz], [-1, 0, 0], d, h);
    // +Y top
    emitFace([-hx, hy, hz], [hx, hy, hz], [hx, hy, -hz], [-hx, hy, -hz], [0, 1, 0], w, d);
    // -Y bottom
    emitFace([-hx, -hy, -hz], [hx, -hy, -hz], [hx, -hy, hz], [-hx, -hy, hz], [0, -1, 0], w, d);
  }

  /**
   * Chamfered / beveled box: central core + slightly inset outer faces connected by
   * 45-degree bevel edges that catch specular rim highlights cleanly in PBR lighting.
   */
  addBeveledBox(
    cx: number,
    cy: number,
    cz: number,
    w: number,
    h: number,
    d: number,
    bevel: number,
    spec: MatSpec,
    rot?: Vec3,
  ): void {
    const b = Math.min(bevel, w * 0.22, h * 0.22, d * 0.22);
    if (b < 0.002) {
      this.addBox(cx, cy, cz, w, h, d, spec, rot);
      return;
    }
    const m = resolveMat(spec);
    const hasRot = Boolean(rot && (rot[0] !== 0 || rot[1] !== 0 || rot[2] !== 0));
    const xform = hasRot ? mat4TRS(cx, cy, cz, rot![0], rot![1], rot![2]) : null;
    const nMat = xform ? mat3NormalFromMat4(xform) : null;

    this.ensureVerts(114);
    this.ensureInds(192);

    const hx = w * 0.5;
    const hy = h * 0.5;
    const hz = d * 0.5;
    const ix = hx - b;
    const iz = hz - b;
    const inset = b * 0.95;
    const ixCap = Math.max(0, ix - inset);
    const hxCap = Math.max(0, hx - inset);
    const izCap = Math.max(0, iz - inset);
    const hzCap = Math.max(0, hz - inset);

    const ringMidX = [ix, hx, hx, ix, -ix, -hx, -hx, -ix];
    const ringMidZ = [hz, iz, -iz, -hz, -hz, -iz, iz, hz];
    const ringCapX = [ixCap, hxCap, hxCap, ixCap, -ixCap, -hxCap, -hxCap, -ixCap];
    const ringCapZ = [hzCap, izCap, -izCap, -hzCap, -hzCap, -izCap, izCap, hzCap];
    const yLv = [-hy, -hy + b, hy - b, hy];
    const spanWD = w + d;
    const invH = 1 / Math.max(h, 0.01);

    const pushXformed = (lx: number, ly: number, lz: number, nx: number, ny: number, nz: number, u: number, v: number) => {
      if (xform && nMat) {
        const px = xform[0] * lx + xform[4] * ly + xform[8] * lz + xform[12];
        const py = xform[1] * lx + xform[5] * ly + xform[9] * lz + xform[13];
        const pz = xform[2] * lx + xform[6] * ly + xform[10] * lz + xform[14];
        let tnx = nMat[0] * nx + nMat[3] * ny + nMat[6] * nz;
        let tny = nMat[1] * nx + nMat[4] * ny + nMat[7] * nz;
        let tnz = nMat[2] * nx + nMat[5] * ny + nMat[8] * nz;
        const nl = Math.hypot(tnx, tny, tnz) || 1;
        tnx /= nl; tny /= nl; tnz /= nl;
        return this.pushVertex(px, py, pz, tnx, tny, tnz, u, v, m.r, m.g, m.b, m.mat, m.rough, m.metal, m.emis, m.anim);
      }
      return this.pushVertex(lx + cx, ly + cy, lz + cz, nx, ny, nz, u, v, m.r, m.g, m.b, m.mat, m.rough, m.metal, m.emis, m.anim);
    };

    for (let lv = 0; lv < 3; lv++) {
      const rxA = lv === 0 ? ringCapX : ringMidX;
      const rzA = lv === 0 ? ringCapZ : ringMidZ;
      const rxB = lv + 1 === 3 ? ringCapX : ringMidX;
      const rzB = lv + 1 === 3 ? ringCapZ : ringMidZ;
      const yA = yLv[lv];
      const yB = yLv[lv + 1];
      const v0 = ((yA + hy) * invH) * h;
      const v1 = ((yB + hy) * invH) * h;

      for (let i = 0; i < 8; i++) {
        const j = (i + 1) & 7;
        const p0x = rxA[i], p0z = rzA[i];
        const p1x = rxA[j], p1z = rzA[j];
        const p2x = rxB[j], p2z = rzB[j];
        const p3x = rxB[i], p3z = rzB[i];

        const e1x = p1x - p0x, e1z = p1z - p0z;
        const e2x = p2x - p0x, e2y = yB - yA, e2z = p2z - p0z;
        let nx = -e1z * e2y;
        let ny = e1z * e2x - e1x * e2z;
        let nz = e1x * e2y;
        const nl = Math.hypot(nx, ny, nz) || 1;
        nx /= nl; ny /= nl; nz /= nl;

        const u0 = (i * 0.125) * spanWD;
        const u1 = ((i + 1) * 0.125) * spanWD;
        const base = this.vCount;
        pushXformed(p0x, yA, p0z, nx, ny, nz, u0, v0);
        pushXformed(p1x, yA, p1z, nx, ny, nz, u1, v0);
        pushXformed(p2x, yB, p2z, nx, ny, nz, u1, v1);
        pushXformed(p3x, yB, p3z, nx, ny, nz, u0, v1);
        this.pushQuad(base, base + 1, base + 2, base + 3);
      }
    }

    // Top cap fan (CCW looking from +Y)
    const tcIdx = pushXformed(0, hy, 0, 0, 1, 0, 0.5 * w, 0.5 * d);
    const topRingStart = this.vCount;
    for (let i = 0; i < 8; i++) {
      pushXformed(ringCapX[i], hy, ringCapZ[i], 0, 1, 0, ringCapX[i] + hx, ringCapZ[i] + hz);
    }
    for (let i = 0; i < 8; i++) {
      this.pushTri(tcIdx, topRingStart + i, topRingStart + ((i + 1) & 7));
    }

    // Bottom cap fan (CCW looking from -Y)
    const bcIdx = pushXformed(0, -hy, 0, 0, -1, 0, 0.5 * w, 0.5 * d);
    const botRingStart = this.vCount;
    for (let i = 0; i < 8; i++) {
      pushXformed(ringCapX[i], -hy, ringCapZ[i], 0, -1, 0, ringCapX[i] + hx, ringCapZ[i] + hz);
    }
    for (let i = 0; i < 8; i++) {
      this.pushTri(bcIdx, botRingStart + ((i + 1) & 7), botRingStart + i);
    }
  }

  /** Cylinder / frustum / cone centered along Y at (cx, cy, cz) with total height h. */
  addCylinder(
    cx: number,
    cy: number,
    cz: number,
    rBottom: number,
    rTop: number,
    h: number,
    segsIn: number,
    spec: MatSpec,
    rot?: Vec3,
    capBottom = true,
    capTop = true,
  ): void {
    // High-resolution smooth tessellation for curved cylinders (preserve exact polygons <= 8 like hex dumbbells)
    const segs = segsIn >= 10 ? Math.min(36, Math.round(segsIn * 1.5)) : segsIn;
    const m = resolveMat(spec);
    const hasRot = Boolean(rot && (rot[0] !== 0 || rot[1] !== 0 || rot[2] !== 0));
    const xform = hasRot ? mat4TRS(cx, cy, cz, rot![0], rot![1], rot![2]) : null;
    const nMat = xform ? mat3NormalFromMat4(xform) : null;
    const hy = h * 0.5;
    const slope = (rBottom - rTop) / Math.max(h, 1e-4);
    const invNormLen = 1 / Math.hypot(1, slope);
    const nyLocal = slope * invNormLen;

    const doTop = capTop && rTop > 1e-5;
    const doBot = capBottom && rBottom > 1e-5;
    this.ensureVerts((segs + 1) * 2 + (doTop ? segs + 2 : 0) + (doBot ? segs + 2 : 0));
    this.ensureInds(segs * 6 + (doTop ? segs * 3 : 0) + (doBot ? segs * 3 : 0));

    const pushCylVert = (lx: number, ly: number, lz: number, lnx: number, lny: number, lnz: number, u: number, v: number): number => {
      if (xform && nMat) {
        const px = xform[0] * lx + xform[4] * ly + xform[8] * lz + xform[12];
        const py = xform[1] * lx + xform[5] * ly + xform[9] * lz + xform[13];
        const pz = xform[2] * lx + xform[6] * ly + xform[10] * lz + xform[14];
        let tnx = nMat[0] * lnx + nMat[3] * lny + nMat[6] * lnz;
        let tny = nMat[1] * lnx + nMat[4] * lny + nMat[7] * lnz;
        let tnz = nMat[2] * lnx + nMat[5] * lny + nMat[8] * lnz;
        const nl = Math.hypot(tnx, tny, tnz) || 1;
        return this.pushVertex(px, py, pz, tnx / nl, tny / nl, tnz / nl, u, v, m.r, m.g, m.b, m.mat, m.rough, m.metal, m.emis, m.anim);
      }
      return this.pushVertex(cx + lx, cy + ly, cz + lz, lnx, lny, lnz, u, v, m.r, m.g, m.b, m.mat, m.rough, m.metal, m.emis, m.anim);
    };

    const sideStart = this.vCount;
    for (let i = 0; i <= segs; i++) {
      const u = i / segs;
      const a = u * Math.PI * 2;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      const nx = ca * invNormLen;
      const nz = sa * invNormLen;
      pushCylVert(rBottom * ca, -hy, rBottom * sa, nx, nyLocal, nz, u, 0);
      pushCylVert(rTop * ca, hy, rTop * sa, nx, nyLocal, nz, u, 1);
    }
    for (let i = 0; i < segs; i++) {
      const b0 = sideStart + i * 2;
      this.pushQuad(b0, b0 + 1, b0 + 3, b0 + 2);
    }

    if (doTop) {
      const cIdx = pushCylVert(0, hy, 0, 0, 1, 0, 0.5, 0.5);
      const rStart = this.vCount;
      for (let i = 0; i <= segs; i++) {
        const a = (i / segs) * Math.PI * 2;
        const ca = Math.cos(a), sa = Math.sin(a);
        pushCylVert(rTop * ca, hy, rTop * sa, 0, 1, 0, 0.5 + 0.5 * ca, 0.5 + 0.5 * sa);
      }
      for (let i = 0; i < segs; i++) {
        this.pushTri(cIdx, rStart + i + 1, rStart + i);
      }
    }

    if (doBot) {
      const cIdx = pushCylVert(0, -hy, 0, 0, -1, 0, 0.5, 0.5);
      const rStart = this.vCount;
      for (let i = 0; i <= segs; i++) {
        const a = (i / segs) * Math.PI * 2;
        const ca = Math.cos(a), sa = Math.sin(a);
        pushCylVert(rBottom * ca, -hy, rBottom * sa, 0, -1, 0, 0.5 + 0.5 * ca, 0.5 + 0.5 * sa);
      }
      for (let i = 0; i < segs; i++) {
        this.pushTri(cIdx, rStart + i, rStart + i + 1);
      }
    }
  }

  /** Parametric ellipsoid / sphere / partial dome. */
  addEllipsoid(
    cx: number,
    cy: number,
    cz: number,
    rx: number,
    ry: number,
    rz: number,
    uSegsIn: number,
    vSegsIn: number,
    spec: MatSpec,
    rot?: Vec3,
    phiStart = 0,
    phiLen = Math.PI,
  ): void {
    const uSegs = uSegsIn >= 10 ? Math.min(32, Math.round(uSegsIn * 1.45)) : uSegsIn;
    const vSegs = vSegsIn >= 8 ? Math.min(24, Math.round(vSegsIn * 1.4)) : vSegsIn;
    const m = resolveMat(spec);
    const hasRot = Boolean(rot && (rot[0] !== 0 || rot[1] !== 0 || rot[2] !== 0));
    const xform = hasRot ? mat4TRS(cx, cy, cz, rot![0], rot![1], rot![2]) : null;
    const nMat = xform ? mat3NormalFromMat4(xform) : null;
    const base = this.vCount;
    const invRx = 1 / Math.max(rx, 1e-4);
    const invRy = 1 / Math.max(ry, 1e-4);
    const invRz = 1 / Math.max(rz, 1e-4);

    this.ensureVerts((uSegs + 1) * (vSegs + 1));
    this.ensureInds(uSegs * vSegs * 6);

    for (let iv = 0; iv <= vSegs; iv++) {
      const v = iv / vSegs;
      const phi = phiStart + v * phiLen;
      const sp = Math.sin(phi);
      const cp = Math.cos(phi);
      const ly = ry * cp;
      const nyRaw = cp * invRy;
      for (let iu = 0; iu <= uSegs; iu++) {
        const u = iu / uSegs;
        const theta = u * Math.PI * 2;
        const ct = Math.cos(theta);
        const st = Math.sin(theta);

        const lx = rx * sp * ct;
        const lz = rz * sp * st;
        let lnx = sp * ct * invRx;
        let lny = nyRaw;
        let lnz = sp * st * invRz;
        const lnl = Math.hypot(lnx, lny, lnz) || 1;
        lnx /= lnl; lny /= lnl; lnz /= lnl;

        if (xform && nMat) {
          const px = xform[0] * lx + xform[4] * ly + xform[8] * lz + xform[12];
          const py = xform[1] * lx + xform[5] * ly + xform[9] * lz + xform[13];
          const pz = xform[2] * lx + xform[6] * ly + xform[10] * lz + xform[14];
          let tnx = nMat[0] * lnx + nMat[3] * lny + nMat[6] * lnz;
          let tny = nMat[1] * lnx + nMat[4] * lny + nMat[7] * lnz;
          let tnz = nMat[2] * lnx + nMat[5] * lny + nMat[8] * lnz;
          const nl = Math.hypot(tnx, tny, tnz) || 1;
          this.pushVertex(px, py, pz, tnx / nl, tny / nl, tnz / nl, u, v, m.r, m.g, m.b, m.mat, m.rough, m.metal, m.emis, m.anim);
        } else {
          this.pushVertex(cx + lx, cy + ly, cz + lz, lnx, lny, lnz, u, v, m.r, m.g, m.b, m.mat, m.rough, m.metal, m.emis, m.anim);
        }
      }
    }

    const row = uSegs + 1;
    for (let iv = 0; iv < vSegs; iv++) {
      for (let iu = 0; iu < uSegs; iu++) {
        const a = base + iv * row + iu;
        const b = a + 1;
        const c = a + row;
        const d = c + 1;
        this.pushQuad(a, b, d, c);
      }
    }
  }

  /** Smooth tapered capsule connecting arbitrary 3D points p0 -> p1. */
  addLimb(
    p0: Vec3,
    p1: Vec3,
    r0: number,
    r1: number,
    segs: number,
    spec: MatSpec,
    capSpheres = true,
    frameYaw = 0,
  ): void {
    const dx = p1[0] - p0[0];
    const dy = p1[1] - p0[1];
    const dz = p1[2] - p0[2];
    const len = Math.hypot(dx, dy, dz);
    if (len < 1e-5) {
      this.addEllipsoid(p0[0], p0[1], p0[2], r0, r0, r0, segs, Math.max(4, Math.floor(segs / 2)), spec);
      return;
    }
    const invLen = 1 / len;
    const ax = dx * invLen, ay = dy * invLen, az = dz * invLen;
    let s1x: number, s1y: number, s1z: number;
    if (Math.abs(ay) < 0.92) {
      // Already yaw-equivariant: rotating this frame's axis == generating it rotated.
      s1x = az; s1y = 0; s1z = -ax;
    } else {
      // Near-vertical limb: the old fallback (0, -az, ay) is anchored to world axes, so a
      // body welded to a turned actor did not turn with it. Anchor the frame to the actor's
      // yaw instead (a Y-rotation fixed reference) and orthogonalize against the axis.
      const fy = frameYaw;
      s1x = Math.cos(fy);
      s1y = 0;
      s1z = -Math.sin(fy);
      const dot = s1x * ax + s1y * ay + s1z * az;
      s1x -= ax * dot;
      s1y -= ay * dot;
      s1z -= az * dot;
    }
    const s1l = Math.hypot(s1x, s1y, s1z) || 1;
    s1x /= s1l; s1y /= s1l; s1z /= s1l;
    const s2x = ay * s1z - az * s1y;
    const s2y = az * s1x - ax * s1z;
    const s2z = ax * s1y - ay * s1x;

    const m = resolveMat(spec);
    this.ensureVerts((segs + 1) * 2);
    this.ensureInds(segs * 6);
    const start = this.vCount;
    const slope = (r0 - r1) * invLen;
    const asx = ax * slope, asy = ay * slope, asz = az * slope;
    const p0x = p0[0], p0y = p0[1], p0z = p0[2];
    const p1x = p1[0], p1y = p1[1], p1z = p1[2];

    for (let i = 0; i <= segs; i++) {
      const u = i / segs;
      const a = u * Math.PI * 2;
      const ca = Math.cos(a), sa = Math.sin(a);
      const rdx = s1x * ca + s2x * sa;
      const rdy = s1y * ca + s2y * sa;
      const rdz = s1z * ca + s2z * sa;
      let nx = rdx + asx, ny = rdy + asy, nz = rdz + asz;
      const nl = Math.hypot(nx, ny, nz) || 1;
      nx /= nl; ny /= nl; nz /= nl;
      this.pushVertex(p0x + rdx * r0, p0y + rdy * r0, p0z + rdz * r0, nx, ny, nz, u, 0, m.r, m.g, m.b, m.mat, m.rough, m.metal, m.emis, m.anim);
      this.pushVertex(p1x + rdx * r1, p1y + rdy * r1, p1z + rdz * r1, nx, ny, nz, u, 1, m.r, m.g, m.b, m.mat, m.rough, m.metal, m.emis, m.anim);
    }
    for (let i = 0; i < segs; i++) {
      const a = start + i * 2;
      this.pushQuad(a, a + 2, a + 3, a + 1);
    }
    if (capSpheres) {
      const vSegs = Math.max(4, Math.floor(segs / 2));
      this.addEllipsoid(p0x, p0y, p0z, r0, r0, r0, segs, vSegs, spec);
      this.addEllipsoid(p1x, p1y, p1z, r1, r1, r1, segs, vSegs, spec);
    }
  }

  /**
   * Mathematical surface of revolution (Lathe) around the local Y axis.
   * `profile` is an ordered array of `[radius, y]` pairs from bottom to top.
   * Analytical normals come directly from the curve tangent cross radial vector.
   */
  addLathe(
    cx: number,
    cy: number,
    cz: number,
    profile: [number, number][],
    segsIn: number,
    spec: MatSpec,
    rot?: Vec3,
  ): void {
    if (profile.length < 2) return;
    const segs = segsIn >= 10 ? Math.min(36, Math.round(segsIn * 1.5)) : segsIn;
    const m = resolveMat(spec);
    const xform = rot ? mat4TRS(cx, cy, cz, rot[0], rot[1], rot[2]) : null;
    const nMat = xform ? mat3NormalFromMat4(xform) : null;

    // Precompute profile 2D outward normals (nr, ny)
    const pNorms: [number, number][] = [];
    for (let j = 0; j < profile.length; j++) {
      const prev = profile[Math.max(0, j - 1)];
      const next = profile[Math.min(profile.length - 1, j + 1)];
      const dr = next[0] - prev[0];
      const dy = next[1] - prev[1];
      const len = Math.hypot(dr, dy) || 1;
      // Tangent is (dr, dy); outward normal in (r, y) plane is (dy, -dr)
      pNorms.push([dy / len, -dr / len]);
    }

    const base = this.vCount;
    for (let j = 0; j < profile.length; j++) {
      const [rad, ly] = profile[j];
      const [nr, ny] = pNorms[j];
      const v = j / (profile.length - 1);
      for (let i = 0; i <= segs; i++) {
        const u = i / segs;
        const a = u * Math.PI * 2;
        const ca = Math.cos(a), sa = Math.sin(a);
        const lx = rad * ca;
        const lz = rad * sa;
        const ln = v3Norm([nr * ca, ny, nr * sa]);
        const tp: Vec3 = xform ? transformPointMat4(xform, [lx, ly, lz]) : [cx + lx, cy + ly, cz + lz];
        const tn = nMat ? transformDirMat3(nMat, ln) : ln;
        this.pushVertex(tp[0], tp[1], tp[2], tn[0], tn[1], tn[2], u, v, m.r, m.g, m.b, m.mat, m.rough, m.metal, m.emis, m.anim);
      }
    }

    const row = segs + 1;
    for (let j = 0; j < profile.length - 1; j++) {
      for (let i = 0; i < segs; i++) {
        const a = base + j * row + i;
        const b = a + 1;
        const c = a + row;
        const d = c + 1;
        this.pushQuad(a, c, d, b);
      }
    }
  }

  /** Parametric Torus centered at (cx, cy, cz) lying in XZ plane (or rotated via rot). */
  addTorus(
    cx: number,
    cy: number,
    cz: number,
    majorR: number,
    minorR: number,
    uSegs: number,
    vSegs: number,
    spec: MatSpec,
    rot?: Vec3,
  ): void {
    const m = resolveMat(spec);
    const hasRot = Boolean(rot && (rot[0] !== 0 || rot[1] !== 0 || rot[2] !== 0));
    const xform = hasRot ? mat4TRS(cx, cy, cz, rot![0], rot![1], rot![2]) : null;
    const nMat = xform ? mat3NormalFromMat4(xform) : null;
    const base = this.vCount;

    this.ensureVerts((uSegs + 1) * (vSegs + 1));
    this.ensureInds(uSegs * vSegs * 6);

    for (let iv = 0; iv <= vSegs; iv++) {
      const v = iv / vSegs;
      const phi = v * Math.PI * 2;
      const cp = Math.cos(phi), sp = Math.sin(phi);
      const r = majorR + minorR * cp;
      const ly = minorR * sp;
      for (let iu = 0; iu <= uSegs; iu++) {
        const u = iu / uSegs;
        const theta = u * Math.PI * 2;
        const ct = Math.cos(theta), st = Math.sin(theta);

        const lx = r * ct;
        const lz = r * st;
        const lnx = cp * ct;
        const lny = sp;
        const lnz = cp * st;
        if (xform && nMat) {
          const px = xform[0] * lx + xform[4] * ly + xform[8] * lz + xform[12];
          const py = xform[1] * lx + xform[5] * ly + xform[9] * lz + xform[13];
          const pz = xform[2] * lx + xform[6] * ly + xform[10] * lz + xform[14];
          let tnx = nMat[0] * lnx + nMat[3] * lny + nMat[6] * lnz;
          let tny = nMat[1] * lnx + nMat[4] * lny + nMat[7] * lnz;
          let tnz = nMat[2] * lnx + nMat[5] * lny + nMat[8] * lnz;
          const nl = Math.hypot(tnx, tny, tnz) || 1;
          this.pushVertex(px, py, pz, tnx / nl, tny / nl, tnz / nl, u, v, m.r, m.g, m.b, m.mat, m.rough, m.metal, m.emis, m.anim);
        } else {
          this.pushVertex(cx + lx, cy + ly, cz + lz, lnx, lny, lnz, u, v, m.r, m.g, m.b, m.mat, m.rough, m.metal, m.emis, m.anim);
        }
      }
    }

    const row = uSegs + 1;
    for (let iv = 0; iv < vSegs; iv++) {
      for (let iu = 0; iu < uSegs; iu++) {
        const a = base + iv * row + iu;
        const b = a + 1;
        const c = a + row;
        const d = c + 1;
        this.pushQuad(a, c, d, b);
      }
    }
  }

  /** Mathematical (p, q) Torus Knot sculpture with analytical Frenet frame normals. */
  addTorusKnot(
    cx: number,
    cy: number,
    cz: number,
    scale: number,
    tubeR: number,
    p: number,
    q: number,
    tubularSegs: number,
    radialSegs: number,
    spec: MatSpec,
  ): void {
    const m = resolveMat(spec);
    const knotPos = (t: number): Vec3 => {
      const cosQ = Math.cos(q * t);
      const r = (2 + cosQ) * 0.5 * scale;
      return [
        cx + r * Math.cos(p * t),
        cy + Math.sin(q * t) * 0.5 * scale,
        cz + r * Math.sin(p * t),
      ];
    };

    const base = this.vCount;
    const eps = 0.002;
    for (let i = 0; i <= tubularSegs; i++) {
      const u = i / tubularSegs;
      const t = u * Math.PI * 2;
      const cPos = knotPos(t);
      const next = knotPos(t + eps);
      const prev = knotPos(t - eps);
      const tangent = v3Norm(v3Sub(next, prev));
      const upRef: Vec3 = Math.abs(tangent[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
      const normA = v3Norm(v3Cross(tangent, upRef));
      const normB = v3Cross(tangent, normA);

      for (let j = 0; j <= radialSegs; j++) {
        const v = j / radialSegs;
        const ang = v * Math.PI * 2;
        const ca = Math.cos(ang), sa = Math.sin(ang);
        const n = v3Norm(v3Add(v3Scale(normA, ca), v3Scale(normB, sa)));
        const pos = v3Add(cPos, v3Scale(n, tubeR));
        this.pushVertex(pos[0], pos[1], pos[2], n[0], n[1], n[2], u * 4, v, m.r, m.g, m.b, m.mat, m.rough, m.metal, m.emis, m.anim);
      }
    }

    const row = radialSegs + 1;
    for (let i = 0; i < tubularSegs; i++) {
      for (let j = 0; j < radialSegs; j++) {
        const a = base + i * row + j;
        const b = a + 1;
        const c = a + row;
        const d = c + 1;
        this.pushQuad(a, b, d, c);
      }
    }
  }

  /** Faceted double-ended crystal bipyramid (Sims Plumbob / gallery crystal). */
  addCrystal(
    cx: number,
    cy: number,
    cz: number,
    radius: number,
    halfHeight: number,
    sides: number,
    spec: MatSpec,
    rotY = 0,
  ): void {
    const m = resolveMat(spec);
    const top: Vec3 = [cx, cy + halfHeight, cz];
    const bot: Vec3 = [cx, cy - halfHeight, cz];
    const ring: Vec3[] = [];
    for (let i = 0; i < sides; i++) {
      const a = rotY + (i / sides) * Math.PI * 2;
      ring.push([cx + Math.cos(a) * radius, cy, cz + Math.sin(a) * radius]);
    }

    const emitFlatTri = (p0: Vec3, p1: Vec3, p2: Vec3) => {
      const n = v3Norm(v3Cross(v3Sub(p1, p0), v3Sub(p2, p0)));
      const a = this.pushVertex(p0[0], p0[1], p0[2], n[0], n[1], n[2], 0.5, 1, m.r, m.g, m.b, m.mat, m.rough, m.metal, m.emis, m.anim);
      const b = this.pushVertex(p1[0], p1[1], p1[2], n[0], n[1], n[2], 0, 0, m.r, m.g, m.b, m.mat, m.rough, m.metal, m.emis, m.anim);
      const c = this.pushVertex(p2[0], p2[1], p2[2], n[0], n[1], n[2], 1, 0, m.r, m.g, m.b, m.mat, m.rough, m.metal, m.emis, m.anim);
      this.pushTri(a, b, c);
    };

    for (let i = 0; i < sides; i++) {
      const j = (i + 1) % sides;
      // Top pyramid facet (outward CCW)
      emitFlatTri(top, ring[j], ring[i]);
      // Bottom pyramid facet (outward CCW)
      emitFlatTri(bot, ring[i], ring[j]);
    }
  }

  /** Extruded 3D semicircular archway (for church vaults, framed niches, awnings). */
  addArch(
    cx: number,
    cy: number,
    cz: number,
    innerR: number,
    outerR: number,
    depth: number,
    segs: number,
    spec: MatSpec,
  ): void {
    const m = resolveMat(spec);
    const hz = depth * 0.5;
    for (let i = 0; i < segs; i++) {
      const a0 = (i / segs) * Math.PI;
      const a1 = ((i + 1) / segs) * Math.PI;
      const c0 = Math.cos(a0), s0 = Math.sin(a0);
      const c1 = Math.cos(a1), s1 = Math.sin(a1);

      const i0f: Vec3 = [cx + c0 * innerR, cy + s0 * innerR, cz + hz];
      const i1f: Vec3 = [cx + c1 * innerR, cy + s1 * innerR, cz + hz];
      const o0f: Vec3 = [cx + c0 * outerR, cy + s0 * outerR, cz + hz];
      const o1f: Vec3 = [cx + c1 * outerR, cy + s1 * outerR, cz + hz];

      const i0b: Vec3 = [i0f[0], i0f[1], cz - hz];
      const i1b: Vec3 = [i1f[0], i1f[1], cz - hz];
      const o0b: Vec3 = [o0f[0], o0f[1], cz - hz];
      const o1b: Vec3 = [o1f[0], o1f[1], cz - hz];

      const emit = (p0: Vec3, p1: Vec3, p2: Vec3, p3: Vec3, n: Vec3) => {
        const base = this.vCount;
        const pts = [p0, p1, p2, p3];
        for (let k = 0; k < 4; k++) {
          this.pushVertex(pts[k][0], pts[k][1], pts[k][2], n[0], n[1], n[2], k % 2, k > 1 ? 1 : 0, m.r, m.g, m.b, m.mat, m.rough, m.metal, m.emis, m.anim);
        }
        this.pushQuad(base, base + 1, base + 2, base + 3);
      };

      // Front & Back faces
      emit(i0f, o0f, o1f, i1f, [0, 0, 1]);
      emit(o0b, i0b, i1b, o1b, [0, 0, -1]);
      // Outer rim
      const no = v3Norm([c0 + c1, s0 + s1, 0]);
      emit(o0f, o0b, o1b, o1f, no);
      // Inner soffit
      const ni = v3Norm([-(c0 + c1), -(s0 + s1), 0]);
      emit(i0b, i0f, i1f, i1b, ni);
    }
  }

  /** Hanging catenary tube between p0 and p1 with hyperbolic cosine sag. */
  addCatenary(p0: Vec3, p1: Vec3, sag: number, radius: number, segs: number, spec: MatSpec): void {
    const k = 1.6;
    const coshK = Math.cosh(k);
    const pts: Vec3[] = [];
    for (let i = 0; i <= segs; i++) {
      const t = i / segs;
      const drop = sag * (1 - (Math.cosh(k * (2 * t - 1)) - 1) / (coshK - 1));
      pts.push([
        p0[0] + (p1[0] - p0[0]) * t,
        p0[1] + (p1[1] - p0[1]) * t - drop,
        p0[2] + (p1[2] - p0[2]) * t,
      ]);
    }
    for (let i = 0; i < segs; i++) {
      this.addLimb(pts[i], pts[i + 1], radius, radius, 6, spec, false);
    }
  }

  /** Single oriented quad centered at (cx, cy, cz), facing +Z before rot. */
  addQuad(
    cx: number,
    cy: number,
    cz: number,
    w: number,
    h: number,
    spec: MatSpec,
    rot?: Vec3,
    uvScaleX = 1,
    uvScaleY = 1,
  ): void {
    const m = resolveMat(spec);
    const hx = w * 0.5;
    const hy = h * 0.5;
    const xform = rot ? mat4TRS(cx, cy, cz, rot[0], rot[1], rot[2]) : null;
    const nMat = xform ? mat3NormalFromMat4(xform) : null;
    const n: Vec3 = nMat ? transformDirMat3(nMat, [0, 0, 1]) : [0, 0, 1];
    const pts: Vec3[] = [
      [-hx, -hy, 0],
      [hx, -hy, 0],
      [hx, hy, 0],
      [-hx, hy, 0],
    ];
    const uvs: [number, number][] = [
      [0, 0],
      [uvScaleX, 0],
      [uvScaleX, uvScaleY],
      [0, uvScaleY],
    ];
    const base = this.vCount;
    for (let i = 0; i < 4; i++) {
      const p: Vec3 = xform ? transformPointMat4(xform, pts[i]) : [cx + pts[i][0], cy + pts[i][1], cz + pts[i][2]];
      this.pushVertex(p[0], p[1], p[2], n[0], n[1], n[2], uvs[i][0], uvs[i][1], m.r, m.g, m.b, m.mat, m.rough, m.metal, m.emis, m.anim);
    }
    this.pushQuad(base, base + 1, base + 2, base + 3);
  }

  /** Flat horizontal disk facing +Y (or rotated via rot). */
  addDisk(
    cx: number,
    cy: number,
    cz: number,
    rx: number,
    rz: number,
    segs: number,
    spec: MatSpec,
    rot?: Vec3,
  ): void {
    const m = resolveMat(spec);
    const xform = rot ? mat4TRS(cx, cy, cz, rot[0], rot[1], rot[2]) : null;
    const nMat = xform ? mat3NormalFromMat4(xform) : null;
    const n: Vec3 = nMat ? transformDirMat3(nMat, [0, 1, 0]) : [0, 1, 0];
    const pc: Vec3 = xform ? transformPointMat4(xform, [0, 0, 0]) : [cx, cy, cz];
    const cIdx = this.pushVertex(pc[0], pc[1], pc[2], n[0], n[1], n[2], 0.5, 0.5, m.r, m.g, m.b, m.mat, m.rough, m.metal, m.emis, m.anim);
    const start = this.vCount;
    for (let i = 0; i <= segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      const ca = Math.cos(a), sa = Math.sin(a);
      const p: Vec3 = xform ? transformPointMat4(xform, [rx * ca, 0, rz * sa]) : [cx + rx * ca, cy, cz + rz * sa];
      this.pushVertex(p[0], p[1], p[2], n[0], n[1], n[2], 0.5 + 0.5 * ca, 0.5 + 0.5 * sa, m.r, m.g, m.b, m.mat, m.rough, m.metal, m.emis, m.anim);
    }
    for (let i = 0; i < segs; i++) {
      this.pushTri(cIdx, start + i + 1, start + i);
    }
  }

  /** Organically perturbed spherical harmonic foliage canopy lobe with wind sway weight. */
  addFoliageLobe(
    cx: number,
    cy: number,
    cz: number,
    rx: number,
    ry: number,
    rz: number,
    seed: number,
    spec: MatSpec,
    windWeight = 0.6,
  ): void {
    const m = resolveMat({ ...spec, mat: spec.mat ?? MAT.FOLIAGE, anim: windWeight });
    const uSegs = 20;
    const vSegs = 14;
    const base = this.vCount;

    const evalPos = (theta: number, phi: number): Vec3 => {
      const sp = Math.sin(phi), cp = Math.cos(phi);
      const ct = Math.cos(theta), st = Math.sin(theta);
      const bump =
        1.0 +
        0.13 * Math.sin(3 * theta + seed) * sp +
        0.09 * Math.cos(4 * phi - seed * 1.3) +
        0.065 * Math.sin(5 * theta - 2 * phi + seed * 2.1) * sp +
        0.035 * Math.cos(7 * theta + 3 * phi + seed * 0.7) * sp;
      return [cx + rx * bump * sp * ct, cy + ry * bump * cp, cz + rz * bump * sp * st];
    };

    const eps = 0.04;
    for (let iv = 0; iv <= vSegs; iv++) {
      const v = iv / vSegs;
      const phi = v * Math.PI;
      for (let iu = 0; iu <= uSegs; iu++) {
        const u = iu / uSegs;
        const theta = u * Math.PI * 2;
        const p = evalPos(theta, phi);
        let n: Vec3;
        if (iv === 0) n = [0, 1, 0];
        else if (iv === vSegs) n = [0, -1, 0];
        else {
          const dT = v3Sub(evalPos(theta + eps, phi), evalPos(theta - eps, phi));
          const dP = v3Sub(evalPos(theta, phi + eps), evalPos(theta, phi - eps));
          n = v3Norm(v3Cross(dT, dP));
        }
        // Subtle vertical gradient tint (brighter crown, deeper underside)
        const shade = 0.8 + 0.28 * (1 - v);
        this.pushVertex(
          p[0], p[1], p[2],
          n[0], n[1], n[2],
          u * 2, v * 2,
          m.r * shade, m.g * shade, m.b * shade,
          m.mat, m.rough, m.metal, m.emis, m.anim,
        );
      }
    }

    const row = uSegs + 1;
    for (let iv = 0; iv < vSegs; iv++) {
      for (let iu = 0; iu < uSegs; iu++) {
        const a = base + iv * row + iu;
        const b = a + 1;
        const c = a + row;
        const d = c + 1;
        this.pushQuad(a, b, d, c);
      }
    }
  }

  /**
   * True 3D phyllotactic botanical alpha-cutout leaf-sprig cloud (`MAT.FOLIAGE = 14`, `metallic = 0.77`).
   * Emits crossed double-sided 7-leaflet botanical sprig cards arranged in golden-angle shells from
   * a self-shadowed inner scaffold (`0.55 * r`, `0.68x` interior AO) out to a warm sunlit crown
   * periphery (`1.05 * r`, `1.12x` chlorophyll highlight), with smooth outward spherical-dome
   * vertex normals (70% dome + 30% card face) and `[0..1]^2` sprig UVs (`(0.5, 0)` stem -> `(0.5, 1)` tip).
   */
  addBotanicalCanopy(
    cx: number,
    cy: number,
    cz: number,
    rx: number,
    ry: number,
    rz: number,
    seed: number,
    spec: MatSpec,
    windWeight = 0.65,
    clusterCount = 20,
  ): void {
    const srx = Math.max(0.03, rx);
    const sry = Math.max(0.03, ry);
    const srz = Math.max(0.03, rz);
    const m = resolveMat({
      ...spec,
      mat: MAT.FOLIAGE,
      roughness: spec.roughness ?? 0.62,
      metallic: 0.77,
      anim: windWeight,
    });
    const clusters = Math.max(4, Math.round(clusterCount));
    this.ensureVerts(clusters * 8);
    this.ensureInds(clusters * 24);
    const goldenAngle = 2.399963229728653;
    const seedAbs = Math.abs(Number.isFinite(seed) ? seed : 1);
    const seedPhase = (seedAbs * 1.7320508) % 1000;
    const stemOriginY = cy - sry * 0.30;
    const domeOriginY = cy - sry * 0.25;
    const rCard = Math.max(0.04, (srx + sry) * 0.5);

    const pushLeafVert = (
      vx: number, vy: number, vz: number,
      fnx: number, fny: number, fnz: number,
      uvU: number, uvV: number,
      cr: number, cg: number, cb: number, vAnim: number,
    ) => {
      const dvx = vx - cx;
      const dvy = vy - domeOriginY;
      const dvz = vz - cz;
      const dvLen = Math.hypot(dvx, dvy, dvz);
      let dnx = 0, dny = 1, dnz = 0;
      if (dvLen > 1e-5) {
        const inv = 1 / dvLen;
        dnx = dvx * inv; dny = dvy * inv; dnz = dvz * inv;
      }
      const fSign = fnx * dnx + fny * dny + fnz * dnz < 0 ? -0.30 : 0.30;
      let vnx = dnx * 0.70 + fnx * fSign;
      let vny = dny * 0.70 + fny * fSign;
      let vnz = dnz * 0.70 + fnz * fSign;
      const vnl = Math.hypot(vnx, vny, vnz) || 1;
      vnx /= vnl; vny /= vnl; vnz /= vnl;
      this.pushVertex(vx, vy, vz, vnx, vny, vnz, uvU, uvV, cr, cg, cb, m.mat, m.rough, m.metal, m.emis, vAnim);
    };

    for (let i = 0; i < clusters; i++) {
      const u = (i + 0.5) / clusters;
      const cosPhi = 0.96 - 1.70 * u;
      const sinPhi = Math.sqrt(Math.max(0, 1 - cosPhi * cosPhi));
      const theta = i * goldenAngle + seedPhase;
      const dx = sinPhi * Math.cos(theta);
      const dy = cosPhi;
      const dz = sinPhi * Math.sin(theta);

      const tShell = (i * 0.7548776662466927 + seedAbs * 0.314159) % 1;
      const shell = 0.55 + 0.50 * tShell;

      const px = cx + srx * shell * dx;
      const py = cy + sry * shell * dy;
      const pz = cz + srz * shell * dz;

      // Deep interior canopy self-shadow AO (0.68x) -> sunlit warm chlorophyll crown periphery (1.12x)
      const shade = 0.68 + 0.44 * tShell;
      const cr = Math.min(1, m.r * shade * (0.96 + 0.08 * tShell));
      const cg = Math.min(1, m.g * shade * (0.98 + 0.05 * tShell));
      const cb = Math.min(1, m.b * shade * (1.03 - 0.09 * tShell));

      const cardSizeVar = (i * 0.41421356237 + seedPhase * 0.17) % 1;
      const cardLen = rCard * (0.41 + 0.14 * cardSizeVar);
      const hw = cardLen * 0.45;

      let ox = px - cx;
      let oy = py - stemOriginY;
      let oz = pz - cz;
      const olen = Math.hypot(ox, oy, oz) || 1;
      ox /= olen; oy /= olen; oz /= olen;

      const droop = 0.14 + 0.22 * (1 - Math.max(0, dy));
      let tdx = ox, tdy = oy - droop, tdz = oz;
      const tdl = Math.hypot(tdx, tdy, tdz) || 1;
      tdx /= tdl; tdy /= tdl; tdz /= tdl;

      let tax: number, tay: number, taz: number;
      if (Math.abs(tdy) < 0.92) {
        tax = tdz; tay = 0; taz = -tdx;
      } else {
        tax = 0; tay = -tdz; taz = tdy;
      }
      const tal = Math.hypot(tax, tay, taz) || 1;
      tax /= tal; tay /= tal; taz /= tal;
      const tbx = tdy * taz - tdz * tay;
      const tby = tdz * tax - tdx * taz;
      const tbz = tdx * tay - tdy * tax;

      const vAnim = windWeight * (0.68 + 0.32 * shell);
      const sx = px - tdx * cardLen * 0.34;
      const sy = py - tdy * cardLen * 0.34;
      const sz = pz - tdz * cardLen * 0.34;
      const tx = px + tdx * cardLen * 0.66;
      const ty = py + tdy * cardLen * 0.66;
      const tz = pz + tdz * cardLen * 0.66;

      for (let c = 0; c < 2; c++) {
        const roll = (c === 0 ? 0.22 : 1.72) + ((i % 5) - 2) * 0.13;
        const cR = Math.cos(roll);
        const sR = Math.sin(roll);
        const rtx = tax * cR + tbx * sR;
        const rty = tay * cR + tby * sR;
        const rtz = taz * cR + tbz * sR;
        let fnx = rty * tdz - rtz * tdy;
        let fny = rtz * tdx - rtx * tdz;
        let fnz = rtx * tdy - rty * tdx;
        const fnl = Math.hypot(fnx, fny, fnz) || 1;
        fnx /= fnl; fny /= fnl; fnz /= fnl;

        const rhwX = rtx * hw, rhwY = rty * hw, rhwZ = rtz * hw;
        const base = this.vCount;
        pushLeafVert(sx - rhwX, sy - rhwY, sz - rhwZ, fnx, fny, fnz, 0, 0, cr, cg, cb, vAnim);
        pushLeafVert(sx + rhwX, sy + rhwY, sz + rhwZ, fnx, fny, fnz, 1, 0, cr, cg, cb, vAnim);
        pushLeafVert(tx + rhwX, ty + rhwY, tz + rhwZ, fnx, fny, fnz, 1, 1, cr, cg, cb, vAnim);
        pushLeafVert(tx - rhwX, ty - rhwY, tz - rhwZ, fnx, fny, fnz, 0, 1, cr, cg, cb, vAnim);
        this.pushQuad(base, base + 1, base + 2, base + 3);
        this.pushQuad(base, base + 3, base + 2, base + 1);
      }
    }
  }

  /**
   * True 3D multi-stemmed botanical shrub (`MAT.WOOD_DARK` furrowed bark interior stems +
   * `14..20` layered `MAT.FOLIAGE` `metallic = 0.77` alpha-cutout leaf-sprig cards).
   */
  addBotanicalShrub(
    cx: number,
    baseY: number,
    cz: number,
    radius: number,
    height: number,
    seed: number,
    spec: MatSpec,
    windWeight = 0.25,
  ): void {
    const rad = Math.max(0.04, radius);
    const h = Math.max(0.05, height);
    const seedAbs = Math.abs(Number.isFinite(seed) ? seed : 1);
    const stemCount = 3 + (Math.floor(seedAbs * 7) % 3); // 3..5 woody stems
    const barkSpec: MatSpec = {
      color: '#4a3522',
      mat: MAT.WOOD_DARK,
      roughness: 0.88,
    };
    for (let s = 0; s < stemCount; s++) {
      const a = (s / stemCount) * Math.PI * 2 + seedAbs * 0.91;
      const spread = rad * (0.34 + 0.14 * ((s * 0.618 + seedAbs * 0.23) % 1));
      const topH = h * (0.48 + 0.18 * ((s * 0.414 + seedAbs * 0.37) % 1));
      this.addLimb(
        [cx, baseY + h * 0.02, cz],
        [cx + Math.cos(a) * spread, baseY + topH, cz + Math.sin(a) * spread],
        Math.max(0.005, rad * 0.055),
        Math.max(0.003, rad * 0.026),
        4,
        barkSpec,
        false,
      );
    }

    const m = resolveMat({
      ...spec,
      mat: MAT.FOLIAGE,
      roughness: spec.roughness ?? 0.60,
      metallic: 0.77,
      anim: windWeight,
    });
    const cardCount = 14 + (Math.floor(seedAbs * 11) % 7); // 14..20 layered sprig cards
    this.ensureVerts(cardCount * 4);
    this.ensureInds(cardCount * 12);
    const goldenAngle = 2.399963229728653;
    const coreY = baseY + h * 0.18;

    for (let i = 0; i < cardCount; i++) {
      const frac = (i + 0.5) / cardCount;
      const theta = i * goldenAngle + seedAbs * 1.37;
      const tShell = (i * 0.7548776662466927 + seedAbs * 0.19) % 1;
      const shell = 0.48 + 0.54 * tShell;
      const elev = 0.22 + 0.72 * frac;
      const ringR = rad * shell * Math.sin(Math.min(Math.PI * 0.88, (1 - frac * 0.58) * Math.PI * 0.72 + 0.28));

      const cosT = Math.cos(theta);
      const sinT = Math.sin(theta);
      const px = cx + cosT * ringR;
      const py = baseY + h * elev;
      const pz = cz + sinT * ringR;

      const shade = 0.68 + 0.44 * (0.45 * tShell + 0.55 * frac);
      const cr = Math.min(1, m.r * shade * (0.96 + 0.08 * frac));
      const cg = Math.min(1, m.g * shade * (0.99 + 0.04 * frac));
      const cb = Math.min(1, m.b * shade * (1.02 - 0.08 * frac));

      const cardLen = Math.max(0.045, (rad + h * 0.65) * 0.34 * (0.86 + 0.28 * tShell));
      const hw = cardLen * 0.46;

      let tdx = px - cx + cosT * rad * 0.18;
      let tdy = (py - coreY) * 0.85 + h * 0.12 - (1 - frac) * h * 0.16;
      let tdz = pz - cz + sinT * rad * 0.18;
      const tdl = Math.hypot(tdx, tdy, tdz) || 1;
      tdx /= tdl; tdy /= tdl; tdz /= tdl;

      let tax: number, tay: number, taz: number;
      if (Math.abs(tdy) < 0.92) {
        tax = tdz; tay = 0; taz = -tdx;
      } else {
        tax = 0; tay = -tdz; taz = tdy;
      }
      const tal = Math.hypot(tax, tay, taz) || 1;
      tax /= tal; tay /= tal; taz /= tal;
      const tbx = tdy * taz - tdz * tay;
      const tby = tdz * tax - tdx * taz;
      const tbz = tdx * tay - tdy * tax;

      const roll = ((i % 4) - 1.5) * 0.42;
      const cR = Math.cos(roll);
      const sR = Math.sin(roll);
      const rtx = tax * cR + tbx * sR;
      const rty = tay * cR + tby * sR;
      const rtz = taz * cR + tbz * sR;
      let fnx = rty * tdz - rtz * tdy;
      let fny = rtz * tdx - rtx * tdz;
      let fnz = rtx * tdy - rty * tdx;
      const fnl = Math.hypot(fnx, fny, fnz) || 1;
      fnx /= fnl; fny /= fnl; fnz /= fnl;

      const sx = px - tdx * cardLen * 0.32;
      const sy = py - tdy * cardLen * 0.32;
      const sz = pz - tdz * cardLen * 0.32;
      const tx = px + tdx * cardLen * 0.68;
      const ty = py + tdy * cardLen * 0.68;
      const tz = pz + tdz * cardLen * 0.68;
      const rhwX = rtx * hw, rhwY = rty * hw, rhwZ = rtz * hw;
      const vAnim = windWeight * (0.55 + 0.45 * elev);

      const base = this.vCount;
      for (let k = 0; k < 4; k++) {
        const vx = k === 0 || k === 3 ? sx - rhwX : k === 1 ? sx + rhwX : tx + rhwX;
        const vy = k === 0 || k === 3 ? sy - rhwY : k === 1 ? sy + rhwY : ty + rhwY;
        const vz = k === 0 || k === 3 ? sz - rhwZ : k === 1 ? sz + rhwZ : tz + rhwZ;
        const vxFinal = k === 3 ? tx - rhwX : vx;
        const vyFinal = k === 3 ? ty - rhwY : vy;
        const vzFinal = k === 3 ? tz - rhwZ : vz;
        const uvU = k === 1 || k === 2 ? 1 : 0;
        const uvV = k >= 2 ? 1 : 0;

        const dvx = vxFinal - cx;
        const dvy = vyFinal - coreY;
        const dvz = vzFinal - cz;
        const dvLen = Math.hypot(dvx, dvy, dvz);
        let dnx = 0, dny = 1, dnz = 0;
        if (dvLen > 1e-5) {
          const inv = 1 / dvLen;
          dnx = dvx * inv; dny = dvy * inv; dnz = dvz * inv;
        }
        const fSign = fnx * dnx + fny * dny + fnz * dnz < 0 ? -0.30 : 0.30;
        let vnx = dnx * 0.70 + fnx * fSign;
        let vny = dny * 0.70 + fny * fSign;
        let vnz = dnz * 0.70 + fnz * fSign;
        const vnl = Math.hypot(vnx, vny, vnz) || 1;
        this.pushVertex(
          vxFinal, vyFinal, vzFinal,
          vnx / vnl, vny / vnl, vnz / vnl,
          uvU, uvV,
          cr, cg, cb,
          m.mat, m.rough, m.metal, m.emis, vAnim,
        );
      }
      this.pushQuad(base, base + 1, base + 2, base + 3);
      this.pushQuad(base, base + 3, base + 2, base + 1);
    }
  }

  /** Rolling mathematical heightfield terrain grid with analytical finite-difference normals. */
  addTerrain(
    xMin: number,
    xMax: number,
    zMin: number,
    zMax: number,
    nx: number,
    nz: number,
    heightFn: (x: number, z: number) => number,
    spec: MatSpec,
  ): void {
    const m = resolveMat(spec);
    const base = this.vCount;
    const dx = (xMax - xMin) / nx;
    const dz = (zMax - zMin) / nz;
    const eps = 0.08;

    for (let iz = 0; iz <= nz; iz++) {
      const z = zMin + iz * dz;
      for (let ix = 0; ix <= nx; ix++) {
        const x = xMin + ix * dx;
        const y = heightFn(x, z);
        const hx = (heightFn(x + eps, z) - heightFn(x - eps, z)) / (2 * eps);
        const hz = (heightFn(x, z + eps) - heightFn(x, z - eps)) / (2 * eps);
        const n = v3Norm([-hx, 1, -hz]);
        this.pushVertex(
          x, y, z,
          n[0], n[1], n[2],
          x * 0.25, z * 0.25,
          m.r, m.g, m.b, m.mat, m.rough, m.metal, m.emis, m.anim,
        );
      }
    }

    const row = nx + 1;
    for (let iz = 0; iz < nz; iz++) {
      for (let ix = 0; ix < nx; ix++) {
        const a = base + iz * row + ix;
        const b = a + 1;
        const c = a + row;
        const d = c + 1;
        this.pushQuad(a, c, d, b);
      }
    }
  }

  /**
   * Analytically pleated floor-length draped fabric curtain with sinusoidal wave folds
   * and exact outward tangent-derived surface normals.
   */
  addDrapedCurtain(
    cx: number,
    topY: number,
    cz: number,
    width: number,
    height: number,
    folds: number,
    foldDepth: number,
    spec: MatSpec,
  ): void {
    const m = resolveMat({ ...spec, mat: spec.mat ?? MAT.FABRIC });
    const uSegs = Math.max(18, folds * 6);
    const vSegs = 10;
    const base = this.vCount;
    const freq = (folds * Math.PI * 2) / Math.max(width, 0.05);

    for (let iv = 0; iv <= vSegs; iv++) {
      const v = iv / vSegs; // 0 = top rod, 1 = floor hem
      const y = topY - v * height;
      // Subtle gentle inward gather toward bottom/middle for authentic tailored drape
      const gather = 1.0 - 0.06 * Math.sin(v * Math.PI);
      const amp = foldDepth * (0.75 + 0.35 * v);
      for (let iu = 0; iu <= uSegs; iu++) {
        const u = iu / uSegs;
        const lx = (u - 0.5) * width * gather;
        const phase = u * folds * Math.PI * 2;
        const lz = Math.sin(phase) * amp;
        const dzdx = Math.cos(phase) * amp * freq;
        const n = v3Norm([-dzdx, 0.02, 1.0]);
        this.pushVertex(cx + lx, y, cz + lz, n[0], n[1], n[2], u * 2.0, v * 3.0, m.r, m.g, m.b, m.mat, m.rough, m.metal, m.emis, m.anim);
      }
    }

    const row = uSegs + 1;
    for (let iv = 0; iv < vSegs; iv++) {
      for (let iu = 0; iu < uSegs; iu++) {
        const a = base + iv * row + iu;
        const b = a + 1;
        const c = a + row;
        const d = c + 1;
        this.pushQuad(a, c, d, b);
      }
    }
  }

  /** High-detail lathe ceramic mug with curved C-handle. */
  addMug(cx: number, y: number, cz: number, scale: number, color: string, yaw = 0): void {
    // The body and liquid disk are rotationally symmetric, but their ring vertices must be
    // emitted at the actor's yaw so a cached local-space build (placed by a model matrix)
    // reproduces this mesh vertex-for-vertex instead of permuting the rings.
    this.addLathe(
      cx,
      y,
      cz,
      [
        [0.0, 0.0],
        [0.044 * scale, 0.0],
        [0.048 * scale, 0.014 * scale],
        [0.049 * scale, 0.095 * scale],
        [0.045 * scale, 0.105 * scale],
        [0.039 * scale, 0.102 * scale],
        [0.038 * scale, 0.082 * scale],
      ],
      14,
      { color, mat: MAT.CERAMIC, roughness: 0.14 },
      [0, yaw, 0],
    );
    // Coffee liquid disk inside rim
    this.addDisk(cx, y + 0.088 * scale, cz, 0.038 * scale, 0.038 * scale, 12, {
      color: '#2e1b10',
      mat: MAT.CERAMIC,
      roughness: 0.08,
    }, [0, yaw, 0]);
    // Curved C-handle
    const cy = Math.cos(yaw), sy = Math.sin(yaw);
    const hx = cx + 0.048 * scale * cy;
    const hz = cz - 0.048 * scale * sy;
    this.addTorus(hx, y + 0.056 * scale, hz, 0.024 * scale, 0.007 * scale, 12, 6, {
      color,
      mat: MAT.CERAMIC,
      roughness: 0.14,
    }, [Math.PI * 0.5, yaw, 0]);
  }

  /** Sculpted stemmed wine / cocktail glass with clear glass bowl & glowing liquid meniscus. */
  addStemmedGlass(cx: number, y: number, cz: number, scale: number, liquidHex: string, glow = 0.55, yaw = 0): void {
    this.addLathe(
      cx,
      y,
      cz,
      [
        [0.0, 0.0],
        [0.036 * scale, 0.0],
        [0.034 * scale, 0.006 * scale],
        [0.006 * scale, 0.018 * scale],
        [0.005 * scale, 0.082 * scale],
        [0.034 * scale, 0.118 * scale],
        [0.042 * scale, 0.155 * scale],
        [0.036 * scale, 0.195 * scale],
        [0.033 * scale, 0.195 * scale],
      ],
      14,
      { color: '#e6f0f5', mat: MAT.GLASS_BOTTLE, roughness: 0.06, emissive: 0.25 },
      [0, yaw, 0],
    );
    this.addCylinder(cx, y + 0.132 * scale, cz, 0.025 * scale, 0.036 * scale, 0.038 * scale, 12, {
      color: liquidHex,
      mat: MAT.GLASS_BOTTLE,
      roughness: 0.08,
      emissive: glow,
    }, [0, yaw, 0]);
  }

  /**
   * Generalized non-axisymmetric 3D anatomical / architectural spline tube loft.
   * Each slice defines center `c`, radii `(rx, rz)`, superellipse exponent `exp` (1 = ellipse,
   * 0.65 = rounded box), and local yaw `yaw` (or full tangent alignment along slice centers).
   * Computes exact outward unit normals from partial surface derivatives.
   */
  addSuperellipsoidLoft(
    slices: {
      c: Vec3;
      rx: number;
      rz: number;
      exp?: number;
      yaw?: number;
      v?: number;
    }[],
    radialSegs: number,
    spec: MatSpec,
    alignToSpine = false,
    capBottom = false,
    capTop = false,
  ): void {
    if (slices.length < 2 || radialSegs < 4) return;
    const m = resolveMat(spec);
    const nSlices = slices.length;

    const superPow = (val: number, e: number): number => {
      const s = val < 0 ? -1 : 1;
      return s * Math.pow(Math.abs(val), e);
    };

    // Build smooth Parallel-Transport (Bishop) orthonormal frame (right, fwd, axis) per slice
    const frames: { right: Vec3; fwd: Vec3; axis: Vec3 }[] = [];
    let prevRight: Vec3 = [1, 0, 0];
    for (let k = 0; k < nSlices; k++) {
      if (alignToSpine && nSlices >= 2) {
        const prev = slices[Math.max(0, k - 1)].c;
        const next = slices[Math.min(nSlices - 1, k + 1)].c;
        let axis = v3Sub(next, prev);
        const len = v3Len(axis);
        axis = len > 1e-5 ? v3Scale(axis, 1 / len) : [0, 1, 0];
        const yaw = slices[k].yaw ?? 0;
        let right: Vec3;
        if (k === 0) {
          const cand: Vec3 = [Math.cos(yaw), 0, -Math.sin(yaw)];
          const d = cand[0] * axis[0] + cand[1] * axis[1] + cand[2] * axis[2];
          right = v3Sub(cand, v3Scale(axis, d));
          if (v3Len(right) < 1e-4) {
            const alt: Vec3 = [0, 0, 1];
            const d2 = alt[0] * axis[0] + alt[1] * axis[1] + alt[2] * axis[2];
            right = v3Sub(alt, v3Scale(axis, d2));
          }
          right = v3Len(right) > 1e-4 ? v3Norm(right) : [1, 0, 0];
        } else {
          const d = prevRight[0] * axis[0] + prevRight[1] * axis[1] + prevRight[2] * axis[2];
          right = v3Sub(prevRight, v3Scale(axis, d));
          right = v3Len(right) > 1e-4 ? v3Norm(right) : prevRight;
        }
        prevRight = right;
        const fwd = v3Norm(v3Cross(right, axis));
        frames.push({ right, fwd, axis });
      } else {
        const yaw = slices[k].yaw ?? 0;
        const cy = Math.cos(yaw);
        const sy = Math.sin(yaw);
        frames.push({
          right: [cy, 0, -sy],
          fwd: [sy, 0, cy],
          axis: [0, 1, 0],
        });
      }
    }

    // Sample position grid P[k][i]
    const grid: Vec3[][] = [];
    for (let k = 0; k < nSlices; k++) {
      const sl = slices[k];
      const fr = frames[k];
      const e = sl.exp ?? 1.0;
      const row: Vec3[] = [];
      for (let i = 0; i <= radialSegs; i++) {
        const a = (i / radialSegs) * Math.PI * 2;
        const lx = sl.rx * superPow(Math.cos(a), e);
        const lz = sl.rz * superPow(Math.sin(a), e);
        row.push([
          sl.c[0] + fr.right[0] * lx + fr.fwd[0] * lz,
          sl.c[1] + fr.right[1] * lx + fr.fwd[1] * lz,
          sl.c[2] + fr.right[2] * lx + fr.fwd[2] * lz,
        ]);
      }
      grid.push(row);
    }

    const base = this.vCount;
    for (let k = 0; k < nSlices; k++) {
      const vCoord = slices[k].v ?? k / (nSlices - 1);
      const kPrev = Math.max(0, k - 1);
      const kNext = Math.min(nSlices - 1, k + 1);
      for (let i = 0; i <= radialSegs; i++) {
        const iWrap = i % radialSegs;
        const iPrev = (iWrap - 1 + radialSegs) % radialSegs;
        const iNext = (iWrap + 1) % radialSegs;
        const dPhi = v3Sub(grid[k][iNext], grid[k][iPrev]);
        const dV = v3Sub(grid[kNext][iWrap], grid[kPrev][iWrap]);
        // Outward normal: dV x dPhi (since a=0 -> +X, a=PI/2 -> +Z, dPhi at a=0 is +Z, dV is +Y, +Y x +Z = +X!)
        let n = v3Cross(dV, dPhi);
        const nl = v3Len(n);
        if (nl > 1e-6) {
          n = v3Scale(n, 1 / nl);
        } else {
          const rad = v3Sub(grid[k][iWrap], slices[k].c);
          n = v3Len(rad) > 1e-5 ? v3Norm(rad) : [0, 1, 0];
        }
        const p = grid[k][i];
        this.pushVertex(
          p[0], p[1], p[2],
          n[0], n[1], n[2],
          i / radialSegs, vCoord,
          m.r, m.g, m.b, m.mat, m.rough, m.metal, m.emis, m.anim,
        );
      }
    }

    const rowStride = radialSegs + 1;
    for (let k = 0; k < nSlices - 1; k++) {
      for (let i = 0; i < radialSegs; i++) {
        const a = base + k * rowStride + i;
        const b = a + 1;
        const c = a + rowStride;
        const d = c + 1;
        this.pushQuad(a, c, d, b);
      }
    }

    if (capBottom && slices[0].rx > 1e-4 && slices[0].rz > 1e-4) {
      const nB = v3Scale(frames[0].axis, -1);
      const c0 = slices[0].c;
      const cIdx = this.pushVertex(c0[0], c0[1], c0[2], nB[0], nB[1], nB[2], 0.5, 0.5, m.r, m.g, m.b, m.mat, m.rough, m.metal, m.emis, m.anim);
      const rStart = this.vCount;
      for (let i = 0; i <= radialSegs; i++) {
        const p = grid[0][i];
        this.pushVertex(p[0], p[1], p[2], nB[0], nB[1], nB[2], i / radialSegs, 0, m.r, m.g, m.b, m.mat, m.rough, m.metal, m.emis, m.anim);
      }
      for (let i = 0; i < radialSegs; i++) this.pushTri(cIdx, rStart + i, rStart + i + 1);
    }

    if (capTop && slices[nSlices - 1].rx > 1e-4 && slices[nSlices - 1].rz > 1e-4) {
      const nT = frames[nSlices - 1].axis;
      const cT = slices[nSlices - 1].c;
      const cIdx = this.pushVertex(cT[0], cT[1], cT[2], nT[0], nT[1], nT[2], 0.5, 0.5, m.r, m.g, m.b, m.mat, m.rough, m.metal, m.emis, m.anim);
      const rStart = this.vCount;
      for (let i = 0; i <= radialSegs; i++) {
        const p = grid[nSlices - 1][i];
        this.pushVertex(p[0], p[1], p[2], nT[0], nT[1], nT[2], i / radialSegs, 1, m.r, m.g, m.b, m.mat, m.rough, m.metal, m.emis, m.anim);
      }
      for (let i = 0; i < radialSegs; i++) this.pushTri(cIdx, rStart + i + 1, rStart + i);
    }
  }

  /**
   * General 3D parametric surface patch (u, v in [0, 1]) with exact finite-difference
   * Jacobian normals — used for sculpted 3D biometric craniofacial meshes, eyelids, & collars.
   */
  addParametricPatch(
    uSegs: number,
    vSegs: number,
    evalFn: (u: number, v: number) => { pos: Vec3; uv?: [number, number] },
    spec: MatSpec,
    closedU = false,
    flipNormal = false,
  ): void {
    const m = resolveMat(spec);
    const posGrid: Vec3[][] = [];
    const uvGrid: [number, number][][] = [];

    for (let iv = 0; iv <= vSegs; iv++) {
      const v = iv / vSegs;
      const pRow: Vec3[] = [];
      const uRow: [number, number][] = [];
      for (let iu = 0; iu <= uSegs; iu++) {
        const u = iu / uSegs;
        const res = evalFn(closedU && iu === uSegs ? 0 : u, v);
        pRow.push(res.pos);
        uRow.push(res.uv ?? [u, v]);
      }
      posGrid.push(pRow);
      uvGrid.push(uRow);
    }

    const base = this.vCount;
    const sign = flipNormal ? -1 : 1;
    for (let iv = 0; iv <= vSegs; iv++) {
      const vPrev = Math.max(0, iv - 1);
      const vNext = Math.min(vSegs, iv + 1);
      for (let iu = 0; iu <= uSegs; iu++) {
        const uWrap = closedU ? iu % uSegs : iu;
        const uPrev = closedU ? (uWrap - 1 + uSegs) % uSegs : Math.max(0, iu - 1);
        const uNext = closedU ? (uWrap + 1) % uSegs : Math.min(uSegs, iu + 1);

        const dU = v3Sub(posGrid[iv][uNext], posGrid[iv][uPrev]);
        const dV = v3Sub(posGrid[vNext][uWrap], posGrid[vPrev][uWrap]);
        let n = v3Cross(dU, dV);
        const nl = v3Len(n);
        if (nl > 1e-6) {
          n = v3Scale(n, sign / nl);
        } else {
          n = [0, sign, 0];
        }
        const p = posGrid[iv][iu];
        const uv = uvGrid[iv][iu];
        this.pushVertex(
          p[0], p[1], p[2],
          n[0], n[1], n[2],
          uv[0], uv[1],
          m.r, m.g, m.b, m.mat, m.rough, m.metal, m.emis, m.anim,
        );
      }
    }

    const row = uSegs + 1;
    for (let iv = 0; iv < vSegs; iv++) {
      for (let iu = 0; iu < uSegs; iu++) {
        const a = base + iv * row + iu;
        const b = a + 1;
        const c = a + row;
        const d = c + 1;
        if (flipNormal) {
          this.pushQuad(a, c, d, b);
        } else {
          this.pushQuad(a, b, d, c);
        }
      }
    }
  }
}

export type CarVariant = 'sedan' | 'pickup' | 'van' | 'box_truck';

export type AppendCar3DOpts = {
  variant: CarVariant;
  x: number;
  y: number;
  z: number;
  yaw: number;
  bodyHex: string;
  brandHex?: string;
  wheelSpin?: number;
  headlightsOn?: boolean;
  braking?: boolean;
  wetness?: number;
  snowAccum?: number;
};

const VEHICLE_COLLISION_LAYER = 16 satisfies typeof CollisionLayer.VEHICLE;
const CAR_LOCAL_MB = new MeshBuilder(1024, 2048);

function emitTaperedPrism(
  mb: MeshBuilder,
  cx: number,
  y0: number,
  y1: number,
  zBot0: number,
  zBot1: number,
  zTop0: number,
  zTop1: number,
  wBot: number,
  wTop: number,
  spec: MatSpec,
  includeBottom = false,
): void {
  const m = resolveMat(spec);
  const hwb = wBot * 0.5;
  const hwt = wTop * 0.5;

  const blf: Vec3 = [cx - hwb, y0, zBot1];
  const brf: Vec3 = [cx + hwb, y0, zBot1];
  const blb: Vec3 = [cx - hwb, y0, zBot0];
  const brb: Vec3 = [cx + hwb, y0, zBot0];
  const tlf: Vec3 = [cx - hwt, y1, zTop1];
  const trf: Vec3 = [cx + hwt, y1, zTop1];
  const tlb: Vec3 = [cx - hwt, y1, zTop0];
  const trb: Vec3 = [cx + hwt, y1, zTop0];

  const emitFace = (p0: Vec3, p1: Vec3, p2: Vec3, p3: Vec3) => {
    const e1 = v3Sub(p1, p0);
    const e2 = v3Sub(p3, p0);
    const cross = v3Cross(e1, e2);
    const n = v3Len(cross) > 1e-6 ? v3Norm(cross) : ([0, 1, 0] as Vec3);
    const base = mb.vertexCount;
    const pts = [p0, p1, p2, p3];
    const uvs: [number, number][] = [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ];
    for (let i = 0; i < 4; i++) {
      mb.pushVertex(
        pts[i][0], pts[i][1], pts[i][2],
        n[0], n[1], n[2],
        uvs[i][0], uvs[i][1],
        m.r, m.g, m.b, m.mat, m.rough, m.metal, m.emis, m.anim,
      );
    }
    mb.pushQuad(base, base + 1, base + 2, base + 3);
  };

  // +Z raked front face (windshield / nose)
  emitFace(blf, brf, trf, tlf);
  // -Z sloped rear face (fastback / tail)
  emitFace(brb, blb, tlb, trb);
  // +X right tumblehome flank
  emitFace(brf, brb, trb, trf);
  // -X left tumblehome flank
  emitFace(blb, blf, tlf, tlb);
  // +Y roof / top deck
  emitFace(tlf, trf, trb, tlb);
  // -Y bottom cap when exposed above ground
  if (includeBottom) {
    emitFace(blb, brb, brf, blf);
  }
}

function emitWheelWellArch(
  mb: MeshBuilder,
  lx: number,
  ly: number,
  lz: number,
  radius: number,
  width: number,
  wellSpec: MatSpec,
): void {
  const wm = resolveMat(wellSpec);
  const sideOut = lx >= 0 ? 1 : -1;
  const archR = radius * 1.14;
  const outerX = lx + sideOut * (width * 0.48);
  const innerX = lx - sideOut * (width * 0.72);
  const segs = 5;

  // Curved recessed wheelhouse arch soffit above tire (ang 0..PI in YZ plane)
  const archStart = mb.vertexCount;
  for (let i = 0; i <= segs; i++) {
    const a = (i / segs) * Math.PI;
    const cz = Math.cos(a);
    const sy = Math.sin(a);
    const py = ly + archR * sy;
    const pz = lz + archR * cz;
    // Inward-facing arch liner normal so underside of fender arch stays darkly shaded
    const n = v3Norm([sideOut * 0.25, -sy, -cz]);
    mb.pushVertex(
      innerX, py, pz,
      n[0], n[1], n[2],
      i / segs, 0,
      wm.r, wm.g, wm.b, wm.mat, wm.rough, wm.metal, wm.emis, wm.anim,
    );
    mb.pushVertex(
      outerX, py, pz,
      n[0], n[1], n[2],
      i / segs, 1,
      wm.r, wm.g, wm.b, wm.mat, wm.rough, wm.metal, wm.emis, wm.anim,
    );
  }
  for (let i = 0; i < segs; i++) {
    const b0 = archStart + i * 2;
    if (sideOut > 0) {
      mb.pushQuad(b0, b0 + 2, b0 + 3, b0 + 1);
    } else {
      mb.pushQuad(b0, b0 + 1, b0 + 3, b0 + 2);
    }
  }

  // Deep dark inner wheel-well backwall behind the wheel so zero sky/ground peeks through
  const backBase = mb.vertexCount;
  const pts: Vec3[] = [
    [innerX, ly - radius * 0.35, lz - archR * 0.96],
    [innerX, ly - radius * 0.35, lz + archR * 0.96],
    [innerX, ly + archR * 0.96, lz + archR * 0.82],
    [innerX, ly + archR * 0.96, lz - archR * 0.82],
  ];
  for (let k = 0; k < 4; k++) {
    mb.pushVertex(
      pts[k][0], pts[k][1], pts[k][2],
      sideOut, 0, 0,
      k % 2, k > 1 ? 1 : 0,
      wm.r, wm.g, wm.b, wm.mat, wm.rough, wm.metal, wm.emis, wm.anim,
    );
  }
  if (sideOut > 0) {
    mb.pushQuad(backBase, backBase + 1, backBase + 2, backBase + 3);
  } else {
    mb.pushQuad(backBase, backBase + 3, backBase + 2, backBase + 1);
  }
}

function emitWheel3D(
  mb: MeshBuilder,
  lx: number,
  ly: number,
  lz: number,
  radius: number,
  width: number,
  spin: number,
  wetness: number,
): void {
  const tireSpec: MatSpec = {
    color: '#181a1e',
    mat: MAT.MATTE,
    roughness: Math.max(0.28, 0.78 - wetness * 0.34),
    metallic: 0.05,
  };
  const alloySpec: MatSpec = {
    color: '#cbd3dc',
    mat: MAT.METAL,
    roughness: Math.max(0.12, 0.28 - wetness * 0.14),
    metallic: 0.88,
  };
  const brakeRotorSpec: MatSpec = {
    color: '#4e555e',
    mat: MAT.METAL,
    roughness: 0.34,
    metallic: 0.82,
  };

  // 18-segment smooth circular tire tread + outer sidewall + round dark brake rotor + 5-spoke alloy rim & lip
  const segs = 18;
  const hw = width * 0.5;
  const rimR = radius * 0.64;
  const lipInR = rimR * 0.84;
  const hubR = rimR * 0.24;
  const sideOut = lx >= 0 ? 1 : -1;

  const tireMat = resolveMat(tireSpec);
  const alloyMat = resolveMat(alloySpec);
  const rotorMat = resolveMat({
    color: '#22262c',
    mat: MAT.METAL,
    roughness: 0.38,
    metallic: 0.78,
  });

  const start = mb.vertexCount;
  for (let i = 0; i <= segs; i++) {
    const u = i / segs;
    const ang = spin + u * Math.PI * 2;
    const cy = Math.cos(ang);
    const sz = Math.sin(ang);
    const py = ly + radius * cy;
    const pz = lz + radius * sz;
    mb.pushVertex(
      lx - hw, py, pz,
      0, cy, sz,
      u, 0,
      tireMat.r, tireMat.g, tireMat.b, tireMat.mat, tireMat.rough, tireMat.metal, tireMat.emis, tireMat.anim,
    );
    mb.pushVertex(
      lx + hw, py, pz,
      0, cy, sz,
      u, 1,
      tireMat.r, tireMat.g, tireMat.b, tireMat.mat, tireMat.rough, tireMat.metal, tireMat.emis, tireMat.anim,
    );
  }
  for (let i = 0; i < segs; i++) {
    const b0 = start + i * 2;
    mb.pushQuad(b0, b0 + 2, b0 + 3, b0 + 1);
  }

  // Sculpted outer tire sidewall annulus (rimR -> radius) + recessed circular dark brake rotor disc
  const capX = lx + sideOut * hw;
  const swStart = mb.vertexCount;
  for (let i = 0; i <= segs; i++) {
    const ang = spin + (i / segs) * Math.PI * 2;
    const cy = Math.cos(ang);
    const sz = Math.sin(ang);
    mb.pushVertex(
      capX, ly + rimR * cy, lz + rimR * sz,
      sideOut * 0.92, cy * 0.25, sz * 0.25,
      0.5 + 0.32 * cy, 0.5 + 0.32 * sz,
      tireMat.r, tireMat.g, tireMat.b, tireMat.mat, tireMat.rough, tireMat.metal, tireMat.emis, tireMat.anim,
    );
    mb.pushVertex(
      capX, ly + radius * cy, lz + radius * sz,
      sideOut * 0.88, cy * 0.42, sz * 0.42,
      0.5 + 0.5 * cy, 0.5 + 0.5 * sz,
      tireMat.r, tireMat.g, tireMat.b, tireMat.mat, tireMat.rough, tireMat.metal, tireMat.emis, tireMat.anim,
    );
  }
  for (let i = 0; i < segs; i++) {
    const b = swStart + i * 2;
    if (sideOut > 0) mb.pushQuad(b, b + 1, b + 3, b + 2);
    else mb.pushQuad(b, b + 2, b + 3, b + 1);
  }

  // Recessed circular dark steel brake rotor behind spokes (12-seg round disc, zero square diamond!)
  const rotorSegs = 12;
  const rotorX = lx + sideOut * (hw - 0.018);
  const rotC = mb.pushVertex(
    rotorX, ly, lz,
    sideOut, 0, 0,
    0.5, 0.5,
    rotorMat.r, rotorMat.g, rotorMat.b, rotorMat.mat, rotorMat.rough, rotorMat.metal, rotorMat.emis, rotorMat.anim,
  );
  const rotRing = mb.vertexCount;
  for (let i = 0; i <= rotorSegs; i++) {
    const ang = spin + (i / rotorSegs) * Math.PI * 2;
    const cy = Math.cos(ang);
    const sz = Math.sin(ang);
    mb.pushVertex(
      rotorX, ly + rimR * 0.96 * cy, lz + rimR * 0.96 * sz,
      sideOut, 0, 0,
      0.5 + 0.5 * cy, 0.5 + 0.5 * sz,
      rotorMat.r, rotorMat.g, rotorMat.b, rotorMat.mat, rotorMat.rough, rotorMat.metal, rotorMat.emis, rotorMat.anim,
    );
  }
  for (let i = 0; i < rotorSegs; i++) {
    if (sideOut > 0) mb.pushTri(rotC, rotRing + i, rotRing + i + 1);
    else mb.pushTri(rotC, rotRing + i + 1, rotRing + i);
  }

  // Circular alloy wheel barrel lip (lipInR -> rimR) + center alloy hub cap + 5 properly front-facing alloy spokes
  const rimX = lx + sideOut * (hw + 0.004);
  const lipStart = mb.vertexCount;
  for (let i = 0; i <= segs; i++) {
    const ang = spin + (i / segs) * Math.PI * 2;
    const cy = Math.cos(ang);
    const sz = Math.sin(ang);
    mb.pushVertex(
      rimX, ly + lipInR * cy, lz + lipInR * sz,
      sideOut, -cy * 0.15, -sz * 0.15,
      0.5 + 0.4 * cy, 0.5 + 0.4 * sz,
      alloyMat.r, alloyMat.g, alloyMat.b, alloyMat.mat, alloyMat.rough, alloyMat.metal, alloyMat.emis, alloyMat.anim,
    );
    mb.pushVertex(
      rimX, ly + rimR * cy, lz + rimR * sz,
      sideOut, cy * 0.15, sz * 0.15,
      0.5 + 0.5 * cy, 0.5 + 0.5 * sz,
      alloyMat.r, alloyMat.g, alloyMat.b, alloyMat.mat, alloyMat.rough, alloyMat.metal, alloyMat.emis, alloyMat.anim,
    );
  }
  for (let i = 0; i < segs; i++) {
    const b = lipStart + i * 2;
    if (sideOut > 0) mb.pushQuad(b, b + 1, b + 3, b + 2);
    else mb.pushQuad(b, b + 2, b + 3, b + 1);
  }

  const spokeX = lx + sideOut * (hw + 0.007);
  const hubC = mb.pushVertex(
    spokeX + sideOut * 0.002, ly, lz,
    sideOut, 0, 0,
    0.5, 0.5,
    alloyMat.r, alloyMat.g, alloyMat.b, alloyMat.mat, alloyMat.rough, alloyMat.metal, alloyMat.emis, alloyMat.anim,
  );
  const hubRing = mb.vertexCount;
  for (let i = 0; i <= 10; i++) {
    const ang = spin + (i / 10) * Math.PI * 2;
    const cy = Math.cos(ang);
    const sz = Math.sin(ang);
    mb.pushVertex(
      spokeX + sideOut * 0.002, ly + hubR * cy, lz + hubR * sz,
      sideOut, 0, 0,
      0.5 + 0.5 * cy, 0.5 + 0.5 * sz,
      alloyMat.r, alloyMat.g, alloyMat.b, alloyMat.mat, alloyMat.rough, alloyMat.metal, alloyMat.emis, alloyMat.anim,
    );
  }
  for (let i = 0; i < 10; i++) {
    if (sideOut > 0) mb.pushTri(hubC, hubRing + i, hubRing + i + 1);
    else mb.pushTri(hubC, hubRing + i + 1, hubRing + i);
  }

  for (let s = 0; s < 5; s++) {
    const a = spin + (s / 5) * Math.PI * 2;
    const ry = Math.cos(a);
    const rz = Math.sin(a);
    const ty = -rz;
    const tz = ry;
    const w0 = 0.026;
    const w1 = 0.019;
    const r0 = hubR * 0.75;
    const r1 = lipInR * 1.03;
    const sb0 = mb.vertexCount;
    const sPts: [number, number][] = [
      [ly + ry * r0 - ty * w0, lz + rz * r0 - tz * w0],
      [ly + ry * r1 - ty * w1, lz + rz * r1 - tz * w1],
      [ly + ry * r1 + ty * w1, lz + rz * r1 + tz * w1],
      [ly + ry * r0 + ty * w0, lz + rz * r0 + tz * w0],
    ];
    for (let k = 0; k < 4; k++) {
      mb.pushVertex(
        spokeX, sPts[k][0], sPts[k][1],
        sideOut, 0, 0,
        k % 2, k > 1 ? 1 : 0,
        alloyMat.r, alloyMat.g, alloyMat.b, alloyMat.mat, alloyMat.rough, alloyMat.metal, alloyMat.emis, alloyMat.anim,
      );
    }
    if (sideOut > 0) mb.pushQuad(sb0, sb0 + 1, sb0 + 2, sb0 + 3);
    else mb.pushQuad(sb0, sb0 + 3, sb0 + 2, sb0 + 1);
  }
}

/**
 * RS-117 / O3 + RS-124 / O4: Build a next-gen sculpted 3D street vehicle (`sedan`, `pickup`, `van`, `box_truck`)
 * with dark recessed wheel-well arches, tapered aerodynamic greenhouse, A/C pillars, visible interior
 * headrest/dashboard silhouette, windshield wipers, sculpted side mirrors with `MAT.MIRROR` glass,
 * recessed door handles, shark-fin roof antenna, front splitter, grille bars, LED DRL eyebrows,
 * wrap-around crimson LED tail-light bar, rear diffuser, twin chrome exhaust tips, and optional snow cap
 * strictly within `< 900` vertices per vehicle.
 * Returns its world-space `BoxCollider2D` on `CollisionLayer.VEHICLE`.
 */
export function appendCar3D(mb: MeshBuilder, opts: AppendCar3DOpts): BoxCollider2D {
  const local = CAR_LOCAL_MB;
  local.clear();

  const wet = Math.max(0, Math.min(1, opts.wetness ?? 0));
  const snow = Math.max(0, Math.min(1, opts.snowAccum ?? 0));
  const spin = opts.wheelSpin ?? 0;
  const headlightsOn = Boolean(opts.headlightsOn);
  const braking = Boolean(opts.braking);

  const paintSpec: MatSpec = {
    color: opts.bodyHex,
    mat: MAT.METAL,
    roughness: Math.max(0.18, 0.32 - wet * 0.12),
    metallic: 0.32 + wet * 0.06,
  };
  const trimSpec: MatSpec = {
    color: '#1d2126',
    mat: MAT.METAL,
    roughness: Math.max(0.22, 0.50 - wet * 0.18),
    metallic: 0.36,
  };
  const wellSpec: MatSpec = {
    color: '#0c0e12',
    mat: MAT.MATTE,
    roughness: 0.92,
    metallic: 0.02,
  };
  const interiorSpec: MatSpec = {
    color: '#14171c',
    mat: MAT.MATTE,
    roughness: 0.84,
    metallic: 0.04,
  };
  const chromeSpec: MatSpec = {
    color: '#d4dce4',
    mat: MAT.METAL,
    roughness: 0.14,
    metallic: 0.92,
  };
  const mirrorGlassSpec: MatSpec = {
    color: '#b8ccdc',
    mat: MAT.MIRROR,
    roughness: 0.04,
  };
  // Deep smoked automotive privacy glass with crisp clearcoat & SSR/HDRI sky reflections (NOT storefront interior!)
  const glassSpec: MatSpec = {
    color: '#080e16',
    mat: MAT.METAL,
    roughness: Math.max(0.04, 0.08 - wet * 0.03),
    metallic: 0.08,
  };
  const headlightSpec: MatSpec = headlightsOn
    ? { color: '#fff6dc', mat: MAT.EMISSIVE, roughness: 0.08, emissive: 1.45 }
    : { color: '#dce6f0', mat: MAT.GLASS_BOTTLE, roughness: 0.12, emissive: 0.08 };
  const turnLampSpec: MatSpec = {
    color: '#ff9d2e',
    mat: headlightsOn ? MAT.EMISSIVE : MAT.GLASS_BOTTLE,
    roughness: 0.16,
    emissive: headlightsOn ? 0.68 : 0.05,
  };
  const tailLightSpec: MatSpec = braking
    ? { color: '#ff2018', mat: MAT.EMISSIVE, roughness: 0.09, emissive: 1.55 }
    : headlightsOn
      ? { color: '#c41d18', mat: MAT.EMISSIVE, roughness: 0.14, emissive: 0.52 }
      : { color: '#741416', mat: MAT.GLASS_BOTTLE, roughness: 0.16, emissive: 0.06 };
  const snowSpec: MatSpec = {
    color: '#f3f7fc',
    mat: MAT.MATTE,
    roughness: 0.86,
    metallic: 0.0,
  };

  let width = 1.82;
  let length = 4.45;
  let wheelR = 0.33;
  let wheelW = 0.22;
  let wheelbase = 2.68;
  let chassisH = 0.54;
  let clearance = 0.21;

  if (opts.variant === 'pickup') {
    width = 1.94;
    length = 5.15;
    wheelR = 0.38;
    wheelW = 0.25;
    wheelbase = 3.15;
    chassisH = 0.60;
    clearance = 0.27;
  } else if (opts.variant === 'van') {
    width = 1.96;
    length = 5.05;
    wheelR = 0.36;
    wheelW = 0.24;
    wheelbase = 3.05;
    chassisH = 0.58;
    clearance = 0.23;
  } else if (opts.variant === 'box_truck') {
    width = 2.24;
    length = 6.40;
    wheelR = 0.42;
    wheelW = 0.28;
    wheelbase = 3.85;
    chassisH = 0.60;
    clearance = 0.29;
  }

  const halfW = width * 0.5;
  const halfL = length * 0.5;
  const axleHalfZ = wheelbase * 0.5;
  const wheelX = halfW - wheelW * 0.40;
  const bodyBottomY = clearance;
  const beltY = bodyBottomY + chassisH;
  const archTopY = wheelR * 2.13;
  const wellClearZ = wheelR * 1.15;

  // 1. Dark recessed wheel-well arches behind all 4 wheels + narrowed central chassis tub
  emitWheelWellArch(local, -wheelX, wheelR, axleHalfZ, wheelR, wheelW, wellSpec);
  emitWheelWellArch(local, wheelX, wheelR, axleHalfZ, wheelR, wheelW, wellSpec);
  emitWheelWellArch(local, -wheelX, wheelR, -axleHalfZ, wheelR, wheelW, wellSpec);
  emitWheelWellArch(local, wheelX, wheelR, -axleHalfZ, wheelR, wheelW, wellSpec);

  // Underbody belly pan + full-width upper beltline above wheel wells + sculpted rocker skirts between axles
  local.addQuad(0, bodyBottomY + 0.02, 0, width - wheelW * 1.6, length * 0.92, trimSpec, [Math.PI * 0.5, 0, 0]);
  const upperBandY0 = Math.min(beltY - 0.14, archTopY);
  emitTaperedPrism(
    local,
    0,
    upperBandY0,
    beltY,
    -halfL * 0.97,
    halfL * 0.97,
    -halfL * 0.94,
    halfL * 0.94,
    width,
    width * 0.96,
    paintSpec,
    false,
  );
  // Sculpted painted lower rocker panels between front & rear wheel wells + dark lower side skirts
  const rockerSpanZ = Math.max(0.4, (axleHalfZ - wellClearZ) * 2);
  emitTaperedPrism(local, 0, bodyBottomY, upperBandY0, -rockerSpanZ * 0.5, rockerSpanZ * 0.5, -rockerSpanZ * 0.5, rockerSpanZ * 0.5, width * 0.99, width * 0.99, paintSpec, false);
  for (const sx of [-1, 1] as const) {
    local.addQuad(sx * (halfW - 0.002), bodyBottomY + 0.035, 0, rockerSpanZ * 0.98, 0.05, trimSpec, [0, sx > 0 ? Math.PI * 0.5 : -Math.PI * 0.5, 0]);
  }

  const frontOverZ0 = axleHalfZ + wellClearZ * 0.94;
  emitTaperedPrism(
    local,
    0,
    bodyBottomY + 0.02,
    upperBandY0 + 0.02,
    frontOverZ0,
    halfL,
    frontOverZ0,
    halfL * 0.98,
    width * 0.98,
    width,
    paintSpec,
    false,
  );

  const rearOverZ1 = -axleHalfZ - wellClearZ * 0.94;
  emitTaperedPrism(
    local,
    0,
    bodyBottomY + 0.03,
    upperBandY0 + 0.02,
    -halfL,
    rearOverZ1,
    -halfL * 0.98,
    rearOverZ1,
    width * 0.97,
    width,
    paintSpec,
    false,
  );

  // 2. Front aerodynamic splitter, lower air intake mesh & chrome/black radiator grille bars
  emitTaperedPrism(local, 0, bodyBottomY, bodyBottomY + 0.045, halfL - 0.14, halfL + 0.02, halfL - 0.14, halfL + 0.01, width * 0.96, width * 0.94, trimSpec, false);
  local.addQuad(0, bodyBottomY + 0.12, halfL + 0.006, width * 0.58, 0.10, wellSpec);
  const grilleY = bodyBottomY + chassisH * 0.58;
  local.addQuad(0, grilleY, halfL + 0.006, width * 0.48, chassisH * 0.36, wellSpec);
  for (const barOff of [-0.055, 0, 0.055]) {
    local.addQuad(0, grilleY + barOff, halfL + 0.012, width * 0.45, 0.022, barOff === 0 ? chromeSpec : trimSpec);
  }

  // Rear aerodynamic diffuser + twin chrome exhaust tips + rear license plate
  emitTaperedPrism(local, 0, bodyBottomY + 0.015, bodyBottomY + 0.14, -halfL - 0.008, -halfL + 0.10, -halfL + 0.004, -halfL + 0.10, width * 0.78, width * 0.74, trimSpec, false);
  for (const exSide of [-1, 1] as const) {
    local.addCylinder(
      exSide * (width * 0.31),
      bodyBottomY + 0.065,
      -halfL - 0.01,
      0.036,
      0.036,
      0.11,
      5,
      chromeSpec,
      [Math.PI * 0.5, 0, 0],
      false,
      false,
    );
  }
  local.addQuad(0, bodyBottomY + chassisH * 0.48, -halfL - 0.012, 0.32, 0.15, {
    color: '#e6eaef',
    mat: MAT.MATTE,
    roughness: 0.48,
  }, [0, Math.PI, 0]);

  // Helper for sculpted aero side mirrors (painted teardrop shell + rear-facing MAT.MIRROR glass)
  const emitSideMirrors = (mz: number, my: number) => {
    for (const sx of [-1, 1] as const) {
      emitTaperedPrism(
        local,
        sx * (halfW + 0.065),
        my - 0.035,
        my + 0.045,
        mz - 0.06,
        mz + 0.08,
        mz - 0.05,
        mz + 0.05,
        0.13,
        0.10,
        paintSpec,
        false,
      );
      local.addQuad(sx * (halfW + 0.07), my + 0.005, mz - 0.062, 0.10, 0.062, mirrorGlassSpec, [0, Math.PI, 0]);
    }
  };

  // Helper for recessed door handle pockets + flush chrome pull bars
  const emitDoorHandles = (zList: readonly number[], hy: number) => {
    for (const hz of zList) {
      for (const sx of [-1, 1] as const) {
        const rotY = sx > 0 ? Math.PI * 0.5 : -Math.PI * 0.5;
        local.addQuad(sx * (halfW + 0.003), hy, hz, 0.16, 0.042, wellSpec, [0, rotY, 0]);
        local.addQuad(sx * (halfW + 0.009), hy, hz, 0.14, 0.020, chromeSpec, [0, rotY, 0]);
      }
    }
  };

  // Helper for twin windshield wipers resting at base of windshield cowl
  const emitWipers = (wz: number, wy: number, spanW: number) => {
    local.addQuad(-spanW * 0.18, wy, wz, spanW * 0.38, 0.022, trimSpec, [-0.55, 0, -0.06]);
    local.addQuad(spanW * 0.20, wy, wz, spanW * 0.36, 0.022, trimSpec, [-0.55, 0, -0.05]);
  };

  // 3. Variant-specific tapered greenhouse, pillars, interior headrests/dash, mirrors, handles & shark-fin
  let chmslY = beltY + 0.44;
  let chmslZ = -halfL + 0.12;

  if (opts.variant === 'sedan') {
    const cabH = 0.54;
    // Sculpted sloped front hood power-dome & tapered rear decklid
    emitTaperedPrism(local, 0, beltY - 0.01, beltY + 0.08, 0.82, halfL * 0.96, 0.85, halfL * 0.88, width * 0.94, width * 0.82, paintSpec, false);
    emitTaperedPrism(local, 0, beltY - 0.01, beltY + 0.06, -halfL * 0.94, -1.10, -halfL * 0.88, -1.05, width * 0.92, width * 0.82, paintSpec, false);

    // Sleek tapered fastback glass greenhouse + painted roof cap
    emitTaperedPrism(local, 0, beltY, beltY + cabH * 0.94, -1.22, 0.92, -0.82, 0.34, width * 0.88, width * 0.74, glassSpec, false);
    emitTaperedPrism(local, 0, beltY + cabH * 0.90, beltY + cabH, -0.86, 0.36, -0.80, 0.30, width * 0.75, width * 0.71, paintSpec, false);

    // Angled A-pillars & C-pillars + center B-pillars
    for (const sx of [-1, 1] as const) {
      local.addLimb([sx * width * 0.43, beltY + 0.02, 0.88], [sx * width * 0.36, beltY + cabH * 0.93, 0.33], 0.028, 0.024, 3, paintSpec, false);
      local.addLimb([sx * width * 0.43, beltY + 0.02, -1.18], [sx * width * 0.36, beltY + cabH * 0.93, -0.80], 0.034, 0.028, 3, paintSpec, false);
      local.addQuad(sx * width * 0.415, beltY + cabH * 0.46, -0.18, 0.075, cabH * 0.86, trimSpec, [0, sx > 0 ? Math.PI * 0.5 : -Math.PI * 0.5, 0]);
    }

    // Interior dashboard cowl + twin front headrest silhouettes inside greenhouse
    emitTaperedPrism(local, 0, beltY + 0.06, beltY + 0.20, 0.42, 0.70, 0.44, 0.66, width * 0.72, width * 0.68, interiorSpec, false);
    for (const hx of [-0.36, 0.36]) {
      emitTaperedPrism(local, hx, beltY + 0.16, beltY + 0.39, -0.15, -0.05, -0.14, -0.06, 0.20, 0.16, interiorSpec, false);
    }

    // Wipers, aero side mirrors, 4 recessed door handles & shark-fin roof antenna
    emitWipers(0.90, beltY + 0.088, width * 0.78);
    emitSideMirrors(0.66, beltY + 0.12);
    emitDoorHandles([0.18, -0.58], beltY - 0.08);
    emitTaperedPrism(local, 0, beltY + cabH - 0.01, beltY + cabH + 0.085, -0.78, -0.58, -0.76, -0.68, 0.05, 0.014, paintSpec, false);
    chmslY = beltY + cabH - 0.04;
    chmslZ = -0.84;

    if (snow > 0.05) {
      const sh = 0.025 + 0.065 * snow;
      emitTaperedPrism(local, 0, beltY + cabH, beltY + cabH + sh, -0.78, 0.28, -0.74, 0.24, width * 0.70, width * 0.64, snowSpec, false);
      emitTaperedPrism(local, 0, beltY + 0.075, beltY + 0.075 + sh * 0.75, 0.90, halfL * 0.86, 0.94, halfL * 0.82, width * 0.78, width * 0.72, snowSpec, false);
    }
  } else if (opts.variant === 'pickup') {
    const cabH = 0.64;
    // Muscular sculpted front hood
    emitTaperedPrism(local, 0, beltY - 0.01, beltY + 0.11, 1.16, halfL * 0.96, 1.18, halfL * 0.88, width * 0.95, width * 0.86, paintSpec, false);
    // Tapered crew-cab greenhouse + roof cap
    emitTaperedPrism(local, 0, beltY, beltY + cabH * 0.94, -0.48, 1.20, -0.40, 0.72, width * 0.90, width * 0.80, glassSpec, false);
    emitTaperedPrism(local, 0, beltY + cabH * 0.90, beltY + cabH, -0.42, 0.74, -0.38, 0.68, width * 0.81, width * 0.77, paintSpec, false);

    for (const sx of [-1, 1] as const) {
      local.addLimb([sx * width * 0.44, beltY + 0.02, 1.16], [sx * width * 0.39, beltY + cabH * 0.93, 0.70], 0.032, 0.026, 3, paintSpec, false);
      local.addLimb([sx * width * 0.44, beltY + 0.02, -0.45], [sx * width * 0.39, beltY + cabH * 0.93, -0.38], 0.036, 0.030, 3, paintSpec, false);
    }
    emitTaperedPrism(local, 0, beltY + 0.08, beltY + 0.23, 0.74, 1.02, 0.76, 0.98, width * 0.76, width * 0.70, interiorSpec, false);
    for (const hx of [-0.40, 0.40]) {
      emitTaperedPrism(local, hx, beltY + 0.20, beltY + 0.44, 0.23, 0.33, 0.24, 0.32, 0.22, 0.17, interiorSpec, false);
    }

    // Open pickup bed behind cab: dark liner floor + side rails + sculpted tailgate
    const bedZ0 = -halfL + 0.08;
    const bedZ1 = -0.52;
    const bedLen = Math.max(0.8, bedZ1 - bedZ0);
    const bedMidZ = (bedZ0 + bedZ1) * 0.5;
    local.addQuad(0, beltY - 0.12, bedMidZ, width * 0.86, bedLen, wellSpec, [-Math.PI * 0.5, 0, 0]);
    for (const sx of [-1, 1] as const) {
      emitTaperedPrism(local, sx * (halfW - 0.075), beltY - 0.04, beltY + 0.17, bedZ0, bedZ1, bedZ0, bedZ1, 0.14, 0.12, paintSpec, false);
    }
    emitTaperedPrism(local, 0, beltY - 0.04, beltY + 0.16, bedZ0, bedZ0 + 0.10, bedZ0 + 0.01, bedZ0 + 0.10, width * 0.94, width * 0.92, paintSpec, false);

    emitWipers(1.18, beltY + 0.115, width * 0.82);
    emitSideMirrors(0.92, beltY + 0.16);
    emitDoorHandles([0.52, -0.14], beltY - 0.08);
    emitTaperedPrism(local, 0, beltY + cabH - 0.01, beltY + cabH + 0.085, -0.32, -0.12, -0.30, -0.22, 0.055, 0.015, trimSpec, false);
    chmslY = beltY + cabH - 0.04;
    chmslZ = -0.43;

    if (snow > 0.05) {
      const sh = 0.028 + 0.07 * snow;
      emitTaperedPrism(local, 0, beltY + cabH, beltY + cabH + sh, -0.36, 0.66, -0.32, 0.62, width * 0.75, width * 0.68, snowSpec, false);
      emitTaperedPrism(local, 0, beltY - 0.11, beltY - 0.11 + sh * 0.85, bedZ0 + 0.08, bedZ1 - 0.04, bedZ0 + 0.10, bedZ1 - 0.06, width * 0.80, width * 0.76, snowSpec, false);
    }
  } else if (opts.variant === 'van') {
    const suvH = 0.74;
    // Sleek full-size Touring SUV / Crossover profile: sculpted front hood + full panoramic smoked glass greenhouse + roof rails!
    emitTaperedPrism(local, 0, beltY - 0.01, beltY + 0.10, 1.05, halfL * 0.96, 1.08, halfL * 0.88, width * 0.95, width * 0.86, paintSpec, false);
    emitTaperedPrism(local, 0, beltY, beltY + suvH * 0.92, -halfL * 0.92, 1.12, -halfL * 0.82, 0.58, width * 0.91, width * 0.80, glassSpec, false);
    emitTaperedPrism(local, 0, beltY + suvH * 0.88, beltY + suvH, -halfL * 0.84, 0.62, -halfL * 0.78, 0.54, width * 0.82, width * 0.76, paintSpec, false);
    for (const sx of [-1, 1] as const) {
      // Painted A, B, C & D pillars + black anodized roof rails
      local.addLimb([sx * width * 0.45, beltY + 0.02, 1.08], [sx * width * 0.39, beltY + suvH * 0.92, 0.56], 0.032, 0.026, 3, paintSpec, false);
      local.addLimb([sx * width * 0.45, beltY + 0.02, -halfL * 0.90], [sx * width * 0.39, beltY + suvH * 0.92, -halfL * 0.80], 0.042, 0.034, 3, paintSpec, false);
      local.addQuad(sx * width * 0.435, beltY + suvH * 0.45, 0.02, 0.075, suvH * 0.84, trimSpec, [0, sx > 0 ? Math.PI * 0.5 : -Math.PI * 0.5, 0]);
      local.addQuad(sx * width * 0.435, beltY + suvH * 0.45, -0.92, 0.075, suvH * 0.84, trimSpec, [0, sx > 0 ? Math.PI * 0.5 : -Math.PI * 0.5, 0]);
      local.addBox(sx * width * 0.34, beltY + suvH + 0.025, -0.45, 0.032, 0.035, length * 0.52, trimSpec);
    }
    emitTaperedPrism(local, 0, beltY + 0.08, beltY + 0.24, 0.62, 0.94, 0.64, 0.90, width * 0.76, width * 0.70, interiorSpec, false);
    emitWipers(1.10, beltY + 0.105, width * 0.82);
    emitSideMirrors(0.78, beltY + 0.16);
    emitDoorHandles([0.28, -0.62], beltY - 0.06);
    chmslY = beltY + suvH - 0.04;
    chmslZ = -halfL * 0.84;

    if (opts.brandHex) {
      const brandSpec: MatSpec = {
        color: opts.brandHex,
        mat: MAT.METAL,
        roughness: Math.max(0.12, 0.3 - wet * 0.14),
        metallic: 0.35,
      };
      for (const sx of [-1, 1] as const) {
        local.addQuad(sx * (halfW + 0.004), beltY - 0.18, -0.15, length * 0.54, 0.06, brandSpec, [0, sx > 0 ? Math.PI * 0.5 : -Math.PI * 0.5, 0]);
      }
    }
    if (snow > 0.05) {
      const sh = 0.03 + 0.075 * snow;
      emitTaperedPrism(local, 0, beltY + suvH, beltY + suvH + sh, -halfL * 0.78, 0.52, -halfL * 0.74, 0.48, width * 0.76, width * 0.70, snowSpec, false);
    }
  } else {
    // 'box_truck': sculpted aerodynamic cab + roof wind deflector + tall cargo box
    const cabLen = 1.48;
    const cabH = 1.02;
    const cabZ0 = halfL - cabLen - 0.12;
    const cabZ1 = halfL - 0.10;
    emitTaperedPrism(local, 0, beltY, beltY + cabH, cabZ0, cabZ1, cabZ0 + 0.04, cabZ1 - 0.28, width * 0.90, width * 0.84, paintSpec, false);
    emitTaperedPrism(local, 0, beltY + cabH * 0.26, beltY + cabH * 0.86, cabZ0 + 0.42, cabZ1 + 0.01, cabZ0 + 0.44, cabZ1 - 0.26, width * 0.86, width * 0.81, glassSpec, false);
    // Roof aero fairing bridging cab to tall cargo box
    emitTaperedPrism(local, 0, beltY + cabH, beltY + 1.34, cabZ0 + 0.02, cabZ0 + 0.72, cabZ0 + 0.02, cabZ0 + 0.18, width * 0.84, width * 0.92, paintSpec, false);

    emitWipers(cabZ1 - 0.01, beltY + cabH * 0.27, width * 0.76);
    emitSideMirrors(cabZ1 - 0.32, beltY + 0.34);
    emitDoorHandles([cabZ0 + 0.55], beltY + 0.04);

    const boxH = 1.38;
    const boxZ0 = -halfL + 0.06;
    const boxZ1 = cabZ0 - 0.08;
    const boxLen = Math.max(2.4, boxZ1 - boxZ0);
    const boxMidZ = (boxZ0 + boxZ1) * 0.5;
    local.addBox(0, beltY + boxH * 0.5 - 0.04, boxMidZ, width, boxH, boxLen, {
      color: opts.bodyHex,
      mat: MAT.METAL,
      roughness: Math.max(0.14, 0.34 - wet * 0.15),
      metallic: 0.32,
    });
    // Rear roll-up cargo door inset
    local.addQuad(0, beltY + boxH * 0.48 - 0.04, boxZ0 - 0.012, width * 0.86, boxH * 0.84, chromeSpec, [0, Math.PI, 0]);
    chmslY = beltY + boxH - 0.10;
    chmslZ = boxZ0 - 0.015;

    if (opts.brandHex) {
      const brandSpec: MatSpec = {
        color: opts.brandHex,
        mat: MAT.METAL,
        roughness: Math.max(0.12, 0.28 - wet * 0.14),
        metallic: 0.22,
      };
      for (const sx of [-1, 1] as const) {
        local.addQuad(sx * (halfW + 0.008), beltY + boxH * 0.48, boxMidZ, boxLen * 0.88, 0.28, brandSpec, [0, sx > 0 ? Math.PI * 0.5 : -Math.PI * 0.5, 0]);
      }
    }
    if (snow > 0.05) {
      const sh = 0.032 + 0.08 * snow;
      emitTaperedPrism(local, 0, beltY + boxH - 0.04, beltY + boxH - 0.04 + sh, boxZ0 + 0.04, boxZ1 - 0.04, boxZ0 + 0.08, boxZ1 - 0.08, width * 0.95, width * 0.90, snowSpec, false);
    }
  }

  // 4. Projector headlights, crisp LED DRL eyebrow strips (+Z) & wrap-around crimson LED tail-light bar (-Z)
  const lampY = bodyBottomY + chassisH * 0.62;
  const lampSpread = halfW * 0.71;
  for (const sx of [-1, 1] as const) {
    // Main projector headlamp + angled upper LED DRL eyebrow strip + amber corner turn marker
    local.addQuad(sx * lampSpread, lampY - 0.015, halfL + 0.009, 0.26, 0.095, headlightSpec);
    local.addQuad(sx * (lampSpread * 0.98), lampY + 0.058, halfL + 0.011, 0.30, 0.024, headlightSpec, [0, 0, sx * -0.10]);
    local.addQuad(sx * (halfW * 0.91), lampY - 0.01, halfL + 0.006, 0.09, 0.09, turnLampSpec, [0, sx * 0.24, 0]);
    // Outer crimson tail-light clusters wrapping onto rear quarter fenders
    local.addQuad(sx * lampSpread, lampY + 0.03, -halfL - 0.009, 0.30, 0.11, tailLightSpec, [0, Math.PI, 0]);
    local.addQuad(sx * (halfW + 0.006), lampY + 0.03, -halfL + 0.085, 0.15, 0.09, tailLightSpec, [0, sx > 0 ? Math.PI * 0.5 : -Math.PI * 0.5, 0]);
  }
  // Full-width signature wrap-around crimson LED lightbar across rear fascia
  local.addQuad(0, lampY + 0.055, -halfL - 0.011, lampSpread * 2.0, 0.036, tailLightSpec, [0, Math.PI, 0]);
  if (braking) {
    local.addQuad(0, chmslY, chmslZ - 0.008, 0.40, 0.04, tailLightSpec, [0, Math.PI, 0]);
  }

  // 5. Four sculpted alloy wheels rotated around their axle by `wheelSpin`
  emitWheel3D(local, -wheelX, wheelR, axleHalfZ, wheelR, wheelW, spin, wet);
  emitWheel3D(local, wheelX, wheelR, axleHalfZ, wheelR, wheelW, spin, wet);
  emitWheel3D(local, -wheelX, wheelR, -axleHalfZ, wheelR, wheelW, spin, wet);
  emitWheel3D(local, wheelX, wheelR, -axleHalfZ, wheelR, wheelW, spin, wet);

  // Transform car into world space at (opts.x, opts.y, opts.z) with heading `opts.yaw`
  const xform = mat4TRS(opts.x, opts.y, opts.z, 0, opts.yaw, 0);
  mb.appendMesh(local.build(), xform);

  const absCos = Math.abs(Math.cos(opts.yaw));
  const absSin = Math.abs(Math.sin(opts.yaw));
  const extX = halfW * absCos + halfL * absSin;
  const extZ = halfW * absSin + halfL * absCos;
  return {
    minX: opts.x - extX,
    maxX: opts.x + extX,
    minZ: opts.z - extZ,
    maxZ: opts.z + extZ,
    tag: `car_${opts.variant}`,
    layer: VEHICLE_COLLISION_LAYER,
  };
}
