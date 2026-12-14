import { mixHex, roomPaletteFor, sceneryFor } from './scenery';

describe('room palettes (location realism)', () => {
  test('every venue kind in the sim resolves to a distinct floor treatment', () => {
    const patterns = new Map<string, string>();
    for (const k of [
      'home', 'cafe', 'bakery', 'restaurant', 'bar', 'library', 'bookstore', 'museum',
      'culture', 'gym', 'office', 'school', 'health', 'hotel', 'market', 'grocery',
      'shop', 'church', 'community',
    ]) {
      const p = roomPaletteFor(k);
      patterns.set(k, p.floorPattern);
      expect(p.wallTop).toMatch(/^#[0-9a-f]{6}$/i);
      expect(p.floorTop).toMatch(/^#[0-9a-f]{6}$/i);
    }
    // at least four different floor materials across the roster
    expect(new Set(patterns.values()).size).toBeGreaterThanOrEqual(4);
    expect(patterns.get('health')).toBe('tile');
    expect(patterns.get('gym')).toBe('concrete');
    expect(patterns.get('office')).toBe('carpet');
    expect(patterns.get('library')).toBe('planks');
    expect(patterns.get('church')).toBe('stone');
  });

  test('clinical venues are cooler than bakeries', () => {
    expect(roomPaletteFor('health').warmth).toBeLessThan(0.3);
    expect(roomPaletteFor('bakery').warmth).toBeGreaterThan(0.8);
  });

  test('unknown or missing kinds fall back to the neutral room, never crash', () => {
    const fallback = roomPaletteFor('nonexistent-place');
    expect(fallback.floorPattern).toBe('planks');
    expect(roomPaletteFor(undefined).wallTop).toBe(fallback.wallTop);
    expect(roomPaletteFor(null).wallTop).toBe(fallback.wallTop);
  });
});

describe('town scenery from real hub geography', () => {
  test('the 15 real Carolinas hubs resolve to grounded families', () => {
    // rows copied from geo/queries:hubs (slug, region, city, lat, lng)
    const hubs = [
      ['asheville', 'Western North Carolina', 35.594, -82.551, 'mountain', 'ridge'],
      ['ballantyne', 'South Charlotte', 35.059, -80.852, 'piedmont', 'fields'],
      ['beaufort', 'South Carolina Lowcountry', 32.431, -80.669, 'coast', 'marsh'],
      ['bluffton', 'Hilton Head gateway', 32.237, -80.860, 'coast', 'marsh'],
      ['charleston', 'Charleston peninsula', 32.780, -79.931, 'coast', 'marsh'],
      ['dilworth', 'Dilworth, Charlotte', 35.211, -80.857, 'piedmont', 'fields'],
      ['columbia', 'Midlands, South Carolina', 34.004, -81.034, 'midlands', 'pines'],
      ['fort-mill', 'York County, South Carolina', 35.007, -80.945, 'piedmont', 'fields'],
      ['greenville', 'Upstate South Carolina', 34.852, -82.397, 'piedmont', 'fields'],
      ['lake-norman', 'Lake Norman, north of Charlotte', 35.474, -80.892, 'lake', 'water'],
      ['monroe', 'Union County, North Carolina', 34.981, -80.550, 'piedmont', 'fields'],
      ['mount-pleasant', 'East Cooper, South Carolina', 32.793, -79.879, 'coast', 'marsh'],
      ['spartanburg', 'Upstate South Carolina', 34.950, -81.932, 'piedmont', 'fields'],
      ['summerville', 'Dorchester County, South Carolina', 33.021, -80.173, 'lowcountry', 'oaks'],
      ['weddington', 'Union County, North Carolina', 35.027, -80.763, 'piedmont', 'fields'],
    ] as const;

    for (const [slug, region, lat, lng, family, horizon] of hubs) {
      const s = sceneryFor({ slug, region, lat, lng });
      expect([slug, s.family]).toEqual([slug, family]);
      expect([slug, s.horizon]).toEqual([slug, horizon]);
      expect(s.skyTop).toMatch(/^#[0-9a-f]{6}$/i);
    }
  });

  test('water only where a real water body is on the horizon', () => {
    expect(sceneryFor({ region: 'Charleston peninsula', lat: 32.78, lng: -79.93 }).hasWater).toBe(true);
    expect(sceneryFor({ region: 'Lake Norman, north of Charlotte', lat: 35.47, lng: -80.89 }).hasWater).toBe(true);
    expect(sceneryFor({ region: 'Western North Carolina', lat: 35.59, lng: -82.55 }).hasWater).toBe(false);
    expect(sceneryFor({ region: 'Upstate South Carolina', lat: 34.85, lng: -82.4 }).hasWater).toBe(false);
  });

  test('mountains get steep roofs, midlands get shallow ones', () => {
    const mtn = sceneryFor({ region: 'Western North Carolina', lat: 35.59, lng: -82.55 });
    const mid = sceneryFor({ region: 'Midlands, South Carolina', lat: 34.0, lng: -81.03 });
    expect(mtn.roofPitch).toBeGreaterThan(mid.roofPitch);
  });

  test('coordinates decide when the region text is missing or unhelpful', () => {
    expect(sceneryFor({ lat: 32.2, lng: -80.8 }).family).toBe('coast');       // far-east longitude
    expect(sceneryFor({ lat: 32.9, lng: -80.5 }).family).toBe('lowcountry');  // southern, inland
    expect(sceneryFor({ lat: 35.5, lng: -82.5 }).family).toBe('mountain');    // high latitude
    expect(sceneryFor({ lat: 35.0, lng: -80.9 }).family).toBe('piedmont');    // everything else
    expect(sceneryFor({}).family).toBe('piedmont');                            // no data at all
  });

  test('mixHex interpolates in sRGB and clamps', () => {
    expect(mixHex('#000000', '#ffffff', 0)).toBe('#000000');
    expect(mixHex('#000000', '#ffffff', 1)).toBe('#ffffff');
    expect(mixHex('#000000', '#ffffff', 0.5)).toBe('#808080');
    expect(mixHex('#ff0000', '#00ff00', 2)).toBe('#00ff00');
  });
});
