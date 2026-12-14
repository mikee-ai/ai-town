/**
 * Pure in-world placement rules: which venue keeps a sponsor sign, which ticker
 * bucket a line belongs to, and the one product seed a resident may carry per
 * town day. The auction decides who wins; this module decides where it lives and
 * for how long.
 */

import {
  auctionFor,
  eligibilityFor,
  type AdCandidate,
  type AdWinner,
  type AuctionFailureReason,
  type RefusalReason,
  type SlotContext,
} from './auction';

/** A venue sign is a contract, not a per-frame auction: it holds for six hours. */
export const STICKY_MINUTES = 360;

export const SPONSOR_LABEL = 'SPONSORED';

export const SEED_LINE_MAX = 220;

export type StickyPlacement = {
  slotId: string;
  campaignId: string;
  creativeId: string;
  assignedAtMs: number;
  expiresAtMs: number;
};

export function billboardSlotId(hubSlug: string, placeId: string): string {
  return `billboard:${hubSlug}:${placeId}`;
}

export function slotBucket(nowMs: number, bucketMinutes: number): number {
  if (!Number.isFinite(bucketMinutes) || bucketMinutes <= 0) {
    throw new Error(`bucketMinutes must be positive, got ${bucketMinutes}`);
  }
  return Math.floor(nowMs / (bucketMinutes * 60 * 1000));
}

export function tickerSlotId(hubSlug: string, nowMs: number, bucketMinutes = 15): string {
  return `ticker:${hubSlug}:${slotBucket(nowMs, bucketMinutes)}`;
}

export type StickyResult =
  | { ok: true; assignment: StickyPlacement; reused: boolean }
  | {
      ok: false;
      reason: AuctionFailureReason;
      refused: Array<{ campaignId: string; reason: RefusalReason }>;
    };

/**
 * A live assignment is kept while its campaign is still eligible. Anything else
 * re-runs the auction, so a paused or exhausted campaign loses the sign instead
 * of sitting on it.
 */
export function stickySponsorFor(args: {
  assignments: StickyPlacement[];
  candidates: AdCandidate[];
  slot: SlotContext;
  /** The venue's slot, e.g. `billboardSlotId(hubSlug, placeId)`. The caller knows the place. */
  slotId: string;
  stickyMinutes?: number;
}): StickyResult {
  const slotId = args.slotId;
  const stickyMinutes = args.stickyMinutes ?? STICKY_MINUTES;

  const existing = args.assignments.find((a) => a.slotId === slotId);
  if (existing && existing.expiresAtMs > args.slot.nowMs) {
    const held = args.candidates.find((c) => c.campaignId === existing.campaignId);
    if (held) {
      const check = eligibilityFor(held, args.slot);
      if (check.ok) {
        return { ok: true, assignment: existing, reused: true };
      }
    }
  }

  const auction = auctionFor(args.candidates, args.slot);
  if (!auction.ok) return { ok: false, reason: auction.reason, refused: auction.refused };

  return {
    ok: true,
    reused: false,
    assignment: {
      slotId,
      campaignId: auction.winner.campaignId,
      creativeId: auction.winner.creativeId,
      assignedAtMs: args.slot.nowMs,
      expiresAtMs: args.slot.nowMs + stickyMinutes * 60 * 1000,
    },
  };
}

export type SeedResult =
  | { ok: true; winner: AdWinner; line: string }
  | {
      ok: false;
      reason: AuctionFailureReason | 'daily_seed_used';
      refused: Array<{ campaignId: string; reason: RefusalReason }>;
    };

/**
 * One product seed per resident per town day. The caller passes how many the
 * resident already has today, so the cap cannot be lost between ticks.
 */
export function productSeedFor(args: {
  candidates: AdCandidate[];
  slot: SlotContext;
  seedsToday: number;
  /** Display name of the product the resident will use. */
  productName: string;
  headline?: string;
  placeName?: string;
  dailyCap?: number;
}): SeedResult {
  const cap = args.dailyCap ?? 1;
  if (args.seedsToday >= cap) return { ok: false, reason: 'daily_seed_used', refused: [] };

  const line = productSeedLine({
    productName: args.productName,
    headline: args.headline ?? '',
    placeName: args.placeName ?? args.slot.hubSlug,
  });
  if (!line) return { ok: false, reason: 'daily_seed_used', refused: [] };

  const auction = auctionFor(args.candidates, args.slot);
  if (!auction.ok) return { ok: false, reason: auction.reason, refused: auction.refused };

  return { ok: true, winner: auction.winner, line };
}

function clipWords(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const lastSpace = cut.lastIndexOf(' ');
  return lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut;
}

/** `sponsor="Brand — headline" at "Place"`, always closed and always disclosed. */
export function productSeedLine(args: {
  productName: string;
  headline: string;
  placeName: string;
}): string | null {
  const productName = args.productName.replace(/["\n\r]/g, ' ').trim();
  if (!productName) return null;
  const placeName = args.placeName.replace(/["\n\r]/g, ' ').trim();
  const headline = args.headline.replace(/["\n\r]/g, ' ').trim();

  const suffix = placeName ? ` at "${placeName}"` : '';
  const head = `sponsor="${productName}"`;
  // Room left for the headline between the quotes, minus the em dash and the closing quote.
  const room = SEED_LINE_MAX - head.length - suffix.length - ` — `.length;
  if (!headline || room < 8) return `${head}${suffix}`;
  return `sponsor="${productName} — ${clipWords(headline, room)}"${suffix}`;
}

export { SPONSOR_LABEL as DISCLOSURE };
