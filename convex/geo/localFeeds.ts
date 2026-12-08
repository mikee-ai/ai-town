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

export const DEFAULT_FEED_UPSTREAM_URLS: Record<FeedSource, string> = {
  nws: 'https://api.weather.gov/alerts/active?area=NC,SC',
  ncdot: 'https://eapps.ncdot.gov/services/traffic-prod/v1/incidents/?recent=true',
  scdot: 'https://www.511sc.org/api/v2/get/incidents',
  // Verified 2026-12-08 from this host; WUNC/WFAE retired their public RSS endpoints.
  rss: 'https://mountainx.com/feed/,https://charlestoncitypaper.com/feed/,https://greenvillejournal.com/feed/,https://www.counton2.com/feed/',
};

const ENV_KEY_BY_SOURCE: Record<FeedSource, string> = {
  nws: 'AITOWN_NWS_ALERTS_URL',
  ncdot: 'AITOWN_NCDOT_FEEDS_URL',
  scdot: 'AITOWN_SCDOT_FEEDS_URL',
  rss: 'AITOWN_LOCAL_RSS_URLS',
};

const FEED_FETCH_TIMEOUT_MS = 10_000;
const FEED_USER_AGENT = 'aitown.tv (ops@aitown.tv)';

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
            rssItems.push(...parseRssOrAtom(rawText, rssUrl, nowMs));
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
  if (allParsedItems.length > 0) {
    const batchRes = await ctx.runMutation((internal.geo as any).localFeeds.saveFeedBatch, {
      items: allParsedItems,
      nowMs,
    });
    syncedCount = Number(batchRes?.syncedCount ?? 0);
    deduplicatedCount = Number(batchRes?.deduplicatedCount ?? 0);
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
