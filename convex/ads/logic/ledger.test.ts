import { describe, expect, test } from 'bun:test';
import { applyCredit, applySpend, assertLedgerBalanced, type LedgerRow } from './ledger';

describe('ledger — credits and spend', () => {
  test('a credit adds to the balance and records the balance after it', () => {
    const result = applyCredit({ balanceMicros: 0, amountMicros: 5_000_000, memo: 'starter credit', atMs: 1 });
    expect(result.balanceMicros).toBe(5_000_000);
    expect(result.row).toEqual({
      kind: 'credit',
      amountMicros: 5_000_000,
      balanceAfterMicros: 5_000_000,
      memo: 'starter credit',
      atMs: 1,
    });
  });

  test('a spend subtracts and records the balance after it', () => {
    const result = applySpend({ balanceMicros: 5_000_000, amountMicros: 2_000, memo: 'impression', atMs: 2 });
    expect(result.balanceMicros).toBe(4_998_000);
    expect(result.row.balanceAfterMicros).toBe(4_998_000);
    expect(result.row.kind).toBe('spend');
  });

  test('a spend larger than the balance is refused and moves nothing', () => {
    expect(() => applySpend({ balanceMicros: 100, amountMicros: 101, memo: 'x', atMs: 3 })).toThrow(
      /insufficient/i,
    );
  });

  test('a zero or negative amount is refused', () => {
    expect(() => applyCredit({ balanceMicros: 0, amountMicros: 0, memo: 'x', atMs: 1 })).toThrow();
    expect(() => applySpend({ balanceMicros: 10, amountMicros: -1, memo: 'x', atMs: 1 })).toThrow();
  });

  test('balance plus every spend equals every credit', () => {
    const rows: LedgerRow[] = [];
    let balance = 0;
    const credit = applyCredit({ balanceMicros: balance, amountMicros: 5_000_000, memo: 'starter', atMs: 1 });
    balance = credit.balanceMicros;
    rows.push(credit.row);
    for (let i = 0; i < 25; i++) {
      const spend = applySpend({ balanceMicros: balance, amountMicros: 1_234, memo: 'impression', atMs: 2 + i });
      balance = spend.balanceMicros;
      rows.push(spend.row);
    }
    expect(assertLedgerBalanced(rows)).toEqual({ creditsMicros: 5_000_000, spendMicros: 30_850, balanceMicros: balance });
    expect(balance + 25 * 1_234).toBe(5_000_000);
  });

  test('an unbalanced ledger is reported, not hidden', () => {
    const rows: LedgerRow[] = [
      { kind: 'credit', amountMicros: 1_000, balanceAfterMicros: 1_000, memo: 'c', atMs: 1 },
      { kind: 'spend', amountMicros: 10, balanceAfterMicros: 980, memo: 's', atMs: 2 },
    ];
    expect(() => assertLedgerBalanced(rows)).toThrow(/unbalanced/i);
  });
});
