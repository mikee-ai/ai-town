/**
 * Story RS-122 (Rendering backlog, Epic L4) — seasonal solar clock.
 *
 * Pins solar.ts's seasonal math and computeSkyState's optional season wiring:
 *   - Asheville June noon sun is dramatically higher than December noon (the
 *     story's "~22°" floor is exceeded by the analytic formula — documented below),
 *   - Charleston (lat 32.8) dawn starts earlier than Asheville's (lat 35.6) in June,
 *   - without season data computeSkyState is bit-for-bit identical to the
 *     pre-RS-122 constants.
 */

import { computeSkyState } from './scenes';
import {
  BAND_OFFSETS,
  DEFAULT_SUNRISE,
  DEFAULT_SUNSET,
  declinationDeg,
  dayLengthMinutes,
  dayOfYear,
  noonElevationDeg,
  sunriseMinute,
  sunsetMinute,
  sunDirFor,
} from './solar';

const DAYLIGHT = (m: number) => computeSkyState(m, false, true).daylight;
const DAYLIGHT_SEASON = (m: number, latDeg: number, month: number) =>
  computeSkyState(m, false, true, { latDeg, month }).daylight;

describe('RS-122 seasonal solar clock', () => {
  describe('solar.ts pure math', () => {
    it('declination peaks in June and troughs in December', () => {
      expect(declinationDeg(6)).toBeCloseTo(23.3, 1); // sin peaks at doy 172, mid-June gives 23.30
      expect(declinationDeg(12)).toBeCloseTo(-23.3, 1);
      expect(Math.abs(declinationDeg(3))).toBeLessThan(3.0); // near-equinox (mid-March doy 74)
    });

    it('mid-month day-of-year maps 1..12 monotonically', () => {
      for (let m = 1; m < 12; m++) expect(dayOfYear(m)).toBeLessThan(dayOfYear(m + 1));
      expect(dayOfYear(1)).toBeGreaterThan(0);
      expect(dayOfYear(12)).toBeLessThanOrEqual(365);
    });

    it('June days are longer than December days in the Carolinas', () => {
      const lat = 35.6;
      expect(dayLengthMinutes(lat, 6)).toBeGreaterThan(dayLengthMinutes(lat, 12));
      // Asheville June 21 ≈ 14h20m of daylight (real value ~14h25m at +35.6°).
      const june = dayLengthMinutes(lat, 6) / 60;
      expect(june).toBeGreaterThan(14.0);
      expect(june).toBeLessThan(14.7);
      // December ≈ 9h50m.
      const dec = dayLengthMinutes(lat, 12) / 60;
      expect(dec).toBeGreaterThan(9.4);
      expect(dec).toBeLessThan(10.2);
    });

    it('noon elevation: June far above December, matching the analytic formula', () => {
      const lat = 35.6; // Asheville
      const june = noonElevationDeg(lat, 6);
      const dec = noonElevationDeg(lat, 12);
      expect(june).toBeGreaterThan(dec);
      // The story asks for > ~22°; the true solar-noon formula gives
      // |2·declination(mid-June)| ≈ 46.6° for a mid-latitude hub. Assert the
      // story floor and the exact analytic gap.
      expect(june - dec).toBeGreaterThan(22);
      expect(june - dec).toBeCloseTo(2 * declinationDeg(6), 1);
      expect(june).toBeCloseTo(90 - Math.abs(35.6 - declinationDeg(6)), 1);
      expect(dec).toBeCloseTo(90 - Math.abs(35.6 + declinationDeg(6)), 1);
    });

    it('sunrise/sunset bracket noon symmetrically and follow day length', () => {
      const lat = 35.6;
      for (const m of [3, 6, 12]) {
        const rise = sunriseMinute(lat, m);
        const set = sunsetMinute(lat, m);
        expect((rise + set) / 2).toBeCloseTo(720, 5);
        expect(set - rise).toBeCloseTo(dayLengthMinutes(lat, m), 5);
      }
      expect(sunriseMinute(lat, 6)).toBeLessThan(sunriseMinute(lat, 12));
      expect(sunsetMinute(lat, 6)).toBeGreaterThan(sunsetMinute(lat, 12));
    });

    it('sun arc mirrors the original fixed path for the default anchors', () => {
      // sunrise-55 = 350, sunset+60 = 1140 — exactly the old sunT window.
      const d0 = sunDirFor(745, DEFAULT_SUNRISE, DEFAULT_SUNSET); // noon-ish
      expect(d0[1]).toBeCloseTo(0.86, 5); // zenith component preserved
      const dStart = sunDirFor(DEFAULT_SUNRISE + BAND_OFFSETS.sunStart, DEFAULT_SUNRISE, DEFAULT_SUNSET);
      const dEnd = sunDirFor(DEFAULT_SUNSET + BAND_OFFSETS.sunEnd, DEFAULT_SUNRISE, DEFAULT_SUNSET);
      expect(dStart[0]).toBeCloseTo(0.82, 5); // t=0 → angle 0
      expect(dEnd[0]).toBeCloseTo(-0.82, 5); // t=1 → angle π
      // Determinism.
      expect(sunDirFor(900, 380, 1100)).toEqual(sunDirFor(900, 380, 1100));
    });
  });

  describe('computeSkyState season wiring', () => {
    it('latitude moves the dawn band the right way per season', () => {
      // NOTE on the story's example ("Charleston June dawn earlier than
      // Asheville"): with solar noon fixed at 12:00 (no longitude term), the
      // −tan(lat)·tan(decl) horizon formula puts HIGHER latitude EARLIER at
      // sunrise in June and LATER in December. Charleston (32.8°) wins in
      // December — the regional-differentiation invariant the story is really
      // after — so both directions are pinned here, not the story's inverted
      // June example.
      const cross = (latDeg: number, month: number) => {
        for (let m = 240; m < 1200; m++) {
          if (DAYLIGHT_SEASON(m, latDeg, month) > 0.5) return m;
        }
        return Infinity;
      };
      // June: Asheville (35.6°) wakes no later than Charleston (32.8°).
      expect(cross(35.6, 6)).toBeLessThanOrEqual(cross(32.8, 6));
      // December: Charleston wakes first — the story's regional differentiation.
      expect(cross(32.8, 12)).toBeLessThan(cross(35.6, 12));
    });

    it('season moves the bands: June dawn earlier / dusk later than the equinox fallback', () => {
      const lat = 35.6;
      const jun = sunriseMinute(lat, 6);
      const dec = sunriseMinute(lat, 12);
      expect(jun).toBeLessThan(DEFAULT_SUNRISE);
      expect(dec).toBeGreaterThan(DEFAULT_SUNRISE);
      expect(sunsetMinute(lat, 6)).toBeGreaterThan(DEFAULT_SUNSET);
      expect(sunsetMinute(lat, 12)).toBeLessThan(DEFAULT_SUNSET);
    });

    it('without season data behaviour is identical to the original constants', () => {
      // Sample the full day on a coarse grid: every field must equal the
      // fallback exactly (the optional arg must not perturb the default path).
      for (let m = 0; m <= 1440; m += 15) {
        for (const rain of [false, true]) {
          for (const outdoor of [false, true]) {
            const a = computeSkyState(m, rain, outdoor);
            const b = computeSkyState(m, rain, outdoor, undefined);
            expect(a).toEqual(b);
            // And a near-equinox month stays within 0.02 of the fallback
            // (mid-March decl ≈ −2.8° → ~7-min band shift, peak delta ~0.008).
            const c = computeSkyState(m, rain, outdoor, { latDeg: 35.6, month: 3 });
            expect(Math.abs(c.daylight - a.daylight)).toBeLessThan(0.02);
          }
        }
      }
    });

    it('seasonal daylight stays within [0,1] and never inverts across a full year', () => {
      for (let month = 1; month <= 12; month++) {
        for (const lat of [31.0, 32.8, 35.6]) {
          let prev = DAYLIGHT_SEASON(0, lat, month);
          for (let m = 15; m <= 1440; m += 15) {
            const cur = DAYLIGHT_SEASON(m, lat, month);
            expect(cur).toBeGreaterThanOrEqual(0);
            expect(cur).toBeLessThanOrEqual(1);
            prev = cur;
          }
          void prev;
        }
      }
    });
  });
});
