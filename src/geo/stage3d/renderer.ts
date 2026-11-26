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

import { MAT, type BuiltMesh, MeshBuilder, VERTEX_STRIDE } from './geometry';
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
import { type CharacterDrawSpec, type Pose, appendBedReader3D, appendCharacter3D, appendSleeper3D } from './characters';
import {
  GAZE_BUCKETS,
  RebuildBudget,
  characterCacheKey,
  hScaleFor,
  localBuildSpec,
  plumbobAnchor,
  quantizePhase,
  transformAabb,
} from './meshCache';
import { resolveSceneActors, type StageActorInput } from './behavior';
import { StagePhysicsWorld } from './physics';
import type { ResolvedRealLocation, VenueBlueprint } from './realworld';

export type CameraMode = 'cinema' | 'diorama' | 'close';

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
  tempF?: number;
  windMph: number;
  reduceMotion: boolean;
  hoveredCh: number | null;
  characters: StageCharacterInput[];
  crowdAllowed: boolean;
  realLoc?: ResolvedRealLocation | null;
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
};

type PickBox = {
  minB: Vec3;
  maxB: Vec3;
  ch: number;
  name: string;
};

type GpuMesh = {
  vao: WebGLVertexArrayObject;
  vbo: WebGLBuffer;
  ibo: WebGLBuffer;
  indexCount: number;
};

/** Cached local-space character mesh (story I1) — drawn through a per-actor model matrix. */
type ActorCacheEntry = {
  /** Geometry key: changes only when the emitted mesh must change. */
  key: string;
  gpu: GpuMesh;
  localHead: Vec3;
  localAabbMin: Vec3;
  localAabbMax: Vec3;
  localSteam: Vec3 | null;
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
  // 5: a_anim (float)
  gl.enableVertexAttribArray(5);
  gl.vertexAttribPointer(5, 1, gl.FLOAT, false, strideBytes, 60);

  gl.bindVertexArray(null);
  void dynamic;
  return { vao, vbo, ibo, indexCount: 0 };
}

function uploadGpuMesh(gl: WebGL2RenderingContext, target: GpuMesh, mesh: BuiltMesh, dynamic = false): void {
  const usage = dynamic ? gl.DYNAMIC_DRAW : gl.STATIC_DRAW;
  gl.bindBuffer(gl.ARRAY_BUFFER, target.vbo);
  gl.bufferData(gl.ARRAY_BUFFER, mesh.vertices, usage);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, target.ibo);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, usage);
  target.indexCount = mesh.indexCount;
}

function deleteGpuMesh(gl: WebGL2RenderingContext, m: GpuMesh | null): void {
  if (!m) return;
  gl.deleteVertexArray(m.vao);
  gl.deleteBuffer(m.vbo);
  gl.deleteBuffer(m.ibo);
}

export class Stage3DRenderer {
  private gl: WebGL2RenderingContext;
  private width = 1;
  private height = 1;
  private dpr = 1;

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

  // Empty VAO for fullscreen triangle passes (WebGL2 requires a bound VAO)
  private emptyVao: WebGLVertexArrayObject;

  // High-Resolution 2048x2048 Shadow Map resources
  private shadowFbo: WebGLFramebuffer;
  private shadowTex: WebGLTexture;
  private readonly shadowSize = 2048;

  // Hardware 4x MSAA Scene FBO + Resolved HDR Color/Depth + SSAO + Bloom Ping-Pong FBOs
  private useHdrFbo = false;
  private useMsaa = false;
  private aoReady = false;
  private fboReady = false;
  private msaaSceneFbo: WebGLFramebuffer | null = null;
  private msaaColorRbo: WebGLRenderbuffer | null = null;
  private msaaDepthRbo: WebGLRenderbuffer | null = null;
  private sceneFbo: WebGLFramebuffer | null = null;
  private sceneColorTex: WebGLTexture | null = null;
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
  private dynBuilder = new MeshBuilder(16384, 49152);

  // --- Story I1: per-actor character mesh cache (local-space builds + per-actor matrices) ---
  private actorCache = new Map<string, ActorCacheEntry>();
  private gpuPool: GpuMesh[] = [];
  private cacheBuilder = new MeshBuilder(16384, 49152);
  private frameActorDraws: { gpu: GpuMesh; model: Mat4; norm: Float32Array }[] = [];
  private frameNo = 0;
  /** Geometry rebuilds already spent this frame (at most one, so spikes never stack). */
  private frameRebuilds = 0;
  private perf = { buildMs: 0, uploadMs: 0, drawMs: 0, frameMs: 0, actors: 0, rebuilds: 0 };
  private perfHistBuild: number[] = [];
  private perfHistDraw: number[] = [];
  private perfHistFrame: number[] = [];
  /** Timestamps of character-mesh rebuilds inside the rolling 1 s budget window. */
  private rebuildBudget = new RebuildBudget(REBUILD_CAP_PER_S);
  private perfChip: HTMLElement | null = null;
  private perfChipAt = 0;
  private perfFrameT0 = 0;

  // Particle Buffer (pos3, size1, rgba4, kind1 = 9 floats per particle) + Fixed-Step Physics World
  private partVao: WebGLVertexArrayObject;
  private partVbo: WebGLBuffer;
  private partData = new Float32Array(420 * 9);
  private physics = new StagePhysicsWorld(420);

  // Cached Scene
  private scene: BuiltScene3D | null = null;
  private lastSceneKey = '';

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

  // Real-World Self-Hosted Photo & RGBD GPU Texture Cache (same-origin /realview/*)
  private dummyTex: WebGLTexture;
  private realTexCache = new Map<string, WebGLTexture>();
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
  private disposed = false;

  constructor(canvas: HTMLCanvasElement) {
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

    // Static & Dynamic Mesh VAOs
    this.staticGpu = createGpuMesh(gl, false);
    this.scrollGpu = createGpuMesh(gl, false);
    this.scrollVolGpu = createGpuMesh(gl, false);
    this.volGpu = createGpuMesh(gl, false);
    this.dynGpu = createGpuMesh(gl, true);

    // Story I1: ?perf=1 shows a fixed readout of the frame-budget counters.
    if (typeof document !== 'undefined' && new URLSearchParams(window.location.search).get('perf') === '1') {
      const chip = document.createElement('div');
      chip.style.cssText =
        'position:fixed;left:10px;bottom:10px;z-index:2000;pointer-events:none;' +
        'font:11px/1.5 ui-monospace,Menlo,monospace;color:#d8ff3e;background:rgba(8,10,12,0.78);' +
        'border:1px solid rgba(216,255,62,0.35);border-radius:6px;padding:6px 9px;white-space:pre;';
      document.body.appendChild(chip);
      this.perfChip = chip;
    }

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
    const w = Math.max(2, Math.round(cssWidth * dpr));
    const h = Math.max(2, Math.round(cssHeight * dpr));
    this.lastCssW = Math.max(1, cssWidth);
    this.lastCssH = Math.max(1, cssHeight);
    this.dpr = dpr;
    if (w === this.width && h === this.height && this.fboReady) return;
    this.width = w;
    this.height = h;
    this.rebuildPostFbos();
  }

  private rebuildPostFbos(): void {
    const gl = this.gl;
    const destroy = () => {
      if (this.msaaSceneFbo) gl.deleteFramebuffer(this.msaaSceneFbo);
      if (this.msaaColorRbo) gl.deleteRenderbuffer(this.msaaColorRbo);
      if (this.msaaDepthRbo) gl.deleteRenderbuffer(this.msaaDepthRbo);
      if (this.sceneFbo) gl.deleteFramebuffer(this.sceneFbo);
      if (this.sceneColorTex) gl.deleteTexture(this.sceneColorTex);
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
      this.aoReady = false;
    };
    destroy();

    const makeColorTex = (w: number, h: number, hdr: boolean): WebGLTexture => {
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
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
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
      this.sceneDepthTex = makeDepthTex(this.width, this.height);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.sceneFbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.sceneColorTex, 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, this.sceneDepthTex, 0);
      let okScene = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
      let hasDepthTex = okScene;

      if (!okScene) {
        // Fallback to standard depth renderbuffer if DEPTH_COMPONENT24 texture attachment unsupported
        gl.deleteTexture(this.sceneDepthTex);
        this.sceneDepthTex = null;
        this.sceneDepthRbo = gl.createRenderbuffer()!;
        gl.bindRenderbuffer(gl.RENDERBUFFER, this.sceneDepthRbo);
        gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, this.width, this.height);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, this.sceneDepthRbo);
        okScene = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
        hasDepthTex = false;
      }

      // Attempt 4x Hardware MSAA Multisampled Scene Renderbuffer FBO for razor-smooth edges!
      const maxSamples = Math.min(4, Number(gl.getParameter(gl.MAX_SAMPLES)) || 0);
      if (okScene && maxSamples >= 2) {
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

      // Half-res SSAO Ping-Pong FBOs (when hardware depth texture is available)
      if (hasDepthTex) {
        this.aoFboA = gl.createFramebuffer()!;
        this.aoTexA = makeColorTex(this.bloomW, this.bloomH, false);
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.aoFboA);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.aoTexA, 0);
        const okAoA = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;

        this.aoFboB = gl.createFramebuffer()!;
        this.aoTexB = makeColorTex(this.bloomW, this.bloomH, false);
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.aoFboB);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.aoTexB, 0);
        const okAoB = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
        this.aoReady = okAoA && okAoB;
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
    this.userOrbited = true;
    this.targetDist = clamp(this.targetDist + deltaY * 0.0045, cam?.minDist ?? 4.2, cam?.maxDist ?? 13.0);
  }

  setCameraMode(mode: CameraMode): void {
    this.camMode = mode;
    this.userOrbited = false;
    const base = this.scene?.defaultCam;
    if (!base) return;
    if (mode === 'cinema') {
      this.targetAz = base.azimuth;
      this.targetEl = base.elevation;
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
    this.setCameraMode('cinema');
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
    const sky = computeSkyState(input.minOfDay, input.isRaining, isOutdoorPreview);
    const bp = input.realLoc?.blueprint ?? null;

    // Rebuild static scene geometry only when venue / daylight regime / resident layout / real blueprint changes!
    const dayBucket = sky.daylight < 0.28 ? 0 : sky.daylight < 0.62 ? 1 : 2;
    const realKey = input.realLoc
      ? `${input.realLoc.place?.id || input.realLoc.hub.slug}|${bp?.key ?? ''}|${input.realLoc.neighborBuildings.length}`
      : '0';
    const sceneKey = `${input.kind}|${input.hubSlug}|${input.residentIdx % 3}|${dayBucket}|${input.isRaining ? 1 : 0}|${realKey}`;
    if (sceneKey !== this.lastSceneKey || !this.scene) {
      this.lastSceneKey = sceneKey;
      this.physics.resetScene();
      // Cached actor meshes are venue-specific (layout, props, face slots).
      this.clearActorCache();
      const built = buildScene3D({
        kind: input.kind,
        hubSlug: input.hubSlug,
        residentIdx: input.residentIdx,
        daylight: sky.daylight,
        isRaining: input.isRaining,
        realLoc: input.realLoc,
      });
      this.scene = built;
      uploadGpuMesh(gl, this.staticGpu, built.staticMesh, false);
      uploadGpuMesh(gl, this.volGpu, built.volumetricMesh, false);
      if (built.scrollMesh) {
        uploadGpuMesh(gl, this.scrollGpu, built.scrollMesh, false);
      } else {
        this.scrollGpu.indexCount = 0;
      }
      if (built.scrollVolumetricMesh) {
        uploadGpuMesh(gl, this.scrollVolGpu, built.scrollVolumetricMesh, false);
      } else {
        this.scrollVolGpu.indexCount = 0;
      }
      if (!this.userOrbited) {
        this.setCameraMode(this.camMode);
        this.az = this.targetAz;
        this.el = this.targetEl;
        this.dist = this.targetDist;
      }
    }

    const sc = this.scene;
    this.updateSignTexture(input.placeTitle, sc.signIsNeon, sc.signAccent, bp);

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
      },
      input.characters,
    );

    // Step stateful 60Hz actor steering, furniture AABB collisions, zero-slide gait & Verlet secondary springs!
    const physMap = this.physics.stepActors(
      actors.map((a) => ({
        id: a.input.channelNumber || a.input.idx + 1,
        x: a.x,
        y: a.y,
        z: a.z,
        yaw: a.yaw,
        seated: a.seatHeight !== undefined,
        sleeping: a.sleeping || a.readingInBed,
        radius: a.capsuleRadius, // G2: capsule radius from build width
        isMain: a.input.isMain, // G3: main resident 3× mass — incidental NPCs yield
        isTreadmill: a.pose === 'treadmill_run',
        energyPace: a.energyPace,
      })),
      sc.colliders,
      sc.roomBounds,
      input.dt,
      input.windMph,
      sc.isOutdoor,
      sc.groundAt, // G1: stand/walk actors follow rugs, beds, counters and the curb
    );

    const baseTarget = sc.defaultCam.target;
    let desiredTarget: Vec3 = [baseTarget[0], baseTarget[1], baseTarget[2]];
    if (sc.kind === 'street' && !this.userOrbited) {
      const star = actors.find((a) => a.input.isMain);
      if (star) {
        const sp = physMap.get(star.input.channelNumber || star.input.idx + 1);
        const sx = sp ? sp.x : star.x;
        const sy = sp ? sp.y : star.y;
        const sz = sp ? sp.z : star.z;
        desiredTarget = [
          sx,
          sy + (this.camMode === 'close' ? 1.32 : 1.38),
          this.camMode === 'close' ? clamp(sz, -2.2, 1.3) : baseTarget[2],
        ];
      }
    } else if (this.camMode === 'close' && !this.userOrbited) {
      const star = actors.find((a) => a.input.isMain);
      if (star) {
        const sp = physMap.get(star.input.channelNumber || star.input.idx + 1);
        const sx = sp ? sp.x : star.x;
        const sy = sp ? sp.y : star.y;
        const sz = sp ? sp.z : star.z;
        if ((star.sleeping || star.readingInBed) && sc.sleepSpot) {
          desiredTarget = [
            clamp(sc.sleepSpot.x, -3.6, 3.6),
            sc.sleepSpot.bedTopY + 0.42,
            clamp(sc.sleepSpot.z, -2.0, 1.2),
          ];
        } else {
          desiredTarget = [
            clamp(sx, -3.8, 3.8),
            sy + (star.seatHeight ? 1.04 : 1.32),
            clamp(sz, -2.2, 1.3),
          ];
        }
      }
    }

    const driftOn = this.camMode === 'cinema' && sc.kind !== 'street' && !this.userOrbited && !input.reduceMotion;
    const goalAz = this.targetAz + (driftOn ? Math.sin(input.t * 0.24) * 0.11 : 0);
    const goalEl = this.targetEl + (driftOn ? Math.sin(input.t * 0.17 + 1.1) * 0.022 : 0);
    const goalDist = this.targetDist + (driftOn ? Math.sin(input.t * 0.19) * 0.22 : 0);

    // Critically-damped 2nd-order spring camera + indoor room-wall clamping!
    const camStep = this.physics.stepCamera(
      { az: this.az, el: this.el, dist: this.dist, target: this.camTarget },
      { az: goalAz, el: goalEl, dist: goalDist, target: desiredTarget },
      input.dt,
      sc.roomBounds,
      sc.isOutdoor,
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
    const proj = mat4Perspective(effFov, aspect, 0.15, 95.0);
    const invProj = mat4Invert(proj) ?? mat4Identity();
    const view = mat4LookAt(camPos, target, [0, 1, 0]);
    const viewProj = mat4Multiply(proj, view);
    const invViewProj = mat4Invert(viewProj) ?? mat4Identity();
    this.lastViewProj = viewProj;
    this.lastInvViewProj = invViewProj;

    // Shadow Light View-Projection Matrix (anchored smoothly to camera X on long outdoor blocks)
    const shAnchorX = sc.isOutdoor ? Math.round(target[0] * 2) * 0.5 : 0;
    const lDir = v3Norm(sky.keyDir);
    const lEye = v3Add([shAnchorX, 1.0, -0.5], v3Scale(lDir, 14.0));
    const lView = mat4LookAt(lEye, [shAnchorX, 1.0, -0.5], [0, 1, 0]);
    const orthoSpan = sc.isOutdoor ? 12.5 : 7.8;
    const lProj = mat4Ortho(-orthoSpan, orthoSpan, -orthoSpan, orthoSpan, 1.0, 32.0);
    const lightVP = mat4Multiply(lProj, lView);

    // --- Rebuild Dynamic Articulated 3D Characters via Autonomous Behavior Choreography ---
    const dyn = this.dynBuilder;
    dyn.clear();
    this.pickBoxes.length = 0;
    this.frameActorDraws.length = 0;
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
          plumbob: ch.plumbob ?? '#5bc0eb',
          t: input.t,
          facingX: sc.sleepSpot.facingX,
          faceSlot: i < 12 ? this.assignFaceSlot(i, ch.channelNumber) : -1,
          pillow: sc.sleepSpot.pillow,
          blanketEdgeX: sc.sleepSpot.blanketEdgeX,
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
          plumbob: ch.plumbob ?? '#d8ff3e',
          t: input.t,
          facingX: sc.sleepSpot.facingX,
          traits: ch.traits,
          faceSlot: i < 12 ? this.assignFaceSlot(i, ch.channelNumber) : -1,
        });
        continue;
      }

      const isHovered = !ch.isMain && input.hoveredCh === ch.channelNumber;
      const phys = physMap.get(ch.channelNumber || ch.idx + 1);
      const drawX = phys ? phys.x : act.x;
      const drawY = phys ? phys.y : act.y;
      const drawZ = phys ? phys.z : act.z;
      const drawYaw = phys ? phys.yaw : act.yaw;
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
      const actorT = input.t + (ch.isMain ? 0 : i * 1.15);
      // Story I1: build the body once in local space and place it with a model matrix.
      const spec: CharacterDrawSpec = {
        idx: ch.idx,
        channelNumber: ch.channelNumber,
        name: ch.name,
        age: ch.age,
        role: ch.role,
        color: ch.color,
        pose: act.pose,
        t: actorT,
        x: drawX,
        y: drawY,
        z: drawZ,
        yaw: drawYaw,
        scale: ch.isMain ? 1.02 : 0.96,
        isRaining: input.isRaining && sc.isOutdoor,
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
        faceSlot: i < 12 ? this.assignFaceSlot(i, ch.channelNumber) : -1,
        moodScore: ch.moodScore,
        isTalking: act.showBubble,
        gaitPhase: phys?.gaitPhase,
        moveSpeed: phys?.speed,
        leanAccel: phys?.leanAccel,
        bankRoll: phys?.bankRoll,
        hairSway: phys ? [phys.hairSwayX, phys.hairSwayZ] : undefined,
        apronSwing: phys?.apronSwing,
        chatGazeYaw,
      };
      const entry = this.actorMeshFor(spec, actorT);
      const model = mat4TRS(drawX, drawY, drawZ, 0, drawYaw, 0);
      const res = {
        headPos: transformPointMat4(model, entry.localHead),
        aabbMin: transformAabb(model, entry.localAabbMin, entry.localAabbMax).min,
        aabbMax: transformAabb(model, entry.localAabbMin, entry.localAabbMax).max,
      };
      this.frameActorDraws.push({ gpu: entry.gpu, model, norm: mat3NormalFromMat4(model) });
      if (entry.localSteam) dynamicSteams.push(transformPointMat4(model, entry.localSteam));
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
          });
        }
      } else if (act.showBubble) {
        const pr = projectPoint3D(res.headPos, viewProj, this.lastCssW, this.lastCssH);
        if (pr.visible) {
          overlays.push({
            x: pr.x,
            y: pr.y,
            name: ch.name,
            channelNumber: ch.channelNumber,
            isMain: true,
            hovered: false,
            showBubble: true,
            sleeping: false,
          });
        }
      }
    }

    const uploadT0 = nowMs();
    uploadGpuMesh(gl, this.dynGpu, dyn.build(), true);
    this.perf.uploadMs = nowMs() - uploadT0;

    // Buildings and street geometry stay locked to fixed integer world-space grid cells (never sliding!)
    const tileW = sc.scrollTileWidth ?? 18.0;
    const baseCell = sc.kind === 'street' ? Math.round(target[0] / tileW) : 0;
    const groundSnapX = sc.kind === 'street' ? Math.round(target[0] / 1.8) * 1.8 : 0;
    const idMat = mat4Identity();
    const groundMat = sc.kind === 'street' ? mat4TRS(groundSnapX, 0, 0) : idMat;
    const idNorm = mat3NormalFromMat4(idMat);

    // ==================== PASS 1: SHADOW DEPTH MAP ====================
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.shadowFbo);
    gl.viewport(0, 0, this.shadowSize, this.shadowSize);
    gl.enable(gl.DEPTH_TEST);
    gl.depthMask(true);
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.FRONT); // Front-face culling reduces shadow acne cleanly
    gl.clear(gl.DEPTH_BUFFER_BIT);

    gl.useProgram(this.shadowProg);
    gl.uniformMatrix4fv(gl.getUniformLocation(this.shadowProg, 'u_lightVP'), false, lightVP);
    gl.uniform1f(gl.getUniformLocation(this.shadowProg, 'u_time'), input.t);
    gl.uniform1f(gl.getUniformLocation(this.shadowProg, 'u_wind'), input.windMph);
    const shModelLoc = gl.getUniformLocation(this.shadowProg, 'u_model');

    const drawShadowMesh = (gpu: GpuMesh, model: Mat4) => {
      if (gpu.indexCount <= 0) return;
      gl.uniformMatrix4fv(shModelLoc, false, model);
      gl.bindVertexArray(gpu.vao);
      gl.drawElements(gl.TRIANGLES, gpu.indexCount, gl.UNSIGNED_INT, 0);
    };

    drawShadowMesh(this.staticGpu, groundMat);
    drawShadowMesh(this.dynGpu, idMat);
    const drawT0 = nowMs();
    for (const ad of this.frameActorDraws) drawShadowMesh(ad.gpu, ad.model);
    if (this.scrollGpu.indexCount > 0) {
      for (const k of [-1, 0, 1]) {
        drawShadowMesh(this.scrollGpu, mat4TRS((baseCell + k) * tileW, 0, 0));
      }
    }
    gl.cullFace(gl.BACK);

    // ==================== PASS 2: HARDWARE 4x MSAA HDR SCENE RENDER ====================
    const targetSceneFbo = this.fboReady ? (this.useMsaa && this.msaaSceneFbo ? this.msaaSceneFbo : this.sceneFbo) : null;
    gl.bindFramebuffer(gl.FRAMEBUFFER, targetSceneFbo);
    gl.viewport(0, 0, this.width, this.height);
    gl.clearColor(0.03, 0.035, 0.05, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    // Resolve cached GPU textures for the current venue's RGBD exterior/interior & framed-art photography
    const extTexPath = bp?.interior.exteriorRgbdPath || input.realLoc?.primaryPhoto?.path;
    const intTexPath = bp?.interior.interiorRgbdPath || null;
    const realMainTex = this.getRealPhotoTexture(extTexPath);
    const realIntTex = this.getRealPhotoTexture(intTexPath);
    const realArtTex = this.getRealPhotoTexture(input.realLoc?.artPhoto?.path);

    // --- 2a. Physical Atmospheric Sky Dome (+ Real-World Carolina Horizon Backdrop) ---
    gl.disable(gl.CULL_FACE);
    gl.depthFunc(gl.LEQUAL);
    gl.depthMask(false);
    gl.useProgram(this.skyProg);
    gl.uniformMatrix4fv(gl.getUniformLocation(this.skyProg, 'u_invViewProj'), false, invViewProj);
    gl.uniform3fv(gl.getUniformLocation(this.skyProg, 'u_camPos'), camPos);
    gl.uniform3fv(gl.getUniformLocation(this.skyProg, 'u_sunDir'), sky.sunDir);
    gl.uniform3fv(gl.getUniformLocation(this.skyProg, 'u_skyTop'), sky.skyTop);
    gl.uniform3fv(gl.getUniformLocation(this.skyProg, 'u_skyBot'), sky.skyBot);
    gl.uniform3fv(gl.getUniformLocation(this.skyProg, 'u_horizonTint'), sky.horizonTint);
    gl.uniform1f(gl.getUniformLocation(this.skyProg, 'u_daylight'), sky.daylight);
    gl.uniform1f(gl.getUniformLocation(this.skyProg, 'u_dusk'), sky.dusk);
    gl.uniform1f(gl.getUniformLocation(this.skyProg, 'u_rain'), input.isRaining ? 1.0 : 0.0);
    gl.uniform1f(gl.getUniformLocation(this.skyProg, 'u_time'), input.t);
    gl.uniform1f(gl.getUniformLocation(this.skyProg, 'u_wind'), input.windMph);
    gl.uniform1f(gl.getUniformLocation(this.skyProg, 'u_region'), sc.region);
    gl.uniform1f(gl.getUniformLocation(this.skyProg, 'u_isOutdoor'), sc.isOutdoor ? 1.0 : 0.0);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, realMainTex ?? this.dummyTex);
    gl.uniform1i(gl.getUniformLocation(this.skyProg, 'u_realTex'), 2);
    gl.uniform1f(gl.getUniformLocation(this.skyProg, 'u_hasRealTex'), realMainTex ? 1.0 : 0.0);
    gl.bindVertexArray(this.emptyVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // --- 2b. Main PBR + Procedural GLSL Materials + Soft Shadows ---
    gl.depthFunc(gl.LESS);
    gl.depthMask(true);
    gl.enable(gl.CULL_FACE);
    gl.useProgram(this.sceneProg);

    gl.uniformMatrix4fv(gl.getUniformLocation(this.sceneProg, 'u_viewProj'), false, viewProj);
    gl.uniformMatrix4fv(gl.getUniformLocation(this.sceneProg, 'u_lightVP'), false, lightVP);
    gl.uniform3fv(gl.getUniformLocation(this.sceneProg, 'u_camPos'), camPos);
    gl.uniform1f(gl.getUniformLocation(this.sceneProg, 'u_time'), input.t);
    gl.uniform1f(gl.getUniformLocation(this.sceneProg, 'u_minOfDay'), input.minOfDay);
    gl.uniform1f(gl.getUniformLocation(this.sceneProg, 'u_daylight'), sky.daylight);
    gl.uniform1f(gl.getUniformLocation(this.sceneProg, 'u_dusk'), sky.dusk);
    gl.uniform1f(gl.getUniformLocation(this.sceneProg, 'u_rain'), input.isRaining ? 1.0 : 0.0);
    gl.uniform1f(gl.getUniformLocation(this.sceneProg, 'u_wind'), input.windMph);
    gl.uniform1f(gl.getUniformLocation(this.sceneProg, 'u_isOutdoor'), sc.isOutdoor ? 1.0 : 0.0);
    gl.uniform1f(gl.getUniformLocation(this.sceneProg, 'u_region'), sc.region);

    const homeDimKey =
      sc.kind === 'home' && roomLighting === 'lights_out'
        ? 0.42
        : sc.kind === 'home' && roomLighting === 'bedside'
          ? 0.68
          : 1.0;
    const effKeyColor: Vec3 = [sky.keyColor[0] * homeDimKey, sky.keyColor[1] * homeDimKey, sky.keyColor[2] * homeDimKey];
    const effHemiSky: Vec3 = [sky.hemiSky[0] * (0.5 + 0.5 * homeDimKey), sky.hemiSky[1] * (0.5 + 0.5 * homeDimKey), sky.hemiSky[2] * (0.55 + 0.45 * homeDimKey)];

    gl.uniform3fv(gl.getUniformLocation(this.sceneProg, 'u_keyDir'), sky.keyDir);
    gl.uniform3fv(gl.getUniformLocation(this.sceneProg, 'u_keyColor'), effKeyColor);
    gl.uniform3fv(gl.getUniformLocation(this.sceneProg, 'u_hemiSky'), effHemiSky);
    gl.uniform3fv(gl.getUniformLocation(this.sceneProg, 'u_hemiGround'), sky.hemiGround);
    gl.uniform3fv(gl.getUniformLocation(this.sceneProg, 'u_fogColor'), sky.fogColor);
    gl.uniform1f(gl.getUniformLocation(this.sceneProg, 'u_fogDensity'), sc.fogDensity);

    // Upload up to 8 dynamic 3D point lights (dimming ceiling lamps when home resident is in bedtime/sleep!)
    const lCount = Math.min(8, sc.lights.length);
    const lPosArr = new Float32Array(32);
    const lColArr = new Float32Array(32);
    for (let i = 0; i < lCount; i++) {
      const lt = sc.lights[i];
      let ltMult = 1.0;
      if (sc.kind === 'home') {
        const isCeiling = lt.pos[1] > 2.2;
        if (roomLighting === 'lights_out') ltMult = isCeiling ? 0.08 : 0.28;
        else if (roomLighting === 'bedside') ltMult = isCeiling ? 0.25 : 1.15;
      }
      lPosArr[i * 4] = lt.pos[0] + (sc.kind === 'street' ? baseCell * tileW : 0);
      lPosArr[i * 4 + 1] = lt.pos[1];
      lPosArr[i * 4 + 2] = lt.pos[2];
      lPosArr[i * 4 + 3] = lt.radius;
      lColArr[i * 4] = lt.color[0];
      lColArr[i * 4 + 1] = lt.color[1];
      lColArr[i * 4 + 2] = lt.color[2];
      lColArr[i * 4 + 3] = lt.intensity * ltMult;
    }
    gl.uniform1i(gl.getUniformLocation(this.sceneProg, 'u_lightCount'), lCount);
    const lPosLoc = gl.getUniformLocation(this.sceneProg, 'u_lightPos[0]') ?? gl.getUniformLocation(this.sceneProg, 'u_lightPos');
    const lColLoc = gl.getUniformLocation(this.sceneProg, 'u_lightCol[0]') ?? gl.getUniformLocation(this.sceneProg, 'u_lightCol');
    gl.uniform4fv(lPosLoc, lPosArr);
    gl.uniform4fv(lColLoc, lColArr);

    // Grounded Floor Contact Shadow Anchors for all active characters (plus scene furniture bases)
    // Story F6: soft elliptical contact shadow, peak alpha 0.30 standing, faded
    // (not removed) when seated or lying, at the actor's ground point.
    const contactArr = new Float32Array(48);
    const contactAlphaArr = new Float32Array(12);
    let cCount = 0;
    for (let i = 0; i < actors.length && cCount < 12; i++) {
      const a = actors[i];
      const lying = Boolean(a.sleeping || a.readingInBed);
      const seated = Boolean(a.seatHeight);
      contactArr[cCount * 4] = a.x;
      contactArr[cCount * 4 + 1] = a.y;
      contactArr[cCount * 4 + 2] = a.z;
      contactArr[cCount * 4 + 3] = lying ? 0.52 : seated ? 0.34 : 0.38;
      contactAlphaArr[cCount] = lying ? 0.12 : seated ? 0.2 : 0.3;
      cCount++;
    }
    gl.uniform1i(gl.getUniformLocation(this.sceneProg, 'u_contactCount'), cCount);
    const cPosLoc = gl.getUniformLocation(this.sceneProg, 'u_contactPos[0]') ?? gl.getUniformLocation(this.sceneProg, 'u_contactPos');
    gl.uniform4fv(cPosLoc, contactArr);
    const cAlphaLoc = gl.getUniformLocation(this.sceneProg, 'u_contactAlpha[0]') ?? gl.getUniformLocation(this.sceneProg, 'u_contactAlpha');
    gl.uniform1fv(cAlphaLoc, contactAlphaArr);

    // Bind shadow map (unit 0) + signboard texture (unit 1) + real-world street/window & framed-art photos (units 2 & 3)
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.shadowTex);
    gl.uniform1i(gl.getUniformLocation(this.sceneProg, 'u_shadowMap'), 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.signTex);
    gl.uniform1i(gl.getUniformLocation(this.sceneProg, 'u_signTex'), 1);

    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, realMainTex ?? this.dummyTex);
    gl.uniform1i(gl.getUniformLocation(this.sceneProg, 'u_realTex'), 2);
    gl.uniform1f(gl.getUniformLocation(this.sceneProg, 'u_hasRealTex'), realMainTex ? 1.0 : 0.0);

    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, realArtTex ?? this.dummyTex);
    gl.uniform1i(gl.getUniformLocation(this.sceneProg, 'u_realArtTex'), 3);
    gl.uniform1f(gl.getUniformLocation(this.sceneProg, 'u_hasRealArtTex'), realArtTex ? 1.0 : 0.0);

    if (this.faceMipDirty) {
      this.faceMipDirty = false;
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.faceArrayTex);
      gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
    }
    gl.activeTexture(gl.TEXTURE4);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.faceArrayTex);
    gl.uniform1i(gl.getUniformLocation(this.sceneProg, 'u_faceArray'), 4);
    gl.uniform1f(gl.getUniformLocation(this.sceneProg, 'u_hasFaceArray'), this.faceLayerReady ? 1.0 : 0.0);

    gl.activeTexture(gl.TEXTURE5);
    gl.bindTexture(gl.TEXTURE_2D, realIntTex ?? this.dummyTex);
    gl.uniform1i(gl.getUniformLocation(this.sceneProg, 'u_realIntTex'), 5);
    gl.uniform1f(gl.getUniformLocation(this.sceneProg, 'u_hasRealIntTex'), realIntTex ? 1.0 : 0.0);

    const scModelLoc = gl.getUniformLocation(this.sceneProg, 'u_model');
    const scNormLoc = gl.getUniformLocation(this.sceneProg, 'u_normalMat');

    const drawSceneMesh = (gpu: GpuMesh, model: Mat4, nMat: Float32Array) => {
      if (gpu.indexCount <= 0) return;
      gl.uniformMatrix4fv(scModelLoc, false, model);
      gl.uniformMatrix3fv(scNormLoc, false, nMat);
      gl.bindVertexArray(gpu.vao);
      gl.drawElements(gl.TRIANGLES, gpu.indexCount, gl.UNSIGNED_INT, 0);
    };

    drawSceneMesh(this.staticGpu, groundMat, idNorm);
    drawSceneMesh(this.dynGpu, idMat, idNorm);
    for (const ad of this.frameActorDraws) drawSceneMesh(ad.gpu, ad.model, ad.norm);
    this.perf.drawMs = nowMs() - drawT0;
    if (this.scrollGpu.indexCount > 0) {
      for (const k of [-1, 0, 1]) {
        const m = mat4TRS((baseCell + k) * tileW, 0, 0);
        drawSceneMesh(this.scrollGpu, m, idNorm);
      }
    }

    // --- 2c. Additive Volumetric Light Shafts / God Rays ---
    const showVol = !(sc.kind === 'home' && roomLighting === 'lights_out');
    if (showVol && (this.volGpu.indexCount > 0 || this.scrollVolGpu.indexCount > 0)) {
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      gl.depthMask(false);
      gl.enable(gl.CULL_FACE);
      gl.cullFace(gl.BACK);

      gl.useProgram(this.volProg);
      gl.uniformMatrix4fv(gl.getUniformLocation(this.volProg, 'u_viewProj'), false, viewProj);
      gl.uniform3fv(gl.getUniformLocation(this.volProg, 'u_camPos'), camPos);
      gl.uniform1f(gl.getUniformLocation(this.volProg, 'u_time'), input.t);
      const volModelLoc = gl.getUniformLocation(this.volProg, 'u_model');

      if (this.volGpu.indexCount > 0) {
        gl.uniformMatrix4fv(volModelLoc, false, idMat);
        gl.bindVertexArray(this.volGpu.vao);
        gl.drawElements(gl.TRIANGLES, this.volGpu.indexCount, gl.UNSIGNED_INT, 0);
      }
      if (this.scrollVolGpu.indexCount > 0) {
        gl.bindVertexArray(this.scrollVolGpu.vao);
        for (const k of [-1, 0, 1]) {
          gl.uniformMatrix4fv(volModelLoc, false, mat4TRS((baseCell + k) * tileW, 0, 0));
          gl.drawElements(gl.TRIANGLES, this.scrollVolGpu.indexCount, gl.UNSIGNED_INT, 0);
        }
      }
    }

    // --- 2d. Stateful 3D Physics Particles (Gravity Rain + Ground Splashes, Buoyant Steam, Dust, Fireflies) ---
    const pCount = this.physics.stepParticles(this.partData, 420, input.dt, input.t, {
      isOutdoor: sc.isOutdoor,
      isRaining: input.isRaining,
      windMph: input.windMph,
      emitters: sc.emitters,
      dynamicSteams,
      dynamicDrips,
    });
    if (pCount > 0) {
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
      gl.depthMask(false);
      gl.useProgram(this.partProg);
      gl.uniformMatrix4fv(gl.getUniformLocation(this.partProg, 'u_viewProj'), false, viewProj);
      gl.uniform1f(gl.getUniformLocation(this.partProg, 'u_dpr'), this.dpr);
      gl.bindVertexArray(this.partVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.partVbo);
      gl.bufferData(gl.ARRAY_BUFFER, this.partData.subarray(0, pCount * 9), gl.DYNAMIC_DRAW);
      gl.drawArrays(gl.POINTS, 0, pCount);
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

    // ==================== PASS 3: REAL DEPTH-BUFFER SSAO + BILATERAL BLUR ====================
    if (this.fboReady && this.sceneColorTex && this.bloomFboA && this.bloomTexA && this.bloomFboB && this.bloomTexB) {
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.CULL_FACE);
      gl.bindVertexArray(this.emptyVao);

      const runAo = Boolean(this.aoReady && this.sceneDepthTex && this.aoFboA && this.aoTexA && this.aoFboB && this.aoTexB);
      if (runAo) {
        // 3a. Half-res 12-tap IGN-rotated Hemisphere SSAO from real hardware depth buffer
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.aoFboA);
        gl.viewport(0, 0, this.bloomW, this.bloomH);
        gl.useProgram(this.ssaoProg);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.sceneDepthTex);
        gl.uniform1i(gl.getUniformLocation(this.ssaoProg, 'u_depthTex'), 0);
        gl.uniformMatrix4fv(gl.getUniformLocation(this.ssaoProg, 'u_invProj'), false, invProj);
        gl.uniformMatrix4fv(gl.getUniformLocation(this.ssaoProg, 'u_proj'), false, proj);
        gl.uniform2f(gl.getUniformLocation(this.ssaoProg, 'u_texel'), 1 / this.width, 1 / this.height);
        gl.drawArrays(gl.TRIANGLES, 0, 3);

        // 3b. Depth-aware 5x5 Bilateral Blur: aoA -> aoB
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.aoFboB);
        gl.useProgram(this.ssaoBlurProg);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.aoTexA);
        gl.uniform1i(gl.getUniformLocation(this.ssaoBlurProg, 'u_aoTex'), 0);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, this.sceneDepthTex);
        gl.uniform1i(gl.getUniformLocation(this.ssaoBlurProg, 'u_depthTex'), 1);
        gl.uniform2f(gl.getUniformLocation(this.ssaoBlurProg, 'u_texel'), 1 / this.bloomW, 1 / this.bloomH);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }

      // ==================== PASS 4: DUAL-CYCLE WIDE HDR BLOOM ====================
      // 4a. Karis anti-firefly bright-pass extract into Bloom A (half-res)
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.bloomFboA);
      gl.viewport(0, 0, this.bloomW, this.bloomH);
      gl.useProgram(this.blurProg);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.sceneColorTex);
      gl.uniform1i(gl.getUniformLocation(this.blurProg, 'u_tex'), 0);
      gl.uniform2f(gl.getUniformLocation(this.blurProg, 'u_texel'), 1 / this.width, 1 / this.height);
      gl.uniform2f(gl.getUniformLocation(this.blurProg, 'u_dir'), 1, 0);
      gl.uniform1f(gl.getUniformLocation(this.blurProg, 'u_threshold'), this.useHdrFbo ? 0.94 : 0.76);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      // 4b. Two cycles of 11-tap separable Gaussian blur for silky photographic halation
      for (let pass = 0; pass < 2; pass++) {
        const radiusMul = pass === 0 ? 1.0 : 1.75;
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.bloomFboB);
        gl.bindTexture(gl.TEXTURE_2D, this.bloomTexA);
        gl.uniform2f(gl.getUniformLocation(this.blurProg, 'u_texel'), radiusMul / this.bloomW, radiusMul / this.bloomH);
        gl.uniform2f(gl.getUniformLocation(this.blurProg, 'u_dir'), 1, 0);
        gl.uniform1f(gl.getUniformLocation(this.blurProg, 'u_threshold'), 0.0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);

        gl.bindFramebuffer(gl.FRAMEBUFFER, this.bloomFboA);
        gl.bindTexture(gl.TEXTURE_2D, this.bloomTexB);
        gl.uniform2f(gl.getUniformLocation(this.blurProg, 'u_dir'), 0, 1);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }

      // ==================== PASS 5: SSAO + CAS SHARPENING + ACES FILMIC COMPOSITE ====================
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, this.width, this.height);
      gl.useProgram(this.compProg);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.sceneColorTex);
      gl.uniform1i(gl.getUniformLocation(this.compProg, 'u_sceneTex'), 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.bloomTexA);
      gl.uniform1i(gl.getUniformLocation(this.compProg, 'u_bloomTex'), 1);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, runAo ? this.aoTexB : this.sceneColorTex);
      gl.uniform1i(gl.getUniformLocation(this.compProg, 'u_aoTex'), 2);
      gl.uniform2f(gl.getUniformLocation(this.compProg, 'u_texel'), 1 / this.width, 1 / this.height);
      gl.uniform1f(gl.getUniformLocation(this.compProg, 'u_bloomStrength'), sc.signIsNeon ? 0.50 : 0.36);
      gl.uniform1f(gl.getUniformLocation(this.compProg, 'u_exposure'), sky.exposure);
      gl.uniform1f(gl.getUniformLocation(this.compProg, 'u_daylight'), sky.daylight);
      gl.uniform1f(gl.getUniformLocation(this.compProg, 'u_aoEnabled'), runAo ? 1.0 : 0.0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      gl.bindVertexArray(null);
      gl.enable(gl.DEPTH_TEST);
    }

    // ---------- Story I1: frame budget counters (window.__stagePerf + ?perf=1 readout) ----------
    const frameMs = nowMs() - frameT0;
    this.perf.frameMs = frameMs;
    this.perf.actors = actors.length;
    this.perfHistBuild.push(this.perf.buildMs);
    if (this.perfHistBuild.length > PERF_HIST) this.perfHistBuild.shift();
    this.perfHistFrame.push(frameMs);
    if (this.perfHistFrame.length > PERF_HIST) this.perfHistFrame.shift();
    if (typeof window !== 'undefined') {
      const g = window as unknown as {
        __stagePerf?: {
          buildMs: number;
          uploadMs: number;
          drawMs: number;
          frameMs: number;
          actors: number;
          rebuilds: number;
          rebuildsPerSec: number;
          buildP95Ms: number;
          frameP95Ms: number;
        };
      };
      const rebuildsPerSec = this.rebuildsPerSec();
      g.__stagePerf = {
        buildMs: round2(this.perf.buildMs),
        uploadMs: round2(this.perf.uploadMs),
        drawMs: round2(this.perf.drawMs),
        frameMs: round2(frameMs),
        actors: this.perf.actors,
        rebuilds: this.perf.rebuilds,
        rebuildsPerSec,
        buildP95Ms: round2(p95(this.perfHistBuild)),
        frameP95Ms: round2(p95(this.perfHistFrame)),
      };
      if (this.perfChip && input.t - this.perfChipAt >= 0.5) {
        this.perfChipAt = input.t;
        this.perfChip.textContent =
          `stage perf\n` +
          `build   ${round2(this.perf.buildMs).toFixed(2)} ms (p95 ${round2(p95(this.perfHistBuild)).toFixed(2)})\n` +
          `upload  ${round2(this.perf.uploadMs).toFixed(2)} ms\n` +
          `draw    ${round2(this.perf.drawMs).toFixed(2)} ms\n` +
          `frame   ${round2(frameMs).toFixed(2)} ms (p95 ${round2(p95(this.perfHistFrame)).toFixed(2)})\n` +
          `actors  ${this.perf.actors}\n` +
          `rebuild ${this.perf.rebuilds} (${rebuildsPerSec}/s)`;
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

  private getRealPhotoTexture(url?: string | null): WebGLTexture | null {
    if (!url || typeof Image === 'undefined') return null;
    const hit = this.realTexCache.get(url);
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
      this.realTexCache.set(url, tex);
    };
    img.onerror = () => {
      this.realTexLoading.delete(url);
    };
    img.src = url;
    return null;
  }

  // ---------- Story I1: per-actor character mesh cache + rebuild budget ----------

  /** Drop every cached actor mesh (scene change or dispose) and recycle their VAOs. */
  private clearActorCache(): void {
    for (const entry of this.actorCache.values()) deleteGpuMesh(this.gl, entry.gpu);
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

  /**
   * Return this actor's cached local-space body mesh, rebuilding only when the geometry
   * key changes (pose, gait bucket, wardrobe, prop) and the rebuild budget allows it.
   * The caller places the mesh with a per-actor model matrix, so translation and yaw
   * never invalidate the cache.
   */
  private actorMeshFor(spec: CharacterDrawSpec, t: number): ActorCacheEntry {
    const id = String(spec.channelNumber || spec.idx + 1);
    const key = characterCacheKey(spec);
    const hit = this.actorCache.get(id);
    if (hit && hit.key === key) {
      hit.lastFrame = this.frameNo;
      return hit;
    }
    const now = nowMs();
    if (hit) {
      // Geometry changed, but a stale mesh beats an over-budget rebuild this frame.
      // One rebuild per frame keeps a single ~13 ms character build from stacking
      // with another; the actor simply refreshes on its next turn.
      if (this.frameRebuilds >= 1 || !this.rebuildAllowed(now)) {
        hit.lastFrame = this.frameNo;
        return hit;
      }
    } else {
      // First sighting of this actor must build, but it still counts against the budget.
      this.rebuildAllowed(now);
    }

    const buildT0 = nowMs();
    const mb = this.cacheBuilder;
    mb.clear();
    const built = appendCharacter3D(mb, localBuildSpec({ ...spec, t }));
    const mesh = mb.build();
    const gpu = this.gpuPool.pop() ?? createGpuMesh(this.gl, true);
    uploadGpuMesh(this.gl, gpu, mesh, true);
    this.perf.buildMs = nowMs() - buildT0;
    this.perf.rebuilds++;
    this.frameRebuilds++;
    if (hit) deleteGpuMesh(this.gl, hit.gpu);

    if (!hit && this.actorCache.size >= ACTOR_CACHE_CAP) {
      let oldestId = '';
      let oldestFrame = Infinity;
      for (const [k, v] of this.actorCache) {
        if (v.lastFrame < oldestFrame) {
          oldestFrame = v.lastFrame;
          oldestId = k;
        }
      }
      const stale = oldestId ? this.actorCache.get(oldestId) : undefined;
      if (stale) {
        deleteGpuMesh(this.gl, stale.gpu);
        this.actorCache.delete(oldestId);
      }
    }

    const entry: ActorCacheEntry = {
      key,
      gpu,
      localHead: built.headPos,
      localAabbMin: built.aabbMin,
      localAabbMax: built.aabbMax,
      localSteam: built.steamOrigin ?? null,
      hScale: hScaleFor(spec),
      lastFrame: this.frameNo,
    };
    this.actorCache.set(id, entry);
    return entry;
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
    const gl = this.gl;
    gl.deleteTexture(this.dummyTex);
    gl.deleteTexture(this.faceArrayTex);
    this.logoImgCache.clear();
    this.faceImgCache.clear();
    for (const tex of this.realTexCache.values()) {
      gl.deleteTexture(tex);
    }
    this.realTexCache.clear();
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
