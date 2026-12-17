/**
 * Pure money ledger for one advertiser. Every credit and every impression writes
 * a row that carries the balance after it, so the balance can be rebuilt from
 * history and a drifted balance cannot hide.
 */

export type LedgerKind = 'credit' | 'spend' | 'adjustment';

export type LedgerRow = {
  kind: LedgerKind;
  amountMicros: number;
  balanceAfterMicros: number;
  memo: string;
  atMs: number;
};

function assertPositive(amountMicros: number): void {
  if (!Number.isFinite(amountMicros) || !Number.isInteger(amountMicros) || amountMicros <= 0) {
    throw new Error(`amountMicros must be a positive integer, got ${amountMicros}`);
  }
}

function assertBalance(balanceMicros: number): void {
  if (!Number.isFinite(balanceMicros) || !Number.isInteger(balanceMicros) || balanceMicros < 0) {
    throw new Error(`balanceMicros must be a non-negative integer, got ${balanceMicros}`);
  }
}

export function applyCredit(args: {
  balanceMicros: number;
  amountMicros: number;
  memo: string;
  atMs: number;
}): { balanceMicros: number; row: LedgerRow } {
  assertBalance(args.balanceMicros);
  assertPositive(args.amountMicros);
  const balanceMicros = args.balanceMicros + args.amountMicros;
  return {
    balanceMicros,
    row: {
      kind: 'credit',
      amountMicros: args.amountMicros,
      balanceAfterMicros: balanceMicros,
      memo: args.memo,
      atMs: args.atMs,
    },
  };
}

export function applySpend(args: {
  balanceMicros: number;
  amountMicros: number;
  memo: string;
  atMs: number;
}): { balanceMicros: number; row: LedgerRow } {
  assertBalance(args.balanceMicros);
  assertPositive(args.amountMicros);
  if (args.amountMicros > args.balanceMicros) {
    throw new Error(
      `insufficient balance: spend ${args.amountMicros} exceeds balance ${args.balanceMicros}`,
    );
  }
  const balanceMicros = args.balanceMicros - args.amountMicros;
  return {
    balanceMicros,
    row: {
      kind: 'spend',
      amountMicros: args.amountMicros,
      balanceAfterMicros: balanceMicros,
      memo: args.memo,
      atMs: args.atMs,
    },
  };
}

/** credits − spend must equal the last row's balance, or the ledger is lying. */
export function assertLedgerBalanced(rows: LedgerRow[]): {
  creditsMicros: number;
  spendMicros: number;
  balanceMicros: number;
} {
  let creditsMicros = 0;
  let spendMicros = 0;
  let balanceMicros = 0;
  for (const row of rows) {
    if (row.kind === 'credit') creditsMicros += row.amountMicros;
    else if (row.kind === 'spend') spendMicros += row.amountMicros;
    balanceMicros = row.balanceAfterMicros;
  }
  if (rows.length && creditsMicros - spendMicros !== balanceMicros) {
    throw new Error(
      `ledger is unbalanced: credits ${creditsMicros} - spend ${spendMicros} != balance ${balanceMicros}`,
    );
  }
  return { creditsMicros, spendMicros, balanceMicros };
}
