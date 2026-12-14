import { describe, expect, test } from 'bun:test';
import { dollarsToMicros, formatMicros, microsToDollars } from './money';

describe('money — integer micros', () => {
  test('one dollar is one million micros', () => {
    expect(dollarsToMicros(1)).toBe(1_000_000);
    expect(dollarsToMicros(0.0001)).toBe(100);
    expect(dollarsToMicros(5)).toBe(5_000_000);
  });

  test('converts micros back to dollars', () => {
    expect(microsToDollars(1_000_000)).toBe(1);
    expect(microsToDollars(250_000)).toBe(0.25);
  });

  test('refuses a negative, NaN or infinite amount', () => {
    expect(() => dollarsToMicros(-1)).toThrow();
    expect(() => dollarsToMicros(Number.NaN)).toThrow();
    expect(() => dollarsToMicros(Number.POSITIVE_INFINITY)).toThrow();
  });

  test('formats a balance with enough precision to read a cheap impression', () => {
    expect(formatMicros(5_000_000)).toBe('$5.00');
    expect(formatMicros(100)).toBe('$0.0001');
    expect(formatMicros(2_000_000)).toBe('$2.00');
  });

  test('money never carries a floating point remainder', () => {
    const total = Array.from({ length: 10 }, () => dollarsToMicros(0.1)).reduce((a, b) => a + b, 0);
    expect(Number.isInteger(total)).toBe(true);
    expect(total).toBe(1_000_000);
  });
});
