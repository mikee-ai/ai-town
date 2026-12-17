import { v } from 'convex/values';
import type { Id } from '../_generated/dataModel';
import { query, type QueryCtx } from '../_generated/server';
import { loadCandidates, seedsTodayFor } from './candidates';
import { SPONSOR_LABEL, productSeedFor, productSeedLine } from './logic/worldLogic';

export type ProductSeedOffer =
  | { ok: true; line: string; label: string; seed: { campaignId: string; creativeId: string } }
  | { ok: false; reason: string; line: null };

/**
 * The one product seed a resident may carry today, as a prompt line. Read-only:
 * the pulse mutation bills it through `recordProductSeedImpression`.
 */
export async function productSeedOffer(
  ctx: QueryCtx,
  args: { hubSlug: string; idx: number; placeName?: string },
): Promise<ProductSeedOffer> {
  const nowMs = Date.now();
  const viewerKey = `resident:${args.hubSlug}:${args.idx}`;
  const [seedsToday, candidates] = await Promise.all([
    seedsTodayFor(ctx.db, viewerKey, nowMs),
    loadCandidates(ctx.db, { hubSlug: args.hubSlug, placementKind: 'product_seed', nowMs }),
  ]);
  const result = productSeedFor({
    candidates,
    slot: {
      placementKind: 'product_seed',
      hubSlug: args.hubSlug,
      nowMs,
      viewerKey,
      lastSeenMsByCreative: {},
    },
    seedsToday,
  });
  if (!result.ok) return { ok: false, reason: result.reason, line: null };

  const creative = await ctx.db.get(result.winner.creativeId as Id<'adsCreatives'>);
  if (!creative) return { ok: false, reason: 'no_campaigns', line: null };

  const line = productSeedLine({
    productName: creative.productName,
    headline: creative.headline,
    placeName: args.placeName ?? args.hubSlug,
  });
  if (!line) return { ok: false, reason: 'no_product', line: null };
  return {
    ok: true,
    line,
    label: SPONSOR_LABEL,
    seed: { campaignId: result.winner.campaignId, creativeId: result.winner.creativeId },
  };
}

/** The one product seed a resident may carry today, as a prompt line. */
export const residentProductSeed = query({
  args: { hubSlug: v.string(), idx: v.number(), placeName: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const offer = await productSeedOffer(ctx, args);
    if (!offer.ok) return offer;
    return { ok: true as const, line: offer.line, label: offer.label };
  },
});
