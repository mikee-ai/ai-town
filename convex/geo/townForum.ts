/**
 * Town Square Convex functions — the internal forum on aitown.tv.
 *
 * Threads are anchored to real Carolinas stories already stored by the
 * Community Desk (`communityThreads`) and the local feeds (`localFeedItems`).
 * Residents react in character and every post is signed as an AI Town TV
 * resident. Nothing here sends mail, submits forms, or touches any external
 * system: `sourceUrl` is shown as attribution ("story via …"), never a posting
 * target. All writes happen through `forumHandlers` against the local database
 * — there is no network path in this module.
 */
import { v } from 'convex/values';
import {
  internalMutation,
  internalQuery,
  mutation,
  query,
  type DatabaseReader,
  type DatabaseWriter,
} from '../_generated/server';
import {
  buildForumThread,
  composeForumReaction,
  forumReplySignature,
  forumStoryFromCommunityThread,
  forumStoryFromLocalFeedItem,
  FORUM_STORY_FRESH_HOURS,
  FORUM_THREAD_MAX_AGE_DAYS,
  MAX_REACTIONS_PER_THREAD,
  MAX_THREADS_PER_HUB_PER_DAY,
  pickForumReactors,
  type ForumResident,
  MAX_REACTION_CHARS,
  type ForumStory,
  type ForumThread,
} from './townForumLogic';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const SEED_REACTORS_PER_THREAD = 3;

/* ---------------------------------------------- handlers (db-only, testable) */

/** Display name for a hub slug, cached per pass; never leaks the raw slug into a byline. */
async function makeHubNameResolver(db: DatabaseReader) {
  const cache = new Map<string, string>();
  return async (hubSlug: string): Promise<string> => {
    const slug = String(hubSlug ?? '').trim();
    if (!slug) return 'the Carolinas';
    const hit = cache.get(slug);
    if (hit) return hit;
    const hub = await db
      .query('hubs')
      .withIndex('slug', (q) => q.eq('slug', slug))
      .first();
    const name =
      String((hub as any)?.name ?? '').trim() ||
      slug
        .split('-')
        .filter(Boolean)
        .map((part) => part[0].toUpperCase() + part.slice(1))
        .join(' ');
    cache.set(slug, name);
    return name;
  };
}

export const forumHandlers = {
  /**
   * Open Town Square threads from fresh, eligible real stories and convene an
   * initial panel of local residents on each. Idempotent: a story becomes at
   * most one thread, ever. Caps new threads per hub per day.
   */
  async seedThreads(
    db: DatabaseWriter,
    args: { nowMs: number; limit?: number },
  ): Promise<{ created: number; posts: number; skipped: string[] }> {
    const nowMs = args.nowMs ?? Date.now();
    const limit = Math.max(1, Math.min(12, args.limit ?? 4));
    const skipped: string[] = [];

    // 1) Gather fresh real stories from both sources.
    const hubNameFor = await makeHubNameResolver(db);
    const sourceRows: Array<{ story: ForumStory | null; order: number }> = [];
    const communityRows: any[] = await db
      .query('communityThreads')
      .withIndex('publishedAt')
      .order('desc')
      .take(120);
    for (const row of communityRows) {
      if (row.status !== 'open') continue;
      const publishedAt = Number(row.publishedAt ?? 0);
      if (nowMs - publishedAt > FORUM_STORY_FRESH_HOURS * HOUR_MS) continue;
      const hubName = await hubNameFor(String(row.hubSlug ?? ''));
      sourceRows.push({ story: forumStoryFromCommunityThread(row, hubName), order: publishedAt });
    }
    const feedRows: any[] = await db
      .query('localFeedItems')
      .withIndex('publishedAt')
      .order('desc')
      .take(60);
    for (const row of feedRows) {
      const publishedAt = Number(row.publishedAt ?? 0);
      if (nowMs - publishedAt > FORUM_STORY_FRESH_HOURS * HOUR_MS) continue;
      const hubName = await hubNameFor(String(row.hubSlug ?? ''));
      sourceRows.push({ story: forumStoryFromLocalFeedItem(row, hubName), order: publishedAt });
    }
    sourceRows.sort((a, b) => b.order - a.order);

    // 2) Dedupe against existing threads by exact source key.
    const existing: any[] = await db
      .query('townForumThreads')
      .withIndex('lastPost')
      .order('desc')
      .take(400);
    const seenKeys = new Set(existing.map((t) => `${t.sourceKind}:${t.sourceId}`));
    const seenTitles = new Set(existing.map((t) => forumTitleKey(t.title)));

    // 3) Per-hub daily cap.
    const dayStart = nowMs - (nowMs % DAY_MS);
    const perHubToday = new Map<string, number>();
    for (const t of existing) {
      if (Number(t.createdAt ?? 0) >= dayStart) {
        perHubToday.set(String(t.hubSlug), (perHubToday.get(String(t.hubSlug)) ?? 0) + 1);
      }
    }

    // 4) Build and insert.
    let created = 0;
    let posts = 0;
    for (const { story, order } of sourceRows) {
      if (created >= limit) break;
      if (!story) {
        skipped.push('unmappable story row');
        continue;
      }
      const key = `${story.sourceKind}:${story.sourceId}`;
      if (seenKeys.has(key)) continue;
      const usedToday = perHubToday.get(story.hubSlug) ?? 0;
      if (usedToday >= MAX_THREADS_PER_HUB_PER_DAY) {
        skipped.push(`${story.hubSlug}: hub daily cap reached`);
        continue;
      }
      const thread = buildForumThread(story);
      if (!thread) {
        skipped.push(`${story.sourceId}: unusable story`);
        continue;
      }
      if (seenTitles.has(forumTitleKey(thread.title))) {
        skipped.push(`${thread.title.slice(0, 60)}: duplicate story`);
        continue;
      }
      const threadId = await db.insert('townForumThreads', {
        sourceKind: thread.sourceKind,
        sourceId: thread.sourceId,
        sourceName: thread.sourceName,
        sourceUrl: thread.sourceUrl,
        hubSlug: thread.hubSlug,
        hubName: thread.hubName,
        coverageHubs: thread.coverageHubs,
        title: thread.title,
        summary: thread.summary,
        topic: thread.topic,
        createdAt: nowMs,
        lastPostAt: nowMs,
        postCount: 0,
      } as any);
      created += 1;
      seenKeys.add(key);
      seenTitles.add(forumTitleKey(thread.title));
      perHubToday.set(thread.hubSlug, usedToday + 1);

      // 5) Convene an initial local panel.
      const roster = await rosterForHubs(db, [thread.hubSlug, ...thread.coverageHubs]);
      const reactors = pickForumReactors(roster, {
        threadKey: key,
        count: Math.min(SEED_REACTORS_PER_THREAD, Math.max(2, roster.length)),
      });
      let inserted = 0;
      for (let slot = 0; slot < reactors.length; slot += 1) {
        const resident = reactors[slot];
        const ok = await insertReaction(db, thread as unknown as Record<string, any>, threadId, resident, slot, nowMs + slot * 1000);
        if (ok) inserted += 1;
      }
      posts += inserted;
    }
    return { created, posts, skipped };
  },

  /** Public-facing list: newest threads, optionally limited to one hub's coverage. */
  async listThreads(
    db: DatabaseReader,
    args: { hubSlug?: string; nowMs?: number; limit?: number } = {},
  ) {
    const limit = Math.max(1, Math.min(40, args.limit ?? 20));
    let rows: any[] = await db
      .query('townForumThreads')
      .withIndex('lastPost')
      .order('desc')
      .take(200);
    if (args.hubSlug) {
      const hub = args.hubSlug;
      rows = rows.filter((t) => t.hubSlug === hub || (t.coverageHubs ?? []).includes(hub));
    }
    return rows.slice(0, limit).map((t) => ({
      _id: t._id,
      title: String(t.title ?? ''),
      summary: String(t.summary ?? ''),
      sourceName: String(t.sourceName ?? ''),
      sourceUrl: String(t.sourceUrl ?? ''),
      hubSlug: String(t.hubSlug ?? ''),
      hubName: String(t.hubName ?? ''),
      topic: String(t.topic ?? 'local_news'),
      postCount: Number(t.postCount ?? 0),
      lastPostAt: Number(t.lastPostAt ?? 0),
      createdAt: Number(t.createdAt ?? 0),
      coverageHubs: (t.coverageHubs ?? []).map(String),
    }));
  },

  async listPosts(db: DatabaseReader, args: { threadId: string; limit?: number }) {
    const limit = Math.max(1, Math.min(50, args.limit ?? 12));
    const rows: any[] = await db
      .query('townForumPosts')
      .withIndex('thread', (q) => q.eq('threadId', args.threadId as any))
      .order('asc')
      .take(limit);
    return rows.map((p) => ({
      _id: p._id,
      authorName: String(p.authorName ?? ''),
      body: String(p.body ?? ''),
      createdAt: Number(p.createdAt ?? 0),
      idx: Number(p.idx ?? 0),
    }));
  },

  /**
   * Keep the conversation going: add one new resident voice to a recent,
   * roomy thread. Never repeats an author within a thread; never stalls on
   * exhausted rosters (skips to the next thread instead).
   */
  async reactToRecentThreads(
    db: DatabaseWriter,
    args: { nowMs: number; maxPosts?: number },
  ): Promise<{ posts: number; skipped: string[] }> {
    const nowMs = args.nowMs ?? Date.now();
    const maxPosts = Math.max(1, Math.min(6, args.maxPosts ?? 2));
    const threads: any[] = await db
      .query('townForumThreads')
      .withIndex('lastPost')
      .order('desc')
      .take(40);
    const skipped: string[] = [];
    let posts = 0;
    for (const t of threads) {
      if (posts >= maxPosts) break;
      const postCount = Number(t.postCount ?? 0);
      if (postCount >= MAX_REACTIONS_PER_THREAD) continue;
      if (nowMs - Number(t.lastPostAt ?? 0) > FORUM_THREAD_MAX_AGE_DAYS * DAY_MS) continue;
      const roster = await rosterForHubs(db, [String(t.hubSlug), ...(t.coverageHubs ?? []).map(String)]);
      if (roster.length === 0) {
        skipped.push(`${t.sourceId}: no residents on the roster`);
        continue;
      }
      const threadKey = `${t.sourceKind}:${t.sourceId}`;
      const existingIdx = new Set<number>();
      const existingPosts: any[] = await db
        .query('townForumPosts')
        .withIndex('thread', (q) => q.eq('threadId', t._id))
        .take(60);
      for (const p of existingPosts) existingIdx.add(Number(p.idx ?? -1));
      // The panel order is stable per thread, so the next voice is as
      // deterministic as the seed panel was — and never a repeat author.
      const panel = pickForumReactors(roster, {
        threadKey,
        count: Math.max(postCount + 1, 1),
      });
      let chosen: ForumResident | null = null;
      const slot = postCount;
      for (const candidate of panel) {
        if (!existingIdx.has(candidate.idx)) {
          chosen = candidate;
          break;
        }
      }
      if (!chosen) {
        const fallback = roster.find((r) => !existingIdx.has(r.idx));
        if (!fallback) {
          skipped.push(`${t.sourceId}: every roster voice already posted`);
          continue;
        }
        chosen = fallback;
      }
      const ok = await insertReaction(db, t as Record<string, any>, t._id, chosen, slot, nowMs);
      if (ok) posts += 1;
      else skipped.push(`${t.sourceId}: reaction failed validation or cap`);
    }
    return { posts, skipped };
  },

  /** Remove dead threads (no posts for 30+ days) with their posts. */
  async prune(db: DatabaseWriter, args: { nowMs: number; limit?: number }) {
    const limit = Math.max(1, Math.min(20, args.limit ?? 5));
    const threads: any[] = await db
      .query('townForumThreads')
      .withIndex('lastPost')
      .order('asc')
      .take(40);
    let pruned = 0;
    for (const t of threads) {
      if (pruned >= limit) break;
      if (nowMsSafe(args.nowMs) - Number(t.lastPostAt ?? t.createdAt ?? 0) <= FORUM_THREAD_MAX_AGE_DAYS * DAY_MS) {
        continue;
      }
      const posts: any[] = await db
        .query('townForumPosts')
        .withIndex('thread', (q) => q.eq('threadId', t._id))
        .take(100);
      for (const p of posts) await db.delete(p._id);
      await db.delete(t._id);
      pruned += 1;
    }
    return { pruned };
  },
};

/** Same story from two outlets must open one thread, not two. */
function forumTitleKey(title: string): string {
  return String(title ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .slice(0, 12)
    .join(' ');
}

function nowMsSafe(v: number): number {
  return Number.isFinite(v) && v > 0 ? v : Date.now();
}

async function rosterForHubs(db: DatabaseReader, hubSlugs: string[]): Promise<ForumResident[]> {
  const wanted = [...new Set(hubSlugs.filter(Boolean))];
  if (wanted.length === 0) return [];
  const roster: ForumResident[] = [];
  for (const hubSlug of wanted) {
    const docs: any[] = await db
      .query('townsfolk')
      .withIndex('hub', (q) => q.eq('hubSlug', hubSlug))
      .take(64);
    for (const doc of docs) {
      roster.push({
        idx: Number(doc.idx ?? -1),
        name: String(doc.name ?? 'A resident'),
        role: String(doc.role ?? 'resident'),
        traits: Array.isArray(doc.traits) ? doc.traits.map(String) : [],
        channelNumber: Number.isFinite(Number(doc.channelNumber)) ? Number(doc.channelNumber) : 0,
      });
    }
  }
  return roster;
}

/** Compose, sign, validate, and insert one reaction. Returns true on success. */
async function insertReaction(
  db: DatabaseWriter,
  thread: Record<string, any>,
  threadId: unknown,
  resident: ForumResident,
  slot: number,
  createdAt: number,
): Promise<boolean> {
  const asThread = thread as unknown as ForumThread;
  const reaction = composeForumReaction({ resident, thread: asThread, slot });
  if (reaction.length > MAX_REACTION_CHARS) return false;
  const body = `${reaction}\n\n${forumReplySignature(resident, String(thread.hubName ?? thread.hubSlug ?? ''))}`;
  if (body.length > MAX_REACTION_CHARS + 80) return false;
  const existing: any[] = await db
    .query('townForumPosts')
    .withIndex('thread', (q) => q.eq('threadId', threadId as any))
    .take(60);
  if (existing.some((p) => Number(p.idx ?? -1) === resident.idx)) return false;
  const postCount = Number(thread.postCount ?? existing.length);
  if (postCount >= MAX_REACTIONS_PER_THREAD) return false;
  await db.insert('townForumPosts', {
    threadId: threadId as any,
    hubSlug: String(thread.hubSlug ?? ''),
    idx: resident.idx,
    channelNumber: resident.channelNumber,
    authorName: resident.name,
    body,
    createdAt,
  } as any);
  await db.patch(threadId as any, {
    postCount: postCount + 1,
    lastPostAt: Math.max(Number(thread.lastPostAt ?? 0), createdAt),
  } as any);
  return true;
}

/* --------------------------------------------------------- convex wrappers */

export const listTownForumThreads = query({
  args: { hubSlug: v.optional(v.string()), limit: v.optional(v.number()) },
  handler: async (ctx, args) => forumHandlers.listThreads(ctx.db, args),
});

export const listTownForumPosts = query({
  args: { threadId: v.string(), limit: v.optional(v.number()) },
  handler: async (ctx, args) => forumHandlers.listPosts(ctx.db, args),
});

export const townForumSeedInternal = internalMutation({
  args: { nowMs: v.optional(v.number()), limit: v.optional(v.number()) },
  handler: async (ctx, args) => forumHandlers.seedThreads(ctx.db, { ...(args as any) }),
});

export const townForumReactInternal = internalMutation({
  args: { nowMs: v.optional(v.number()), maxPosts: v.optional(v.number()) },
  handler: async (ctx, args) => forumHandlers.reactToRecentThreads(ctx.db, { ...(args as any) }),
});

export const townForumPruneInternal = internalMutation({
  args: { nowMs: v.optional(v.number()), limit: v.optional(v.number()) },
  handler: async (ctx, args) => forumHandlers.prune(ctx.db, { ...(args as any) }),
});

/**
 * Cron tick. Runs entirely against the local database — no network. Safe to
 * overlap the Community Desk sweep; both only read `communityThreads`.
 */
export const townForumTick = internalMutation({
  args: {},
  handler: async (ctx) => {
    const nowMs = Date.now();
    const pruned = await forumHandlers.prune(ctx.db, { nowMs, limit: 3 });
    const seeded = await forumHandlers.seedThreads(ctx.db, { nowMs, limit: 4 });
    const reactions = await forumHandlers.reactToRecentThreads(ctx.db, { nowMs, maxPosts: 3 });
    return {
      ok: true,
      pruned: pruned.pruned,
      newThreads: seeded.created,
      newPosts: seeded.posts + reactions.posts,
      skipped: [...seeded.skipped.slice(0, 5), ...reactions.skipped.slice(0, 5)],
    };
  },
});

