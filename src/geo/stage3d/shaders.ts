/**
 * Custom GLSL ES 3.00 high-resolution photorealistic shader suite written from scratch:
 *  1. Shadow Depth Pass (2048x2048 synchronized wind animation)
 *  2. Physical Atmospheric Sky Dome (Rayleigh/Mie scattering, multi-layer FBM clouds, cratered moon, stars, ridges)
 *  3. Main Dual-Lobe Clearcoat Cook-Torrance PBR + 28 Procedural Mathematical Materials +
 *     Morten Mikkelsen Analytical Micro-Normal Bump Mapping + 16-Tap Vogel-Disk PCF Shadows +
 *     Multi-Bounce Analytical Room/Sky IBL Reflections + Grounded Contact Shadows +
 *     Multi-Layer 3D Parallax Carolinas Window Portal
 *  4. Real Depth-Buffer Screen-Space Ambient Occlusion (SSAO) + Depth-Aware Bilateral Blur
 *  5. Additive Volumetric Light Shafts / God Rays
 *  6. 3D Weather & Atmospheric Particles (rain, steam, dust motes, fireflies)
 *  7. Dual-Radius Progressive HDR Bloom + Contrast-Adaptive Sharpening (CAS) + ACES Filmic Composite
 */

export const SHADOW_VS = `#version 300 es
precision highp float;

layout(location = 0) in vec3 a_pos;
layout(location = 2) in vec2 a_uv;
layout(location = 4) in vec4 a_params;
layout(location = 5) in vec4 a_iModel0;
layout(location = 6) in vec4 a_iModel1;
layout(location = 7) in vec4 a_iModel2;
layout(location = 8) in vec4 a_iModel3;
layout(location = 9) in vec4 a_iColorPhase;
layout(location = 10) in float a_anim;

uniform mat4 u_lightVP;
uniform mat4 u_model;
uniform float u_time;
uniform float u_wind;
uniform float u_instanced;

out vec2 v_uv;
out float v_isLeaf;

void main() {
  vec4 wp;
  int vMat = int(a_params.x + 0.5);
  v_uv = a_uv;
  v_isLeaf = (vMat == 14 && a_params.z > 0.5) ? 1.0 : 0.0;

  if (u_instanced > 0.5) {
    mat4 iModel = mat4(a_iModel0, a_iModel1, a_iModel2, a_iModel3);
    vec3 localPos = a_pos;
    if (abs(a_params.w) > 1.5 && a_pos.y < 0.85) {
      localPos.z += sin(a_iColorPhase.w + sign(a_params.w) * 1.5708) * 0.18 * (0.85 - a_pos.y);
    } else if (abs(a_anim) > 0.5 && a_pos.y < 0.85) {
      localPos.z += sin(a_iColorPhase.w + sign(a_anim) * 1.5708) * 0.18 * (0.85 - a_pos.y);
    }
    wp = iModel * vec4(localPos, 1.0);
  } else {
    wp = u_model * vec4(a_pos, 1.0);
    if ((vMat == 14 || vMat == 1) && a_anim > 0.01 && a_anim < 1.5) {
      float phase = wp.x * 0.7 + wp.z * 0.5 + a_anim * 5.0;
      float sway = sin(u_time * (1.3 + u_wind * 0.06) + phase) * (0.04 + u_wind * 0.0055) * a_anim;
      wp.x += sway;
      wp.z += sway * 0.35;
    }
  }
  gl_Position = u_lightVP * wp;
}
`;

export const SHADOW_FS = `#version 300 es
precision highp float;

in vec2 v_uv;
in float v_isLeaf;

float evalOvateLeaflet(vec2 p, vec2 root, vec2 dir, float len, float wid) {
  vec2 d = normalize(dir);
  vec2 n = vec2(-d.y, d.x);
  vec2 rel = p - root;
  float t = dot(rel, d) / len;
  float s = abs(dot(rel, n)) / wid;
  float stalk = smoothstep(0.11, 0.03, s) * step(-0.07, t) * step(t, 0.12);
  if (t < 0.0 || t > 1.02) return stalk;
  float tc = clamp(t, 0.0, 1.0);
  float profile = sin(pow(tc, 0.68) * 3.14159265) * (1.0 - 0.18 * tc);
  float teeth = sin(tc * 38.0) * 0.055 * smoothstep(0.06, 0.20, tc) * smoothstep(0.98, 0.74, tc);
  float halfSpan = max(profile + teeth, 0.0);
  float blade = smoothstep(halfSpan + 0.04, max(halfSpan - 0.03, 0.0), s);
  return max(stalk, blade);
}

float evalBotanicalSprigAlpha(vec2 uv) {
  float stemX = 0.5 + 0.016 * sin(uv.y * 3.8);
  float stemHalfW = mix(0.016, 0.007, clamp(uv.y, 0.0, 1.0));
  float a = smoothstep(stemHalfW + 0.006, stemHalfW * 0.35, abs(uv.x - stemX))
          * step(0.02, uv.y) * step(uv.y, 0.80);

  a = max(a, evalOvateLeaflet(uv, vec2(stemX - 0.010, 0.16), vec2(-0.82, 0.57), 0.36, 0.115));
  a = max(a, evalOvateLeaflet(uv, vec2(stemX + 0.010, 0.18), vec2( 0.82, 0.57), 0.36, 0.115));
  a = max(a, evalOvateLeaflet(uv, vec2(stemX - 0.008, 0.39), vec2(-0.76, 0.65), 0.40, 0.125));
  a = max(a, evalOvateLeaflet(uv, vec2(stemX + 0.008, 0.41), vec2( 0.76, 0.65), 0.40, 0.125));
  a = max(a, evalOvateLeaflet(uv, vec2(stemX - 0.006, 0.61), vec2(-0.66, 0.75), 0.33, 0.105));
  a = max(a, evalOvateLeaflet(uv, vec2(stemX + 0.006, 0.63), vec2( 0.66, 0.75), 0.33, 0.105));
  a = max(a, evalOvateLeaflet(uv, vec2(stemX,         0.73), vec2( 0.02, 1.00), 0.25, 0.096));
  return clamp(a, 0.0, 1.0);
}

void main() {
  if (v_isLeaf > 0.5) {
    if (evalBotanicalSprigAlpha(v_uv) < 0.45) discard;
  }
}
`;

export const SKY_VS = `#version 300 es
precision highp float;

out vec2 v_ndc;

void main() {
  vec2 pos = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
  v_ndc = pos;
  gl_Position = vec4(pos, 0.9999, 1.0);
}
`;

export const SKY_FS = `#version 300 es
precision highp float;

in vec2 v_ndc;
out vec4 outColor;

uniform mat4 u_invViewProj;
uniform vec3 u_camPos;
uniform vec3 u_sunDir;
uniform vec3 u_skyTop;
uniform vec3 u_skyBot;
uniform vec3 u_horizonTint;
uniform float u_daylight;
uniform float u_dusk;
uniform float u_rain;
uniform float u_time;
uniform float u_wind;
uniform float u_region; // 0 = mountain/piedmont, 1 = coastal, 2 = rolling
uniform float u_isOutdoor;
uniform float u_moonBrightness;
uniform float u_starAlpha;
uniform sampler2D u_realTex;
uniform float u_hasRealTex;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float noise2(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
    mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float fbm(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  mat2 rot = mat2(0.80, 0.60, -0.60, 0.80);
  for (int i = 0; i < 5; i++) {
    v += a * noise2(p);
    p = rot * p * 2.05 + vec2(17.1, 31.7);
    a *= 0.5;
  }
  return v;
}

void main() {
  vec4 farClip = u_invViewProj * vec4(v_ndc, 1.0, 1.0);
  vec3 worldFar = farClip.xyz / max(abs(farClip.w), 1e-5);
  vec3 dir = normalize(worldFar - u_camPos);

  if (u_isOutdoor < 0.5) {
    float g = clamp(v_ndc.y * 0.5 + 0.5, 0.0, 1.0);
    vec3 bg = mix(vec3(0.020, 0.023, 0.032), vec3(0.048, 0.052, 0.068), g);
    outColor = vec4(bg, 1.0);
    return;
  }

  float elev = clamp(dir.y, -0.2, 1.0);
  float hFactor = pow(1.0 - max(elev, 0.0), 2.35);

  vec3 skyTopLin = pow(max(u_skyTop, 0.0), vec3(2.2));
  vec3 skyBotLin = pow(max(u_skyBot, 0.0), vec3(2.2));
  vec3 horLin = pow(max(u_horizonTint, 0.0), vec3(2.2));

  vec3 col = mix(skyTopLin, skyBotLin, hFactor);
  col = mix(col, horLin, pow(1.0 - abs(elev), 5.8) * (0.38 + 0.52 * u_dusk));

  vec3 sDir = normalize(u_sunDir);
  float sunDot = max(dot(dir, sDir), 0.0);

  if (u_daylight > 0.12) {
    float mie = pow(sunDot, 10.0) * (0.45 + 0.55 * u_dusk) * (1.0 - u_rain * 0.65);
    float corona = pow(sunDot, 160.0) * 1.6 * (1.0 - u_rain * 0.8);
    float disc = smoothstep(0.9984, 0.9995, sunDot) * 2.8 * (1.0 - u_rain * 0.85);
    vec3 sunTint = mix(vec3(1.0, 0.95, 0.85), vec3(1.0, 0.55, 0.26), u_dusk);
    col += sunTint * (mie + corona + disc) * u_daylight;
  }

  float night = 1.0 - smoothstep(0.05, 0.45, u_daylight);
  if (night > 0.01 && dir.y > -0.02) {
    float moonBright = u_moonBrightness > 0.001 ? u_moonBrightness : 1.0;
    float starVis = clamp(u_starAlpha, 0.0, 1.0);
    vec3 moonDir = normalize(vec3(0.32, 0.44, -0.84));
    float mDot = dot(dir, moonDir);
    float moonHalo = pow(max(mDot, 0.0), 20.0) * 0.36 * (1.0 - u_rain * 0.6);
    float moonGlow = pow(max(mDot, 0.0), 120.0) * 0.55 * (1.0 - u_rain * 0.7);
    col += vec3(0.54, 0.68, 0.94) * (moonHalo + moonGlow) * night * moonBright;
    if (mDot > 0.9980) {
      float disc = smoothstep(0.9980, 0.9988, mDot);
      vec2 mUv = (dir.xy - moonDir.xy) * 185.0;
      float maria = fbm(mUv * 1.45);
      float fineCrater = fbm(mUv * 4.2 + 5.1);
      float shade = (0.76 + 0.24 * maria) * (0.90 + 0.14 * fineCrater) * moonBright;
      col = mix(col, vec3(1.25, 1.32, 1.46) * shade, disc * night * (1.0 - u_rain * 0.75));
    }

    // Two-scale crisp pinpoint starfield + subtle Milky Way band modulated by cloud/rain starAlpha
    float milky = pow(max(0.0, 1.0 - abs(dir.x * 0.65 - dir.y * 0.75 + 0.2)), 4.0) * fbm(dir.xz * 6.0);
    col += vec3(0.06, 0.08, 0.14) * milky * night * starVis;

    for (int layer = 0; layer < 2; layer++) {
      float scale = layer == 0 ? 78.0 : 145.0;
      vec2 starUv = vec2(atan(dir.x, -dir.z), asin(clamp(dir.y, -1.0, 1.0))) * scale;
      vec2 cell = floor(starUv);
      vec2 local = fract(starUv) - 0.5;
      float rnd = hash21(cell + float(layer) * 37.0);
      float thresh = layer == 0 ? 0.955 : 0.972;
      if (rnd > thresh) {
        float d = length(local);
        float twinkle = 0.58 + 0.42 * sin(u_time * (1.7 + fract(rnd * 37.0) * 2.8) + rnd * 60.0);
        float star = smoothstep(0.16, 0.015, d) * twinkle * smoothstep(0.02, 0.22, dir.y);
        vec3 starCol = mix(vec3(0.82, 0.91, 1.0), vec3(1.0, 0.90, 0.74), fract(rnd * 19.0));
        col += starCol * star * (layer == 0 ? 1.45 : 0.85) * night * starVis;
      }
    }
  }

  // 5-Step Directional Sun Self-Shadowed 3D Volumetric Cumulus Clouds
  if (dir.y > 0.012) {
    vec2 windVel = vec2(u_time * (0.013 + u_wind * 0.0016), u_time * 0.0038);
    float coverage = mix(0.46, 0.22, u_rain);
    float rayScale = 1.0 / (dir.y + 0.16);
    vec3 baseP = vec3(dir.xz * rayScale * 1.05, 0.0);

    vec3 sunTintCloud = mix(vec3(1.0, 0.96, 0.90), vec3(1.08, 0.56, 0.28), u_dusk);
    vec3 cloudAmbient = mix(vec3(0.08, 0.12, 0.21), vec3(0.56, 0.66, 0.78), u_daylight);
    cloudAmbient = mix(cloudAmbient, vec3(0.48, 0.32, 0.36), u_dusk * 0.55);
    cloudAmbient = mix(cloudAmbient, vec3(0.20, 0.24, 0.30), u_rain * 0.70);

    // Dual-lobe Henyey-Greenstein forward silver-lining + back-scatter phase
    float gF = 0.62;
    float hgForward = (1.0 - gF * gF) / (4.0 * 3.14159265 * pow(max(1.0 + gF * gF - 2.0 * gF * sunDot, 0.04), 1.5));
    float phase = 0.52 + min(hgForward, 2.6) * 0.65;

    vec3 accumCloud = vec3(0.0);
    float trans = 1.0;
    vec3 marchStep = vec3(dir.xz * rayScale * 0.095, 0.20);
    vec2 sunStep2D = sDir.xz * 0.16;

    for (int s = 0; s < 5; s++) {
      float hFrac = (float(s) + 0.5) / 5.0;
      vec3 sp = baseP + marchStep * float(s);
      vec2 cuv = sp.xy + windVel * (1.0 + hFrac * 0.22);

      float baseMacro = fbm(cuv * 1.28 + hFrac * 0.35);
      float billowRaw = noise2(cuv * 3.4 - windVel * 1.4 + baseMacro * 0.55);
      float cauliflower = 1.0 - abs(billowRaw * 2.0 - 1.0);
      float fineWisp = noise2(cuv * 7.6 + vec2(hFrac * 1.7, -u_time * 0.01));
      float heightProf = smoothstep(0.0, 0.24, hFrac) * smoothstep(1.05, 0.38, hFrac + u_rain * 0.18);
      float rawField = (baseMacro * 0.62 + cauliflower * 0.27 + fineWisp * 0.11) * heightProf;
      float cloudDensity = smoothstep(coverage, coverage + 0.34, rawField);

      if (cloudDensity > 0.004) {
        // Sample offset toward sDir for Beer-Lambert directional self-shadowing
        vec2 suv = cuv + sunStep2D * (1.0 + (1.0 - hFrac) * 0.6);
        float sMacro = fbm(suv * 1.28 + min(hFrac + 0.22, 0.95) * 0.35);
        float sBillow = 1.0 - abs(noise2(suv * 3.4 - windVel * 1.4 + sMacro * 0.55) * 2.0 - 1.0);
        float sunOcc = smoothstep(coverage - 0.04, coverage + 0.32, (sMacro * 0.68 + sBillow * 0.32));
        float opticalDepth = sunOcc * mix(1.65, 2.85, u_rain) + (1.0 - hFrac) * 0.45;
        float beer = max(exp(-opticalDepth), 0.22 * exp(-opticalDepth * 0.38));
        float powder = 1.0 - 0.42 * exp(-cloudDensity * 3.4);

        vec3 directSun = sunTintCloud * (u_daylight * mix(1.38, 0.48, u_rain)) * beer * powder * phase;
        // Golden sunset under-glow illuminating cloud bases from below horizon reflection
        float underGlow = (1.0 - hFrac) * u_dusk * (0.45 + 0.55 * pow(sunDot, 3.0)) * (1.0 - u_rain * 0.7);
        vec3 duskUnder = vec3(1.12, 0.46, 0.20) * underGlow * 0.72;

        vec3 stepLight = cloudAmbient * (0.58 + 0.42 * hFrac) + directSun + duskUnder;
        float stepAlpha = clamp(cloudDensity * mix(0.38, 0.52, u_rain), 0.0, 0.88);
        accumCloud += trans * stepLight * stepAlpha;
        trans *= (1.0 - stepAlpha);
        if (trans < 0.03) break;
      }
    }

    float cloudAlpha = (1.0 - trans) * smoothstep(0.012, 0.16, dir.y);
    if (cloudAlpha > 0.002) {
      vec3 cloudResolved = accumCloud / max(1.0 - trans, 1e-4);
      // Atmospheric aerial perspective fading distant horizon cumulus into sky haze
      float aerial = smoothstep(0.28, 0.015, dir.y) * mix(0.62, 0.82, u_rain);
      vec3 hazeRef = mix(skyBotLin, horLin, u_dusk * 0.55);
      cloudResolved = mix(cloudResolved, hazeRef, aerial);
      col = mix(col, cloudResolved, cloudAlpha);
    }
  }

  // 3-tier Distant Carolinas Mountain / Coastal Silhouettes with aerial perspective
  float az = atan(dir.x, -dir.z);
  float ridgeFreq = u_region < 0.5 ? 2.8 : u_region < 1.5 ? 1.2 : 2.0;
  float ridgeAmp = u_region < 0.5 ? 0.105 : u_region < 1.5 ? 0.020 : 0.048;
  float rFar = 0.012 + ridgeAmp * (0.52 + 0.32 * sin(az * ridgeFreq + 0.7) + 0.16 * fbm(vec2(az * 3.2, 1.4)));
  float rMid = 0.006 + ridgeAmp * 0.64 * (0.50 + 0.45 * sin(az * (ridgeFreq * 1.8) + 2.9) + 0.12 * noise2(vec2(az * 7.0, 3.1)));
  float rNear = 0.002 + ridgeAmp * 0.34 * (0.50 + 0.50 * sin(az * (ridgeFreq * 2.9) + 5.1));

  vec3 farCol = mix(vec3(0.055, 0.085, 0.135), vec3(0.24, 0.36, 0.48), u_daylight);
  farCol = mix(farCol, u_horizonTint * 0.55, 0.45);
  vec3 midCol = mix(vec3(0.040, 0.068, 0.095), vec3(0.15, 0.26, 0.28), u_daylight);
  vec3 nearCol = mix(vec3(0.028, 0.050, 0.055), vec3(0.095, 0.195, 0.145), u_daylight);

  if (dir.y < rFar) col = mix(col, farCol, smoothstep(rFar, rFar - 0.007, dir.y) * 0.85);
  if (dir.y < rMid) col = mix(col, midCol, smoothstep(rMid, rMid - 0.006, dir.y) * 0.90);
  if (dir.y < rNear) col = mix(col, nearCol, smoothstep(rNear, rNear - 0.005, dir.y) * 0.95);

  if (u_region > 0.5 && u_region < 1.5 && dir.y < 0.005 && dir.y > -0.08) {
    float wave = sin(az * 44.0 + u_time * 2.5) * 0.5 + 0.5;
    vec3 waterCol = mix(vec3(0.04, 0.07, 0.13), vec3(0.14, 0.29, 0.42), u_daylight);
    col = mix(col, waterCol + vec3(0.28, 0.34, 0.40) * wave * pow(sunDot, 8.0), 0.72);
  }

  // Real-World Carolina Street-Level / Landmark Horizon Backdrop (camera-panning cylindrical projection!)
  if (u_hasRealTex > 0.5 && dir.y > -0.10 && dir.y < 0.42) {
    // Map rear hemisphere azimuth [-1.25 .. +1.25 rad] smoothly onto the real local streetscape photo
    float panU = clamp(az / 2.25 + 0.5, 0.01, 0.99);
    float panV = clamp((dir.y + 0.08) / 0.46, 0.01, 0.99);
    vec3 realRaw = texture(u_realTex, vec2(panU, panV)).rgb;
    vec3 realLin = pow(max(realRaw, 0.0), vec3(2.2));
    // Physically relight the real streetscape to match the live Carolinas time of day & weather
    float luma = dot(realLin, vec3(0.2126, 0.7152, 0.0722));
    vec3 nightGrade = realLin * vec3(0.055, 0.09, 0.20) + vec3(0.32, 0.24, 0.12) * smoothstep(0.45, 0.92, luma) * 0.55;
    vec3 dayGrade = realLin * mix(vec3(0.95, 0.98, 1.02), vec3(1.18, 0.76, 0.52), u_dusk * 0.72);
    vec3 realCol = mix(nightGrade, dayGrade, smoothstep(0.05, 0.65, u_daylight));
    realCol = mix(realCol, vec3(luma) * vec3(0.55, 0.62, 0.72), u_rain * 0.45);
    // Gentle atmospheric aerial blend so foreground 3D OSM buildings & characters stay razor sharp!
    realCol = mix(realCol, skyBotLin, 0.22);
    float vFade = smoothstep(-0.08, 0.02, dir.y) * smoothstep(0.38, 0.16, dir.y);
    float hFade = smoothstep(1.32, 0.85, abs(az));
    col = mix(col, realCol, clamp(vFade * hFade * 0.74, 0.0, 0.78));
  }

  outColor = vec4(col, 1.0);
}
`;

export const SCENE_VS = `#version 300 es
precision highp float;

layout(location = 0) in vec3 a_pos;
layout(location = 1) in vec3 a_norm;
layout(location = 2) in vec2 a_uv;
layout(location = 3) in vec3 a_color;
layout(location = 4) in vec4 a_params; // x: matId, y: roughness, z: metallic, w: emissive
layout(location = 5) in vec4 a_iModel0;
layout(location = 6) in vec4 a_iModel1;
layout(location = 7) in vec4 a_iModel2;
layout(location = 8) in vec4 a_iModel3;
layout(location = 9) in vec4 a_iColorPhase;
layout(location = 10) in float a_anim;
// Story I1: next-keyframe position for cached character meshes (blended in-shader so a
// 2 Hz baked pose never steps; 0 contribution for every other mesh).
layout(location = 11) in vec3 a_pos_next;

uniform mat4 u_viewProj;
uniform mat4 u_model;
uniform mat3 u_normalMat;
uniform mat4 u_lightVP;
uniform float u_time;
uniform float u_wind;
uniform float u_instanced;
uniform float u_keyLerp;

out vec3 v_worldPos;
out vec3 v_norm;
out vec2 v_uv;
out vec3 v_color;
out vec4 v_params;
out float v_anim;
out vec4 v_lightPos;

void main() {
  vec4 wp;
  vec3 wNorm;
  vec3 outColorAttr;
  vec4 outParams;

  if (u_instanced > 0.5) {
    mat4 iModel = mat4(a_iModel0, a_iModel1, a_iModel2, a_iModel3);
    vec3 localPos = a_pos;
    if (abs(a_params.w) > 1.5 && a_pos.y < 0.85) {
      localPos.z += sin(a_iColorPhase.w + sign(a_params.w) * 1.5708) * 0.18 * (0.85 - a_pos.y);
    } else if (abs(a_anim) > 0.5 && a_pos.y < 0.85) {
      localPos.z += sin(a_iColorPhase.w + sign(a_anim) * 1.5708) * 0.18 * (0.85 - a_pos.y);
    }
    wp = iModel * vec4(localPos, 1.0);
    wNorm = normalize(mat3(iModel) * a_norm);
    outColorAttr = (abs(a_params.x - 6.0) < 0.5 && a_pos.y > 0.82)
      ? (a_color * a_iColorPhase.rgb)
      : a_color;
    outParams = vec4(a_params.xyz, abs(a_params.w) > 1.5 ? 0.0 : a_params.w);
  } else {
    // Keyframe cross-fade: a cached character is drawn as mix(previous pose, next pose).
    // u_keyLerp is 0 for every non-blended mesh, where mix() is bit-exact on a_pos.
    vec3 keyPos = mix(a_pos, a_pos_next, u_keyLerp);
    wp = u_model * vec4(keyPos, 1.0);

    int vMat = int(a_params.x + 0.5);
    if ((vMat == 14 || vMat == 1) && a_anim > 0.01 && a_anim < 1.5) {
      float phase = wp.x * 0.7 + wp.z * 0.5 + a_anim * 5.0;
      float sway = sin(u_time * (1.3 + u_wind * 0.06) + phase) * (0.04 + u_wind * 0.0055) * a_anim;
      wp.x += sway;
      wp.z += sway * 0.35;
    }

    wNorm = normalize(u_normalMat * a_norm);
    outColorAttr = a_color;
    outParams = a_params;
  }

  v_worldPos = wp.xyz;
  v_norm = wNorm;
  v_uv = a_uv;
  v_color = outColorAttr;
  v_params = outParams;
  v_anim = a_anim;
  v_lightPos = u_lightVP * wp;

  gl_Position = u_viewProj * wp;
}
`;

export const SCENE_FS = `#version 300 es
precision highp float;

in vec3 v_worldPos;
in vec3 v_norm;
in vec2 v_uv;
in vec3 v_color;
in vec4 v_params;
in float v_anim;
in vec4 v_lightPos;

layout(location = 0) out vec4 outColor;
layout(location = 1) out vec4 outNormRough;

uniform vec3 u_camPos;
uniform float u_time;
uniform float u_minOfDay;
uniform float u_daylight;
uniform float u_dusk;
uniform float u_rain;
uniform float u_wind;
uniform float u_isOutdoor;
uniform float u_region;

uniform vec3 u_keyDir;
uniform vec3 u_keyColor;
uniform vec3 u_hemiSky;
uniform vec3 u_hemiGround;
uniform vec3 u_giWarmBounce;
uniform vec3 u_giCoolWindow;
uniform vec3 u_fogColor;
uniform float u_fogDensity;

uniform int u_lightCount;
uniform vec4 u_lightPos[8]; // xyz = pos, w = radius
uniform vec4 u_lightCol[8]; // rgb = color, w = intensity

uniform int u_contactCount;
uniform vec4 u_contactPos[12]; // xz = world pos, y = baseY, w = radius
uniform float u_contactAlpha[12]; // peak occlusion strength per contact anchor (story F6)

uniform sampler2D u_shadowMap;
uniform sampler2D u_signTex;
uniform sampler2D u_realTex;
uniform float u_hasRealTex;
uniform sampler2D u_realArtTex;
uniform float u_hasRealArtTex;
uniform sampler2D u_realIntTex, u_envHdri;
uniform float u_hasRealIntTex;
uniform float u_hasEnvHdri;
uniform highp sampler2DArray u_faceArray;
uniform float u_hasFaceArray;
uniform float u_wetness;
uniform float u_snowAccum;
uniform float u_lodDither;
uniform float u_nightLamps;
uniform float u_shadowTexel;
uniform highp sampler2DArray u_pbrDiffArray;
uniform int u_pbrDiffMask;
uniform highp sampler2DArray u_pbrNorArray;
uniform int u_pbrNorMask;

const float PI = 3.14159265359;

vec4 packNormRough(vec3 n, float r) {
  return vec4(normalize(n) * 0.5 + 0.5, clamp(r, 0.0, 1.0));
}

float evalOvateLeaflet(vec2 p, vec2 root, vec2 dir, float len, float wid) {
  vec2 d = normalize(dir);
  vec2 n = vec2(-d.y, d.x);
  vec2 rel = p - root;
  float t = dot(rel, d) / len;
  float s = abs(dot(rel, n)) / wid;
  float stalk = smoothstep(0.11, 0.03, s) * step(-0.07, t) * step(t, 0.12);
  if (t < 0.0 || t > 1.02) return stalk;
  float tc = clamp(t, 0.0, 1.0);
  float profile = sin(pow(tc, 0.68) * 3.14159265) * (1.0 - 0.18 * tc);
  float teeth = sin(tc * 38.0) * 0.055 * smoothstep(0.06, 0.20, tc) * smoothstep(0.98, 0.74, tc);
  float halfSpan = max(profile + teeth, 0.0);
  float blade = smoothstep(halfSpan + 0.04, max(halfSpan - 0.03, 0.0), s);
  return max(stalk, blade);
}

float evalBotanicalSprigAlpha(vec2 uv) {
  float stemX = 0.5 + 0.016 * sin(uv.y * 3.8);
  float stemHalfW = mix(0.016, 0.007, clamp(uv.y, 0.0, 1.0));
  float a = smoothstep(stemHalfW + 0.006, stemHalfW * 0.35, abs(uv.x - stemX))
          * step(0.02, uv.y) * step(uv.y, 0.80);

  a = max(a, evalOvateLeaflet(uv, vec2(stemX - 0.010, 0.16), vec2(-0.82, 0.57), 0.36, 0.115));
  a = max(a, evalOvateLeaflet(uv, vec2(stemX + 0.010, 0.18), vec2( 0.82, 0.57), 0.36, 0.115));
  a = max(a, evalOvateLeaflet(uv, vec2(stemX - 0.008, 0.39), vec2(-0.76, 0.65), 0.40, 0.125));
  a = max(a, evalOvateLeaflet(uv, vec2(stemX + 0.008, 0.41), vec2( 0.76, 0.65), 0.40, 0.125));
  a = max(a, evalOvateLeaflet(uv, vec2(stemX - 0.006, 0.61), vec2(-0.66, 0.75), 0.33, 0.105));
  a = max(a, evalOvateLeaflet(uv, vec2(stemX + 0.006, 0.63), vec2( 0.66, 0.75), 0.33, 0.105));
  a = max(a, evalOvateLeaflet(uv, vec2(stemX,         0.73), vec2( 0.02, 1.00), 0.25, 0.096));
  return clamp(a, 0.0, 1.0);
}

// ---------- Procedural Mathematical Noise & Micro-Surface Toolkit ----------
float hash21(vec2 p) {
  p = fract(p * vec2(127.1, 311.7));
  p += dot(p, p + 34.23);
  return fract(p.x * p.y);
}

float ign(vec2 fragCoord) {
  return fract(52.9829189 * fract(dot(fragCoord, vec2(0.06711056, 0.00583715))));
}

float noise2(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
    mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float fbm(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  mat2 rot = mat2(0.8, 0.6, -0.6, 0.8);
  for (int i = 0; i < 4; i++) {
    v += a * noise2(p);
    p = rot * p * 2.03 + vec2(13.7, 29.3);
    a *= 0.5;
  }
  return v;
}

float fbm5(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  mat2 rot = mat2(0.8, 0.6, -0.6, 0.8);
  for (int i = 0; i < 5; i++) {
    v += a * noise2(p);
    p = rot * p * 2.04 + vec2(13.7, 29.3);
    a *= 0.5;
  }
  return v;
}

/**
 * Physically scaled, distance-anti-aliased Morten Mikkelsen analytical normal perturbation.
 * Properly normalizes by |det| (m^2) so strength=1.0 corresponds to ~4mm true tactile relief,
 * with smooth pixel-footprint mip-fading and angular clamping to eliminate specular noise!
 */
vec3 perturbNormal(vec3 pos, vec3 N, float h, float strength) {
  vec3 dPosX = dFdx(pos);
  vec3 dPosY = dFdy(pos);
  float pixFootprint = sqrt(max(dot(dPosX, dPosX) + dot(dPosY, dPosY), 1e-8));
  float aaFade = 1.0 / (1.0 + pixFootprint * 55.0);
  float dHx = clamp(dFdx(h), -0.35, 0.35);
  float dHy = clamp(dFdy(h), -0.35, 0.35);
  vec3 r1 = cross(dPosY, N);
  vec3 r2 = cross(N, dPosX);
  float det = dot(dPosX, r1);
  if (abs(det) < 1e-8) return N;
  vec3 surfGrad = sign(det) * (dHx * r1 + dHy * r2);
  vec3 tangentPerturb = (surfGrad / max(abs(det), 1e-7)) * (strength * 0.0042 * aaFade);
  float pLen = length(tangentPerturb);
  if (pLen > 0.36) tangentPerturb *= (0.36 / pLen);
  return normalize(N - tangentPerturb);
}

vec3 applyPbrNormal(vec3 pos, vec3 N, vec3 mapRgb, vec2 uv, float strength) {
  vec3 dPosX = dFdx(pos);
  vec3 dPosY = dFdy(pos);
  vec2 dUvX = dFdx(uv);
  vec2 dUvY = dFdy(uv);
  float pixFoot = sqrt(max(dot(dPosX, dPosX) + dot(dPosY, dPosY), 1e-8));
  float aaFade = 1.0 / (1.0 + pixFoot * 35.0);
  vec3 dp2perp = cross(dPosY, N);
  vec3 dp1perp = cross(N, dPosX);
  vec3 T = dp2perp * dUvX.x + dp1perp * dUvY.x;
  vec3 B = dp2perp * dUvX.y + dp1perp * dUvY.y;
  float maxLen = max(dot(T, T), dot(B, B));
  if (maxLen < 1e-10) return N;
  float invMax = inversesqrt(maxLen);
  vec2 txy = (mapRgb.xy * 2.0 - 1.0) * (strength * aaFade);
  txy = clamp(txy, vec2(-0.45), vec2(0.45));
  return normalize(N + (T * txy.x + B * txy.y) * invMax);
}

/**
 * Dual-scale anti-tiling CC0 2K Poly Haven photogrammetry sampler:
 *  - Layer 0: Brick   | Layer 1: Plaster | Layer 2: Wood
 *  - Layer 3: Asphalt | Layer 4: Fabric (normal + roughness)
 * Normalizes diffuse around coarse mip luminance so Carolinas architectural vertex tints stay true
 * while mortar joints, aggregate stones, plaster pores, and oak wood grain pop with zero repetition.
 */
void samplePbrPhotogrammetry(
  int layer,
  vec2 uv,
  out vec3 detailMul,
  out vec3 mapNor,
  out float roughDelta,
  out float ready
) {
  detailMul = vec3(1.0);
  mapNor = vec3(0.5, 0.5, 1.0);
  roughDelta = 0.0;
  ready = 0.0;

  mat2 macroRot = mat2(0.8660254, -0.5, 0.5, 0.8660254);
  mat2 invMacroRot = mat2(0.8660254, 0.5, -0.5, 0.8660254);
  vec2 uvMacro = (macroRot * uv) * 0.37 + vec2(0.41, 0.73);
  float macroMix = smoothstep(0.26, 0.74, noise2(uv * 0.23 + float(layer) * 7.13)) * 0.42;
  float fLayer = float(layer);

  int bit = 1 << layer;
  if ((u_pbrDiffMask & bit) != 0) {
    vec3 d0 = texture(u_pbrDiffArray, vec3(uv, fLayer)).rgb;
    vec3 d1 = texture(u_pbrDiffArray, vec3(uvMacro, fLayer)).rgb;
    vec3 texRgb = mix(d0, d1, macroMix);
    vec3 texLin = pow(max(texRgb, vec3(0.0)), vec3(2.2));
    vec3 coarseLin = pow(max(textureLod(u_pbrDiffArray, vec3(uv, fLayer), 7.0).rgb, vec3(0.0)), vec3(2.2));
    float meanL = max(dot(coarseLin, vec3(0.333)), 0.12);
    vec3 normRef = mix(vec3(meanL), max(coarseLin, vec3(0.09)), 0.62);
    detailMul = mix(vec3(1.0), clamp(texLin / normRef, vec3(0.45), vec3(1.65)), 0.78);
  }

  if ((u_pbrNorMask & bit) != 0) {
    vec4 n0 = texture(u_pbrNorArray, vec3(uv, fLayer));
    vec4 n1 = texture(u_pbrNorArray, vec3(uvMacro, fLayer));
    vec2 t0 = n0.xy * 2.0 - 1.0;
    vec2 t1 = invMacroRot * (n1.xy * 2.0 - 1.0);
    vec2 tBlend = mix(t0, t1, macroMix);
    float tz = sqrt(max(1.0 - dot(tBlend, tBlend), 0.02));
    mapNor = vec3(tBlend * 0.5 + 0.5, tz);
    float rVal = mix(n0.a, n1.a, macroMix);
    roughDelta = (rVal - 0.706) * 0.46;
    ready = 1.0;
  }
}

// ---------- Dual-Lobe Clearcoat Cook-Torrance Microfacet PBR ----------
float distributionGGX(vec3 N, vec3 H, float rough) {
  float a = rough * rough;
  float a2 = a * a;
  float NdotH = max(dot(N, H), 0.0);
  float denom = NdotH * NdotH * (a2 - 1.0) + 1.0;
  return a2 / max(PI * denom * denom, 1e-5);
}

float geometrySchlickGGX(float NdotV, float rough) {
  float r = rough + 1.0;
  float k = (r * r) / 8.0;
  return NdotV / max(NdotV * (1.0 - k) + k, 1e-5);
}

float geometrySmith(vec3 N, vec3 V, vec3 L, float rough) {
  return geometrySchlickGGX(max(dot(N, V), 0.0), rough) *
         geometrySchlickGGX(max(dot(N, L), 0.0), rough);
}

vec3 fresnelSchlick(float cosTheta, vec3 F0) {
  return F0 + (1.0 - F0) * pow(clamp(1.0 - cosTheta, 0.0, 1.0), 5.0);
}

vec3 evalLight(
  vec3 N,
  vec3 V,
  vec3 L,
  vec3 radiance,
  vec3 albedo,
  float rough,
  float metal,
  float wrapAmt,
  float clearcoat,
  float sssAmt,
  float sheenOnly
) {
  float rawNdotL = dot(N, L);
  float NdotL = max(rawNdotL, 0.0);
  float diffTerm = wrapAmt > 0.0
    ? max((rawNdotL + wrapAmt) / (1.0 + wrapAmt), 0.0)
    : NdotL;

  vec3 H = normalize(V + L);
  float rClamped = max(rough, 0.045);

  // Story F6: cloth and hair carry a broad fabric/fiber SHEEN lobe only — the
  // sharp dielectric GGX mirror highlight (which reads as plastic and blows out
  // under a warm night lamp) is replaced by a wide roughness-anchored lobe.
  vec3 spec;
  vec3 kD;
  if (sheenOnly > 0.5) {
    float sheenSharp = mix(7.0, 20.0, clamp(rough, 0.0, 1.0));
    float sheen = pow(max(dot(N, H), 0.0), sheenSharp);
    spec = albedo * sheen * 0.14;
    kD = vec3(1.0 - metal);
  } else {
    vec3 F0 = mix(vec3(0.04), albedo, metal);
    float D = distributionGGX(N, H, rClamped);
    float G = geometrySmith(N, V, L, rClamped);
    vec3 F = fresnelSchlick(max(dot(H, V), 0.0), F0);
    spec = (D * G * F) / max(4.0 * max(dot(N, V), 0.001) * max(NdotL, 0.001), 0.001);
    kD = (vec3(1.0) - F) * (1.0 - metal);
  }

  // Subtle dual-lobe dielectric clearcoat (varnished hardwood, marble, glazed porcelain, lacquer)
  vec3 ccSpec = vec3(0.0);
  if (clearcoat > 0.01) {
    float ccD = distributionGGX(N, H, 0.09);
    float ccG = geometrySmith(N, V, L, 0.09);
    float ccF = 0.04 + 0.96 * pow(clamp(1.0 - max(dot(H, V), 0.0), 0.0, 1.0), 5.0);
    ccSpec = vec3((ccD * ccG * ccF) / max(4.0 * max(dot(N, V), 0.001) * max(NdotL, 0.001), 0.001)) * clearcoat;
  }

  // Biophysical RGB Wavelength-Dependent Subsurface Scattering (calibrated for linear PBR 1/PI diffuse scale)
  vec3 sss = vec3(0.0);
  if (sssAmt > 0.01) {
    float wrapR = exp(-pow((rawNdotL + 0.12) * 2.4, 2.0));
    float wrapG = exp(-pow((rawNdotL + 0.04) * 3.4, 2.0));
    float wrapB = exp(-pow((rawNdotL + 0.01) * 4.5, 2.0));
    vec3 dermalProfile = vec3(0.88 * wrapR, 0.36 * wrapG, 0.20 * wrapB);
    float backTrans = pow(clamp(dot(V, -L), 0.0, 1.0), 3.4) * 0.22;
    sss = (dermalProfile * 0.105 + vec3(0.85, 0.26, 0.14) * backTrans * 0.12) * albedo * sssAmt;
  }

  vec3 wrapTint = vec3(1.0);
  if (sssAmt > 0.01 && wrapAmt > 0.0) {
    float termBand = smoothstep(0.36, -0.14, rawNdotL) * smoothstep(-wrapAmt - 0.06, -0.02, rawNdotL);
    wrapTint = mix(vec3(1.0), vec3(1.14, 0.94, 0.86), termBand * clamp(sssAmt, 0.0, 1.0));
  }

  return ((kD * albedo * wrapTint / PI * diffTerm + sss) + (spec + ccSpec) * NdotL) * radiance;
}

// ---------- High-Resolution 2048px 16-Tap Vogel-Disk Rotated PCF Shadows ----------
float computeShadow(vec4 lightSpacePos, vec3 N, vec3 L) {
  vec3 proj = lightSpacePos.xyz / max(lightSpacePos.w, 1e-5);
  proj = proj * 0.5 + 0.5;
  if (proj.x < 0.015 || proj.x > 0.985 || proj.y < 0.015 || proj.y > 0.985 || proj.z > 0.996) {
    return 1.0;
  }
  float NdotL = max(dot(N, L), 0.0);
  float bias = max(0.0022 * (1.0 - NdotL), 0.00075);
  vec2 texel = vec2(u_shadowTexel > 0.0 ? u_shadowTexel : (1.0 / 2048.0));
  float rotAng = ign(gl_FragCoord.xy) * 6.2831853;
  float sA = sin(rotAng);
  float cA = cos(rotAng);
  mat2 rot = mat2(cA, -sA, sA, cA);

  float shadow = 0.0;
  const float goldenAngle = 2.39996323;
  const float filterR = 2.6;
  for (int i = 0; i < 16; i++) {
    float r = sqrt((float(i) + 0.5) / 16.0) * filterR;
    float theta = float(i) * goldenAngle;
    vec2 ofs = rot * (vec2(cos(theta), sin(theta)) * r) * texel;
    float d = texture(u_shadowMap, proj.xy + ofs).r;
    shadow += (proj.z - bias > d) ? 0.0 : 1.0;
  }
  return shadow / 16.0;
}

// ---------- Real RGBM Equirectangular HDRI + Analytical Multi-Bounce IBL Reflection ----------
vec3 evalEnvReflection(vec3 R, float rough) {
  float upT = clamp(R.y * 0.5 + 0.5, 0.0, 1.0);
  vec3 env = mix(u_hemiGround * 1.15, u_hemiSky * 1.35, upT);

  vec3 hdriRelit = vec3(0.0);
  if (u_hasEnvHdri > 0.5) {
    vec3 rDir = normalize(R);
    vec2 eqUv = vec2(atan(rDir.z, rDir.x) * (0.5 / PI) + 0.5, acos(clamp(rDir.y, -1.0, 1.0)) / PI);
    vec4 rgbm = textureLod(u_envHdri, eqUv, clamp(rough, 0.0, 1.0) * 7.0);
    vec3 hdriLin = min(rgbm.rgb * (rgbm.a * 8.0), vec3(1.35)) * (0.30 + 0.58 * u_daylight);
    float hdriLum = dot(hdriLin, vec3(0.2126, 0.7152, 0.0722));
    vec3 dayTint = mix(vec3(1.0, 1.0, 1.02), vec3(1.28, 0.74, 0.44), u_dusk * 0.80);
    vec3 dayHdri = mix(hdriLin * dayTint, vec3(hdriLum) * vec3(0.62, 0.68, 0.76), u_rain * 0.55);
    vec3 nightUrban = hdriLin * vec3(0.045, 0.075, 0.155)
                    + vec3(0.26, 0.17, 0.08) * u_nightLamps * smoothstep(0.0, -0.35, - abs(rDir.y));
    hdriRelit = mix(nightUrban, dayHdri, smoothstep(0.04, 0.60, u_daylight));
  }

  if (u_isOutdoor < 0.5) {
    // Back window sky portal reflection along -Z + real HDRI window bounce
    float winAlign = max(dot(R, normalize(vec3(0.0, 0.16, -1.0))), 0.0);
    float winGlow = pow(winAlign, mix(18.0, 3.0, rough));
    vec3 winCol = mix(vec3(0.18, 0.26, 0.44), vec3(0.75, 0.88, 1.0), u_daylight);
    winCol = mix(winCol, vec3(1.0, 0.65, 0.38), u_dusk * 0.7);
    if (u_hasEnvHdri > 0.5) {
      env = mix(env, hdriRelit * 0.38 + env * 0.55, 0.42);
      winCol = mix(winCol, hdriRelit * 1.15, 0.55);
    }
    env += winCol * winGlow * 0.65;
  } else {
    if (u_hasEnvHdri > 0.5) {
      env = mix(env, hdriRelit, 0.74);
    }
    // Outdoor golden-hour horizon glow + solar specular path + town skyline silhouette
    float horBand = exp(-abs(R.y) * mix(9.5, 3.2, rough));
    vec3 duskBandCol = mix(u_hemiSky * 1.25, vec3(1.18, 0.54, 0.24), u_dusk * 0.85);
    env += duskBandCol * horBand * (0.18 + 0.46 * u_dusk);

    vec3 sunDir = normalize(u_keyDir);
    float sunGlint = pow(max(dot(R, sunDir), 0.0), mix(110.0, 7.0, rough));
    env += u_keyColor * sunGlint * (0.32 + 0.68 * (1.0 - rough)) * smoothstep(0.04, 0.32, u_daylight);

    float rAz = atan(R.x, -R.z);
    float bldgCell = floor(rAz * 5.8);
    float bldgH = 0.05 + 0.17 * hash21(vec2(bldgCell, 4.7));
    float skylineMask = smoothstep(bldgH + mix(0.018, 0.095, rough), bldgH - 0.015, R.y)
                      * smoothstep(-0.22, -0.02, R.y);
    vec3 bldgShade = env * 0.28 + u_hemiGround * 0.22;
    if (u_nightLamps > 0.02) {
      vec2 winGrid = vec2(fract(rAz * 29.0), clamp((R.y + 0.02) / max(bldgH, 0.05), 0.0, 1.0) * 4.0);
      float wLit = step(0.62, hash21(floor(winGrid) + bldgCell * 13.0));
      float wPane = step(0.24, fract(winGrid.x)) * step(fract(winGrid.x), 0.76)
                  * step(0.22, fract(winGrid.y)) * step(fract(winGrid.y), 0.76);
      bldgShade += vec3(1.15, 0.76, 0.34) * wLit * wPane * u_nightLamps * (1.0 - rough * 0.75) * 0.55;
    }
    env = mix(env, bldgShade, skylineMask * (1.0 - rough * 0.60));
  }

  // Glossy specular highlights + anisotropic wet-pavement streetlamp & car-headlight streaks!
  float sharpness = mix(56.0, 4.0, rough * rough);
  vec2 rHoriz = normalize(vec2(R.x, R.z) + vec2(1e-5));
  for (int i = 0; i < 8; i++) {
    if (i >= u_lightCount) break;
    vec3 deltaL = u_lightPos[i].xyz - v_worldPos;
    float lDist = length(deltaL);
    vec3 toL = deltaL / max(lDist, 1e-4);
    float reflAtten = 1.0 / (1.0 + lDist * lDist * 0.028);
    float specSpot = pow(max(dot(R, toL), 0.0), sharpness);
    vec3 lRad = u_lightCol[i].rgb * u_lightCol[i].w;
    env += lRad * specSpot * (0.28 + 0.44 * (1.0 - rough)) * reflAtten;

    if (u_isOutdoor > 0.5 && u_wetness > 0.02) {
      vec2 lHoriz = normalize(vec2(toL.x, toL.z) + vec2(1e-5));
      float azAlign = max(dot(rHoriz, lHoriz), 0.0);
      float elStreak = exp(-abs(R.y - toL.y * 0.32) * mix(5.8, 1.8, rough));
      float wetStreak = pow(azAlign, mix(120.0, 14.0, rough)) * elStreak * reflAtten;
      env += lRad * wetStreak * u_wetness * (0.52 + 0.48 * (1.0 - rough));
    }
  }
  return env;
}

/**
 * True 3D Analytical Ray-Box Interior Mapping for Storefront & Upper Apartment Windows (MAT.SHOP_WINDOW).
 * Intersects -V in window-local tangent space against a virtual 1.0 x 1.0 x 0.85 room behind each pane,
 * rendering 5 interior planes, ceiling pendants, ground-floor shop counters/racks/neon or upper-story
 * Venetian blinds/drapes/framed art/floor lamp, topped with crisp exterior glass Fresnel reflections.
 */
vec3 interiorMapRoom(vec2 uv, vec3 V, vec3 N, vec3 baseTint, float emis) {
  vec3 worldUp = abs(N.y) > 0.92 ? vec3(0.0, 0.0, 1.0) : vec3(0.0, 1.0, 0.0);
  vec3 T = normalize(cross(worldUp, N));
  vec3 U = normalize(cross(N, T));

  vec3 rayW = normalize(-V);
  float rx = dot(rayW, T);
  float ry = dot(rayW, U);
  float rz = max(dot(rayW, -N), 0.10);

  const float roomD = 0.85;
  vec3 ro = vec3(clamp(uv.x, 0.002, 0.998), clamp(uv.y, 0.002, 0.998), 0.0);
  float tZ = roomD / rz;
  float tX = rx > 1e-4 ? (1.0 - ro.x) / rx : (rx < -1e-4 ? -ro.x / rx : 1e5);
  float tY = ry > 1e-4 ? (1.0 - ro.y) / ry : (ry < -1e-4 ? -ro.y / ry : 1e5);
  float tHit = min(tZ, min(tX, tY));
  vec3 hit = clamp(ro + vec3(rx, ry, rz) * tHit, vec3(0.0), vec3(1.0, 1.0, roomD));

  bool hitFloor = (tY <= tX && tY <= tZ && ry < 0.0);
  bool hitCeil  = (tY <= tX && tY <= tZ && ry > 0.0);
  bool hitSide  = (!hitFloor && !hitCeil && tX <= tZ);

  float winSeed = floor(v_worldPos.x * 0.75) + floor(v_worldPos.y * 0.65) * 17.0;
  float wRand = hash21(vec2(winSeed, floor(v_worldPos.z * 0.5 + 3.0)));
  float wRand2 = fract(wRand * 31.7 + 0.19);
  bool isGroundShop = v_worldPos.y < 2.4;
  bool isLitApt = !isGroundShop && (emis > 0.5);

  float night = 1.0 - smoothstep(0.08, 0.50, u_daylight);
  float roomLum = isGroundShop
    ? mix(0.55, 1.18, max(night, u_dusk * 0.85)) * max(emis, 0.52)
    : (isLitApt ? mix(0.45, 1.15, max(night, u_dusk * 0.80)) : mix(0.16, 0.035, night));

  vec3 warmGlowTint = isGroundShop
    ? mix(vec3(1.08, 0.80, 0.48), baseTint * 1.15 + vec3(0.45, 0.32, 0.18), 0.35)
    : (isLitApt ? mix(vec3(1.12, 0.78, 0.42), baseTint * 0.9 + vec3(0.40, 0.28, 0.14), 0.40) : vec3(0.22, 0.32, 0.52));

  vec3 roomSurf = vec3(0.02);
  if (hitFloor) {
    if (isGroundShop && wRand > 0.48) {
      float chk = mod(floor(hit.x * 6.0) + floor(hit.z * 6.0), 2.0);
      roomSurf = mix(vec3(0.07, 0.075, 0.085), vec3(0.52, 0.47, 0.38), chk);
    } else {
      float plank = fract(hit.x * 7.0);
      float seam = smoothstep(0.0, 0.06, plank) * smoothstep(0.0, 0.06, 1.0 - plank);
      float grain = 0.85 + 0.22 * noise2(hit.xz * vec2(18.0, 42.0));
      roomSurf = vec3(0.24, 0.14, 0.08) * grain * mix(0.45, 1.0, seam);
      if (!isGroundShop) {
        float rug = step(abs(hit.x - 0.5), 0.28) * step(abs(hit.z - 0.44), 0.22);
        vec3 rugCol = mix(vec3(0.36, 0.14, 0.12), vec3(0.14, 0.24, 0.32), wRand2);
        roomSurf = mix(roomSurf, rugCol, rug * 0.85);
      }
    }
    float pool = exp(-length(hit.xz - vec2(0.5, 0.42)) * 2.4);
    roomSurf *= roomLum * (0.45 + 0.85 * pool) * warmGlowTint;
  } else if (hitCeil) {
    vec2 cg = fract(hit.xz * vec2(3.0, 3.0));
    float coffer = smoothstep(0.0, 0.08, cg.x) * smoothstep(0.0, 0.08, 1.0 - cg.x)
                 * smoothstep(0.0, 0.08, cg.y) * smoothstep(0.0, 0.08, 1.0 - cg.y);
    roomSurf = vec3(0.26, 0.24, 0.22) * mix(0.55, 1.0, coffer) * roomLum * warmGlowTint * 0.65;
    if (isGroundShop) {
      float p1 = exp(-length(hit.xz - vec2(0.32, 0.40)) * 12.0);
      float p2 = exp(-length(hit.xz - vec2(0.68, 0.40)) * 12.0);
      roomSurf += vec3(1.65, 1.18, 0.62) * (p1 + p2) * roomLum;
    } else if (isLitApt) {
      float p0 = exp(-length(hit.xz - vec2(0.50, 0.42)) * 11.0);
      roomSurf += vec3(1.55, 1.08, 0.54) * p0 * roomLum;
    }
  } else {
    float wallU = hitSide ? (hit.z / roomD) : hit.x;
    vec3 wallTone = mix(vec3(0.32, 0.27, 0.23), vec3(0.24, 0.28, 0.31), wRand);
    float wainscot = smoothstep(0.30, 0.28, hit.y);
    wallTone = mix(wallTone, wallTone * 0.58, wainscot * 0.65);
    float ceilLight = exp(-length(vec2(wallU - 0.5, 1.0 - hit.y) * vec2(1.1, 1.35)) * 1.65);
    roomSurf = wallTone * roomLum * (0.42 + 0.88 * ceilLight) * warmGlowTint;

    if (isGroundShop) {
      // Warm-lit boutique shelves & stocked merchandise silhouettes on side and back walls
      for (int sh = 0; sh < 3; sh++) {
        float sy = 0.28 + float(sh) * 0.20;
        float ledge = smoothstep(0.018, 0.006, abs(hit.y - sy));
        roomSurf = mix(roomSurf, vec3(0.08, 0.05, 0.03) * roomLum, ledge * 0.85);
        float itemCell = floor(wallU * 8.0 + float(sh) * 5.0);
        float itemRnd = hash21(vec2(itemCell, winSeed + float(sh)));
        float itemH = 0.07 + 0.08 * itemRnd;
        float inItem = step(sy + 0.012, hit.y) * step(hit.y, sy + itemH)
                     * step(0.18, fract(wallU * 8.0)) * step(fract(wallU * 8.0), 0.82)
                     * step(0.28, itemRnd);
        vec3 merchCol = mix(vec3(0.42, 0.18, 0.12), vec3(0.16, 0.34, 0.28), fract(itemRnd * 7.3));
        roomSurf = mix(roomSurf, merchCol * roomLum * 0.72, inItem * 0.88);
        float stripGlow = exp(-max(sy - hit.y, 0.0) * 26.0) * step(hit.y, sy);
        roomSurf += vec3(0.52, 0.36, 0.16) * stripGlow * roomLum * 0.28;
      }
    } else {
      // Upper apartment: framed artwork on back wall + warm standing floor lamp when lit
      if (!hitSide) {
        vec2 artCenter = vec2(0.42 + 0.16 * (wRand2 - 0.5), 0.58);
        vec2 ad = abs(vec2(hit.x, hit.y) - artCenter);
        if (ad.x < 0.15 && ad.y < 0.13) {
          bool frameBorder = ad.x > 0.132 || ad.y > 0.112;
          bool matBoard = !frameBorder && (ad.x > 0.105 || ad.y > 0.088);
          vec3 artPix = mix(vec3(0.18, 0.34, 0.48), vec3(0.68, 0.34, 0.22), smoothstep(-0.08, 0.08, hit.y - artCenter.y + 0.03 * sin(hit.x * 18.0)));
          vec3 framed = frameBorder ? vec3(0.08, 0.055, 0.035) : (matBoard ? vec3(0.62, 0.58, 0.52) : artPix);
          roomSurf = framed * max(roomLum, 0.08) * mix(vec3(0.5, 0.6, 0.8), warmGlowTint, isLitApt ? 0.85 : 0.15);
        }
        float lampX = wRand2 > 0.5 ? 0.78 : 0.22;
        float stem = smoothstep(0.012, 0.004, abs(hit.x - lampX)) * step(0.05, hit.y) * step(hit.y, 0.62);
        float shade = step(abs(hit.x - lampX), mix(0.065, 0.038, clamp((hit.y - 0.58) / 0.12, 0.0, 1.0)))
                    * step(0.58, hit.y) * step(hit.y, 0.70);
        roomSurf = mix(roomSurf, vec3(0.14, 0.11, 0.07) * max(roomLum, 0.06), stem * 0.9);
        if (isLitApt) {
          float lampHalo = exp(-length(vec2(hit.x - lampX, hit.y - 0.64) * vec2(1.2, 1.0)) * 5.2);
          roomSurf += vec3(1.55, 1.02, 0.44) * (shade * 0.95 + lampHalo * 0.62);
        } else {
          roomSurf = mix(roomSurf, vec3(0.16, 0.17, 0.20) * 0.35, shade * 0.8);
        }
      }
    }
  }

  // Deep architectural corner & depth ambient occlusion inside the 3D box
  float cornerDist = min(min(hit.x, 1.0 - hit.x), min(hit.y, 1.0 - hit.y));
  float depthAo = (0.52 + 0.48 * smoothstep(0.0, 0.18, cornerDist)) * mix(1.0, 0.68, hit.z / roomD);
  vec3 interiorCol = roomSurf * depthAo;

  // Foreground 3D Parallax Plane 1 (z = 0.30): shop display counter OR apartment furniture silhouette
  float tMid = 0.30 / rz;
  if (tMid < tHit) {
    vec2 mUv = ro.xy + vec2(rx, ry) * tMid;
    if (isGroundShop) {
      if (mUv.x > 0.10 && mUv.x < 0.90 && mUv.y < 0.29) {
        float panel = smoothstep(0.02, 0.05, abs(fract(mUv.x * 3.0) - 0.5));
        vec3 counterCol = vec3(0.14, 0.085, 0.05) * (0.75 + 0.25 * panel) * roomLum * warmGlowTint;
        if (mUv.y > 0.265) counterCol = vec3(0.46, 0.42, 0.36) * roomLum;
        interiorCol = counterCol;
      } else if (mUv.x > 0.18 && mUv.x < 0.82 && mUv.y >= 0.29 && mUv.y < 0.37) {
        float dispCell = floor(mUv.x * 7.0);
        float dispR = hash21(vec2(dispCell, winSeed + 9.0));
        if (dispR > 0.42 && fract(mUv.x * 7.0) > 0.22 && fract(mUv.x * 7.0) < 0.78) {
          interiorCol = mix(vec3(0.38, 0.24, 0.14), vec3(0.55, 0.48, 0.38), dispR) * roomLum * 0.75;
        }
      }
    }
  }

  // Foreground 3D Parallax Plane 2 (z = 0.07): subtle shop neon sign OR apartment Venetian blinds / linen drapes
  float tNear = 0.07 / rz;
  if (tNear < tHit) {
    vec2 nUv = ro.xy + vec2(rx, ry) * tNear;
    if (isGroundShop) {
      vec2 sCenter = vec2(wRand > 0.5 ? 0.74 : 0.26, 0.72);
      vec2 sd = abs(nUv - sCenter);
      if (sd.x < 0.13 && sd.y < 0.055 && wRand > 0.22) {
        float border = smoothstep(0.012, 0.003, abs(max(sd.x - 0.11, sd.y - 0.038)));
        float glyph = step(sd.x, 0.085) * smoothstep(0.014, 0.004, abs(nUv.y - sCenter.y))
                    * step(0.25, fract(nUv.x * 26.0));
        vec3 neonHue = wRand2 > 0.5 ? vec3(1.55, 0.42, 0.28) : vec3(0.32, 1.25, 1.48);
        float neonOn = smoothstep(0.28, 0.65, emis) * (0.45 + 0.65 * max(night, u_dusk));
        interiorCol += neonHue * clamp(border + glyph, 0.0, 1.0) * neonOn * 0.85;
      }
    } else {
      if (wRand > 0.45) {
        // Half-drawn Venetian blinds with warm light leaking between horizontal slats
        float blindBot = 0.46 + 0.28 * wRand2;
        if (nUv.y > blindBot) {
          float slat = sin(nUv.y * 105.0) * 0.5 + 0.5;
          vec3 slatCol = mix(vec3(0.09, 0.10, 0.12), vec3(0.52, 0.48, 0.42), u_daylight * 0.75);
          if (isLitApt) slatCol += vec3(0.85, 0.56, 0.26) * pow(slat, 3.0) * 0.55;
          interiorCol = mix(interiorCol, slatCol, 0.86);
        }
      } else {
        // Draped linen curtains gathered along left & right window jambs
        float pleat = sin(nUv.x * 62.0 + sin(nUv.y * 5.0) * 0.8) * 0.5 + 0.5;
        float drapeW = 0.19 + 0.04 * sin(nUv.y * 3.8);
        if (nUv.x < drapeW || nUv.x > 1.0 - drapeW) {
          vec3 linen = mix(vec3(0.08, 0.09, 0.11), vec3(0.58, 0.54, 0.48), u_daylight * 0.75 + (isLitApt ? 0.35 : 0.0));
          interiorCol = linen * (0.72 + 0.28 * pleat);
        }
      }
    }
  }

  // Awning / recessed lintel shadow along upper window frame
  float lintelShad = smoothstep(0.99, 0.76, uv.y) * smoothstep(0.0, 0.04, uv.x) * smoothstep(0.0, 0.04, 1.0 - uv.x);
  interiorCol *= 0.46 + 0.54 * lintelShad;

  // Exterior plate-glass Fresnel reflection: sky gradient + across-street building silhouette + sun/lamp glint
  vec3 R = reflect(-V, N);
  vec3 reflEnv = evalEnvReflection(R, 0.05);
  float fres = 0.05 + 0.56 * pow(1.0 - max(dot(N, V), 0.0), 4.0);
  float glassSheen = smoothstep(0.32, 0.86, sin((uv.x * 1.35 - uv.y * 0.92) * 3.14159)) * 0.08 * u_daylight;
  float reflMix = clamp(fres * mix(0.45, 0.95, u_daylight) + glassSheen, 0.04, 0.68);
  return mix(interiorCol, reflEnv, reflMix) + reflEnv * fres * 0.18;
}

// ---------- High-Detail Multi-Layer 3D Parallax Outdoor Carolinas Window Portal ----------
vec3 evalWindowPortal(vec2 uv, vec3 V, vec3 N) {
  vec3 viewDir = normalize(-V);
  // Multi-depth parallax: far sky/mountains move less, mid street/house moves medium, foreground sill stays fixed!
  vec2 farUv = uv + vec2(viewDir.x, viewDir.y) * 0.07;
  vec2 pUv = uv + vec2(viewDir.x, viewDir.y) * 0.16;

  // Optical refraction warp from animated sliding raindrops when raining!
  float dropHighlight = 0.0;
  vec2 dropOffset = vec2(0.0);
  if (u_rain > 0.05) {
    vec2 dGrid = uv * vec2(18.0, 10.0);
    vec2 dCell = floor(dGrid);
    float dr = hash21(dCell);
    float dropY = fract(dGrid.y + u_time * (0.16 + dr * 0.24) + dr * 10.0) - 0.5;
    float dropX = fract(dGrid.x) - 0.5 + sin(dGrid.y * 4.5 + dr * 20.0) * 0.07;
    vec2 dv = vec2(dropX, dropY * 0.72);
    float dl = length(dv);
    float bead = smoothstep(0.17, 0.04, dl);
    dropOffset = dv * bead * 0.040 * u_rain;
    pUv += dv * bead * 0.045 * u_rain;
    farUv += dv * bead * 0.025 * u_rain;
    dropHighlight = smoothstep(0.12, 0.02, length(dv - vec2(-0.04, 0.04))) * bead * u_rain;
  }

  float night = 1.0 - smoothstep(0.08, 0.45, u_daylight);
  float dusk = u_dusk;

  // REAL-WORLD WINDOW PORTAL: project the actual street-level / neighborhood photograph outside this exact address!
  if (u_hasRealTex > 0.5) {
    // Sample monocular Depth-Anything-V2 alpha channel for true 2.5D window parallax!
    vec2 baseWinUv = clamp(uv * 0.86 + 0.07 + dropOffset, 0.01, 0.99);
    float depthA = texture(u_realTex, baseWinUv).a;
    float parallaxScale = mix(0.028, 0.095, depthA);
    vec2 rUv = clamp(baseWinUv + vec2(viewDir.x, -viewDir.y) * parallaxScale, 0.01, 0.99);
    vec3 raw = texture(u_realTex, rUv).rgb;
    vec3 lin = pow(max(raw, 0.0), vec3(2.2));
    float luma = dot(lin, vec3(0.2126, 0.7152, 0.0722));
    // Physical 24-hour outdoor relighting: crisp sunlit exposure by day, golden sunset at dusk, moonlit indigo + warm glows at night
    vec3 dayCol = lin * 1.18;
    vec3 duskCol = lin * vec3(1.22, 0.78, 0.52) + vec3(0.14, 0.06, 0.02) * smoothstep(0.45, 0.95, uv.y);
    vec3 nightCol = lin * vec3(0.045, 0.075, 0.175) + vec3(0.85, 0.58, 0.24) * smoothstep(0.42, 0.88, luma) * 0.65;
    vec3 col = mix(nightCol, mix(dayCol, duskCol, dusk * 0.80), smoothstep(0.06, 0.55, u_daylight));
    if (u_rain > 0.05) {
      col = mix(col, vec3(luma) * vec3(0.55, 0.64, 0.76), u_rain * 0.45);
      vec2 rRain = uv * vec2(22.0, 10.0);
      rRain.x += rRain.y * 0.22;
      rRain.y += u_time * 4.8;
      float streak = smoothstep(0.92, 0.99, noise2(rRain * vec2(3.8, 0.45)));
      col += vec3(0.45, 0.64, 0.86) * streak * 0.34 * u_rain;
      col += vec3(0.85, 0.94, 1.0) * dropHighlight * 0.45;
    }
    // Subtle window frame recess shadow + glass Fresnel reflection sheen
    float frameVig = smoothstep(0.0, 0.05, uv.x) * smoothstep(0.0, 0.05, 1.0 - uv.x)
                   * smoothstep(0.0, 0.05, uv.y) * smoothstep(0.0, 0.06, 1.0 - uv.y);
    col *= 0.78 + 0.22 * frameVig;
    float fres = pow(1.0 - max(dot(N, V), 0.0), 3.0);
    float diagSheen = smoothstep(0.38, 0.78, sin((uv.x * 1.4 - uv.y * 0.9) * 3.14)) * 0.055;
    col += vec3(0.65, 0.76, 0.92) * (fres * 0.14 + diagSheen);
    return col;
  }

  float horizon = 0.34;

  vec3 skyTop = mix(vec3(0.022, 0.040, 0.095), vec3(0.10, 0.34, 0.72), u_daylight);
  vec3 skyBot = mix(vec3(0.062, 0.100, 0.195), vec3(0.46, 0.72, 0.92), u_daylight);
  skyTop = mix(skyTop, vec3(0.16, 0.17, 0.38), dusk * 0.75);
  skyBot = mix(skyBot, vec3(0.95, 0.45, 0.25), dusk * 0.88);
  skyTop = mix(skyTop, vec3(0.16, 0.21, 0.27), u_rain * 0.65 * u_daylight);
  skyBot = mix(skyBot, vec3(0.32, 0.39, 0.46), u_rain * 0.65 * u_daylight);

  vec3 col;
  if (farUv.y > horizon) {
    float t = clamp((farUv.y - horizon) / (1.0 - horizon), 0.0, 1.0);
    col = mix(skyBot, skyTop, pow(t, 0.68));

    // Detailed multi-octave drifting cumulus clouds with bright sunlit crown & cool shadow base
    float cl1 = fbm5(vec2(farUv.x * 3.8 + u_time * 0.020, farUv.y * 5.0));
    float cl2 = fbm(vec2(farUv.x * 8.0 - u_time * 0.011, farUv.y * 8.5) + cl1 * 0.45);
    float clMask = smoothstep(0.47, 0.75, cl1 * 0.72 + cl2 * 0.28) * smoothstep(horizon, horizon + 0.16, farUv.y);
    vec3 clBase = mix(vec3(0.14, 0.19, 0.30), vec3(0.76, 0.82, 0.89), u_daylight);
    vec3 clCrown = mix(vec3(0.22, 0.28, 0.42), vec3(0.99, 0.97, 0.92), u_daylight);
    vec3 clTint = mix(clBase, clCrown, smoothstep(0.45, 0.78, cl1));
    clTint = mix(clTint, vec3(1.0, 0.66, 0.42), dusk * 0.75);
    col = mix(col, clTint, clMask * 0.58);

    if (night > 0.1) {
      // Two-layer crisp starfield
      for (int sl = 0; sl < 2; sl++) {
        vec2 scScale = sl == 0 ? vec2(58.0, 36.0) : vec2(104.0, 64.0);
        vec2 sc = floor(farUv * scScale);
        vec2 sf = fract(farUv * scScale) - 0.5;
        float r = hash21(sc + float(sl) * 19.0);
        if (r > (sl == 0 ? 0.952 : 0.968)) {
          float tw = 0.55 + 0.45 * sin(u_time * (2.0 + r * 2.5) + r * 55.0);
          vec3 stC = mix(vec3(0.84, 0.92, 1.0), vec3(1.0, 0.92, 0.76), fract(r * 23.0));
          col += stC * smoothstep(0.18, 0.02, length(sf)) * tw * night * (sl == 0 ? 1.25 : 0.75);
        }
      }
      // Detailed Cratered Moon + Atmospheric Halo
      vec2 moonPos = vec2(0.72, 0.79);
      vec2 mDelta = (farUv - moonPos) * vec2(1.6, 1.0);
      float md = length(mDelta);
      col += vec3(0.48, 0.66, 0.95) * exp(-md * 6.8) * 0.52 * night;
      if (md < 0.08) {
        float mDisc = smoothstep(0.072, 0.056, md);
        float crater = 0.78 + 0.22 * fbm(mDelta * 45.0 + 2.3);
        col = mix(col, vec3(1.38, 1.44, 1.60) * crater, mDisc * night);
      }
    } else {
      float sunT = clamp((u_minOfDay - 360.0) / 780.0, 0.0, 1.0);
      vec2 sunPos = vec2(0.24 + sunT * 0.62, horizon + 0.22 + sin(PI * sunT) * 0.38);
      float sd = length((farUv - sunPos) * vec2(1.6, 1.0));
      vec3 sc = mix(vec3(1.0, 0.95, 0.80), vec3(1.0, 0.58, 0.28), dusk);
      col += sc * exp(-sd * 6.5) * 0.55 * (1.0 - u_rain * 0.7);
      col += sc * 1.65 * smoothstep(0.062, 0.044, sd) * (1.0 - u_rain * 0.8);
    }
  } else {
    // Rich Sunlit / Moonlit Carolinas Neighborhood Lawn, Sidewalk & Curbed Street
    float gt = clamp(pUv.y / horizon, 0.0, 1.0);
    float lawnTex = 0.84 + 0.28 * fbm(pUv * vec2(26.0, 48.0));
    vec3 gNear = mix(vec3(0.014, 0.028, 0.022), vec3(0.11, 0.26, 0.12), u_daylight);
    vec3 gFar  = mix(vec3(0.026, 0.046, 0.036), vec3(0.19, 0.36, 0.18), u_daylight);
    col = mix(gNear, gFar, gt) * lawnTex;
    // Paved neighborhood road & concrete sidewalk edge
    float roadBand = smoothstep(0.036, 0.0, abs(pUv.y - 0.13));
    col = mix(col, mix(vec3(0.035, 0.042, 0.054), vec3(0.24, 0.26, 0.29), u_daylight), roadBand * 0.75);
  }

  // Two Atmospheric Blue Ridge / Piedmont Horizon Mountain Ridges
  float rAmp = u_region < 0.5 ? 0.13 : u_region < 1.5 ? 0.028 : 0.065;
  float farRidge = horizon + 0.055 + rAmp * (0.48 + 0.34 * sin(farUv.x * 4.6 + 0.6) + 0.18 * fbm(vec2(farUv.x * 5.5, 1.2)));
  if (farUv.y < farRidge && farUv.y > horizon - 0.01) {
    vec3 rCol = mix(vec3(0.040, 0.064, 0.115), vec3(0.28, 0.42, 0.58), u_daylight);
    col = mix(col, rCol, smoothstep(farRidge, farRidge - 0.012, farUv.y) * 0.88);
  }
  float midRidge = horizon + 0.032 + rAmp * 0.58 * (0.45 + 0.38 * cos(farUv.x * 6.8 + 1.9) + 0.17 * fbm(vec2(farUv.x * 8.0, 3.1)));
  if (farUv.y < midRidge && farUv.y > horizon - 0.01) {
    vec3 mrCol = mix(vec3(0.028, 0.048, 0.072), vec3(0.16, 0.30, 0.34), u_daylight);
    col = mix(col, mrCol, smoothstep(midRidge, midRidge - 0.010, farUv.y) * 0.92);
  }

  // Detailed Layered Carolinas Oak & Pine Tree Line with Sunlit Crown Shading
  float treeH = horizon + 0.048 + 0.062 * abs(sin(pUv.x * 8.5 + 0.5)) + 0.038 * fbm(vec2(pUv.x * 16.0, 2.7));
  if (pUv.y < treeH && pUv.y > horizon - 0.02) {
    float crownTex = 0.68 + 0.48 * fbm(pUv * 32.0);
    float topLit = smoothstep(horizon, treeH, pUv.y);
    vec3 tDeep = mix(vec3(0.016, 0.032, 0.026), vec3(0.07, 0.19, 0.10), u_daylight);
    vec3 tSun  = mix(vec3(0.024, 0.048, 0.040), vec3(0.18, 0.36, 0.17), u_daylight);
    vec3 tCol = mix(tDeep, tSun, topLit * 0.72) * crownTex;
    col = mix(col, tCol, smoothstep(treeH, treeH - 0.014, pUv.y));
  }

  // Detailed Neighborhood Carolinas Craftsman Home (Warm Clapboard, Slate Roof, Shutters, Chimney, Porch!)
  vec2 hUv = pUv - vec2(0.64, horizon);
  bool inWall = abs(hUv.x) < 0.165 && hUv.y > -0.01 && hUv.y < 0.185;
  bool inRoof = abs(hUv.x) < 0.198 && hUv.y >= 0.178 && hUv.y < (0.318 - abs(hUv.x) * 0.68);
  bool inChimney = hUv.x > 0.08 && hUv.x < 0.125 && hUv.y >= 0.22 && hUv.y < 0.328;
  if (inChimney && !inRoof) {
    col = mix(vec3(0.11, 0.06, 0.05), vec3(0.46, 0.22, 0.16), u_daylight);
  }
  if (inWall || inRoof) {
    float clapboard = 0.86 + 0.14 * sin(hUv.y * 290.0);
    float shingles = 0.82 + 0.18 * noise2(hUv * vec2(80.0, 120.0));
    float eavesShadow = smoothstep(0.184, 0.155, hUv.y);
    vec3 wallBase = mix(vec3(0.095, 0.110, 0.135), vec3(0.56, 0.53, 0.46), u_daylight) * clapboard * (0.72 + 0.28 * eavesShadow);
    vec3 roofBase = mix(vec3(0.042, 0.052, 0.072), vec3(0.18, 0.20, 0.24), u_daylight) * shingles;
    col = inRoof ? roofBase : wallBase;
    // Crisp white craftsman porch cornice & trim line
    if (abs(hUv.y - 0.180) < 0.008) col = mix(vec3(0.18, 0.20, 0.24), vec3(0.84, 0.83, 0.80), u_daylight);
    if (inWall) {
      float lit = max(night, dusk * 0.85);
      // Dark green wooden shutters flanking each window
      bool shL = abs(abs(hUv.x + 0.082) - 0.044) < 0.011 && hUv.y > 0.064 && hUv.y < 0.146;
      bool shR = abs(abs(hUv.x - 0.082) - 0.044) < 0.011 && hUv.y > 0.064 && hUv.y < 0.146;
      if (shL || shR) col = mix(vec3(0.03, 0.05, 0.04), vec3(0.11, 0.22, 0.17), u_daylight);
      bool wL = abs(hUv.x + 0.082) < 0.033 && hUv.y > 0.065 && hUv.y < 0.145;
      bool wR = abs(hUv.x - 0.082) < 0.033 && hUv.y > 0.065 && hUv.y < 0.145;
      bool door = abs(hUv.x) < 0.024 && hUv.y > 0.0 && hUv.y < 0.095;
      if (wL || wR) {
        vec2 wl = vec2(fract((hUv.x + 0.082) * 14.7), (hUv.y - 0.065) / 0.08);
        vec3 winInterior = mix(vec3(0.10, 0.17, 0.24), vec3(1.55, 1.12, 0.56) * (0.75 + 0.25 * (1.0 - wl.y)), lit);
        float mull = step(abs(hUv.y - 0.105), 0.004) + step(min(abs(hUv.x + 0.082), abs(hUv.x - 0.082)), 0.003);
        col = mix(winInterior, vec3(0.78, 0.78, 0.76) * mix(0.25, 1.0, u_daylight), clamp(mull, 0.0, 0.85));
      } else if (door) {
        col = mix(vec3(0.06, 0.05, 0.05), vec3(0.32, 0.16, 0.12), u_daylight) + vec3(0.55, 0.36, 0.14) * lit * smoothstep(0.0, 0.09, hUv.y);
      }
    }
  }

  // Vintage Neighborhood Streetlamp on Far Left (offset from sun arc; lights up at dusk/night!)
  vec2 lampHead = vec2(0.14, horizon + 0.22);
  if (abs(pUv.x - lampHead.x) < 0.006 && pUv.y < lampHead.y) {
    col = mix(vec3(0.06, 0.075, 0.09), vec3(0.16, 0.18, 0.21), u_daylight);
  }
  if (night > 0.1 || dusk > 0.25) {
    float lampStr = max(night, dusk * 0.75);
    float ld = length((pUv - lampHead) * vec2(1.5, 1.0));
    col += vec3(1.28, 0.88, 0.42) * exp(-ld * 9.0) * 0.78 * lampStr;
    col += vec3(2.0, 1.72, 1.15) * smoothstep(0.026, 0.012, ld) * lampStr;
    float lawnPool = exp(-length((pUv - vec2(0.14, 0.15)) * vec2(2.8, 7.5)) * 2.2) * step(pUv.y, horizon);
    col += vec3(0.32, 0.22, 0.09) * lawnPool * lampStr;
  } else {
    float ld = length((pUv - lampHead) * vec2(1.5, 1.0));
    col = mix(col, vec3(0.84, 0.88, 0.92), smoothstep(0.022, 0.014, ld) * 0.85);
  }

  // Slanted outdoor rain streaks + crisp droplet specular catchlights
  if (u_rain > 0.05) {
    vec2 rUv = uv * vec2(22.0, 10.0);
    rUv.x += rUv.y * 0.22;
    rUv.y += u_time * 4.8;
    float streak = smoothstep(0.92, 0.99, noise2(rUv * vec2(3.8, 0.45)));
    col += vec3(0.45, 0.64, 0.86) * streak * 0.34 * u_rain;
    col += vec3(0.85, 0.94, 1.0) * dropHighlight * 0.45;
  }

  // Architectural windowpane glass reflection sheen
  float fres = pow(1.0 - max(dot(N, V), 0.0), 3.0);
  float diagSheen = smoothstep(0.38, 0.78, sin((uv.x * 1.4 - uv.y * 0.9) * 3.14)) * 0.065;
  col += vec3(0.65, 0.76, 0.92) * (fres * 0.16 + diagSheen);

  return col;
}

// ---------- Procedural Gothic Rose Stained Glass ----------
vec3 evalStainedGlass(vec2 uv) {
  vec2 p = uv * 2.0 - 1.0;
  float r = length(p);
  float a = atan(p.y, p.x);
  float petals = 12.0;
  float sector = abs(fract(a / (2.0 * PI) * petals) - 0.5) * 2.0;

  float lead = smoothstep(0.055, 0.018, abs(r - 0.34))
             + smoothstep(0.055, 0.018, abs(r - 0.68))
             + smoothstep(0.065, 0.018, abs(r - 0.95))
             + smoothstep(0.085, 0.018, sector * max(r, 0.18));

  float ringIdx = floor(r * 3.0);
  float petIdx = floor((a + PI) / (2.0 * PI) * petals);
  float h = fract(petIdx * 0.27 + ringIdx * 0.39);
  vec3 jewel;
  if (h < 0.25) jewel = vec3(0.95, 0.18, 0.20);
  else if (h < 0.50) jewel = vec3(0.16, 0.45, 0.98);
  else if (h < 0.75) jewel = vec3(0.98, 0.76, 0.16);
  else jewel = vec3(0.18, 0.80, 0.44);

  float glassTex = 0.78 + 0.34 * fbm5(p * 14.0);
  float glow = mix(0.68, 1.85, u_daylight);
  vec3 col = jewel * glassTex * glow;
  col = mix(col, vec3(0.035, 0.04, 0.055), clamp(lead, 0.0, 1.0));
  return col;
}

// ---------- Procedural Live Wall Clock Dial ----------
vec3 evalWallClock(vec2 uv) {
  vec2 p = uv * 2.0 - 1.0;
  float r = length(p);
  vec3 col = vec3(0.93, 0.90, 0.84);
  col *= 0.92 + 0.08 * smoothstep(1.0, 0.15, r);
  // Inner decorative hairline ring
  col = mix(col, vec3(0.52, 0.46, 0.38), smoothstep(0.016, 0.005, abs(r - 0.70)) * 0.55);
  // 12 crisp hour numerals/ticks + 60 subtle minute ticks
  float a = atan(p.y, p.x);
  float hTick = abs(fract((a + PI) / (2.0 * PI) * 12.0 + 0.5) - 0.5) * (2.0 * PI / 12.0);
  float mTick = abs(fract((a + PI) / (2.0 * PI) * 60.0 + 0.5) - 0.5) * (2.0 * PI / 60.0);
  if (r > 0.72 && r < 0.90 && hTick * r < 0.026) col = vec3(0.14, 0.12, 0.10);
  else if (r > 0.82 && r < 0.90 && mTick * r < 0.010) col = vec3(0.35, 0.32, 0.28);

  float minAng = mod(u_minOfDay, 60.0) / 60.0 * 2.0 * PI;
  float hrAng  = mod(u_minOfDay, 720.0) / 720.0 * 2.0 * PI;
  vec2 mDir = vec2(sin(minAng), cos(minAng));
  vec2 hDir = vec2(sin(hrAng), cos(hrAng));
  float mDist = length(p - mDir * clamp(dot(p, mDir), -0.10, 0.68));
  float hDist = length(p - hDir * clamp(dot(p, hDir), -0.08, 0.46));
  if (mDist < 0.032 || hDist < 0.048) col = vec3(0.10, 0.09, 0.08);
  if (r < 0.080) col = vec3(0.78, 0.60, 0.24);
  return col;
}

// ---------- Procedural Modernist Gallery Art Canvas ----------
vec3 evalArtCanvas(vec2 uv, float seed) {
  float s = fract(seed * 0.371 + 0.13);
  vec2 p = uv * 2.0 - 1.0;
  float weave = 0.93 + 0.07 * sin(uv.x * 210.0) * sin(uv.y * 210.0);
  vec3 bg = mix(vec3(0.93, 0.89, 0.82), vec3(0.12, 0.15, 0.22), step(0.55, s));
  vec3 c1 = mix(vec3(0.84, 0.26, 0.20), vec3(0.18, 0.48, 0.78), fract(s * 3.1));
  vec3 c2 = mix(vec3(0.92, 0.72, 0.20), vec3(0.70, 0.42, 0.86), fract(s * 5.7));
  vec3 c3 = vec3(0.14, 0.20, 0.26);

  vec3 col = bg;
  float d1 = length(p - vec2(sin(seed * 2.1) * 0.35, cos(seed * 1.7) * 0.28));
  col = mix(col, c1, smoothstep(0.46, 0.445, d1));
  float d2 = length(p - vec2(-sin(seed * 3.3) * 0.32, -0.18));
  col = mix(col, c2, smoothstep(0.32, 0.305, d2));
  float ring = abs(length(p - vec2(0.15, 0.1)) - 0.52);
  col = mix(col, c2 * 0.85, smoothstep(0.035, 0.02, ring) * 0.75);
  float bar = abs((p.x * 0.75 + p.y * 0.65) - (s - 0.5) * 0.5);
  col = mix(col, c3, smoothstep(0.085, 0.072, bar) * 0.88);
  col *= (0.88 + 0.16 * fbm5(uv * 9.0 + seed)) * weave;
  return col;
}

// ---------- Ornate Woven Persian / Craftsman Medallion Rug ----------
void evalWovenRug(vec2 uv, vec3 baseCol, out vec3 outAlbedo, out float outHeight) {
  vec2 p = (uv - 0.5) * 2.0;
  float r = length(p);
  float a = atan(p.y, p.x);

  vec3 cream = pow(vec3(0.84, 0.76, 0.62), vec3(2.2));
  vec3 accent = pow(mix(vec3(0.56, 0.22, 0.18), vec3(0.22, 0.36, 0.48), fract(baseCol.r * 19.3)), vec3(2.2));
  vec3 gold = pow(vec3(0.78, 0.62, 0.34), vec3(2.2));

  vec3 col = baseCol;
  // Concentric woven border rings
  float b1 = smoothstep(0.025, 0.008, abs(r - 0.88));
  float b2 = smoothstep(0.020, 0.006, abs(r - 0.76));
  float b3 = smoothstep(0.022, 0.006, abs(r - 0.46));
  // Geometric diamond band between r=0.76 and r=0.88
  float motifBand = step(0.77, r) * step(r, 0.87);
  float diamonds = abs(fract(a / (2.0 * PI) * 24.0) - 0.5) * 2.0;
  float dShape = smoothstep(0.45, 0.35, diamonds + abs((r - 0.82) * 16.0));
  // Center 8-petal medallion
  float petal = 0.26 + 0.07 * cos(a * 8.0);
  float medMask = smoothstep(petal + 0.02, petal - 0.015, r);
  float innerStar = smoothstep(0.13, 0.10, r + 0.03 * cos(a * 8.0 + 0.4));

  col = mix(col, accent, motifBand * 0.55);
  col = mix(col, gold, motifBand * dShape * 0.85);
  col = mix(col, cream, clamp(b1 + b2 + b3, 0.0, 1.0) * 0.78);
  col = mix(col, accent * 1.12, medMask * 0.85);
  col = mix(col, cream, innerStar * 0.85);

  // Fine knotted wool warp & weft pile relief
  float knots = sin(uv.x * 240.0) * sin(uv.y * 240.0) * 0.5 + 0.5;
  float macroTuft = fbm(uv * 28.0);
  outAlbedo = col * (0.86 + 0.18 * macroTuft) * (0.94 + 0.09 * knots);
  outHeight = knots * 0.35 + macroTuft * 0.5 + (b1 + b2) * 0.25;
}

void main() {
  int matId = int(floor(v_params.x + 0.5));
  // True Physically-Based Linear Workflow: decode sRGB vertex color -> linear light space!
  vec3 albedo = pow(max(v_color, vec3(0.0)), vec3(2.2));
  float rough = v_params.y;
  float metal = v_params.z;
  float emis = v_params.w;
  float wrapAmt = 0.0;
  float clearcoat = 0.0;
  float sssAmt = 0.0;
  float sheenOnly = 0.0; // story F6: cloth/hair use a sheen-only lobe (no mirror highlight)

  vec3 N = normalize(v_norm);
  if (!gl_FrontFacing) N = -N;
  vec3 V = normalize(u_camPos - v_worldPos);

  // ---------- Pure Mathematical + Real 2K CC0 Photogrammetry Material Synthesis ----------
  vec3 pbrDetail;
  vec3 pbrNor;
  float pbrRoughDelta;
  float pbrReady;

  if (matId == 1) {
    // Varnished Oak Floorboards: deep V-groove bevels, end-joints, cathedral grain + Layer 2 Wood photogrammetry!
    vec2 wuv = v_worldPos.xz * vec2(1.45, 3.85);
    float plankIdx = floor(wuv.y);
    float stagger = fract(sin(plankIdx * 78.233) * 43758.5453);
    vec2 pLocal = vec2(fract(wuv.x * 0.34 + stagger), fract(wuv.y));
    float seamX = smoothstep(0.0, 0.016, pLocal.x) * smoothstep(0.0, 0.016, 1.0 - pLocal.x);
    float seamY = smoothstep(0.0, 0.052, pLocal.y) * smoothstep(0.0, 0.052, 1.0 - pLocal.y);
    float seam = seamX * seamY;
    float plankSeed = fract(sin(plankIdx * 19.7 + floor(wuv.x * 0.34 + stagger) * 7.1) * 913.7);
    float warp = fbm5(wuv * vec2(1.8, 7.5) + plankSeed * 11.0);
    float grain = sin(wuv.y * 30.0 + warp * 8.5) * 0.5 + 0.5;
    float pores = noise2(wuv * vec2(45.0, 140.0));
    float tone = 0.80 + 0.32 * plankSeed;
    albedo *= tone * (0.78 + 0.26 * grain) * (0.94 + 0.08 * pores) * mix(0.36, 1.0, seam);
    rough = clamp(rough + (1.0 - grain) * 0.14 + (1.0 - seam) * 0.42, 0.16, 0.92);
    clearcoat = 0.48 * seam;
    float bumpH = seam * 0.65 + grain * 0.22 + pores * 0.08;
    N = perturbNormal(v_worldPos, N, bumpH, 0.28);
    vec2 woodPbrUv = v_worldPos.xz * 0.85;
    samplePbrPhotogrammetry(2, woodPbrUv, pbrDetail, pbrNor, pbrRoughDelta, pbrReady);
    albedo *= mix(vec3(1.0), pbrDetail, 0.72);
    rough = clamp(rough + pbrRoughDelta * 0.65, 0.14, 0.92);
    if (pbrReady > 0.5) {
      N = applyPbrNormal(v_worldPos, N, pbrNor, woodPbrUv, 0.28);
    }
  } else if (matId == 2) {
    if (rough > 0.81) {
      // Botanical Tree Trunk & Limb Bark: Layer 6 Bark Photogrammetry + Deep Furrowed Relief!
      vec2 barkUv = vec2((v_worldPos.x + v_worldPos.z) * 1.45 + v_uv.x * 1.35, v_worldPos.y * 1.18);
      float furrow = fbm5(barkUv * vec2(3.6, 1.4));
      float fissure = smoothstep(0.28, 0.72, sin(barkUv.x * 18.0 + furrow * 5.2) * 0.5 + 0.5);
      float lichen = u_isOutdoor > 0.5 ? smoothstep(0.62, 0.86, fbm(barkUv * 2.8 + 4.1)) * smoothstep(1.8, 0.15, v_worldPos.y) : 0.0;
      albedo *= (0.72 + 0.36 * fissure) * (0.88 + 0.18 * furrow);
      albedo = mix(albedo, mix(albedo, vec3(0.16, 0.24, 0.13), 0.55), lichen * 0.65);
      clearcoat = 0.0;
      N = perturbNormal(v_worldPos, N, fissure * 0.62 + furrow * 0.34, 0.36);
      vec2 barkPbrUv = barkUv * 0.55;
      samplePbrPhotogrammetry(6, barkPbrUv, pbrDetail, pbrNor, pbrRoughDelta, pbrReady);
      albedo *= pbrDetail;
      rough = clamp(rough + pbrRoughDelta * 0.55, 0.76, 0.98);
      if (pbrReady > 0.5) {
        N = applyPbrNormal(v_worldPos, N, pbrNor, barkPbrUv, 0.42);
      }
      if (u_isOutdoor > 0.5 && u_wetness > 0.005) {
        albedo *= mix(1.0, 0.66, u_wetness);
        rough = mix(rough, 0.42, u_wetness * 0.65);
      }
    } else {
      // Hand-Rubbed Walnut / Mahogany Furniture Wood with Layer 2 Wood photogrammetry + satin lacquer!
      vec2 wuv = v_uv * vec2(4.0, 13.0) + v_worldPos.xz * 1.8 + v_worldPos.xy * 0.6;
      float w = fbm(wuv * 1.9);
      float g = sin(wuv.y * 5.2 + w * 6.5) * 0.5 + 0.5;
      float pore = noise2(wuv * vec2(18.0, 65.0));
      albedo *= (0.78 + 0.28 * g) * (0.94 + 0.08 * pore);
      rough = clamp(rough - 0.12 * g, 0.12, 0.68);
      clearcoat = 0.52;
      N = perturbNormal(v_worldPos, N, g * 0.28 + pore * 0.12, 0.18);
      vec2 furnPbrUv = wuv * 0.18;
      samplePbrPhotogrammetry(2, furnPbrUv, pbrDetail, pbrNor, pbrRoughDelta, pbrReady);
      albedo *= mix(vec3(1.0), pbrDetail, 0.68);
      rough = clamp(rough + pbrRoughDelta * 0.55, 0.10, 0.72);
      if (pbrReady > 0.5) {
        N = applyPbrNormal(v_worldPos, N, pbrNor, furnPbrUv, 0.20);
      }
    }
  } else if (matId == 3) {
    if (u_isOutdoor > 0.5 && abs(N.y) > 0.75) {
      // Outdoor Brushed Concrete Sidewalk Pavers: Layer 5 Concrete Photogrammetry + 1.2m Expansion-Joint Grid!
      vec2 suv = v_worldPos.xz;
      vec2 slabCell = floor(suv / 1.2);
      vec2 slabF = fract(suv / 1.2);
      float jWarp = (noise2(suv * 6.5) - 0.5) * 0.006;
      float jx = smoothstep(0.0, 0.018, slabF.x + jWarp) * smoothstep(0.0, 0.018, 1.0 - slabF.x - jWarp);
      float jz = smoothstep(0.0, 0.018, slabF.y + jWarp) * smoothstep(0.0, 0.018, 1.0 - slabF.y - jWarp);
      float slabMask = jx * jz;
      float bevelEdge = smoothstep(0.0, 0.055, min(min(slabF.x, 1.0 - slabF.x), min(slabF.y, 1.0 - slabF.y)));
      float slabRnd = hash21(slabCell);
      float grit = noise2(suv * 38.0);
      float mossPatch = smoothstep(0.42, 0.82, fbm(suv * 1.8 + 2.3));
      vec3 jointDirt = mix(vec3(0.14, 0.13, 0.12), vec3(0.13, 0.21, 0.11), mossPatch * 0.72);
      vec3 slabTone = albedo * (0.94 + 0.11 * slabRnd) * (0.93 + 0.10 * grit) * (0.93 + 0.07 * bevelEdge);
      albedo = mix(jointDirt, slabTone, slabMask);
      rough = mix(0.95, clamp(rough + (1.0 - bevelEdge) * 0.08, 0.46, 0.92), slabMask);
      N = perturbNormal(v_worldPos, N, slabMask * (0.68 + 0.20 * bevelEdge) + grit * 0.14, 0.28);

      vec2 concUv = suv * 0.72;
      samplePbrPhotogrammetry(5, concUv, pbrDetail, pbrNor, pbrRoughDelta, pbrReady);
      albedo *= mix(vec3(1.0), pbrDetail, 0.82);
      rough = clamp(rough + pbrRoughDelta * 0.75, 0.34, 0.95);
      if (pbrReady > 0.5) {
        N = applyPbrNormal(v_worldPos, N, pbrNor, concUv, 0.26);
      }
      float swWet = clamp(max(u_wetness, u_rain * 0.60), 0.0, 1.0);
      if (swWet > 0.005) {
        float dampPool = smoothstep(0.42, 0.74, fbm(suv * 0.75 + 5.1));
        albedo *= mix(1.0, 0.64, swWet * (0.72 + 0.28 * dampPool));
        rough = mix(rough, 0.11, swWet * (0.65 + 0.35 * dampPool));
        clearcoat = max(clearcoat, swWet * (0.48 + 0.38 * dampPool));
      }
    } else {
      // Hand-Troweled Venetian Plaster / Stucco Wall with Layer 1 Plaster photogrammetry pores!
      vec2 puv = v_worldPos.xy * 1.8 + v_worldPos.zy * 1.8;
      float p = fbm5(puv);
      float fine = noise2(puv * 12.0);
      albedo *= (0.86 + 0.20 * p) * (0.96 + 0.06 * fine);
      float vGrad = smoothstep(0.0, 0.55, v_worldPos.y) * smoothstep(4.2, 2.85, v_worldPos.y);
      albedo *= 0.80 + 0.20 * vGrad;
      N = perturbNormal(v_worldPos, N, p * 0.45 + fine * 0.25, 0.14);
      vec2 plasPbrUv = puv * 0.34;
      samplePbrPhotogrammetry(1, plasPbrUv, pbrDetail, pbrNor, pbrRoughDelta, pbrReady);
      albedo *= pbrDetail;
      rough = clamp(rough + pbrRoughDelta * 0.75, 0.32, 0.94);
      if (pbrReady > 0.5) {
        N = applyPbrNormal(v_worldPos, N, pbrNor, plasPbrUv, 0.22);
      }
    }
  } else if (matId == 4) {
    // Organic Kiln-Fired Running-Bond Brick + Layer 0 Real 2K Brick Photogrammetry!
    vec2 buv = vec2(v_worldPos.x + v_worldPos.z, v_worldPos.y) * vec2(3.4, 7.6);
    float row = floor(buv.y);
    buv.x += mod(row, 2.0) * 0.5;
    vec2 cell = floor(buv);
    vec2 f = fract(buv);
    float edgeWarp = (noise2(buv * 9.0) - 0.5) * 0.045;
    float mx = smoothstep(0.0, 0.075, f.x + edgeWarp) * smoothstep(0.0, 0.075, 1.0 - f.x - edgeWarp);
    float my = smoothstep(0.0, 0.125, f.y + edgeWarp) * smoothstep(0.0, 0.125, 1.0 - f.y - edgeWarp);
    float brickMask = mx * my;
    float rnd = hash21(cell);
    float brickTex = fbm5(buv * 5.5 + rnd * 13.0);
    float sand = noise2(buv * 34.0);
    vec3 brickVar = albedo * mix(vec3(0.84, 0.78, 0.74), vec3(1.18, 1.04, 0.94), rnd) * (0.82 + 0.30 * brickTex);
    vec3 mortar = vec3(0.30, 0.28, 0.26) * (0.58 + 0.22 * sand);
    albedo = mix(mortar, brickVar, brickMask);
    rough = mix(0.95, clamp(rough + (1.0 - brickTex) * 0.18, 0.48, 0.92), brickMask);
    float h = brickMask * (0.72 + 0.22 * brickTex) + (1.0 - brickMask) * sand * 0.18;
    N = perturbNormal(v_worldPos, N, h, 0.52);
    vec2 brickPbrUv = vec2(v_worldPos.x + v_worldPos.z, v_worldPos.y) * 0.68;
    samplePbrPhotogrammetry(0, brickPbrUv, pbrDetail, pbrNor, pbrRoughDelta, pbrReady);
    albedo *= pbrDetail;
    rough = clamp(rough + pbrRoughDelta, 0.36, 0.96);
    if (pbrReady > 0.5) {
      N = applyPbrNormal(v_worldPos, N, pbrNor, brickPbrUv, 0.38);
    }
    if (u_isOutdoor > 0.5 && u_wetness > 0.005) {
      float wetBrick = u_wetness * mix(0.65, 1.0, smoothstep(2.4, 0.25, v_worldPos.y));
      albedo *= mix(1.0, 0.62, wetBrick);
      rough = mix(rough, 0.12, wetBrick * 0.85);
      clearcoat = max(clearcoat, wetBrick * 0.50);
    }
  } else if (matId == 5) {
    // Smoked Automotive Cabin Glass (metal < 0.16), Saturated Metallic Clearcoat Paint (< 0.62), or Brushed Brass/Steel!
    if (u_isOutdoor > 0.5 && metal < 0.16) {
      rough = clamp(rough, 0.05, 0.14);
      metal = 0.04;
      clearcoat = mix(0.32, 0.62, u_wetness);
    } else if (u_isOutdoor > 0.5 && metal < 0.62) {
      float flake = noise2(v_worldPos.xz * 82.0 + v_worldPos.xy * 82.0);
      albedo *= 0.94 + 0.12 * flake;
      rough = clamp(rough, 0.22, 0.38);
      metal = 0.16;
      clearcoat = mix(0.34, 0.68, u_wetness);
      N = perturbNormal(v_worldPos, N, flake * 0.05, 0.025);
    } else {
      float streak = fbm(v_uv * vec2(65.0, 6.0) + v_worldPos.xy * 9.0);
      albedo *= 0.90 + 0.18 * streak;
      rough = clamp(rough + (streak - 0.5) * 0.10, 0.06, 0.44);
      clearcoat = u_isOutdoor > 0.5 ? u_wetness * 0.55 : 0.18;
      N = perturbNormal(v_worldPos, N, streak * 0.18, 0.10);
    }
  } else if (matId == 6) {
    // Tactile Woven Linen / Velvet Upholstery / Awnings with Layer 4 Fabric Photogrammetry!
    vec2 fuv = v_uv * 28.0 + v_worldPos.xz * 8.0;
    float weave = (sin(fuv.x * 3.0) * sin(fuv.y * 3.0)) * 0.5 + 0.5;
    float fold = fbm(v_worldPos.xz * 3.6 + v_worldPos.y * 2.8);
    float sheen = pow(1.0 - max(dot(N, V), 0.0), 3.4);
    albedo = albedo * (0.88 + 0.18 * fold) * (0.96 + 0.06 * weave) + mix(albedo, vec3(1.0), 0.18) * sheen * 0.14;
    rough = clamp(rough + (1.0 - weave) * 0.08, 0.66, 0.96);
    wrapAmt = 0.26;
    N = perturbNormal(v_worldPos, N, weave * 0.18 + fold * 0.30, 0.14);
    vec2 fabPbrUv = v_uv * 3.6 + v_worldPos.xz * 1.4 + v_worldPos.xy * 0.8;
    samplePbrPhotogrammetry(4, fabPbrUv, pbrDetail, pbrNor, pbrRoughDelta, pbrReady);
    albedo *= mix(vec3(1.0), pbrDetail, 0.46);
    rough = clamp(rough + pbrRoughDelta * 0.65, 0.62, 0.97);
    if (pbrReady > 0.5) {
      N = applyPbrNormal(v_worldPos, N, pbrNor, fabPbrUv, 0.20);
    }
  } else if (matId == 7) {
    // Polished Veined Carrara / Calacatta Marble + Layer 7 Stone Photogrammetry & Clearcoat!
    vec2 muv = v_worldPos.xz * 0.85 + v_uv * 1.5;
    float w = fbm5(muv * 2.2);
    float vein1 = smoothstep(0.42, 0.56, abs(sin((muv.x + muv.y * 0.8) * 3.2 + w * 7.2)));
    float vein2 = smoothstep(0.46, 0.54, abs(sin((muv.x * 1.9 - muv.y) * 5.0 + w * 9.0)));
    float vMix = vein1 * 0.72 + vein2 * 0.28;
    albedo = mix(albedo * vec3(0.62, 0.60, 0.58), albedo * 1.08, vMix);
    rough = mix(0.24, 0.08, vMix);
    clearcoat = 0.78;
    N = perturbNormal(v_worldPos, N, vMix * 0.15, 0.08);
    vec2 stonePbrUv = muv * 0.72;
    samplePbrPhotogrammetry(7, stonePbrUv, pbrDetail, pbrNor, pbrRoughDelta, pbrReady);
    albedo *= mix(vec3(1.0), pbrDetail, 0.56);
    rough = clamp(rough + pbrRoughDelta * 0.35, 0.06, 0.32);
    if (pbrReady > 0.5) {
      N = applyPbrNormal(v_worldPos, N, pbrNor, stonePbrUv, 0.14);
    }
  } else if (matId == 8) {
    // HDR Emissive Neon / Bulbs / Glowing Panels (outdoor overhead streetlamp globes turn fully off into frosted glass by day!)
    float fres = 0.75 + 0.45 * max(dot(N, V), 0.0);
    if (u_isOutdoor > 0.5 && v_worldPos.y > 2.0) {
      vec3 glassOff = vec3(0.34, 0.38, 0.44) * (0.42 + 0.58 * u_daylight) * fres;
      vec3 lampOn = albedo * max(emis, 1.55) * 1.35 * fres;
      outColor = vec4(mix(glassOff, lampOn, u_nightLamps), 1.0);
      outNormRough = packNormRough(N, 0.95);
      return;
    }
    outColor = vec4(albedo * max(emis, 1.55) * 1.35 * fres, 1.0);
    outNormRough = packNormRough(N, 0.95);
    return;
  } else if (matId == 9) {
    outColor = vec4(evalStainedGlass(v_uv), 1.0);
    outNormRough = packNormRough(N, 0.14);
    return;
  } else if (matId == 10) {
    // High-Resolution Animated Dual-Monitor Telemetry / Code Display
    vec2 suv = v_uv;
    vec3 scr = vec3(0.04, 0.09, 0.15);
    float lineIdx = floor(suv.y * 18.0);
    float lineLen = 0.22 + 0.58 * hash21(vec2(lineIdx, floor(u_time * 0.35 + v_anim)));
    float codeBar = step(0.08, suv.x) * step(suv.x, 0.08 + lineLen) * step(0.32, fract(suv.y * 18.0));
    scr += vec3(0.24, 0.78, 0.96) * codeBar * 0.65;
    float wave = exp(-abs(suv.y - (0.30 + 0.14 * sin(suv.x * 18.0 - u_time * 3.2))) * 30.0);
    scr += vec3(0.84, 1.0, 0.28) * wave * 1.15;
    scr *= 0.90 + 0.10 * sin(suv.y * 160.0);
    outColor = vec4(scr * 1.25, 1.0);
    outNormRough = packNormRough(N, 0.18);
    return;
  } else if (matId == 11) {
    // Dual-Mode Chalkboard: Artisanal Cafe Menu (v_anim > 0.5) or Schoolhouse Math Board!
    float dust = fbm5(v_uv * 8.0);
    albedo = mix(albedo * 0.80, albedo + vec3(0.035, 0.042, 0.036), dust * 0.65);
    float chalkLine = 0.0;
    if (v_anim > 0.5) {
      // Cafe Menu Board: centered header + underline + 2 crisp columns of menu rows + espresso cup doodle!
      chalkLine += smoothstep(0.018, 0.005, abs(v_uv.y - 0.82)) * step(0.18, v_uv.x) * step(v_uv.x, 0.82);
      chalkLine += smoothstep(0.012, 0.004, abs(v_uv.y - 0.76)) * step(0.26, v_uv.x) * step(v_uv.x, 0.74);
      for (int r = 0; r < 4; r++) {
        float ry = 0.62 - float(r) * 0.13;
        float lenL = 0.24 + 0.10 * fract(sin(float(r) * 12.7) * 43.1);
        chalkLine += smoothstep(0.012, 0.004, abs(v_uv.y - ry)) * step(0.10, v_uv.x) * step(v_uv.x, 0.10 + lenL);
        chalkLine += smoothstep(0.011, 0.004, abs(v_uv.y - ry)) * step(0.50, v_uv.x) * step(v_uv.x, 0.58);
      }
      // Little hand-drawn espresso cup + saucer + steam curls on right side!
      vec2 cp = (v_uv - vec2(0.79, 0.36)) * vec2(1.8, 1.0);
      float cupBody = smoothstep(0.016, 0.005, abs(length(vec2(cp.x, max(cp.y, 0.0) * 1.4)) - 0.11)) * step(cp.y, 0.06);
      float cupRim = smoothstep(0.012, 0.004, abs(cp.y - 0.06)) * step(abs(cp.x), 0.11);
      float saucer = smoothstep(0.012, 0.004, abs(cp.y + 0.13)) * step(abs(cp.x), 0.16);
      float steam = smoothstep(0.012, 0.004, abs(cp.x - 0.025 * sin(cp.y * 28.0))) * step(0.10, cp.y) * step(cp.y, 0.28);
      chalkLine += clamp(cupBody + cupRim + saucer + steam, 0.0, 1.0);
    } else {
      chalkLine += smoothstep(0.018, 0.006, abs(v_uv.y - (0.68 + 0.07 * sin(v_uv.x * 14.0)))) * step(0.1, v_uv.x) * step(v_uv.x, 0.55);
      chalkLine += smoothstep(0.014, 0.005, abs(v_uv.y - 0.38)) * step(0.1, v_uv.x) * step(v_uv.x, 0.45);
      chalkLine += smoothstep(0.014, 0.005, abs(v_uv.y - 0.24)) * step(0.1, v_uv.x) * step(v_uv.x, 0.38);
      float circ = abs(length((v_uv - vec2(0.76, 0.52)) * vec2(1.9, 1.0)) - 0.22);
      chalkLine += smoothstep(0.018, 0.006, circ);
    }
    albedo = mix(albedo, vec3(0.74, 0.76, 0.70), clamp(chalkLine * 0.80, 0.0, 0.85));
    N = perturbNormal(v_worldPos, N, dust * 0.22 + chalkLine * 0.12, 0.10);
  } else if (matId == 12) {
    // Framed Real Local Carolinas Photograph (with archival matte border) or Procedural Gallery Canvas!
    if (u_hasRealArtTex > 0.5) {
      bool inMatte = v_uv.x < 0.075 || v_uv.x > 0.925 || v_uv.y < 0.095 || v_uv.y > 0.905;
      if (inMatte) {
        albedo = vec3(0.78, 0.75, 0.69); // Archival museum cream matboard
        rough = 0.85;
      } else {
        vec2 aUv = (v_uv - vec2(0.075, 0.095)) / vec2(0.85, 0.81);
        vec3 pRaw = texture(u_realArtTex, clamp(aUv, 0.005, 0.995)).rgb;
        albedo = pow(max(pRaw, 0.0), vec3(2.2)) * 0.92;
        rough = 0.32;
        clearcoat = 0.45;
      }
    } else {
      albedo = pow(max(evalArtCanvas(v_uv, v_anim), vec3(0.0)), vec3(2.0));
      rough = 0.65;
      float weave = sin(v_uv.x * 110.0) * sin(v_uv.y * 110.0);
      N = perturbNormal(v_worldPos, N, weave * 0.10, 0.07);
    }
  } else if (matId == 13) {
    // Lush Carolinas Meadow Grass & Moss with Multi-Scale Blade Relief
    vec2 guv = v_worldPos.xz;
    float patchN = fbm5(guv * 0.45);
    float blades = noise2(guv * 18.0 + vec2(sin(u_time * 1.4 + guv.x) * 0.14, 0.0));
    float fineB = noise2(guv * 52.0);
    vec3 moss = albedo * vec3(0.80, 0.92, 0.72);
    vec3 lush = albedo * vec3(1.14, 1.16, 0.86);
    albedo = mix(moss, lush, patchN) * (0.80 + 0.22 * blades + 0.10 * fineB);
    float grassWet = max(u_rain, u_wetness);
    albedo *= mix(1.0, 0.70, grassWet);
    rough = mix(0.88, 0.26, grassWet * 0.78);
    wrapAmt = 0.26;
    N = perturbNormal(v_worldPos, N, blades * 0.45 + fineB * 0.25, 0.32);
  } else if (matId == 14) {
    // Botanical Alpha-Cutout Compound Leaf Sprigs + Sculpted Canopy Venation, Self-Occlusion & Wet Gloss!
    bool isLeafSprig = (metal > 0.5);
    metal = 0.0;
    float sprigAlpha = 1.0;
    if (isLeafSprig) {
      sprigAlpha = evalBotanicalSprigAlpha(v_uv);
      if (sprigAlpha < 0.45) discard;
    }
    float leaf = fbm5(v_worldPos.xy * 5.5 + v_worldPos.zy * 5.5);
    float veins = noise2(v_worldPos.xy * 22.0 + v_worldPos.zy * 22.0);
    float midrib = isLeafSprig
      ? exp(-abs(v_uv.x - (0.5 + 0.016 * sin(v_uv.y * 3.8))) * 38.0)
      : 0.0;
    float herringbone = isLeafSprig
      ? sin((abs(v_uv.x - 0.5) * 1.65 - v_uv.y) * 52.0) * 0.5 + 0.5
      : veins;
    float canopySelfOcc = (0.72 + 0.28 * smoothstep(-0.35, 0.85, N.y))
                        * (isLeafSprig ? (0.84 + 0.22 * smoothstep(0.10, 0.88, v_uv.y)) : 1.0);
    vec3 youngTipTint = mix(vec3(0.94, 0.96, 0.90), vec3(1.10, 1.16, 0.84), smoothstep(0.45, 0.95, isLeafSprig ? v_uv.y : leaf));
    albedo *= youngTipTint * (0.76 + 0.34 * leaf) * (0.91 + 0.13 * herringbone) * canopySelfOcc;
    albedo = mix(albedo, albedo * vec3(0.72, 0.82, 0.64), midrib * 0.32);
    float leafWet = u_isOutdoor > 0.5 ? clamp(max(u_wetness, u_rain * 0.78), 0.0, 1.0) : 0.0;
    albedo *= mix(1.0, 0.76, leafWet);
    rough = mix(clamp(rough, 0.40, 0.76), 0.13, leafWet * 0.85);
    clearcoat = mix(0.14, 0.68, leafWet);
    wrapAmt = 0.46;
    float veinBump = leaf * 0.48 + herringbone * 0.28 - midrib * 0.22;
    N = perturbNormal(v_worldPos, N, veinBump, isLeafSprig ? 0.28 : 0.35);
  } else if (matId == 15) {
    // Real 2K Asphalt Photogrammetry + Road-Wear, Crosswalk Micro-Grit, Oil Sheen & Rain Puddles!
    vec2 auv = v_worldPos.xz;
    float grit = noise2(auv * 32.0);
    float fineGrit = noise2(auv * 95.0);
    float joint = smoothstep(0.0, 0.025, fract(auv.x * 0.5)) * smoothstep(0.0, 0.025, 1.0 - fract(auv.x * 0.5));
    albedo *= (0.84 + 0.18 * grit + 0.08 * fineGrit) * mix(0.68, 1.0, joint);

    vec2 asphPbrUv = auv * 0.72;
    samplePbrPhotogrammetry(3, asphPbrUv, pbrDetail, pbrNor, pbrRoughDelta, pbrReady);
    albedo *= pbrDetail;
    rough = clamp(rough + pbrRoughDelta * 0.85, 0.28, 0.96);

    float bumpH = grit * 0.35 + fineGrit * 0.20;
    if (u_isOutdoor > 0.5 && v_worldPos.z > 1.35) {
      // Roadway band: worn tire-track polish, weathered painted lane/crosswalk grit & subtle oil sheen
      float trackE = exp(-pow((v_worldPos.z - 2.65) * 2.2, 2.0)) + exp(-pow((v_worldPos.z - 3.75) * 2.2, 2.0));
      float trackW = exp(-pow((v_worldPos.z - 6.05) * 2.2, 2.0)) + exp(-pow((v_worldPos.z - 7.15) * 2.2, 2.0));
      float tireWear = clamp((trackE + trackW) * 0.65, 0.0, 1.0);
      albedo *= mix(1.0, 0.84, tireWear);
      rough = mix(rough, max(0.34, rough * 0.78), tireWear);

      float paintWear = smoothstep(0.32, 0.78, fbm(auv * 3.8) * 0.65 + grit * 0.35);
      float centerDash = smoothstep(0.09, 0.04, abs(v_worldPos.z - 4.9))
                       * smoothstep(0.34, 0.42, fract(v_worldPos.x * 0.22));
      float xwalkZone = smoothstep(1.35, 0.85, abs(mod(v_worldPos.x + 9.0, 18.0) - 9.0))
                      * step(1.65, v_worldPos.z) * step(v_worldPos.z, 8.2);
      float xwalkBar = smoothstep(0.24, 0.30, abs(fract(v_worldPos.z * 1.15) - 0.5)) * xwalkZone;
      float paintMask = clamp((centerDash * 0.85 + xwalkBar * 0.65) * paintWear, 0.0, 1.0);
      vec3 lineCol = mix(vec3(0.58, 0.56, 0.52), vec3(0.68, 0.48, 0.12), step(0.5, centerDash));
      albedo = mix(albedo, lineCol * (0.82 + 0.28 * fineGrit), paintMask * 0.72);
      rough = mix(rough, 0.68, paintMask * 0.5);
      bumpH += paintMask * 0.14;

      float oilPatch = smoothstep(0.60, 0.84, fbm(auv * 0.42 + vec2(3.7, 1.9))) * (1.0 - paintMask);
      vec3 oilIridescence = 0.5 + 0.5 * cos(vec3(0.0, 2.1, 4.2) + fbm(auv * 1.9) * 8.5 + dot(N, V) * 4.0);
      albedo = mix(albedo, albedo * (0.72 + 0.36 * oilIridescence), oilPatch * 0.45);
      rough = mix(rough, 0.22, oilPatch * 0.55);
      clearcoat = max(clearcoat, oilPatch * 0.42);
      // Polished tire-track sheen along active cruising wheel paths (z ≈ 2.85 & 4.55)
      float wheelTrack = max(
        exp(-pow((abs(v_worldPos.z - 2.85) - 0.72) * 3.8, 2.0)),
        exp(-pow((abs(v_worldPos.z - 4.55) - 0.72) * 3.8, 2.0))
      ) * (1.0 - paintMask);
      rough = mix(rough, 0.36, wheelTrack * 0.48);
      clearcoat = max(clearcoat, wheelTrack * 0.24);
    }

    float nightDew = u_isOutdoor > 0.5 ? u_nightLamps * 0.22 * smoothstep(0.46, 0.74, fbm(auv * 0.58 + vec2(1.4, -2.1))) : 0.0;
    float wetAmt = u_isOutdoor > 0.5 ? clamp(max(max(u_wetness, u_rain * 0.72), nightDew), 0.0, 1.0) : 0.0;
    if (wetAmt > 0.005) {
      float puddle = smoothstep(0.36, 0.64, fbm(auv * 0.65));
      float ripple = u_rain > 0.05 ? sin(length(fract(auv * 1.2) - 0.5) * 34.0 - u_time * 9.5) * 0.04 * puddle * u_rain : 0.0;
      bumpH = mix(bumpH, ripple, puddle * wetAmt);
      albedo *= mix(1.0, 0.58, wetAmt) * mix(1.0, 0.82, puddle * wetAmt);
      rough = mix(rough, 0.05, wetAmt * (0.76 + 0.24 * puddle));
      clearcoat = max(clearcoat, wetAmt * (0.68 + 0.30 * puddle));
    }
    N = perturbNormal(v_worldPos, N, bumpH, mix(0.26, 0.07, wetAmt));
    if (pbrReady > 0.5) {
      N = applyPbrNormal(v_worldPos, N, pbrNor, asphPbrUv, mix(0.28, 0.06, wetAmt));
    }
  } else if (matId == 16) {
    // Animated Rippling Fountain Water with Dual Caustics & Sky Reflection
    vec2 p = (v_uv - 0.5) * 2.0;
    float d = length(p);
    float w1 = sin(d * 28.0 - u_time * 5.4) * 0.08;
    float w2 = cos(v_worldPos.x * 10.0 + v_worldPos.z * 8.0 + u_time * 3.6) * 0.045;
    N = normalize(vec3(w1 * p.x + w2, 1.0, w1 * p.y - w2));
    float fres = pow(1.0 - max(dot(N, V), 0.0), 3.2);
    float caustic = pow(0.5 + 0.5 * sin(d * 24.0 - u_time * 4.6) * cos(p.x * 16.0 + u_time * 2.1), 4.0);
    vec3 Rw = reflect(-V, N);
    albedo = mix(albedo, evalEnvReflection(Rw, 0.06), fres * 0.78) + vec3(0.48, 0.70, 0.84) * caustic * 0.38;
    rough = 0.05;
    clearcoat = 0.95;
  } else if (matId == 17) {
    // Physical Translucent Backlit Glass (Bourbon/Wine Bottles, Tumblers, Stemware)
    float ndv = max(dot(N, V), 0.0);
    float fres = pow(1.0 - ndv, 2.8);
    // Beer-Lambert thicker glass at edges, glowing liquid core in center
    float coreTrans = pow(ndv, 0.65);
    vec3 R = reflect(-V, N);
    vec3 glassEnv = evalEnvReflection(R, 0.06);
    vec3 bottleCol = albedo * (0.45 + coreTrans * max(emis, 0.75) * 1.15)
                   + glassEnv * (0.28 + fres * 0.85)
                   + vec3(1.0, 0.97, 0.90) * pow(fres, 1.8) * 0.65;
    outColor = vec4(bottleCol, 1.0);
    outNormRough = packNormRough(N, 0.06);
    return;
  } else if (matId == 18) {
    // Faceted Crystal Plumbob with Crisp Internal Refraction & Specular Edge Flash
    float ndv = max(dot(N, V), 0.0);
    float fres = pow(1.0 - ndv, 2.0);
    float facetLight = 0.52 + 0.58 * max(dot(N, normalize(vec3(0.42, 0.85, 0.48))), 0.0);
    float pulse = 0.92 + 0.14 * sin(u_time * 3.4);
    vec3 c = albedo * (facetLight * 1.25 + 0.35) * pulse + vec3(0.88, 1.0, 0.94) * fres * 0.82;
    outColor = vec4(c, 1.0);
    outNormRough = packNormRough(N, 0.95);
    return;
  } else if (matId == 19) {
    outColor = vec4(evalWindowPortal(v_uv, V, N), 1.0);
    outNormRough = packNormRough(N, 0.08);
    return;
  } else if (matId == 20) {
    // Flickering Volumetric Candle / Hearth Plasma Flame
    float fl = 0.86 + 0.24 * sin(u_time * 13.0 + v_anim * 17.0) * cos(u_time * 7.3 + v_anim);
    vec3 core = mix(vec3(1.95, 0.72, 0.12), vec3(2.45, 2.25, 1.45), clamp(1.0 - v_uv.y * 0.85, 0.0, 1.0));
    outColor = vec4(core * fl, 1.0);
    outNormRough = packNormRough(N, 0.95);
    return;
  } else if (matId == 21) {
    albedo = pow(max(evalWallClock(v_uv), vec3(0.0)), vec3(2.1));
    rough = 0.34;
    clearcoat = 0.45;
  } else if (matId == 22) {
    // Biophysical 3D Character Body Skin & 3-Class Tailored Garments (Leather/Satin, Denim/Twill, Knit/Wool)!
    wrapAmt = 0.42;
    if (rough < 0.61) {
      // metal parameter carries melanin [0..1] on skin, so zero out dielectric metalness after reading!
      float melanin = clamp(metal, 0.05, 0.95);
      metal = 0.0;
      float curv = clamp(length(fwidth(N)) / max(length(fwidth(v_worldPos)), 1e-4) * 0.08, 0.0, 1.0);
      sssAmt = (0.78 + 0.34 * curv) * mix(1.08, 0.62, melanin);
      float pore = noise2(v_uv * 95.0) * 0.65 + noise2(v_uv * 220.0) * 0.35;
      albedo *= 0.97 + 0.05 * pore;
      clearcoat = 0.075; // Subtle natural lipid skin sheen
      N = perturbNormal(v_worldPos, N, pore * 0.05, 0.036);
    } else if (rough < 0.70) {
      // Supple Leather / Satin Footwear & Jackets: broad dual-lobe leather sheen + subtle pebble grain
      metal = 0.0;
      sheenOnly = 0.0;
      wrapAmt = 0.22;
      vec2 pebUv = v_uv * 115.0 + v_worldPos.xy * 26.0;
      float pebble = noise2(pebUv) * 0.65 + noise2(pebUv * 2.3) * 0.35;
      float crease = fbm(v_uv * 9.0 + v_worldPos.yz * 4.5);
      float leatherSheen = pow(1.0 - max(dot(N, V), 0.0), 3.0);
      albedo = albedo * (0.90 + 0.14 * crease) * (0.96 + 0.07 * pebble)
             + mix(albedo, vec3(1.0), 0.28) * leatherSheen * 0.06;
      rough = clamp(rough - 0.22 + (1.0 - pebble) * 0.06, 0.34, 0.52);
      clearcoat = 0.16;
      N = perturbNormal(v_worldPos, N, pebble * 0.16 + crease * 0.20, 0.09);
    } else if (rough < 0.80) {
      // Structured Denim / Chino Twill: Layer 4 Fabric albedo + normal + diagonal twill relief + seam/fold contrast
      metal = 0.0;
      sheenOnly = 1.0;
      vec2 garmPbrUv = v_uv * 4.8 + v_worldPos.xy * 1.6;
      samplePbrPhotogrammetry(4, garmPbrUv, pbrDetail, pbrNor, pbrRoughDelta, pbrReady);
      float twill = sin((v_uv.x * 1.45 + v_uv.y) * 155.0) * 0.5 + 0.5;
      float seamFold = fbm(v_uv * 7.5 + v_worldPos.xy * 3.8);
      albedo *= mix(vec3(1.0), pbrDetail, 0.52) * (0.89 + 0.18 * seamFold) * (0.94 + 0.10 * twill);
      rough = clamp(rough + pbrRoughDelta * 0.45, 0.68, 0.86);
      N = perturbNormal(v_worldPos, N, twill * 0.18 + seamFold * 0.26, 0.11);
      if (pbrReady > 0.5) {
        N = applyPbrNormal(v_worldPos, N, pbrNor, garmPbrUv, 0.16);
      }
    } else {
      // Soft Knit / Cotton / Wool: Layer 4 Fabric normal + yarn rib micro-bump + grazing velvet sheen
      metal = 0.0;
      sheenOnly = 1.0;
      vec2 garmPbrUv = v_uv * 4.2 + v_worldPos.xy * 1.5;
      samplePbrPhotogrammetry(4, garmPbrUv, pbrDetail, pbrNor, pbrRoughDelta, pbrReady);
      float yarnRib = (sin(v_uv.x * 112.0) * 0.65 + 0.35) * (sin(v_uv.y * 88.0 + sin(v_uv.x * 112.0) * 0.7) * 0.5 + 0.5);
      float drapeFold = fbm(v_uv * 6.0 + v_worldPos.xy * 3.2);
      float velvetGrazing = pow(1.0 - max(dot(N, V), 0.0), 3.2);
      albedo = albedo * mix(vec3(1.0), pbrDetail, 0.40) * (0.90 + 0.16 * drapeFold) * (0.94 + 0.09 * yarnRib)
             + mix(albedo, vec3(1.0), 0.22) * velvetGrazing * 0.11;
      rough = clamp(rough + pbrRoughDelta * 0.50, 0.78, 0.97);
      N = perturbNormal(v_worldPos, N, yarnRib * 0.20 + drapeFold * 0.24, 0.12);
      if (pbrReady > 0.5) {
        N = applyPbrNormal(v_worldPos, N, pbrNor, garmPbrUv, 0.16);
      }
    }
  } else if (matId == 23) {
    // High-Res 3D Venue Brand Signboard (top half [0..0.5] of 1536x512 u_signTex Brand Atlas!)
    vec2 sUv = vec2(v_uv.x, (1.0 - v_uv.y) * 0.5);
    vec4 tex = texture(u_signTex, sUv);
    vec3 sig = pow(max(tex.rgb, vec3(0.0)), vec3(2.05)) * min(max(emis, 1.05), 1.24);
    float fres = pow(1.0 - max(dot(N, V), 0.0), 3.6);
    sig += vec3(0.06, 0.08, 0.12) * fres;
    outColor = vec4(sig, 1.0);
    outNormRough = packNormRough(N, 0.95);
    return;
  } else if (matId == 24) {
    // Architectural Silvered Optical Mirror with Parallax Interior Room Reflection & Lamp Bokeh!
    vec3 R = reflect(-V, N);
    vec2 mUv = v_uv + vec2(R.x, R.y) * 0.14;
    // Deep warm reflected room interior gradient (dark wood floor below, plaster wall mid, timber ceiling beams above!)
    vec3 floorRefl = mix(vec3(0.11, 0.075, 0.055), vec3(0.26, 0.18, 0.13), u_daylight);
    vec3 wallRefl  = mix(vec3(0.08, 0.09, 0.12), vec3(0.18, 0.21, 0.26), u_daylight);
    vec3 ceilRefl  = mix(vec3(0.045, 0.05, 0.07), vec3(0.11, 0.12, 0.15), u_daylight);
    vec3 roomImg = mUv.y < 0.32
      ? mix(floorRefl, wallRefl, smoothstep(0.10, 0.32, mUv.y))
      : mix(wallRefl, ceilRefl, smoothstep(0.68, 0.95, mUv.y));
    // Subtle reflected ceiling beam stripes + opposite wall wainscoting line
    float beam = smoothstep(0.05, 0.01, abs(fract(mUv.x * 2.4 + 0.2) - 0.5)) * smoothstep(0.72, 0.92, mUv.y);
    roomImg = mix(roomImg, vec3(0.04, 0.03, 0.025), beam * 0.45);
    float chairRail = smoothstep(0.02, 0.005, abs(mUv.y - 0.34));
    roomImg = mix(roomImg, vec3(0.18, 0.13, 0.09), chairRail * 0.35);
    // Warm reflected room lights / pendant bokeh orbs
    vec3 specRefl = vec3(0.0);
    for (int i = 0; i < 8; i++) {
      if (i >= u_lightCount) break;
      vec3 toL = normalize(u_lightPos[i].xyz - v_worldPos);
      float bokeh = pow(max(dot(R, toL), 0.0), 42.0);
      specRefl += u_lightCol[i].rgb * u_lightCol[i].w * bokeh * 0.55;
    }
    // Crisp glass optical sheen + diamond-beveled glass rim highlight
    float diag = smoothstep(0.35, 0.88, sin((v_uv.x * 1.5 - v_uv.y * 1.15) * 3.14)) * 0.14;
    float edgeBevel = smoothstep(0.0, 0.055, v_uv.x) * smoothstep(0.0, 0.055, 1.0 - v_uv.x)
                    * smoothstep(0.0, 0.055, v_uv.y) * smoothstep(0.0, 0.055, 1.0 - v_uv.y);
    vec3 mirCol = roomImg * mix(vec3(0.86, 0.93, 0.98), vec3(1.0), 0.35) + specRefl + vec3(0.62, 0.72, 0.82) * diag;
    mirCol = mix(mirCol * 1.45 + vec3(0.12, 0.14, 0.16), mirCol, edgeBevel);
    outColor = vec4(mirCol, 1.0);
    outNormRough = packNormRough(N, 0.06);
    return;
  } else if (matId == 25) {
    // Ornate Woven Persian / Craftsman Medallion Rug with Knotted Pile Relief!
    float rugH = 0.0;
    evalWovenRug(v_uv, albedo, albedo, rugH);
    rough = 0.90;
    wrapAmt = 0.24;
    N = perturbNormal(v_worldPos, N, rugH, 0.20);
  } else if (matId == 26) {
    // Glazed Artisanal Ceramic / Porcelain (mugs, dinner plates, table lamps, vases)
    float glaze = fbm(v_uv * 10.0);
    albedo *= 0.94 + 0.10 * glaze;
    rough = clamp(rough, 0.08, 0.24);
    clearcoat = 0.82;
    N = perturbNormal(v_worldPos, N, glaze * 0.08, 0.05);
  } else if (matId == 27) {
    // Dual-Lobe Marschner Hair Fiber Shading (Primary Cuticle R + Pigmented Cortex TRT!)
    float strandFine = sin(v_uv.x * 96.0 + fbm(v_uv * 12.0) * 5.2) * 0.5 + 0.5;
    float clump = sin(v_uv.x * 24.0 + noise2(v_uv * 4.5) * 2.5) * 0.5 + 0.5;
    albedo *= (0.82 + 0.22 * strandFine) * (0.90 + 0.14 * clump);
    rough = 0.46;
    wrapAmt = 0.24;
    N = perturbNormal(v_worldPos, N, strandFine * 0.22 + clump * 0.14, 0.11);
    vec3 T = normalize(cross(N, vec3(0.0, 1.0, 0.01)));
    vec3 Hk = normalize(V + normalize(u_keyDir));
    float TdotH = dot(T, Hk);
    float sinTH_R = sqrt(max(0.0, 1.0 - pow(clamp(TdotH - 0.10, -1.0, 1.0), 2.0)));
    float sinTH_TRT = sqrt(max(0.0, 1.0 - pow(clamp(TdotH + 0.16, -1.0, 1.0), 2.0)));
    float visMask = smoothstep(0.04, 0.48, max(dot(N, V), 0.0));
    float lobeR = pow(sinTH_R, 44.0) * visMask;
    float lobeTRT = pow(sinTH_TRT, 18.0) * visMask;
    albedo += vec3(0.96, 0.94, 0.90) * lobeR * 0.11 + (albedo * 1.65 + vec3(0.05, 0.03, 0.01)) * lobeTRT * 0.18;
    sheenOnly = 1.0; // Marschner lobes above are the hair's sheen; GGX glare off (story F6 - no blown highlights on hair)
  } else if (matId == 28) {
    // True 3D Analytical Ray-Box Interior Mapping for Storefront & Upper Apartment Windows!
    outColor = vec4(interiorMapRoom(v_uv, V, N, albedo, emis), 1.0);
    outNormRough = packNormRough(N, 0.06);
    return;
  } else if (matId == 29) {
    // Biometric 3D Curved Craniofacial Mesh + De-Lit Canonical UV Skin Wrap + Wet Eye Dome Clearcoat!
    float melanin = clamp(metal, 0.05, 0.95);
    metal = 0.0;
    wrapAmt = 0.45;
    float curv = clamp(length(fwidth(N)) / max(length(fwidth(v_worldPos)), 1e-4) * 0.085, 0.0, 1.0);
    sssAmt = (0.86 + 0.36 * curv) * mix(1.10, 0.62, melanin);

    if (u_hasFaceArray > 0.5 && v_anim >= -0.2) {
      float layer = clamp(floor(v_anim + 0.5), 0.0, 11.0);
      vec3 fRaw = texture(u_faceArray, vec3(v_uv.x, v_uv.y, layer)).rgb;
      vec3 fLin = pow(max(fRaw, 0.0), vec3(2.2));
      // Seamless elliptical blend from frontal facial topology into body skin chromophore!
      float edgeMask = smoothstep(0.03, 0.15, v_uv.x) * smoothstep(0.97, 0.85, v_uv.x)
                     * smoothstep(0.02, 0.11, v_uv.y) * smoothstep(0.98, 0.88, v_uv.y);
      albedo = mix(albedo, fLin, edgeMask);
    }

    // Wet corneal tear-film specular clearcoat right over canonical 3D eye domes!
    float eyeL = exp(-dot((v_uv - vec2(0.355, 0.585)) / vec2(0.052, 0.024), (v_uv - vec2(0.355, 0.585)) / vec2(0.052, 0.024)));
    float eyeR = exp(-dot((v_uv - vec2(0.645, 0.585)) / vec2(0.052, 0.024), (v_uv - vec2(0.645, 0.585)) / vec2(0.052, 0.024)));
    float onEye = clamp(eyeL + eyeR, 0.0, 1.0);

    float pore = noise2(v_uv * 130.0) * 0.65 + noise2(v_uv * 280.0) * 0.35;
    N = perturbNormal(v_worldPos, N, pore * 0.042 * (1.0 - onEye), 0.032);
    rough = mix(clamp(rough - 0.04 * pore, 0.36, 0.58), 0.045, onEye);
    clearcoat = mix(0.085, 0.92, onEye);
    sssAmt *= (1.0 - onEye * 0.85);
  } else if (matId == 30) {
    // Parallax-Refracted Wet 3D Eyeball Cornea, Radial Iris Stroma & Physiological Pupil!
    vec2 ep = (v_uv - vec2(0.5, 0.5)) * vec2(4.2, 2.6);
    float er = length(ep);
    vec3 sclera = pow(vec3(0.93, 0.91, 0.89), vec3(2.2));
    // Upper eyelid ambient occlusion band across top of sclera
    sclera *= 0.72 + 0.28 * smoothstep(0.65, 0.35, v_uv.y);
    if (er < 0.52) {
      float irisR = er / 0.52;
      float ang = atan(ep.y, ep.x);
      float fibers = 0.78 + 0.36 * sin(ang * 34.0 + noise2(ep * 12.0) * 3.5);
      float limbal = smoothstep(1.0, 0.78, irisR);
      float pupilSize = mix(0.30, 0.46, 1.0 - u_daylight);
      vec3 irisCol = albedo * fibers * (0.55 + 0.65 * limbal);
      albedo = irisR < pupilSize ? vec3(0.008, 0.009, 0.012) : irisCol;
    } else {
      albedo = sclera;
    }
    rough = 0.04;
    clearcoat = 0.96;
    wrapAmt = 0.18;
  } else if (matId == 31) {
    // 12-Step Ray-Marched 2.5D Real Venue Interior / Back-Room Depth Bay (Depth-Anything-V2 RGBD)!
    if (u_hasRealIntTex > 0.5 || u_hasRealTex > 0.5) {
      vec3 dp1 = dFdx(v_worldPos), dp2 = dFdy(v_worldPos);
      vec2 duv1 = dFdx(v_uv), duv2 = dFdy(v_uv);
      vec3 dp2perp = cross(dp2, N);
      vec3 dp1perp = cross(N, dp1);
      vec3 Tt = dp2perp * duv1.x + dp1perp * duv2.x;
      vec3 Bt = dp2perp * duv1.y + dp1perp * duv2.y;
      float invMaxT = inversesqrt(max(max(dot(Tt, Tt), dot(Bt, Bt)), 1e-8));
      vec3 Vt = normalize(vec3(dot(V, Tt * invMaxT), dot(V, Bt * invMaxT), max(dot(V, N), 0.18)));

      vec2 rayStep = (Vt.xy / max(abs(Vt.z), 0.22)) * (0.068 / 12.0);
      vec2 curUv = clamp(v_uv * 0.90 + 0.05, 0.02, 0.98);
      float curLayer = 0.0;
      for (int s = 0; s < 12; s++) {
        float dVal = u_hasRealIntTex > 0.5 ? texture(u_realIntTex, curUv).a : texture(u_realTex, curUv).a;
        float recess = 1.0 - dVal; // 0 = foreground counter/tables, 1 = deep back wall
        if (curLayer >= recess) break;
        curUv = clamp(curUv - rayStep, 0.015, 0.985);
        curLayer += 1.0 / 12.0;
      }
      vec4 samp = u_hasRealIntTex > 0.5 ? texture(u_realIntTex, curUv) : texture(u_realTex, curUv);
      vec3 bayLin = pow(max(samp.rgb, 0.0), vec3(2.2));
      // Architectural archway vignette + time-of-day interior bounce integration
      float archVig = smoothstep(0.0, 0.09, v_uv.x) * smoothstep(0.0, 0.09, 1.0 - v_uv.x)
                    * smoothstep(0.0, 0.08, v_uv.y) * smoothstep(0.0, 0.10, 1.0 - v_uv.y);
      vec3 roomTint = mix(vec3(1.06, 0.84, 0.62), vec3(1.02, 1.00, 0.98), u_daylight);
      vec3 bayCol = bayLin * roomTint * (0.58 + 0.48 * archVig);
      outColor = vec4(bayCol, 1.0);
      outNormRough = packNormRough(N, 0.92);
      return;
    }
  } else if (matId == 32) {
    // Alpha-Masked Real Business Logo Decal (bottom-right [0.65..1.0, 0.5..1.0] of u_signTex Brand Atlas!)
    vec2 lUv = vec2(0.65 + v_uv.x * 0.35, 0.5 + (1.0 - v_uv.y) * 0.5);
    vec4 tex = texture(u_signTex, lUv);
    if (tex.a < 0.08) discard;
    albedo = pow(max(tex.rgb, vec3(0.0)), vec3(2.1));
    rough = 0.42;
    clearcoat = 0.25;
  } else if (matId == 33) {
    // Glazed Ceramic 3x6 Subway Tile Wall with Recessed Grout & Specular Clearcoat!
    vec2 tuv = vec2(v_worldPos.x + v_worldPos.z, v_worldPos.y) * vec2(3.6, 7.2);
    float row = floor(tuv.y);
    vec2 cell = fract(vec2(tuv.x + mod(row, 2.0) * 0.5, tuv.y));
    float gx = smoothstep(0.0, 0.055, cell.x) * smoothstep(0.0, 0.055, 1.0 - cell.x);
    float gy = smoothstep(0.0, 0.095, cell.y) * smoothstep(0.0, 0.095, 1.0 - cell.y);
    float tileMask = gx * gy;
    float glazeRipple = fbm(tuv * 3.5);
    vec3 grout = albedo * 0.42;
    albedo = mix(grout, albedo * (0.94 + 0.10 * glazeRipple), tileMask);
    rough = mix(0.88, 0.14, tileMask);
    clearcoat = 0.78 * tileMask;
    N = perturbNormal(v_worldPos, N, tileMask * 0.65 + glazeRipple * 0.08, 0.28);
  } else if (matId == 34) {
    // Painted Lowcountry Horizontal Shiplap / Beadboard Siding + Layer 1 Plaster/Paint micro-relief!
    float boardY = v_worldPos.y * 5.8;
    float seam = smoothstep(0.0, 0.08, fract(boardY)) * smoothstep(0.0, 0.08, 1.0 - fract(boardY));
    float woodGrain = fbm(vec2((v_worldPos.x + v_worldPos.z) * 4.5, boardY * 0.8));
    albedo *= (0.92 + 0.12 * woodGrain) * mix(0.52, 1.0, seam);
    rough = mix(0.85, 0.42, seam);
    clearcoat = 0.22 * seam;
    N = perturbNormal(v_worldPos, N, seam * 0.55 + woodGrain * 0.14, 0.24);
    vec2 shipPbrUv = vec2(v_worldPos.x + v_worldPos.z, v_worldPos.y) * 0.65;
    samplePbrPhotogrammetry(1, shipPbrUv, pbrDetail, pbrNor, pbrRoughDelta, pbrReady);
    albedo *= mix(vec3(1.0), pbrDetail, 0.55);
    rough = clamp(rough + pbrRoughDelta * 0.60, 0.28, 0.90);
    if (pbrReady > 0.5) {
      N = applyPbrNormal(v_worldPos, N, pbrNor, shipPbrUv, 0.18);
    }
  } else if (matId == 35) {
    // Troweled Architectural Concrete & Sidewalk Flagstone: Layer 5 Concrete Photogrammetry + 1.2m Expansion Joints!
    vec2 cuv = abs(N.y) > 0.65 ? v_worldPos.xz : vec2(v_worldPos.x + v_worldPos.z, v_worldPos.y);
    float cloud = fbm5(cuv * 1.6);
    float fleck = noise2(cuv * 42.0);
    albedo *= (0.86 + 0.22 * cloud) * (0.94 + 0.10 * fleck);
    float jointMask = 1.0;
    if (abs(N.y) > 0.65) {
      vec2 sg = fract(v_worldPos.xz / 1.2);
      float jx = smoothstep(0.0, 0.016, sg.x) * smoothstep(0.0, 0.016, 1.0 - sg.x);
      float jz = smoothstep(0.0, 0.016, sg.y) * smoothstep(0.0, 0.016, 1.0 - sg.y);
      jointMask = jx * jz;
      float bevel = smoothstep(0.0, 0.05, min(min(sg.x, 1.0 - sg.x), min(sg.y, 1.0 - sg.y)));
      float moss = u_isOutdoor > 0.5 ? smoothstep(0.45, 0.82, fbm(v_worldPos.xz * 1.9 + 3.7)) : 0.0;
      vec3 jCol = mix(albedo * 0.36, vec3(0.13, 0.21, 0.11), moss * 0.68);
      albedo = mix(jCol, albedo * (0.95 + 0.06 * bevel), jointMask);
    }
    rough = mix(0.88, clamp(0.32 + (1.0 - cloud) * 0.18, 0.18, 0.64), jointMask);
    clearcoat = (u_isOutdoor > 0.5 ? 0.20 : 0.46) * jointMask;
    N = perturbNormal(v_worldPos, N, jointMask * 0.52 + cloud * 0.20 + fleck * 0.08, 0.20);
    vec2 concPbrUv = cuv * 0.72;
    samplePbrPhotogrammetry(5, concPbrUv, pbrDetail, pbrNor, pbrRoughDelta, pbrReady);
    albedo *= mix(vec3(1.0), pbrDetail, 0.78);
    rough = clamp(rough + pbrRoughDelta * 0.65, 0.14, 0.88);
    if (pbrReady > 0.5) {
      N = applyPbrNormal(v_worldPos, N, pbrNor, concPbrUv, 0.24);
    }
    if (u_isOutdoor > 0.5 && u_wetness > 0.005) {
      albedo *= mix(1.0, 0.62, u_wetness);
      rough = mix(rough, 0.11, u_wetness);
      clearcoat = max(clearcoat, u_wetness * 0.56);
    }
  } else if (matId == 36) {
    // Ornate Victorian Pressed-Tin Ceiling / Bar Front Relief!
    vec2 puv = fract(v_worldPos.xz * 2.5) - 0.5;
    float r = length(puv);
    float medallion = cos(r * 22.0) * 0.5 + 0.5;
    float border = smoothstep(0.48, 0.42, max(abs(puv.x), abs(puv.y)));
    float h = medallion * border * 0.6 + (1.0 - border) * 0.8;
    albedo *= 0.88 + 0.20 * h;
    metal = 0.55;
    rough = 0.34;
    N = perturbNormal(v_worldPos, N, h, 0.32);
  } else if (matId == 37) {
    // Classic Black-and-Cream Bistro Mosaic Tile Floor!
    vec2 huv = v_worldPos.xz * 7.5;
    vec2 cell = floor(huv);
    vec2 f = fract(huv) - 0.5;
    float grout = smoothstep(0.48, 0.41, max(abs(f.x), abs(f.y)));
    float pat = mod(cell.x + cell.y, 2.0);
    float rosette = mod(cell.x, 4.0) == 0.0 && mod(cell.y, 4.0) == 0.0 ? 1.0 : 0.0;
    vec3 cream = pow(vec3(0.88, 0.85, 0.78), vec3(2.2));
    vec3 charcoal = pow(vec3(0.14, 0.15, 0.17), vec3(2.2));
    vec3 tileCol = rosette > 0.5 ? albedo : mix(cream, charcoal, pat * 0.82);
    albedo = mix(charcoal * 0.6, tileCol, grout);
    rough = mix(0.85, 0.24, grout);
    clearcoat = 0.48 * grout;
    N = perturbNormal(v_worldPos, N, grout * 0.4, 0.18);
  } else if (matId == 38) {
    // Boutique Athletic Sled Turf with Crisp Yardage Hash Marks!
    vec2 tuv = v_worldPos.xz;
    float blades = noise2(tuv * 65.0);
    float yardLine = smoothstep(0.035, 0.012, abs(fract(tuv.x * 0.8) - 0.5)) * step(abs(tuv.y), 1.6);
    vec3 turfGreen = albedo * (0.82 + 0.28 * blades);
    albedo = mix(turfGreen, vec3(0.88, 0.90, 0.92), yardLine * 0.85);
    rough = 0.86;
    wrapAmt = 0.25;
    N = perturbNormal(v_worldPos, N, blades * 0.35, 0.22);
  } else if (matId == 39) {
    // Real Venue Signature Menu Board (bottom-left [0..0.65, 0.5..1.0] of u_signTex Brand Atlas!)
    vec2 mUv = vec2(v_uv.x * 0.65, 0.5 + (1.0 - v_uv.y) * 0.5);
    vec4 tex = texture(u_signTex, mUv);
    albedo = pow(max(tex.rgb, vec3(0.0)), vec3(2.05));
    rough = 0.72;
  }

  // World-Space Architectural Weathering & Ground-Contact Grime on Outdoor Facades!
  bool isOutdoorFacade = u_isOutdoor > 0.5 && abs(N.y) < 0.35 && (matId == 3 || matId == 4 || matId == 34 || matId == 35);
  if (isOutdoorFacade) {
    float hFacade = max(v_worldPos.y, 0.0);
    float splashNoise = 0.76 + 0.24 * noise2(vec2((v_worldPos.x + v_worldPos.z) * 4.2, hFacade * 5.8));
    float splashGrad = (1.0 - smoothstep(0.0, 0.65, hFacade)) * splashNoise;
    albedo *= 1.0 - 0.18 * splashGrad;
    rough = clamp(rough + (splashGrad - 0.32) * 0.08 - u_wetness * splashGrad * 0.20, 0.12, 0.96);

    float dripStreak = fbm(vec2(v_worldPos.x * 3.2 + v_worldPos.z * 2.1, v_worldPos.y * 0.45));
    float sillZone = smoothstep(0.32, 0.92, fract(hFacade * 0.3125)) * smoothstep(0.45, 2.1, hFacade);
    float dripMask = smoothstep(0.46, 0.78, dripStreak) * sillZone;
    albedo *= 1.0 - dripMask * (0.11 + 0.08 * u_wetness);
    rough = clamp(rough - dripMask * u_wetness * 0.16, 0.12, 0.96);
  }

  // RS-109 (M1): Outdoor horizontal ground & roof snow accumulation (roofs accumulate x1.5 faster)
  if (u_isOutdoor > 0.5 && u_snowAccum > 0.005 && matId != 22 && matId != 27 && matId != 29 && matId != 30) {
    float horizMask = smoothstep(0.54, 0.88, N.y);
    float roofBoost = v_worldPos.y > 2.2 ? 1.5 : 1.0;
    float snowSparkle = 0.94 + 0.08 * noise2(v_worldPos.xz * 24.0);
    float snowMix = clamp(u_snowAccum * horizMask * roofBoost, 0.0, 0.92);
    albedo = mix(albedo, vec3(0.84, 0.88, 0.94) * snowSparkle, snowMix);
    rough = mix(rough, 0.78, snowMix);
    clearcoat *= (1.0 - snowMix * 0.85);
  }

  // RS-123 (N4): Complementary IGN screen-door dither crossfade band between LOD tiers + 42..48m far fade!
  if (u_lodDither > 0.001) {
    if (ign(gl_FragCoord.xy) >= u_lodDither) discard;
  } else if (u_lodDither < -0.001) {
    if (ign(gl_FragCoord.xy) < -u_lodDither) discard;
  }
  float rawActorDist = length(u_camPos - v_worldPos);
  if ((matId == 22 || matId == 27 || matId == 29 || matId == 30) && rawActorDist > 42.0) {
    float farKeep = smoothstep(48.0, 42.0, rawActorDist);
    if (ign(gl_FragCoord.xy) > farKeep) discard;
  }

  // ---------- Direct + Point + Multi-Bounce IBL Lighting ----------
  vec3 Lkey = normalize(u_keyDir);
  float shadow = computeShadow(v_lightPos, N, Lkey);
  vec3 Lo = evalLight(N, V, Lkey, u_keyColor * (0.20 + 0.80 * shadow), albedo, rough, metal, wrapAmt, clearcoat, sssAmt, sheenOnly);

  if (matId == 14) {
    float back = pow(clamp(dot(V, -Lkey), 0.0, 1.0), 2.4);
    vec3 transHue = mix(albedo * vec3(1.32, 1.46, 0.62), albedo * vec3(1.52, 1.12, 0.48), u_dusk);
    Lo += transHue * u_keyColor * back * (0.46 + 0.26 * shadow);
  }

  for (int i = 0; i < 8; i++) {
    if (i >= u_lightCount) break;
    vec3 lPos = u_lightPos[i].xyz;
    float radius = max(u_lightPos[i].w, 0.5);
    vec3 toL = lPos - v_worldPos;
    float dist = length(toL);
    if (dist < radius * 1.45) {
      vec3 Lp = toL / max(dist, 0.001);
      float x = clamp(dist / radius, 0.0, 1.0);
      float atten = pow(1.0 - x * x, 2.0) / (1.0 + dist * dist * 0.26);
      vec3 rad = u_lightCol[i].rgb * u_lightCol[i].w * atten;
      Lo += evalLight(N, V, Lp, rad, albedo, rough, metal, wrapAmt, clearcoat, sssAmt, sheenOnly);
    }
  }

  // 4-Channel Directional GI Irradiance (+Y Sky, -Y Ground, -Z Cool Window Spill, +Z/+X Warm Bounce) + IBL!
  float hemiT = N.y * 0.5 + 0.5;
  float horizWeight = 1.0 - abs(N.y) * 0.55;
  float winLobe = clamp(-N.z * 0.5 + 0.5, 0.0, 1.0) * horizWeight;
  float warmLobe = clamp(N.z * 0.5 + 0.5, 0.0, 1.0) * horizWeight;
  vec3 ambient = (mix(u_hemiGround, u_hemiSky, hemiT) + u_giCoolWindow * winLobe + u_giWarmBounce * warmLobe) * albedo;
  if (isOutdoorFacade) {
    float sunBounce = (1.0 - smoothstep(0.0, 1.4, max(v_worldPos.y, 0.0)))
                    * smoothstep(0.25, 0.85, u_daylight)
                    * (1.0 - u_rain * 0.75);
    ambient += albedo * u_keyColor * vec3(1.08, 0.96, 0.82) * sunBounce * 0.14;
  }

  vec3 R = reflect(-V, N);
  vec3 envSpec = evalEnvReflection(R, rough);
  vec3 F0 = mix(vec3(0.04), albedo, metal);
  vec3 Fenv = fresnelSchlick(max(dot(N, V), 0.0), F0);
  float envWeight = (1.0 - rough * 0.88) * (0.24 + 0.76 * metal);
  if (u_isOutdoor > 0.5 && N.y > 0.55 && u_wetness > 0.01) {
    envWeight = max(envWeight, u_wetness * 0.64 * (1.0 - rough));
  }
  ambient += envSpec * Fenv * envWeight;
  if (clearcoat > 0.01) {
    float ccF = 0.04 + 0.96 * pow(clamp(1.0 - max(dot(N, V), 0.0), 0.0, 1.0), 5.0);
    ambient += evalEnvReflection(R, 0.06) * ccF * clearcoat * (u_isOutdoor > 0.5 ? 0.50 : 0.38);
  }

  // Soft Indoor Architectural Corner AO + Grounded Character/Furniture Contact Shadows!
  float ao = 1.0;
  if (u_isOutdoor < 0.5) {
    float backCrease = smoothstep(0.0, 0.85, abs(v_worldPos.z + 3.0));
    float floorCrease = smoothstep(0.0, 0.72, v_worldPos.y);
    float sideCrease = smoothstep(0.0, 0.85, 5.45 - abs(v_worldPos.x));
    float ceilCrease = smoothstep(4.05, 3.35, v_worldPos.y);
    ao = 0.62 + 0.38 * clamp((backCrease * 0.45 + floorCrease * 0.30 + sideCrease * 0.25) * (0.82 + 0.18 * ceilCrease), 0.0, 1.0);
  } else {
    ao = 0.78 + 0.22 * smoothstep(-0.1, 0.9, v_worldPos.y);
  }

  // Per-character & furniture grounded soft floor contact shadows (eliminates floating look!)
  // Story F6: elliptical falloff alpha 0.30 -> 0 at the 0.38 m contact radius;
  // seated/lying anchors arrive from the CPU with a faded peak alpha so they
  // still read as grounded, and stacked anchors accumulate multiplicatively
  // (additive darkening on rug piles that already carry their own AO).
  float contactOcc = 1.0;
  if (N.y > 0.55) {
    for (int c = 0; c < 12; c++) {
      if (c >= u_contactCount) break;
      vec4 cp = u_contactPos[c];
      float dy = abs(v_worldPos.y - cp.y);
      if (dy < 0.35) {
        vec2 cDelta = (v_worldPos.xz - cp.xz) * vec2(1.0, 1.18);
        float d2 = length(cDelta) / max(cp.w, 0.15);
        float cFade = smoothstep(1.0, 0.18, d2) * (1.0 - dy / 0.35);
        contactOcc *= 1.0 - cFade * clamp(u_contactAlpha[c], 0.0, 0.42);
      }
    }
  }
  ao *= contactOcc;

  // Subtle silhouette rim light on sculpted characters & hair (calibrated for linear HDR).
  // Story F6: the rim is tinted by the nearest scene point light so a lamp-lit
  // room warms the character instead of leaving them grey/plastic.
  vec3 rim = vec3(0.0);
  if (matId == 22 || matId == 27 || matId == 29) {
    float fres = pow(1.0 - max(dot(N, V), 0.0), 3.6);
    vec3 rimBase = mix(u_hemiSky, u_keyColor, 0.40);
    vec3 rimTint = rimBase;
    float rimReach = 0.0;
    for (int i = 0; i < 8; i++) {
      if (i >= u_lightCount) break;
      float radius = max(u_lightPos[i].w, 0.5);
      float reach = clamp(1.0 - length(u_lightPos[i].xyz - v_worldPos) / (radius * 2.6), 0.0, 1.0);
      if (reach > rimReach) {
        rimReach = reach;
        rimTint = mix(rimBase, u_lightCol[i].rgb, 0.78);
      }
    }
    rim = rimTint * fres * (matId == 27 ? 0.07 : 0.10) * (1.0 + rimReach * 0.55);
  }

  vec3 color = ambient * ao + Lo * (0.65 + 0.35 * contactOcc) + rim;
  if (emis > 0.01) {
    color += albedo * emis;
  }

  float camDist = max(0.0, length(u_camPos - v_worldPos) - (u_isOutdoor > 0.5 ? 9.5 : 4.5));
  float fogAmt = 1.0 - exp(-pow(camDist * u_fogDensity, 1.8));
  vec3 fogLin = pow(max(u_fogColor, 0.0), vec3(2.2));
  color = mix(color, fogLin, clamp(fogAmt, 0.0, u_isOutdoor > 0.5 ? 0.48 : 0.18));

  outColor = vec4(color, 1.0);
  bool isSkinSurf = (matId == 22 && sssAmt > 0.10) || (matId == 29 && clearcoat < 0.35);
  bool isAutoBody = (matId == 5 && u_isOutdoor > 0.5 && metal < 0.20 && rough > 0.18);
  float ssrRough = sheenOnly > 0.5
    ? max(rough, 0.85)
    : (isSkinSurf
      ? max(rough, 0.64)
      : (isAutoBody
        ? max(rough, 0.36)
        : mix(rough, min(rough, 0.12), clamp(clearcoat * 0.82, 0.0, 0.82))));
  outNormRough = packNormRough(N, ssrRough);
}
`;

export const SSAO_FS = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 outColor;

uniform sampler2D u_depthTex;
uniform sampler2D u_normRoughTex;
uniform sampler2D u_sceneTex;
uniform mat4 u_view;
uniform mat4 u_invProj;
uniform mat4 u_proj;
uniform vec2 u_texel;

float ign(vec2 fragCoord) {
  return fract(52.9829189 * fract(dot(fragCoord, vec2(0.06711056, 0.00583715))));
}

vec3 viewPosFromDepth(vec2 uv, float depth) {
  vec4 clip = vec4(uv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0);
  vec4 vp = u_invProj * clip;
  return vp.xyz / max(abs(vp.w), 1e-5);
}

void main() {
  float d0 = texture(u_depthTex, v_uv).r;
  if (d0 >= 0.9995) {
    outColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }

  vec3 P = viewPosFromDepth(v_uv, d0);
  vec4 nr = texture(u_normRoughTex, v_uv);
  vec3 Nw = normalize(nr.xyz * 2.0 - 1.0);
  vec3 Nv = normalize((u_view * vec4(Nw, 0.0)).xyz);
  float rough = nr.a;

  // Orthonormal view-space tangent basis around Nv for true upper-hemisphere horizon sampling
  vec3 refUp = abs(Nv.z) < 0.92 ? vec3(0.0, 0.0, 1.0) : vec3(1.0, 0.0, 0.0);
  vec3 Tv = normalize(cross(refUp, Nv));
  vec3 Bv = cross(Nv, Tv);

  float jitter = ign(gl_FragCoord.xy);
  float rotAng = jitter * 6.2831853;
  float sA = sin(rotAng);
  float cA = cos(rotAng);
  mat2 rot = mat2(cA, -sA, sA, cA);
  const float golden = 2.39996323;

  // 1. Dual-Scale Horizon GTAO: 8 micro taps (0.24m) + 8 macro taps (1.55m)
  float occMicro = 0.0;
  const float radMicro = 0.24;
  for (int i = 0; i < 8; i++) {
    float frac = (float(i) + 0.5) / 8.0;
    float r = sqrt(frac);
    float ang = float(i) * golden;
    vec2 dir2 = rot * vec2(cos(ang), sin(ang));
    vec3 sampV = P + (Tv * dir2.x + Bv * dir2.y) * (r * radMicro) + Nv * (0.14 * radMicro);
    vec4 sc = u_proj * vec4(sampV, 1.0);
    vec2 suv = sc.xy / max(abs(sc.w), 1e-5) * 0.5 + 0.5;
    if (suv.x < 0.002 || suv.x > 0.998 || suv.y < 0.002 || suv.y > 0.998) continue;
    float sd = texture(u_depthTex, suv).r;
    if (sd >= 0.9995) continue;
    vec3 diff = viewPosFromDepth(suv, sd) - P;
    float dist = length(diff);
    float rangeFade = smoothstep(radMicro * 1.45, radMicro * 0.08, dist);
    float cosElev = max(dot(Nv, diff / max(dist, 1e-4)) - 0.09, 0.0);
    occMicro += cosElev * rangeFade;
  }

  float occMacro = 0.0;
  const float radMacro = 1.55;
  for (int i = 0; i < 8; i++) {
    float frac = (float(i) + 0.5) / 8.0;
    float r = sqrt(frac);
    float ang = float(i) * golden + 1.0472;
    vec2 dir2 = rot * vec2(cos(ang), sin(ang));
    vec3 sampV = P + (Tv * dir2.x + Bv * dir2.y) * (r * radMacro) + Nv * (0.12 * radMacro);
    vec4 sc = u_proj * vec4(sampV, 1.0);
    vec2 suv = sc.xy / max(abs(sc.w), 1e-5) * 0.5 + 0.5;
    if (suv.x < 0.002 || suv.x > 0.998 || suv.y < 0.002 || suv.y > 0.998) continue;
    float sd = texture(u_depthTex, suv).r;
    if (sd >= 0.9995) continue;
    vec3 diff = viewPosFromDepth(suv, sd) - P;
    float dist = length(diff);
    float rangeFade = smoothstep(radMacro * 1.35, radMacro * 0.12, dist);
    float cosElev = max(dot(Nv, diff / max(dist, 1e-4)) - 0.11, 0.0);
    occMacro += cosElev * rangeFade;
  }

  float aoMicro = clamp(1.0 - (occMicro / 8.0) * 2.75, 0.16, 1.0);
  float aoMacro = clamp(1.0 - (occMacro / 8.0) * 2.35, 0.20, 1.0);
  float ao = clamp(aoMicro * aoMacro, 0.14, 1.0);

  // 2. Screen-Space Raymarched Reflections (16 exponential linear steps up to 18.5m + 3 binary refinement steps)
  vec3 ssrCol = vec3(0.0);
  if (rough < 0.58) {
    vec3 Vdir = normalize(P);
    vec3 Rv = reflect(Vdir, Nv);
    if (Rv.z < 0.38) {
      float prevDist = 0.06;
      float hitLo = 0.0;
      float hitHi = 0.0;
      vec2 hitUv = vec2(0.5);
      float hitPen = 0.0;
      bool foundHit = false;

      for (int s = 0; s < 16; s++) {
        float fi = (float(s) + 0.22 + 0.78 * jitter) / 16.0;
        float stepDist = 0.12 * pow(18.5 / 0.12, fi);
        vec3 rayP = P + Rv * stepDist;
        if (rayP.z >= -0.16) break;
        vec4 rClip = u_proj * vec4(rayP, 1.0);
        vec2 rUv = rClip.xy / max(abs(rClip.w), 1e-5) * 0.5 + 0.5;
        if (rUv.x < 0.01 || rUv.x > 0.99 || rUv.y < 0.01 || rUv.y > 0.99) break;

        float sceneD = texture(u_depthTex, rUv).r;
        if (sceneD < 0.9995) {
          float sceneZ = viewPosFromDepth(rUv, sceneD).z;
          float pen = sceneZ - rayP.z;
          float tol = 0.09 + stepDist * 0.16;
          if (pen > 0.012 && pen < tol) {
            hitLo = prevDist;
            hitHi = stepDist;
            hitUv = rUv;
            hitPen = pen;
            foundHit = true;
            break;
          }
        }
        prevDist = stepDist;
      }

      if (foundHit) {
        for (int b = 0; b < 3; b++) {
          float midDist = 0.5 * (hitLo + hitHi);
          vec3 midP = P + Rv * midDist;
          vec4 mClip = u_proj * vec4(midP, 1.0);
          vec2 mUv = mClip.xy / max(abs(mClip.w), 1e-5) * 0.5 + 0.5;
          float mD = texture(u_depthTex, clamp(mUv, vec2(0.005), vec2(0.995))).r;
          float mZ = viewPosFromDepth(mUv, mD).z;
          float mPen = mZ - midP.z;
          if (mPen > 0.0) {
            hitHi = midDist;
            hitUv = mUv;
            hitPen = mPen;
          } else {
            hitLo = midDist;
          }
        }

        float finalTol = 0.09 + hitHi * 0.16;
        if (hitPen >= -0.02 && hitPen < finalTol &&
            hitUv.x >= 0.01 && hitUv.x <= 0.99 && hitUv.y >= 0.01 && hitUv.y <= 0.99) {
          vec2 edgeVig = smoothstep(vec2(0.01), vec2(0.11), hitUv) * smoothstep(vec2(0.99), vec2(0.89), hitUv);
          float edgeFade = edgeVig.x * edgeVig.y;
          float distFade = 1.0 - smoothstep(11.5, 18.5, hitHi);
          float retroFade = 1.0 - smoothstep(0.06, 0.38, Rv.z);
          float hitConfidence = edgeFade * distFade * retroFade;
          float ndv = max(dot(Nv, -Vdir), 0.0);
          float fresnel = 0.18 + 0.82 * pow(1.0 - ndv, 4.0);
          float roughWeight = 1.0 - smoothstep(0.06, 0.56, rough);
          vec3 sceneRad = min(max(texture(u_sceneTex, hitUv).rgb, vec3(0.0)), vec3(4.8));
          ssrCol = sceneRad * (roughWeight * fresnel * hitConfidence * 0.78);
        }
      }
    }
  }

  outColor = vec4(ssrCol, ao);
}
`;

export const SSAO_BLUR_FS = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 outColor;

uniform sampler2D u_aoTex;
uniform sampler2D u_depthTex;
uniform sampler2D u_normRoughTex;
uniform vec2 u_texel;

void main() {
  float centerD = texture(u_depthTex, v_uv).r;
  if (centerD >= 0.9995) {
    outColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }
  vec4 centerNR = texture(u_normRoughTex, v_uv);
  vec3 centerN = normalize(centerNR.xyz * 2.0 - 1.0);
  float centerRough = centerNR.a;
  // Tighter SSR kernel on mirror-smooth glass/puddles; wider glossy lobe on satin wood/concrete!
  float ssrSpatialK = mix(0.95, 0.12, smoothstep(0.05, 0.52, centerRough));

  vec3 sumSsr = vec3(0.0);
  float wSumSsr = 0.0;
  float sumAo = 0.0;
  float wSumAo = 0.0;

  for (int x = -2; x <= 2; x++) {
    for (int y = -2; y <= 2; y++) {
      vec2 uv = v_uv + vec2(float(x), float(y)) * u_texel;
      float d = texture(u_depthTex, uv).r;
      vec4 nr = texture(u_normRoughTex, uv);
      vec3 n = normalize(nr.xyz * 2.0 - 1.0);
      vec4 samp = texture(u_aoTex, uv);

      float r2 = float(x * x + y * y);
      float edgeD = exp(-abs(d - centerD) * 450.0);
      float edgeN = pow(max(dot(centerN, n), 0.0), 8.0);
      float bilateral = edgeD * (0.14 + 0.86 * edgeN);

      float wAo = exp(-r2 * 0.22) * bilateral;
      float wSsr = exp(-r2 * ssrSpatialK) * bilateral;

      sumAo += samp.a * wAo;
      wSumAo += wAo;
      sumSsr += samp.rgb * wSsr;
      wSumSsr += wSsr;
    }
  }

  vec3 outSsr = sumSsr / max(wSumSsr, 1e-4);
  float outAo = sumAo / max(wSumAo, 1e-4);
  outColor = vec4(outSsr, outAo);
}
`;

export const VOLUMETRIC_VS = `#version 300 es
precision highp float;

layout(location = 0) in vec3 a_pos;
layout(location = 1) in vec3 a_norm;
layout(location = 2) in vec2 a_uv;
layout(location = 3) in vec3 a_color;
layout(location = 4) in vec4 a_params; // w = opacity

uniform mat4 u_viewProj;
uniform mat4 u_model;

out vec3 v_worldPos;
out vec3 v_norm;
out vec2 v_uv;
out vec3 v_color;
out float v_alpha;

void main() {
  vec4 wp = u_model * vec4(a_pos, 1.0);
  v_worldPos = wp.xyz;
  v_norm = normalize(mat3(u_model) * a_norm);
  v_uv = a_uv;
  v_color = a_color;
  v_alpha = a_params.w;
  gl_Position = u_viewProj * wp;
}
`;

export const VOLUMETRIC_FS = `#version 300 es
precision highp float;

in vec3 v_worldPos;
in vec3 v_norm;
in vec2 v_uv;
in vec3 v_color;
in float v_alpha;

out vec4 outColor;

uniform vec3 u_camPos;
uniform float u_time;
uniform float u_nightLamps;
uniform float u_isOutdoor;
uniform float u_dusk;
uniform float u_daylight;

void main() {
  vec3 N = normalize(v_norm);
  vec3 V = normalize(u_camPos - v_worldPos);
  float edgeFade = pow(abs(dot(N, V)), 1.9);
  float vertFade = smoothstep(0.0, 0.86, v_uv.y) * smoothstep(1.0, 0.91, v_uv.y);
  float shimmer = 0.88 + 0.12 * sin(v_worldPos.y * 5.0 - u_time * 1.1 + v_worldPos.x * 3.0);
  float goldenShaft = smoothstep(0.32, 0.74, u_dusk) * smoothstep(0.04, 0.24, u_daylight);
  float lampVis = u_isOutdoor > 0.5 ? max(u_nightLamps, goldenShaft * 0.76) : 1.0;
  vec3 shaftCol = u_isOutdoor > 0.5
    ? mix(v_color, vec3(1.05, 0.68, 0.34), goldenShaft * (1.0 - u_nightLamps) * 0.78)
    : v_color;
  float a = edgeFade * vertFade * v_alpha * shimmer * lampVis;
  outColor = vec4(shaftCol * a, a);
}
`;

export const PARTICLE_VS = `#version 300 es
precision highp float;

layout(location = 0) in vec3 a_pos;
layout(location = 1) in float a_size;
layout(location = 2) in vec4 a_color;
layout(location = 3) in float a_kind; // 0 = dust/firefly, 1 = rain streak, 2 = steam puff

uniform mat4 u_viewProj;
uniform float u_dpr;

out vec4 v_color;
out float v_kind;

void main() {
  vec4 clip = u_viewProj * vec4(a_pos, 1.0);
  gl_Position = clip;
  float distScale = clamp(7.0 / max(clip.w, 1.0), 0.35, 3.0);
  gl_PointSize = a_size * distScale * u_dpr;
  v_color = a_color;
  v_kind = a_kind;
}
`;

export const PARTICLE_FS = `#version 300 es
precision highp float;

in vec4 v_color;
in float v_kind;

out vec4 outColor;

void main() {
  vec2 p = gl_PointCoord * 2.0 - 1.0;
  float alpha = 0.0;
  if (v_kind > 0.5 && v_kind < 1.5) {
    vec2 q = vec2(p.x * 3.8 + p.y * 0.75, p.y);
    alpha = smoothstep(0.65, 0.05, abs(q.x)) * smoothstep(1.0, 0.1, abs(q.y));
  } else if (v_kind > 2.5) {
    float r = length(p);
    alpha = smoothstep(1.0, 0.22, r) * 0.88;
  } else if (v_kind >= 1.5) {
    float r = length(p);
    alpha = smoothstep(1.0, 0.15, r) * 0.55;
  } else {
    float r = length(p);
    alpha = exp(-r * r * 3.8);
  }
  if (alpha < 0.01) discard;
  outColor = vec4(v_color.rgb * alpha * v_color.a, alpha * v_color.a);
}
`;

export const POST_VS = `#version 300 es
precision highp float;

out vec2 v_uv;

void main() {
  vec2 pos = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
  v_uv = pos * 0.5 + 0.5;
  gl_Position = vec4(pos, 0.0, 1.0);
}
`;

export const BLOOM_BLUR_FS = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 outColor;

uniform sampler2D u_tex;
uniform vec2 u_texel;
uniform vec2 u_dir;
uniform float u_threshold; // > 0 on bright-extract pass, 0 on blur pass

vec3 brightPass(vec3 c) {
  float lum = dot(c, vec3(0.2126, 0.7152, 0.0722));
  float knee = 0.28;
  float soft = clamp((lum - u_threshold + knee) / (2.0 * knee), 0.0, 1.0);
  float contrib = max(lum - u_threshold, 0.0) + soft * soft * knee * 0.5;
  return c * (contrib / max(lum, 1e-4));
}

void main() {
  if (u_threshold > 0.001) {
    // 5-tap Karis-weighted anti-firefly downsample + soft HDR knee extract
    vec3 c0 = texture(u_tex, v_uv).rgb;
    vec3 c1 = texture(u_tex, v_uv + u_texel * vec2(-0.75, -0.75)).rgb;
    vec3 c2 = texture(u_tex, v_uv + u_texel * vec2( 0.75, -0.75)).rgb;
    vec3 c3 = texture(u_tex, v_uv + u_texel * vec2(-0.75,  0.75)).rgb;
    vec3 c4 = texture(u_tex, v_uv + u_texel * vec2( 0.75,  0.75)).rgb;
    vec3 c = (c0 * 0.28 + (c1 + c2 + c3 + c4) * 0.18);
    outColor = vec4(brightPass(c), 1.0);
    return;
  }

  // 11-tap wide Gaussian blur for dreamy photographic halation
  float w[6] = float[](0.196482, 0.175713, 0.120985, 0.064759, 0.026995, 0.008764);
  vec3 res = texture(u_tex, v_uv).rgb * w[0];
  vec2 stepUv = u_dir * u_texel * 1.65;
  for (int i = 1; i < 6; i++) {
    res += texture(u_tex, v_uv + stepUv * float(i)).rgb * w[i];
    res += texture(u_tex, v_uv - stepUv * float(i)).rgb * w[i];
  }
  outColor = vec4(res, 1.0);
}
`;

export const COMPOSITE_FS = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 outColor;

uniform sampler2D u_sceneTex;
uniform sampler2D u_bloomTex;
uniform sampler2D u_aoTex;
uniform sampler2D u_depthTex;
uniform vec2 u_texel;
uniform float u_bloomStrength;
uniform float u_exposure;
uniform float u_daylight;
uniform float u_dusk;
uniform float u_wetness;
uniform float u_aoEnabled;
uniform float u_flash;
uniform float u_focusDist;
uniform float u_dofAmount;
uniform float u_near;
uniform float u_far;

/**
 * AgX-inspired GTA 6 high-contrast filmic mastering:
 * Perceptual inset desaturates intense neon/solar highlights smoothly toward white without hue skew,
 * paired with a clean shadow toe and rich midtone punch (zero milky grey wash!).
 */
vec3 agxFilmic(vec3 lin) {
  vec3 c = max(lin, vec3(0.0));
  const mat3 agxInset = mat3(
    0.84247906, 0.04232824, 0.04237565,
    0.07843360, 0.87846864, 0.07843360,
    0.07922375, 0.07916613, 0.87914297
  );
  const mat3 agxOutset = mat3(
     1.1968790, -0.05289685, -0.05297163,
    -0.09802088, 1.1519031,  -0.09804345,
    -0.09902974, -0.09896118, 1.1510737
  );
  vec3 x = agxInset * c;
  // Rational filmic S-curve with deep black toe & smooth highlight shoulder
  const float a = 2.58;
  const float b = 0.022;
  const float d = 2.44;
  const float e = 0.56;
  const float f = 0.135;
  vec3 mapped = clamp((x * (a * x + b)) / (x * (d * x + e) + f), 0.0, 1.0);
  vec3 res = clamp(agxOutset * mapped, 0.0, 1.0);
  return pow(res, vec3(1.0 / 2.2));
}

float linearizeDepth(float d) {
  float n = u_near > 0.0 ? u_near : 0.15;
  float f = u_far > n ? u_far : 95.0;
  float zNdc = d * 2.0 - 1.0;
  return (2.0 * n * f) / max(f + n - zNdc * (f - n), 1e-4);
}

float calcLuma(vec3 rgb) {
  return dot(rgb, vec3(0.2126, 0.7152, 0.0722));
}

vec3 applyCAS(vec3 center, vec3 n, vec3 s, vec3 e, vec3 w, float sharpness) {
  vec3 mn = min(center, min(min(n, s), min(e, w)));
  vec3 mx = max(center, max(max(n, s), max(e, w)));
  vec3 amp = clamp(min(mn, 1.0 - mx) / max(mx, vec3(1e-4)), 0.0, 1.0);
  amp = sqrt(amp);
  vec3 wt = -amp * mix(0.0, 0.16, sharpness);
  return clamp((center + (n + s + e + w) * wt) / max(vec3(1.0) + 4.0 * wt, vec3(0.25)), 0.0, 1.0);
}

vec3 evalLitHdrAt(vec2 uv, vec3 defaultBleed, vec3 defaultSsr, bool fullSample) {
  vec3 h = texture(u_sceneTex, uv).rgb;
  float lum = calcLuma(h);
  float emisProt = smoothstep(0.95, 2.10, lum);
  if (!fullSample) {
    vec3 effAoN = mix(defaultBleed, vec3(1.0), emisProt);
    return h * effAoN + defaultSsr * (1.0 - emisProt * 0.65);
  }
  vec4 aoSsr = u_aoEnabled > 0.5 ? texture(u_aoTex, uv) : vec4(0.0, 0.0, 0.0, 1.0);
  float ao = max(aoSsr.a, 0.01);
  vec3 aoBleed = pow(vec3(ao), vec3(1.0) - 0.45 * clamp(h / max(lum + 0.15, 0.15), 0.0, 1.0) * 0.35);
  vec3 effAo = mix(mix(vec3(1.0), aoBleed, 0.96), vec3(1.0), emisProt);
  return h * effAo + aoSsr.rgb * (1.0 - emisProt * 0.65);
}

void main() {
  vec3 hdr = texture(u_sceneTex, v_uv).rgb;
  vec3 bloom = texture(u_bloomTex, v_uv).rgb;

  // Multi-bounce color-bleeding GTAO + Screen-Space Reflections (protecting bright emissives!)
  vec4 aoSsr = u_aoEnabled > 0.5 ? texture(u_aoTex, v_uv) : vec4(0.0, 0.0, 0.0, 1.0);
  vec3 ssrRgb = aoSsr.rgb;
  float ao = max(aoSsr.a, 0.01);
  float lum = calcLuma(hdr);
  float emissiveProtect = smoothstep(0.95, 2.10, lum);
  vec3 aoBleed = pow(vec3(ao), vec3(1.0) - 0.45 * clamp(hdr / max(lum + 0.15, 0.15), 0.0, 1.0) * 0.35);
  vec3 baseBleed = mix(vec3(1.0), aoBleed, 0.96);
  vec3 effAo = mix(baseBleed, vec3(1.0), emissiveProtect);

  vec3 litHdr = hdr * effAo + ssrRgb * (1.0 - emissiveProtect * 0.65);

  // Close-Camera 35mm Cinema 8-Tap Golden-Angle Bokeh DoF (foreground <= focusDist + 1.8m stays 100% tack-sharp!)
  float coc = 0.0;
  if (u_dofAmount > 0.01) {
    float linDepth = linearizeDepth(texture(u_depthTex, v_uv).r);
    coc = clamp((linDepth - (u_focusDist + 1.8)) / 9.0, 0.0, 1.0) * u_dofAmount;
    if (coc > 0.004) {
      vec3 bokehAcc = litHdr * 0.22;
      float bokehW = 0.22;
      float discRad = coc * 5.6;
      const float goldenAng = 2.39996323;
      for (int k = 0; k < 8; k++) {
        float r = sqrt((float(k) + 0.5) / 8.0) * discRad;
        float theta = float(k) * goldenAng;
        vec2 bUv = clamp(v_uv + vec2(cos(theta), sin(theta)) * r * u_texel, vec2(0.002), vec2(0.998));
        float tDepth = linearizeDepth(texture(u_depthTex, bUv).r);
        float tCoc = clamp((tDepth - (u_focusDist + 1.8)) / 9.0, 0.0, 1.0) * u_dofAmount;
        if (tCoc > 0.002) {
          vec3 tHdr = evalLitHdrAt(bUv, baseBleed, ssrRgb, true);
          float highlightW = 1.0 + 0.22 * smoothstep(0.85, 2.4, calcLuma(tHdr));
          float w = tCoc * highlightW;
          bokehAcc += tHdr * w;
          bokehW += w;
        }
      }
      litHdr = mix(litHdr, bokehAcc / max(bokehW, 1e-4), smoothstep(0.0, 0.85, coc));
    }
  }

  vec3 flashAdd = vec3(0.80, 0.88, 1.0) * clamp(u_flash, 0.0, 0.85);
  float effBloom = u_bloomStrength * (1.0 + u_dusk * 0.18 + u_wetness * 0.14);
  vec3 bloomCol = bloom * mix(vec3(1.0), vec3(1.08, 0.92, 0.78), u_dusk * 0.45);
  vec3 col = (litHdr + bloomCol * effBloom) * u_exposure + flashAdd;

  // Tone-map center + 4 cross-neighbors for Luma-Edge FXAA + Contrast-Adaptive Sharpening!
  vec3 cTone = agxFilmic(col);
  vec3 nTone = agxFilmic((evalLitHdrAt(v_uv + vec2(0.0, u_texel.y), baseBleed, ssrRgb, false) + bloomCol * effBloom) * u_exposure + flashAdd);
  vec3 sTone = agxFilmic((evalLitHdrAt(v_uv - vec2(0.0, u_texel.y), baseBleed, ssrRgb, false) + bloomCol * effBloom) * u_exposure + flashAdd);
  vec3 eTone = agxFilmic((evalLitHdrAt(v_uv + vec2(u_texel.x, 0.0), baseBleed, ssrRgb, false) + bloomCol * effBloom) * u_exposure + flashAdd);
  vec3 wTone = agxFilmic((evalLitHdrAt(v_uv - vec2(u_texel.x, 0.0), baseBleed, ssrRgb, false) + bloomCol * effBloom) * u_exposure + flashAdd);

  // Luma-edge subpixel anti-aliasing on high-contrast geometric silhouettes, CAS sharpening on interior textures!
  float lC = calcLuma(cTone);
  float lN = calcLuma(nTone);
  float lS = calcLuma(sTone);
  float lE = calcLuma(eTone);
  float lW = calcLuma(wTone);
  float lMin = min(lC, min(min(lN, lS), min(lE, lW)));
  float lMax = max(lC, max(max(lN, lS), max(lE, lW)));
  float lRange = lMax - lMin;

  vec3 postCol = applyCAS(cTone, nTone, sTone, eTone, wTone, 0.28 * (1.0 - coc));
  if (lRange > max(0.0312, lMax * 0.125) && coc < 0.25) {
    vec2 edgeDir = vec2(-(lN - lS), (lE - lW));
    float dirReduce = max((lN + lS + lE + lW) * 0.03125, 1e-5);
    float rcpMin = 1.0 / (min(abs(edgeDir.x), abs(edgeDir.y)) + dirReduce);
    vec2 span = clamp(edgeDir * rcpMin, vec2(-2.5), vec2(2.5)) * u_texel;
    vec3 aaA = agxFilmic((evalLitHdrAt(v_uv + span * 0.35, baseBleed, ssrRgb, false) + bloomCol * effBloom) * u_exposure + flashAdd);
    vec3 aaB = agxFilmic((evalLitHdrAt(v_uv - span * 0.35, baseBleed, ssrRgb, false) + bloomCol * effBloom) * u_exposure + flashAdd);
    vec3 fxaa = 0.5 * (aaA + aaB);
    float subpix = smoothstep(0.03, 0.16, lRange) * 0.58;
    postCol = mix(postCol, fxaa, subpix);
  }

  // Clean GTA 6 filmic toe & vibrance polish (deep clean blacks, natural skin tones, zero grey wash)
  vec3 toeCurve = postCol * postCol * (3.0 - 2.0 * postCol);
  postCol = mix(postCol, toeCurve, 0.18);
  float sLum = calcLuma(postCol);
  float satProtect = 1.0 - smoothstep(0.75, 0.98, sLum) * 0.5;
  postCol = mix(vec3(sLum), postCol, 1.0 + 0.11 * satProtect);

  // Gentle broadcast vignette framing the stage
  vec2 p = v_uv * 2.0 - 1.0;
  float vig = 1.0 - dot(p * vec2(0.52, 0.62), p * vec2(0.52, 0.62)) * mix(0.34, 0.18, u_daylight);
  postCol *= clamp(vig, 0.60, 1.0);

  // Anti-banding triangular dither
  float dither = (fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - 0.5) / 255.0;
  postCol += vec3(dither);

  outColor = vec4(clamp(postCol, 0.0, 1.0), 1.0);
}
`;
