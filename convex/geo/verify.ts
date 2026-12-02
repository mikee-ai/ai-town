import { v } from 'convex/values';
import { internal } from '../_generated/api';
import { internalAction, internalQuery } from '../_generated/server';
import { Doc } from '../_generated/dataModel';
import { statusAt } from './geometry';
import { facetsFor } from './lifeShapes';
import { easternMinute } from './sim';
import { TINY_MODEL_DEFAULT } from './tinyLlm';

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
      // life.ts optional args are added by Worker 2; keep exact typed payload here.
      (ctx.runAction as any)(internal.geo.life.pulseResidents, pulseArgs),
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
      const asleep = st.state === 'home' && /^(asleep|sleeping|resting)/i.test(activity);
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
