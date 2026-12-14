/**
 * A cpc click is money leaving an advertiser's balance, and the click endpoint is
 * public. So a click only counts when this exact viewer saw this exact creative
 * recently: without that rule, anyone who learns a creative id can empty a budget.
 */

export const CLICK_WINDOW_MS = 30 * 60 * 1000;

export type ClickResult =
  | { ok: true }
  | { ok: false; reason: 'no_impression' | 'click_too_late' };

export function clickEligible(args: {
  lastImpressionAtMs: number | null;
  nowMs: number;
}): ClickResult {
  if (args.lastImpressionAtMs === null) return { ok: false, reason: 'no_impression' };
  const age = args.nowMs - args.lastImpressionAtMs;
  if (age < 0 || age > CLICK_WINDOW_MS) return { ok: false, reason: 'click_too_late' };
  return { ok: true };
}
