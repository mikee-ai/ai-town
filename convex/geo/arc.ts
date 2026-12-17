/**
 * B3 — Career & relationship arcs: personal storylines with staged beats.
 *
 * Arcs are seeded deterministically from the existing social graph
 * (`relationships` affinity/familiarity thresholds → romance/rivalry/family)
 * and from real place-based roles (`townsfolk.role` "… at {workplace}" → career).
 * A cron (`internal.geo.arc.tick`, every 20 min) advances due arcs: each beat is
 * composed by the LLM (fast tier, batch priority) grounded in real rows and
 * name-validated via `names.ts` — nothing fabricated. The beat becomes part of
 * the next real pair conversation (`geo/chat.ts` injects it; `geo/sim.ts`
 * prefers co-located arc pairs), and on completion the beat text is written as
 * an importance-7 `event` memory for participants and `relationships.summary`
 * is refreshed. Cost discipline: ≤3 LLM calls/tick, ≤5 new arcs/tick,
 * ≤3 active arcs per resident; deterministic template beats when the LLM is busy.
 */

import { v } from 'convex/values';
import { internal } from '../_generated/api';
import { internalAction, internalMutation, internalQuery, query } from '../_generated/server';
import { Doc } from '../_generated/dataModel';
import { chat, llmConfigured, parseJsonBlock } from './llm';
import { KnownNames, stripUnknownSentences } from './names';
import { currentSimMinute } from './sim';
import { parkCast } from './intent';
import {
  ARC_STAGES,
  ArcKind,
  KIND_META,
  arcProgress,
  arcTitle,
  isArcKind,
  templateBeat,
} from './arcVocab';

const ADVANCE_MS = 2 * 60 * 60 * 1000; // one beat every ~2h of real time
const BEATS_PER_TICK = 3; // ≤3 LLM calls per 20-min tick (cost cap)
const SEED_BUDGET = 5; // ≤5 new arcs per 20-min tick, one rotating hub
const MAX_ACTIVE_PER_RESIDENT = 3; // story requirement: never > 3 active arcs

const CREATIVE_RE =
  /\b(paint(?:ing)?|watercolou?rs?|music|guitar|writ(?:ing|er)|journals?|sketch(?:es|ing)?|crafts?|sourdough|photograph(?:y|s)?)\b/i;
const WELLNESS_RE =
  /\b(walk(?:ing|s)?|routines?|gym|yoga|run(?:ning|s)?|hik(?:e|es|ing)|mornings?|health(?:y)?)\b/i;
const COMMUNITY_PLACE_KINDS = new Set(['community', 'library', 'park', 'church', 'market']);
const WELLNESS_PLACE_KINDS = new Set(['gym', 'park']);

function traitsText(r: Doc<'townsfolk'>): string {
  const raw = (r as { traits?: unknown }).traits;
  if (Array.isArray(raw)) return raw.join(' ');
  return typeof raw === 'string' ? raw : '';
}

function residentPlaceForKinds(
  r: Doc<'townsfolk'>,
  hub: Doc<'hubs'>,
  kinds: Set<string>,
): string | null {
  const workPlace = hub.places.find((p) => p.name === r.workplace && kinds.has(p.kind));
  if (workPlace) return workPlace.name;
  const stops = [...r.day, ...(r.weekendDay ?? [])];
  for (const stop of stops) {
    if (stop.kind === 'home') continue;
    if (kinds.has(stop.kind)) return stop.placeName;
    const matched = hub.places.find(
      (p) => (p.id === stop.placeId || p.name === stop.placeName) && kinds.has(p.kind),
    );
    if (matched) return matched.name;
  }
  return null;
}

type ArcDoc = Doc<'geoArcs'>;
type RelDoc = Doc<'relationships'>;

/* ------------------------------------------------------------------ read */

/** Public: the resident's storylines (active first, newest advanced first). */
export const arcsForResident = query({
  args: { hubSlug: v.string(), idx: v.number() },
  handler: async (ctx, args) => {
    const [asA, asB] = await Promise.all([
      ctx.db
        .query('geoArcs')
        .withIndex('resident', (q) => q.eq('hubSlug', args.hubSlug).eq('aIdx', args.idx))
        .collect(),
      ctx.db
        .query('geoArcs')
        .withIndex('residentB', (q) => q.eq('hubSlug', args.hubSlug).eq('bIdx', args.idx))
        .collect(),
    ]);
    const all = [...asA, ...asB]
      .filter((a) => a.status === 'active' || a.status === 'complete')
      .sort((x, y) => (x.status === y.status ? y.lastAdvancedAt - x.lastAdvancedAt : x.status === 'active' ? -1 : 1))
      .slice(0, 4);
    return all.map((a) => ({
      key: a._id,
      kind: a.kind,
      emoji: KIND_META[isArcKind(a.kind) ? a.kind : 'career'].emoji,
      color: KIND_META[isArcKind(a.kind) ? a.kind : 'career'].color,
      title: a.title,
      stageName: a.stageName,
      beat: a.beat,
      beatReady: a.beatReady,
      progress: a.progress,
      status: a.status,
      otherName: a.aIdx === args.idx ? a.bName ?? null : a.aName,
      hubName: a.hubName,
      updatedAt: a.lastAdvancedAt,
    }));
  },
});

/** Internal: due arcs (oldest advanced first) + grounding rows for beat composition. */
export const dueArcs = internalQuery({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const due = await ctx.db
      .query('geoArcs')
      .withIndex('due', (q) => q.eq('status', 'active').lt('lastAdvancedAt', now - ADVANCE_MS))
      .take(BEATS_PER_TICK * 6);

    const grounding: {
      arc: ArcDoc;
      hub: Doc<'hubs'> | null;
      a: Doc<'townsfolk'> | null;
      b: Doc<'townsfolk'> | null;
      relationship: RelDoc | null;
      memories: Doc<'geoMemories'>[];
      weather: Doc<'hubWeather'> | null;
    }[] = [];

    for (const arc of due.slice(0, BEATS_PER_TICK)) {
      const bIdx = arc.bIdx;
      const hub = await ctx.db
        .query('hubs')
        .withIndex('slug', (q) => q.eq('slug', arc.hubSlug))
        .unique();
      const a = await ctx.db
        .query('townsfolk')
        .withIndex('hubIdx', (q) => q.eq('hubSlug', arc.hubSlug).eq('idx', arc.aIdx))
        .unique();
      const b =
        bIdx == null
          ? null
          : await ctx.db
              .query('townsfolk')
              .withIndex('hubIdx', (q) => q.eq('hubSlug', arc.hubSlug).eq('idx', bIdx))
              .unique();
      let relationship: RelDoc | null = null;
      if (bIdx != null) {
        relationship = await ctx.db
          .query('relationships')
          .withIndex('pair', (q) =>
            q.eq('hubSlug', arc.hubSlug).eq('aIdx', arc.aIdx).eq('bIdx', bIdx),
          )
          .unique();
      }
      const memories = a
        ? await ctx.db
            .query('geoMemories')
            .withIndex('resident', (q) => q.eq('hubSlug', arc.hubSlug).eq('idx', arc.aIdx))
            .order('desc')
            .take(3)
        : [];
      const weather = await ctx.db
        .query('hubWeather')
        .withIndex('hub', (q) => q.eq('hubSlug', arc.hubSlug))
        .unique();
      grounding.push({ arc, hub, a, b, relationship, memories, weather });
    }
    return { now, grounding };
  },
});

type Grounding = {
  arc: ArcDoc;
  hub: Doc<'hubs'> | null;
  a: Doc<'townsfolk'> | null;
  b: Doc<'townsfolk'> | null;
  relationship: RelDoc | null;
  memories: Doc<'geoMemories'>[];
  weather: Doc<'hubWeather'> | null;
};

/* ------------------------------------------------------- beat composition */


/**
 * Where a beat happens. One helper for both the beat text and the intent that
 * moves the cast, so the words and the bodies can never name different places.
 */
function beatPlace(g: Grounding, kind: ArcKind): string {
  if (kind === 'career') return g.a?.workplace ?? '';
  if (kind === 'community' && g.a && g.hub) {
    return (
      residentPlaceForKinds(g.a, g.hub, COMMUNITY_PLACE_KINDS) ??
      g.a.favoritePlaceName ??
      g.a.workplace ??
      g.hub.city
    );
  }
  if (kind === 'wellness' && g.a && g.hub) {
    return (
      residentPlaceForKinds(g.a, g.hub, WELLNESS_PLACE_KINDS) ??
      g.a.favoritePlaceName ??
      g.a.workplace ??
      g.hub.city
    );
  }
  return g.b?.favoritePlaceName ?? g.a?.favoritePlaceName ?? g.a?.workplace ?? g.hub?.city ?? '';
}

function fallbackBeat(g: Grounding): string {
  const kind = isArcKind(g.arc.kind) ? g.arc.kind : 'career';
  const aFirst = g.a?.name.split(' ')[0] ?? g.arc.aName.split(' ')[0];
  const bFirst = g.b?.name.split(' ')[0] ?? g.arc.bName ?? null;
  return templateBeat(kind, g.arc.stage, aFirst, bFirst, beatPlace(g, kind));
}

async function composeBeat(
  g: Grounding,
  ctx?: { runMutation: (ref: any, args: any) => Promise<any> },
): Promise<string> {
  const fallback = fallbackBeat(g);
  if (!g.a || !llmConfigured('fast')) return fallback;
  const kind = isArcKind(g.arc.kind) ? g.arc.kind : 'career';
  const stages = ARC_STAGES[kind];
  const nextStage = Math.min(g.arc.stage + 1, stages.length - 1);
  const isFinale = g.arc.stage >= stages.length - 1;
  const aFirst = g.a.name.split(' ')[0];
  const bFirst = g.b?.name.split(' ')[0] ?? null;
  const known: KnownNames = {
    people: [g.a.name, ...(g.b ? [g.b.name] : [])],
    places: [
      g.a.workplace,
      g.a.favoritePlaceName ?? '',
      g.b?.workplace ?? '',
      g.b?.favoritePlaceName ?? '',
      ...g.a.day.map((s) => s.placeName),
      ...(g.a.weekendDay ?? []).map((s) => s.placeName),
      ...g.memories.map((m) => m.placeName ?? ''),
    ].filter(Boolean),
    labels: [g.hub?.name ?? '', g.hub?.city ?? '', g.hub?.state ?? ''],
  };
  try {
    const system = [
      `You are the story engine for a small-town TV network. You write ONE sentence describing the next small, grounded scene ("beat") of a resident's ongoing storyline.`,
      `Third person, present tense, warm and specific, under 40 words, no dialogue quotes, no stage directions, no markdown.`,
      `You may ONLY use the real resident names and place names provided — never invent people, places, or businesses.`,
      `Reply with strict JSON and nothing else: {"beat": "..."}`,
    ].join('\n');
    const user = [
      `Storyline: "${g.arc.title}" (${kind}, current chapter: ${g.arc.stageName}).`,
      g.a ? `${g.a.name}, ${g.a.age}, ${g.a.role}, goal: ${g.a.currentGoal ?? 'unstated'}.` : '',
      g.b ? `${g.b.name}, ${g.b.age}, ${g.b.role}.` : '',
      g.relationship ? `Their relationship: ${g.relationship.label} — ${g.relationship.summary}` : '',
      g.memories.length
        ? `Recent memories of ${aFirst}:\n${g.memories.map((m) => `- ${m.text}`).join('\n')}`
        : '',
      g.weather ? `Weather in ${g.hub?.name ?? ''}: ${Math.round(g.weather.tempF)}°F, ${g.weather.condition}.` : '',
      isFinale
        ? `Write the FINAL beat that resolves this storyline for ${aFirst}${bFirst ? ` and ${bFirst}` : ''}.`
        : `Write the beat for the next chapter: "${stages[nextStage]}".`,
    ]
      .filter(Boolean)
      .join('\n');
    const { text } = await chat(
      [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      140,
      0.8,
      'fast',
      'batch',
      { ctx, channelNumber: g.a?.channelNumber, operation: 'story_arc_beat' },
    );
    const parsed = parseJsonBlock<{ beat?: string }>(text);
    const beat = (parsed?.beat ?? '').replace(/^["“]|["”]$/g, '').trim();
    if (beat.length < 12 || beat.length > 320) return fallback;
    const cleaned = stripUnknownSentences(beat, known);
    return cleaned ?? fallback;
  } catch {
    return fallback;
  }
}

/* ------------------------------------------------------------------ apply */

/** Resolve a beat that never got played in a conversation (off-screen). */
async function resolveStaleBeat(ctx: any, arc: ArcDoc, simMin: number, now: number) {
  if (!arc.beatReady || !arc.beat) return;
  const participants: [number, string | null][] = arc.bIdx != null
    ? [
        [arc.aIdx, arc.bName ?? null],
        [arc.bIdx, arc.aName],
      ]
    : [[arc.aIdx, null]];
  for (const [idx, withName] of participants) {
    await ctx.db.insert('geoMemories', {
      hubSlug: arc.hubSlug,
      idx,
      kind: 'event',
      text: `${arc.beat}`,
      importance: 5,
      withIdx: arc.bIdx ?? undefined,
      withName: withName ?? undefined,
      simMinute: simMin,
      createdAt: now,
    });
  }
  await ctx.db.patch(arc._id, { beatReady: false });
}

async function completeArc(
  ctx: any,
  arc: ArcDoc,
  finalBeat: string,
  simMin: number,
  now: number,
) {
  await ctx.db.patch(arc._id, {
    status: 'complete',
    progress: 100,
    beat: finalBeat,
    beatReady: false,
    lastAdvancedAt: now,
  });
  const participants: [number, string | null][] = arc.bIdx != null
    ? [
        [arc.aIdx, arc.bName ?? null],
        [arc.bIdx, arc.aName],
      ]
    : [[arc.aIdx, null]];
  for (const [idx, withName] of participants) {
    await ctx.db.insert('geoMemories', {
      hubSlug: arc.hubSlug,
      idx,
      kind: 'event',
      text: `${arc.title} came to a head: ${finalBeat}`,
      importance: 7,
      withIdx: arc.bIdx ?? undefined,
      withName: withName ?? undefined,
      simMinute: simMin,
      createdAt: now,
    });
  }
  const bIdx = arc.bIdx;
  if (bIdx != null) {
    const rel = await ctx.db
      .query('relationships')
      .withIndex('pair', (q: any) =>
        q.eq('hubSlug', arc.hubSlug).eq('aIdx', arc.aIdx).eq('bIdx', bIdx),
      )
      .unique();
    if (rel) {
      const kind = isArcKind(arc.kind) ? arc.kind : 'career';
      const affinityDelta =
        kind === 'romance' ? 9 : kind === 'friendship' ? 7 : kind === 'rivalry' ? 6 : 4;
      await ctx.db.patch(rel._id, {
        affinity: Math.min(100, rel.affinity + affinityDelta),
        summary: finalBeat.slice(0, 110),
      });
    }
  }
}

/** Deterministic seeding for one rotating hub per tick (idempotent, capped). */
async function seedArcs(ctx: any, now: number) {
  const hubs: Doc<'hubs'>[] = await ctx.db.query('hubs').collect();
  if (!hubs.length) return 0;
  hubs.sort((a, b) => a.order - b.order);
  const slot = Math.floor(now / (20 * 60 * 1000)) % hubs.length;
  const hub = hubs[slot];

  const countActive = async (idx: number) => {
    const asA = await ctx.db
      .query('geoArcs')
      .withIndex('resident', (q: any) => q.eq('hubSlug', hub.slug).eq('aIdx', idx).eq('status', 'active'))
      .collect();
    const asB = await ctx.db
      .query('geoArcs')
      .withIndex('residentB', (q: any) => q.eq('hubSlug', hub.slug).eq('bIdx', idx).eq('status', 'active'))
      .collect();
    return asA.length + asB.length;
  };

  const pairArcExists = async (kinds: ArcKind[], aIdx: number, bIdx: number) => {
    const [ab, ba] = await Promise.all([
      ctx.db
        .query('geoArcs')
        .withIndex('pair', (q: any) => q.eq('hubSlug', hub.slug).eq('aIdx', aIdx).eq('bIdx', bIdx))
        .take(16),
      ctx.db
        .query('geoArcs')
        .withIndex('pair', (q: any) => q.eq('hubSlug', hub.slug).eq('aIdx', bIdx).eq('bIdx', aIdx))
        .take(16),
    ]);
    return [...ab, ...ba].some((r: any) => kinds.includes(r.kind));
  };

  const soloArcExists = async (kind: ArcKind, idx: number) => {
    const mine = await ctx.db
      .query('geoArcs')
      .withIndex('resident', (q: any) => q.eq('hubSlug', hub.slug).eq('aIdx', idx))
      .take(16);
    return mine.some((m: any) => m.kind === kind);
  };

  const insertArc = async (args: {
    kind: ArcKind;
    aIdx: number;
    aName: string;
    bIdx?: number;
    bName?: string;
    place: string;
  }) => {
    const aFirst = args.aName.split(' ')[0];
    const bFirst = args.bName?.split(' ')[0] ?? null;
    await ctx.db.insert('geoArcs', {
      hubSlug: hub.slug,
      hubName: hub.name,
      aIdx: args.aIdx,
      bIdx: args.bIdx,
      aName: args.aName,
      bName: args.bName,
      kind: args.kind,
      title: arcTitle(args.kind, aFirst, bFirst),
      stage: 0,
      stageName: ARC_STAGES[args.kind][0],
      beat: templateBeat(args.kind, 0, aFirst, bFirst, args.place),
      beatReady: true,
      progress: arcProgress(0),
      status: 'active',
      lastAdvancedAt: now,
      createdAt: now,
    });
  };

  const relPlace = (rel: RelDoc) =>
    rel.summary.split('at ').slice(1).join('at ').split(/[.,]/)[0] || hub.city;

  const [rels, residents]: [RelDoc[], Doc<'townsfolk'>[]] = await Promise.all([
    ctx.db
      .query('relationships')
      .withIndex('hub', (q: any) => q.eq('hubSlug', hub.slug))
      .collect(),
    ctx.db
      .query('townsfolk')
      .withIndex('hub', (q: any) => q.eq('hubSlug', hub.slug))
      .collect(),
  ]);
  residents.sort((a, b) => a.idx - b.idx);

  const rotatePool = <T>(pool: T[], mult: number, step: number): T[] => {
    if (!pool.length) return [];
    const seen = new Set<number>();
    const out: T[] = [];
    for (let i = 0; i < pool.length; i++) {
      const idx = (slot * mult + i * step) % pool.length;
      if (seen.has(idx)) continue;
      seen.add(idx);
      out.push(pool[idx]);
    }
    for (let i = 0; i < pool.length; i++) {
      if (!seen.has(i)) out.push(pool[i]);
    }
    return out;
  };

  // 1. Romance: strongest real bonds (affinity ≥ 78, familiarity ≥ 50).
  const romanceRels = [...rels]
    .filter((r) => r.affinity >= 78 && r.familiarity >= 50)
    .sort((a, b) => b.affinity - a.affinity || a.aIdx - b.aIdx);

  // 2. Rivalry: real friction (affinity ≤ 46, familiarity ≥ 45).
  const rivalryRels = [...rels]
    .filter((r) => r.affinity <= 46 && r.familiarity >= 45)
    .sort((a, b) => a.affinity - b.affinity || a.aIdx - b.aIdx);

  // 3. Family: tight neighbor bonds (label Neighbor, familiarity ≥ 60) — a home-front arc.
  const familyRels = [...rels]
    .filter((r) => r.label === 'Neighbor' && r.familiarity >= 60)
    .sort((a, b) => b.familiarity - a.familiarity || a.aIdx - b.aIdx);

  // 4. Friendship: familiar neighbors with moderate-high affinity 58..74 not in romance/family.
  const friendshipRels = [...rels]
    .filter((r) => r.affinity >= 58 && r.affinity <= 74 && r.familiarity >= 40)
    .sort(
      (a, b) =>
        (b.label === 'Neighbor' ? 1 : 0) - (a.label === 'Neighbor' ? 1 : 0) ||
        b.familiarity - a.familiarity ||
        b.affinity - a.affinity ||
        a.aIdx - b.aIdx,
    );

  // 5. Career: solo arcs for residents with real place-based roles ("… at {place}").
  const careerPool = rotatePool(
    residents.filter((r) => r.role.includes(' at ') && r.workplace !== hub.name),
    7,
    31,
  );

  // 6. Creative: solo arcs when bio, traits, or currentGoal mentions creative craft/practice.
  const creativePool = rotatePool(
    residents.filter((r) =>
      CREATIVE_RE.test([r.bio ?? '', traitsText(r), r.currentGoal ?? ''].join(' ')),
    ),
    11,
    29,
  );

  // 7. Community: solo arcs when resident visits or works at community, library, park, church, or market.
  const communityPool = rotatePool(
    residents
      .map((r) => ({ r, place: residentPlaceForKinds(r, hub, COMMUNITY_PLACE_KINDS) }))
      .filter((x): x is { r: Doc<'townsfolk'>; place: string } => Boolean(x.place)),
    13,
    37,
  );

  // 8. Wellness: solo arcs when currentGoal or traits mentions walking, routine, gym, yoga, run, hike, morning, health.
  const wellnessPool = rotatePool(
    residents.filter((r) => WELLNESS_RE.test([r.currentGoal ?? '', traitsText(r)].join(' '))),
    17,
    41,
  );

  const tryPairStream = (
    list: RelDoc[],
    kind: ArcKind,
    excludeKinds: ArcKind[],
    useCity = false,
  ) => {
    let cursor = 0;
    return async (): Promise<boolean> => {
      while (cursor < list.length) {
        const rel = list[cursor++];
        if (await pairArcExists(excludeKinds, rel.aIdx, rel.bIdx)) continue;
        if ((await countActive(rel.aIdx)) >= MAX_ACTIVE_PER_RESIDENT) continue;
        if ((await countActive(rel.bIdx)) >= MAX_ACTIVE_PER_RESIDENT) continue;
        await insertArc({
          kind,
          aIdx: rel.aIdx,
          aName: rel.aName,
          bIdx: rel.bIdx,
          bName: rel.bName,
          place: useCity ? hub.city : relPlace(rel),
        });
        return true;
      }
      return false;
    };
  };

  const trySoloStream = <T>(
    list: T[],
    kind: ArcKind,
    getEntry: (item: T) => { r: Doc<'townsfolk'>; place: string },
  ) => {
    let cursor = 0;
    return async (): Promise<boolean> => {
      while (cursor < list.length) {
        const { r, place } = getEntry(list[cursor++]);
        if (await soloArcExists(kind, r.idx)) continue;
        if ((await countActive(r.idx)) >= MAX_ACTIVE_PER_RESIDENT) continue;
        await insertArc({ kind, aIdx: r.idx, aName: r.name, place });
        return true;
      }
      return false;
    };
  };

  const streams: (() => Promise<boolean>)[] = [
    tryPairStream(romanceRels, 'romance', ['romance', 'friendship']),
    tryPairStream(rivalryRels, 'rivalry', ['rivalry']),
    tryPairStream(familyRels, 'family', ['family', 'friendship'], true),
    tryPairStream(friendshipRels, 'friendship', ['friendship', 'romance', 'family']),
    trySoloStream(careerPool, 'career', (r) => ({ r, place: r.workplace })),
    trySoloStream(creativePool, 'creative', (r) => ({
      r,
      place: r.favoritePlaceName || r.workplace || hub.city,
    })),
    trySoloStream(communityPool, 'community', (entry) => entry),
    trySoloStream(wellnessPool, 'wellness', (r) => ({
      r,
      place:
        residentPlaceForKinds(r, hub, WELLNESS_PLACE_KINDS) ||
        r.favoritePlaceName ||
        r.workplace ||
        hub.city,
    })),
  ];

  let seeded = 0;
  const rotStart = Math.floor(now / (20 * 60 * 1000)) % streams.length;
  let progressed = true;
  while (seeded < SEED_BUDGET && progressed) {
    progressed = false;
    for (let k = 0; k < streams.length && seeded < SEED_BUDGET; k++) {
      const stream = streams[(rotStart + k) % streams.length];
      if (await stream()) {
        seeded++;
        progressed = true;
      }
    }
  }
  return seeded;
}

/** The consequence half of an arc beat: park both participants at the venue. */
async function parkArcCast(
  ctx: any,
  arc: ArcDoc,
  label: string,
  venue: { name: string; id?: string; kind?: string } | undefined,
  simMin: number,
  now: number,
) {
  if (!venue) return;
  const cast =
    arc.bIdx != null
      ? [
          { hubSlug: arc.hubSlug, idx: arc.aIdx },
          { hubSlug: arc.hubSlug, idx: arc.bIdx },
        ]
      : [{ hubSlug: arc.hubSlug, idx: arc.aIdx }];
  await parkCast(ctx, {
    cast,
    kind: 'arc-beat',
    venue,
    reason: `${arc.title} — ${label}`,
    sourceId: String(arc._id),
    simMinute: simMin,
    now,
  });
}

export const applyTick = internalMutation({
  args: {
    beats: v.array(
      v.object({
        arcId: v.id('geoArcs'),
        beat: v.string(),
        /** The venue the beat text names, resolved from real hub places. */
        place: v.optional(v.string()),
        placeId: v.optional(v.string()),
        placeKind: v.optional(v.string()),
      }),
    ),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    // The same clock the screen renders: an anchored town must move people at its own minute.
    const simMin = await currentSimMinute(ctx, now);
    for (const { arcId, beat, place, placeId, placeKind } of args.beats) {
      const arc = await ctx.db.get(arcId);
      if (!arc || arc.status !== 'active') continue;
      const stages = ARC_STAGES[isArcKind(arc.kind) ? arc.kind : 'career'];
      // Resolve any beat that never made it into a conversation.
      await resolveStaleBeat(ctx, arc, simMin, now);
      const nextStage = arc.stage + 1;
      const venue = place ? { name: place, id: placeId, kind: placeKind } : undefined;
      if (nextStage >= stages.length) {
        await completeArc(ctx, arc, beat, simMin, now);
        await parkArcCast(ctx, arc, 'finale', venue, simMin, now);
      } else {
        await ctx.db.patch(arc._id, {
          stage: nextStage,
          stageName: stages[nextStage],
          beat,
          beatReady: true,
          progress: arcProgress(nextStage, stages.length),
          lastAdvancedAt: now,
        });
        await parkArcCast(ctx, arc, stages[nextStage], venue, simMin, now);
      }
    }
    const seeded = await seedArcs(ctx, now);
    return { applied: args.beats.length, seeded };
  },
});

export const tick = internalAction({
  args: {},
  handler: async (ctx): Promise<{ advanced: number; seeded: number }> => {
    const batch = await ctx.runQuery(internal.geo.arc.dueArcs, {});
    const beats: {
      arcId: Doc<'geoArcs'>['_id'];
      beat: string;
      place?: string;
      placeId?: string;
      placeKind?: string;
    }[] = [];
    for (const g of batch.grounding) {
      const kind = isArcKind(g.arc.kind) ? g.arc.kind : 'career';
      const placeName = beatPlace(g, kind);
      // Only a real hub place can host the cast: a bare city name has no coordinates,
      // and `positionAt` would fall back to home while the card claimed the city.
      const place = placeName ? g.hub?.places.find((p) => p.name === placeName) : undefined;
      beats.push({
        arcId: g.arc._id,
        beat: await composeBeat(g, ctx),
        ...(place ? { place: place.name } : {}),
        ...(place?.id ? { placeId: place.id } : {}),
        ...(place?.kind ? { placeKind: place.kind } : {}),
      });
    }
    const res = await ctx.runMutation(internal.geo.arc.applyTick, { beats });
    return { advanced: beats.length, seeded: res.seeded };
  },
});
