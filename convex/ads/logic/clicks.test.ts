import { describe, expect, test } from 'bun:test';
import { CLICK_WINDOW_MS, clickEligible } from './clicks';

const NOW = Date.UTC(2026, 11, 14, 15, 0, 0);
const MIN = 60 * 1000;

describe('clicks — a click must follow an impression', () => {
  test('the window is thirty minutes', () => {
    expect(CLICK_WINDOW_MS).toBe(30 * MIN);
  });

  test('a click with no impression is refused, so a stranger cannot bill a budget', () => {
    expect(clickEligible({ lastImpressionAtMs: null, nowMs: NOW })).toEqual({
      ok: false,
      reason: 'no_impression',
    });
  });

  test('a click inside the window is billable', () => {
    expect(clickEligible({ lastImpressionAtMs: NOW - 4 * MIN, nowMs: NOW })).toEqual({ ok: true });
  });

  test('a click after the window is refused', () => {
    expect(clickEligible({ lastImpressionAtMs: NOW - 31 * MIN, nowMs: NOW })).toEqual({
      ok: false,
      reason: 'click_too_late',
    });
  });

  test('a click from the future is refused rather than trusted', () => {
    expect(clickEligible({ lastImpressionAtMs: NOW + MIN, nowMs: NOW })).toEqual({
      ok: false,
      reason: 'click_too_late',
    });
  });
});
