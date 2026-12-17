import { v } from 'convex/values';
import { query } from '../_generated/server';
import { dayOf, dayScheduleFor, simMinute, townDate } from './geometry';
import { easternMinute, isRealtimeDoc } from './sim';

/**
 * C3 — "Next week on…" teasers.
 *
 * One preview card per channel that composes the resident's ACTUAL upcoming
 * week from real rows only: their weekday/weekend day schedule
 * (`dayScheduleFor` — the same data the map/timeline renders), currently
 * unresolved hub events (weather shifts, World Director storylines), their
 * current goal, and their latest episode title (C1). Fully deterministic —
 * no LLM, no fabrication risk, no cache table, no cron (cheap bounded reads,
 * safe to query on every channel view).
 */

export const nextWeek = query({
  args: { channelNumber: v.number() },
  handler: async (ctx, args) => {
    const resident = await ctx.db
      .query('townsfolk')
      .withIndex('channel', (q) => q.eq('channelNumber', args.channelNumber))
      .unique();
    if (!resident) return null;
    const hub = await ctx.db
      .query('hubs')
      .withIndex('slug', (q) => q.eq('slug', resident.hubSlug))
      .unique();
    if (!hub) return null;

    // Current town minute — mirrors geo/sim:clock so the card agrees with the header clock.
    const sim = await ctx.db.query('sim').withIndex('key', (q) => q.eq('key', 'main')).unique();
    const realtime = isRealtimeDoc(sim as { mode?: string; paused?: boolean } | null);
    const simMin = realtime
      ? easternMinute()
      : sim
        ? simMinute(sim.anchorReal, sim.anchorMinute, sim.speed)
        : 7 * 60 + 30;
    const today = dayOf(simMin);

    // Upcoming 7 town days: where this resident's real schedule actually takes them.
    const dayPlans: {
      day: number;
      label: string;
      short: string;
      stops: { placeName: string; kind: string; activity: string; arrive: string }[];
    }[] = [];
    for (let d = today + 1; d <= today + 7; d++) {
      const sched = dayScheduleFor(resident as never, d);
      const seen = new Set<string>();
      const stops = [];
      for (const s of sched) {
        if (s.kind === 'home' || seen.has(s.placeName)) continue;
        seen.add(s.placeName);
        stops.push({
          placeName: s.placeName,
          kind: s.kind,
          activity: (s.activity ?? '').slice(0, 60),
          arrive: `${String(Math.floor(s.arrive / 60)).padStart(1, '0')}:${String(s.arrive % 60).padStart(2, '0')}`,
        });
        if (stops.length >= 3) break;
      }
      const date = townDate(d);
      dayPlans.push({ day: d, label: date.label, short: date.short, stops });
    }

    // Unresolved happenings in town that will still be unfolding next week.
    const now = Date.now();
    const eventsRaw = await ctx.db
      .query('townEvents')
      .withIndex('hub', (q) => q.eq('hubSlug', hub.slug))
      .order('desc')
      .take(14);
    const events = eventsRaw
      .filter((e) => e.activeUntil > now && e.kind !== 'recap')
      .slice(0, 3)
      .map((e) => ({
        title: e.title,
        description: e.description.slice(0, 140),
        kind: e.kind,
        placeName: e.placeName ?? null,
      }));

    // Latest aired episode (C1) for the chyron context.
    const epRows = await ctx.db
      .query('geoEpisodes')
      .withIndex('episode', (q) => q.eq('hubSlug', hub.slug).eq('idx', resident.idx))
      .order('desc')
      .take(1);
    const episode = epRows[0]
      ? { day: epRows[0].day, title: epRows[0].title, subtitle: epRows[0].subtitle ?? null }
      : null;

    return {
      channelNumber: args.channelNumber,
      name: resident.name,
      showTitle: resident.showTitle,
      hubName: hub.name,
      role: resident.role,
      currentGoal: resident.currentGoal ?? null,
      dayPlans,
      events,
      episode,
    };
  },
});
