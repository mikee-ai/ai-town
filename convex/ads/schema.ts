import { defineTable } from 'convex/server';
import { v } from 'convex/values';
import { PLACEMENT_KINDS } from './logic/pricing';

/**
 * AI Town · Ads — the inventory is the town.
 *
 * Money is stored as integer micros (1,000,000 = $1). Every table that moves
 * money says so in micros, so a $0.0001 impression is exact.
 */

export const placementKindValidator = v.union(
  ...PLACEMENT_KINDS.map((kind) => v.literal(kind)),
);

export const campaignStatusValidator = v.union(
  v.literal('draft'),
  v.literal('active'),
  v.literal('paused'),
  v.literal('exhausted'),
  v.literal('ended'),
);

export const adsTables = {
  adsAdvertisers: defineTable({
    name: v.string(),
    contactEmail: v.string(),
    /** SHA-256 of the token. The token itself is never stored. */
    apiKeyHash: v.string(),
    apiKeyPrefix: v.string(),
    balanceMicros: v.number(),
    status: v.union(v.literal('active'), v.literal('suspended')),
    createdAt: v.number(),
  })
    .index('apiKeyHash', ['apiKeyHash'])
    .index('contactEmail', ['contactEmail']),

  adsCampaigns: defineTable({
    advertiserId: v.id('adsAdvertisers'),
    name: v.string(),
    objective: v.union(v.literal('cpm'), v.literal('cpc')),
    bidMicros: v.number(),
    dailyBudgetMicros: v.number(),
    totalBudgetMicros: v.number(),
    spentMicros: v.number(),
    spentTodayMicros: v.number(),
    /** Eastern date the daily bucket belongs to, `YYYY-MM-DD`. */
    spentDayKey: v.string(),
    status: campaignStatusValidator,
    startAtMs: v.number(),
    endAtMs: v.number(),
    hubSlugs: v.array(v.string()),
    placementKinds: v.array(placementKindValidator),
    createdAt: v.number(),
  })
    .index('advertiserId', ['advertiserId'])
    .index('status', ['status']),

  adsCreatives: defineTable({
    advertiserId: v.id('adsAdvertisers'),
    campaignId: v.id('adsCampaigns'),
    headline: v.string(),
    body: v.string(),
    ctaLabel: v.string(),
    ctaUrl: v.string(),
    accentColor: v.string(),
    /** The product a resident would use, for a product_seed placement. */
    productName: v.string(),
    status: v.union(v.literal('active'), v.literal('archived')),
    createdAt: v.number(),
  })
    .index('campaignId', ['campaignId'])
    .index('advertiserId', ['advertiserId']),

  adsPlacements: defineTable({
    slotId: v.string(),
    placementKind: placementKindValidator,
    hubSlug: v.string(),
    placeId: v.optional(v.string()),
    venueKind: v.optional(v.string()),
    advertiserId: v.id('adsAdvertisers'),
    campaignId: v.id('adsCampaigns'),
    creativeId: v.id('adsCreatives'),
    assignedAtMs: v.number(),
    expiresAtMs: v.number(),
  })
    .index('slotId', ['slotId'])
    .index('hubSlug', ['hubSlug']),

  adsEvents: defineTable({
    advertiserId: v.id('adsAdvertisers'),
    campaignId: v.id('adsCampaigns'),
    creativeId: v.id('adsCreatives'),
    kind: v.union(v.literal('impression'), v.literal('click')),
    placementKind: placementKindValidator,
    hubSlug: v.string(),
    /** A viewer session, or `resident:<hub>:<idx>` for a product seed. */
    viewerKey: v.string(),
    costMicros: v.number(),
    dayKey: v.string(),
    atMs: v.number(),
  })
    .index('campaignId', ['campaignId'])
    .index('creativeViewer', ['viewerKey', 'creativeId'])
    .index('viewerDay', ['viewerKey', 'dayKey']),

  adsLedger: defineTable({
    advertiserId: v.id('adsAdvertisers'),
    kind: v.union(v.literal('credit'), v.literal('spend'), v.literal('adjustment')),
    amountMicros: v.number(),
    balanceAfterMicros: v.number(),
    memo: v.string(),
    atMs: v.number(),
  }).index('advertiserId', ['advertiserId']),
};
