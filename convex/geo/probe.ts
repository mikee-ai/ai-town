import { v } from 'convex/values';
import type { Doc } from '../_generated/dataModel';
import { internalQuery } from '../_generated/server';
import { formatTownTime, statusAt, townDate } from './geometry';
import { CHAT_KINDS } from './sim';
import { personaPrompt } from './persona';

/**
 * Read-only harness: replay the real day plan at any clock hour without
 * touching the production clock. Reports where everyone is, which venue kinds
 * are open to a conversation (the same eligibility list `pickConversation`
 * uses), and a few named examples so the behaviour can be eyeballed.
 */
/** Persona harness: what each resident has, or whether it is missing. */
export const personas = internalQuery({
  args: { hubSlug: v.string(), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const rows = await ctx.db
      .query('townsfolk')
      .withIndex('hubIdx', (q) => q.eq('hubSlug', args.hubSlug))
      .take(args.limit ?? 20);
    return rows.map((r) => ({
      idx: r.idx,
      name: r.name,
      has: Boolean(r.persona),
      bioLines: r.persona?.characterfile.bio.length ?? 0,
      secrets: r.persona?.characterfile.secrets.length ?? 0,
      bigFive: r.persona?.bigFive ?? null,
      promptLines: r.persona ? personaPrompt(r).length : 0,
    }));
  },
});

/** Memory-kind breakdown + reflection health (B1 verification harness). */
export const memoryKinds = internalQuery({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const kinds: Record<string, number> = {};
    const examples: { kind: string; text: string; importance: number }[] = [];
    let lastReflectDay: number | null = null;
    const recent = await ctx.db.query('geoMemories').order('desc').take(args.limit ?? 400);
    const reflections = recent
      .filter((m) => m.kind === 'reflection')
      .slice(0, 5)
      .map((m) => ({ hubSlug: m.hubSlug, idx: m.idx, text: m.text, importance: m.importance }));
    for (const m of recent) {
      kinds[m.kind] = (kinds[m.kind] ?? 0) + 1;
      if (m.kind === 'reflection' && examples.length < 3) {
        examples.push({ kind: m.kind, text: m.text.slice(0, 120), importance: m.importance });
      }
    }
    const states = await ctx.db.query('residentState').take(400);
    for (const s of states) {
      if (s.lastReflectDay !== undefined) lastReflectDay = Math.max(lastReflectDay ?? 0, s.lastReflectDay);
    }
    // Day histogram: are memories spread over multiple town days (so a prior-day
    // window can ever satisfy the ≥3-memory threshold) or all from today?
    const byDay: Record<string, number> = {};
    const all = await ctx.db.query('geoMemories').withIndex('dayMin', (q) =>
      q.eq('hubSlug', 'charleston').eq('idx', 16),
    ).take(500);
    for (const m of all) byDay[String(Math.floor(m.simMinute / 1440))] = (byDay[String(Math.floor(m.simMinute / 1440))] ?? 0) + 1;
    const sample = await ctx.db.query('geoMemories').order('desc').take(400);
    for (const m of sample) byDay[String(Math.floor(m.simMinute / 1440))] = (byDay[String(Math.floor(m.simMinute / 1440))] ?? 0) + 1;
    return { kinds, lastReflectDay, reflectionExamples: examples, reflections, byDay, ch108: all.length };
  },
});

/** Recent transcript attempts: status, retries and the error text if any. */
export const chatHealth = internalQuery({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const chats = await ctx.db
      .query('geoChats')
      .withIndex('recent')
      .order('desc')
      .take(args.limit ?? 12);
    return chats.map((c) => ({
      at: new Date(c.createdAt).toISOString().slice(11, 19),
      clock: formatTownTime(c.simMinute % 1440),
      status: c.status,
      attempts: c.attempts ?? 0,
      turns: c.transcript.length,
      place: c.placeName,
      error: (c.error ?? '').slice(0, 90),
    }));
  },
});

export const probeHours = internalQuery({
  args: { minutes: v.array(v.number()), day: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const hubs = await ctx.db.query('hubs').collect();
    hubs.sort((a, b) => a.order - b.order);
    const residentsByHub: { hub: Doc<'hubs'>; residents: Doc<'townsfolk'>[] }[] = [];
    for (const hub of hubs) {
      const residents = await ctx.db
        .query('townsfolk')
        .withIndex('hub', (q) => q.eq('hubSlug', hub.slug))
        .collect();
      residentsByHub.push({ hub, residents });
    }

    const day = args.day ?? 0;
    return args.minutes.map((minute) => {
      let home = 0;
      let walking = 0;
      let at = 0;
      const kinds: Record<string, number> = {};
      const venues = new Map<string, { hub: string; place: string; kind: string; people: number }>();
      const examples: { hub: string; name: string; where: string; kind: string }[] = [];
      const lateVenues: string[] = [];

      for (const { hub, residents } of residentsByHub) {
        for (const r of residents) {
          const s = statusAt(r, minute, day);
          if (s.state === 'walking') {
            walking += 1;
            continue;
          }
          if (s.state === 'home') {
            home += 1;
            kinds['home'] = (kinds['home'] ?? 0) + 1;
            continue;
          }
          at += 1;
          kinds[s.kind] = (kinds[s.kind] ?? 0) + 1;
          const key = `${hub.slug}:${s.placeId}`;
          const venue = venues.get(key) ?? { hub: hub.slug, place: s.placeName, kind: s.kind, people: 0 };
          venue.people += 1;
          venues.set(key, venue);
          if (examples.length < 5 && ['office', 'cafe', 'restaurant', 'bar', 'park'].includes(s.kind)) {
            examples.push({ hub: hub.slug, name: r.name, where: s.placeName, kind: s.kind });
          }
        }
      }

      const chatty = [...venues.values()]
        .filter((venue) => venue.people >= 2 && CHAT_KINDS.includes(venue.kind))
        .sort((a, b) => b.people - a.people);

      // Hours when a venue that should be shut is still occupied.
      const night = minute < 300 || minute >= 1380;
      for (const venue of chatty) {
        if (night && venue.kind !== 'home') lateVenues.push(`${venue.place} (${venue.kind})`);
      }

      return {
        at: formatTownTime(minute),
        minute,
        dayLabel: `${townDate(day).label} ${townDate(day).short}`,
        totals: { at, walking, home },
        kinds,
        chatVenues: chatty.length,
        topVenues: chatty.slice(0, 6).map((venue) => `${venue.place} · ${venue.people} people · ${venue.kind}`),
        openVenueKinds: [...new Set(chatty.map((venue) => venue.kind))].sort(),
        suspiciousLateVenues: lateVenues.slice(0, 6),
        examples,
      };
    });
  },
});
