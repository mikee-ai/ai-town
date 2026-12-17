import type { Doc } from '../_generated/dataModel';
import { internalMutation } from '../_generated/server';
import { easternDayKey } from './day';
import { applyCredit } from './logic/ledger';
import {
  mintApiKey,
  validateCampaign,
  validateCreative,
  validateSignup,
} from './logic/manageLogic';
import type { PlacementKind } from './logic/pricing';

/**
 * Demo inventory: one active advertiser, campaign and creative for every
 * placement kind, so every surface has a real paid ad to serve.
 *
 * Run with `npx convex run ads/seed:seedDemoAds`. It is idempotent: a second
 * run keeps the advertiser and existing campaigns and adds only what is
 * missing. Every impression still goes through the normal auction and ledger.
 */

const DEMO_EMAIL = 'demo@aitown.tv';
const DEMO_NAME = 'AI Town Demo Advertiser';
const DEMO_CREDIT_MICROS = 10_000_000; // $10 simulated credit
const CAMPAIGN_BID_MICROS = 2_000_000; // $2.00 CPM
const CAMPAIGN_DAILY_MICROS = 500_000; // $0.50 a day
const CAMPAIGN_TOTAL_MICROS = 1_000_000; // $1.00 total
const DAY_MS = 86_400_000;
const RUN_DAYS = 30;

type DemoAd = {
  placementKind: PlacementKind;
  name: string;
  headline: string;
  body: string;
  ctaLabel: string;
  ctaUrl: string;
  accentColor: string;
  productName?: string;
};

const DEMO_ADS: DemoAd[] = [
  {
    placementKind: 'billboard',
    name: 'Demo · Billboard — Plant Street Coffee',
    headline: 'Plant Street Coffee',
    body: 'Small-batch roast on Plant Street. Open at 6 every morning.',
    ctaLabel: 'See the menu',
    ctaUrl: 'https://aitown.tv/',
    accentColor: '#f2b857',
  },
  {
    placementKind: 'venue_sign',
    name: 'Demo · Venue sign — Harborlight Books',
    headline: 'Harborlight Books',
    body: 'New stories from Carolina writers, on the shelf today.',
    ctaLabel: 'Browse books',
    ctaUrl: 'https://aitown.tv/',
    accentColor: '#5bc0eb',
  },
  {
    placementKind: 'tv_bumper',
    name: 'Demo · TV bumper — Pisgah Outfitters',
    headline: 'Pisgah Outfitters',
    body: 'Trail layers built for the Blue Ridge.',
    ctaLabel: 'Shop the pack',
    ctaUrl: 'https://aitown.tv/',
    accentColor: '#ff7a45',
  },
  {
    placementKind: 'lower_third',
    name: 'Demo · Lower third — Main Street Bakery',
    headline: 'Main Street Bakery',
    body: 'Warm biscuits and fresh coffee from 6 every morning.',
    ctaLabel: 'Find the bakery',
    ctaUrl: 'https://aitown.tv/',
    accentColor: '#e9c46a',
  },
  {
    placementKind: 'ticker',
    name: 'Demo · Network ticker — Blue Ridge Trail Co.',
    headline: 'Blue Ridge Trail Co.',
    body: 'Day packs and maps for Carolina hikes.',
    ctaLabel: 'Plan a hike',
    ctaUrl: 'https://aitown.tv/',
    accentColor: '#48c78e',
  },
  {
    placementKind: 'feed_post',
    name: 'Demo · Feed post — Winter Garden Market',
    headline: 'Winter Garden Market',
    body: 'Saturday produce, honey and flowers on Plant Street.',
    ctaLabel: 'See the vendors',
    ctaUrl: 'https://aitown.tv/',
    accentColor: '#ff6ec7',
  },
  {
    placementKind: 'product_seed',
    name: 'Demo · Product seed — Proof Trail Pack',
    headline: 'Pack light for Carolina trails',
    body: 'A light day pack for long Carolina walks.',
    ctaLabel: 'See the pack',
    ctaUrl: 'https://aitown.tv/',
    accentColor: '#d8ff3e',
    productName: 'Proof Trail Pack',
  },
];

export const seedDemoAds = internalMutation({
  args: {},
  handler: async (ctx) => {
    const nowMs = Date.now();
    const signup = validateSignup({ name: DEMO_NAME, email: DEMO_EMAIL });
    if (!signup.ok) throw new Error(`demo signup is invalid: ${signup.error}`);

    let advertiser = await ctx.db
      .query('adsAdvertisers')
      .withIndex('contactEmail', (q) => q.eq('contactEmail', signup.email))
      .unique();
    let advertiserCreated = false;
    if (!advertiser) {
      const key = await mintApiKey();
      const advertiserId = await ctx.db.insert('adsAdvertisers', {
        name: signup.name,
        contactEmail: signup.email,
        apiKeyHash: key.hash,
        apiKeyPrefix: key.prefix,
        balanceMicros: 0,
        status: 'active',
        createdAt: nowMs,
      });
      const credit = applyCredit({
        balanceMicros: 0,
        amountMicros: DEMO_CREDIT_MICROS,
        memo: 'demo seed credit',
        atMs: nowMs,
      });
      await ctx.db.patch(advertiserId, { balanceMicros: credit.balanceMicros });
      await ctx.db.insert('adsLedger', { advertiserId, ...credit.row });
      advertiser = await ctx.db.get(advertiserId);
      advertiserCreated = true;
    }
    if (!advertiser) throw new Error('demo advertiser could not be created');
    if (advertiser.status !== 'active') throw new Error('demo advertiser is suspended');

    const advertiserId = advertiser._id;
    // A re-run restores the demo credit, so re-armed campaigns can still spend.
    let balanceMicros = advertiser.balanceMicros;
    if (balanceMicros < DEMO_CREDIT_MICROS) {
      const topup = applyCredit({
        balanceMicros,
        amountMicros: DEMO_CREDIT_MICROS - balanceMicros,
        memo: 'demo seed top-up',
        atMs: nowMs,
      });
      await ctx.db.patch(advertiserId, { balanceMicros: topup.balanceMicros });
      await ctx.db.insert('adsLedger', { advertiserId, ...topup.row });
      balanceMicros = topup.balanceMicros;
    }

    const existingCampaigns = await ctx.db
      .query('adsCampaigns')
      .withIndex('advertiserId', (q) => q.eq('advertiserId', advertiserId))
      .collect();

    let campaignsCreated = 0;
    let campaignsUpdated = 0;
    let creativesCreated = 0;
    let creativesUpdated = 0;

    for (const ad of DEMO_ADS) {
      const validCampaign = validateCampaign({
        name: ad.name,
        objective: 'cpm',
        bidMicros: CAMPAIGN_BID_MICROS,
        dailyBudgetMicros: CAMPAIGN_DAILY_MICROS,
        totalBudgetMicros: CAMPAIGN_TOTAL_MICROS,
        startAtMs: nowMs - 60_000,
        endAtMs: nowMs + RUN_DAYS * DAY_MS,
        hubSlugs: [],
        placementKinds: [ad.placementKind],
      });
      if (!validCampaign.ok) {
        throw new Error(`demo campaign ${ad.placementKind} is invalid: ${validCampaign.error}`);
      }
      const validCreative = validateCreative({
        headline: ad.headline,
        body: ad.body,
        ctaLabel: ad.ctaLabel,
        ctaUrl: ad.ctaUrl,
        accentColor: ad.accentColor,
      });
      if (!validCreative.ok) {
        throw new Error(`demo creative ${ad.placementKind} is invalid: ${validCreative.error}`);
      }

      let campaign: Doc<'adsCampaigns'> | null =
        existingCampaigns.find((row) => row.name === ad.name) ?? null;
      if (!campaign) {
        const campaignId = await ctx.db.insert('adsCampaigns', {
          advertiserId: advertiser._id,
          ...validCampaign.campaign,
          spentMicros: 0,
          spentTodayMicros: 0,
          spentDayKey: easternDayKey(nowMs),
          status: 'active',
          createdAt: nowMs,
        });
        campaign = await ctx.db.get(campaignId);
        campaignsCreated++;
      } else {
        // Re-arm a demo campaign whose budget or window ran out, and keep it active.
        const today = easternDayKey(nowMs);
        const spentToday = campaign.spentDayKey === today ? campaign.spentTodayMicros : 0;
        const patch: {
          status?: 'active';
          startAtMs?: number;
          endAtMs?: number;
          totalBudgetMicros?: number;
          dailyBudgetMicros?: number;
        } = {};
        if (campaign.status !== 'active') patch.status = 'active';
        if (campaign.startAtMs > nowMs) patch.startAtMs = nowMs - 60_000;
        if (campaign.endAtMs <= nowMs + DAY_MS) patch.endAtMs = nowMs + RUN_DAYS * DAY_MS;
        if (campaign.totalBudgetMicros - campaign.spentMicros < CAMPAIGN_TOTAL_MICROS) {
          patch.totalBudgetMicros = campaign.spentMicros + CAMPAIGN_TOTAL_MICROS;
        }
        if (campaign.dailyBudgetMicros - spentToday < CAMPAIGN_DAILY_MICROS) {
          patch.dailyBudgetMicros = spentToday + CAMPAIGN_DAILY_MICROS;
        }
        if (Object.keys(patch).length) {
          await ctx.db.patch(campaign._id, patch);
          campaignsUpdated++;
        }
      }
      if (!campaign) throw new Error(`demo campaign ${ad.placementKind} could not be created`);

      const campaignRowId = campaign._id;
      const creative = await ctx.db
        .query('adsCreatives')
        .withIndex('campaignId', (q) => q.eq('campaignId', campaignRowId))
        .filter((q) => q.eq(q.field('status'), 'active'))
        .first();
      const productName = String(ad.productName ?? validCreative.creative.headline)
        .trim()
        .slice(0, 80);
      if (!creative) {
        await ctx.db.insert('adsCreatives', {
          advertiserId: advertiser._id,
          campaignId: campaign._id,
          ...validCreative.creative,
          productName,
          status: 'active',
          createdAt: nowMs,
        });
        creativesCreated++;
      } else if (
        creative.headline !== validCreative.creative.headline ||
        creative.body !== validCreative.creative.body ||
        creative.ctaLabel !== validCreative.creative.ctaLabel ||
        creative.ctaUrl !== validCreative.creative.ctaUrl ||
        creative.accentColor !== validCreative.creative.accentColor ||
        creative.productName !== productName
      ) {
        // Keep an existing demo creative in step with this file.
        await ctx.db.patch(creative._id, { ...validCreative.creative, productName });
        creativesUpdated++;
      }
    }

    return {
      advertiserId: advertiser._id,
      advertiserCreated,
      campaignsCreated,
      campaignsUpdated,
      creativesCreated,
      creativesUpdated,
      placementKinds: DEMO_ADS.map((ad) => ad.placementKind),
      balanceMicros,
      totalBudgetMicros: DEMO_ADS.length * CAMPAIGN_TOTAL_MICROS,
    };
  },
});
