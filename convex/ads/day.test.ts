import { describe, expect, test } from 'bun:test';
import { easternDayKey } from './day';

describe('day — the budget bucket rolls at Eastern midnight', () => {
  test('an instant before Eastern midnight is the previous day', () => {
    // 2026-12-14T04:59:00Z is 2026-12-13 23:59 in New York.
    expect(easternDayKey(Date.UTC(2026, 11, 14, 4, 59, 0))).toBe('2026-12-13');
  });

  test('one minute later is the new day', () => {
    expect(easternDayKey(Date.UTC(2026, 11, 14, 5, 0, 0))).toBe('2026-12-14');
  });

  test('the middle of a summer day is stable', () => {
    expect(easternDayKey(Date.UTC(2026, 6, 4, 16, 0, 0))).toBe('2026-07-04');
  });

  test('a day key is always zero padded so string compare is date compare', () => {
    expect(easternDayKey(Date.UTC(2026, 0, 5, 17, 0, 0))).toBe('2026-01-05');
    expect('2026-01-05' < '2026-01-10').toBe(true);
  });
});
