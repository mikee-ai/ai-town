import { v } from 'convex/values';
import { internal } from '../_generated/api';
import { internalMutation, mutation, query } from '../_generated/server';
import { Doc } from '../_generated/dataModel';
import { requireAdminToken } from './admin';
import { dayOf, minuteOfDay, simMinute, statusAt, townDate, formatTownTime, TOWN_EPOCH } from './geometry';

const DEFAULT_ANCHOR = { anchorReal: Date.now(), anchorMinute: 7 * 60 + 30, speed: 60, paused: false };

/**
 * Town clock mode. The town runs on the REAL Eastern wall clock unless an operator has
 * explicitly anchored it (`mode: 'anchored'`, via `setClock`) or paused it.
 *
 * Legacy `sim` docs written before `mode` existed are treated as real time unless they
 * were paused — a paused doc is an operator's deliberate time-travel and stays anchored.
 * (An un-paused legacy doc is the 60x fast-forward that made the on-screen clock drift
 * away from the simulation, which already runs on `easternMinute` everywhere else.)
 */
export function isRealtimeDoc(doc: { mode?: string; paused?: boolean } | null | undefined): boolean {
  if (!doc) return true;
  if (doc.mode === 'realtime') return true;
  if (doc.mode === 'anchored') return false;
  return !doc.paused;
}

/**
 * Absolute town minute for the real Eastern wall clock (all 15 offices are in NC/SC).
 */
export function easternMinute(now = Date.now()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(now));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const y = get('year');
  const m = get('month');
  const d = get('day');
  const h = get('hour') % 24;
  const mi = get('minute');
  const days = Math.round((Date.UTC(y, m - 1, d) - TOWN_EPOCH) / 86_400_000);
  return days * 1440 + h * 60 + mi;
}

async function simDoc(ctx: any): Promise<Doc<'sim'> | null> {
  return await ctx.db.query('sim').withIndex('key', (q: any) => q.eq('key', 'main')).unique();
}

/** Increment cached aggregate counts on the `sim` singleton so `geo/queries:stats` stays O(1). */
export async function bumpSimStats(
  ctx: any,
  delta: { chats?: number; posts?: number; memories?: number },
) {
  const doc = await simDoc(ctx);
  if (!doc || doc.statsUpdatedAt == null) return;
  const patch: Record<string, number> = {};
  if (delta.chats) patch.statsChats = (doc.statsChats ?? 0) + delta.chats;
  if (delta.posts) patch.statsPosts = (doc.statsPosts ?? 0) + delta.posts;
  if (delta.memories) patch.statsMemories = (doc.statsMemories ?? 0) + delta.memories;
  if (Object.keys(patch).length) await ctx.db.patch(doc._id, patch);
}

/** Paginated recount of total done chats, posts, and memories (never approaches 16 MiB limit). */
export const recountStats = internalMutation({
  args: {},
  handler: async (ctx) => {
    await ctx.scheduler.runAfter(0, internal.geo.sim.recountStatsStep, {
      stage: 'chats',
      cursor: null,
      chats: 0,
      posts: 0,
      memories: 0,
    });
    return { scheduled: true };
  },
});

export const recountStatsStep = internalMutation({
  args: {
    stage: v.union(v.literal('chats'), v.literal('posts'), v.literal('memories')),
    cursor: v.union(v.string(), v.null()),
    chats: v.number(),
    posts: v.number(),
    memories: v.number(),
  },
  handler: async (ctx, args) => {
    const PAGE = 200;
    if (args.stage === 'chats') {
      const res = await ctx.db
        .query('geoChats')
        .withIndex('statusRecent', (q) => q.eq('status', 'done'))
        .paginate({ cursor: args.cursor, numItems: PAGE });
      const chats = args.chats + res.page.length;
      await ctx.scheduler.runAfter(0, internal.geo.sim.recountStatsStep, {
        stage: res.isDone ? 'posts' : 'chats',
        cursor: res.isDone ? null : res.continueCursor,
        chats,
        posts: args.posts,
        memories: args.memories,
      });
      return;
    }
    if (args.stage === 'posts') {
      const res = await ctx.db
        .query('feedPosts')
        .paginate({ cursor: args.cursor, numItems: PAGE });
      const posts = args.posts + res.page.length;
      await ctx.scheduler.runAfter(0, internal.geo.sim.recountStatsStep, {
        stage: res.isDone ? 'memories' : 'posts',
        cursor: res.isDone ? null : res.continueCursor,
        chats: args.chats,
        posts,
        memories: args.memories,
      });
      return;
    }
    const res = await ctx.db
      .query('geoMemories')
      .paginate({ cursor: args.cursor, numItems: PAGE });
    const memories = args.memories + res.page.length;
    if (!res.isDone) {
      await ctx.scheduler.runAfter(0, internal.geo.sim.recountStatsStep, {
        stage: 'memories',
        cursor: res.continueCursor,
        chats: args.chats,
        posts: args.posts,
        memories,
      });
      return;
    }
    const doc = await simDoc(ctx);
    const now = Date.now();
    if (doc) {
      await ctx.db.patch(doc._id, {
        statsChats: args.chats,
        statsPosts: args.posts,
        statsMemories: memories,
        statsUpdatedAt: now,
      });
    } else {
      await ctx.db.insert('sim', {
        key: 'main',
        mode: 'realtime',
        anchorReal: now,
        anchorMinute: easternMinute(now),
        speed: 1,
        paused: false,
        statsChats: args.chats,
        statsPosts: args.posts,
        statsMemories: memories,
        statsUpdatedAt: now,
      });
    }
  },
});

function clockOf(doc: Doc<'sim'> | null, now = Date.now()) {
  const d = doc ?? { ...DEFAULT_ANCHOR, key: 'main' };
  const realtime = isRealtimeDoc(d);
  const min = realtime
    ? easternMinute(now)
    : simMinute(d.anchorReal, d.anchorMinute, d.speed, now);
  return {
    mode: realtime ? 'realtime' : 'anchored',
    anchorReal: d.anchorReal,
    anchorMinute: d.anchorMinute,
    speed: realtime ? 1 : d.speed,
    paused: realtime ? false : d.paused,
    minute: min,
    minuteOfDay: minuteOfDay(min),
    day: dayOf(min),
    simTime: min * 60_000,
  };
}

/**
 * The current absolute town minute for a server function: an anchored or paused
 * `sim` doc wins over the Eastern wall clock. One owner for the town clock, so a
 * beat and the screen it plays on cannot disagree about what time it is.
 */
export async function currentSimMinute(
  ctx: { db: { query: (table: 'sim') => any } },
  now = Date.now(),
): Promise<number> {
  return clockOf(await simDoc(ctx), now).minute;
}

export const useRealTime = mutation({
  args: { token: v.string() },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    const doc = await simDoc(ctx);
    const now = Date.now();
    if (!doc) {
      await ctx.db.insert('sim', {
        key: 'main',
        mode: 'realtime',
        anchorReal: now,
        anchorMinute: easternMinute(now),
        speed: 1,
        paused: false,
      });
      return { mode: 'realtime', minute: easternMinute(now) };
    }
    await ctx.db.patch(doc._id, {
      mode: 'realtime',
      anchorReal: now,
      anchorMinute: easternMinute(now),
      speed: 1,
      paused: false,
    });
    return { mode: 'realtime', minute: easternMinute(now) };
  },
});

export const clock = query({
  args: {},
  handler: async (ctx) => {
    const doc = await simDoc(ctx);
    const c = clockOf(doc);
    const date = townDate(c.day);
    return {
      ...c,
      serverNow: Date.now(),
      label: formatTownTime(c.minuteOfDay),
      date,
    };
  },
});

export const setClock = mutation({
  args: {
    token: v.string(),
    paused: v.optional(v.boolean()),
    speed: v.optional(v.number()),
    resetToMinute: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    const doc = await simDoc(ctx);
    const now = Date.now();
    if (!doc) {
      const min = args.resetToMinute ?? easternMinute(now);
      await ctx.db.insert('sim', {
        key: 'main',
        mode: 'anchored',
        anchorReal: now,
        anchorMinute: min,
        speed: args.speed ?? 60,
        paused: args.paused ?? false,
      });
      return;
    }
    const current = clockOf(doc, now);
    await ctx.db.patch(doc._id, {
      mode: 'anchored',
      anchorReal: now,
      anchorMinute: args.resetToMinute ?? current.minute,
      speed: args.speed ?? doc.speed,
      paused: args.paused ?? doc.paused,
    });
  },
});

export const CHAT_KINDS = [
  'home',
  'cafe',
  'restaurant',
  'bar',
  'park',
  'library',
  'market',
  'bakery',
  'bookstore',
  'gym',
  'office',
  'community',
  'culture',
  'museum',
  'hotel',
];

/**
 * Every minute, find two residents in the same real place (or neighborhood
 * neighbors at night) and open a conversation between them.
 */
export const pickConversation = internalMutation({
  args: {
    atMinute: v.optional(v.number()),
    dryRun: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    // Check in-flight chats FIRST (before scanning 1,620 townsfolk) to prevent wasted reads & OCC races!
    if (!args.dryRun) {
      const cutoff = Date.now() - 4 * 60_000;
      const recentChats = await ctx.db
        .query('geoChats')
        .withIndex('recent')
        .order('desc')
        .take(8);
      let inFlight = 0;
      for (const chat of recentChats) {
        if (chat.status !== 'pending') continue;
        if (chat.createdAt < cutoff) {
          await ctx.db.patch(chat._id, { status: 'error', error: chat.error ?? 'timed out' });
          continue;
        }
        inFlight += 1;
      }
      if (inFlight >= 1) return { skipped: 'busy', inFlight };
    }

    const doc = await simDoc(ctx);
    const c = clockOf(doc);
    const minute = args.atMinute != null ? minuteOfDay(args.atMinute) : c.minuteOfDay;
    const dayNumber = args.atMinute != null ? dayOf(args.atMinute) : c.day;

    const hubs = await ctx.db.query('hubs').collect();
    if (!hubs.length) return null;
    hubs.sort((a, b) => a.order - b.order);
    const start = Math.floor((args.atMinute ?? c.minute) / 7) % hubs.length;

    type Pick = {
      hub: Doc<'hubs'>;
      placeId: string;
      placeName: string;
      a: Doc<'townsfolk'>;
      b: Doc<'townsfolk'>;
    };

    const collect = async (allowHome: boolean): Promise<Pick[]> => {
      const picks: Pick[] = [];
      for (let n = 0; n < hubs.length; n++) {
        const hub = hubs[(start + n) % hubs.length];
        const residents = await ctx.db
          .query('townsfolk')
          .withIndex('hub', (q) => q.eq('hubSlug', hub.slug))
          .collect();
        const byPlace = new Map<string, { placeName: string; people: Doc<'townsfolk'>[] }>();
        for (const r of residents) {
          const status = statusAt(r, minute, dayNumber);
          if (status.state === 'at') {
            if (!CHAT_KINDS.includes(status.kind)) continue;
            const entry = byPlace.get(status.placeId) ?? { placeName: status.placeName, people: [] };
            entry.people.push(r);
            byPlace.set(status.placeId, entry);
          } else if (allowHome && status.state === 'home') {
            // Group neighborhood residents chatting on the block / porch.
            const hood = r.homeName.split('·')[1]?.trim() || hub.home.name;
            const pid = `hood:${hood}`;
            const entry = byPlace.get(pid) ?? { placeName: hood, people: [] };
            entry.people.push(r);
            byPlace.set(pid, entry);
          }
        }
        const places = [...byPlace.entries()].filter(([, v]) => v.people.length >= 2);
        const first = Math.floor(c.minute) % Math.max(1, places.length);
        for (let k = 0; k < places.length; k++) {
          const [placeId, info] = places[(first + k) % places.length];
          const offset = Math.floor(c.minute) % info.people.length;
          const a = info.people[offset];
          const b = info.people[(offset + 1) % info.people.length];
          if (!a || !b || a._id === b._id) continue;
          picks.push({ hub, placeId, placeName: info.placeName, a, b });
        }
      }
      return picks;
    };

    const recentPairs = new Map<string, Set<string>>();
    const pairBlocked = async (pick: Pick) => {
      let blocked = recentPairs.get(pick.hub.slug);
      if (!blocked) {
        const recent = await ctx.db
          .query('geoChats')
          .withIndex('hub', (q) => q.eq('hubSlug', pick.hub.slug))
          .order('desc')
          .take(4);
        blocked = new Set(recent.map((chat) => chat.agentKeys.join('|')));
        recentPairs.set(pick.hub.slug, blocked);
      }
      const keyA = `${pick.a.hubSlug}:${pick.a.idx}`;
      const keyB = `${pick.b.hubSlug}:${pick.b.idx}`;
      return blocked.has(`${keyA}|${keyB}`) || blocked.has(`${keyB}|${keyA}`);
    };

    // B3 — pairs with a storyline beat waiting to be played get the camera first.
    const readyArcs = await ctx.db
      .query('geoArcs')
      .withIndex('ready', (q: any) => q.eq('beatReady', true).eq('status', 'active'))
      .take(60);
    const readyPairs = new Set(
      readyArcs
        .filter((arc) => arc.bIdx != null)
        .map((arc) => `${arc.hubSlug}:${Math.min(arc.aIdx, arc.bIdx!)}|${Math.max(arc.aIdx, arc.bIdx!)}`),
    );
    const pairKeyOf = (pick: Pick) =>
      `${pick.hub.slug}:${Math.min(pick.a.idx, pick.b.idx)}|${Math.max(pick.a.idx, pick.b.idx)}`;

    let chosen: Pick | null = null;
    outer: for (const allowHome of [false, true]) {
      const picks = await collect(allowHome);
      for (const pick of picks) {
        if (readyPairs.has(pairKeyOf(pick)) && !(await pairBlocked(pick))) {
          chosen = pick;
          break outer;
        }
      }
      for (const pick of picks) {
        if (await pairBlocked(pick)) continue;
        chosen = pick;
        break;
      }
      if (chosen) break;
    }
    if (!chosen) return null;
    const { hub, placeId, placeName, a, b } = chosen;
    if (args.dryRun) {
      return {
        minute,
        at: formatTownTime(minute),
        hub: hub.name,
        place: placeName,
        pair: [a.name, b.name],
      };
    }

    const keyA = `${a.hubSlug}:${a.idx}`;
    const keyB = `${b.hubSlug}:${b.idx}`;

    const chatId = await ctx.db.insert('geoChats', {
      hubSlug: hub.slug,
      hubName: hub.name,
      placeId,
      placeName,
      kind: 'pair',
      names: [a.name, b.name],
      agentKeys: [keyA, keyB],
      transcript: [],
      status: 'pending',
      simMinute: c.minute,
      createdAt: Date.now(),
    });
    await ctx.scheduler.runAfter(0, internal.geo.chat.run, { chatId });
    return chatId;
  },
});
