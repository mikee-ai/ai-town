// F1 hair/scalp regression (US-004) — kept in its own file so that concurrent
// rewrites of the big stage3d engine suite cannot silently drop it.

import { appendCharacter3D } from './characters';
import { normalizeFaceDna, setFaceDnaForTest, type FaceDNA } from './faceDna';
import { MAT, MeshBuilder, VERTEX_STRIDE } from './geometry';

function assertValidMesh(
  vertices: Float32Array,
  indices: Uint32Array,
  vertexCount: number,
  indexCount: number,
) {
  expect(vertexCount).toBeGreaterThan(0);
  expect(indexCount).toBeGreaterThan(0);
  expect(indexCount % 3).toBe(0);
  expect(vertices.length).toBe(vertexCount * VERTEX_STRIDE);
  expect(indices.length).toBe(indexCount);

  let nonFinite = 0;
  for (let i = 0; i < vertices.length; i++) {
    if (!Number.isFinite(vertices[i])) nonFinite++;
  }
  expect(nonFinite).toBe(0);

  let badNormals = 0;
  for (let v = 0; v < vertexCount; v++) {
    const o = v * VERTEX_STRIDE;
    const nLen = Math.hypot(vertices[o + 3], vertices[o + 4], vertices[o + 5]);
    if (nLen <= 0.95 || nLen >= 1.05) badNormals++;
  }
  expect(badNormals).toBe(0);

  let outOfBounds = 0;
  for (let i = 0; i < indexCount; i++) {
    if (indices[i] >= vertexCount) outOfBounds++;
  }
  expect(outOfBounds).toBe(0);
}

// ============================================================================
// F1 — hair covers the scalp at the ear line (defect D1).
//
// For all 11 HairSilhouette values x both genders, cast rays at the ear-line
// band from 8 azimuths around the temple/occiput arc (the frontal face sector is
// excluded: bare forehead is correct anatomy). Assert:
//   1. the nearest emitted surface is MAT.HAIR, never skin, and
//   2. the skin surface lies >= 2 mm behind the hair at that azimuth, i.e. no
//      scalp gap wide enough to read as a bald patch or an open shell ring.
// Measurements are taken on the emitted vertices of the real idle character.
// ============================================================================

describe('F1: hair covers the scalp at the ear line (D1)', () => {
  const SILHOUETTES: FaceDNA['hairSilhouette'][] = [
    'buzz_fade',
    'textured_crop',
    'side_part',
    'pompadour',
    'receding_crop',
    'curly_coils',
    'wavy_lob',
    'long_straight',
    'long_wavy',
    'high_bun',
    'ponytail',
  ];
  // Ear-line band in canonical face vTex (0 = chin, 1 = hairline). The ear canal
  // sits at 0.505 and the hair rim over the ear at 0.585.
  const EAR_LINE_V = [0.62, 0.66, 0.7];
  // Azimuths measured from +Z (face front); 90 = viewer-right ear, 180 = nape.
  // The helical ears protrude past the hair at 90° / 270° by anatomy, so the scalp
  // budget is measured on the temple -> occiput -> temple arc between them.
  const AZIMUTHS_DEG = [60, 110, 140, 170, 190, 220, 250, 300];

  function rayTri(
    o: number[],
    d: number[],
    a: number[],
    b: number[],
    c: number[],
  ): number {
    const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const e2 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const p = [d[1] * e2[2] - d[2] * e2[1], d[2] * e2[0] - d[0] * e2[2], d[0] * e2[1] - d[1] * e2[0]];
    const det = e1[0] * p[0] + e1[1] * p[1] + e1[2] * p[2];
    if (Math.abs(det) < 1e-12) return -1;
    const inv = 1 / det;
    const t0 = [o[0] - a[0], o[1] - a[1], o[2] - a[2]];
    const u = (t0[0] * p[0] + t0[1] * p[1] + t0[2] * p[2]) * inv;
    if (u < 0 || u > 1) return -1;
    const q = [t0[1] * e1[2] - t0[2] * e1[1], t0[2] * e1[0] - t0[0] * e1[2], t0[0] * e1[1] - t0[1] * e1[0]];
    const v = (d[0] * q[0] + d[1] * q[1] + d[2] * q[2]) * inv;
    if (v < 0 || u + v > 1) return -1;
    const t = (e2[0] * q[0] + e2[1] * q[1] + e2[2] * q[2]) * inv;
    return t > 1e-6 ? t : -1;
  }

  test('22 silhouette/gender combos: nearest surface at 8 ear-line azimuths is hair, skin >= 2 mm behind', () => {
    let checked = 0;
    let combos = 0;

    for (const gender of ['f', 'm'] as const) {
      for (let si = 0; si < SILHOUETTES.length; si++) {
        const sil = SILHOUETTES[si];
        const ch = 9500 + si * 2 + (gender === 'm' ? 1 : 0);
        const dna = normalizeFaceDna(1, {
          gender,
          hairSilhouette: sil,
          somatotype: 'mesomorph',
          heightM: gender === 'f' ? 1.68 : 1.78,
          facialHair: 'none',
          glasses: 'none',
          jawWidth: 0,
          faceAspect: 0,
          chinProjection: 0,
          cheekboneProminence: 0,
          browHeight: 0,
          browTilt: 0,
          eyeSpacing: 0,
          eyeTilt: 0,
          eyeAperture: 0,
          noseLength: 0,
          noseWidth: 0,
          noseBridge: 0,
          mouthWidth: 0,
          lipFullness: 0,
          ageLines: 0,
        });
        setFaceDnaForTest({ [ch]: dna } as Record<number, FaceDNA>);
        try {
          const mb = new MeshBuilder();
          const res = appendCharacter3D(mb, {
            idx: ch - 1,
            channelNumber: ch,
            color: '#4ab8c4',
            pose: 'idle',
            t: 2.5,
            x: 0,
            y: 0,
            z: 0,
            yaw: 0,
            scale: 1.0,
            isRaining: false,
            tempF: 72,
            windMph: 6,
            isMain: false,
            plumbob: '#d8ff3e',
            hovered: false,
            faceSlot: 0,
          });
          const mesh = mb.build();
          assertValidMesh(mesh.vertices, mesh.indices, mesh.vertexCount, mesh.indexCount);

          const hScale = dna.heightM / 1.7;
          const baseRy = 0.114 * (1 + dna.faceAspect * 0.055) * hScale;
          // Recover the true head centre from the emitted anchor instead of
          // re-deriving hip/bob/sway: headPos = crownTopY + 0.04*hScale and
          // crownTopY = headCentreY + baseRy*1.18.
          const cy = res.headPos[1] - 0.04 * hScale - baseRy * 1.18;
          const cx = res.headPos[0];
          const cz = res.headPos[2];

          for (const azDeg of AZIMUTHS_DEG) {
            const az = (azDeg * Math.PI) / 180;
            const dx = Math.sin(az);
            const dz = Math.cos(az);
            for (const vTex of EAR_LINE_V) {
              const y = cy + baseRy * (vTex * 1.56 - 0.84);
              const o = [cx + dx * 0.5, y, cz + dz * 0.5];
              const d = [-dx, 0, -dz];

              let tHair = Infinity;
              let tSkin = Infinity;
              for (let tri = 0; tri < mesh.indexCount; tri += 3) {
                const i0 = mesh.indices[tri];
                const i1 = mesh.indices[tri + 1];
                const i2 = mesh.indices[tri + 2];
                const mat = mesh.vertices[i0 * VERTEX_STRIDE + 11];
                const isHair = mat === MAT.HAIR;
                const isSkin = mat === MAT.SKIN_FACE || mat === MAT.CHARACTER;
                if (!isHair && !isSkin) continue;
                const o0 = i0 * VERTEX_STRIDE;
                const o1 = i1 * VERTEX_STRIDE;
                const o2 = i2 * VERTEX_STRIDE;
                const t = rayTri(
                  o,
                  d,
                  [mesh.vertices[o0], mesh.vertices[o0 + 1], mesh.vertices[o0 + 2]],
                  [mesh.vertices[o1], mesh.vertices[o1 + 1], mesh.vertices[o1 + 2]],
                  [mesh.vertices[o2], mesh.vertices[o2 + 1], mesh.vertices[o2 + 2]],
                );
                if (t < 0) continue;
                if (isHair) tHair = Math.min(tHair, t);
                else tSkin = Math.min(tSkin, t);
              }

              const label = `${sil}/${gender} az=${azDeg}° v=${vTex}`;
              if (!isFinite(tHair)) throw new Error(`${label}: ray hit no hair at all (bare scalp)`);
              if (!isFinite(tSkin)) throw new Error(`${label}: ray hit no skin - meshes missing`);
              if (tHair > tSkin) {
                throw new Error(`${label}: skin is ${((tHair - tSkin) * 1000).toFixed(2)} mm in FRONT of hair (bald patch / open shell ring)`);
              }
              if (tSkin - tHair < 0.002) {
                throw new Error(`${label}: only ${((tSkin - tHair) * 1000).toFixed(2)} mm of hair over skin (< 2 mm scalp gap budget)`);
              }
              checked++;
            }
          }
          combos++;
        } finally {
          setFaceDnaForTest(null);
        }
      }
    }

    expect(combos).toBe(22);
    expect(checked).toBe(22 * AZIMUTHS_DEG.length * EAR_LINE_V.length);
  });
});
