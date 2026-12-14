import { v } from 'convex/values';
import type { Id } from '../_generated/dataModel';
import { mutation, query, type MutationCtx, type QueryCtx } from '../_generated/server';
import {
  loadCandidates,
  lastSeenMsByCreative,
  seedsTodayFor,
} from './candidates';
import { easternDayKey } from './day';
import { auctionFor, type SlotContext } from './logic/auction';
import { clickEligible } from './logic/clicks';
import { applySpend } from './logic/ledger';
import { SPONSOR_LABEL, STICKY_MINUTES, billboardSlotId, productSeedFor } from './logic/worldLogic';
import { placementKindValidator } from './schema';

/**
 * Serving. A query previews a slot and never bills; the mutation is the only path
 * that writes an impression, debits the balance and holds a venue sign.
 *
 * That split matters in Convex: a query can run many times (React re-render,
 * websocket refresh) and must stay free of side effects, so billing happens once,
 * from `serveSlot`, driven by the component that actually painted the ad.
 */

type SlotArgs = {
  placementKind: (typeof import('./logic/pricing').PLACEMENT_KINDS)[number];
  hubSlug: string;
  venueKind?: string;
  viewerKey?: string;
};

async function previewSlot(ctx: QueryCtx | MutationCtx, args: SlotArgs) {
  const nowMs = Date.now();
  const viewerKey = args.viewerKey?.trim() || 'preview';
  const candidates = await loadCandidates(ctx.db, {
    hubSlug: args.hubSlug,
    placementKind: args.placementKind,
    nowMs,
  });
  const lastSeen = await lastSeenMsByCreative(
    ctx.db,
    viewerKey,
    candidates.map((c) => c.creativeId),
  );
  const slot: SlotContext = {
    placementKind: args.placementKind,
    hubSlug: args.hubSlug,
    venueKind: args.venueKind,
    nowMs,
    viewerKey,
    lastSeenMsByCreative: lastSeen,
  };
  const result = auctionFor(candidates, slot);
  return { result, slot, candidates, nowMs };
}

function creativeFor(ctx: QueryCtx | MutationCtx, creativeId: string) {
  return ctx.db.get(creativeId as Id<'adsCreatives'>);
}

/** What the ticker, bumper or panel should paint. Read-only. */
export const slotPreview = query({
  args: {
    placementKind: placementKindValidator,
    hubSlug: v.string(),
    venueKind: v.optional(v.string()),
    viewerKey: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const { result } = await previewSlot(ctx, args);
    if (!result.ok) return { ok: false as const, reason: result.reason, refused: result.refused };
    const creative = await creativeFor(ctx, result.winner.creativeId);
    if (!creative) return { ok: false as const, reason: 'no_campaigns' as const, refused: [] };
    return {
      ok: true as const,
      campaignId: result.winner.campaignId,
      creativeId: result.winner.creativeId,
      ecpmMicros: result.winner.ecpmMicros,
      costMicros: result.winner.costMicros,
      label: SPONSOR_LABEL,
      creative: {
        headline: creative.headline,
        body: creative.body,
        ctaLabel: creative.ctaLabel,
        ctaUrl: creative.ctaUrl,
        accentColor: creative.accentColor,
        productName: creative.productName,
      },
    };
  },
});

/** The one write path: auction, impression, spend, ledger row, venue contract. */
export const serveSlot = mutation({
  args: {
    placementKind: placementKindValidator,
    hubSlug: v.string(),
    venueKind: v.optional(v.string()),
    placeId: v.optional(v.string()),
    viewerKey: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const { result, nowMs } = await previewSlot(ctx, args);
    if (!result.ok) return { ok: false as const, reason: result.reason, refused: result.refused };

    const winner = result.winner;
    const creative = await creativeFor(ctx, winner.creativeId);
    const campaign = await ctx.db.get(winner.campaignId as Id<'adsCampaigns'>);
    const advertiser = await ctx.db.get(winner.advertiserId as Id<'adsAdvertisers'>);
    if (!creative || !campaign || !advertiser) {
      return { ok: false as const, reason: 'no_campaigns' as const, refused: [] };
    }

    const spend = applySpend({
      balanceMicros: advertiser.balanceMicros,
      amountMicros: winner.costMicros,
      memo: `impression ${winner.placementKind} ${winner.hubSlug}`,
      atMs: nowMs,
    });

    const today = easternDayKey(nowMs);
    const spentTodayMicros =
      (campaign.spentDayKey === today ? campaign.spentTodayMicros : 0) + winner.costMicros;
    const spentMicros = campaign.spentMicros + winner.costMicros;

    await ctx.db.patch(campaign._id, {
      spentMicros,
      spentTodayMicros,
      spentDayKey: today,
      status: spentMicros >= campaign.totalBudgetMicros ? 'exhausted' : campaign.status,
    });
    await ctx.db.patch(advertiser._id, { balanceMicros: spend.balanceMicros });
    await ctx.db.insert('adsLedger', { advertiserId: advertiser._id, ...spend.row });
    await ctx.db.insert('adsEvents', {
      advertiserId: advertiser._id,
      campaignId: campaign._id,
      creativeId: creative._id,
      kind: 'impression',
      placementKind: winner.placementKind,
      hubSlug: winner.hubSlug,
      viewerKey: winner.viewerKey,
      costMicros: winner.costMicros,
      dayKey: today,
      atMs: nowMs,
    });

    // A venue sign or billboard is a contract: hold it for the sticky window.
    if (args.placeId && (winner.placementKind === 'billboard' || winner.placementKind === 'venue_sign')) {
      const slotId = billboardSlotId(winner.hubSlug, args.placeId);
      const existing = await ctx.db
        .query('adsPlacements')
        .withIndex('slotId', (q) => q.eq('slotId', slotId))
        .unique();
      const holds = {
        placementKind: winner.placementKind,
        hubSlug: winner.hubSlug,
        placeId: args.placeId,
        venueKind: args.venueKind,
        advertiserId: advertiser._id,
        campaignId: campaign._id,
        creativeId: creative._id,
        assignedAtMs: nowMs,
        expiresAtMs: nowMs + STICKY_MINUTES * 60 * 1000,
      };
      if (existing) await ctx.db.patch(existing._id, holds);
      else await ctx.db.insert('adsPlacements', { slotId, ...holds });
    }

    return {
      ok: true as const,
      campaignId: winner.campaignId,
      creativeId: winner.creativeId,
      costMicros: winner.costMicros,
      balanceMicros: spend.balanceMicros,
      label: SPONSOR_LABEL,
      creative: {
        headline: creative.headline,
        body: creative.body,
        ctaLabel: creative.ctaLabel,
        ctaUrl: creative.ctaUrl,
        accentColor: creative.accentColor,
        productName: creative.productName,
      },
    };
  },
});

/** A cpc click. Charges the bid once; a cpm campaign records the click free. */
export const recordClick = mutation({
  args: { creativeId: v.id('adsCreatives'), viewerKey: v.string() },
  handler: async (ctx, args) => {
    const creative = await ctx.db.get(args.creativeId);
    if (!creative) throw new Error('creative not found');
    const campaign = await ctx.db.get(creative.campaignId);
    const advertiser = await ctx.db.get(creative.advertiserId);
    if (!campaign || !advertiser) throw new Error('campaign not found');

    const nowMs = Date.now();

    // A click only counts if this viewer saw this creative in the last 30 minutes.
    const lastImpression = await ctx.db
      .query('adsEvents')
      .withIndex('creativeViewer', (q) =>
        q.eq('viewerKey', args.viewerKey).eq('creativeId', args.creativeId),
      )
      .order('desc')
      .first();
    const eligible = clickEligible({
      lastImpressionAtMs: lastImpression?.kind === 'impression' ? lastImpression.atMs : null,
      nowMs,
    });
    if (!eligible.ok) return { ok: false as const, reason: eligible.reason, costMicros: 0 };

    const costMicros = campaign.objective === 'cpc' ? campaign.bidMicros : 0;

    if (costMicros > 0) {
      const spend = applySpend({
        balanceMicros: advertiser.balanceMicros,
        amountMicros: costMicros,
        memo: `click ${campaign._id}`,
        atMs: nowMs,
      });
      await ctx.db.patch(advertiser._id, { balanceMicros: spend.balanceMicros });
      await ctx.db.insert('adsLedger', { advertiserId: advertiser._id, ...spend.row });
      await ctx.db.patch(campaign._id, {
        spentMicros: campaign.spentMicros + costMicros,
        spentTodayMicros:
          (campaign.spentDayKey === easternDayKey(nowMs) ? campaign.spentTodayMicros : 0) + costMicros,
        spentDayKey: easternDayKey(nowMs),
      });
    }

    await ctx.db.insert('adsEvents', {
      advertiserId: advertiser._id,
      campaignId: campaign._id,
      creativeId: creative._id,
      kind: 'click',
      placementKind: (lastImpression?.placementKind ??
        campaign.placementKinds[0] ??
        'feed_post') as SlotArgs['placementKind'],
      hubSlug: '',
      viewerKey: args.viewerKey,
      costMicros,
      dayKey: easternDayKey(nowMs),
      atMs: nowMs,
    });

    return { ok: true as const, costMicros };
  },
});

export { seedsTodayFor, productSeedFor };
