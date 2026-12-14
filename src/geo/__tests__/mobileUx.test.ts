import fs from 'node:fs';
import path from 'node:path';
import {
  computeFreeCameraGroundPan,
  computeMobileMaxPixelRatio,
  computePortraitDistanceMultiplier,
  computeResponsiveCameraFov,
} from '../stage3d/mobileViewport';

describe('Mobile UX, Overlay Removal & Free 3D Camera', () => {
  const repoRoot = path.resolve(process.cwd());
  const indexHtml = fs.readFileSync(path.join(repoRoot, 'index.html'), 'utf8');
  const geoCss = fs.readFileSync(path.join(repoRoot, 'src/geo/geo.css'), 'utf8');
  const simsStageTsx = fs.readFileSync(path.join(repoRoot, 'src/geo/SimsStage.tsx'), 'utf8');

  test('desktop and landscape aspect ratios keep exact 44 deg vertical FOV and 1.0x distance', () => {
    expect(computeResponsiveCameraFov(1440, 900)).toBe(44);
    expect(computeResponsiveCameraFov(1280, 720)).toBe(44);
    expect(computeResponsiveCameraFov(900, 900)).toBe(44);
    expect(computePortraitDistanceMultiplier(1440, 900)).toBe(1.0);
  });

  test('portrait phone aspect ratios widen vertical FOV smoothly within [44, 64] deg', () => {
    const fovTabletPortrait = computeResponsiveCameraFov(768, 1024);
    const fovIphoneStage = computeResponsiveCameraFov(390, 748);
    const fovNarrowPhone = computeResponsiveCameraFov(360, 780);

    expect(fovTabletPortrait).toBeGreaterThan(44);
    expect(fovIphoneStage).toBeGreaterThan(fovTabletPortrait);
    expect(fovNarrowPhone).toBeGreaterThanOrEqual(fovIphoneStage);
    expect(fovNarrowPhone).toBeLessThanOrEqual(64);
    expect(computePortraitDistanceMultiplier(390, 748)).toBeGreaterThan(1.05);
    expect(computePortraitDistanceMultiplier(390, 748)).toBeLessThanOrEqual(1.14);
  });

  test('mobile pixel ratio cap protects phone thermal budget while preserving desktop quality', () => {
    expect(computeMobileMaxPixelRatio(1440, 'T0')).toBe(2.0);
    expect(computeMobileMaxPixelRatio(1440, 'T1')).toBe(1.35);
    expect(computeMobileMaxPixelRatio(390, 'T0')).toBe(1.65);
    expect(computeMobileMaxPixelRatio(390, 'T1')).toBe(1.25);
    expect(computeMobileMaxPixelRatio(390, 'T2')).toBe(1.0);
  });

  test('1:1 free-camera ground pan maps screen drag to camera-relative world XZ', () => {
    // At azimuth = 0 (camera at +Z looking toward -Z):
    // Dragging right (+100px) shifts camera target -X; dragging down (+100px) shifts target -Z.
    const pan0 = computeFreeCameraGroundPan(100, 0, 0, 6.0, 44, 750);
    expect(pan0.worldDx).toBeLessThan(-0.4);
    expect(Math.abs(pan0.worldDz)).toBeLessThan(1e-6);

    const panFwd = computeFreeCameraGroundPan(0, 100, 0, 6.0, 44, 750);
    expect(Math.abs(panFwd.worldDx)).toBeLessThan(1e-6);
    expect(panFwd.worldDz).toBeLessThan(-0.4);

    // Zoomed in closer (1.5m) pans 4x finer than at 6.0m
    const panClose = computeFreeCameraGroundPan(100, 0, 0, 1.5, 44, 750);
    expect(Math.abs(panClose.worldDx)).toBeCloseTo(Math.abs(pan0.worldDx) * 0.25, 4);
  });

  test('SimsStage removes Cinema and Close mode toggles in favor of an unlocked free camera', () => {
    expect(simsStageTsx).not.toContain("['cinema', 'Cinema']");
    expect(simsStageTsx).not.toContain("['close', 'Close']");
    expect(simsStageTsx).not.toContain('selectCamPreset');
    expect(simsStageTsx).toContain('panBy');
  });

  test('index.html enables viewport-fit=cover and dark theme-color without disabling zoom', () => {
    expect(indexHtml).toContain('viewport-fit=cover');
    expect(indexHtml).toContain('name="theme-color"');
    expect(indexHtml).not.toMatch(/user-scalable\s*=\s*no/i);
    expect(indexHtml).not.toMatch(/maximum-scale\s*=\s*1(\.0)?\b/i);
  });

  test('geo.css removes floating GPS radar and bottom sticky resident card on mobile viewports', () => {
    expect(geoCss).toMatch(/@media\s*\(max-width:\s*768px\)/);
    expect(geoCss).toContain('-webkit-tap-highlight-color: transparent');
    expect(geoCss).toContain('overscroll-behavior: none');
    expect(geoCss).toContain('touch-action: manipulation');
    const mobileIdx = geoCss.indexOf('@media (max-width: 768px)');
    expect(mobileIdx).toBeGreaterThan(-1);
    const mobileSlice = geoCss.slice(mobileIdx);
    expect(mobileSlice).toContain('.geo-radar-hud');
    expect(mobileSlice).toContain('.tv-sticky-card');
    expect(mobileSlice).toContain('display: none');
  });
});
