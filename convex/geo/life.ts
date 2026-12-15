import { v } from 'convex/values';
import { api, internal } from '../_generated/api';
import { action, internalAction, internalMutation, internalQuery, mutation, type DatabaseWriter } from '../_generated/server';
import { Doc } from '../_generated/dataModel';
import { requireAdminToken } from './admin';
import { baselineVitals, dayOf, formatTownTime, minuteOfDay, statusAt, townDate } from './geometry';
import { chat, llmConfigured, parseJsonBlock } from './llm';
import { buildBaselinePersona, buildHome, buildRichSchedules, classifyArchetype, hashUnit } from './schedules';
import { unknownNameTokens } from './names';
import { bumpSimStats, easternMinute } from './sim';

/** Ensure a resident has a residentState row and return it. */
async function ensureState(
  ctx: any,
  agent: Doc<'townsfolk'>,
  hub: Doc<'hubs'> | null,
  weather: Doc<'hubWeather'> | null,
  simMin: number,
) {
  const existing = await ctx.db
    .query('residentState')
    .withIndex('hubIdx', (q: any) => q.eq('hubSlug', agent.hubSlug).eq('idx', agent.idx))
    .unique();
  if (existing) return existing;

  const status = statusAt(agent, minuteOfDay(simMin), dayOf(simMin));
  const v0 = baselineVitals(agent, status, minuteOfDay(simMin), weather);
  const channelNumber = agent.channelNumber ?? ((hub?.order ?? 0) * 108 + agent.idx + 1);
  const id = await ctx.db.insert('residentState', {
    hubSlug: agent.hubSlug,
    idx: agent.idx,
    channelNumber,
    energy: v0.energy,
    hunger: v0.hunger,
    social: v0.social,
    focus: v0.focus,
    mood: v0.mood,
    moodScore: v0.moodScore,
    currentActivity: v0.activity,
    currentThought: v0.thought,
    lastPlaceName: status.state === 'at' ? status.placeName : agent.homeName,
    lastThoughtAt: 0,
    watchedUntil: 0,
    updatedAt: Date.now(),
  });
  return await ctx.db.get(id);
}

/** Public observer hook: called when a viewer tunes into a TV channel. */
import { loadCandidates, seedsTodayFor } from '../ads/candidates';
import { productSeedFor, productSeedLine } from '../ads/logic/worldLogic';
import { recordProductSeedImpression } from '../ads/world';

export const tuneIn = mutation({
  args: { channelNumber: v.number(), sessionId: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const ch = Math.max(1, Math.min(1620, Math.round(args.channelNumber)));
    const agent = await ctx.db
      .query('townsfolk')
      .withIndex('channel', (q) => q.eq('channelNumber', ch))
      .unique();
    if (!agent) return { ok: false };

    const hub = await ctx.db
      .query('hubs')
      .withIndex('slug', (q) => q.eq('slug', agent.hubSlug))
      .unique();
    const weather = await ctx.db
      .query('hubWeather')
      .withIndex('hub', (q) => q.eq('hubSlug', agent.hubSlug))
      .unique();
    const now = Date.now();
    const simMin = easternMinute(now);
    const st = await ensureState(ctx, agent, hub, weather, simMin);
    if (!st) return { ok: false };

    const stale = now - (st.lastThoughtAt ?? 0) > 300_000 && now - (st.updatedAt ?? 0) > 90_000;
    const wasUnwatched = (st.watchedUntil ?? 0) < now;
    if (wasUnwatched || stale || (st.watchedUntil ?? 0) < now + 35_000) {
      await ctx.db.patch(st._id, { watchedUntil: now + 90_000, updatedAt: now });
    }

    // C2 - per-tab viewer session tracking (deduplicated + throttled to eliminate OCC collisions).
    const sessionId = (args.sessionId ?? '').slice(0, 64);
    if (sessionId) {
      await syncTuneInSession(ctx.db, {
        sessionId,
        ch,
        hubSlug: agent.hubSlug,
        idx: agent.idx,
        now,
      });
    }

    // C1 - episode titles are handled by the hourly sweepEpisodes cron to avoid LLM bursts on channel surfing.
    if (stale) {
      await ctx.scheduler.runAfter(0, internal.geo.life.pulseResidents, {
        targets: [{ hubSlug: agent.hubSlug, idx: agent.idx }],
      });
    }
    return { ok: true, channelNumber: ch };
  },
});

/** Deduplicate per-tab session rows and throttle writes/scans to avoid geoViewSessions OCC retries. */
export async function syncTuneInSession(
  db: DatabaseWriter,
  args: { sessionId: string; ch: number; hubSlug: string; idx: number; now: number },
): Promise<{ wroteSession: boolean; bumpedViewership: boolean; deduped: number }> {
  const rows = await db
    .query('geoViewSessions')
    .withIndex('session', (q: any) => q.eq('sessionId', args.sessionId))
    .collect();
  let deduped = 0;
  for (const extra of rows.slice(1)) {
    await db.delete(extra._id);
    deduped++;
  }
  const existing = rows[0] ?? null;
  let wroteSession = false;
  let shouldBump = false;
  if (existing) {
    if (existing.channelNumber !== args.ch) {
      await db.patch(existing._id, {
        channelNumber: args.ch,
        hubSlug: args.hubSlug,
        idx: args.idx,
        lastSeenAt: args.now,
      });
      wroteSession = true;
      shouldBump = true;
    } else if (args.now - existing.lastSeenAt >= 35_000) {
      const revivedAfterDecay = args.now - existing.lastSeenAt >= 90_000;
      await db.patch(existing._id, { lastSeenAt: args.now });
      wroteSession = true;
      shouldBump = revivedAfterDecay;
    }
  } else {
    await db.insert('geoViewSessions', {
      sessionId: args.sessionId,
      channelNumber: args.ch,
      hubSlug: args.hubSlug,
      idx: args.idx,
      lastSeenAt: args.now,
    });
    wroteSession = true;
    shouldBump = true;
  }
  let bumpedViewership = false;
  if (shouldBump) {
    bumpedViewership = await bumpViewership(db, args.hubSlug, args.idx, args.ch, args.now);
  }
  return { wroteSession, bumpedViewership, deduped };
}

/** C2 helper: upsert the geoViewership aggregate row (throttled to avoid channel-wide OCC contention). */
async function bumpViewership(
  db: DatabaseWriter,
  hubSlug: string,
  idx: number,
  ch: number,
  now: number,
): Promise<boolean> {
  const row = await db
    .query('geoViewership')
    .withIndex('channel', (q: any) => q.eq('channelNumber', ch))
    .unique();
  if (row && now - (row.updatedAt ?? 0) < 15_000) {
    return false;
  }
  const cutoff = now - 90_000;
  const live = await db
    .query('geoViewSessions')
    .withIndex('channel', (q: any) => q.eq('channelNumber', ch).gt('lastSeenAt', cutoff))
    .collect();
  const viewers = Math.max(1, live.length);
  if (row) {
    if (row.viewers !== viewers || viewers > row.peakViewers) {
      await db.patch(row._id, {
        viewers,
        peakViewers: Math.max(row.peakViewers, viewers),
        updatedAt: now,
      });
      return true;
    }
    return false;
  }
  await db.insert('geoViewership', {
    hubSlug,
    idx,
    channelNumber: ch,
    viewers,
    peakViewers: viewers,
    updatedAt: now,
  });
  return true;
}

/** Observer hook for Multi-Cam Control Room (marks up to 6 channels watched). */
export const tuneInBatch = mutation({
  args: { channels: v.array(v.number()) },
  handler: async (ctx, args) => {
    const now = Date.now();
    const staleTargets: { hubSlug: string; idx: number }[] = [];
    for (const rawCh of args.channels.slice(0, 6)) {
      const ch = Math.max(1, Math.min(1620, Math.round(rawCh)));
      const agent = await ctx.db
        .query('townsfolk')
        .withIndex('channel', (q) => q.eq('channelNumber', ch))
        .unique();
      if (!agent) continue;
      const st = await ctx.db
        .query('residentState')
        .withIndex('hubIdx', (q) => q.eq('hubSlug', agent.hubSlug).eq('idx', agent.idx))
        .unique();
      if (!st) continue;
      const stale = now - (st.lastThoughtAt ?? 0) > 300_000 && now - (st.updatedAt ?? 0) > 90_000;
      const shouldPulse = stale && staleTargets.length < 1;
      if (shouldPulse || (st.watchedUntil ?? 0) < now + 35_000) {
        await ctx.db.patch(st._id, shouldPulse ? { watchedUntil: now + 60_000, updatedAt: now } : { watchedUntil: now + 60_000 });
      }
      if (shouldPulse) {
        staleTargets.push({ hubSlug: agent.hubSlug, idx: agent.idx });
      }
    }
    if (staleTargets.length) {
      await ctx.scheduler.runAfter(0, internal.geo.life.pulseResidents, { targets: staleTargets });
    }
    return { ok: true, refreshed: staleTargets.length };
  },
});

export const pickPulseTargets = internalQuery({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const limit = args.limit ?? 5;
    const now = Date.now();
    const picked: { hubSlug: string; idx: number }[] = [];
    const seen = new Set<string>();

    // 1. Prioritize channels actively watched by live viewers!
    const watched = await ctx.db
      .query('residentState')
      .withIndex('watched', (q) => q.gt('watchedUntil', now))
      .take(12);
    watched.sort((a, b) => a.lastThoughtAt - b.lastThoughtAt);
    for (const w of watched) {
      if (now - w.lastThoughtAt < 30_000) continue;
      const key = `${w.hubSlug}:${w.idx}`;
      if (seen.has(key)) continue;
      seen.add(key);
      picked.push({ hubSlug: w.hubSlug, idx: w.idx });
      if (picked.length >= limit) return picked;
    }

    // 2. Rotate across towns so every Carolinas town keeps pulsing continuously.
    const hubs = await ctx.db.query('hubs').collect();
    hubs.sort((a, b) => a.order - b.order);
    if (!hubs.length) return picked;
    const tick = Math.floor(now / 45_000);
    const simMin = easternMinute(now);
    const m = minuteOfDay(simMin);
    const d = dayOf(simMin);

    for (let offset = 0; offset < hubs.length && picked.length < limit; offset++) {
      const hub = hubs[(tick + offset) % hubs.length];
      const residents = await ctx.db
        .query('townsfolk')
        .withIndex('hub', (q) => q.eq('hubSlug', hub.slug))
        .collect();
      if (!residents.length) continue;

      // Prefer awake / out-in-town residents first, falling back to any resident.
      const start = (tick * 7 + offset * 13) % residents.length;
      let chosen: Doc<'townsfolk'> | null = null;
      for (let i = 0; i < residents.length; i++) {
        const r = residents[(start + i) % residents.length];
        const key = `${r.hubSlug}:${r.idx}`;
        if (seen.has(key)) continue;
        const st = statusAt(r, m, d);
        if (st.state !== 'home') {
          chosen = r;
          break;
        }
        if (!chosen) chosen = r;
      }
      if (chosen) {
        seen.add(`${chosen.hubSlug}:${chosen.idx}`);
        picked.push({ hubSlug: chosen.hubSlug, idx: chosen.idx });
      }
    }
    return picked;
  },
});

export const pulseContext = internalQuery({
  args: {
    targets: v.array(v.object({ hubSlug: v.string(), idx: v.number() })),
    atMinute: v.optional(v.number()),
    dryRun: v.optional(v.boolean()),
    collect: v.optional(v.boolean()),
    forceWatched: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const nowMs = Date.now();
    const simMin = args.atMinute ?? easternMinute(nowMs);
    const m = minuteOfDay(simMin);
    const d = dayOf(simMin);
    const timeLabel = `${formatTownTime(m)} (${townDate(d).label})`;

    const feedsRaw = await ctx.db
      .query('localFeedItems')
      .withIndex('publishedAt')
      .order('desc')
      .take(30);
    const activeFeeds = (Array.isArray(feedsRaw) ? feedsRaw : []).filter(
      (f: any) => !f.expiresAt || f.expiresAt > nowMs,
    );

    const items = [];
    for (const t of args.targets) {
      const agent = await ctx.db
        .query('townsfolk')
        .withIndex('hubIdx', (q) => q.eq('hubSlug', t.hubSlug).eq('idx', t.idx))
        .unique();
      if (!agent) continue;
      const hub = await ctx.db
        .query('hubs')
        .withIndex('slug', (q) => q.eq('slug', t.hubSlug))
        .unique();
      const weather = await ctx.db
        .query('hubWeather')
        .withIndex('hub', (q) => q.eq('hubSlug', t.hubSlug))
        .unique();
      const st = await ctx.db
        .query('residentState')
        .withIndex('hubIdx', (q) => q.eq('hubSlug', t.hubSlug).eq('idx', t.idx))
        .unique();
      const rels = await ctx.db
        .query('relationships')
        .withIndex('hub', (q) => q.eq('hubSlug', t.hubSlug))
        .order('desc')
        .take(30);
      const friendRel = rels.find((r) => r.aIdx === agent.idx || r.bIdx === agent.idx);
      const friendName = friendRel ? (friendRel.aIdx === agent.idx ? friendRel.bName : friendRel.aName) : undefined;
      const friendIdx = friendRel ? (friendRel.aIdx === agent.idx ? friendRel.bIdx : friendRel.aIdx) : undefined;
      const mems = await ctx.db
        .query('geoMemories')
        .withIndex('resident', (q) => q.eq('hubSlug', t.hubSlug).eq('idx', t.idx))
        .order('desc')
        .take(2);
      const status = statusAt(agent, m, d);
      const placeName =
        status.state === 'at'
          ? status.placeName
          : status.state === 'walking'
            ? `walking from ${status.fromName} to ${status.toName}`
            : agent.homeName;

      const activeArc = await ctx.db
        .query('geoArcs')
        .withIndex('resident', (q) => q.eq('hubSlug', agent.hubSlug).eq('aIdx', agent.idx))
        .filter((q) => q.eq(q.field('status'), 'active'))
        .first();

      const hubFeeds = [
        ...activeFeeds.filter((f: any) => f.hubSlug === t.hubSlug),
        ...activeFeeds.filter((f: any) => f.hubSlug === 'network'),
      ].slice(0, 2);
      const localNews = hubFeeds.length
        ? hubFeeds
            .map((f: any) => `${String(f.source ?? '').toUpperCase()}: ${String(f.title ?? '')}`)
            .join('; ')
            .slice(0, 220)
        : undefined;

      // A paid product seed: at most one per resident per town day, and only
      // when a product_seed campaign targets this town. `seedAgent` is a narrow
      // alias: the generated schema union is unresolvable from this file today.
      const seedAgent = agent as unknown as { hubSlug: string; idx: number; hubName: string };
      const seedViewer = `resident:${seedAgent.hubSlug}:${seedAgent.idx}`;
      const seedCandidates = await loadCandidates(ctx.db, {
        hubSlug: seedAgent.hubSlug,
        placementKind: 'product_seed',
        nowMs,
      });
      let sponsor: string | undefined;
      let seedRef: { campaignId: string; creativeId: string } | undefined;
      if (seedCandidates.length) {
        const seed = productSeedFor({
          candidates: seedCandidates,
          slot: {
            placementKind: 'product_seed',
            hubSlug: seedAgent.hubSlug,
            nowMs,
            viewerKey: seedViewer,
            lastSeenMsByCreative: {},
          },
          seedsToday: await seedsTodayFor(ctx.db, seedViewer, nowMs),
        });
        if (seed.ok) {
          const seedCreative = await ctx.db.get(seed.winner.creativeId as never);
          const line = seedCreative
            ? productSeedLine({
                productName: (seedCreative as { productName?: string }).productName ?? '',
                headline: (seedCreative as { headline?: string }).headline ?? '',
                placeName: status.state === 'at' ? status.placeName : seedAgent.hubName,
              })
            : null;
          if (line) {
            sponsor = line;
            // Handed to applyPulseBatch so the daily cap sees this seed.
            seedRef = { campaignId: seed.winner.campaignId, creativeId: seed.winner.creativeId };
          }
        }
      }

      items.push({
        hubSlug: agent.hubSlug,
        hubName: agent.hubName,
        idx: agent.idx,
        channelNumber: agent.channelNumber ?? ((hub?.order ?? 0) * 108 + agent.idx + 1),
        name: agent.name,
        age: agent.age,
        role: agent.role,
        traits: agent.traits,
        goal: agent.currentGoal ?? '',
        secret: agent.persona?.characterfile.secrets[0] ?? '',
        placeName,
        state: status.state,
        weather: weather ? `${Math.round(weather.tempF)}°F, ${weather.condition}` : 'mild Carolinas weather',
        friendName,
        friendIdx,
        nudge: st?.nudgePrompt,
        lastMemory: mems[0]?.text ?? '',
        bio: (agent.bio ?? '').slice(0, 220),
        householdNote: agent.householdNote ?? '',
        stopActivity: status.state === 'at' || status.state === 'home' ? status.activity : undefined,
        activeStory: activeArc ? `${activeArc.title} (${activeArc.stageName}): ${activeArc.beat}` : undefined,
        localNews,
        sponsor,
        seed: seedRef,
      });
    }
    return { simMin, timeLabel, items };
  },
});

export const applyPulseBatch = internalMutation({
  args: {
    simMin: v.number(),
    updates: v.array(
      v.object({
        hubSlug: v.string(),
        hubName: v.string(),
        idx: v.number(),
        channelNumber: v.number(),
        name: v.string(),
        placeName: v.string(),
        state: v.string(),
        thought: v.string(),
        activity: v.string(),
        mood: v.string(),
        feedKind: v.optional(v.string()),
        feedText: v.optional(v.string()),
        friendIdx: v.optional(v.number()),
        friendName: v.optional(v.string()),
        seed: v.optional(
          v.object({ campaignId: v.string(), creativeId: v.string() }),
        ),
      }),
    ),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    const m = minuteOfDay(args.simMin);
    const d = dayOf(args.simMin);

    let addedPosts = 0;
    let addedMemories = 0;
    for (const u of args.updates) {
      const agent = await ctx.db
        .query('townsfolk')
        .withIndex('hubIdx', (q) => q.eq('hubSlug', u.hubSlug).eq('idx', u.idx))
        .unique();
      if (!agent) continue;
      const weather = await ctx.db
        .query('hubWeather')
        .withIndex('hub', (q) => q.eq('hubSlug', u.hubSlug))
        .unique();
      const status = statusAt(agent, m, d);
      const base = baselineVitals(agent, status, m, weather);
      const existing = await ctx.db
        .query('residentState')
        .withIndex('hubIdx', (q) => q.eq('hubSlug', u.hubSlug).eq('idx', u.idx))
        .unique();

      const patch = {
        hubSlug: u.hubSlug,
        idx: u.idx,
        channelNumber: u.channelNumber,
        energy: base.energy,
        hunger: base.hunger,
        social: base.social,
        focus: base.focus,
        mood: u.mood.slice(0, 24) || base.mood,
        moodScore: base.moodScore,
        currentActivity: u.activity.slice(0, 140) || base.activity,
        currentThought: u.thought.slice(0, 200) || base.thought,
        lastPlaceName: u.placeName,
        lastThoughtAt: now,
        watchedUntil: existing?.watchedUntil ?? 0,
        nudgePrompt: undefined,
        updatedAt: now,
      };
      if (existing) await ctx.db.patch(existing._id, patch);
      else await ctx.db.insert('residentState', patch);

      const fk = u.feedKind;
      const ft = u.feedText?.trim();
      if (ft && ft.length > 6 && fk && ['post', 'sms', 'diary'].includes(fk)) {
        await ctx.db.insert('feedPosts', {
          hubSlug: u.hubSlug,
          hubName: u.hubName,
          idx: u.idx,
          channelNumber: u.channelNumber,
          authorName: u.name,
          kind: fk,
          targetIdx: fk === 'sms' ? u.friendIdx : undefined,
          targetName: fk === 'sms' ? u.friendName : undefined,
          placeName: u.placeName,
          text: ft.slice(0, 280),
          mood: patch.mood,
          simMinute: args.simMin,
          createdAt: now,
        });
        addedPosts += 1;
        if (fk === 'diary') {
          await ctx.db.insert('geoMemories', {
            hubSlug: u.hubSlug,
            idx: u.idx,
            kind: 'diary',
            text: ft.slice(0, 240),
            importance: 6,
            placeName: u.placeName,
            simMinute: args.simMin,
            createdAt: now,
          });
          addedMemories += 1;
        }
      }

      // A product seed delivered in the prompt burns today's slot for this
      // resident and bills the advertiser once.
      if (u.seed) {
        await recordProductSeedImpression(ctx, {
          hubSlug: u.hubSlug,
          idx: u.idx,
          campaignId: u.seed.campaignId,
          creativeId: u.seed.creativeId,
        });
      }
    }
    if (addedPosts || addedMemories) {
      await bumpSimStats(ctx, { posts: addedPosts, memories: addedMemories });
    }
    return { applied: args.updates.length };
  },
});

type PulseContextData = {
  simMin: number;
  timeLabel: string;
  items: {
    hubSlug: string;
    hubName: string;
    idx: number;
    channelNumber: number;
    name: string;
    age: number;
    role: string;
    traits: string[];
    goal: string;
    secret: string;
    placeName: string;
    state: string;
    weather: string;
    friendName?: string;
    friendIdx?: number;
    nudge?: string;
    lastMemory: string;
    bio?: string;
    householdNote?: string;
    stopActivity?: string;
    activeStory?: string;
    localNews?: string;
    /** A paid product seed: sponsor="Brand — headline" at "Place". */
    sponsor?: string;
    /** The creative that produced `sponsor`, recorded when the update applies. */
    seed?: { campaignId: string; creativeId: string };
  }[];
};

function cleanPulseThought(raw: string | undefined): string {
  if (!raw) return '';
  const after = raw.includes('>') ? raw.slice(raw.lastIndexOf('>') + 1) : raw;
  return after.replace(/^[\s,.;:]+/, '').replace(/\s+/g, ' ').trim().slice(0, 240);
}

function cleanPulseActivity(
  raw: string | undefined,
  fallback: string | undefined,
  placeName: string,
): string {
  if (!raw) return fallback ?? `around ${placeName}`;
  const after = raw.includes('>') ? raw.slice(raw.lastIndexOf('>') + 1) : raw;
  const text = after.replace(/^[\s,.;:]+/, '').replace(/\s+/g, ' ').trim();
  if (!text || /[<>]/.test(text) || text.split(' ').length > 14) {
    return fallback ?? `around ${placeName}`;
  }
  return text.replace(/[,.;:]+$/, '').slice(0, 120);
}

/**
 * Generate rich live thoughts, current actions, and optional SMS/posts/diary for
 * a batch of residents in one fast-tier LLM call, with one low-temperature retry
 * if the first reply is not a JSON array.
 */
export const pulseResidents = internalAction({
  args: {
    targets: v.array(v.object({ hubSlug: v.string(), idx: v.number() })),
    atMinute: v.optional(v.number()),
    dryRun: v.optional(v.boolean()),
    collect: v.optional(v.boolean()),
    forceWatched: v.optional(v.boolean()),
  },
  handler: async (
    ctx,
    args,
  ): Promise<{
    ok: boolean;
    count?: number;
    reason?: string;
    error?: string;
    ticks?: any[];
    tally?: Record<string, any>;
  }> => {
    if (!args.targets.length) {
      return args.collect ? { ok: true, count: 0, ticks: [], tally: {} } : { ok: true, count: 0 };
    }
    const data: PulseContextData = await ctx.runQuery(internal.geo.life.pulseContext, {
      targets: args.targets,
      atMinute: args.atMinute,
      dryRun: args.dryRun,
      collect: args.collect,
      forceWatched: args.forceWatched,
    });
    if (!data.items.length) {
      return args.collect ? { ok: true, count: 0, ticks: [], tally: {} } : { ok: true, count: 0 };
    }

    if (!llmConfigured('fast')) {
      return { ok: false, reason: 'LLM not configured' };
    }

    const promptRows = data.items.map((it) =>
      [
        `id="${it.hubSlug}:${it.idx}"`,
        `name="${it.name}" (${it.age}, ${it.role} in ${it.hubName})`,
        `where="${it.placeName}" (${it.state})`,
        it.stopActivity ? `doing="${it.stopActivity}"` : '',
        `weather="${it.weather}"`,
        `traits="${it.traits.join(', ')}"`,
        it.bio ? `backstory="${it.bio}"` : '',
        it.householdNote ? `home="${it.householdNote}"` : '',
        it.activeStory ? `story="${it.activeStory}"` : '',
        it.localNews ? `localNews="${it.localNews}"` : '',
        it.goal ? `goal="${it.goal}"` : '',
        it.lastMemory ? `memory="${it.lastMemory}"` : '',
        it.friendName ? `friend="${it.friendName}"` : '',
        it.nudge ? `PRODUCER_EVENT="${it.nudge}"` : '',
        it.sponsor ? it.sponsor : '',
      ]
        .filter(Boolean)
        .join(' | '),
    );

    const system = [
      `You are the live simulation director for AI Town Carolinas at ${data.timeLabel}.`,
      `For each resident below, generate a realistic first-person snapshot grounded directly in their "backstory", "doing", "where", and "goal".`,
      `Return ONLY a JSON array (no extra text) with one object per resident, copying each resident's exact "id" value:`,
      `[{"id":"${data.items[0] ? `${data.items[0].hubSlug}:${data.items[0].idx}` : 'asheville:0'}","thought":"<first-person private thought (I / my), under 18 words, never third-person>","activity":"<present-tense concrete action matching their exact location & backstory hobby/job, under 12 words>","mood":"<1 word>","feedKind":"post|sms|diary|none","feedText":"<optional first-person text/post/diary under 24 words>"}]`,
      `If a resident line carries a sponsor="..." value, that resident uses or mentions that product naturally in their day (never a slogan read-out, never more than one clause).`,
      `Rules: NEVER write third-person ("Wyatt is..."); ALWAYS write first-person ("I..."); if inside a building (state=at or home), NEVER say walking in the park/street; weave in their specific backstory hobbies (e.g. watercolors, sourdough, rescue dog, herbs) or job duties naturally.`,
    ].join('\n');

    try {
      let { text, model } = await chat(
        [
          { role: 'system', content: system },
          { role: 'user', content: promptRows.join('\n') },
        ],
        Math.min(280, Math.max(180, 125 * data.items.length)),
        0.9,
        'fast',
        'batch',
        {
          ctx,
          channelNumber:
            data.items.length === 1 ? data.items[0].channelNumber : undefined,
          operation: 'life_pulse',
        },
      );
      let parsed = parseJsonBlock<
        {
          id: string;
          thought?: string;
          activity?: string;
          mood?: string;
          feedKind?: string;
          feedText?: string;
        }[]
      >(text);
      let attempts = 1;
      if (!Array.isArray(parsed)) {
        attempts = 2;
        const retry = await chat(
          [
            {
              role: 'system',
              content: `${system}\nThe previous reply was not valid JSON. Return only the JSON array. No prose, no code fences.`,
            },
            { role: 'user', content: promptRows.join('\n') },
          ],
          Math.min(280, Math.max(180, 125 * data.items.length)),
          0.2,
          'fast',
          'batch',
          {
            ctx,
            channelNumber:
              data.items.length === 1 ? data.items[0].channelNumber : undefined,
            operation: 'life_pulse',
          },
        );
        text = retry.text;
        model = retry.model;
        parsed = parseJsonBlock<
          {
            id: string;
            thought?: string;
            activity?: string;
            mood?: string;
            feedKind?: string;
            feedText?: string;
          }[]
        >(text);
      }
      if (!Array.isArray(parsed)) {
        return args.collect
          ? {
              ok: false,
              reason: 'unparseable JSON',
              ticks: [],
              tally: {
                chooseCalls: attempts,
                parseMisses: data.items.length,
                driftOverrides: 0,
                voiceCalls: 0,
                voiceOk: 0,
                voiceBlocked: 0,
                reasons: { unparseable_json: 1 },
                models: model ? { [model]: attempts } : {},
              },
            }
          : { ok: false, reason: 'unparseable JSON' };
      }

      const updates = [];
      for (let i = 0; i < data.items.length; i++) {
        const item = data.items[i];
        const key = `${item.hubSlug}:${item.idx}`;
        const hit =
          parsed.find((p) => p.id === key) ??
          parsed.find((p) => p.id?.endsWith(`:${item.idx}`)) ??
          (parsed.length === data.items.length ? parsed[i] : undefined);
        if (!hit || !hit.thought) continue;
        const thought = cleanPulseThought(hit.thought);
        if (!thought) continue;
        updates.push({
          hubSlug: item.hubSlug,
          hubName: item.hubName,
          idx: item.idx,
          channelNumber: item.channelNumber,
          name: item.name,
          placeName: item.placeName,
          state: item.state,
          thought,
          activity: cleanPulseActivity(hit.activity, item.stopActivity, item.placeName),
          mood: hit.mood ?? 'Content',
          feedKind: hit.feedKind ?? 'none',
          feedText: hit.feedText ?? '',
          friendIdx: item.friendIdx,
          friendName: item.friendName,
          seed: item.seed,
        });
      }
      if (!args.dryRun && updates.length) {
        await ctx.runMutation(internal.geo.life.applyPulseBatch, {
          simMin: data.simMin,
          updates,
        });
      }
      if (args.collect) {
        return {
          ok: true,
          count: updates.length,
          ticks: updates.map((u) => ({ ...u, simMin: data.simMin })),
          tally: {
            chooseCalls: attempts,
            parseMisses: Math.max(0, data.items.length - updates.length),
            driftOverrides: 0,
            voiceCalls: 0,
            voiceOk: 0,
            voiceBlocked: 0,
            reasons: {},
            models: model ? { [model]: attempts } : {},
          },
        };
      }
      return { ok: true, count: updates.length };
    } catch (err) {
      return { ok: false, error: String(err).slice(0, 200) };
    }
  },
});

export const runLifePulse = internalAction({
  args: {},
  handler: async (ctx): Promise<{ ok: boolean; count?: number; reason?: string; error?: string }> => {
    const targets: { hubSlug: string; idx: number }[] = await ctx.runQuery(
      internal.geo.life.pickPulseTargets,
      { limit: 2 },
    );
    if (!targets.length) return { ok: true, count: 0 };
    return await ctx.runAction(internal.geo.life.pulseResidents, { targets });
  },
});

/** Admin-gated Producer Whisper / Event Nudge directly from the Control Room UI. */
export const producerNudge = action({
  args: {
    token: v.string(),
    hubSlug: v.string(),
    idx: v.number(),
    prompt: v.string(),
  },
  handler: async (ctx, args): Promise<{ ok: boolean; thought?: string }> => {
    requireAdminToken(args.token);
    const clean = args.prompt.trim().slice(0, 280);
    if (!clean) throw new Error('Enter a producer cue first.');

    await ctx.runMutation(internal.geo.life.recordNudge, {
      hubSlug: args.hubSlug,
      idx: args.idx,
      prompt: clean,
    });
    await ctx.runAction(internal.geo.life.pulseResidents, {
      targets: [{ hubSlug: args.hubSlug, idx: args.idx }],
    });
    return { ok: true };
  },
});

export const recordNudge = internalMutation({
  args: { hubSlug: v.string(), idx: v.number(), prompt: v.string() },
  handler: async (ctx, args) => {
    const agent = await ctx.db
      .query('townsfolk')
      .withIndex('hubIdx', (q) => q.eq('hubSlug', args.hubSlug).eq('idx', args.idx))
      .unique();
    if (!agent) throw new Error('Resident not found');
    const hub = await ctx.db.query('hubs').withIndex('slug', (q) => q.eq('slug', args.hubSlug)).unique();
    const st = await ensureState(ctx, agent, hub, null, easternMinute(Date.now()));
    if (st) await ctx.db.patch(st._id, { nudgePrompt: args.prompt, lastThoughtAt: 0 });
    await ctx.db.insert('geoMemories', {
      hubSlug: args.hubSlug,
      idx: args.idx,
      kind: 'event',
      text: args.prompt,
      importance: 8,
      placeName: agent.homeName,
      simMinute: easternMinute(Date.now()),
      createdAt: Date.now(),
    });
  },
});

/** Non-destructive backfill for ONE hub (108 residents): upgrades homes, schedules, personas, vitals, relationships. */
export const migrateHub = internalMutation({
  args: { slug: v.string() },
  handler: async (ctx, args) => {
    const hub = await ctx.db
      .query('hubs')
      .withIndex('slug', (q) => q.eq('slug', args.slug))
      .unique();
    if (!hub) throw new Error(`unknown hub ${args.slug}`);
    const residents = await ctx.db
      .query('townsfolk')
      .withIndex('hub', (q) => q.eq('hubSlug', args.slug))
      .collect();
    residents.sort((a, b) => a.idx - b.idx);

    const now = Date.now();
    const simMin = easternMinute(now);
    const m = minuteOfDay(simMin);
    const d = dayOf(simMin);
    const weather = await ctx.db.query('hubWeather').withIndex('hub', (q) => q.eq('hubSlug', args.slug)).unique();

    const byIdx = new Map(residents.map((r) => [r.idx, r]));
    const existingRels = await ctx.db
      .query('relationships')
      .withIndex('hub', (q) => q.eq('hubSlug', args.slug))
      .take(5);
    const needRels = existingRels.length === 0;

    const existingPosts = await ctx.db
      .query('feedPosts')
      .withIndex('hub', (q) => q.eq('hubSlug', args.slug))
      .take(3);
    const needSeedPosts = existingPosts.length === 0;

    let patched = 0;
    for (const r of residents) {
      const channelNumber = hub.order * 108 + r.idx + 1;
      const archetype = classifyArchetype(r.role, r.traits, r.idx);
      const home = buildHome(hub, r.idx);
      const sched = buildRichSchedules(hub, r.idx, archetype, r.role, r.workplace, home.homeName);
      const neighbor = byIdx.get((r.idx + 1) % residents.length);
      const baseP = buildBaselinePersona({
        idx: r.idx,
        name: r.name,
        age: r.age,
        role: r.role,
        workplace: r.workplace,
        bio: r.bio,
        traits: r.traits,
        hubName: hub.name,
        city: hub.city,
        state: hub.state,
        region: hub.region,
        homeName: home.homeName,
        favoritePlaceName: sched.favoritePlace.name,
        archetype,
        neighborName: neighbor?.name,
      });

      // Preserve any existing LLM-generated or admin-edited persona!
      const keepPersona = r.persona && r.persona.generatedBy === 'llm' ? r.persona : baseP.persona;

      await ctx.db.patch(r._id, {
        channelNumber,
        archetype,
        homeName: home.homeName,
        homeLat: home.homeLat,
        homeLng: home.homeLng,
        householdNote: home.householdNote,
        day: sched.day,
        weekendDay: sched.weekendDay,
        favoritePlaceId: sched.favoritePlace.id,
        favoritePlaceName: sched.favoritePlace.name,
        showTitle: r.showTitle ?? baseP.showTitle,
        currentGoal: r.currentGoal ?? baseP.currentGoal,
        persona: keepPersona,
      });

      const status = statusAt(
        { day: sched.day, weekendDay: sched.weekendDay, homeName: home.homeName, idx: r.idx },
        m,
        d,
      );
      const v0 = baselineVitals(
        {
          idx: r.idx,
          name: r.name,
          role: r.role,
          archetype,
          currentGoal: r.currentGoal ?? baseP.currentGoal,
          favoritePlaceName: sched.favoritePlace.name,
          homeName: home.homeName,
        },
        status,
        m,
        weather,
      );

      const existingState = await ctx.db
        .query('residentState')
        .withIndex('hubIdx', (q) => q.eq('hubSlug', args.slug).eq('idx', r.idx))
        .unique();
      if (!existingState) {
        await ctx.db.insert('residentState', {
          hubSlug: args.slug,
          idx: r.idx,
          channelNumber,
          energy: v0.energy,
          hunger: v0.hunger,
          social: v0.social,
          focus: v0.focus,
          mood: v0.mood,
          moodScore: v0.moodScore,
          currentActivity: v0.activity,
          currentThought: v0.thought,
          lastPlaceName: status.state === 'at' ? status.placeName : home.homeName,
          lastThoughtAt: 0,
          watchedUntil: 0,
          updatedAt: now,
        });
      } else {
        await ctx.db.patch(existingState._id, {
          channelNumber,
          mood: v0.mood,
          currentActivity: v0.activity,
          lastPlaceName: status.state === 'at' ? status.placeName : home.homeName,
        });
      }

      if (needRels && neighbor && neighbor.idx !== r.idx) {
        const aIdx = Math.min(r.idx, neighbor.idx);
        const bIdx = Math.max(r.idx, neighbor.idx);
        const aDoc = aIdx === r.idx ? r : neighbor;
        const bDoc = bIdx === r.idx ? r : neighbor;
        await ctx.db.insert('relationships', {
          hubSlug: args.slug,
          aIdx,
          bIdx,
          aName: aDoc.name,
          bName: bDoc.name,
          label: aDoc.workplace === bDoc.workplace ? 'Coworker' : 'Neighbor',
          affinity: Math.round(45 + hashUnit(r.idx * 7.1) * 35),
          familiarity: Math.round(35 + hashUnit(r.idx * 5.3) * 40),
          summary:
            aDoc.workplace === bDoc.workplace
              ? `Works alongside each other around ${aDoc.workplace}.`
              : `Lives a few doors down near ${home.homeName.split('·')[1]?.trim() ?? hub.name}.`,
          lastChatAt: now - Math.floor(hashUnit(r.idx * 4.7) * 3_600_000),
        });
      }

      if (needSeedPosts && r.idx % 12 === 0) {
        await ctx.db.insert('feedPosts', {
          hubSlug: args.slug,
          hubName: hub.name,
          idx: r.idx,
          channelNumber,
          authorName: r.name,
          kind: r.idx % 24 === 0 ? 'post' : 'sms',
          targetIdx: r.idx % 24 === 0 ? undefined : neighbor?.idx,
          targetName: r.idx % 24 === 0 ? undefined : neighbor?.name,
          placeName: sched.favoritePlace.name,
          text:
            r.idx % 24 === 0
              ? `Stopping by ${sched.favoritePlace.name} later today - best corner in ${hub.name}.`
              : `Hey ${neighbor?.name.split(' ')[0] ?? 'neighbor'}, let me know if you head past ${sched.favoritePlace.name} today.`,
          mood: v0.mood,
          simMinute: simMin - r.idx,
          createdAt: now - r.idx * 5_000,
        });
      }

      patched++;
    }
    return { slug: args.slug, patched };
  },
});

export const allHubSlugs = internalQuery({
  args: {},
  handler: async (ctx) => {
    const hubs = await ctx.db.query('hubs').collect();
    hubs.sort((a, b) => a.order - b.order);
    return hubs.map((h) => h.slug);
  },
});

/** Non-destructive full-town upgrade across all 15 Carolinas towns + live weather sync. */
export const migrateAll = internalAction({
  args: {},
  handler: async (ctx): Promise<{ hubs: number; totalPatched: number }> => {
    await ctx.runAction(internal.geo.weather.syncAll, {});
    const slugs: string[] = await ctx.runQuery(internal.geo.life.allHubSlugs, {});
    let totalPatched = 0;
    for (const slug of slugs) {
      const res: { slug: string; patched: number } = await ctx.runMutation(
        internal.geo.life.migrateHub,
        { slug },
      );
      totalPatched += res.patched;
    }
    return { hubs: slugs.length, totalPatched };
  },
});

/** Gently upgrade one resident persona per tick via hero LLM when no pair chat is pending. */
export const enrichNextPersona = internalAction({
  args: {},
  handler: async (ctx): Promise<{ skipped?: string; enriched?: string }> => {
    const candidate: { hubSlug: string; idx: number } | null = await ctx.runQuery(
      internal.geo.life.nextPersonaCandidate,
      {},
    );
    if (!candidate) return { skipped: 'all enriched or busy' };
    try {
      const generated = await ctx.runAction(internal.geo.persona.generate, {
        hubSlug: candidate.hubSlug,
        idx: candidate.idx,
      });
      if (!generated) return { skipped: 'llm busy' };
      return { enriched: `${candidate.hubSlug}:${candidate.idx}` };
    } catch {
      return { skipped: 'llm busy' };
    }
  },
});

export const nextPersonaCandidate = internalQuery({
  args: {},
  handler: async (ctx) => {
    const recent = await ctx.db.query('geoChats').withIndex('recent').order('desc').take(3);
    if (recent.some((c) => c.status === 'pending')) return null;

    const hubs = await ctx.db.query('hubs').collect();
    hubs.sort((a, b) => a.order - b.order);
    for (const hub of hubs) {
      const rows = await ctx.db
        .query('townsfolk')
        .withIndex('hubIdx', (q) => q.eq('hubSlug', hub.slug))
        .take(20);
      const hit = rows.find((r) => r.persona?.generatedBy !== 'llm');
      if (hit) return { hubSlug: hit.hubSlug, idx: hit.idx };
    }
    return null;
  },
});

/* -------------------------------------------------------------------------- */
/* B2 - Evolving life goals (one resident per ~10 min tick, rotated across hubs) */
/* -------------------------------------------------------------------------- */

type GoalTickContext = {
  agent: {
    name: string;
    age: number;
    role: string;
    workplace: string;
    traits: string[];
    currentGoal?: string;
    currentGoalSince?: number;
    hubName: string;
  };
  weather: string;
  memories: { kind: string; text: string }[];
  people: string[];
  places: string[];
  hubName: string;
};

export const goalTickContext = internalQuery({
  args: { hubSlug: v.string(), idx: v.number() },
  handler: async (ctx, args): Promise<GoalTickContext | null> => {
    const agent = await ctx.db
      .query('townsfolk')
      .withIndex('hubIdx', (q) => q.eq('hubSlug', args.hubSlug).eq('idx', args.idx))
      .unique();
    if (!agent) return null;
    const hub = await ctx.db
      .query('hubs')
      .withIndex('slug', (q) => q.eq('slug', args.hubSlug))
      .unique();
    const weather = await ctx.db
      .query('hubWeather')
      .withIndex('hub', (q) => q.eq('hubSlug', args.hubSlug))
      .unique();
    const since = Date.now() - 3 * 86_400_000;
    const mems = await ctx.db
      .query('geoMemories')
      .withIndex('resident', (q) => q.eq('hubSlug', args.hubSlug).eq('idx', args.idx))
      .order('desc')
      .take(12);
    const recent = mems.filter((m) => m.createdAt >= since);
    const people = (
      await ctx.db.query('townsfolk').withIndex('hub', (q) => q.eq('hubSlug', args.hubSlug)).collect()
    ).map((r) => r.name);
    return {
      agent: {
        name: agent.name,
        age: agent.age,
        role: agent.role,
        workplace: agent.workplace,
        traits: agent.traits,
        currentGoal: agent.currentGoal,
        currentGoalSince: agent.currentGoalSince,
        hubName: agent.hubName,
      },
      weather: weather ? `${Math.round(weather.tempF)}°F, ${weather.condition}` : 'mild Carolinas weather',
      memories: recent.map((m) => ({ kind: m.kind, text: m.text })),
      people,
      places: hub ? hub.places.map((p) => p.name) : [],
      hubName: hub?.name ?? agent.hubName,
    };
  },
});

/** B2 cron entry - evolve ONE resident's life goal per tick. */
export const evolveGoalTick = internalAction({
  args: {},
  handler: async (
    ctx,
  ): Promise<{ ok: boolean; changed?: boolean; skipped?: string; reason?: string; error?: string }> => {
    const hubs: { slug: string }[] = await ctx.runQuery(internal.geo.life.allHubSlugsQ, {});
    if (!hubs.length) return { ok: true, skipped: 'no hubs' };
    const tick = Math.floor(Date.now() / (10 * 60_000));

    // Rotate across hubs by tick; try up to 6 residents for one with an evolvable goal.
    for (let attempt = 0; attempt < 6; attempt++) {
      const hubSlug = hubs[(tick + attempt) % hubs.length].slug;
      const target: { hubSlug: string; idx: number } | null = await ctx.runQuery(
        internal.geo.life.nextGoalCandidate,
        { hubSlug, attempt },
      );
      if (!target) continue;
      const data: GoalTickContext | null = await ctx.runQuery(internal.geo.life.goalTickContext, target);
      if (!data) continue;

      // Churn cap: ≤ 1 goal change per resident per day.
      const since = data.agent.currentGoalSince ?? 0;
      if (Date.now() - since < 86_400_000) return { ok: true, skipped: 'churn cap' };
      if (!llmConfigured('fast')) return { ok: false, reason: 'LLM not configured' };

      const memLines = data.memories
        .slice(0, 10)
        .map((m, i) => `${i + 1}. [${m.kind}] ${m.text}`)
        .join('\n');
      const system = [
        `You are ${data.agent.name}, ${data.agent.age}, ${data.agent.role} at ${data.agent.workplace} in ${data.hubName}.`,
        `Traits: ${data.agent.traits.join(', ')}. Weather: ${data.weather}.`,
        data.agent.currentGoal ? `Current life goal: "${data.agent.currentGoal}".` : 'No life goal yet.',
        memLines ? `Recent real events:\n${memLines}` : 'No logged events yet.',
        `Either REAFFIRM the current goal or evolve it one concrete step further - it must fit the persona and role, be ≤ 100 characters, and only use names/places from the events above (never invent any).`,
        `Return ONLY JSON: {"goal":"<new or identical goal text>"}`,`no markdown.`,
      ]
        .filter(Boolean)
        .join('\n');
      try {
        const { text } = await chat(
          [
            { role: 'system', content: system },
            { role: 'user', content: 'What is your next step in life?' },
          ],
          120,
          0.7,
          'fast',
          'batch',
          { ctx, operation: 'evolve_goal' },
        );
        const parsed = parseJsonBlock<{ goal?: string }>(text);
        const goal = (parsed?.goal ?? '').trim().slice(0, 100);
        if (goal.length < 10) return { ok: true, skipped: 'llm unusable' };

        const known = {
          people: data.people,
          places: data.places,
          labels: [data.hubName],
        };
        const bad = unknownNameTokens(goal, known);
        if (bad.length) return { ok: true, skipped: `invalid names: ${bad.join(',')}` };

        if (goal.toLowerCase() === (data.agent.currentGoal ?? '').toLowerCase()) {
          return { ok: true, changed: false };
        }
        await ctx.runMutation(internal.geo.life.applyGoal, { ...target, goal });
        return { ok: true, changed: true };
      } catch (err) {
        return { ok: false, error: String(err).slice(0, 200) };
      }
    }
    return { ok: true, skipped: 'no evolvable resident this tick' };
  },
});

export const allHubSlugsQ = internalQuery({
  args: {},
  handler: async (ctx) => {
    const hubs = await ctx.db.query('hubs').collect();
    hubs.sort((a, b) => a.order - b.order);
    return hubs.map((h) => ({ slug: h.slug }));
  },
});

export const nextGoalCandidate = internalQuery({
  args: { hubSlug: v.string(), attempt: v.number() },
  handler: async (ctx, args) => {
    const residents = await ctx.db
      .query('townsfolk')
      .withIndex('hub', (q) => q.eq('hubSlug', args.hubSlug))
      .collect();
    if (!residents.length) return null;
    residents.sort((a, b) => a.idx - b.idx);
    const start = (Math.floor(Date.now() / (10 * 60_000)) * 17 + args.attempt * 29) % residents.length;
    const now = Date.now();
    // Prefer a resident whose goal is older than 24h (churn cap allows a change).
    for (let i = 0; i < residents.length; i++) {
      const r = residents[(start + i) % residents.length];
      if ((r.currentGoalSince ?? 0) < now - 86_400_000) {
        return { hubSlug: r.hubSlug, idx: r.idx };
      }
    }
    return null;
  },
});

export const applyGoal = internalMutation({
  args: { hubSlug: v.string(), idx: v.number(), goal: v.string() },
  handler: async (ctx, args) => {
    const agent = await ctx.db
      .query('townsfolk')
      .withIndex('hubIdx', (q) => q.eq('hubSlug', args.hubSlug).eq('idx', args.idx))
      .unique();
    if (!agent) return;
    await ctx.db.patch(agent._id, { currentGoal: args.goal, currentGoalSince: Date.now() });
  },
});
