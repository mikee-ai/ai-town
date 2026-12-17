import { computeSkyState } from '../scenes';
import { computeGiBasisWeights } from './giBasis';

describe('Option A 4-channel relightable GI basis', () => {
  test('weights are finite, non-negative, and smooth across all 1,440 minutes of the day', () => {
    let prev = computeGiBasisWeights({
      ...computeSkyState(0, false, true),
      isOutdoor: true,
    });
    for (let m = 1; m < 1440; m++) {
      const sky = computeSkyState(m, false, true);
      const cur = computeGiBasisWeights({
        daylight: sky.daylight,
        dusk: sky.dusk,
        sunDir: sky.sunDir,
        isOutdoor: true,
      });
      for (const v of Object.values(cur)) {
        expect(Number.isFinite(v)).toBe(true);
        expect(v).toBeGreaterThanOrEqual(0);
      }
      // Smoothness: no sudden bucket-crossing pop > 0.12 per minute
      expect(Math.abs(cur.wSky - prev.wSky)).toBeLessThan(0.12);
      expect(Math.abs(cur.wEmissive - prev.wEmissive)).toBeLessThan(0.12);
      prev = cur;
    }

    const midnight = computeGiBasisWeights({ ...computeSkyState(30, false, true), isOutdoor: true });
    const noon = computeGiBasisWeights({ ...computeSkyState(750, false, true), isOutdoor: true });
    expect(midnight.wEmissive).toBeGreaterThan(0.8);
    expect(noon.wNoon).toBeGreaterThan(0.5);
    expect(noon.wEmissive).toBeLessThan(0.05);
  });
});
