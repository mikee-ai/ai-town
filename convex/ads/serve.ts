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
import { signSlotToken, verifySlotToken } from './logic/slotToken';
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

/**
 * Billing fails closed without this secret: no env value, no signed tokens,
 * no spend. There is no fallback — a public default would make the signed
 * token forgeable by anyone.
 */
function slotTokenSecret(): string {
  const secret = process.env.ADS_SLOT_TOKEN_SECRET;
  if (!secret) throw new Error('ADS_SLOT_TOKEN_SECRET is not set; refusing to serve ads');
  return secret;
}

/** One creative bills at most once per slot per window, whoever the viewer is. */
const BILLED_WINDOW_MS = 30 * 60 * 1000;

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
    const { result, slot, nowMs } = await previewSlot(ctx, args);
    if (!result.ok) return { ok: false as const, reason: result.reason, refused: result.refused };
    const creative = await creativeFor(ctx, result.winner.creativeId);
    if (!creative) return { ok: false as const, reason: 'no_campaigns' as const, refused: [] };
    const slotToken = await signSlotToken(
      slotTokenSecret(),
      {
        placementKind: result.winner.placementKind,
        hubSlug: result.winner.hubSlug,
        viewerKey: slot.viewerKey,
        campaignId: result.winner.campaignId,
        creativeId: result.winner.creativeId,
        costMicros: result.winner.costMicros,
      },
      nowMs,
    );
    return {
      ok: true as const,
      campaignId: result.winner.campaignId,
      creativeId: result.winner.creativeId,
      ecpmMicros: result.winner.ecpmMicros,
      costMicros: result.winner.costMicros,
      slotToken,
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
    slotToken: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const { result, slot, nowMs } = await previewSlot(ctx, args);
    if (!result.ok) return { ok: false as const, reason: result.reason, refused: result.refused };

    const winner = result.winner;

    // The token is the auth: billing needs the preview's signature, fresh and
    // matching the auction's own pick. No signature, no spend.
    const claims = args.slotToken
      ? await verifySlotToken(slotTokenSecret(), args.slotToken, nowMs)
      : null;
    if (
      !claims ||
      claims.campaignId !== winner.campaignId ||
      claims.creativeId !== winner.creativeId ||
      claims.costMicros !== winner.costMicros ||
      claims.placementKind !== winner.placementKind ||
      claims.hubSlug !== winner.hubSlug ||
      claims.viewerKey !== slot.viewerKey
    ) {
      return { ok: false as const, reason: 'invalid_slot_token' as const, refused: [] };
    }
    const creative = await creativeFor(ctx, winner.creativeId);
    const campaign = await ctx.db.get(winner.campaignId as Id<'adsCampaigns'>);
    const advertiser = await ctx.db.get(winner.advertiserId as Id<'adsAdvertisers'>);
    if (!creative || !campaign || !advertiser) {
      return { ok: false as const, reason: 'no_campaigns' as const, refused: [] };
    }

    // Rotating the viewer key, or replaying a token, must not bill twice.
    // One creative bills once per slot per window, whoever the viewer is.
    const recent = await ctx.db
      .query('adsEvents')
      .withIndex('campaignId', (q) => q.eq('campaignId', winner.campaignId as Id<'adsCampaigns'>))
      .order('desc')
      .take(200);
    const alreadyBilled = recent.some(
      (e) =>
        e.kind === 'impression' &&
        e.creativeId === (winner.creativeId as Id<'adsCreatives'>) &&
        e.placementKind === winner.placementKind &&
        e.hubSlug === winner.hubSlug &&
        e.atMs > nowMs - BILLED_WINDOW_MS,
    );
    if (alreadyBilled) {
      return {
        ok: true as const,
        billed: false as const,
        campaignId: winner.campaignId,
        creativeId: winner.creativeId,
        costMicros: 0,
        balanceMicros: advertiser.balanceMicros,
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
      billed: true as const,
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
