import { v } from 'convex/values';
import { mutation, query, internalMutation, internalQuery, internalAction } from '../_generated/server';
import { internal } from '../_generated/api';
import { Id } from '../_generated/dataModel';
import { requireAdminToken } from './admin';

/**
 * D3 — Town polls. The audience steers the show.
 *
 * Public: `activePoll` (read) + `votePoll` (token-free write, 1 vote per
 * session per poll, hard-capped). Closing polls that ask for it apply the
 * winning option to a resident via the existing `life.recordNudge` producer
 * pattern — the same path the Control Room uses, so nothing new is trusted.
 *
 * Seeds are deterministic templates that reference ONLY real places from the
 * hub row (`hubs.places`) — nothing is invented, no LLM spend.
 */

const VOTER_CAP = 5000;
const SESSION_PART = '#';

function decodeVote(entry: string, sessionId: string): number | null {
  if (!entry.startsWith(sessionId + SESSION_PART)) return null;
  const idx = Number(entry.slice(sessionId.length + SESSION_PART.length));
  return Number.isInteger(idx) && idx >= 0 ? idx : null;
}

function winnerOf(options: { text: string; votes: number }[]): number {
  let best = 0;
  for (let i = 1; i < options.length; i++) if (options[i].votes > options[best].votes) best = i;
  return best;
}

/** Current poll for a hub (latest created). `myVote` = the caller's option index or null. */
export const activePoll = query({
  args: { hubSlug: v.string(), sessionId: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const slug = args.hubSlug.trim().slice(0, 48);
    if (!slug) return null;
    const poll = await ctx.db
      .query('geoPolls')
      .withIndex('hub', (q) => q.eq('hubSlug', slug))
      .order('desc')
      .first();
    if (!poll) return null;
    const sid = (args.sessionId ?? '').trim().slice(0, 64);
    let myVote: number | null = null;
    if (sid) for (const entry of poll.voters) {
      const v = decodeVote(entry, sid);
      if (v !== null) { myVote = v; break; }
    }
    return {
      _id: poll._id,
      hubSlug: poll.hubSlug,
      question: poll.question,
      options: poll.options,
      activeUntil: poll.activeUntil,
      winningIdx: poll.winningIdx,
      myVote,
    };
  },
});

/** Public vote — token-free, exactly 1 vote per session per poll. */
export const votePoll = mutation({
  args: { pollId: v.id('geoPolls'), optionIdx: v.number(), sessionId: v.string() },
  handler: async (ctx, args) => {
    const poll = await ctx.db.get(args.pollId);
    if (!poll) return { ok: false, error: 'unknown poll' };
    const now = Date.now();
    if (now >= poll.activeUntil) return { ok: false, error: 'This poll has closed.' };
    const oi = Math.round(args.optionIdx);
    if (oi < 0 || oi >= poll.options.length) return { ok: false, error: 'unknown option' };
    const sid = args.sessionId.trim().slice(0, 64);
    if (!sid) return { ok: false, error: 'missing session' };
    if (poll.voters.some((entry) => decodeVote(entry, sid) !== null)) {
      return { ok: true, alreadyVoted: true };
    }
    if (poll.voters.length >= VOTER_CAP) return { ok: false, error: 'poll is full' };
    const options = poll.options.map((o, i) => (i === oi ? { ...o, votes: o.votes + 1 } : o));
    await ctx.db.patch(poll._id, { options, voters: [...poll.voters, `${sid}${SESSION_PART}${oi}`] });
    return { ok: true };
  },
});

/** Admin-gated seed (Control Room / operator). Reuses the ADMIN_TOKEN pattern. */
export const adminSeedPoll = mutation({
  args: {
    token: v.string(),
    hubSlug: v.string(),
    question: v.string(),
    options: v.array(v.string()),
    nudgeIdx: v.optional(v.number()),
    hours: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    const slug = args.hubSlug.trim().slice(0, 48);
    const hub = await ctx.db.query('hubs').withIndex('slug', (q) => q.eq('slug', slug)).unique();
    if (!hub) throw new Error('Unknown hub');
    const question = args.question.trim().slice(0, 160);
    const options = args.options.map((o) => ({ text: o.trim().slice(0, 80), votes: 0 }));
    if (!question || options.length < 2 || options.length > 6) {
      throw new Error('Poll needs a question and 2–6 options');
    }
    await ctx.db.insert('geoPolls', {
      hubSlug: slug,
      question,
      options,
      voters: [],
      nudgeIdx: typeof args.nudgeIdx === 'number' ? Math.max(0, Math.round(args.nudgeIdx)) : undefined,
      nudgePrompt: undefined,
      nudgeApplied: false,
      activeUntil: Date.now() + Math.min(72, Math.max(1, args.hours ?? 24)) * 3_600_000,
      winningIdx: null,
      createdAt: Date.now(),
    });
    return { ok: true };
  },
});

/** Polls whose window ended but that have no declared winner yet. */
export const dueClose = internalMutation({
  args: {},
  handler: async (
    ctx,
   ): Promise<{ pollId: Id<'geoPolls'>; nudgeIdx: number | null; winningText: string }[]> => {
    const now = Date.now();
    const due = await ctx.db
      .query('geoPolls')
      .withIndex('open', (q) => q.lt('activeUntil', now))
      .take(20);
    const pending: { pollId: Id<'geoPolls'>; nudgeIdx: number | null; winningText: string }[] = [];
    for (const poll of due) {
      if (poll.winningIdx !== null) continue;
      pending.push({ pollId: poll._id, nudgeIdx: poll.nudgeIdx ?? null, winningText: poll.options[winnerOf(poll.options)]?.text ?? '' });
    }
    return pending;
  },
});

/** Cron tick: declare winners on expired polls; apply winner-as-nudge where asked. */
export const closeExpiredPolls = internalAction({
  args: {},
  handler: async (
    ctx,
  ): Promise<{ ok: boolean; closed: number; nudged: number }> => {
    const pending = await ctx.runMutation(internal.geo.polls.dueClose, {});
    let nudged = 0;
    for (const item of pending) {
      const poll = await ctx.runQuery(internal.geo.polls.byId, { pollId: item.pollId });
      if (!poll) continue;
      const hub = await ctx.runQuery(internal.geo.polls.hubNameFor, { slug: poll.hubSlug });
      await ctx.runMutation(internal.geo.polls.markWinner, {
        pollId: poll._id,
        winningIdx: winnerOf(poll.options),
      });
      if (
        typeof poll.nudgeIdx === 'number' &&
        !poll.nudgeApplied &&
        poll.nudgePrompt
      ) {
        const agent = await ctx.runQuery(internal.geo.polls.residentExists, {
          hubSlug: poll.hubSlug,
          idx: poll.nudgeIdx,
        });
        if (agent) {
          await ctx.runMutation(internal.geo.life.recordNudge, {
            hubSlug: poll.hubSlug,
            idx: poll.nudgeIdx,
            prompt: poll.nudgePrompt.replace('{WINNER}', poll.options[winnerOf(poll.options)]?.text ?? ''),
          });
          await ctx.runAction(internal.geo.life.pulseResidents, {
            targets: [{ hubSlug: poll.hubSlug, idx: poll.nudgeIdx }],
          });
          await ctx.runMutation(internal.geo.polls.markNudged, { pollId: poll._id });
          nudged++;
        }
      }
      void hub;
    }
    return { ok: true, closed: pending.length, nudged };
  },
});

export const byId = internalQuery({
  args: { pollId: v.id('geoPolls') },
  handler: async (ctx, args) => {
    return await ctx.db.get(args.pollId);
  },
});

export const hubNameFor = internalQuery({
  args: { slug: v.string() },
  handler: async (ctx, args) => {
    const hub = await ctx.db.query('hubs').withIndex('slug', (q) => q.eq('slug', args.slug)).unique();
    return hub ? { name: hub.displayName || hub.name, city: hub.city } : null;
  },
});

export const residentExists = internalQuery({
  args: { hubSlug: v.string(), idx: v.number() },
  handler: async (ctx, args) => {
    const agent = await ctx.db
      .query('townsfolk')
      .withIndex('hubIdx', (q) => q.eq('hubSlug', args.hubSlug).eq('idx', args.idx))
      .unique();
    return agent ? { name: agent.name } : null;
  },
});

export const markWinner = internalMutation({
  args: { pollId: v.id('geoPolls'), winningIdx: v.number() },
  handler: async (ctx, args) => {
    const poll = await ctx.db.get(args.pollId);
    if (!poll || poll.winningIdx !== null) return;
    await ctx.db.patch(poll._id, { winningIdx: args.winningIdx });
  },
});

export const markNudged = internalMutation({
  args: { pollId: v.id('geoPolls') },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.pollId, { nudgeApplied: true });
  },
});

// --- Deterministic daily auto-seed: 1 fun poll per hub, from real places ---

const TEMPLATES: ((places: string[]) => { question: string; options: string[] } | null)[] = [
  (p) => p.length < 2 ? null : {
    question: `Which one deserves the weekend crowd in ${'{CITY}'}: ${p[0]} or ${p[1]}?`,
    options: [p[0], p[1]],
  },
  (p) => p.length < 2 ? null : {
    question: `A visiting cousin has one afternoon in ${'{CITY}'} — send them to ${p[0]} or ${p[1]}?`,
    options: [p[0], p[1]],
  },
  (p) => p.length < 1 ? null : {
    question: `Should ${p[0]} stay open an hour later on Fridays?`,
    options: ['Yes, one more hour', 'No, keep the hours'],
  },
  (p) => p.length < 2 ? null : {
    question: `Better way to spend a Saturday morning in ${'{CITY}'}: coffee at ${p[0]} or browsing ${p[1]}?`,
    options: [`Coffee at ${p[0]}`, `Browsing ${p[1]}`],
  },
  (p) => p.length < 2 ? null : {
    question: `The block is painting a mural — should it go near ${p[0]} or ${p[1]}?`,
    options: [`Near ${p[0]}`, `Near ${p[1]}`],
  },
];

const KIND_PREF = ['market', 'cafe', 'bakery', 'restaurant', 'bar', 'park', 'bookstore', 'library', 'gym'];

export const seedDailyPolls = internalAction({
  args: {},
  handler: async (ctx) => {
    const hubs = await ctx.runQuery(internal.geo.polls.allHubs, {});
    const now = Date.now();
    const day = Math.floor((now - 1762056000000) / 86_400_000); // TOWN_EPOCH Mon 2026-11-02
    let seeded = 0;
    for (const hub of hubs) {
      const open = await ctx.runQuery(internal.geo.polls.hasOpenPoll, { slug: hub.slug });
      if (open) continue;
      // Deterministic per hub-day: rotate template + pick 2 real places by kind.
      const tIdx = (day + hub.order) % TEMPLATES.length;
      const ranked = [...hub.places]
        .filter((p) => KIND_PREF.includes(p.kind))
        .sort((a, b) => a.name.localeCompare(b.name));
      if (ranked.length < 2) continue;
      const a = ranked[(day * 3 + hub.order * 7) % ranked.length];
      const b = ranked[(day * 5 + hub.order * 11 + 1) % ranked.length];
      if (!a || !b || a.name === b.name) continue;
      const tpl = TEMPLATES[tIdx]([a.name, b.name]);
      if (!tpl) continue;
      await ctx.runMutation(internal.geo.polls.insertPoll, {
        hubSlug: hub.slug,
        question: tpl.question.replaceAll('{CITY}', hub.city),
        options: tpl.options,
      });
      seeded++;
    }
    return { ok: true, seeded };
  },
});

export const allHubs = internalQuery({
  args: {},
  handler: async (ctx) => {
    return await ctx.db.query('hubs').collect();
  },
});

export const hasOpenPoll = internalQuery({
  args: { slug: v.string() },
  handler: async (ctx, args) => {
    const latest = await ctx.db
      .query('geoPolls')
      .withIndex('hub', (q) => q.eq('hubSlug', args.slug))
      .order('desc')
      .first();
    return Boolean(latest && latest.activeUntil > Date.now());
  },
});

export const insertPoll = internalMutation({
  args: { hubSlug: v.string(), question: v.string(), options: v.array(v.string()) },
  handler: async (ctx, args) => {
    await ctx.db.insert('geoPolls', {
      hubSlug: args.hubSlug,
      question: args.question.trim().slice(0, 160),
      options: args.options.map((o) => ({ text: o.trim().slice(0, 80), votes: 0 })),
      voters: [],
      nudgeIdx: undefined,
      nudgePrompt: undefined,
      nudgeApplied: false,
      activeUntil: Date.now() + 24 * 3_600_000,
      winningIdx: null,
      createdAt: Date.now(),
    });
  },
});
