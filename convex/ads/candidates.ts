import type { Doc, Id } from '../_generated/dataModel';
import type { DatabaseReader } from '../_generated/server';
import type { AdCandidate } from './logic/auction';
import type { PlacementKind } from './logic/pricing';
import { easternDayKey } from './day';

/** One auction candidate from a campaign and its chosen creative. */
export function toCandidate(args: {
  campaign: Doc<'adsCampaigns'>;
  creativeId: string;
  advertiser: Doc<'adsAdvertisers'>;
  today: string;
}): AdCandidate {
  const { campaign, advertiser, creativeId, today } = args;
  return {
    campaignId: campaign._id as string,
    creativeId,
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
  };
}

/**
 * Load every active campaign as an auction candidate for one slot.
 *
 * The daily bucket is computed, not trusted: a campaign whose `spentDayKey` is
 * not today reads as zero spent today, so a missed rollover cannot block it.
 */
export async function loadCandidates(
  db: DatabaseReader,
  args: { hubSlug: string; placementKind: PlacementKind; nowMs: number },
): Promise<AdCandidate[]> {
  const today = easternDayKey(args.nowMs);
  const campaigns = await db
    .query('adsCampaigns')
    .withIndex('status', (q) => q.eq('status', 'active'))
    .take(200);

  const candidates: AdCandidate[] = [];
  for (const campaign of campaigns) {
    if (campaign.hubSlugs.length && !campaign.hubSlugs.includes(args.hubSlug)) continue;
    if (campaign.placementKinds.length && !campaign.placementKinds.includes(args.placementKind)) {
      continue;
    }
    const creative = await db
      .query('adsCreatives')
      .withIndex('campaignId', (q) => q.eq('campaignId', campaign._id))
      .filter((q) => q.eq(q.field('status'), 'active'))
      .first();
    if (!creative) continue;
    const advertiser = await db.get(campaign.advertiserId);
    if (!advertiser || advertiser.status !== 'active') continue;

    candidates.push(toCandidate({ campaign, creativeId: creative._id, advertiser, today }));
  }
  return candidates;
}

/** When this viewer last saw each creative, so the frequency cap can be enforced. */
export async function lastSeenMsByCreative(
  db: DatabaseReader,
  viewerKey: string,
  creativeIds: string[],
): Promise<Record<string, number>> {
  const seen: Record<string, number> = {};
  for (const creativeId of creativeIds) {
    const row = await db
      .query('adsEvents')
      .withIndex('creativeViewer', (q) =>
        q.eq('viewerKey', viewerKey).eq('creativeId', creativeId as Id<'adsCreatives'>),
      )
      .order('desc')
      .first();
    if (row) seen[creativeId] = row.atMs;
  }
  return seen;
}

/** How many product seeds this resident already carries today. */
export async function seedsTodayFor(
  db: DatabaseReader,
  viewerKey: string,
  nowMs: number,
): Promise<number> {
  const rows = await db
    .query('adsEvents')
    .withIndex('viewerDay', (q) => q.eq('viewerKey', viewerKey).eq('dayKey', easternDayKey(nowMs)))
    .collect();
  return rows.filter((row) => row.placementKind === 'product_seed').length;
}
