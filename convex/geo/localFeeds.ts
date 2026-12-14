import { v } from 'convex/values';
import { internal } from '../_generated/api';
import {
  action,
  internalAction,
  internalMutation,
  query,
  type DatabaseReader,
  type DatabaseWriter,
} from '../_generated/server';
import { requireAdminToken } from './admin';
import {
  FEED_SOURCES,
  isSevereFeedItem,
  parseDotIncidents,
  parseNwsAlerts,
  parseRssOrAtom,
  sanitizeFeedUrl,
  type FeedSource,
  type NormalizedLocalFeedItem,
} from './localFeedsLogic';
import { easternMinute } from './sim';

/**
 * Verified Carolinas local feeds: newsrooms, alt-weeklies, city press feeds and
 * town-filtered aggregators. Every URL returned 200 with parseable RSS/Atom from
 * this host on 2026-12-08 (WUNC/WFAE, ABC11/WBTF, WISTV/Live5 and the McClatchy
 * newspapers' RSS endpoints are retired or 402/404 and are not listed).
 * `hubSlug` is the town an item lands in when its text names no Carolinas place.
 */
export interface CarolinasLocalRssFeed {
  name: string;
  url: string;
  hubSlug: string;
}

export const CAROLINAS_LOCAL_RSS_FEEDS: readonly CarolinasLocalRssFeed[] = [
  { name: 'WCNC Charlotte', url: 'https://www.wcnc.com/feeds/syndication/rss/news/local', hubSlug: 'ballantyne' },
  { name: 'Queen City News', url: 'https://www.qcnews.com/feed/', hubSlug: 'dilworth' },
  { name: 'The Charlotte Ledger', url: 'https://charlotteledger.substack.com/feed', hubSlug: 'dilworth' },
  { name: 'Lake Norman Publications', url: 'https://www.lakenormanpublications.com/feed/', hubSlug: 'lake-norman' },
  { name: 'City of Asheville news', url: 'https://www.ashevillenc.gov/feed/', hubSlug: 'asheville' },
  { name: 'Mountain Xpress', url: 'https://mountainx.com/feed/', hubSlug: 'asheville' },
  { name: 'WSPA 7News', url: 'https://www.wspa.com/feed/', hubSlug: 'spartanburg' },
  { name: 'Greenville Journal', url: 'https://greenvillejournal.com/feed/', hubSlug: 'greenville' },
  { name: 'Upstate Business Journal', url: 'https://upstatebusinessjournal.com/feed/', hubSlug: 'greenville' },
  { name: 'Charleston City Paper', url: 'https://charlestoncitypaper.com/feed/', hubSlug: 'charleston' },
  { name: 'WCBD News 2', url: 'https://www.counton2.com/feed/', hubSlug: 'charleston' },
  {
    name: 'City of Charleston news',
    url: 'https://www.charleston-sc.gov/RSSFeed.aspx?ModID=1&CID=All-News',
    hubSlug: 'charleston',
  },
  {
    name: 'The Post and Courier',
    url: 'https://www.postandcourier.com/search/?f=rss&t=article&c=news&l=20',
    hubSlug: 'charleston',
  },
  { name: 'Town of Mount Pleasant news', url: 'https://www.mountpleasant.org/feed/', hubSlug: 'mount-pleasant' },
  {
    name: 'City of Beaufort news',
    url: 'https://www.cityofbeaufort.org/RSSFeed.aspx?ModID=1&CID=All-News',
    hubSlug: 'beaufort',
  },
  {
    name: 'Town of Fort Mill news',
    url: 'https://www.fortmillsc.gov/RSSFeed.aspx?ModID=1&CID=All-News',
    hubSlug: 'fort-mill',
  },
  { name: 'Village of Wilmore news', url: 'https://www.wilmore.org/feed/', hubSlug: 'dilworth' },
  { name: 'ABC Columbia', url: 'https://www.abccolumbia.com/feed/', hubSlug: 'columbia' },
  { name: 'Google News: Ballantyne', url: 'https://news.google.com/rss/search?q=Ballantyne+Charlotte&hl=en-US&gl=US&ceid=US:en', hubSlug: 'ballantyne' },
  { name: 'Google News: Monroe', url: 'https://news.google.com/rss/search?q=Monroe+NC&hl=en-US&gl=US&ceid=US:en', hubSlug: 'monroe' },
  { name: 'Google News: Weddington', url: 'https://news.google.com/rss/search?q=Weddington+NC&hl=en-US&gl=US&ceid=US:en', hubSlug: 'weddington' },
  { name: 'Google News: Fort Mill', url: 'https://news.google.com/rss/search?q=Fort+Mill+SC&hl=en-US&gl=US&ceid=US:en', hubSlug: 'fort-mill' },
  { name: 'Google News: Beaufort', url: 'https://news.google.com/rss/search?q=Beaufort+SC&hl=en-US&gl=US&ceid=US:en', hubSlug: 'beaufort' },
  { name: 'Google News: Bluffton', url: 'https://news.google.com/rss/search?q=Bluffton+SC&hl=en-US&gl=US&ceid=US:en', hubSlug: 'bluffton' },
  { name: 'Google News: Summerville', url: 'https://news.google.com/rss/search?q=Summerville+SC&hl=en-US&gl=US&ceid=US:en', hubSlug: 'summerville' },
];

const RSS_HUB_BY_URL = new Map(CAROLINAS_LOCAL_RSS_FEEDS.map((feed) => [feed.url, feed.hubSlug]));

/** Town default for one upstream RSS URL; unknown publishers fall back to the network. */
export function resolveRssHubDefault(upstreamUrl: string): string {
  return RSS_HUB_BY_URL.get(String(upstreamUrl ?? '').trim()) ?? 'network';
}

export const DEFAULT_FEED_UPSTREAM_URLS: Record<FeedSource, string> = {
  nws: 'https://api.weather.gov/alerts/active?area=NC,SC',
  ncdot: 'https://eapps.ncdot.gov/services/traffic-prod/v1/incidents/?recent=true',
  scdot: 'https://www.511sc.org/api/v2/get/incidents',
  rss: CAROLINAS_LOCAL_RSS_FEEDS.map((feed) => feed.url).join(','),
};

const ENV_KEY_BY_SOURCE: Record<FeedSource, string> = {
  nws: 'AITOWN_NWS_ALERTS_URL',
  ncdot: 'AITOWN_NCDOT_FEEDS_URL',
  scdot: 'AITOWN_SCDOT_FEEDS_URL',
  rss: 'AITOWN_LOCAL_RSS_URLS',
};

const FEED_FETCH_TIMEOUT_MS = 10_000;
const FEED_USER_AGENT = 'aitown.tv (ops@aitown.tv)';
/** Newest items kept per RSS feed; the town only needs today's headlines. */
const MAX_ITEMS_PER_RSS_FEED = 10;
/** Rows per write mutation so 25 feeds never exceed one mutation's work budget. */
const FEED_WRITE_CHUNK = 40;

export type SourceSyncStatus =
  | { ok: true; count: number; items: number }
  | { ok: true; skipped: true; reason: 'no_upstream_url' }
  | { ok: false; count: 0; error: string };

export interface SyncFeedsResult {
  ok: true;
  syncedCount: number;
  deduplicatedCount: number;
  sourceStatuses: Record<string, SourceSyncStatus>;
  errors: string[];
}

function clampFeedsLimit(limit?: number): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return 30;
  return Math.min(100, Math.max(1, Math.floor(limit)));
}

function fallbackHubName(hubSlug: string): string {
  if (hubSlug === 'network') return 'Carolinas Network';
  return hubSlug
    .split('-')
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join(' ');
}

function resolveUpstreamRawForSource(
  source: FeedSource,
  upstreamUrls?: Record<string, string>,
): { kind: 'configured'; raw: string; fromOverride: boolean } | { kind: 'unconfigured' } {
  if (upstreamUrls && Object.prototype.hasOwnProperty.call(upstreamUrls, source)) {
    const overrideRaw = String(upstreamUrls[source] ?? '').trim();
    if (!overrideRaw) return { kind: 'unconfigured' };
    return { kind: 'configured', raw: overrideRaw, fromOverride: true };
  }
  const envVal = process.env[ENV_KEY_BY_SOURCE[source]];
  if (envVal !== undefined) {
    const trimmed = envVal.trim();
    if (!trimmed) return { kind: 'unconfigured' };
    return { kind: 'configured', raw: trimmed, fromOverride: false };
  }
  const def = DEFAULT_FEED_UPSTREAM_URLS[source];
  if (!def) return { kind: 'unconfigured' };
  return { kind: 'configured', raw: def, fromOverride: false };
}

export const localFeedsHandlers = {
  async upsertFeedBatch(
    db: DatabaseWriter,
    args: {
      items: NormalizedLocalFeedItem[];
      nowMs?: number;
    },
  ) {
    const nowMs =
      typeof args.nowMs === 'number' && Number.isFinite(args.nowMs) ? args.nowMs : Date.now();
    let syncedCount = 0;
    let deduplicatedCount = 0;
    let promotedEvents = 0;
    let promotedMemories = 0;

    const hubNameCache = new Map<string, string>();
    const residentsCache = new Map<string, Array<{ hubSlug: string; idx: number }>>();

    const getHubName = async (hubSlug: string): Promise<string> => {
      const cached = hubNameCache.get(hubSlug);
      if (cached) return cached;
      const hub = await (db as any)
        .query('hubs')
        .withIndex('slug', (q: any) => q.eq('slug', hubSlug))
        .first();
      const resolved = String(hub?.name || fallbackHubName(hubSlug));
      hubNameCache.set(hubSlug, resolved);
      return resolved;
    };

    const getHubResidents = async (
      hubSlug: string,
    ): Promise<Array<{ hubSlug: string; idx: number }>> => {
      const cached = residentsCache.get(hubSlug);
      if (cached) return cached;
      const rows = await (db as any)
        .query('townsfolk')
        .withIndex('hub', (q: any) => q.eq('hubSlug', hubSlug))
        .take(3);
      const list = (Array.isArray(rows) ? rows : []).map((r: any) => ({
        hubSlug: String(r.hubSlug),
        idx: Number(r.idx),
      }));
      residentsCache.set(hubSlug, list);
      return list;
    };

    for (const item of args.items) {
      if (!item || !item.externalId || !item.title) continue;

      const existing = await (db as any)
        .query('localFeedItems')
        .withIndex('externalId', (q: any) => q.eq('externalId', item.externalId))
        .first();

      if (existing) {
        await (db as any).patch(existing._id, {
          source: item.source,
          hubSlug: item.hubSlug,
          title: item.title,
          summary: item.summary,
          severity: item.severity,
          url: item.url,
          publishedAt: item.publishedAt,
          expiresAt: item.expiresAt,
          fetchedAt: nowMs,
        });
        deduplicatedCount += 1;
      } else {
        await (db as any).insert('localFeedItems', {
          externalId: item.externalId,
          source: item.source,
          hubSlug: item.hubSlug,
          title: item.title,
          summary: item.summary,
          severity: item.severity,
          url: item.url,
          publishedAt: item.publishedAt,
          expiresAt: item.expiresAt,
          fetchedAt: nowMs,
        });
        syncedCount += 1;
      }

      if (isSevereFeedItem(item)) {
        const existingEvent = await (db as any)
          .query('townEvents')
          .withIndex('externalId', (q: any) => q.eq('externalId', item.externalId))
          .first();

        if (!existingEvent) {
          const hubName = await getHubName(item.hubSlug);
          const kind =
            item.source === 'nws' ? 'weather' : item.source === 'rss' ? 'news' : 'traffic';

          await (db as any).insert('townEvents', {
            externalId: item.externalId,
            severity: item.severity,
            source: item.source,
            hubSlug: item.hubSlug,
            hubName,
            title: item.title,
            description: item.summary || item.title,
            kind,
            activeUntil: item.expiresAt,
            createdAt: nowMs,
          });
          promotedEvents += 1;

          const residents = await getHubResidents(item.hubSlug);
          const simMinute = easternMinute(nowMs);
          for (const resident of residents.slice(0, 3)) {
            await (db as any).insert('geoMemories', {
              hubSlug: resident.hubSlug,
              idx: resident.idx,
              kind: 'event',
              text: `${item.source.toUpperCase()} alert in ${hubName}: ${item.title}`.slice(0, 240),
              importance: 7,
              placeName: hubName,
              simMinute,
              createdAt: nowMs,
            });
            promotedMemories += 1;
          }
        }
      }
    }

    return {
      ok: true as const,
      syncedCount,
      deduplicatedCount,
      promotedEvents,
      promotedMemories,
    };
  },

  async listFeeds(
    db: DatabaseReader,
    args: {
      hubSlug?: string;
      source?: string;
      includeExpired?: boolean;
      limit?: number;
      nowMs?: number;
    } = {},
  ) {
    const nowMs =
      typeof args.nowMs === 'number' && Number.isFinite(args.nowMs) ? args.nowMs : Date.now();
    const limit = clampFeedsLimit(args.limit);
    const hubFilter = args.hubSlug?.trim().toLowerCase() || undefined;
    const sourceFilter = args.source?.trim().toLowerCase() || undefined;
    const includeExpired = Boolean(args.includeExpired);

    const rawRows = sourceFilter
      ? await (db as any)
          .query('localFeedItems')
          .withIndex('sourceTime', (q: any) => q.eq('source', sourceFilter))
          .order('desc')
          .take(500)
      : await (db as any)
          .query('localFeedItems')
          .withIndex('publishedAt')
          .order('desc')
          .take(500);

    const items = (Array.isArray(rawRows) ? rawRows : [])
      .filter((item: any) => {
        if (!includeExpired && typeof item.expiresAt === 'number' && item.expiresAt <= nowMs) {
          return false;
        }
        if (sourceFilter && item.source !== sourceFilter) return false;
        if (hubFilter && item.hubSlug !== hubFilter && item.hubSlug !== 'network') return false;
        return true;
      })
      .sort((a: any, b: any) => (b.publishedAt ?? 0) - (a.publishedAt ?? 0))
      .slice(0, limit);

    const eventsRaw = await (db as any)
      .query('townEvents')
      .withIndex('recent')
      .order('desc')
      .take(100);

    const townEvents = (Array.isArray(eventsRaw) ? eventsRaw : [])
      .filter((ev: any) => {
        if (!includeExpired && typeof ev.activeUntil === 'number' && ev.activeUntil <= nowMs) {
          return false;
        }
        if (hubFilter && ev.hubSlug !== hubFilter && ev.hubSlug !== 'network') return false;
        return true;
      })
      .slice(0, 50);

    return {
      ok: true as const,
      items,
      count: items.length,
      townEvents,
    };
  },
};

export const listAdminFeeds = query({
  args: {
    token: v.string(),
    hubSlug: v.optional(v.string()),
    source: v.optional(v.string()),
    includeExpired: v.optional(v.boolean()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return localFeedsHandlers.listFeeds(ctx.db, {
      hubSlug: args.hubSlug,
      source: args.source,
      includeExpired: args.includeExpired,
      limit: args.limit,
    });
  },
});

export const saveFeedBatch = internalMutation({
  args: {
    items: v.array(
      v.object({
        externalId: v.string(),
        source: v.string(),
        hubSlug: v.string(),
        title: v.string(),
        summary: v.string(),
        severity: v.string(),
        url: v.string(),
        publishedAt: v.number(),
        expiresAt: v.number(),
      }),
    ),
    nowMs: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    return localFeedsHandlers.upsertFeedBatch(ctx.db, {
      items: args.items as NormalizedLocalFeedItem[],
      nowMs: args.nowMs,
    });
  },
});

async function fetchFeedText(url: string, source: FeedSource): Promise<string> {
  const accept =
    source === 'nws'
      ? 'application/geo+json, application/json'
      : source === 'rss'
        ? 'application/rss+xml, application/atom+xml, application/xml, text/xml'
        : 'application/json';
  const res = await fetch(url, {
    method: 'GET',
    headers: {
      'User-Agent': FEED_USER_AGENT,
      Accept: accept,
    },
    signal: AbortSignal.timeout(FEED_FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return await res.text();
}

async function runFeedSync(
  ctx: { runMutation: (ref: any, args: any) => Promise<any> },
  opts: { sources?: string[]; upstreamUrls?: Record<string, string> },
): Promise<SyncFeedsResult> {
  const nowMs = Date.now();
  const validSet = new Set<string>(FEED_SOURCES);
  const requestedSources: FeedSource[] =
    Array.isArray(opts.sources) && opts.sources.length > 0
      ? opts.sources
          .map((s) => String(s).trim().toLowerCase())
          .filter((s): s is FeedSource => validSet.has(s))
      : [...FEED_SOURCES];

  const sourceStatuses: Record<string, SourceSyncStatus> = {};
  const errors: string[] = [];
  const allParsedItems: NormalizedLocalFeedItem[] = [];

  for (const src of requestedSources) {
    const resolved = resolveUpstreamRawForSource(src, opts.upstreamUrls);
    if (resolved.kind === 'unconfigured') {
      sourceStatuses[src] = { ok: true, skipped: true, reason: 'no_upstream_url' };
      continue;
    }

    try {
      if (src === 'rss') {
        const candidates = resolved.raw
          .split(',')
          .map((u) => u.trim())
          .filter(Boolean);
        if (candidates.length === 0) {
          sourceStatuses[src] = { ok: true, skipped: true, reason: 'no_upstream_url' };
          continue;
        }
        const rssUrls: string[] = [];
        for (const c of candidates) {
          const valid = sanitizeFeedUrl(c);
          if (!valid) {
            throw new Error(`invalid upstream URL scheme for ${src}`);
          }
          rssUrls.push(valid);
        }

        const rssItems: NormalizedLocalFeedItem[] = [];
        const rssErrors: string[] = [];
        for (const rssUrl of rssUrls) {
          try {
            const rawText = await fetchFeedText(rssUrl, 'rss');
            const parsed = parseRssOrAtom(rawText, rssUrl, nowMs, {
              defaultHub: resolveRssHubDefault(rssUrl),
            })
              .sort((a, b) => b.publishedAt - a.publishedAt)
              .slice(0, MAX_ITEMS_PER_RSS_FEED);
            rssItems.push(...parsed);
          } catch (err) {
            rssErrors.push(err instanceof Error ? err.message : String(err));
          }
        }
        if (rssItems.length === 0 && rssErrors.length > 0) {
          throw new Error(rssErrors.join('; '));
        }
        allParsedItems.push(...rssItems);
        sourceStatuses[src] = { ok: true, count: rssItems.length, items: rssItems.length };
      } else {
        const validUrl = sanitizeFeedUrl(resolved.raw);
        if (!validUrl) {
          throw new Error(`invalid upstream URL scheme for ${src}`);
        }
        const rawText = await fetchFeedText(validUrl, src);
        const parsed =
          src === 'nws'
            ? parseNwsAlerts(rawText, validUrl, nowMs)
            : parseDotIncidents(rawText, src, validUrl, nowMs);
        allParsedItems.push(...parsed);
        sourceStatuses[src] = { ok: true, count: parsed.length, items: parsed.length };
      }
    } catch (err) {
      const msg = `${src}: ${err instanceof Error ? err.message : String(err)}`.slice(0, 240);
      errors.push(msg);
      sourceStatuses[src] = { ok: false, count: 0, error: msg };
    }
  }

  let syncedCount = 0;
  let deduplicatedCount = 0;
  for (let offset = 0; offset < allParsedItems.length; offset += FEED_WRITE_CHUNK) {
    const batchRes = await ctx.runMutation((internal.geo as any).localFeeds.saveFeedBatch, {
      items: allParsedItems.slice(offset, offset + FEED_WRITE_CHUNK),
      nowMs,
    });
    syncedCount += Number(batchRes?.syncedCount ?? 0);
    deduplicatedCount += Number(batchRes?.deduplicatedCount ?? 0);
  }

  return {
    ok: true,
    syncedCount,
    deduplicatedCount,
    sourceStatuses,
    errors,
  };
}

export const syncAll = internalAction({
  args: {
    sources: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args): Promise<SyncFeedsResult> => {
    return await runFeedSync(ctx, { sources: args.sources });
  },
});

export const syncAdminFeeds = action({
  args: {
    token: v.string(),
    sources: v.optional(v.array(v.string())),
    upstreamUrls: v.optional(v.record(v.string(), v.string())),
  },
  handler: async (ctx, args): Promise<SyncFeedsResult> => {
    requireAdminToken(args.token);
    return await runFeedSync(ctx, {
      sources: args.sources,
      upstreamUrls: args.upstreamUrls,
    });
  },
});
