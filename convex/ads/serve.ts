import { v } from 'convex/values';
import type { Doc, Id } from '../_generated/dataModel';
import { mutation, query, type MutationCtx, type QueryCtx } from '../_generated/server';
import {
  loadCandidates,
  lastSeenMsByCreative,
  seedsTodayFor,
  toCandidate,
} from './candidates';
import { easternDayKey } from './day';
import { auctionFor, eligibilityFor, type SlotContext } from './logic/auction';
import { clickEligible } from './logic/clicks';
import { applySpend } from './logic/ledger';
import type { PlacementKind } from './logic/pricing';
import { signSlotToken, verifySlotToken } from './logic/slotToken';
import { SPONSOR_LABEL, STICKY_MINUTES, billboardSlotId } from './logic/worldLogic';
import { placementKindValidator } from './schema';

/**
 * Serving. A query previews a slot and never bills. `serveSlot` bills a painted
 * surface and holds a venue sign; `recordProductSeedImpression` bills the one
 * product seed a resident carries each day. Both go through `billImpression`.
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
  placementKind: PlacementKind;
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
  return { result, slot, nowMs };
}

function creativeFor(ctx: QueryCtx | MutationCtx, creativeId: string) {
  return ctx.db.get(creativeId as Id<'adsCreatives'>);
}

/** The creative fields every response and surface reads. */
function creativeFields(creative: Doc<'adsCreatives'>) {
  return {
    headline: creative.headline,
    body: creative.body,
    ctaLabel: creative.ctaLabel,
    ctaUrl: creative.ctaUrl,
    accentColor: creative.accentColor,
    productName: creative.productName,
  };
}

type Impression = {
  advertiser: Doc<'adsAdvertisers'>;
  campaign: Doc<'adsCampaigns'>;
  creativeId: Id<'adsCreatives'>;
  placementKind: PlacementKind;
  hubSlug: string;
  viewerKey: string;
  costMicros: number;
  nowMs: number;
};

/** The one write path for a billable impression: spend, ledger row, event. */
async function billImpression(ctx: MutationCtx, args: Impression): Promise<number> {
  const { advertiser, campaign, costMicros, nowMs } = args;
  const spend = applySpend({
    balanceMicros: advertiser.balanceMicros,
    amountMicros: costMicros,
    memo: `impression ${args.placementKind} ${args.hubSlug}`,
    atMs: nowMs,
  });
  const today = easternDayKey(nowMs);
  const spentMicros = campaign.spentMicros + costMicros;
  await ctx.db.patch(campaign._id, {
    spentMicros,
    spentTodayMicros: (campaign.spentDayKey === today ? campaign.spentTodayMicros : 0) + costMicros,
    spentDayKey: today,
    status: spentMicros >= campaign.totalBudgetMicros ? 'exhausted' : campaign.status,
  });
  await ctx.db.patch(advertiser._id, { balanceMicros: spend.balanceMicros });
  await ctx.db.insert('adsLedger', { advertiserId: advertiser._id, ...spend.row });
  await ctx.db.insert('adsEvents', {
    advertiserId: advertiser._id,
    campaignId: campaign._id,
    creativeId: args.creativeId,
    kind: 'impression',
    placementKind: args.placementKind,
    hubSlug: args.hubSlug,
    viewerKey: args.viewerKey,
    costMicros,
    dayKey: today,
    atMs: nowMs,
  });
  return spend.balanceMicros;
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
      creative: creativeFields(creative),
    };
  },
});

/** A painted slot: auction, token check, impression, spend, venue contract. */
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
        creative: creativeFields(creative),
      };
    }

    const balanceMicros = await billImpression(ctx, {
      advertiser,
      campaign,
      creativeId: creative._id,
      placementKind: winner.placementKind,
      hubSlug: winner.hubSlug,
      viewerKey: winner.viewerKey,
      costMicros: winner.costMicros,
      nowMs,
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
      balanceMicros,
      label: SPONSOR_LABEL,
      creative: creativeFields(creative),
    };
  },
});

/**
 * Record one product-seed impression for a resident. The pulse path writes the
 * sponsor line into the prompt and calls this when it applies the update, so
 * `seedsTodayFor` sees the seed and the daily cap fires. Nothing is written
 * when the cap is already used or the campaign is no longer eligible.
 */
export async function recordProductSeedImpression(
  ctx: MutationCtx,
  args: { hubSlug: string; idx: number; campaignId: string; creativeId: string },
): Promise<{ recorded: boolean; reason?: string }> {
  const nowMs = Date.now();
  const viewerKey = `resident:${args.hubSlug}:${args.idx}`;
  if ((await seedsTodayFor(ctx.db, viewerKey, nowMs)) >= 1) {
    return { recorded: false, reason: 'daily_seed_used' };
  }
  const creative = await ctx.db.get(args.creativeId as Id<'adsCreatives'>);
  const campaign = await ctx.db.get(args.campaignId as Id<'adsCampaigns'>);
  if (
    !creative ||
    !campaign ||
    creative.campaignId !== campaign._id ||
    creative.status !== 'active'
  ) {
    return { recorded: false, reason: 'not_active' };
  }
  const advertiser = await ctx.db.get(campaign.advertiserId);
  if (!advertiser || advertiser.status !== 'active') {
    return { recorded: false, reason: 'not_active' };
  }
  const check = eligibilityFor(
    toCandidate({
      campaign,
      creativeId: creative._id as string,
      advertiser,
      today: easternDayKey(nowMs),
    }),
    {
      placementKind: 'product_seed',
      hubSlug: args.hubSlug,
      nowMs,
      viewerKey,
      lastSeenMsByCreative: {},
    },
  );
  if (!check.ok) return { recorded: false, reason: check.reason };

  await billImpression(ctx, {
    advertiser,
    campaign,
    creativeId: creative._id,
    placementKind: 'product_seed',
    hubSlug: args.hubSlug,
    viewerKey,
    costMicros: check.costMicros,
    nowMs,
  });
  return { recorded: true };
}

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
    const today = easternDayKey(nowMs);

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
          (campaign.spentDayKey === today ? campaign.spentTodayMicros : 0) + costMicros,
        spentDayKey: today,
      });
    }

    await ctx.db.insert('adsEvents', {
      advertiserId: advertiser._id,
      campaignId: campaign._id,
      creativeId: creative._id,
      kind: 'click',
      placementKind: (lastImpression?.placementKind ??
        campaign.placementKinds[0] ??
        'feed_post') as PlacementKind,
      hubSlug: '',
      viewerKey: args.viewerKey,
      costMicros,
      dayKey: today,
      atMs: nowMs,
    });

    return { ok: true as const, costMicros };
  },
});

