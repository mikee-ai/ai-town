import { v } from 'convex/values';
import { action, internalMutation, internalQuery, query } from '../_generated/server';
import { internal } from '../_generated/api';
import { chat, llmConfigured } from './llm';

/**
 * C4 — Season recaps.
 *
 * One LLM-composed "last 7 days in {town}" recap per hub per week, cached in the
 * low-churn `townEvents` table as kind:'recap' rows (no schema change needed).
 * Generation is lazy (viewer opens the Recaps panel) and rate-gated: a hub only
 * regenerates when its previous recap is older than RECAP_FRESH_MS. Every name
 * in the composed text is validated against the real `townsfolk` roster —
 * anything the model invents falls back to a deterministic template built only
 * from real rows. LLM calls use the fast tier with batch priority.
 */

const RECAP_KIND = 'recap';
const RECAP_FRESH_MS = 7 * 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

type RecapRow = {
  hubSlug: string;
  hubName: string;
  title: string;
  description: string;
  createdAt: number;
};

const GENERIC_WORDS = new Set([
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
  'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september',
  'october', 'november', 'december',
  'carolinas', 'carolina', 'north', 'south', 'town', 'season', 'recap', 'episode', 'live',
  'harbor', 'river', 'park', 'library', 'bakery', 'market', 'school', 'church', 'museum',
  'cafe', 'coffee', 'beach', 'greenway', 'main', 'street', 'diner', 'grill', 'station',
]);

/** Latest fresh (≤ 7 days) recap per hub — one bounded scan of the small townEvents table. */
export const latest = query({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const rows = await ctx.db.query('townEvents').withIndex('recent').order('desc').take(120);
    const byHub = new Map<string, { hubSlug: string; hubName: string; title: string; description: string; createdAt: number }>();
    for (const r of rows) {
      if (r.kind !== RECAP_KIND) continue;
      if (now - r.createdAt > RECAP_FRESH_MS) continue;
      if (!byHub.has(r.hubSlug)) {
        byHub.set(r.hubSlug, {
          hubSlug: r.hubSlug,
          hubName: r.hubName,
          title: r.title,
          description: r.description,
          createdAt: r.createdAt,
        });
      }
    }
    return [...byHub.values()];
  },
});

export const hubDoc = internalQuery({
  args: { slug: v.string() },
  handler: async (ctx, args) => {
    return await ctx.db
      .query('hubs')
      .withIndex('slug', (q) => q.eq('slug', args.slug))
      .unique();
  },
});

export const freshRecap = internalQuery({
  args: { slug: v.string() },
  handler: async (ctx, args) => {
    const rows = await ctx.db
      .query('townEvents')
      .withIndex('hub', (q) => q.eq('hubSlug', args.slug))
      .order('desc')
      .take(12);
    const now = Date.now();
    return (
      rows.find((r) => r.kind === RECAP_KIND && now - r.createdAt <= RECAP_FRESH_MS) ?? null
    );
  },
});

/** One week of real, citable material for a hub: events, overheard chats, pulse posts. */
type WeekMaterial = {
  hubName: string;
  hubSlug: string;
  state: string;
  roster: string[];
  placeNames: string[];
  events: string[];
  chatLines: string[];
  postLines: string[];
};

export const weekMaterial = internalQuery({
  args: { slug: v.string() },
  handler: async (ctx, args) => {
    const hub = await ctx.db
      .query('hubs')
      .withIndex('slug', (q) => q.eq('slug', args.slug))
      .unique();
    if (!hub) return null;
    const now = Date.now();
    const cutoff = now - WEEK_MS;

    const residents = await ctx.db
      .query('townsfolk')
      .withIndex('hub', (q) => q.eq('hubSlug', args.slug))
      .collect();
    const roster = residents.map((r) => r.name);

    const eventsRaw = await ctx.db
      .query('townEvents')
      .withIndex('hub', (q) => q.eq('hubSlug', args.slug))
      .order('desc')
      .take(10);
    const events = eventsRaw
      .filter((e) => e.kind !== RECAP_KIND && e.createdAt >= cutoff)
      .slice(0, 6)
      .map((e) => `${e.title}: ${e.description}`.slice(0, 150));

    const chatsRaw = await ctx.db
      .query('geoChats')
      .withIndex('hub', (q) => q.eq('hubSlug', args.slug))
      .order('desc')
      .take(50);
    const chatLines: string[] = [];
    for (const c of chatsRaw) {
      if (c.status !== 'done' || c.createdAt < cutoff) continue;
      for (const line of c.transcript.slice(0, 2)) {
        chatLines.push(`${line.speaker}: "${line.text.slice(0, 160)}" (${c.placeName})`);
        if (chatLines.length >= 14) break;
      }
      if (chatLines.length >= 14) break;
    }

    const postsRaw = await ctx.db
      .query('feedPosts')
      .withIndex('hub', (q) => q.eq('hubSlug', args.slug))
      .order('desc')
      .take(40);
    const postLines = postsRaw
      .filter((p) => p.kind !== 'sms' && p.createdAt >= cutoff)
      .slice(0, 10)
      .map((p) => `${p.authorName} (${p.kind}): "${p.text.slice(0, 140)}"`);

    return {
      hubName: hub.name,
      hubSlug: hub.slug,
      state: hub.state,
      roster: residents.map((r) => r.name),
      placeNames: hub.places.map((p) => p.name),
      events,
      chatLines,
      postLines,
    } as WeekMaterial;
  },
});

/** Replace any previous recap rows for this hub and insert the fresh one. */
export const insertRecap = internalMutation({
  args: { slug: v.string(), hubName: v.string(), title: v.string(), description: v.string() },
  handler: async (ctx, args) => {
    const now = Date.now();
    const existing = await ctx.db
      .query('townEvents')
      .withIndex('hub', (q) => q.eq('hubSlug', args.slug))
      .order('desc')
      .take(12);
    for (const r of existing) {
      if (r.kind === RECAP_KIND && now - r.createdAt <= RECAP_FRESH_MS) {
        return {
          hubSlug: args.slug,
          hubName: args.hubName,
          title: r.title,
          description: r.description,
          createdAt: r.createdAt,
        };
      }
    }
    for (const r of existing) {
      if (r.kind === RECAP_KIND) await ctx.db.delete(r._id);
    }
    await ctx.db.insert('townEvents', {
      hubSlug: args.slug,
      hubName: args.hubName,
      title: args.title,
      description: args.description,
      kind: RECAP_KIND,
      activeUntil: now + RECAP_FRESH_MS,
      createdAt: now,
    });
    return {
      hubSlug: args.slug,
      hubName: args.hubName,
      title: args.title,
      description: args.description,
      createdAt: now,
    };
  },
});

/**
 * Lazily generate (or return cached) this hub's weekly recap.
 * Cost-capped: ≤ 1 LLM call per hub per week; deterministic template fallback.
 */
export const ensure = action({
  args: { slug: v.string() },
  handler: async (ctx, args): Promise<RecapRow | null> => {
    const cached: RecapRow | null = await ctx.runQuery(internal.geo.recaps.freshRecap, { slug: args.slug });
    if (cached) {
      return {
        hubSlug: cached.hubSlug,
        hubName: cached.hubName,
        title: cached.title,
        description: cached.description,
        createdAt: cached.createdAt,
      } as RecapRow;
    }

    const mat: WeekMaterial | null = await ctx.runQuery(internal.geo.recaps.weekMaterial, { slug: args.slug });
    if (!mat) return null;
    if (mat.events.length + mat.chatLines.length + mat.postLines.length < 2) {
      return null; // Not enough real material yet — never fabricate a recap from nothing.
    }

    const title = `Season Recap · Last 7 days in ${mat.hubName}`;
    let description = '';

    const rosterSet = new Set(mat.roster.map((n) => n.toLowerCase()));
    const placeWords = new Set(
      mat.placeNames.flatMap((p) => p.split(/\s+/).map((w) => w.toLowerCase())),
    );
    const hubWords = new Set(mat.hubName.split(/\s+/).map((w) => w.toLowerCase()));
    const allowed = new Set([...rosterSet, ...placeWords, ...hubWords, ...GENERIC_WORDS]);

    const unknownProperNoun = (text: string): boolean => {
      for (const m of text.matchAll(/@([A-Za-z][A-Za-z'’-]*(?:\s[A-Za-z'’-]+)?)/g)) {
        if (!rosterSet.has(m[1].toLowerCase())) return true;
      }
      const stripped = text.replace(/@[A-Za-z][A-Za-z'’-]*/g, '');
      const sentences = stripped.split(/(?<=[.!?])\s+/);
      for (let si = 0; si < sentences.length; si++) {
        const words = sentences[si].split(/\s+/);
        for (let wi = 0; wi < words.length; wi++) {
          const w = words[wi].replace(/[^A-Za-z'’-]/g, '');
          if (w.length < 4 || !/^[A-Z]/.test(w)) continue;
          if (si === 0 && wi === 0) continue; // sentence-initial word may be capitalized prose
          if (!allowed.has(w.toLowerCase())) return true;
        }
      }
      return false;
    };

    const template = (): string => {
      const picks: string[] = [];
      if (mat.events.length) picks.push(mat.events[0].replace(/:.*$/, ''));
      const chat = mat.chatLines[0] ?? null;
      const post = mat.postLines[0] ?? null;
      const bits: string[] = [];
      if (picks.length) bits.push(`${mat.events[0].split(':')[0]} kept the week busy`);
      if (chat) bits.push(`at ${chat.match(/\((.*)\)/)?.[1] ?? 'a favorite spot'}, ${chat.split(':')[0]} was overheard: ${chat.split(':').slice(1).join(':').trim().slice(0, 110)}`);
      if (post) bits.push(`${post.split(' (')[0]} ${post.match(/\((.*?)\)/)?.[1] === 'diary' ? 'kept a diary line' : 'posted'}: ${post.split(':').slice(1).join(':').trim().replace(/^"|"$/g, '').slice(0, 110)}`);
      bits.push(`Over the week: ${mat.chatLines.length} overheard lines, ${mat.postLines.length} posts, and one town that never stops talking.`);
      return `${mat.hubName} recap — ${bits.join('. ').replace(/\.+/g, '.')}.`.slice(0, 480);
    };

    if (llmConfigured('fast')) {
      try {
        const messages = [
          {
            role: 'system' as const,
            content:
              'You are the showrunner of AI Town · Carolinas, a Truman-Show-style TV network where real simulated residents of a small Carolinas town are watched on live TV. Write the WEEKLY RECAP card for one town: warm, specific, television-voiced. HARD RULES: at most 5 sentences; mention at most 4 residents; write EVERY resident name prefixed with @ (e.g. @Hannah Fields); use ONLY names that appear in the provided roster — never invent residents, places or events; only reference the provided events, chat lines and posts; no lists, no headings, plain prose only.',
          },
          {
            role: 'user' as const,
            content: [
              `TOWN: ${mat.hubName}, ${mat.state}`,
              `THIS WEEK'S REAL EVENTS:`,
              ...(mat.events.length ? mat.events : ['(none recorded)']),
              `OVERHEARD CHAT LINES:`,
              ...(mat.chatLines.length ? mat.chatLines.slice(0, 12) : ['(none recorded)']),
              `RESIDENT POSTS:`,
              ...(mat.postLines.length ? mat.postLines.slice(0, 8) : ['(none recorded)']),
              `ROSTER (only these residents exist):`,
              mat.roster.slice(0, 40).join(', '),
            ].join('\n'),
          },
        ];
        const res = await chat(messages, 320, 0.7, 'fast', 'batch', {
          ctx,
          operation: 'recap',
        });
        const clean = res.text.replace(/\*\*/g, '').replace(/\n+/g, ' ').trim();
        if (clean.length >= 60 && clean.length <= 600 && !unknownProperNoun(clean)) {
          description = clean.slice(0, 500);
        }
      } catch {
        // LLM busy/unavailable — fall through to the deterministic template.
      }
    }

    if (!description) description = template();

    const stored: RecapRow = await ctx.runMutation(internal.geo.recaps.insertRecap, {
      slug: args.slug,
      hubName: mat.hubName,
      title,
      description,
    });
    return stored;
  },
});
