import { v } from 'convex/values';
import type { Id } from '../_generated/dataModel';
import { query } from '../_generated/server';
import { loadCandidates, seedsTodayFor } from './candidates';
import { SPONSOR_LABEL, productSeedFor, productSeedLine } from './logic/worldLogic';

/**
 * Where a placement lives in the town. Read-only: the impression is billed by
 * `serveSlot` from the surface that actually painted it.
 */

/** The one product seed a resident may carry today, as a prompt line. */
export const residentProductSeed = query({
  args: { hubSlug: v.string(), idx: v.number(), placeName: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const nowMs = Date.now();
    const viewerKey = `resident:${args.hubSlug}:${args.idx}`;
    const seedsToday = await seedsTodayFor(ctx.db, viewerKey, nowMs);
    const candidates = await loadCandidates(ctx.db, {
      hubSlug: args.hubSlug,
      placementKind: 'product_seed',
      nowMs,
    });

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

    if (!result.ok) return { ok: false as const, reason: result.reason, line: null };

    const creative = await ctx.db.get(result.winner.creativeId as Id<'adsCreatives'>);
    if (!creative) return { ok: false as const, reason: 'no_campaigns' as const, line: null };

    const line = productSeedLine({
      productName: creative.productName,
      headline: creative.headline,
      placeName: args.placeName ?? args.hubSlug,
    });
    if (!line) return { ok: false as const, reason: 'no_product' as const, line: null };
    return { ok: true as const, line, label: SPONSOR_LABEL };
  },
});
