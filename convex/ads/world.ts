import { v } from 'convex/values';
import type { Id } from '../_generated/dataModel';
import { query, type MutationCtx } from '../_generated/server';
import { loadCandidates, seedsTodayFor } from './candidates';
import { easternDayKey } from './day';
import { eligibilityFor } from './logic/auction';
import { applySpend } from './logic/ledger';
import { SPONSOR_LABEL, productSeedFor, productSeedLine } from './logic/worldLogic';

/**
 * Record one product-seed impression for a resident. The pulse path writes the
 * sponsor line into the prompt and calls this when it applies the update, so
 * `seedsTodayFor` sees the seed and the daily cap fires. The advertiser is
 * billed the auction price; nothing is written when the cap is already used
 * or the campaign is no longer eligible.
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
  if (!creative || !campaign || creative.campaignId !== campaign._id) {
    return { recorded: false, reason: 'no_campaigns' };
  }
  if (creative.status !== 'active') return { recorded: false, reason: 'not_active' };
  const advertiser = await ctx.db.get(campaign.advertiserId);
  if (!advertiser || advertiser.status !== 'active') {
    return { recorded: false, reason: 'not_active' };
  }

  const today = easternDayKey(nowMs);
  const check = eligibilityFor(
    {
      campaignId: campaign._id as string,
      creativeId: creative._id as string,
      advertiserId: advertiser._id as string,
      objective: campaign.objective,
      bidMicros: campaign.bidMicros,
      dailyBudgetMicros: campaign.dailyBudgetMicros,
      totalBudgetMicros: campaign.totalBudgetMicros,
      spentMicros: campaign.spentMicros,
      spentTodayMicros: campaign.spentDayKey === today ? campaign.spentTodayMicros : 0,
      balanceMicros: advertiser.balanceMicros,
      status: campaign.status,
      startAtMs: campaign.startAtMs,
      endAtMs: campaign.endAtMs,
      hubSlugs: campaign.hubSlugs,
      placementKinds: campaign.placementKinds,
    },
    {
      placementKind: 'product_seed',
      hubSlug: args.hubSlug,
      nowMs,
      viewerKey,
      lastSeenMsByCreative: {},
    },
  );
  if (!check.ok) return { recorded: false, reason: check.reason };

  const spend = applySpend({
    balanceMicros: advertiser.balanceMicros,
    amountMicros: check.costMicros,
    memo: `impression product_seed ${args.hubSlug}`,
    atMs: nowMs,
  });
  const spentMicros = campaign.spentMicros + check.costMicros;
  await ctx.db.patch(campaign._id, {
    spentMicros,
    spentTodayMicros:
      (campaign.spentDayKey === today ? campaign.spentTodayMicros : 0) + check.costMicros,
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
    placementKind: 'product_seed',
    hubSlug: args.hubSlug,
    viewerKey,
    costMicros: check.costMicros,
    dayKey: today,
    atMs: nowMs,
  });
  return { recorded: true };
}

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
