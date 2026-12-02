import { v } from 'convex/values';
import { internal } from '../_generated/api';
import { internalAction, internalMutation, internalQuery, mutation, query } from '../_generated/server';
import { chat, llmConfigured, parseJsonBlock } from './llm';
import { stripUnknownSentences, unknownNameTokens } from './names';
import { dayOf } from './geometry';
import { townMinuteToEasternTime } from './locationHistoryLogic';
import { easternMinute } from './sim';

/**
 * C1 — Episode titles per channel-day ("S1·E3 — The Bake Sale Standoff").
 * Generated lazily on first watch of a channel-day + hourly sweep of watched
 * channels. Titles derive ONLY from that day's real rows (chats, feed posts,
 * town events); invented resident names are stripped/rejected. One row per
 * (hubSlug, idx, day) — never regenerated.
 */

/* ------------------------------------------------------------------ */
/* C1 — episodes                                                       */
/* ------------------------------------------------------------------ */

/** Deterministic template fallback used whenever the LLM is busy/fails. */
function fallbackTitle(townName: string, role: string, idx: number, day: number): string {
  const r = (role ?? '').toLowerCase();
  const flavors = r.includes('bar') || r.includes('server') || r.includes('chef') || r.includes('night')
    ? ['Late Night in {town}', 'The Busy Hour', 'Last Call Stories']
    : r.includes('office') || r.includes('law') || r.includes('agent') || r.includes('clerk') || r.includes('manager')
      ? ['Deadline Day in {town}', 'Paperwork & Small Talk', 'The Nine-to-Five Episode']
      : r.includes('bak') || r.includes('coffee') || r.includes('barista') || r.includes('market')
        ? ['First Light Over {town}', 'The Morning Shift', 'Open Before Sunrise']
        : ['Around {town} on Foot', 'Small Town, Big Day', 'Getting to Know {town}'];
  const generic = ['A Day in {town}', 'Life Goes On in {town}', 'Just Another Day in {town}', 'The {town} Daily'];
  const list = flavors.length ? flavors : generic;
  const pick = list[((idx * 31 + day * 17) % list.length + list.length) % list.length];
  return pick.replace('{town}', townName);
}

type DaySource = {
  role: string;
  chats: { names: string[]; placeName: string; simMinute: number; transcript: { speaker: string; text: string }[] }[];
  posts: { authorName: string; text: string; placeName: string }[];
  events: { title: string; description: string; placeName?: string }[];
};

/** Pure-ish assembly of a channel-day's REAL material for title composition. */
export const episodeSource = internalQuery({
  args: { hubSlug: v.string(), idx: v.number(), day: v.number() },
  handler: async (ctx, args): Promise<DaySource | null> => {
    const agent = await ctx.db
      .query('townsfolk')
      .withIndex('hubIdx', (q) => q.eq('hubSlug', args.hubSlug).eq('idx', args.idx))
      .unique();
    if (!agent) return null;

    const start = args.day * 1440;
    const end = (args.day + 1) * 1440;
    const startMs = townMinuteToEasternTime(args.day, 0).epochMs;
    const endMs = townMinuteToEasternTime(args.day + 1, 0).epochMs;

    const chatRows = await ctx.db
      .query('geoChats')
      .withIndex('hub', (q) => q.eq('hubSlug', args.hubSlug))
      .order('desc')
      .take(30);
    const chats = chatRows
      .filter((c) => c.simMinute >= start && c.simMinute < end && c.agentKeys.includes(`${args.hubSlug}:${args.idx}`))
      .slice(0, 6)
      .map((c) => ({ names: c.names, placeName: c.placeName, simMinute: c.simMinute, transcript: c.transcript.slice(0, 4) }));

    const postRows = await ctx.db
      .query('feedPosts')
      .withIndex('resident', (q) => q.eq('hubSlug', args.hubSlug).eq('idx', args.idx))
      .order('desc')
      .take(30);
    const posts = postRows
      .filter((p) => p.simMinute >= start && p.simMinute < end)
      .slice(0, 6)
      .map((p) => ({ authorName: p.authorName, text: p.text, placeName: p.placeName }));

    const eventRows = await ctx.db
      .query('townEvents')
      .withIndex('hub', (q) => q.eq('hubSlug', args.hubSlug))
      .order('desc')
      .take(6);
    const events = eventRows
      .filter((e) => e.createdAt >= startMs && e.createdAt < endMs)
      .slice(0, 3)
      .map((e) => ({ title: e.title, description: e.description, placeName: e.placeName }));

    return { role: agent.role, chats, posts, events };
  },
});

export const ensureEpisode = internalAction({
  args: { hubSlug: v.string(), idx: v.number(), day: v.number() },
  handler: async (ctx, args): Promise<{ ok: boolean; created?: boolean; reason?: string }> => {
    const src: DaySource | null = await ctx.runQuery(internal.geo.showbiz.episodeSource, args);
    if (!src) return { ok: false, reason: 'resident not found' };

    const hub: { name: string; city: string; state: string; places: { name: string }[] } | null =
      await ctx.runQuery(internal.geo.showbiz.hubLite, { hubSlug: args.hubSlug });
    if (!hub) return { ok: false, reason: 'hub not found' };

    const people: { name: string }[] = await ctx.runQuery(internal.geo.showbiz.hubPeople, {
      hubSlug: args.hubSlug,
    });

    let title = '';
    let subtitle: string | undefined;

    const lines: string[] = [];
    for (const c of src.chats) {
      const snip = c.transcript.map((t) => `${t.speaker}: ${t.text}`).join(' / ').slice(0, 220);
      if (snip) lines.push(`Conversation at ${c.placeName}: ${snip}`);
    }
    for (const p of src.posts) lines.push(`${p.authorName} posted at ${p.placeName}: "${p.text}"`);
    for (const e of src.events) lines.push(`Town event: ${e.title} — ${e.description}`);

    if (lines.length > 0 && llmConfigured('fast')) {
      const knownNames = people.map((p) => p.name);
      const system = [
        `You are the TV director for AI Town Carolinas.`,
        `Write the episode title for "${hub.name}" channel S1·E${args.day} based ONLY on the real happenings below.`,
        `Return ONLY JSON: {"title":"<2-8 word title>","subtitle":"<optional one-line subtitle>"}`,
        `Rules: never invent people or place names — you may only use names/places that appear in the material; if nothing notable happened, write a slice-of-life title like "A Quiet Day in ${hub.name}". No markdown, no quotes around the JSON.`,
      ].join('\n');
      try {
        const { text } = await chat(
          [
            { role: 'system', content: system },
            { role: 'user', content: lines.join('\n').slice(0, 1400) },
          ],
          110,
          0.85,
          'fast',
          'batch',
          { ctx, operation: 'episode_title' },
        );
        const parsed = parseJsonBlock<{ title?: string; subtitle?: string }>(text);
        const candidate = (parsed?.title ?? '').replace(/^["“]|["”]$/g, '').trim();
        if (candidate && candidate.length >= 6 && candidate.length <= 80) {
          const clean = stripUnknownSentences(candidate, {
            people: knownNames,
            places: hub.places.map((p) => p.name),
            labels: [hub.name, hub.city, hub.state],
          });
          if (clean) title = clean.replace(/[.!?]+$/, '');
          const sub = (parsed?.subtitle ?? '').trim();
          if (sub && sub.length >= 6 && sub.length <= 120 && !unknownNameTokens(sub, {
            people: knownNames,
            places: hub.places.map((p) => p.name),
            labels: [hub.name, hub.city, hub.state],
          }).length) {
            subtitle = sub;
          }
        }
      } catch {
        /* fall through to template */
      }
    }

    if (!title) title = fallbackTitle(hub.name, src.role, args.idx, args.day);

    const created = await ctx.runMutation(internal.geo.showbiz.saveEpisode, {
      hubSlug: args.hubSlug,
      idx: args.idx,
      day: args.day,
      title: title.slice(0, 90),
      subtitle: subtitle?.slice(0, 140),
    });
    return { ok: true, created };
  },
});

export const hubLite = internalQuery({
  args: { hubSlug: v.string() },
  handler: async (ctx, args) => {
    return await ctx.db.query('hubs').withIndex('slug', (q) => q.eq('slug', args.hubSlug)).unique();
  },
});

export const hubPeople = internalQuery({
  args: { hubSlug: v.string() },
  handler: async (ctx, args) => {
    const rows = await ctx.db
      .query('townsfolk')
      .withIndex('hub', (q) => q.eq('hubSlug', args.hubSlug))
      .collect();
    return rows.map((r) => ({ name: r.name }));
  },
});

/** Idempotent insert — existence check makes episodes STABLE per channel-day. */
export const saveEpisode = internalMutation({
  args: {
    hubSlug: v.string(),
    idx: v.number(),
    day: v.number(),
    title: v.string(),
    subtitle: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query('geoEpisodes')
      .withIndex('episode', (q) => q.eq('hubSlug', args.hubSlug).eq('idx', args.idx).eq('day', args.day))
      .unique();
    if (existing) return false;
    await ctx.db.insert('geoEpisodes', {
      hubSlug: args.hubSlug,
      idx: args.idx,
      day: args.day,
      title: args.title,
      subtitle: args.subtitle,
      createdAt: Date.now(),
    });
    return true;
  },
});

/** Hourly sweep: find currently-watched channels missing today's episode (cap 2/tick). */
export const sweepEpisodes = internalAction({
  args: {},
  handler: async (ctx): Promise<{ scheduled: number }> => {
    const missing: { hubSlug: string; idx: number; day: number }[] = await ctx.runQuery(
      internal.geo.showbiz.missingEpisodesForWatched,
      {},
    );
    for (const m of missing.slice(0, 2)) {
      await ctx.runAction(internal.geo.showbiz.ensureEpisode, m);
    }
    return { scheduled: Math.min(2, missing.length) };
  },
});

export const missingEpisodesForWatched = internalQuery({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const simMin = easternMinute(now);
    const day = dayOf(simMin);
    const watched = await ctx.db
      .query('residentState')
      .withIndex('watched', (q) => q.gt('watchedUntil', now))
      .take(20);
    const out: { hubSlug: string; idx: number; day: number }[] = [];
    for (const w of watched) {
      const ep = await ctx.db
        .query('geoEpisodes')
        .withIndex('episode', (q) => q.eq('hubSlug', w.hubSlug).eq('idx', w.idx).eq('day', day))
        .unique();
      if (!ep) out.push({ hubSlug: w.hubSlug, idx: w.idx, day });
      if (out.length >= 8) break;
    }
    return out;
  },
});

/* ------------------------------------------------------------------ */
/* D1 — viewer comments & reactions                                    */
/* ------------------------------------------------------------------ */

const REACTIONS = ['😂', '❤️', '😮', '👍', '🔥'] as const;

const BLOCKED_WORDS = [
  'fuck', 'shit', 'bitch', 'asshole', 'cunt', 'dick', 'bastard', 'slut', 'whore',
  'nigger', 'faggot', 'retard', 'kys', 'kill yourself',
];

const SPAM_PATTERNS = [
  /(.)\1{9,}/, // ffffffffff
  /https?:\/\/\S+\.(?:xyz|top|click|loan|win|bet|casino)\b/i,
  /\b(?:free\s+(?:crypto|bitcoin|gift\s*card)|buy\s+followers|casino|porn|onlyfans)\b/i,
];

function cleanText(raw: string): string | null {
  const text = raw.trim().slice(0, 240);
  if (text.length < 1) return null;
  const low = text.toLowerCase();
  if (BLOCKED_WORDS.some((w) => low.includes(w))) return null;
  if (SPAM_PATTERNS.some((re) => re.test(text))) return null;
  if (/(?:\b\w+\b\s*){35,}/.test(text)) return null; // 35+ words = probable spam
  return text;
}

const ADJ = ['Curious', 'Sleepy', 'Brave', 'Sunny', 'Quiet', 'Witty', 'Lucky', 'Cozy', 'Zesty', 'Noble', 'Swift', 'Fuzzy', 'Polite', 'Rowdy', 'Gentle', 'Crisp', 'Mellow', 'Spunky'];
const NOUN = ['Otter', 'Heron', 'Maple', 'Biscuit', 'Comet', 'Walnut', 'Cicada', 'Pelican', 'Barley', 'Tangerine', 'Sparrow', 'Peach', 'Badger', 'Juniper', 'Cricket', 'Copper', 'Wren', 'Gumbo'];

function randomHandle(): string {
  const a = ADJ[Math.floor(Math.random() * ADJ.length)];
  const n = NOUN[Math.floor(Math.random() * NOUN.length)];
  return `${a} ${n}`;
}

/**
 * D1 — public mutation (NO admin token). Rate-limited 1 post / 10s per session,
 * 240 chars, small profanity/spam filter. Server assigns the adjective-noun
 * alias when the client has none. Opt-in sim influence: on an actively-watched
 * channel, ≤20% chance the resident gets a kind:'human' memory (≤1 / 10 min).
 */
export const postViewerChat = mutation({
  args: {
    channelNumber: v.number(),
    sessionId: v.string(),
    handle: v.optional(v.string()),
    text: v.optional(v.string()),
    reaction: v.optional(v.string()),
    partyCode: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const ch = Math.max(1, Math.min(1620, Math.round(args.channelNumber)));
    const sessionId = args.sessionId.trim().slice(0, 64);
    if (!sessionId) return { ok: false, error: 'missing session' };

    const now = Date.now();

    // Rate limit: 1 post per 10s per session (bounded index scan on their last post).
    const last = await ctx.db
      .query('geoViewerChat')
      .withIndex('session', (q) => q.eq('sessionId', sessionId))
      .order('desc')
      .take(1);
    if (last[0] && now - last[0].createdAt < 10_000) {
      return { ok: false, error: 'slow down', retryInMs: 10_000 - (now - last[0].createdAt) };
    }

    const agent = await ctx.db
      .query('townsfolk')
      .withIndex('channel', (q) => q.eq('channelNumber', ch))
      .unique();
    if (!agent) return { ok: false, error: 'unknown channel' };

    const handle = (args.handle ?? '').trim().slice(0, 24) || randomHandle();
    const reaction = args.reaction && (REACTIONS as readonly string[]).includes(args.reaction) ? args.reaction : undefined;

    let text = cleanText(args.text ?? '');
    if (reaction && !text) text = `${reaction} reacted to ${agent.name.split(' ')[0]}'s last words`;
    if (!text) return { ok: false, error: 'empty or blocked' };

    await ctx.db.insert('geoViewerChat', {
      channelNumber: ch,
      hubSlug: agent.hubSlug,
      sessionId,
      handle,
      text,
      reaction,
      partyCode: (args.partyCode ?? '').trim().slice(0, 16) || undefined,
      createdAt: now,
    });

    // Opt-in sim influence — only on actively watched channels, ≤20% of posts,
    // and at most one 'human' memory per resident per 10 minutes.
    const st = await ctx.db
      .query('residentState')
      .withIndex('hubIdx', (q) => q.eq('hubSlug', agent.hubSlug).eq('idx', agent.idx))
      .unique();
    if (st && (st.watchedUntil ?? 0) > now && Math.random() < 0.2) {
      const recentHuman = await ctx.db
        .query('geoMemories')
        .withIndex('resident', (q) => q.eq('hubSlug', agent.hubSlug).eq('idx', agent.idx))
        .order('desc')
        .take(6);
      const hadRecent = recentHuman.some(
        (m) => m.kind === 'human' && now - m.createdAt < 10 * 60_000,
      );
      if (!hadRecent) {
        await ctx.db.insert('geoMemories', {
          hubSlug: agent.hubSlug,
          idx: agent.idx,
          kind: 'human',
          text: `The crowd watching me ${reaction ? `reacted ${reaction}` : `commented: "${text.slice(0, 60)}"`} — they really are following my day.`,
          importance: 4,
          withName: 'Viewer',
          placeName: st.lastPlaceName,
          simMinute: easternMinute(now),
          createdAt: now,
        });
      }
    }

    return { ok: true, handle };
  },
});

/** D1 — last 30 viewer comments for a channel. */
export const viewerChat = query({
  args: { channelNumber: v.number() },
  handler: async (ctx, args) => {
    const rows = await ctx.db
      .query('geoViewerChat')
      .withIndex('channel', (q) => q.eq('channelNumber', args.channelNumber))
      .order('desc')
      .take(30);
    return rows.reverse();
  },
});
