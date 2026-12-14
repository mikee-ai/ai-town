import { v } from 'convex/values';
import { internal } from '../_generated/api';
import { internalAction, internalQuery } from '../_generated/server';
import { Doc } from '../_generated/dataModel';
import { dayScheduleFor, statusAt } from './geometry';
import { facetsFor } from './lifeShapes';
import { easternMinute } from './sim';
import { TINY_MODEL_DEFAULT } from './tinyLlm';
import { buildDayPlan, nightDutyFor, townClock } from './dayPlan';
import { buildHome, classifyArchetype } from './schedules';
import hubData from '../../data/geo/hubs.json';

/**
 * Read-only proof surface. Nothing here decides anything: the timeline comes from
 * `statusAt` walking the persisted townsfolk row, and the ticks come from calling the
 * real `geo/life:pulseResidents` action once per hour.
 */

type Block = { from: number; until: number; state: string; place: string; activity: string };

export const residentDay = internalQuery({
  args: { hubSlug: v.string(), idx: v.number(), atMinute: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const agent: Doc<'townsfolk'> | null = await ctx.db
      .query('townsfolk')
      .withIndex('hubIdx', (q) => q.eq('hubSlug', args.hubSlug).eq('idx', args.idx))
      .unique();
    if (!agent) throw new Error(`No seeded resident ${args.hubSlug}/${args.idx}`);

    const simMin = args.atMinute ?? easternMinute(Date.now());
    const dayNumber = Math.floor(simMin / 1440);
    const facets = facetsFor(agent.idx);

    const blocks: Block[] = [];
    let cur: Block | null = null;
    for (let m = 0; m < 1440; m++) {
      const st = statusAt(agent, m, dayNumber);
      const place =
        st.state === 'at'
          ? st.placeName
          : st.state === 'walking'
            ? `walking to ${st.toName}`
            : agent.homeName;
      const activity =
        st.state === 'walking' ? `on the way from ${st.fromName}` : (st.activity ?? '');
      if (cur && cur.state === st.state && cur.place === place && cur.activity === activity) {
        cur.until = m + 1;
      } else {
        if (cur) blocks.push(cur);
        cur = { from: m, until: m + 1, state: st.state, place, activity };
      }
    }
    if (cur) blocks.push(cur);

    return {
      agentId: agent._id as string,
      name: agent.name,
      age: agent.age,
      role: agent.role,
      homeName: agent.homeName,
      channelNumber: agent.channelNumber ?? 0,
      hubSlug: agent.hubSlug,
      hubName: agent.hubName,
      shape: facets.shape,
      bigFive: facets.bigFive,
      derived: {
        punctuality: facets.punctuality,
        planChangesPerDay: facets.planChangesPerDay,
        socialTicksPerHour: facets.socialTicksPerHour,
        novelStopChance: facets.novelStopChance,
        interruptChance: facets.interruptChance,
      },
      persistedStops: (agent.day ?? []).length,
      dayNumber,
      blocks,
    };
  },
});

export interface PulseResidentsVerifyArgs {
  targets: Array<{ hubSlug: string; idx: number }>;
  atMinute: number;
  dryRun: true;
  collect: true;
  forceWatched: true;
}

export interface VerifyDayResult {
  dayNumber: number;
  dayBase: number;
  hours: [number, number];
  ticks: any[];
  tally: {
    chooseCalls: number;
    parseMisses: number;
    driftOverrides: number;
    voiceCalls: number;
    voiceOk: number;
    voiceBlocked: number;
    asleepSkipped: number;
    reasons: Record<string, number>;
    models: Record<string, number>;
  };
  errors: string[];
  tickFunction: string;
  contextFunction: string;
  config: {
    fastModel: string;
    fastUrl: string;
    heroModel: string;
  };
}

export async function executeVerifyDay(
  args: {
    hubSlug: string;
    idx: number;
    atMinute?: number;
    fromHour?: number;
    toHour?: number;
    nowMs?: number;
  },
  runPulse: (pulseArgs: PulseResidentsVerifyArgs) => Promise<any>,
): Promise<VerifyDayResult> {
  const simMin = args.atMinute ?? easternMinute(args.nowMs ?? Date.now());
  const dayNumber = Math.floor(simMin / 1440);
  const dayBase = dayNumber * 1440;
  const from = Math.max(0, Math.min(24, Math.floor(args.fromHour ?? 0)));
  const to = Math.max(from, Math.min(24, Math.floor(args.toHour ?? 24)));

  const ticks: any[] = [];
  const errors: string[] = [];
  const tally = {
    chooseCalls: 0,
    parseMisses: 0,
    driftOverrides: 0,
    voiceCalls: 0,
    voiceOk: 0,
    voiceBlocked: 0,
    asleepSkipped: 0,
    reasons: {} as Record<string, number>,
    models: {} as Record<string, number>,
  };

  for (let h = from; h < to; h++) {
    const res = await runPulse({
      targets: [{ hubSlug: args.hubSlug, idx: args.idx }],
      atMinute: dayBase + h * 60 + 17,
      dryRun: true,
      collect: true,
      forceWatched: true,
    });
    if (!res || !res.ok) {
      errors.push(`h${h}: ${res?.reason ?? res?.error ?? 'failed'}`);
      continue;
    }
    if (!res.ticks || !res.ticks.length) {
      tally.asleepSkipped += 1;
      continue;
    }
    ticks.push(...res.ticks);
    const t = res.tally ?? {};
    for (const k of ['chooseCalls', 'parseMisses', 'driftOverrides', 'voiceCalls', 'voiceOk', 'voiceBlocked'] as const) {
      tally[k] += t[k] ?? 0;
    }
    for (const [rk, rv] of Object.entries(t.reasons ?? {})) {
      tally.reasons[rk] = (tally.reasons[rk] ?? 0) + (rv as number);
    }
    for (const [mk, mv] of Object.entries(t.models ?? {})) {
      tally.models[mk] = (tally.models[mk] ?? 0) + (mv as number);
    }
  }

  return {
    dayNumber,
    dayBase,
    hours: [from, to] as [number, number],
    ticks,
    tally,
    errors,
    tickFunction: 'geo/life:pulseResidents (one resident per call, dryRun)',
    contextFunction: 'geo/life:pulseContext (reads townsfolk/residentState rows)',
    config: {
      fastModel: process.env.FAST_LLM_MODEL || TINY_MODEL_DEFAULT,
      fastUrl: process.env.FAST_LLM_API_URL ?? '',
      heroModel: process.env.LLM_MODEL ?? '',
    },
  };
}

export const verifyDay = internalAction({
  args: {
    hubSlug: v.string(),
    idx: v.number(),
    atMinute: v.optional(v.number()),
    fromHour: v.optional(v.number()),
    toHour: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<VerifyDayResult> => {
    return executeVerifyDay(args, (pulseArgs) =>
      ctx.runAction(internal.geo.life.pulseResidents, pulseArgs),
    );
  },
});

/**
 * Everyone in the hub who is not asleep at a given minute, with the activity that
 * explains why. Reads seeded rows only; `statusAt` does the deciding.
 */
export const nightRoster = internalQuery({
  args: { hubSlug: v.string(), atMinute: v.optional(v.number()), minute: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const simMin = args.atMinute ?? easternMinute(Date.now());
    const dayNumber = Math.floor(simMin / 1440);
    const m = args.minute ?? 180;
    const agents = await ctx.db
      .query('townsfolk')
      .withIndex('hubIdx', (q) => q.eq('hubSlug', args.hubSlug))
      .collect();

    const awake: any[] = [];
    for (const agent of agents) {
      const st = statusAt(agent, m, dayNumber);
      const activity = st.state === 'walking' ? 'walking' : (st.activity ?? '');
      const asleep = st.state === 'home' && SLEEPING.test(activity);
      if (asleep) continue;
      awake.push({
        idx: agent.idx,
        name: agent.name,
        state: st.state,
        place: st.state === 'at' ? st.placeName : st.state === 'walking' ? 'walking' : agent.homeName,
        activity,
      });
    }
    return { total: agents.length, minute: m, dayNumber, awake };
  },
});

/* ------------------------------------------------------------------ */
/* Plan audit: every persisted row checked against the builder.        */
/* ------------------------------------------------------------------ */

/** Order-insensitive JSON, so a stored row compares equal to a fresh plan. */
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') {
    const obj = v as Record<string, unknown>;
    return Object.fromEntries(Object.keys(obj).sort().map((k) => [k, canonical(obj[k])]));
  }
  return v;
}

const SLEEPING = /^(asleep|sleeping|resting)/i;

const LEGACY_PLAN_TOKENS = [
  'making coffee & checking the morning forecast',
  'cooking a late dinner & reading before bed',
  'slow weekend morning with coffee on the porch',
  'listening to music & winding down',
];

export const planAudit = internalQuery({
  args: { hubSlug: v.string(), atMinute: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const simMin = args.atMinute ?? easternMinute(Date.now());
    const dayNumber = Math.floor(simMin / 1440);
    const agents = await ctx.db
      .query('townsfolk')
      .withIndex('hubIdx', (q) => q.eq('hubSlug', args.hubSlug))
      .collect();
    const hub = hubData.hubs.find((h) => h.slug === args.hubSlug);

    const firstActivities = new Map<string, number>();
    const roster: Array<{
      idx: number;
      name: string;
      shape: string;
      state: string;
      place: string;
      activity: string;
    }> = [];
    let missingActivity = 0;
    let legacyRows = 0;
    let homeGapPairs = 0;
    let selfWalks = 0;
    let weekdayMismatch = 0;
    let weekendMismatch = 0;
    const homePairs: Array<{
      idx: number;
      name: string;
      shape: string;
      cause: string | null;
      from: string;
      to: string;
      minutes: number;
      firstActivity: string;
      secondActivity: string;
      transition: string;
      justified: boolean;
      justification: string;
    }> = [];

    for (const agent of agents) {
      const day = agent.day ?? [];
      if (day.some((s) => !s.activity || !String(s.activity).trim())) missingActivity += 1;

      const shape = facetsFor(agent.idx).shape.id;
      // Adjacent home blocks: only a night-duty window at home can explain them.
      const duty = nightDutyFor(agent.idx);
      for (let i = 1; i < day.length; i++) {
        const prev = day[i - 1];
        const cur = day[i];
        if (prev.kind !== 'home' || cur.kind !== 'home') continue;
        const inHomeDuty = (m: number) =>
          Boolean(duty?.windows.some((w) => w.where === 'home' && m >= w.from && m < w.to));
        const justified = inHomeDuty(prev.arrive) || inHomeDuty(cur.arrive);
        const firstAwake = !SLEEPING.test(String(prev.activity ?? ''));
        const secondAsleep = SLEEPING.test(String(cur.activity ?? ''));
        homePairs.push({
          idx: agent.idx,
          name: agent.name,
          shape,
          cause: duty?.cause ?? null,
          from: townClock(prev.arrive),
          to: townClock(cur.arrive),
          minutes: cur.arrive - prev.depart,
          firstActivity: prev.activity ?? '',
          secondActivity: cur.activity ?? '',
          transition: firstAwake && secondAsleep ? 'awake→asleep' : firstAwake ? 'awake→awake' : 'asleep→awake',
          justified,
          justification: justified
            ? `night duty ${duty?.slot ?? '?'} — ${duty?.cause}; ${prev.activity} → ${cur.activity}`
            : 'no night-duty window covers this pair',
        });
      }

      const blob = JSON.stringify([day, agent.weekendDay ?? []]);
      if (LEGACY_PLAN_TOKENS.some((t) => blob.includes(t))) legacyRows += 1;

      const firstAct = day[0]?.activity ?? '(missing)';
      firstActivities.set(firstAct, (firstActivities.get(firstAct) ?? 0) + 1);

      if (hub) {
        const home = buildHome(hub, agent.idx);
        const archetype = classifyArchetype(agent.role, agent.traits ?? [], agent.idx);
        const expected = buildDayPlan({
          hub,
          idx: agent.idx,
          archetype,
          role: agent.role,
          workplace: agent.workplace ?? hub.city,
          homeName: home.homeName,
          isWeekend: false,
        });
        if (JSON.stringify(canonical(expected.day)) !== JSON.stringify(canonical(day))) {
          weekdayMismatch += 1;
        }
        if (
          JSON.stringify(canonical(expected.weekendDay)) !==
          JSON.stringify(canonical(agent.weekendDay ?? []))
        ) {
          weekendMismatch += 1;
        }
      }

      // Derived timeline: a gap between two stops must never be a walk from a place to itself.
      const stops = dayScheduleFor(agent, dayNumber);
      for (let i = 1; i < stops.length; i++) {
        const prev = stops[i - 1];
        const cur = stops[i];
        if (cur.arrive <= prev.depart) continue;
        if (prev.kind === 'home' && cur.kind === 'home') homeGapPairs += 1;
        const mid = Math.floor((prev.depart + cur.arrive) / 2);
        const st = statusAt(agent, mid, dayNumber);
        if (st.state === 'walking' && st.fromName === st.toName) selfWalks += 1;
      }

      const st = statusAt(agent, 180, dayNumber);
      const activity = st.state === 'walking' ? 'walking' : (st.activity ?? '');
      const asleep = st.state === 'home' && SLEEPING.test(activity);
      if (asleep) continue;
      roster.push({
        idx: agent.idx,
        name: agent.name,
        shape,
        state: st.state,
        place:
          st.state === 'at' ? st.placeName : st.state === 'walking' ? 'walking' : agent.homeName,
        activity,
      });
    }

    return {
      hubSlug: args.hubSlug,
      dayNumber,
      minute: 180,
      builder: 'convex/geo/dayPlan:buildDayPlan',
      residents: agents.length,
      weekdayMismatch,
      weekendMismatch,
      missingActivity,
      legacyTemplateRows: legacyRows,
      homeGapPairs,
      adjacentHomeBlocks: homePairs.length,
      adjacentHomeGaps: homePairs.filter((p) => p.minutes > 0).length,
      adjacentHomeOverlaps: homePairs.filter((p) => p.minutes < 0).length,
      awakeToAsleepPairs: homePairs.filter((p) => p.transition === 'awake→asleep').length,
      unexplainedHomePairs: homePairs.filter((p) => !p.justified).length,
      homePairs,
      selfWalks,
      distinctFirstActivities: firstActivities.size,
      firstActivities: [...firstActivities.entries()].sort((a, b) => b[1] - a[1]),
      awake: roster.length,
      roster,
    };
  },
});
