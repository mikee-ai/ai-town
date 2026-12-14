/**
 * Pure placement catalogue and eCPM pricing for the AI Town ad platform.
 *
 * The inventory is the town: a billboard on a real OSM venue, a line on the
 * network ticker, the TV bumper, a lower third, a sponsored feed post, and a
 * product the residents actually use. Multipliers say what each is worth, so a
 * product seed outranks a ticker line for the same bid.
 *
 * There is no ML ranker — aitown has no traffic to train one. A cpc bid ranks at
 * `bid x EST_CTR x 1000`, which is the same revenue shape an auction would use
 * with a model, without pretending we have one.
 */

export const PLACEMENT_KINDS = [
  'billboard',
  'venue_sign',
  'tv_bumper',
  'lower_third',
  'ticker',
  'feed_post',
  'product_seed',
] as const;

export type PlacementKind = (typeof PLACEMENT_KINDS)[number];

export const PLACEMENT_MULTIPLIER: Record<PlacementKind, number> = {
  billboard: 1.0,
  venue_sign: 1.2,
  tv_bumper: 1.5,
  lower_third: 0.8,
  ticker: 0.5,
  feed_post: 1.2,
  product_seed: 2.0,
};

export const PLACEMENT_LABEL: Record<PlacementKind, string> = {
  billboard: 'Billboard',
  venue_sign: 'Venue sign',
  tv_bumper: 'TV bumper',
  lower_third: 'Lower third',
  ticker: 'Network ticker',
  feed_post: 'Sponsored feed post',
  product_seed: 'Resident product',
};

/** Estimated click rate used to rank a cpc bid. Never presented as measured. */
export const EST_CTR = 0.005;

/** Reserve: $0.10 CPM, so the cheapest impression bills $0.00005 and up. */
export const MIN_ECPM_MICROS = 100_000;

export type Bid = {
  objective: 'cpm' | 'cpc';
  bidMicros: number;
};

export function isPlacementKind(kind: string): kind is PlacementKind {
  return (PLACEMENT_KINDS as readonly string[]).includes(kind);
}

export function placementMultiplier(kind: PlacementKind): number {
  if (!isPlacementKind(kind)) {
    throw new Error(`unknown placement kind: ${String(kind)}`);
  }
  return PLACEMENT_MULTIPLIER[kind];
}

/** Micros per thousand impressions. The auction ranks on this number. */
export function ecpmMicros(bid: Bid, kind: PlacementKind): number {
  const multiplier = placementMultiplier(kind);
  if (!Number.isFinite(bid.bidMicros) || bid.bidMicros < 0) {
    throw new Error(`bidMicros must be a finite non-negative number, got ${bid.bidMicros}`);
  }
  if (bid.objective === 'cpm') {
    return Math.round(bid.bidMicros * multiplier);
  }
  if (bid.objective === 'cpc') {
    return Math.round(bid.bidMicros * EST_CTR * 1000 * multiplier);
  }
  throw new Error(`unknown campaign objective: ${String(bid.objective)}`);
}

/** What one impression of this ranked creative costs, in whole micros, min 1. */
export function impressionCostMicros(ecpm: number, kind: PlacementKind): number {
  placementMultiplier(kind);
  if (!Number.isFinite(ecpm) || ecpm < 0) {
    throw new Error(`ecpm must be a finite non-negative number, got ${ecpm}`);
  }
  return Math.max(1, Math.round(ecpm / 1000));
}
