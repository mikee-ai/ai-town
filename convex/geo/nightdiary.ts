import { v } from 'convex/values';
import { internal } from '../_generated/api';
import { action, internalAction, internalMutation, internalQuery } from '../_generated/server';
import { priorDayWindow } from './geometry';
import { chat, llmConfigured, parseJsonBlock } from './llm';
import { unknownNameTokens } from './names';
import { easternMinute } from './sim';

/**
 * B5 — Nightly diary consolidation. Once per town night (cron, hand-off line in
 * convex/crons.ts) a rotating subset of residents (≤ 10/hub/night, ≤ 150 total)
 * gets ONE long-form 3–5 sentence diary composed from ONLY that sim-day's real
 * memory rows. Written via the existing feedPosts path (kind 'diary') so the
 * Network ticker and social tab pick it up. Cost discipline: fast tier, batch
 * priority, deterministic template fallback when the LLM is busy, and a
 * dedupe guard so a retried cron never double-posts a resident's diary.
 */

const PER_HUB = 10;

/** Deterministic rotation offset for a hub on a given day. */
export function rotateOffset(day: number, hubOrder: number, residentCount: number): number {
  return (day * 17 + hubOrder * 29) % Math.max(1, residentCount);
}

/** Nightly-diary template fallback (deterministic, from real memory rows). */
export function diaryFallback(src: {
  name: string;
  hubName: string;
  memories: { text: string; withName?: string; placeName?: string }[];
}): string {
  const beats = src.memories.slice(0, 3).map((m) => {
    const place = m.placeName ? ` at ${m.placeName}` : '';
    const withWho = m.withName ? ` with ${m.withName}` : '';
    return `${m.text}${withWho}${place}`.replace(/\s+/g, ' ').trim();
  });
  const opener = `Long day in ${src.hubName}.`;
  const body = beats.length ? beats.join('. ') + '.' : 'A quiet day — mostly my own thoughts.';
  const closer = 'Writing this down so tomorrow I remember what mattered.';
  return `${opener} ${body} ${closer}`.slice(0, 480);
}

/** Pick tonight's diary writers: rotating subset per hub, skipping residents who already posted today. */
export const pickDiaryTargets = internalQuery({
  args: { day: v.number() },
  handler: async (ctx, args) => {
    const hubs = await ctx.db.query('hubs').collect();
    hubs.sort((a, b) => a.order - b.order);
    if (!hubs.length) return [];
    const out: { hubSlug: string; idx: number }[] = [];
    const taken = new Set<string>();
    const startMin = args.day * 1440;
    const endMin = (args.day + 1) * 1440;

    for (const hub of hubs) {
      const residents = await ctx.db
        .query('townsfolk')
        .withIndex('hub', (q) => q.eq('hubSlug', hub.slug))
        .collect();
      if (!residents.length) continue;
      residents.sort((a, b) => a.idx - b.idx);
      const start = rotateOffset(args.day, hub.order, residents.length);
      let picked = 0;
      for (let i = 0; i < residents.length && picked < PER_HUB; i++) {
        const r = residents[(start + i) % residents.length];
        const key = `${r.hubSlug}:${r.idx}`;
        if (taken.has(key)) continue;
        // Cost + dedupe discipline: skip residents who already have a diary post in this sim day.
        const recent = await ctx.db
          .query('feedPosts')
          .withIndex('resident', (q) => q.eq('hubSlug', r.hubSlug).eq('idx', r.idx))
          .order('desc')
          .take(20);
        const hasToday = recent.some(
          (p) => p.kind === 'diary' && p.simMinute >= startMin && p.simMinute < endMin,
        );
        if (hasToday) continue;
        taken.add(key);
        out.push({ hubSlug: r.hubSlug, idx: r.idx });
        picked++;
      }
      if (out.length >= 150) break; // hard nightly spend cap
    }
    return out;
  },
});

type DiarySource = {
  name: string;
  age: number;
  role: string;
  traits: string[];
  currentGoal?: string;
  hubName: string;
  homeName: string;
  channelNumber: number;
  weather: string;
  memories: { kind: string; text: string; withName?: string; placeName?: string }[];
  people: string[];
  places: string[];
};

export const diarySource = internalQuery({
  args: { hubSlug: v.string(), idx: v.number(), day: v.number() },
  handler: async (ctx, args): Promise<DiarySource | null> => {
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
    const mems = await ctx.db
      .query('geoMemories')
      .withIndex('dayMin', (q) =>
        q
          .eq('hubSlug', args.hubSlug)
          .eq('idx', args.idx)
          .gte('simMinute', args.day * 1440)
          .lt('simMinute', (args.day + 1) * 1440),
      )
      .take(20);
    const people = (
      await ctx.db.query('townsfolk').withIndex('hub', (q) => q.eq('hubSlug', args.hubSlug)).collect()
    ).map((r) => r.name);
    return {
      name: agent.name,
      age: agent.age,
      role: agent.role,
      traits: agent.traits,
      currentGoal: agent.currentGoal,
      hubName: hub?.name ?? agent.hubName,
      homeName: agent.homeName,
      channelNumber: agent.channelNumber ?? ((hub?.order ?? 0) * 108 + agent.idx + 1),
      weather: weather ? `${Math.round(weather.tempF)}°F, ${weather.condition}` : 'mild',
      memories: mems.map((m) => ({ kind: m.kind, text: m.text, withName: m.withName, placeName: m.placeName })),
      people,
      places: hub?.places.map((p) => p.name) ?? [],
    };
  },
});

/** Cron entry — run once per town night (03:30 ET ⇒ 08:30 UTC in winter). */
export const nightDiaryTick = internalAction({
  args: {},
  handler: async (ctx): Promise<{ ok: boolean; diaries: number; reason?: string }> => {
    const simMin = easternMinute(Date.now());
    const window = priorDayWindow(simMin);

    const targets: { hubSlug: string; idx: number }[] = await ctx.runQuery(
      internal.geo.nightdiary.pickDiaryTargets,
      { day: window.day },
    );
    if (!targets.length) return { ok: true, diaries: 0, reason: 'no candidates' };
    if (!llmConfigured('fast')) return { ok: false, diaries: 0, reason: 'LLM not configured' };

    let diaries = 0;
    for (const t of targets) {
      const src: DiarySource | null = await ctx.runQuery(internal.geo.nightdiary.diarySource, {
        hubSlug: t.hubSlug,
        idx: t.idx,
        day: window.day,
      });
      if (!src || src.memories.length < 2) continue;

      const memLines = src.memories
        .slice(0, 16)
        .map(
          (m, i) =>
            `${i + 1}. [${m.kind}] ${m.text}${m.withName ? ` (with ${m.withName})` : ''}${m.placeName ? ` at ${m.placeName}` : ''}`,
        )
        .join('\n');

      const system = [
        `You are ${src.name}, ${src.age}, ${src.role} living in ${src.hubName}.`,
        `Traits: ${src.traits.join(', ')}.`,
        src.currentGoal ? `Current goal: ${src.currentGoal}.` : '',
        `Yesterday's weather: ${src.weather}. These REAL things happened in your day:`,
        memLines,
        `Write tonight's private diary: 3–5 first-person sentences, warm and specific.`,
        `Quote or paraphrase ONLY the events above — never invent people, places, or happenings.`,
        `Return ONLY JSON: {"diary":"<3–5 sentences>"}`,
      ]
        .filter(Boolean)
        .join('\n');

      let text = '';
      try {
        const { text: out } = await chat(
          [
            { role: 'system', content: system },
            { role: 'user', content: 'Write tonight\'s diary entry.' },
          ],
          340,
          0.8,
          'fast',
          'batch',
          { ctx, channelNumber: src.channelNumber, operation: 'nightdiary' },
        );
        const parsed = parseJsonBlock<{ diary?: string }>(out);
        text = (parsed?.diary ?? '').trim();
      } catch {
        // LLM busy/failed — deterministic fallback keeps the nightly ritual alive.
      }

      const known = {
        people: src.people,
        withNames: src.memories.map((m) => m.withName ?? '').filter(Boolean),
        places: [...src.places, ...src.memories.map((m) => m.placeName ?? '').filter(Boolean)],
        labels: [src.hubName],
      };
      if (text && (text.length < 60 || text.length > 600 || unknownNameTokens(text, known).length)) {
        text = ''; // reject invented names / unusable output
      }
      if (!text) text = diaryFallback({ name: src.name, hubName: src.hubName, memories: src.memories });

      await ctx.runMutation(internal.geo.nightdiary.insertDiary, {
        hubSlug: t.hubSlug,
        idx: t.idx,
        channelNumber: src.channelNumber,
        authorName: src.name,
        homeName: src.homeName,
        text,
        simMinute: window.end - 1,
      });
      diaries++;
    }
    return { ok: true, diaries };
  },
});

export const insertDiary = internalMutation({
  args: {
    hubSlug: v.string(),
    idx: v.number(),
    channelNumber: v.number(),
    authorName: v.string(),
    homeName: v.string(),
    text: v.string(),
    simMinute: v.number(),
  },
  handler: async (ctx, args) => {
    const startMin = Math.floor(args.simMinute / 1440) * 1440;
    const endMin = startMin + 1440;
    const hub = await ctx.db
      .query('hubs')
      .withIndex('slug', (q) => q.eq('slug', args.hubSlug))
      .unique();
    // Dedupe: never two nightly diaries for the same resident-day (retried cron safe).
    const recent = await ctx.db
      .query('feedPosts')
      .withIndex('resident', (q) => q.eq('hubSlug', args.hubSlug).eq('idx', args.idx))
      .order('desc')
      .take(20);
    if (recent.some((p) => p.kind === 'diary' && p.simMinute >= startMin && p.simMinute < endMin)) {
      return { ok: false, reason: 'already-diary' };
    }
    await ctx.db.insert('feedPosts', {
      hubSlug: args.hubSlug,
      hubName: hub?.name ?? args.hubSlug,
      idx: args.idx,
      channelNumber: args.channelNumber,
      authorName: args.authorName,
      kind: 'diary',
      placeName: args.homeName,
      text: args.text,
      simMinute: args.simMinute,
      createdAt: Date.now(),
    });
    return { ok: true };
  },
});
