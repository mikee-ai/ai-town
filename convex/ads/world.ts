import { v } from 'convex/values';
import type { Id } from '../_generated/dataModel';
import { query } from '../_generated/server';
import { loadCandidates, seedsTodayFor } from './candidates';
import { auctionFor } from './logic/auction';
import { SPONSOR_LABEL, billboardSlotId, productSeedFor, productSeedLine } from './logic/worldLogic';

/**
 * Where a placement lives in the town: a venue's sign, and a product a single
 * resident may carry for one town day. Both are read-only; the impression is
 * billed by `serveSlot`, so a painted sign costs money exactly once.
 */

/** The sponsor on one venue's sign, or null so the venue renders as it does today. */
export const venueSponsor = query({
  args: { hubSlug: v.string(), placeId: v.string(), venueKind: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const slotId = billboardSlotId(args.hubSlug, args.placeId);
    const held = await ctx.db
      .query('adsPlacements')
      .withIndex('slotId', (q) => q.eq('slotId', slotId))
      .unique();

    if (held && held.expiresAtMs > Date.now()) {
      const campaign = await ctx.db.get(held.campaignId);
      const creative = await ctx.db.get(held.creativeId);
      // A held contract whose campaign was paused must not keep the sign.
      if (campaign?.status === 'active' && creative?.status === 'active') {
        return {
          slotId,
          sponsored: true as const,
          label: SPONSOR_LABEL,
          headline: creative.headline,
          accentColor: creative.accentColor,
          ctaUrl: creative.ctaUrl,
        };
      }
    }

    const nowMs = Date.now();
    const candidates = await loadCandidates(ctx.db, {
      hubSlug: args.hubSlug,
      placementKind: 'venue_sign',
      nowMs,
    });
    const result = auctionFor(candidates, {
      placementKind: 'venue_sign',
      hubSlug: args.hubSlug,
      venueKind: args.venueKind,
      nowMs,
      viewerKey: `venue:${args.placeId}`,
      lastSeenMsByCreative: {},
    });
    if (!result.ok) return { slotId, sponsored: false as const, reason: result.reason };

    const creative = await ctx.db.get(result.winner.creativeId as Id<'adsCreatives'>);
    if (!creative) return { slotId, sponsored: false as const, reason: 'no_campaigns' as const };
    return {
      slotId,
      sponsored: true as const,
      label: SPONSOR_LABEL,
      headline: creative.headline,
      accentColor: creative.accentColor,
      ctaUrl: creative.ctaUrl,
    };
  },
});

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
