import { clamp } from './math';

/**
 * Computes responsive vertical camera FOV (degrees) so narrow portrait phone viewports
 * preserve natural horizontal room/street framing instead of collapsing into a narrow vertical slit,
 * while keeping desktop/landscape viewports at the exact base vertical FOV (44 deg).
 */
export function computeResponsiveCameraFov(cssW: number, cssH: number, baseFov = 44): number {
  const safeW = Math.max(1, cssW);
  const safeH = Math.max(1, cssH);
  const aspect = safeW / safeH;
  if (aspect >= 1.0) return baseFov;
  const clampedAspect = Math.max(0.38, aspect);
  return clamp(baseFov / Math.pow(clampedAspect, 0.5), baseFov, 64);
}

/**
 * Subtle portrait distance multiplier so vertical phone screens show both the active character
 * and surrounding architectural context without clipping indoor room bounds.
 */
export function computePortraitDistanceMultiplier(cssW: number, cssH: number): number {
  const safeW = Math.max(1, cssW);
  const safeH = Math.max(1, cssH);
  if (safeW >= safeH) return 1.0;
  const aspect = safeW / safeH;
  return clamp(1.0 + (1.0 - aspect) * 0.24, 1.0, 1.14);
}

/**
 * Caps WebGL render-target pixel ratio by viewport class and quality tier so mobile GPUs
 * sustain cool 60 FPS without unnecessary 3x fragment fill-rate overhead.
 */
export function computeMobileMaxPixelRatio(
  cssW: number,
  qualityTier: 'T0' | 'T1' | 'T2',
): number {
  const isMobileWidth = cssW <= 768;
  if (qualityTier === 'T2') return 1.0;
  if (qualityTier === 'T1') return isMobileWidth ? 1.25 : 1.35;
  return isMobileWidth ? 1.65 : 2.0;
}

/**
 * Maps 2D screen-space drag deltas (CSS pixels) into 1:1 camera-relative world XZ ground-plane
 * pan deltas so 2-finger touch drag and right-click/Shift drag track the surface under the pointer.
 */
export function computeFreeCameraGroundPan(
  screenDx: number,
  screenDy: number,
  azimuthRad: number,
  distanceM: number,
  fovDeg: number,
  cssH: number,
): { worldDx: number; worldDz: number } {
  const safeH = Math.max(1, cssH);
  const fovRad = (fovDeg * Math.PI) / 180;
  const metersPerPx = (2 * Math.max(0.8, distanceM) * Math.tan(fovRad * 0.5)) / safeH;
  const cosA = Math.cos(azimuthRad);
  const sinA = Math.sin(azimuthRad);
  // Camera right in XZ = (cosA, -sinA); camera forward in XZ = (-sinA, -cosA).
  // Dragging pointer right (+screenDx) pulls world right -> camera target shifts -right.
  // Dragging pointer down (+screenDy) pulls world down -> camera target shifts +forward.
  const moveRight = -screenDx * metersPerPx;
  const moveForward = screenDy * metersPerPx;
  return {
    worldDx: moveRight * cosA - moveForward * sinA,
    worldDz: -moveRight * sinA - moveForward * cosA,
  };
}
