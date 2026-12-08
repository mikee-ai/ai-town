/**
 * Live per-hub Community Desk probe.
 *
 * Run: bun scripts/community-live-probe.ts
 * It performs read-only GETs: City-Data forum index/search pages and public RSS feeds.
 * It never posts, emails, deploys, or writes to the database.
 */
import {
  buildThreadFromFeedItem,
  communityForumVenue,
  isThreadFresh,
  outletCoversHub,
  planNewThreadPrompts,
  type CommunityThreadLike,
} from '../convex/geo/communityLogic';
import { COMMUNITY_OUTLETS, communityOutletSeed } from '../convex/geo/communityOutlets';
import { parseCityDataForumThreads } from '../convex/geo/communityForums';
import {
  CAROLINAS_HUB_LOCATIONS,
  parseRssOrAtom,
  sanitizeFeedUrl,
} from '../convex/geo/localFeedsLogic';

const PRIMARY_HUBS = new Set([
  'asheville',
  'ballantyne',
  'beaufort',
  'bluffton',
  'charleston',
  'dilworth',
  'columbia',
  'fort-mill',
  'greenville',
  'lake-norman',
  'monroe',
  'mount-pleasant',
  'spartanburg',
  'summerville',
  'weddington',
]);

const UA = 'aitown.tv community desk probe (ops@aitown.tv)';
const statusCache = new Map<string, number>();
const nowMs = Date.now();
let failures = 0;

async function httpStatus(url: string): Promise<number> {
  if (statusCache.has(url)) return statusCache.get(url)!;
  let code = 0;
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,application/xml' },
      signal: AbortSignal.timeout(15_000),
    });
    code = res.status;
    await res.body?.cancel();
  } catch {
    code = 0;
  }
  statusCache.set(url, code);
  return code;
}

async function fetchText(url: string): Promise<string> {
  let lastStatus = 0;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/rss+xml,application/atom+xml,application/xml,text/xml',
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.ok) return res.text();
    lastStatus = res.status;
    await res.body?.cancel();
    if (res.status !== 429 && res.status < 500) break;
    if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 800 * (attempt + 1)));
  }
  throw new Error(`HTTP ${lastStatus}`);
}

async function main() {
  const items = new Map<string, CommunityThreadLike[]>();
  const feedStories: CommunityThreadLike[] = [];
  const forumStories: CommunityThreadLike[] = [];
  const failedForumSlugs = new Set<string>();
  const sourceStatus: Record<string, string> = {};

  for (const outlet of COMMUNITY_OUTLETS) {
    if (!outlet.feedUrl) continue;
    const url = sanitizeFeedUrl(outlet.feedUrl);
    if (!url) continue;
    try {
      const raw = await fetchText(url);
      let parsed = parseRssOrAtom(raw, url, nowMs);
      if (outlet.feedQuery) {
        const q = outlet.feedQuery.toLowerCase();
        parsed = parsed.filter((i) => `${i.title} ${i.summary}`.toLowerCase().includes(q));
      }
      const target = outlet.commentOutletSlug
        ? communityOutletSeed(outlet.commentOutletSlug)
        : undefined;
      const built: CommunityThreadLike[] = [];
      for (const item of parsed.slice(0, 40)) {
        const thread = buildThreadFromFeedItem({
          outlet,
          ...(target ? { commentOutlet: target } : {}),
          item,
        });
        if (thread) built.push(thread);
      }
      feedStories.push(...built);
      items.set(outlet.slug, built);
      sourceStatus[outlet.slug] = `feed 200 · ${built.length} routed`;
    } catch (err) {
      items.set(outlet.slug, []);
      failures += 1;
      sourceStatus[outlet.slug] = `feed ERR ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  for (const outlet of COMMUNITY_OUTLETS) {
    if (!outlet.forumDiscoveryUrl) continue;
    try {
      let raw = '';
      const pageCount = Math.max(1, Math.min(10, Math.floor(outlet.forumDiscoveryPages ?? 1)));
      for (let page = 1; page <= pageCount; page += 1) {
        const pageUrl =
          page === 1
            ? outlet.forumDiscoveryUrl
            : new URL(
                `index${page}.html`,
                outlet.forumDiscoveryUrl.endsWith('/')
                  ? outlet.forumDiscoveryUrl
                  : `${outlet.forumDiscoveryUrl}/`,
              ).toString();
        raw += `${await fetchText(pageUrl)}\n`;
      }
      const parsed = parseCityDataForumThreads(raw, outlet.forumDiscoveryUrl, {
        ...(outlet.forumQuery ? { query: outlet.forumQuery } : {}),
        ...(outlet.forumRequireMatch ? { requireMatch: true } : {}),
        limit: 30,
        nowMs,
      });
      const built: CommunityThreadLike[] = [];
      for (const item of parsed) {
        const thread = buildThreadFromFeedItem({ outlet, item });
        if (thread) built.push(thread);
      }
      items.set(outlet.slug, built);
      forumStories.push(...built);
      sourceStatus[outlet.slug] = `forum 200 · ${built.length} routed`;
    } catch (err) {
      items.set(outlet.slug, []);
      failedForumSlugs.add(outlet.slug);
      failures += 1;
      sourceStatus[outlet.slug] = `forum ERR ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  const primaryHubs = CAROLINAS_HUB_LOCATIONS.filter((h) => PRIMARY_HUBS.has(h.slug));
  const plannedNewThreads = planNewThreadPrompts({
    hubs: primaryHubs,
    outlets: COMMUNITY_OUTLETS,
    forumThreads: forumStories,
    feedStories,
    nowMs,
    unavailableForumSlugs: failedForumSlugs,
  });

  for (const hub of primaryHubs) {
    const forumVenues = COMMUNITY_OUTLETS.filter(
      (o) =>
        (o.kind === 'forum' || o.kind === 'community') &&
        o.acceptsComments &&
        outletCoversHub(o, hub.slug),
    );
    const feedSources = COMMUNITY_OUTLETS.filter((o) => {
      if (!o.feedUrl) return false;
      const target = o.commentOutletSlug ? communityOutletSeed(o.commentOutletSlug) : o;
      return Boolean(target && outletCoversHub(target, hub.slug));
    });
    const forumIds = new Set<string>();
    for (const venue of forumVenues) {
      for (const thread of items.get(venue.slug) ?? []) {
        if (thread.coverageHubs.includes(hub.slug)) forumIds.add(thread.externalId);
      }
    }
    const feedIds = new Set<string>();
    for (const source of feedSources) {
      for (const thread of items.get(source.slug) ?? []) {
        if (isThreadFresh(thread, nowMs) && thread.coverageHubs.includes(hub.slug)) {
          feedIds.add(thread.externalId);
        }
      }
    }
    const actualForumThreads = forumIds.size;
    const hubPrompts = plannedNewThreads.filter((t) => t.hubSlug === hub.slug);
    const newThreadPrompts = hubPrompts.length;
    const promptForums = new Set(hubPrompts.map((t) => t.outletSlug));
    const feedThreads = feedIds.size;

    const venueLines: string[] = [];
    for (const venue of forumVenues) {
      const blocked = venue.accessStatus === 'blocked';
      const submit = blocked
        ? 0
        : venue.submissionUrl
          ? await httpStatus(venue.submissionUrl)
          : 0;
      const watchUrl = communityForumVenue(hub.slug, venue).watchlistUrl;
      const watchlist = watchUrl ? await httpStatus(watchUrl) : 0;
      const form = blocked || !venue.forumNewThreadUrl
        ? 0
        : await httpStatus(venue.forumNewThreadUrl);
      if (!blocked && venue.forumNewThreadUrl) {
        sourceStatus[`newthread:${venue.slug}`] = `form ${form || 'ERR'} · ${venue.forumNewThreadUrl}`;
        if (form !== 200) failures += 1;
      }
      if (!blocked && venue.submissionUrl && submit !== 200) failures += 1;
      if (!blocked && watchUrl && watchlist !== 200) failures += 1;
      const access = venue.accessStatus ?? 'open';
      venueLines.push(
        `${venue.name} [${access}] submit=${blocked ? 'blocked' : submit || 'n/a'} ` +
          `newthread=${blocked || !venue.forumNewThreadUrl ? 'n/a' : form || 'ERR'} ` +
          `watchlist=${watchlist || 'n/a'}` +
          (venue.blockedReason ? ` (${venue.blockedReason})` : ''),
      );
    }
    const fallbackWatchlist = forumVenues.length
      ? communityForumVenue(hub.slug, forumVenues[0]).watchlistUrl
      : undefined;
    if (!venueLines.length && fallbackWatchlist) {
      venueLines.push(`watchlist only: ${fallbackWatchlist}`);
    }

    console.log(
      `${hub.slug.padEnd(15)} actualForumThreads=${String(actualForumThreads).padStart(2)} ` +
        `newThreadPrompts=${String(newThreadPrompts).padStart(2)} ` +
        `feedThreads=${String(feedThreads).padStart(2)} venues=${forumVenues.length}`,
    );
    for (const line of venueLines) console.log(`  venue: ${line}`);
    if (promptForums.size > 0) {
      console.log(`  new-thread forum: ${[...promptForums].join(', ')}`);
    }
    const watchVenue = forumVenues.find((v) => v.accessStatus !== 'blocked') ?? forumVenues[0];
    if (watchVenue) {
      const watch = communityForumVenue(hub.slug, watchVenue);
      if (watch.watchlistUrl) {
        console.log(`  query: "${watch.watchlistQuery ?? ''}" -> ${watch.watchlistUrl}`);
      }
    }
  }

  console.log(
    '\nNote: newThreadPrompts is the current live plan; this read-only probe does not query stored prompts.',
  );
  console.log('\nSources:');
  for (const [slug, status] of Object.entries(sourceStatus)) {
    console.log(`  ${slug.padEnd(30)} ${status}`);
  }
  if (failures > 0) {
    console.error(`\n${failures} source(s) failed; probe is not healthy.`);
    process.exitCode = 1;
  }
}

await main();
