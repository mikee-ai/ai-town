import { v } from 'convex/values';
import { internal } from '../_generated/api';
import { action, internalAction, internalMutation, internalQuery } from '../_generated/server';
import { requireAdminToken } from './admin';
import { priorDayWindow } from './geometry';
import { chat, llmConfigured, parseJsonBlock } from './llm';
import { stripUnknownSentences, unknownNameTokens } from './names';
import { easternMinute } from './sim';

/**
 * B1 - "Reflections on yesterday". A cron every ~7 min picks up to 4 residents
 * (rotating across hubs), assembles their PRIOR-DAY memories (pure day-window
 * query in geometry.ts), and asks the LLM for 1-2 first-person reflection
 * memories grounded in real prior memory rows. Output is validated against real
 * resident/place/city names; when the LLM is busy or returns unparseable text,
 * a deterministic grounded reflection keeps the daily memory loop alive.
 */

const BATCH = 4;

export type ReflectSource = {
  resident: {
    name: string;
    age: number;
    role: string;
    traits: string[];
    currentGoal?: string;
    hubName: string;
  };
  city?: string;
  state?: string;
  weather: string;
  memories: { kind: string; text: string; withName?: string; placeName?: string }[];
  people: string[];
  places: string[];
};

export function extractReflectionsFromReply(
  rawText: string,
  src: ReflectSource,
): { text: string; importance: number }[] {
  const parsed = parseJsonBlock<any>(rawText);
  const candidates: any[] = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.reflections)
      ? parsed.reflections
      : parsed && typeof parsed === 'object' && typeof parsed.text === 'string'
        ? [parsed]
        : [];
  if (!candidates.length) return [];

  const known = {
    people: src.people,
    withNames: src.memories.map((m) => m.withName ?? '').filter(Boolean),
    places: [...src.places, ...src.memories.map((m) => m.placeName ?? '').filter(Boolean)],
    labels: [src.resident.hubName, src.city ?? '', src.state ?? ''].filter(Boolean),
  };

  const out: { text: string; importance: number }[] = [];
  for (const r of candidates.slice(0, 2)) {
    const rawBody = String(r?.text ?? '').replace(/\u2014/g, ', ').trim();
    if (rawBody.length < 20 || rawBody.length > 320) continue;
    const cleaned = unknownNameTokens(rawBody, known).length
      ? stripUnknownSentences(rawBody, known)
      : rawBody;
    if (!cleaned || cleaned.length < 20 || cleaned.length > 320) continue;
    if (unknownNameTokens(cleaned, known).length) continue;
    const impRaw = typeof r?.importance === 'number' && Number.isFinite(r.importance) ? r.importance : 7;
    out.push({
      text: cleaned,
      importance: Math.max(6, Math.min(9, Math.round(impRaw))),
    });
  }
  return out;
}

export function buildFallbackReflection(src: ReflectSource): string {
  const m0 = src.memories[0];
  const m1 = src.memories[1];
  const cleanSnippet = (s: string) =>
    s
      .replace(/\u2014/g, ', ')
      .replace(/^["'“”]+|["'“”]+$/g, '')
      .replace(/[.!?]+$/, '')
      .trim()
      .slice(0, 120);

  const where0 = m0?.placeName ? ` at ${m0.placeName}` : ` around ${src.resident.hubName}`;
  const who0 = m0?.withName ? ` with ${m0.withName}` : '';
  const detail0 = m0?.text ? ` (${cleanSnippet(m0.text)})` : '';
  const firstSentence = `Still thinking about my time${where0}${who0} yesterday${detail0}.`;

  if (m1) {
    const where1 = m1.placeName ? ` over by ${m1.placeName}` : '';
    const who1 = m1.withName ? ` alongside ${m1.withName}` : '';
    const goalTail = src.resident.currentGoal
      ? ` keeps me focused on my goal to ${src.resident.currentGoal.charAt(0).toLowerCase()}${src.resident.currentGoal.slice(1).replace(/[.]+$/, '')}.`
      : ` reminded me why I appreciate the steady pace here in ${src.resident.hubName}.`;
    return `${firstSentence} Ending the stretch${where1}${who1}${goalTail}`.slice(0, 315);
  }
  return `${firstSentence} Days like that make ${src.resident.hubName} feel like home.`.slice(0, 315);
}

/** Pick up to 4 residents (rotating across hubs) that haven't reflected on yesterday yet. */
export const pickReflectTargets = internalQuery({
  args: { day: v.number(), seedOffset: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const hubs = await ctx.db.query('hubs').collect();
    hubs.sort((a, b) => a.order - b.order);
    if (!hubs.length) return [];
    const tick = Math.floor(Date.now() / (7 * 60_000)) + (args.seedOffset ?? 0);
    const out: { hubSlug: string; idx: number }[] = [];
    const taken = new Set<string>();

    for (let offset = 0; offset < hubs.length && out.length < BATCH; offset++) {
      const hub = hubs[(tick + offset) % hubs.length];
      const residents = await ctx.db
        .query('townsfolk')
        .withIndex('hub', (q) => q.eq('hubSlug', hub.slug))
        .collect();
      const start = (tick * 11 + offset * 23) % Math.max(1, residents.length);
      for (let i = 0; i < residents.length && out.length < BATCH; i++) {
        const r = residents[(start + i) % residents.length];
        const key = `${r.hubSlug}:${r.idx}`;
        if (taken.has(key)) continue;
        const st = await ctx.db
          .query('residentState')
          .withIndex('hubIdx', (q) => q.eq('hubSlug', r.hubSlug).eq('idx', r.idx))
          .unique();
        if (st?.lastReflectDay === args.day) continue;
        const mems = await ctx.db
          .query('geoMemories')
          .withIndex('dayMin', (q) =>
            q
              .eq('hubSlug', r.hubSlug)
              .eq('idx', r.idx)
              .gte('simMinute', args.day * 1440)
              .lt('simMinute', (args.day + 1) * 1440),
          )
          .take(3);
        if (mems.length < 3) continue;
        taken.add(key);
        out.push({ hubSlug: r.hubSlug, idx: r.idx });
        if (out.length >= BATCH) break;
      }
    }
    return out;
  },
});

export const reflectSource = internalQuery({
  args: { hubSlug: v.string(), idx: v.number(), day: v.number() },
  handler: async (ctx, args): Promise<ReflectSource | null> => {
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
      resident: {
        name: agent.name,
        age: agent.age,
        role: agent.role,
        traits: agent.traits,
        currentGoal: agent.currentGoal,
        hubName: agent.hubName,
      },
      city: hub?.city,
      state: hub?.state,
      weather: weather ? `${Math.round(weather.tempF)}°F, ${weather.condition}` : 'mild Carolinas weather',
      memories: mems.map((m) => ({
        kind: m.kind,
        text: m.text,
        withName: m.withName,
        placeName: m.placeName,
      })),
      people,
      places: hub ? hub.places.map((p) => p.name) : [],
    };
  },
});

export const reflectTick = internalAction({
  args: {
    day: v.optional(v.number()),
    mark: v.optional(v.boolean()),
    seedOffset: v.optional(v.number()),
  },
  handler: async (ctx, { day, mark = true, seedOffset }): Promise<{ ok: boolean; reflected?: number; reason?: string }> => {
    const simMin = easternMinute(Date.now());
    const window = priorDayWindow(simMin);
    const windowDay = day ?? window.day;
    const windowEnd = day !== undefined ? (day + 1) * 1440 : window.end;

    const targets: { hubSlug: string; idx: number }[] = await ctx.runQuery(
      internal.geo.reflect.pickReflectTargets,
      { day: windowDay, seedOffset },
    );
    if (!targets.length) return { ok: true, reflected: 0, reason: 'no candidates' };

    let reflected = 0;
    for (const t of targets) {
      const src: ReflectSource | null = await ctx.runQuery(internal.geo.reflect.reflectSource, {
        hubSlug: t.hubSlug,
        idx: t.idx,
        day: windowDay,
      });
      if (!src || src.memories.length < 3) continue;

      let items: { text: string; importance: number }[] = [];
      if (llmConfigured('fast')) {
        const memLines = src.memories
          .slice(0, 14)
          .map(
            (m, i) =>
              `${i + 1}. [${m.kind}] ${m.text}${m.withName ? ` (with ${m.withName})` : ''}${m.placeName ? ` at ${m.placeName}` : ''}`,
          )
          .join('\n');

        const system = [
          `You are ${src.resident.name}, ${src.resident.age}, ${src.resident.role} in ${src.resident.hubName}.`,
          `Traits: ${src.resident.traits.join(', ')}.`,
          src.resident.currentGoal ? `Current goal: ${src.resident.currentGoal}.` : '',
          `Yesterday in town (weather: ${src.weather}), these REAL things happened in your life:`,
          memLines,
          `Write 1-2 first-person reflections about yesterday, each quoting or paraphrasing ONLY the real events above.`,
          `Use only names that appear in those events. Do not invent people or places, and do not use em dashes.`,
          `Return ONLY a JSON array: [{"text":"<reflection>","importance":7}]`,
        ]
          .filter(Boolean)
          .join('\n');

        try {
          const { text } = await chat(
            [
              { role: 'system', content: system },
              { role: 'user', content: 'Reflect on yesterday.' },
            ],
            320,
            0.8,
            'fast',
            'batch',
            { ctx, operation: 'reflect' },
          );
          items = extractReflectionsFromReply(text, src);
        } catch (err) {
          console.warn('[reflectTick] fast LLM fallback:', err instanceof Error ? err.message : String(err));
          items = [];
        }
      }

      if (!items.length) {
        items = [{ text: buildFallbackReflection(src), importance: 7 }];
      }

      let inserted = 0;
      let alreadyReflected = false;
      for (const r of items.slice(0, 2)) {
        const res = await ctx.runMutation(internal.geo.reflect.insertReflection, {
          hubSlug: t.hubSlug,
          idx: t.idx,
          text: r.text,
          importance: r.importance,
          simMinute: windowEnd - 1,
        });
        if (res.ok) {
          inserted++;
        } else if (res.reason === 'already-reflected') {
          alreadyReflected = true;
        }
      }
      reflected += inserted;
      if (mark && (inserted > 0 || alreadyReflected)) {
        await ctx.runMutation(internal.geo.reflect.markReflected, {
          hubSlug: t.hubSlug,
          idx: t.idx,
          day: windowDay,
        });
      }
    }
    return { ok: true, reflected };
  },
});

export const insertReflection = internalMutation({
  args: {
    hubSlug: v.string(),
    idx: v.number(),
    text: v.string(),
    importance: v.number(),
    simMinute: v.number(),
  },
  handler: async (ctx, args) => {
    const startMin = Math.floor(args.simMinute / 1440) * 1440;
    const endMin = startMin + 1440;
    const existing = await ctx.db
      .query('geoMemories')
      .withIndex('dayMin', (q) =>
        q
          .eq('hubSlug', args.hubSlug)
          .eq('idx', args.idx)
          .gte('simMinute', startMin)
          .lt('simMinute', endMin),
      )
      .collect();
    if (existing.filter((m) => m.kind === 'reflection').length >= 2) {
      return { ok: false, reason: 'already-reflected' };
    }
    await ctx.db.insert('geoMemories', {
      hubSlug: args.hubSlug,
      idx: args.idx,
      kind: 'reflection',
      text: args.text,
      importance: args.importance,
      simMinute: args.simMinute,
      createdAt: Date.now(),
    });
    return { ok: true };
  },
});

export const markReflected = internalMutation({
  args: { hubSlug: v.string(), idx: v.number(), day: v.number() },
  handler: async (ctx, args) => {
    const st = await ctx.db
      .query('residentState')
      .withIndex('hubIdx', (q) => q.eq('hubSlug', args.hubSlug).eq('idx', args.idx))
      .unique();
    if (st) {
      await ctx.db.patch(st._id, { lastReflectDay: args.day });
    }
    return { ok: true };
  },
});

export const runReflectNow = action({
  args: { token: v.string(), day: v.optional(v.number()), mark: v.optional(v.boolean()) },
  handler: async (ctx, args): Promise<{ ok: boolean; reflected?: number; reason?: string }> => {
    requireAdminToken(args.token);
    return await ctx.runAction(internal.geo.reflect.reflectTick, { day: args.day, mark: args.mark });
  },
});
