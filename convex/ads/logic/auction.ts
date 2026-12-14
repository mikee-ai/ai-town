/**
 * Pure ad auction for AI Town: eligibility filter -> eCPM rank -> one winner.
 *
 * Closed reason codes, so a lost impression is explainable instead of silent:
 *   not_active | not_scheduled | targeting_mismatch | daily_budget_exhausted |
 *   total_budget_exhausted | balance_exhausted | frequency_cap | below_reserve
 * plus the run-level `no_campaigns` when the slate is empty.
 */

import { MIN_ECPM_MICROS, ecpmMicros, impressionCostMicros, type PlacementKind } from './pricing';

export const FREQ_CAP_MINUTES = 60;

export type RefusalReason =
  | 'not_active'
  | 'not_scheduled'
  | 'targeting_mismatch'
  | 'daily_budget_exhausted'
  | 'total_budget_exhausted'
  | 'balance_exhausted'
  | 'frequency_cap'
  | 'below_reserve';

export type AuctionFailureReason = RefusalReason | 'no_campaigns';

export type CampaignStatus = 'draft' | 'active' | 'paused' | 'exhausted' | 'ended';

export type AdCandidate = {
  campaignId: string;
  creativeId: string;
  advertiserId: string;
  objective: 'cpm' | 'cpc';
  bidMicros: number;
  dailyBudgetMicros: number;
  totalBudgetMicros: number;
  spentMicros: number;
  spentTodayMicros: number;
  balanceMicros: number;
  status: CampaignStatus;
  startAtMs: number;
  endAtMs: number;
  /** Empty means the whole network. */
  hubSlugs: string[];
  /** Empty means every placement kind the advertiser did not narrow further. */
  placementKinds: PlacementKind[];
};

export type SlotContext = {
  placementKind: PlacementKind;
  hubSlug: string;
  venueKind?: string;
  nowMs: number;
  viewerKey: string;
  /** creativeId -> when this viewer last saw it. */
  lastSeenMsByCreative: Record<string, number>;
};

export type AdWinner = {
  campaignId: string;
  creativeId: string;
  advertiserId: string;
  objective: 'cpm' | 'cpc';
  ecpmMicros: number;
  costMicros: number;
  placementKind: PlacementKind;
  hubSlug: string;
  viewerKey: string;
};

export type AuctionResult =
  | { ok: true; winner: AdWinner; refused: Array<{ campaignId: string; reason: RefusalReason }> }
  | {
      ok: false;
      reason: AuctionFailureReason;
      refused: Array<{ campaignId: string; reason: RefusalReason }>;
    };

export function eligibilityFor(
  candidate: AdCandidate,
  slot: SlotContext,
): { ok: true; ecpmMicros: number; costMicros: number } | { ok: false; reason: RefusalReason } {
  if (candidate.status !== 'active') return { ok: false, reason: 'not_active' };
  if (slot.nowMs < candidate.startAtMs || slot.nowMs >= candidate.endAtMs) {
    return { ok: false, reason: 'not_scheduled' };
  }
  if (candidate.hubSlugs.length && !candidate.hubSlugs.includes(slot.hubSlug)) {
    return { ok: false, reason: 'targeting_mismatch' };
  }
  if (candidate.placementKinds.length && !candidate.placementKinds.includes(slot.placementKind)) {
    return { ok: false, reason: 'targeting_mismatch' };
  }

  const ecpm = ecpmMicros(candidate, slot.placementKind);
  const cost = impressionCostMicros(ecpm, slot.placementKind);

  if (candidate.spentTodayMicros + cost > candidate.dailyBudgetMicros) {
    return { ok: false, reason: 'daily_budget_exhausted' };
  }
  if (candidate.spentMicros + cost > candidate.totalBudgetMicros) {
    return { ok: false, reason: 'total_budget_exhausted' };
  }
  if (candidate.balanceMicros < cost) return { ok: false, reason: 'balance_exhausted' };

  const lastSeen = slot.lastSeenMsByCreative[candidate.creativeId];
  if (lastSeen !== undefined && slot.nowMs - lastSeen < FREQ_CAP_MINUTES * 60 * 1000) {
    return { ok: false, reason: 'frequency_cap' };
  }

  if (ecpm < MIN_ECPM_MICROS) return { ok: false, reason: 'below_reserve' };

  return { ok: true, ecpmMicros: ecpm, costMicros: cost };
}

export function auctionFor(candidates: AdCandidate[], slot: SlotContext): AuctionResult {
  if (!candidates.length) return { ok: false, reason: 'no_campaigns', refused: [] };

  const refused: Array<{ campaignId: string; reason: RefusalReason }> = [];
  const ranked: Array<AdWinner> = [];

  for (const candidate of candidates) {
    const result = eligibilityFor(candidate, slot);
    if (!result.ok) {
      refused.push({ campaignId: candidate.campaignId, reason: result.reason });
      continue;
    }
    ranked.push({
      campaignId: candidate.campaignId,
      creativeId: candidate.creativeId,
      advertiserId: candidate.advertiserId,
      objective: candidate.objective,
      ecpmMicros: result.ecpmMicros,
      costMicros: result.costMicros,
      placementKind: slot.placementKind,
      hubSlug: slot.hubSlug,
      viewerKey: slot.viewerKey,
    });
  }

  // Highest eCPM wins; a tie goes to the lower campaign id so row order can
  // never decide a winner. `localeCompare` is not used: it is locale dependent.
  ranked.sort((a, b) => {
    if (b.ecpmMicros !== a.ecpmMicros) return b.ecpmMicros - a.ecpmMicros;
    if (a.campaignId < b.campaignId) return -1;
    if (a.campaignId > b.campaignId) return 1;
    return 0;
  });

  const winner = ranked[0];
  if (!winner) {
    const onlyReason = refused.length && refused.every((r) => r.reason === 'below_reserve')
      ? 'below_reserve'
      : refused[0]?.reason ?? 'no_campaigns';
    return { ok: false, reason: onlyReason, refused };
  }

  return { ok: true, winner, refused };
}
