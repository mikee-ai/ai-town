import { describe, expect, test } from 'bun:test';
import {
  EST_CTR,
  MIN_ECPM_MICROS,
  PLACEMENT_KINDS,
  PLACEMENT_LABEL,
  PLACEMENT_MULTIPLIER,
  ecpmMicros,
  impressionCostMicros,
} from './pricing';

describe('pricing — placement catalogue', () => {
  test('every placement kind has a multiplier and a label', () => {
    for (const kind of PLACEMENT_KINDS) {
      expect(PLACEMENT_MULTIPLIER[kind]).toBeGreaterThan(0);
      expect(PLACEMENT_LABEL[kind].length).toBeGreaterThan(0);
    }
  });

  test('a product seed is worth more than a ticker slot', () => {
    expect(PLACEMENT_MULTIPLIER.product_seed).toBeGreaterThan(PLACEMENT_MULTIPLIER.ticker);
    expect(PLACEMENT_MULTIPLIER.tv_bumper).toBe(1.5);
    expect(PLACEMENT_MULTIPLIER.ticker).toBe(0.5);
  });

  test('the reserve price bills 100 micros per impression', () => {
    expect(MIN_ECPM_MICROS).toBe(100_000);
    // The multiplier already ranked the bid; applying it again here would double-charge.
    expect(impressionCostMicros(MIN_ECPM_MICROS, 'ticker')).toBe(100);
    expect(impressionCostMicros(MIN_ECPM_MICROS, 'billboard')).toBe(100);
  });
});

describe('pricing — eCPM', () => {
  test('a cpm bid is ranked at bid times the placement multiplier', () => {
    const bid = { objective: 'cpm' as const, bidMicros: 2_000_000 };
    expect(ecpmMicros(bid, 'billboard')).toBe(2_000_000);
    expect(ecpmMicros(bid, 'tv_bumper')).toBe(3_000_000);
    expect(ecpmMicros(bid, 'ticker')).toBe(1_000_000);
  });

  test('a cpc bid is ranked at bid times the estimated click rate over a thousand impressions', () => {
    const bid = { objective: 'cpc' as const, bidMicros: 200_000 };
    expect(EST_CTR).toBe(0.005);
    // 200_000 micros per click * 0.005 clicks per impression * 1000 impressions
    expect(ecpmMicros(bid, 'billboard')).toBe(1_000_000);
  });

  test('an under-reserve bid stays rankable but cannot win', () => {
    const fee = { objective: 'cpm' as const, bidMicros: 50_000 }; // $0.05 CPM
    expect(ecpmMicros(fee, 'billboard')).toBe(50_000);
    expect(impressionCostMicros(50_000, 'billboard')).toBe(50);
  });

  test('an impression always costs at least one micro', () => {
    expect(impressionCostMicros(0, 'billboard')).toBe(1);
    expect(impressionCostMicros(1, 'ticker')).toBe(1);
  });

  test('impression cost is a whole number of micros', () => {
    for (const kind of PLACEMENT_KINDS) {
      expect(Number.isInteger(impressionCostMicros(1_234_567, kind))).toBe(true);
    }
  });

  test('an unknown placement kind is refused by name', () => {
    expect(() => ecpmMicros({ objective: 'cpm', bidMicros: 1 }, 'blimp' as never)).toThrow(
      /unknown placement kind/i,
    );
  });
});
