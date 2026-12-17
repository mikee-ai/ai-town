/**
 * AI Town · Carolinas — in-world internet, unit 1: queries and the seed.
 *
 * One site, one author, three posts. The author is resolved from `townsfolk`
 * by the pinned channel number; the venues are resolved from `hubs.json` so no
 * place is ever invented; the third post is grounded in the newest NWS row for
 * the hub when one exists, and the run reports `grounded: 0` when it doesn't.
 */
import { v } from 'convex/values';
import hubData from '../../data/geo/hubs.json';
import { internalMutation, query } from '../_generated/server';
import {
  PINNED,
  PINNED_VENUES,
  groundingSentence,
  handleFor,
  pickGrounding,
  sortSitePosts,
  templatePosts,
  validatePostText,
  type TemplateVenue,
} from './webLogic';

type HubFile = {
  slug: string;
  name: string;
  places: { name: string; kind: string }[];
};

const HUBS: HubFile[] = (hubData as unknown as { hubs: HubFile[] }).hubs;

function pinnedHub(): HubFile {
  const hub = HUBS.find((h) => h.slug === PINNED.hubSlug);
  if (!hub) throw new Error(`web: hub ${PINNED.hubSlug} missing from data/geo/hubs.json`);
  return hub;
}

function pinnedVenues(): TemplateVenue[] {
  const hub = pinnedHub();
  return PINNED_VENUES.map((name) => {
    const place = hub.places.find((p) => p.name === name);
    if (!place) throw new Error(`web: venue ${name} missing from ${PINNED.hubSlug}.places`);
    return { name: place.name, kind: place.kind };
  });
}

/** Pinned publication for this hub, with a live post count. */
export const listSites = query({
  args: { hubSlug: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const sites = args.hubSlug
      ? await ctx.db
          .query('webSites')
          .withIndex('hub', (q) => q.eq('hubSlug', args.hubSlug as string))
          .take(20)
      : await ctx.db.query('webSites').take(20);
    const out = [];
    for (const site of sites) {
      const posts = await ctx.db
        .query('webPosts')
        .withIndex('site', (q) => q.eq('siteSlug', site.slug))
        .take(50);
      out.push({
        slug: site.slug,
        kind: site.kind,
        title: site.title,
        tagline: site.tagline,
        hubSlug: site.hubSlug,
        hubName: site.hubName,
        ownerName: site.ownerName ?? null,
        postCount: posts.length,
        latestSimMinute: posts.length ? Math.max(...posts.map((p) => p.simMinute)) : null,
      });
    }
    return out.sort((a, b) => a.title.localeCompare(b.title));
  },
});

export const siteBySlug = query({
  args: { slug: v.string() },
  handler: async (ctx, args) => {
    return await ctx.db
      .query('webSites')
      .withIndex('slug', (q) => q.eq('slug', args.slug))
      .first();
  },
});

export const sitePosts = query({
  args: { slug: v.string(), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const rows = await ctx.db
      .query('webPosts')
      .withIndex('site', (q) => q.eq('siteSlug', args.slug))
      .take(100);
    const limit = Math.min(50, Math.max(1, args.limit ?? 20));
    return sortSitePosts(rows).slice(0, limit);
  },
});

/**
 * What the pinned feed actually says for a hub right now. Real rows only — the
 * page shows "no active advisory" rather than inventing a local claim.
 */
export const feedStatus = query({
  args: { hubSlug: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const hubSlug = args.hubSlug ?? PINNED.hubSlug;
    const rows = await ctx.db
      .query('localFeedItems')
      .withIndex('hubTime', (q) => q.eq('hubSlug', hubSlug))
      .order('desc')
      .take(20);
    const nws = rows.filter((r) => r.source === PINNED.feedSource);
    const now = Date.now();
    const active = nws.filter((r) => r.expiresAt > now);
    const latest = active[0] ?? nws[0] ?? null;
    const networkRows = await ctx.db
      .query('localFeedItems')
      .withIndex('sourceTime', (q) => q.eq('source', PINNED.feedSource))
      .order('desc')
      .take(50);
    return {
      hubSlug,
      source: PINNED.feedSource,
      total: nws.length,
      activeCount: active.length,
      networkActive: networkRows.filter((r) => r.expiresAt > now).length,
      latest: latest
        ? {
            title: latest.title,
            externalId: latest.externalId,
            publishedAt: latest.publishedAt,
            severity: latest.severity,
          }
        : null,
    };
  },
});

export const seedPorch = internalMutation({
  args: { reset: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const hub = pinnedHub();
    const residents = await ctx.db
      .query('townsfolk')
      .withIndex('hub', (q) => q.eq('hubSlug', PINNED.hubSlug))
      .collect();
    const author = residents.find((r) => r.idx === 0);
    if (!author || author.channelNumber !== PINNED.channelNumber) {
      const actual = author
        ? `${author.name} (channel ${author.channelNumber})`
        : `no townsfolk row at ${PINNED.hubSlug} idx 0 (${residents.length} residents in hub)`;
      throw new Error(
        `seedPorch: expected ${PINNED.hubSlug} idx 0 / channel ${PINNED.channelNumber}, found ${actual}`,
      );
    }

    let insertedSites = 0;
    const existingSite = await ctx.db
      .query('webSites')
      .withIndex('slug', (q) => q.eq('slug', PINNED.siteSlug))
      .first();
    if (!existingSite) {
      await ctx.db.insert('webSites', {
        hubSlug: PINNED.hubSlug,
        hubName: hub.name,
        slug: PINNED.siteSlug,
        kind: 'blog',
        title: PINNED.siteTitle,
        tagline: PINNED.siteTagline,
        ownerChannelNumber: author.channelNumber,
        ownerName: author.name,
        createdAt: Date.now(),
      });
      insertedSites = 1;
    }

    const existingPosts = await ctx.db
      .query('webPosts')
      .withIndex('site', (q) => q.eq('siteSlug', PINNED.siteSlug))
      .collect();
    let deletedPosts = 0;
    const priorTitles: string[] = [];
    for (const row of existingPosts) {
      if (args.reset) {
        await ctx.db.delete(row._id);
        deletedPosts++;
      } else if (row.title) {
        priorTitles.push(row.title);
      }
    }
    const byTitle = new Set(priorTitles);

    const feedItems = await ctx.db
      .query('localFeedItems')
      .withIndex('hubTime', (q) => q.eq('hubSlug', PINNED.hubSlug))
      .order('desc')
      .take(20);
    const grounded = pickGrounding(feedItems);

    const now = Date.now();
    const baseMinute = Math.floor(now / 60_000) % 1440;
    const drafts = templatePosts({
      authorName: author.name,
      hubName: hub.name,
      venues: pinnedVenues(),
      simMinute: baseMinute,
    });

    let insertedPosts = 0;
    let skippedPosts = 0;
    let groundedPosts = 0;

    for (let i = 0; i < drafts.length; i++) {
      const draft = drafts[i];
      if (byTitle.has(draft.title)) {
        skippedPosts++;
        continue;
      }
      let body = draft.body;
      let sourceKind: string = 'none';
      let sourceId: string | undefined;
      if (i === drafts.length - 1 && grounded) {
        body = `${body}\n\n${groundingSentence(grounded.title)}`;
        sourceKind = 'localFeed';
        sourceId = grounded.externalId;
      }
      const verdict = validatePostText(body);
      if (!verdict.ok) {
        throw new Error(`seedPorch: draft "${draft.title}" failed validation: ${verdict.reason}`);
      }
      await ctx.db.insert('webPosts', {
        siteSlug: PINNED.siteSlug,
        siteKind: 'blog',
        hubSlug: PINNED.hubSlug,
        hubName: hub.name,
        authorChannelNumber: author.channelNumber,
        authorName: author.name,
        authorHandle: handleFor(author.name),
        title: draft.title,
        body,
        placeName: draft.placeName,
        simMinute: draft.simMinute,
        createdAt: now - i * 60_000,
        sourceKind,
        sourceId,
        commentCount: 0,
        score: 0,
      });
      insertedPosts++;
      if (sourceKind === 'localFeed') groundedPosts++;
    }

    return {
      authorName: author.name,
      channelNumber: author.channelNumber,
      insertedSites,
      insertedPosts,
      skippedPosts,
      deletedPosts,
      grounded: groundedPosts,
      feedSource: PINNED.feedSource,
    };
  },
});
