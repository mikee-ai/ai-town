import { v } from 'convex/values';
import type { Id } from '../_generated/dataModel';
import { internalQuery, mutation, query, type MutationCtx, type QueryCtx } from '../_generated/server';
import { easternDayKey } from './day';
import { applyCredit } from './logic/ledger';
import {
  API_KEY_PREFIX,
  MIN_TOPUP_MICROS,
  STARTER_CREDIT_MICROS,
  hashApiKey,
  mintApiKey,
  validateCampaign,
  validateCreative,
  validateSignup,
} from './logic/manageLogic';
import { campaignStatusValidator, placementKindValidator } from './schema';

/**
 * Self-serve advertiser API. Every write is authenticated by the advertiser's own
 * API key, which arrives as an argument from the HTTP layer or the AdsPanel. Only
 * the SHA-256 hash of a key is stored, so a database read cannot replay one.
 */

type AdvertiserRow = {
  _id: Id<'adsAdvertisers'>;
  status: 'active' | 'suspended';
  balanceMicros: number;
  name: string;
  contactEmail: string;
  apiKeyPrefix: string;
};

export async function requireAdvertiser(
  ctx: QueryCtx | MutationCtx,
  apiKey: string,
): Promise<AdvertiserRow> {
  const token = String(apiKey ?? '').trim();
  if (!token.startsWith(API_KEY_PREFIX)) throw new Error('invalid api key');
  const hash = await hashApiKey(token);
  const row = await ctx.db
    .query('adsAdvertisers')
    .withIndex('apiKeyHash', (q) => q.eq('apiKeyHash', hash))
    .unique();
  if (!row) throw new Error('invalid api key');
  if (row.status !== 'active') throw new Error('advertiser suspended');
  return row as AdvertiserRow;
}

export const signup = mutation({
  args: { name: v.string(), email: v.string() },
  handler: async (ctx, args) => {
    const valid = validateSignup({ name: args.name, email: args.email });
    if (!valid.ok) throw new Error(valid.error);

    const taken = await ctx.db
      .query('adsAdvertisers')
      .withIndex('contactEmail', (q) => q.eq('contactEmail', valid.email))
      .unique();
    if (taken) throw new Error('email already registered');

    const key = await mintApiKey();
    const nowMs = Date.now();
    const advertiserId = await ctx.db.insert('adsAdvertisers', {
      name: valid.name,
      contactEmail: valid.email,
      apiKeyHash: key.hash,
      apiKeyPrefix: key.prefix,
      balanceMicros: 0,
      status: 'active',
      createdAt: nowMs,
    });

    const credit = applyCredit({
      balanceMicros: 0,
      amountMicros: STARTER_CREDIT_MICROS,
      memo: 'starter credit',
      atMs: nowMs,
    });
    await ctx.db.patch(advertiserId, { balanceMicros: credit.balanceMicros });
    await ctx.db.insert('adsLedger', { advertiserId, ...credit.row });

    return {
      advertiserId,
      // Returned once. The advertiser must keep it.
      apiKey: key.token,
      apiKeyPrefix: key.prefix,
      balanceMicros: credit.balanceMicros,
    };
  },
});

export const topup = mutation({
  args: { apiKey: v.string(), amountMicros: v.number() },
  handler: async (ctx, args) => {
    const advertiser = await requireAdvertiser(ctx, args.apiKey);
    if (!Number.isInteger(args.amountMicros) || args.amountMicros < MIN_TOPUP_MICROS) {
      throw new Error(`minimum top-up is ${MIN_TOPUP_MICROS} micros`);
    }
    const nowMs = Date.now();
    const credit = applyCredit({
      balanceMicros: advertiser.balanceMicros,
      amountMicros: args.amountMicros,
      memo: 'top-up',
      atMs: nowMs,
    });
    await ctx.db.patch(advertiser._id, { balanceMicros: credit.balanceMicros });
    await ctx.db.insert('adsLedger', { advertiserId: advertiser._id, ...credit.row });
    return { balanceMicros: credit.balanceMicros };
  },
});

export const createCampaign = mutation({
  args: {
    apiKey: v.string(),
    name: v.string(),
    objective: v.union(v.literal('cpm'), v.literal('cpc')),
    bidMicros: v.number(),
    dailyBudgetMicros: v.number(),
    totalBudgetMicros: v.number(),
    startAtMs: v.number(),
    endAtMs: v.number(),
    hubSlugs: v.array(v.string()),
    placementKinds: v.array(placementKindValidator),
  },
  handler: async (ctx, args) => {
    const advertiser = await requireAdvertiser(ctx, args.apiKey);
    const valid = validateCampaign(args);
    if (!valid.ok) throw new Error(valid.error);

    const nowMs = Date.now();
    const campaignId = await ctx.db.insert('adsCampaigns', {
      advertiserId: advertiser._id,
      ...valid.campaign,
      spentMicros: 0,
      spentTodayMicros: 0,
      spentDayKey: easternDayKey(nowMs),
      status: 'active',
      createdAt: nowMs,
    });
    return { campaignId };
  },
});

export const createCreative = mutation({
  args: {
    apiKey: v.string(),
    campaignId: v.id('adsCampaigns'),
    headline: v.string(),
    body: v.string(),
    ctaLabel: v.string(),
    ctaUrl: v.string(),
    accentColor: v.string(),
    productName: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const advertiser = await requireAdvertiser(ctx, args.apiKey);
    const campaign = await ctx.db.get(args.campaignId);
    if (!campaign || campaign.advertiserId !== advertiser._id) throw new Error('campaign not found');

    const valid = validateCreative(args);
    if (!valid.ok) throw new Error(valid.error);

    const creativeId = await ctx.db.insert('adsCreatives', {
      advertiserId: advertiser._id,
      campaignId: args.campaignId,
      ...valid.creative,
      productName: String(args.productName ?? valid.creative.headline).trim().slice(0, 80),
      status: 'active',
      createdAt: Date.now(),
    });
    return { creativeId };
  },
});

export const setCampaignStatus = mutation({
  args: { apiKey: v.string(), campaignId: v.id('adsCampaigns'), status: campaignStatusValidator },
  handler: async (ctx, args) => {
    const advertiser = await requireAdvertiser(ctx, args.apiKey);
    const campaign = await ctx.db.get(args.campaignId);
    if (!campaign || campaign.advertiserId !== advertiser._id) throw new Error('campaign not found');
    await ctx.db.patch(args.campaignId, { status: args.status });
    return { campaignId: args.campaignId, status: args.status };
  },
});

/** The advertiser's own dashboard: balance, campaigns, spend, impressions. */
export const myStats = query({
  args: { apiKey: v.string() },
  handler: async (ctx, args) => {
    const advertiser = await requireAdvertiser(ctx, args.apiKey);
    const campaigns = await ctx.db
      .query('adsCampaigns')
      .withIndex('advertiserId', (q) => q.eq('advertiserId', advertiser._id))
      .collect();

    const rows = [];
    for (const campaign of campaigns) {
      const creative = await ctx.db
        .query('adsCreatives')
        .withIndex('campaignId', (q) => q.eq('campaignId', campaign._id))
        .filter((q) => q.eq(q.field('status'), 'active'))
        .first();
      const events = await ctx.db
        .query('adsEvents')
        .withIndex('campaignId', (q) => q.eq('campaignId', campaign._id))
        .collect();
      rows.push({
        campaignId: campaign._id,
        name: campaign.name,
        status: campaign.status,
        objective: campaign.objective,
        bidMicros: campaign.bidMicros,
        spentMicros: campaign.spentMicros,
        totalBudgetMicros: campaign.totalBudgetMicros,
        dailyBudgetMicros: campaign.dailyBudgetMicros,
        spentTodayMicros: campaign.spentDayKey === easternDayKey(Date.now()) ? campaign.spentTodayMicros : 0,
        impressions: events.filter((e) => e.kind === 'impression').length,
        clicks: events.filter((e) => e.kind === 'click').length,
        headline: creative?.headline ?? null,
        accentColor: creative?.accentColor ?? null,
      });
    }

    return {
      advertiserId: advertiser._id,
      name: advertiser.name,
      apiKeyPrefix: advertiser.apiKeyPrefix,
      balanceMicros: advertiser.balanceMicros,
      campaigns: rows,
    };
  },
});

/** Operator view: the whole platform in one read, no keys exposed. Internal only. */
export const platformSummary = internalQuery({
  args: {},
  handler: async (ctx) => {
    const advertisers = await ctx.db.query('adsAdvertisers').take(500);
    const campaigns = await ctx.db.query('adsCampaigns').take(500);
    const today = easternDayKey(Date.now());
    const events = await ctx.db.query('adsEvents').order('desc').take(500);

    const todayEvents = events.filter((e) => e.dayKey === today);
    return {
      advertisers: advertisers.length,
      activeAdvertisers: advertisers.filter((a) => a.status === 'active').length,
      balanceMicros: advertisers.reduce((sum, a) => sum + a.balanceMicros, 0),
      campaigns: campaigns.length,
      activeCampaigns: campaigns.filter((c) => c.status === 'active').length,
      spentMicros: campaigns.reduce((sum, c) => sum + c.spentMicros, 0),
      impressionsToday: todayEvents.filter((e) => e.kind === 'impression').length,
      clicksToday: todayEvents.filter((e) => e.kind === 'click').length,
      spentTodayMicros: todayEvents.reduce((sum, e) => sum + e.costMicros, 0),
      recent: events.slice(0, 20).map((e) => ({
        kind: e.kind,
        placementKind: e.placementKind,
        hubSlug: e.hubSlug,
        costMicros: e.costMicros,
        atMs: e.atMs,
      })),
    };
  },
});
