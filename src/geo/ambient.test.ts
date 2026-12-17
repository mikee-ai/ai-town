import {
  AmbientSoundEngine,
  computeAmbientMix,
  computeAmbientProfile,
  isStormWeather,
  normalizeAmbientKind,
  resolveAmbientKind,
  thunderRumbleSpecForStep,
} from './ambient';

describe('ambient scene profile & night/weather mix (Stories A3, EC3, EW1, EW2, EH3)', () => {
  test('park in daylight activates birds and breeze, quiet at night with crickets', () => {
    const day = computeAmbientProfile({
      kind: 'park',
      isRaining: false,
      isDaylight: true,
      daylightLevel: 1,
      windMph: 14,
    });
    expect(day.scene).toBe('park');
    expect(day.birdsActive).toBe(true);
    expect(day.cricketsGain).toBe(0);
    expect(day.breezeGain).toBeGreaterThan(0.1);
    expect(day.masterGain).toBeGreaterThan(0.3);

    const night = computeAmbientProfile({
      kind: 'park',
      isRaining: false,
      isDaylight: false,
      daylightLevel: 0,
      windMph: 4,
    });
    expect(night.birdsActive).toBe(false);
    expect(night.cricketsGain).toBeGreaterThan(0.2);
    expect(night.masterGain).toBeLessThan(day.masterGain);
  });

  test('cafe activates espresso hiss, murmur, and clinks; restaurant has louder murmur', () => {
    const cafe = computeAmbientProfile({
      kind: 'cafe',
      isRaining: false,
      isDaylight: true,
      daylightLevel: 0.9,
    });
    expect(cafe.hissGain).toBeGreaterThan(0.05);
    expect(cafe.clinksActive).toBe(true);
    expect(cafe.murmurGain).toBeGreaterThan(0.1);

    const restaurant = computeAmbientProfile({
      kind: 'restaurant',
      isRaining: false,
      isDaylight: true,
      daylightLevel: 0.9,
    });
    expect(restaurant.murmurGain).toBeGreaterThanOrEqual(0.18);
    expect(restaurant.clinksActive).toBe(true);
  });

  test('rain activates rain layer and suppresses birds/crickets', () => {
    const rainyPark = computeAmbientProfile({
      kind: 'park',
      isRaining: true,
      isDaylight: false,
      daylightLevel: 0,
    });
    expect(rainyPark.rainGain).toBeGreaterThan(0.4);
    expect(rainyPark.birdsActive).toBe(false);
    expect(rainyPark.cricketsGain).toBe(0);
  });

  test('resolveAmbientKind falls back to hub.places lookup by placeId', () => {
    expect(normalizeAmbientKind('LIBRARY')).toBe('library');
    expect(
      resolveAmbientKind(
        { state: 'at', placeId: 'p-1' },
        [
          { id: 'p-1', kind: 'cafe' },
          { id: 'p-2', kind: 'market' },
        ],
      ),
    ).toBe('cafe');
    expect(resolveAmbientKind({ state: 'walking' }, [])).toBe('street');
    expect(resolveAmbientKind({ state: 'home' }, [])).toBe('home');
  });

  test('EC3: closed venues and sleeping residents drop interior murmur/hiss/clinks to 0 with smooth fade', () => {
    const closedCafe = computeAmbientMix({
      kind: 'cafe',
      isRaining: false,
      isDaylight: false,
      daylightLevel: 0,
      isClosed: true,
    });
    expect(closedCafe.murmurGain).toBe(0);
    expect(closedCafe.hissGain).toBe(0);
    expect(closedCafe.clinksActive).toBe(false);
    expect(closedCafe.interiorFadeTc).toBeGreaterThan(0.5);

    const closedBar = computeAmbientMix({
      kind: 'bar',
      isRaining: false,
      isDaylight: false,
      daylightLevel: 0,
      isClosed: true,
    });
    expect(closedBar.murmurGain).toBe(0);
    expect(closedBar.clinksActive).toBe(false);

    const sleepingHome = computeAmbientMix({
      kind: 'home',
      isRaining: false,
      isDaylight: false,
      daylightLevel: 0,
      isAsleep: true,
    });
    expect(sleepingHome.murmurGain).toBe(0);
    expect(sleepingHome.cricketsGain).toBeGreaterThan(0);
  });

  test('EW1 + EC3: fogLevel lowers distant lowpass cutoff and applies -3 dB (~0.71x) outdoor muffle', () => {
    const clearStreet = computeAmbientMix({
      kind: 'street',
      isRaining: false,
      isDaylight: true,
      daylightLevel: 0.5,
      windMph: 6,
      fogLevel: 0,
    });
    const foggyStreet = computeAmbientMix({
      kind: 'street',
      isRaining: false,
      isDaylight: true,
      daylightLevel: 0.5,
      windMph: 6,
      fogLevel: 1,
    });

    expect(foggyStreet.distantLowpassHz).toBeLessThan(clearStreet.distantLowpassHz);
    expect(foggyStreet.breezeCutoffHz).toBeLessThan(clearStreet.breezeCutoffHz);
    expect(foggyStreet.fogMuffleFactor).toBeCloseTo(0.7079, 3);
    expect(foggyStreet.breezeGain / clearStreet.breezeGain).toBeCloseTo(0.7079, 2);
    expect(foggyStreet.murmurGain / clearStreet.murmurGain).toBeCloseTo(0.7079, 2);
  });

  test('EW2 + EH3: stormActive gates deterministic thunder specs without instantiating AudioContext pre-gesture; dawnBirds activates pre-sunrise chirps', () => {
    expect(isStormWeather(95, 'Clear')).toBe(true);
    expect(isStormWeather(61, 'Heavy thunderstorm')).toBe(true);
    expect(isStormWeather(61, 'Light rain')).toBe(false);

    const specA = thunderRumbleSpecForStep(3, 5);
    const specB = thunderRumbleSpecForStep(3, 5);
    expect(specA).toEqual(specB);
    expect(specA.cutoffHz).toBeGreaterThanOrEqual(100);
    expect(specA.cutoffHz).toBeLessThanOrEqual(180);

    const stormMix = computeAmbientMix({
      kind: 'street',
      isRaining: true,
      isDaylight: false,
      daylightLevel: 0,
      stormActive: true,
    });
    expect(stormMix.thunderActive).toBe(true);
    expect(stormMix.rainGain).toBeGreaterThan(0.4);
    expect(stormMix.birdsActive).toBe(false);

    const dawnPark = computeAmbientMix({
      kind: 'park',
      isRaining: false,
      isDaylight: false,
      daylightLevel: 0.12,
      dawnBirds: true,
    });
    expect(dawnPark.birdsActive).toBe(true);

    // Never instantiates AudioContext before explicit user start() gesture
    const engine = new AmbientSoundEngine();
    engine.update({
      kind: 'street',
      isRaining: true,
      isDaylight: false,
      stormActive: true,
    });
    expect(engine.isRunning()).toBe(false);
    expect(engine.getCurrentProfile()?.thunderActive).toBe(true);
  });
});
