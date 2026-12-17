import { v } from 'convex/values';
import { query } from '../_generated/server';
import { stripMarkdownSecrets } from './characterComputersLogic';
import { dayOf, minuteOfDay, statusAt } from './geometry';
import { isTownIntent } from './intentLogic';
import { currentSimMinute, easternMinute } from './sim';

/**
 * The consequence field every public resident projection must carry.
 * Each client view asks `statusAt` with a projected row, so a projection that
 * drops `currentIntent` shows the day plan instead of the beat. Keep the field
 * in this one helper and spread it into every projection. The keys are listed
 * one by one on purpose: this is a public allowlist, so a key added to the
 * stored object later cannot become public by being spread. A malformed row is
 * dropped here, the same rule `statusAt` applies on read.
 */
export function consequenceFields(resident: { currentIntent?: unknown }) {
  if (!isTownIntent(resident.currentIntent)) return { currentIntent: undefined };
  const intent = resident.currentIntent;
  return {
    currentIntent: {
      kind: intent.kind,
      placeName: intent.placeName,
      placeId: intent.placeId,
      placeKind: intent.placeKind,
      reason: intent.reason,
      sourceId: intent.sourceId,
      fromSimMinute: intent.fromSimMinute,
      untilSimMinute: intent.untilSimMinute,
      createdAt: intent.createdAt,
    },
  };
}

/**
 * Explicitly projects safe public resident fields and sanitizes `persona`:
 * strips `persona.characterfile.secrets` (`secrets: []` preserved for UI shape)
 * and `## Secrets` from `protocolMarkdown`, while omitting all admin, device,
 * eSIM, GPS-history, Google/calendar, email, and phone fields.
 */
export function sanitizePublicResident(resident: any, hubOrder: number) {
  const persona = resident.persona
    ? {
        ...resident.persona,
        characterfile: {
          ...resident.persona.characterfile,
          secrets: [] as string[],
        },
        protocolMarkdown: stripMarkdownSecrets(resident.persona.protocolMarkdown),
      }
    : undefined;

  return {
    _id: resident._id,
    idx: resident.idx,
    channelNumber: resident.channelNumber ?? hubOrder * 108 + resident.idx + 1,
    hubSlug: resident.hubSlug,
    hubName: resident.hubName,
    name: resident.name,
    age: resident.age,
    role: resident.role,
    workplace: resident.workplace,
    bio: resident.bio,
    traits: resident.traits,
    color: resident.color,
    avatar: resident.avatar,
    day: resident.day,
    weekendDay: resident.weekendDay,
    homeName: resident.homeName,
    homeLat: resident.homeLat,
    homeLng: resident.homeLng,
    archetype: resident.archetype,
    showTitle: resident.showTitle,
    currentGoal: resident.currentGoal,
    favoritePlaceId: resident.favoritePlaceId,
    favoritePlaceName: resident.favoritePlaceName,
    ...consequenceFields(resident),
    householdNote: resident.householdNote,
    website: resident.website,
    socials: resident.socials,
    persona,
  };
}

/** All 15 hubs + current live weather. */
export const hubs = query({
  args: {},
  handler: async (ctx) => {
    const hubs = await ctx.db.query('hubs').collect();
    hubs.sort((a, b) => a.order - b.order);
    const weatherRows = await ctx.db.query('hubWeather').collect();
    const bySlug = new Map(weatherRows.map((w) => [w.hubSlug, w]));

    return hubs.map((h) => ({
      order: h.order,
      slug: h.slug,
      name: h.name,
      city: h.city,
      state: h.state,
      region: h.region,
      address: h.address,
      lat: h.lat,
      lng: h.lng,
      blurb: h.blurb,
      agentCount: h.agentCount,
      placeCount: h.places.length,
      loopMeters: h.loopMeters,
      home: h.home,
      weather: bySlug.get(h.slug) ?? null,
      topPlaces: h.places.slice(0, 6).map((p) => ({ name: p.name, kind: p.kind, lat: p.lat, lng: p.lng })),
    }));
  },
});

/** Fast indexed slice of the 1,620-channel directory (405 residents/chunk -> <120ms, never hits 1s cap). */
export const channelsChunk = query({
  args: { start: v.number(), end: v.number() },
  handler: async (ctx, args) => {
    const residents = await ctx.db
      .query('townsfolk')
      .withIndex('channel', (q) => q.gte('channelNumber', args.start).lte('channelNumber', args.end))
      .collect();
    return residents.map((r, i) => ({
      _id: r._id,
      channelNumber: r.channelNumber ?? args.start + i,
      hubSlug: r.hubSlug,
      hubName: r.hubName,
      idx: r.idx,
      name: r.name,
      age: r.age,
      role: r.role,
      workplace: r.workplace,
      color: r.color,
      avatar: r.avatar,
      homeName: r.homeName,
      archetype: r.archetype,
      showTitle: r.showTitle,
      favoritePlaceName: r.favoritePlaceName,
      ...consequenceFields(r),
      day: r.day,
      weekendDay: r.weekendDay,
    }));
  },
});

/** Lightweight live metadata for TV/Guide (weather + active talking keys; states only loaded in Guide). */
export const channelMeta = query({
  args: { includeStates: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const recentChats = await ctx.db
      .query('geoChats')
      .withIndex('statusRecent', (q) => q.eq('status', 'done'))
      .order('desc')
      .take(25);
    const activeKeys: string[] = [];
    for (const c of recentChats) {
      for (const k of c.agentKeys) activeKeys.push(k);
    }

    const weather = await ctx.db.query('hubWeather').collect();
    const weatherBySlug: Record<
      string,
      { tempF: number; condition: string; isRaining: boolean; isDaylight: boolean }
    > = {};
    for (const w of weather) {
      weatherBySlug[w.hubSlug] = {
        tempF: w.tempF,
        condition: w.condition,
        isRaining: w.isRaining,
        isDaylight: w.isDaylight,
      };
    }

    let states: {
      channelNumber: number;
      mood: string;
      moodScore: number;
      currentActivity: string;
      currentThought: string;
      lastThoughtAt: number;
    }[] = [];
    if (args.includeStates) {
      const rawStates = await ctx.db.query('residentState').collect();
      states = rawStates.map((s) => ({
        channelNumber: s.channelNumber,
        mood: s.mood,
        moodScore: s.moodScore,
        currentActivity: s.currentActivity,
        currentThought: s.currentThought,
        lastThoughtAt: s.lastThoughtAt,
      }));
    }

    return { states, weatherBySlug, activeKeys };
  },
});

/** Legacy 1,620-channel TV Guide directory (streamlined via channel index without residentState scan). */
export const channels = query({
  args: {},
  handler: async (ctx) => {
    const residents = await ctx.db.query('townsfolk').withIndex('channel').collect();
    const recentChats = await ctx.db
      .query('geoChats')
      .withIndex('statusRecent', (q) => q.eq('status', 'done'))
      .order('desc')
      .take(20);
    const activeKeys: string[] = [];
    for (const c of recentChats) {
      for (const k of c.agentKeys) activeKeys.push(k);
    }
    const weather = await ctx.db.query('hubWeather').collect();
    const weatherBySlug: Record<
      string,
      { tempF: number; condition: string; isRaining: boolean; isDaylight: boolean }
    > = {};
    for (const w of weather) {
      weatherBySlug[w.hubSlug] = {
        tempF: w.tempF,
        condition: w.condition,
        isRaining: w.isRaining,
        isDaylight: w.isDaylight,
      };
    }

    return {
      channels: residents.map((r, i) => ({
        _id: r._id,
        channelNumber: r.channelNumber ?? i + 1,
        hubSlug: r.hubSlug,
        hubName: r.hubName,
        idx: r.idx,
        name: r.name,
        age: r.age,
        role: r.role,
        workplace: r.workplace,
        color: r.color,
        avatar: r.avatar,
        homeName: r.homeName,
        archetype: r.archetype,
        showTitle: r.showTitle,
        favoritePlaceName: r.favoritePlaceName,
        ...consequenceFields(r),
        day: r.day,
        weekendDay: r.weekendDay,
      })),
      states: [],
      weatherBySlug,
      activeKeys,
    };
  },
});

/** Single-channel Truman Show live feed payload. */
export const watchChannel = query({
  args: { channelNumber: v.number() },
  handler: async (ctx, args) => {
    let resident = await ctx.db
      .query('townsfolk')
      .withIndex('channel', (q) => q.eq('channelNumber', args.channelNumber))
      .unique();
    if (!resident) {
      resident = await ctx.db.query('townsfolk').first();
    }
    if (!resident) return null;

    const hub = await ctx.db
      .query('hubs')
      .withIndex('slug', (q) => q.eq('slug', resident!.hubSlug))
      .unique();
    if (!hub) return null;

    const nowMs = Date.now();
    const townDay = dayOf(easternMinute(nowMs));
    const ch = resident.channelNumber ?? args.channelNumber;

    const [
      weather,
      state,
      memories,
      hubRels,
      hubResidents,
      feed,
      hubFeed,
      hubChats,
      eventsRaw,
      episode,
      liveSessions,
      viewership,
    ] = await Promise.all([
      ctx.db
        .query('hubWeather')
        .withIndex('hub', (q) => q.eq('hubSlug', hub.slug))
        .unique(),
      ctx.db
        .query('residentState')
        .withIndex('hubIdx', (q) => q.eq('hubSlug', hub.slug).eq('idx', resident!.idx))
        .unique(),
      ctx.db
        .query('geoMemories')
        .withIndex('resident', (q) => q.eq('hubSlug', hub.slug).eq('idx', resident!.idx))
        .order('desc')
        .take(12),
      ctx.db
        .query('relationships')
        .withIndex('hub', (q) => q.eq('hubSlug', hub.slug))
        .order('desc')
        .take(180),
      ctx.db
        .query('townsfolk')
        .withIndex('hub', (q) => q.eq('hubSlug', hub.slug))
        .collect(),
      ctx.db
        .query('feedPosts')
        .withIndex('resident', (q) => q.eq('hubSlug', hub.slug).eq('idx', resident!.idx))
        .order('desc')
        .take(10),
      ctx.db
        .query('feedPosts')
        .withIndex('hub', (q) => q.eq('hubSlug', hub.slug))
        .order('desc')
        .take(12),
      ctx.db
        .query('geoChats')
        .withIndex('hub', (q) => q.eq('hubSlug', hub.slug))
        .order('desc')
        .take(45),
      ctx.db
        .query('townEvents')
        .withIndex('hub', (q) => q.eq('hubSlug', hub.slug))
        .order('desc')
        .take(6),
      ctx.db
        .query('geoEpisodes')
        .withIndex('episode', (q) =>
          q.eq('hubSlug', hub.slug).eq('idx', resident!.idx).eq('day', townDay),
        )
        .unique(),
      ctx.db
        .query('geoViewSessions')
        .withIndex('channel', (q) => q.eq('channelNumber', ch).gt('lastSeenAt', nowMs - 90_000))
        .collect(),
      ctx.db
        .query('geoViewership')
        .withIndex('channel', (q) => q.eq('channelNumber', ch))
        .unique(),
    ]);

    hubResidents.sort((a, b) => a.idx - b.idx);
    const byIdx = new Map(hubResidents.map((r) => [r.idx, r]));

    const relationships = hubRels
      .filter((rel) => rel.aIdx === resident!.idx || rel.bIdx === resident!.idx)
      .slice(0, 10)
      .map((rel) => {
        const otherIdx = rel.aIdx === resident!.idx ? rel.bIdx : rel.aIdx;
        const other = byIdx.get(otherIdx);
        return {
          _id: rel._id,
          otherIdx,
          otherName: rel.aIdx === resident!.idx ? rel.bName : rel.aName,
          otherChannel: other?.channelNumber ?? hub.order * 108 + otherIdx + 1,
          otherRole: other?.role ?? '',
          otherColor: other?.color ?? '#d8ff3e',
          otherAvatar: other?.avatar ?? '??',
          label: rel.label,
          affinity: rel.affinity,
          familiarity: rel.familiarity,
          summary: rel.summary,
          lastChatAt: rel.lastChatAt,
        };
      });

    const myKey = `${hub.slug}:${resident.idx}`;
    const chats = hubChats
      .filter((c) => c.status === 'done' && c.agentKeys.includes(myKey))
      .slice(0, 8);

    const events = eventsRaw.filter((e) => e.activeUntil > nowMs);

    return {
      resident: sanitizePublicResident(resident, hub.order),
      hub,
      weather,
      state,
      memories,
      relationships,
      feed,
      hubFeed,
      chats,
      events,
      episode: episode
        ? { seasonLabel: 'S1', day: episode.day, title: episode.title, subtitle: episode.subtitle }
        : null,
      viewers: {
        count: liveSessions.length,
        peakViewers: viewership?.peakViewers ?? liveSessions.length,
      },
      neighbors: hubResidents.map((r) => ({
        idx: r.idx,
        channelNumber: r.channelNumber ?? hub.order * 108 + r.idx + 1,
        name: r.name,
        role: r.role,
        color: r.color,
        avatar: r.avatar,
        day: r.day,
        weekendDay: r.weekendDay,
        homeName: r.homeName,
        homeLat: r.homeLat,
        homeLng: r.homeLng,
        ...consequenceFields(r),
      })),
    };
  },
});

/** Multi-Cam Control Room payload for 4–9 watched channels simultaneously. */
export const multiCam = query({
  args: { channels: v.array(v.number()) },
  handler: async (ctx, args) => {
    const weatherRows = await ctx.db.query('hubWeather').collect();
    const weatherBySlug = new Map(weatherRows.map((w) => [w.hubSlug, w]));
    const recentChats = await ctx.db.query('geoChats').withIndex('recent').order('desc').take(40);
    const recentPosts = await ctx.db.query('feedPosts').withIndex('recent').order('desc').take(40);

    const monitors = [];
    for (const ch of args.channels.slice(0, 9)) {
      const resident = await ctx.db
        .query('townsfolk')
        .withIndex('channel', (q) => q.eq('channelNumber', ch))
        .unique();
      if (!resident) continue;
      const state = await ctx.db
        .query('residentState')
        .withIndex('hubIdx', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
        .unique();
      const key = `${resident.hubSlug}:${resident.idx}`;
      const latestChat = recentChats.find((c) => c.status === 'done' && c.agentKeys.includes(key)) ?? null;
      const latestPost = recentPosts.find((p) => p.hubSlug === resident.hubSlug && p.idx === resident.idx) ?? null;

      monitors.push({
        channelNumber: resident.channelNumber ?? ch,
        resident: {
          idx: resident.idx,
          hubSlug: resident.hubSlug,
          hubName: resident.hubName,
          name: resident.name,
          age: resident.age,
          role: resident.role,
          color: resident.color,
          avatar: resident.avatar,
          showTitle: resident.showTitle,
          currentGoal: resident.currentGoal,
          ...consequenceFields(resident),
          homeName: resident.homeName,
          day: resident.day,
          weekendDay: resident.weekendDay,
        },
        state,
        weather: weatherBySlug.get(resident.hubSlug) ?? null,
        latestChat,
        latestPost,
      });
    }
    return monitors;
  },
});

/** Live cross-Carolinas ticker & overview feed. */
export const networkFeed = query({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const [chats, posts, events, weather, feedsRaw] = await Promise.all([
      ctx.db
        .query('geoChats')
        .withIndex('statusRecent', (q) => q.eq('status', 'done'))
        .order('desc')
        .take(12),
      ctx.db.query('feedPosts').withIndex('recent').order('desc').take(20),
      ctx.db.query('townEvents').withIndex('recent').order('desc').take(10),
      ctx.db.query('hubWeather').collect(),
      (ctx.db as any)
        .query('localFeedItems')
        .withIndex('publishedAt')
        .order('desc')
        .take(25),
    ]);

    const localFeeds = (Array.isArray(feedsRaw) ? feedsRaw : [])
      .filter((f: any) => !f.expiresAt || f.expiresAt > now)
      .slice(0, 10)
      .map((f: any) => ({
        _id: f._id,
        externalId: f.externalId,
        source: f.source,
        hubSlug: f.hubSlug,
        title: f.title,
        summary: f.summary,
        severity: f.severity,
        url: f.url,
        publishedAt: f.publishedAt,
        expiresAt: f.expiresAt,
      }));

    return {
      chats: chats.filter((c) => c.transcript.length > 0).slice(0, 8),
      posts: posts.slice(0, 12),
      events: events.filter((e) => e.activeUntil > now).slice(0, 6),
      weather,
      localFeeds,
    };
  },
});

/** One hub with its real places, real walking routes, and everyone who lives there. */
export const hub = query({
  args: { slug: v.string() },
  handler: async (ctx, args) => {
    const hub = await ctx.db
      .query('hubs')
      .withIndex('slug', (q) => q.eq('slug', args.slug))
      .unique();
    if (!hub) return null;
    const residents = await ctx.db
      .query('townsfolk')
      .withIndex('hub', (q) => q.eq('hubSlug', args.slug))
      .collect();
    residents.sort((a, b) => a.idx - b.idx);
    const weather = await ctx.db
      .query('hubWeather')
      .withIndex('hub', (q) => q.eq('hubSlug', args.slug))
      .unique();
    const states = await ctx.db
      .query('residentState')
      .withIndex('hubIdx', (q) => q.eq('hubSlug', args.slug))
      .collect();
    const stateMap = new Map(states.map((s) => [s.idx, s]));
    const eventsRaw = await ctx.db
      .query('townEvents')
      .withIndex('hub', (q) => q.eq('hubSlug', args.slug))
      .order('desc')
      .take(5);

    return {
      hub,
      weather,
      events: eventsRaw.filter((e) => e.activeUntil > Date.now()),
      residents: residents.map((r) => {
        const st = stateMap.get(r.idx);
        return {
          ...sanitizePublicResident(r, hub.order),
          mood: st?.mood,
          currentActivity: st?.currentActivity,
          currentThought: st?.currentThought,
        };
      }),
    };
  },
});

export const stats = query({
  args: {},
  handler: async (ctx) => {
    // Bounded O(16) read: avoids full-table scans of townsfolk/geoChats/feedPosts/geoMemories
    // that previously approached Convex's 16 MiB per-query read cap.
    const hubs = await ctx.db.query('hubs').collect();
    const sim = await ctx.db
      .query('sim')
      .withIndex('key', (q) => q.eq('key', 'main'))
      .unique();
    return {
      hubs: hubs.length,
      residents: hubs.reduce((n, h) => n + h.agentCount, 0),
      chats: sim?.statsChats ?? 0,
      posts: sim?.statsPosts ?? 0,
      memories: sim?.statsMemories ?? 0,
      places: hubs.reduce((n, h) => n + h.places.length, 0),
      meters: hubs.reduce((n, h) => n + h.loopMeters, 0),
    };
  },
});

export const recentChats = query({
  args: { slug: v.string(), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const chats = await ctx.db
      .query('geoChats')
      .withIndex('hub', (q) => q.eq('hubSlug', args.slug))
      .order('desc')
      .take(Math.max(args.limit ?? 14, 24));
    return chats.filter((c) => c.status === 'done').slice(0, args.limit ?? 14);
  },
});

export const liveChats = query({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const limit = args.limit ?? 8;
    const chats = await ctx.db
      .query('geoChats')
      .withIndex('statusRecent', (q) => q.eq('status', 'done'))
      .order('desc')
      .take(limit * 2);
    return chats
      .filter((c) => c.transcript.length > 0)
      .slice(0, limit);
  },
});

/** C1 — lightweight guide feed: latest ~80 episode titles for the EPG (never per-channel in `channels`). */
export const recentEpisodes = query({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db.query('geoEpisodes').withIndex('recent').order('desc').take(80);
    return rows.map((e) => ({
      hubSlug: e.hubSlug,
      idx: e.idx,
      day: e.day,
      title: e.title,
      subtitle: e.subtitle,
    }));
  },
});

/** Lightweight snapshot for server-side social sharing metadata & OG cards. */
export const channelShareMeta = query({
  args: { channelNumber: v.number(), minute: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const ch = Math.max(1, Math.min(1620, Math.floor(args.channelNumber || 1)));
    let resident = await ctx.db
      .query('townsfolk')
      .withIndex('channel', (q) => q.eq('channelNumber', ch))
      .unique();
    if (!resident) {
      resident = await ctx.db.query('townsfolk').first();
    }
    if (!resident) return null;

    const hub = await ctx.db
      .query('hubs')
      .withIndex('slug', (q) => q.eq('slug', resident!.hubSlug))
      .unique();
    if (!hub) return null;

    const weather = await ctx.db
      .query('hubWeather')
      .withIndex('hub', (q) => q.eq('hubSlug', hub.slug))
      .unique();

    // The share card must use the same town clock as the screen it previews.
    const simMin = args.minute ?? (await currentSimMinute(ctx));
    const nowMin = minuteOfDay(simMin);
    const nowDay = dayOf(simMin);
    const st = statusAt(resident, nowMin, nowDay);
    const activity =
      st.state === 'at'
        ? (st.activity ?? `at ${st.placeName}`)
        : st.state === 'walking'
          ? `walking to ${st.toName}`
          : 'at home';
    const location =
      st.state === 'at'
        ? st.placeName
        : st.state === 'walking'
          ? `${st.fromName} → ${st.toName}`
          : `Home · ${hub.name}`;

    return {
      channelNumber: resident.channelNumber ?? ch,
      name: resident.name,
      role: resident.role,
      archetype: resident.archetype ?? 'resident',
      age: resident.age,
      traits: resident.traits.slice(0, 4),
      color: resident.color,
      hubSlug: hub.slug,
      townName: hub.name,
      activity,
      location,
      liveState: st.state,
      weather: weather ? `${Math.round(weather.tempF)}°F ${weather.condition}` : null,
    };
  },
});
