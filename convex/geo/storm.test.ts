import { isSevere, nearestIndoor, outdoorCast, waterfrontPlace } from './storm';

/** E3 — storm director, exercised against stubbed weather/schedule rows only. */

const HUB_PLACES = [
  { name: 'Harbor Park', kind: 'park', lat: 32.78, lng: -79.93 },
  { name: 'Waterfront Landing', kind: 'attraction', lat: 32.781, lng: -79.929 },
  { name: 'Main Street Office', kind: 'office', lat: 32.778, lng: -79.931 },
  { name: 'Corner Cafe', kind: 'cafe', lat: 32.779, lng: -79.93 },
];

describe('storm director (E3)', () => {
  it('detects severe weather from thunderstorm codes and gust thresholds only', () => {
    expect(isSevere({ weatherCode: 95, windMph: 12 })).toBe(true); // thunderstorm
    expect(isSevere({ weatherCode: 96, windMph: 8 })).toBe(true); // storms
    expect(isSevere({ weatherCode: 61, windMph: 30 })).toBe(true); // gusts > 25
    expect(isSevere({ weatherCode: 61, windMph: 12 })).toBe(false); // plain rain
    expect(isSevere({ weatherCode: 0, windMph: 4 })).toBe(false); // clear
    expect(isSevere({ weatherCode: 80, windMph: 25 })).toBe(false); // exactly at threshold stays calm
  });

  it('reroutes to the nearest REAL indoor venue, never an invented one', () => {
    const shelter = nearestIndoor(HUB_PLACES, { lat: 32.7805, lng: -79.9295 });
    expect(shelter?.name).toBe('Corner Cafe'); // closest indoor to the harbor stop
    expect(HUB_PLACES.some((p) => p.name === shelter?.name)).toBe(true);
  });

  it('post-storm cleanup targets a real waterfront/greenway place', () => {
    const spot = waterfrontPlace(HUB_PLACES);
    expect(spot).not.toBeNull();
    expect(HUB_PLACES.map((p) => p.name)).toContain(spot!.name);
  });

  it('casts only residents whose real schedules include outdoor stops', () => {
    const roster = [
      { idx: 1, name: 'Outdoorsy Person', day: [{ kind: 'park' }], weekendDay: [] },
      { idx: 2, name: 'Homebody', day: [{ kind: 'home' }], weekendDay: [] },
      { idx: 3, name: 'Office Worker', day: [{ kind: 'office' }, { kind: 'cafe' }], weekendDay: [] },
      { idx: 4, name: 'Trail Steward', day: [{ kind: 'office' }], weekendDay: [{ kind: 'park' }] },
    ];
    const cast = outdoorCast(roster as never);
    expect(cast.map((c) => c.name)).toEqual(['Outdoorsy Person', 'Trail Steward']);
  });
});
