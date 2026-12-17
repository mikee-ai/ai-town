import { wardrobeFor } from './wardrobe';

describe('weather-weighted wardrobe (Story A6)', () => {
  test('null weather is inert — no coat, no scarf, no sweat/fan, default sway', () => {
    const w = wardrobeFor(undefined, undefined, false);
    expect(w).toEqual({
      coat: false,
      scarf: false,
      sweat: false,
      fan: false,
      lean: 0,
      swayMultiplier: 1,
      swayFrequency: 1.4,
    });
  });

  test('cold snap (<45°F) adds coat + scarf but never heat props', () => {
    const w = wardrobeFor(38, 6, false);
    expect(w.coat).toBe(true);
    expect(w.scarf).toBe(true);
    expect(w.sweat).toBe(false);
    expect(w.fan).toBe(false);
  });

  test('rain forces the coat even in mild weather', () => {
    expect(wardrobeFor(72, 5, true).coat).toBe(true);
    expect(wardrobeFor(72, 5, false).coat).toBe(false);
  });

  test('heat (>88°F) adds sweat + fan without a coat', () => {
    const w = wardrobeFor(95, 3, false);
    expect(w.sweat).toBe(true);
    expect(w.fan).toBe(true);
    expect(w.coat).toBe(false);
  });

  test('thresholds are exclusive at the boundaries', () => {
    expect(wardrobeFor(45, 5).scarf).toBe(false);
    expect(wardrobeFor(88, 5).sweat).toBe(false);
    expect(wardrobeFor(50, 18).lean).toBe(0);
    expect(wardrobeFor(50, 19).lean).toBeGreaterThan(0);
  });

  test('wind past 18 mph leans the walk and doubles the outdoor sway, capped', () => {
    const breezy = wardrobeFor(60, 12);
    const gale = wardrobeFor(60, 30);
    expect(breezy.swayMultiplier).toBe(1);
    expect(gale.swayMultiplier).toBe(1.85);
    expect(gale.swayFrequency).toBe(2.6);
    expect(gale.lean).toBeCloseTo(0.07 + 12 * 0.006, 5);
    expect(wardrobeFor(60, 120).lean).toBe(0.15);
  });
});
