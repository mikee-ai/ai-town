/**
 * RS-118 / O2: GPU Instancing for Distant `LOD2` Crowd Silhouettes.
 *
 * Builds 3 lightweight 1:7.5 humanoid silhouette prototypes ONCE (`<= 160` tris each):
 *   0 = slim / ectomorph
 *   1 = medium / mesomorph
 *   2 = broad / endomorph
 *
 * Per-instance buffer layout (20 floats = 80 bytes, zero per-frame heap allocations):
 *   0..15  : column-major `mat4` world TRS (`a_iModel0..a_iModel3` at locations 5..8)
 *   16..19 : `vec4(r, g, b, walkPhase)` (`a_iColorPhase` at location 9)
 */

import { type BuiltMesh, MAT, MeshBuilder, VERTEX_STRIDE } from './geometry';

export const MAX_CROWD_INSTANCES = 64;
export const CROWD_BUCKET_COUNT = 3;
export const INSTANCE_FLOATS = 20;
export const INSTANCE_STRIDE_FLOATS = INSTANCE_FLOATS;

export type CrowdBucket = 0 | 1 | 2;

export type CrowdInstanceSpec = {
  x: number;
  y: number;
  z: number;
  yaw: number;
  scale?: number;
  scaleY?: number;
  scaleXZ?: number;
  shirtHex?: string;
  topHex?: string;
  walkPhase: number;
};

/** Neutral walkPhase where `sin(phase +/- PI/2) == 0` so stationary actors stand with planted legs. */
export const IDLE_WALK_PHASE = Math.PI * 0.5;

const BODY_WIDTH_FACTORS: readonly [number, number, number] = [0.87, 1.0, 1.16];

let cachedPrototypes: readonly [BuiltMesh, BuiltMesh, BuiltMesh] | null = null;

export function crowdBucketForSomatotype(somatotype?: string): CrowdBucket {
  if (somatotype === 'ectomorph') return 0;
  if (somatotype === 'endomorph') return 2;
  return 1;
}

export const lod2BucketForSomatotype = crowdBucketForSomatotype;

function buildSinglePrototype(breadth: number): BuiltMesh {
  const mb = new MeshBuilder(256, 512);

  const hipX = 0.092 * breadth;
  const legRTop = 0.068 * breadth;
  const legRBot = 0.050 * breadth;
  const torsoWaistR = 0.128 * breadth;
  const torsoChestR = 0.162 * breadth;
  const armX = 0.194 * breadth;
  const armRTop = 0.046 * breadth;
  const armRBot = 0.036 * breadth;

  // Grounded dark slate trousers & shoes (y <= 0.818 so torso tinting at y > 0.82 never touches legs)
  // Left leg encodes sign -1 in a_anim and -2.0 in a_params.w; right leg encodes +1 and +2.0.
  const leftLegMat = {
    color: '#2c3442',
    mat: MAT.CHARACTER,
    roughness: 0.78,
    metallic: 0.0,
    emissive: -2.0,
    anim: -1.0,
  } as const;
  const rightLegMat = {
    color: '#2c3442',
    mat: MAT.CHARACTER,
    roughness: 0.78,
    metallic: 0.0,
    emissive: 2.0,
    anim: 1.0,
  } as const;
  const leftShoeMat = {
    color: '#1e1c1b',
    mat: MAT.CHARACTER,
    roughness: 0.72,
    metallic: 0.0,
    emissive: -2.0,
    anim: -1.0,
  } as const;
  const rightShoeMat = {
    color: '#1e1c1b',
    mat: MAT.CHARACTER,
    roughness: 0.72,
    metallic: 0.0,
    emissive: 2.0,
    anim: 1.0,
  } as const;
  const pelvisMat = {
    color: '#28303d',
    mat: MAT.CHARACTER,
    roughness: 0.78,
    metallic: 0.0,
    emissive: 0.0,
    anim: 0.0,
  } as const;

  // White neutral garment vertices on torso/sleeves (MAT.FABRIC = 6, y > 0.82) for per-instance RGB tint
  const shirtMat = {
    color: '#ffffff',
    mat: MAT.FABRIC,
    roughness: 0.78,
    metallic: 0.0,
    emissive: 0.0,
    anim: 0.0,
  } as const;

  // Grounded warm-neutral skin & dark brown hair crown on head/neck
  const skinMat = {
    color: '#c69474',
    mat: MAT.CHARACTER,
    roughness: 0.48,
    metallic: 0.38,
    emissive: 0.0,
    anim: 0.0,
  } as const;
  const hairMat = {
    color: '#2f2219',
    mat: MAT.HAIR,
    roughness: 0.52,
    metallic: 0.0,
    emissive: 0.0,
    anim: 0.0,
  } as const;

  // 1. Two articulated legs (y: 0.07 .. 0.81) + grounded shoes (y: 0.00 .. 0.08): 10*2 + 12*2 = 44 tris
  mb.addCylinder(-hipX, 0.44, 0, legRBot, legRTop, 0.74, 5, leftLegMat, undefined, false, false);
  mb.addCylinder(hipX, 0.44, 0, legRBot, legRTop, 0.74, 5, rightLegMat, undefined, false, false);
  mb.addBox(-hipX, 0.04, 0.025, 0.095 * breadth, 0.08, 0.20, leftShoeMat);
  mb.addBox(hipX, 0.04, 0.025, 0.095 * breadth, 0.08, 0.20, rightShoeMat);

  // 2. Pelvis bridge (y: 0.74 .. 0.816 <= 0.82): 12 tris
  mb.addCylinder(0, 0.778, 0, torsoWaistR * 0.96, torsoWaistR, 0.076, 6, pelvisMat, undefined, false, false);

  // 3. Torso + side sleeves (all strictly y > 0.82, white MAT.FABRIC): 18 + 24 = 42 tris
  mb.addCylinder(0, 1.13, 0, torsoWaistR, torsoChestR, 0.60, 6, shirtMat, undefined, false, true);
  mb.addCylinder(-armX, 1.13, 0, armRBot, armRTop, 0.54, 4, shirtMat, undefined, true, false);
  mb.addCylinder(armX, 1.13, 0, armRBot, armRTop, 0.54, 4, shirtMat, undefined, true, false);

  // 4. Neck + Craniofacial Head Ellipsoid + Hair Cap (y: 1.42 .. 1.71): 8 + 30 + 12 = 50 tris
  mb.addCylinder(0, 1.46, 0, 0.052, 0.048, 0.08, 4, skinMat, undefined, false, false);
  mb.addEllipsoid(0, 1.58, 0.005, 0.092, 0.112, 0.102, 5, 3, skinMat);
  mb.addEllipsoid(0, 1.59, -0.004, 0.098, 0.116, 0.108, 6, 1, hairMat, undefined, 0, 1.55);

  return mb.build(); // 44 + 12 + 42 + 50 = 148 triangles (<= 160)
}

/** Build all 3 LOD2 silhouette prototypes (`0 = slim`, `1 = medium`, `2 = broad`). */
export function buildCrowdPrototypes(): readonly [BuiltMesh, BuiltMesh, BuiltMesh] {
  return [
    buildSinglePrototype(BODY_WIDTH_FACTORS[0]),
    buildSinglePrototype(BODY_WIDTH_FACTORS[1]),
    buildSinglePrototype(BODY_WIDTH_FACTORS[2]),
  ];
}

export const buildLod2Prototypes = buildCrowdPrototypes;

/** Pack an array of crowd instance specs directly into a flat Float32Array (capped at MAX_CROWD_INSTANCES). */
export function packCrowdInstances(
  items: readonly CrowdInstanceSpec[],
  out: Float32Array,
): number {
  const maxFit = Math.floor(out.length / INSTANCE_FLOATS);
  const n = Math.min(items.length, MAX_CROWD_INSTANCES, maxFit);
  for (let i = 0; i < n; i++) {
    const it = items[i];
    const o = i * INSTANCE_FLOATS;
    const cy = Math.cos(it.yaw);
    const sy = Math.sin(it.yaw);
    const sxz = it.scaleXZ ?? it.scale ?? 1;
    const syScale = it.scaleY ?? it.scale ?? 1;

    out[o] = cy * sxz;
    out[o + 1] = 0;
    out[o + 2] = -sy * sxz;
    out[o + 3] = 0;

    out[o + 4] = 0;
    out[o + 5] = syScale;
    out[o + 6] = 0;
    out[o + 7] = 0;

    out[o + 8] = sy * sxz;
    out[o + 9] = 0;
    out[o + 10] = cy * sxz;
    out[o + 11] = 0;

    out[o + 12] = it.x;
    out[o + 13] = it.y;
    out[o + 14] = it.z;
    out[o + 15] = 1;

    writeHexRgb(it.topHex ?? it.shirtHex ?? '#4a5d73', out, o + 16);
    out[o + 19] = it.walkPhase;
  }
  return n;
}

/** Cached singleton accessor so LOD2 prototypes are synthesized at most once per process. */
export function getCrowdPrototypes(): readonly [BuiltMesh, BuiltMesh, BuiltMesh] {
  if (!cachedPrototypes) {
    cachedPrototypes = buildCrowdPrototypes();
  }
  return cachedPrototypes;
}

function hexDigit(code: number): number {
  if (code >= 48 && code <= 57) return code - 48; // '0'..'9'
  if (code >= 97 && code <= 102) return code - 87; // 'a'..'f'
  if (code >= 65 && code <= 70) return code - 55; // 'A'..'F'
  return 0;
}

function writeHexRgb(hex: string, dst: Float32Array, offset: number): void {
  const start = hex.length > 0 && hex.charCodeAt(0) === 35 ? 1 : 0;
  const rem = hex.length - start;
  if (rem >= 6) {
    const r = (hexDigit(hex.charCodeAt(start)) << 4) | hexDigit(hex.charCodeAt(start + 1));
    const g = (hexDigit(hex.charCodeAt(start + 2)) << 4) | hexDigit(hex.charCodeAt(start + 3));
    const b = (hexDigit(hex.charCodeAt(start + 4)) << 4) | hexDigit(hex.charCodeAt(start + 5));
    dst[offset] = r / 255;
    dst[offset + 1] = g / 255;
    dst[offset + 2] = b / 255;
    return;
  }
  if (rem >= 3) {
    const r = hexDigit(hex.charCodeAt(start));
    const g = hexDigit(hex.charCodeAt(start + 1));
    const b = hexDigit(hex.charCodeAt(start + 2));
    dst[offset] = ((r << 4) | r) / 255;
    dst[offset + 1] = ((g << 4) | g) / 255;
    dst[offset + 2] = ((b << 4) | b) / 255;
    return;
  }
  dst[offset] = 0.45;
  dst[offset + 1] = 0.52;
  dst[offset + 2] = 0.62;
}

type GpuCrowdBucket = {
  vao: WebGLVertexArrayObject;
  protoVbo: WebGLBuffer;
  protoIbo: WebGLBuffer;
  instVbo: WebGLBuffer;
  indexCount: number;
  byteSize: number;
};

export class CrowdInstancer {
  private readonly buffers: readonly [Float32Array, Float32Array, Float32Array];
  private readonly counts = new Int32Array(CROWD_BUCKET_COUNT);
  private total = 0;

  private gl: WebGL2RenderingContext | null = null;
  private gpuBuckets: GpuCrowdBucket[] | null = null;
  private totalGpuBytes = 0;
  private readonly drawStatsOut = { drawCalls: 0, verts: 0 };

  constructor(gl?: WebGL2RenderingContext | null) {
    this.buffers = [
      new Float32Array(MAX_CROWD_INSTANCES * INSTANCE_FLOATS),
      new Float32Array(MAX_CROWD_INSTANCES * INSTANCE_FLOATS),
      new Float32Array(MAX_CROWD_INSTANCES * INSTANCE_FLOATS),
    ];
    if (gl) {
      this.attachGl(gl);
    }
  }

  private normBucket(bucket: number): CrowdBucket {
    return bucket <= 0 ? 0 : bucket >= 2 ? 2 : 1;
  }

  reset(): void {
    this.counts[0] = 0;
    this.counts[1] = 0;
    this.counts[2] = 0;
    this.total = 0;
  }

  clear(): void {
    this.reset();
  }

  push(bucket: number, spec: CrowdInstanceSpec): boolean {
    const scale = spec.scale ?? spec.scaleY ?? spec.scaleXZ ?? 1;
    const hex = spec.topHex ?? spec.shirtHex ?? '#4a5d73';
    return this.pushInstance(bucket, spec.x, spec.y, spec.z, spec.yaw, scale, hex, spec.walkPhase);
  }

  pushInstance(
    bucket: number,
    x: number,
    y: number,
    z: number,
    yaw: number,
    scale: number,
    topHex: string,
    walkPhase: number,
  ): boolean {
    if (this.total >= MAX_CROWD_INSTANCES) return false;
    const b = this.normBucket(bucket);
    const idx = this.counts[b];
    if (idx >= MAX_CROWD_INSTANCES) return false;

    const buf = this.buffers[b];
    const o = idx * INSTANCE_FLOATS;
    const cy = Math.cos(yaw);
    const sy = Math.sin(yaw);

    // Column-major mat4 TRS matching mat4TRS(x, y, z, 0, yaw, 0, scale, scale, scale)
    buf[o] = cy * scale;
    buf[o + 1] = 0;
    buf[o + 2] = -sy * scale;
    buf[o + 3] = 0;

    buf[o + 4] = 0;
    buf[o + 5] = scale;
    buf[o + 6] = 0;
    buf[o + 7] = 0;

    buf[o + 8] = sy * scale;
    buf[o + 9] = 0;
    buf[o + 10] = cy * scale;
    buf[o + 11] = 0;

    buf[o + 12] = x;
    buf[o + 13] = y;
    buf[o + 14] = z;
    buf[o + 15] = 1;

    writeHexRgb(topHex, buf, o + 16);
    buf[o + 19] = walkPhase;

    this.counts[b] = idx + 1;
    this.total++;
    return true;
  }

  count(bucket: number): number {
    return this.counts[this.normBucket(bucket)];
  }

  totalCount(): number {
    return this.total;
  }

  buffer(bucket: number): Float32Array {
    return this.buffers[this.normBucket(bucket)];
  }

  gpuBytes(): number {
    return this.totalGpuBytes;
  }

  attachGl(gl: WebGL2RenderingContext): void {
    if (this.gpuBuckets && this.gl === gl) return;
    if (this.gpuBuckets && this.gl) {
      this.dispose(this.gl);
    }
    this.gl = gl;
    const protos = getCrowdPrototypes();
    const strideBytes = VERTEX_STRIDE * 4;
    const instStrideBytes = INSTANCE_FLOATS * 4;
    const instBufferBytes = MAX_CROWD_INSTANCES * instStrideBytes;

    const buckets: GpuCrowdBucket[] = [];
    let bytes = 0;

    for (let b = 0; b < CROWD_BUCKET_COUNT; b++) {
      const proto = protos[b];
      const vao = gl.createVertexArray()!;
      const protoVbo = gl.createBuffer()!;
      const protoIbo = gl.createBuffer()!;
      const instVbo = gl.createBuffer()!;

      gl.bindVertexArray(vao);

      gl.bindBuffer(gl.ARRAY_BUFFER, protoVbo);
      gl.bufferData(gl.ARRAY_BUFFER, proto.vertices, gl.STATIC_DRAW);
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

      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, protoIbo);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, proto.indices, gl.STATIC_DRAW);

      gl.bindBuffer(gl.ARRAY_BUFFER, instVbo);
      gl.bufferData(gl.ARRAY_BUFFER, instBufferBytes, gl.DYNAMIC_DRAW);
      for (let col = 0; col < 4; col++) {
        const loc = 5 + col;
        gl.enableVertexAttribArray(loc);
        gl.vertexAttribPointer(loc, 4, gl.FLOAT, false, instStrideBytes, col * 16);
        gl.vertexAttribDivisor(loc, 1);
      }
      gl.enableVertexAttribArray(9);
      gl.vertexAttribPointer(9, 4, gl.FLOAT, false, instStrideBytes, 64);
      gl.vertexAttribDivisor(9, 1);

      gl.bindVertexArray(null);
      gl.bindBuffer(gl.ARRAY_BUFFER, null);

      const bucketBytes = proto.vertices.byteLength + proto.indices.byteLength + instBufferBytes;
      bytes += bucketBytes;
      buckets.push({
        vao,
        protoVbo,
        protoIbo,
        instVbo,
        indexCount: proto.indexCount,
        byteSize: bucketBytes,
      });
    }

    this.gpuBuckets = buckets;
    this.totalGpuBytes = bytes;
  }

  upload(glArg?: WebGL2RenderingContext): void {
    const gl = glArg ?? this.gl;
    if (!gl) return;
    if (!this.gpuBuckets) this.attachGl(gl);
    const buckets = this.gpuBuckets!;
    for (let b = 0; b < CROWD_BUCKET_COUNT; b++) {
      const n = this.counts[b];
      if (n <= 0) continue;
      gl.bindBuffer(gl.ARRAY_BUFFER, buckets[b].instVbo);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.buffers[b], 0, n * INSTANCE_FLOATS);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
  }

  draw(
    glArg?: WebGL2RenderingContext,
    instancedLoc?: WebGLUniformLocation | null,
  ): { drawCalls: number; verts: number } {
    const out = this.drawStatsOut;
    out.drawCalls = 0;
    out.verts = 0;
    const gl = glArg ?? this.gl;
    if (!gl || this.total <= 0) return out;
    if (!this.gpuBuckets) this.attachGl(gl);
    if (instancedLoc !== undefined) gl.uniform1f(instancedLoc, 1.0);
    const buckets = this.gpuBuckets!;
    for (let b = 0; b < CROWD_BUCKET_COUNT; b++) {
      const n = this.counts[b];
      if (n <= 0) continue;
      const gb = buckets[b];
      gl.bindVertexArray(gb.vao);
      gl.drawElementsInstanced(gl.TRIANGLES, gb.indexCount, gl.UNSIGNED_INT, 0, n);
      out.drawCalls++;
      out.verts += gb.indexCount;
    }
    gl.bindVertexArray(null);
    if (instancedLoc !== undefined) gl.uniform1f(instancedLoc, 0.0);
    return out;
  }

  dispose(glArg?: WebGL2RenderingContext): void {
    const gl = glArg ?? this.gl;
    if (gl && this.gpuBuckets) {
      for (const gb of this.gpuBuckets) {
        gl.deleteVertexArray(gb.vao);
        gl.deleteBuffer(gb.protoVbo);
        gl.deleteBuffer(gb.protoIbo);
        gl.deleteBuffer(gb.instVbo);
      }
    }
    this.gpuBuckets = null;
    this.gl = null;
    this.totalGpuBytes = 0;
  }
}

export { CrowdInstancer as Lod2CrowdGpuInstancer };
