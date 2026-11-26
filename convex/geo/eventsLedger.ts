import { v } from 'convex/values';
import { query } from '../_generated/server';
import { dayOf, minuteOfDay } from './geometry';

/**
 * CS4 — "What's happening today": the viewer-facing mission ledger.
 *
 * One read-only query that assembles the hub's live schedule card from rows that
 * already exist — no new tables, no LLM, nothing invented:
 *   - World Director storyline beats (geoStorylines.beats, fired as real
 *     `townEvents` rows with kind 'storyline'),
 *   - live attendance per beat venue (residentState.lastPlaceName),
 *   - town polls (geoPolls) with real tallies + "producer decision" tag.
 * The frontend panel (`src/geo/EventsPanel.tsx`) renders rows in town time; a
 * row click tunes to the resolved channel for that venue.
 */

type BeatRow = {
  storylineId: string;
  storylineTitle: string;
  storylineKind: string;
  beatTitle: string;
  venue: string;
  status: string; // 'due' | 'done' | 'skipped'
  isLive: boolean;
  dueSimMinute: number;
  dueTime: string; // "6:30 PM"
  day: number; // 1-based day within the storyline
  totalDays: number;
  attendance: number;
  channelNumber: number | null;
};

export const today = query({
  args: { hubSlug: v.string() },
  handler: async (ctx, args) => {
    const now = Date.now();
    const hub = await ctx.db
      .query('hubs')
      .withIndex('slug', (q) => q.eq('slug', args.hubSlug))
      .unique();
    if (!hub) return null;

    const storylines = await ctx.db
      .query('geoStorylines')
      .withIndex('hub', (q) => q.eq('hubSlug', args.hubSlug))
      .collect();

    // Active beat events are the liveness source of truth (BEAT_LIVE_MS window).
    const liveEvents = await ctx.db
      .query('townEvents')
      .withIndex('hub', (q) => q.eq('hubSlug', args.hubSlug).gt('activeUntil', now))
      .collect();

    // Attendance: one residentState row per resident of this hub.
    const states = await ctx.db
      .query('residentState')
      .withIndex('hubIdx', (q) => q.eq('hubSlug', args.hubSlug))
      .collect();
    const atVenue = new Map<string, number>();
    for (const s of states) {
      if (!s.lastPlaceName) continue;
      atVenue.set(s.lastPlaceName, (atVenue.get(s.lastPlaceName) ?? 0) + 1);
    }

    // Channel lookup for participants (participants carry idx, not channelNumber).
    const roster = await ctx.db
      .query('townsfolk')
      .withIndex('hub', (q) => q.eq('hubSlug', args.hubSlug))
      .collect();
    const channelForIdx = new Map<number, number>();
    for (const r of roster) {
      if (typeof r.channelNumber === 'number' && r.channelNumber > 0) {
        channelForIdx.set(r.idx, r.channelNumber);
      }
    }

    const beats: BeatRow[] = [];
    for (const sl of storylines) {
      const totalDays = Math.max(1, Math.ceil((sl.endSimMinute - sl.startSimMinute) / 1440));
      sl.beats.forEach((beat, bi) => {
        const isCurrent = bi === sl.beatIndex;
        const liveEvent = beat.eventId
          ? liveEvents.find((e) => e._id === beat.eventId)
          : liveEvents.find((e) => e.kind === 'storyline' && e.title === beat.title);
        const isLive = Boolean(liveEvent) || (isCurrent && beat.status === 'due');
        const venue = beat.places[0] ?? '';
        const day = Math.floor((beat.simMinuteDue - sl.startSimMinute) / 1440) + 1;

        let channelNumber: number | null = null;
        if (isLive && venue) {
          channelNumber = channelForIdx.get(
            states.find((s) => s.lastPlaceName === venue)?.idx ?? -1,
          ) ?? null;
        }
        if (channelNumber == null) {
          const participant = sl.participants.find((p) => p.hubSlug === args.hubSlug);
          if (participant) channelNumber = channelForIdx.get(participant.idx) ?? null;
        }

        beats.push({
          storylineId: sl._id,
          storylineTitle: sl.title,
          storylineKind: sl.kind,
          beatTitle: beat.title,
          venue,
          status: beat.status,
          isLive,
          dueSimMinute: beat.simMinuteDue,
          dueTime: `${formatTime(minuteOfDay(beat.simMinuteDue))}`,
          day: Math.min(Math.max(day, 1), totalDays),
          totalDays,
          attendance: isLive && venue ? atVenue.get(venue) ?? 0 : 0,
          channelNumber,
        });
      });
    }
    beats.sort((a, b) => a.dueSimMinute - b.dueSimMinute);

    const polls = await ctx.db
      .query('geoPolls')
      .withIndex('hub', (q) => q.eq('hubSlug', args.hubSlug))
      .collect();

    const pollRows = polls
      .filter((p) => p.activeUntil > now - 24 * 3600_000) // active or decided in the last day
      .map((p) => {
        const total = p.options.reduce((s, o) => s + o.votes, 0);
        const decided = p.winningIdx != null && p.winningIdx >= 0;
        return {
          pollId: p._id,
          question: p.question,
          totalVotes: total,
          topOption: total > 0 ? p.options.reduce((a, b) => (b.votes > a.votes ? b : a)).text : null,
          winningOption: decided ? p.options[p.winningIdx as number]?.text ?? null : null,
          producerDecision: Boolean(p.nudgeApplied),
          decided,
          open: !decided && p.activeUntil > now,
          closesInMs: Math.max(0, p.activeUntil - now),
        };
      })
      .sort((a, b) => b.open && !a.open ? -1 : a.open && !b.open ? 1 : b.totalVotes - a.totalVotes);

    return {
      hubSlug: args.hubSlug,
      hubName: hub.name,
      simDay: dayOf(minuteOfDay(now / 60_000)),
      beats,
      polls: pollRows,
    };
  },
});

function formatTime(minute: number): string {
  const h24 = Math.floor(minute / 60);
  const m = minute % 60;
  const ampm = h24 >= 12 ? 'PM' : 'AM';
  const h = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h}:${String(m).padStart(2, '0')} ${ampm}`;
}
