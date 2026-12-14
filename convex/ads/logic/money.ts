/**
 * Money for the AI Town ad platform — integer micros only, never floats.
 *
 * 1,000,000 micros = $1.00. Every impression costs whole micros, so a cheap
 * placement can bill $0.0001 without a rounding remainder drifting the ledger.
 */

export const MICROS_PER_DOLLAR = 1_000_000;

function assertMicros(value: number, label: string): void {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer number of micros, got ${value}`);
  }
}

export function dollarsToMicros(dollars: number): number {
  if (!Number.isFinite(dollars) || dollars < 0) {
    throw new Error(`dollars must be a finite non-negative number, got ${dollars}`);
  }
  return Math.round(dollars * MICROS_PER_DOLLAR);
}

export function microsToDollars(micros: number): number {
  assertMicros(micros, 'micros');
  return micros / MICROS_PER_DOLLAR;
}

/** `$5.00`, or `$0.0001` when the amount is smaller than a cent. */
export function formatMicros(micros: number): string {
  assertMicros(micros, 'micros');
  if (micros === 0) return '$0.00';
  if (micros % 10_000 === 0) return `$${(micros / MICROS_PER_DOLLAR).toFixed(2)}`;
  const exact = micros / MICROS_PER_DOLLAR;
  return `$${exact.toFixed(6).replace(/0+$/, '').replace(/\.$/, '')}`;
}
