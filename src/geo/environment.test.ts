import {
  computeFogLevel,
  curtainStateFor,
  environmentSnapshot,
  nightGarnishFor,
  regionKitFor,
  seasonForHub,
  solarCaptionFor,
  venueLightingRegime,
  venueOpenAt,
} from './environment';
import { sunriseMinute, sunsetMinute } from './stage3d/solar';

describe('Unified Environment Truth (EC1, EN4, EW1, EH2, EH3, EH4)', () => {
  test('EN4: venueLightingRegime handles overnight bar wrap, closingFade, bakery 4:45am preOpenPrep, and ±35m placeId jitter', () => {
    // Bar overnight wrap (16:00 -> 02:00 without placeId)
    const barPrime = venueLightingRegime({ kind: 'bar', minOfDay: 22 * 60 + 30 });
    expect(barPrime.isOpen).toBe(true);
    expect(barPrime.interiorGain).toBe(1.0);
    expect(barPrime.closingFade).toBe(1.0);

    const barPostMidnight = venueLightingRegime({ kind: 'bar', minOfDay: 1 * 60 });
    expect(barPostMidnight.isOpen).toBe(true);
    expect(barPostMidnight.interiorGain).toBe(1.0);

    const barClosing = venueLightingRegime({ kind: 'bar', minOfDay: 1 * 60 + 45 });
    expect(barClosing.isOpen).toBe(true);
    expect(barClosing.closingFade).toBe(0.6);
    expect(barClosing.interiorGain).toBe(0.6);

    const barClosed3am = venueLightingRegime({ kind: 'bar', minOfDay: 3 * 60 });
    expect(barClosed3am.isOpen).toBe(false);
    expect(barClosed3am.interiorGain).toBe(0.0);
    expect(curtainStateFor({ kind: 'bar', residentIdx: 4, minOfDay: 3 * 60 })).toBe('ajar');

    // Bakery 4:45am pre-open prep (opens 05:30, prep window [04:30, 05:30))
    const bakery3am = venueLightingRegime({ kind: 'bakery', minOfDay: 3 * 60 });
    expect(bakery3am.isOpen).toBe(false);
    expect(bakery3am.preOpenPrep).toBe(false);
    expect(bakery3am.interiorGain).toBe(0.0);

    const bakeryPrep = venueLightingRegime({ kind: 'bakery', minOfDay: 4 * 60 + 45 });
    expect(bakeryPrep.isOpen).toBe(false);
    expect(bakeryPrep.preOpenPrep).toBe(true);
    expect(bakeryPrep.interiorGain).toBe(0.45);

    const bakeryOpen = venueLightingRegime({ kind: 'bakery', minOfDay: 6 * 60 });
    expect(bakeryOpen.isOpen).toBe(true);
    expect(bakeryOpen.preOpenPrep).toBe(false);
    expect(bakeryOpen.interiorGain).toBe(1.0);

    // Deterministic per-place jitter in [-35, 35]
    for (let i = 0; i < 40; i++) {
      const a = venueLightingRegime({ kind: 'cafe', placeId: `place-${i}`, minOfDay: 360 });
      const b = venueLightingRegime({ kind: 'cafe', placeId: `place-${i}`, minOfDay: 360 });
      expect(a).toEqual(b);
      expect(a.jitterMin).toBeGreaterThanOrEqual(-35);
      expect(a.jitterMin).toBeLessThanOrEqual(35);
    }

    expect(venueOpenAt('bar', 1 * 60 + 15)).toBe(true);
    expect(venueOpenAt('bar', 2 * 60 + 30)).toBe(false);
  });

  test('EW1: computeFogLevel peaks around sunrise on calm coastal/mountain mornings and burns off by ~1.5h after sunrise / dry noon', () => {
    const chsSeason = seasonForHub('charleston', 3);
    const chsSunrise = sunriseMinute(chsSeason.latDeg, chsSeason.month);

    const chsDawnFog = computeFogLevel({
      hubSlug: 'charleston',
      minOfDay: chsSunrise,
      tempF: 56,
      isRaining: false,
      windMph: 3,
      month: 3,
    });
    const avlDawnFog = computeFogLevel({
      hubSlug: 'asheville',
      minOfDay: chsSunrise,
      tempF: 48,
      isRaining: false,
      windMph: 2,
      month: 3,
    });
    const cltDawnFog = computeFogLevel({
      hubSlug: 'charlotte',
      minOfDay: chsSunrise,
      tempF: 54,
      isRaining: false,
      windMph: 3,
      month: 3,
    });

    expect(chsDawnFog).toBeGreaterThan(0.65);
    expect(avlDawnFog).toBeGreaterThan(0.7);
    expect(chsDawnFog).toBeGreaterThan(cltDawnFog);

    // Burned off cleanly after +95 min (> 1.5h post-sunrise)
    const chsBurnedOff = computeFogLevel({
      hubSlug: 'charleston',
      minOfDay: chsSunrise + 95,
      tempF: 64,
      isRaining: false,
      windMph: 4,
      month: 3,
    });
    expect(chsBurnedOff).toBe(0);

    // Dry windy afternoon = 0
    const dryWindyNoon = computeFogLevel({
      hubSlug: 'charleston',
      minOfDay: 13 * 60,
      tempF: 78,
      isRaining: false,
      windMph: 14,
      month: 6,
    });
    expect(dryWindyNoon).toBe(0);

    // Strong morning wind disperses radiation fog
    const windyDawn = computeFogLevel({
      hubSlug: 'asheville',
      minOfDay: chsSunrise,
      tempF: 50,
      isRaining: false,
      windMph: 14,
      month: 3,
    });
    expect(windyDawn).toBe(0);
  });

  test('EH4: solarCaptionFor formats pre-sunrise, golden hour, post-sunset, and deep night cleanly', () => {
    const season = seasonForHub('beaufort', 12);
    const rise = sunriseMinute(season.latDeg, season.month);
    const set = sunsetMinute(season.latDeg, season.month);

    const preRise = solarCaptionFor('beaufort', rise - 28, 12);
    expect(preRise).toBe('sunrise in 28m');

    const goldenDusk = solarCaptionFor('beaufort', set - 25, 12);
    expect(goldenDusk).toMatch(/^golden hour · sunset \d{1,2}:\d{2} PM$/);

    const postSet = solarCaptionFor('beaufort', set + 24, 12);
    expect(postSet).toBe('sunset 24m ago');

    const deepNight = solarCaptionFor('beaufort', 180, 12);
    expect(deepNight).toMatch(/^deep night · sunrise \d{1,2}:\d{2} AM$/);
  });

  test('EH2: nightGarnishFor hits target distributions (60% ±10% clock LED, 20% ±8% nightlight, 10% ±6% TV) and blue hour', () => {
    const N = 200;
    let clockCount = 0;
    let nightlightCount = 0;
    let tvCount = 0;
    for (let i = 0; i < N; i++) {
      const g = nightGarnishFor(i, 180);
      if (g.hasAlarmClockLed) clockCount++;
      if (g.hasNightlight) nightlightCount++;
      if (g.sleepsWithTvOn) tvCount++;
      expect(g.lateFridgeMinute).toBeGreaterThanOrEqual(150);
      expect(g.lateFridgeMinute).toBeLessThan(240);
      expect(g.blueHourFactor).toBe(0);
    }

    const clockPct = clockCount / N;
    const nightlightPct = nightlightCount / N;
    const tvPct = tvCount / N;
    expect(clockPct).toBeGreaterThanOrEqual(0.5);
    expect(clockPct).toBeLessThanOrEqual(0.7);
    expect(nightlightPct).toBeGreaterThanOrEqual(0.12);
    expect(nightlightPct).toBeLessThanOrEqual(0.28);
    expect(tvPct).toBeGreaterThanOrEqual(0.04);
    expect(tvPct).toBeLessThanOrEqual(0.16);

    // Blue hour rises in pre-dawn twilight
    const dawnGarnish = nightGarnishFor(7, 385);
    expect(dawnGarnish.blueHourFactor).toBeGreaterThan(0.5);
  });

  test('EC1: environmentSnapshot is deterministic, memoized, and unifies solar, curtains, lamps, fog & venue state', () => {
    const opts = {
      hubSlug: 'asheville',
      kind: 'home',
      residentIdx: 11,
      minOfDay: 180,
      month: 1,
      tempF: 36,
      isRaining: false,
      windMph: 3,
      sleeping: true,
    } as const;

    const snapA = environmentSnapshot(opts);
    const snapB = environmentSnapshot({ ...opts });
    expect(snapA).toBe(snapB); // exact memoized reference
    expect(snapA.isDaylight).toBe(false);
    expect(snapA.daylight).toBe(0);
    expect(snapA.lampFactor).toBe(1);
    expect(snapA.roomLighting).toBe('lights_out');
    expect(['closed', 'ajar']).toContain(snapA.curtainState);
    expect(regionKitFor('asheville').zone).toBe('mountain');
  });
});
