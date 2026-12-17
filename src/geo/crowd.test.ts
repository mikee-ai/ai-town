import { crowdHash, isPublicOutdoorScene, pickIncidentalCrowd, type CrowdCandidate } from './crowd';

const neighbors = (states: string[]): CrowdCandidate[] =>
  states.map((state, i) => ({
    idx: i + 1,
    channelNumber: 100 + i,
    name: `Resident ${i + 1}`,
    color: '#d8ff3e',
    state,
  }));

describe('incidental crowd (Story A4)', () => {
  test('public outdoor venues are crowd scenes; home is not', () => {
    expect(isPublicOutdoorScene({ state: 'walking' })).toBe(true);
    expect(isPublicOutdoorScene({ state: 'at', kind: 'park' })).toBe(true);
    expect(isPublicOutdoorScene({ state: 'at', kind: 'market' })).toBe(true);
    expect(isPublicOutdoorScene({ state: 'at', kind: 'attraction' })).toBe(true);
    expect(isPublicOutdoorScene({ state: 'at', kind: 'community' })).toBe(true);
    expect(isPublicOutdoorScene({ state: 'at', kind: 'library' })).toBe(false);
    expect(isPublicOutdoorScene({ state: 'at', kind: 'office' })).toBe(false);
    expect(isPublicOutdoorScene({ state: 'home' })).toBe(false);
  });

  test('no crowd at night, whatever the venue', () => {
    for (const sceneKind of ['park', 'market', 'attraction', 'community', 'street']) {
      expect(
        pickIncidentalCrowd({
          candidates: neighbors(Array(20).fill('at')),
          selfIdx: 7,
          daylight: 0.1,
          sceneKind,
          sceneState: 'at',
          nowMin: 180, // 3 AM
        }),
      ).toEqual([]);
    }
  });

  test('no crowd indoors or at home, even in daylight', () => {
    for (const [sceneState, sceneKind] of [
      ['at', 'library'],
      ['at', 'office'],
      ['at', 'gym'],
      ['home', 'home'],
    ]) {
      expect(
        pickIncidentalCrowd({
          candidates: neighbors(Array(20).fill('at')),
          selfIdx: 3,
          daylight: 1,
          sceneKind,
          sceneState,
          nowMin: 900,
        }),
      ).toEqual([]);
    }
  });

  test('daytime park yields 3–5 walkers, none of them the star, none home', () => {
    const candidates = neighbors([
      'at',
      'home',
      'walking',
      'at',
      'home',
      'at',
      'at',
      'home',
      'walking',
      'at',
      'at',
      'home',
      'at',
      'at',
    ]);
    const picked = pickIncidentalCrowd({
      candidates,
      selfIdx: 5,
      daylight: 1,
      sceneKind: 'park',
      sceneState: 'at',
      nowMin: 900,
    });
    expect(picked.length).toBeGreaterThanOrEqual(3);
    expect(picked.length).toBeLessThanOrEqual(5);
    expect(picked.every((p) => p.incidental && p.pose === 'walk')).toBe(true);
    expect(picked.some((p) => p.idx === 5)).toBe(false);
    const homeIdx = new Set(candidates.filter((c) => c.state === 'home').map((c) => c.idx));
    expect(picked.some((p) => homeIdx.has(p.idx))).toBe(false);
    expect(new Set(picked.map((p) => p.idx)).size).toBe(picked.length);
  });

  test('deterministic for the same seed and stable inside a 15-minute bucket', () => {
    const candidates = neighbors(Array(30).fill('at'));
    const run = (nowMin: number) =>
      pickIncidentalCrowd({
        candidates,
        selfIdx: 11,
        daylight: 1,
        sceneKind: 'street',
        sceneState: 'walking',
        nowMin,
      }).map((p) => p.idx);
    expect(run(900)).toEqual(run(900));
    expect(run(900)).toEqual(run(914)); // same 15-min bucket → same crowd
    expect(crowdHash(11 * 31 + Math.floor(900 / 15))).toBe(crowdHash(11 * 31 + 60));
  });

  test('crowd rotates across buckets instead of freezing', () => {
    const candidates = neighbors(Array(40).fill('at'));
    const at = (nowMin: number) =>
      pickIncidentalCrowd({
        candidates,
        selfIdx: 11,
        daylight: 1,
        sceneKind: 'street',
        sceneState: 'walking',
        nowMin,
      })
        .map((p) => p.idx)
        .join(',');
    const buckets = new Set([0, 15, 30, 45, 60, 75].map((m) => at(900 + m)));
    expect(buckets.size).toBeGreaterThan(1);
  });

  test('falls back to nobody when there is only the star on screen', () => {
    expect(
      pickIncidentalCrowd({
        candidates: [{ idx: 4, channelNumber: 4, name: 'Solo', color: '#fff', state: 'at' }],
        selfIdx: 4,
        daylight: 1,
        sceneKind: 'park',
        sceneState: 'at',
        nowMin: 900,
      }),
    ).toEqual([]);
  });
});
