import { cronJobs } from 'convex/server';
import { DELETE_BATCH_SIZE, IDLE_WORLD_TIMEOUT, VACUUM_MAX_AGE } from './constants';
import { internal } from './_generated/api';
import { internalMutation } from './_generated/server';
import { TableNames } from './_generated/dataModel';
import { v } from 'convex/values';

const crons = cronJobs();

crons.interval(
  'stop inactive worlds',
  { seconds: IDLE_WORLD_TIMEOUT / 1000 },
  internal.world.stopInactiveWorlds,
);

crons.interval('restart dead worlds', { seconds: 60 }, internal.world.restartDeadWorlds);

crons.daily('vacuum old entries', { hourUTC: 4, minuteUTC: 20 }, internal.crons.vacuumOldEntries);

// AI Town · Carolinas: rich pair conversation every 2 minutes (paced for macmini tiny-llm-proxy).
crons.interval('town conversations', { seconds: 120 }, internal.geo.sim.pickConversation, {});

// AI Town · Carolinas: fast background Life Pulse (thoughts, actions, SMS/posts/diary) prioritizing watched TV channels.
crons.interval('life pulse', { seconds: 150 }, internal.geo.life.runLifePulse, {});

// AI Town · Carolinas: live Open-Meteo Carolinas weather across all 15 hubs.
crons.interval('sync carolinas weather', { minutes: 30 }, internal.geo.weather.syncAll, {});

// AI Town · Carolinas: gently upgrade remaining baseline personas via LLM when idle.
crons.interval('enrich resident personas', { minutes: 10 }, internal.geo.life.enrichNextPersona, {});

// Daily paginated stats recount so geo/queries:stats stays O(1) and accurate.
crons.daily('recount town stats', { hourUTC: 4, minuteUTC: 35 }, internal.geo.sim.recountStats, {});

// C1 - hourly sweep: generate missing episode titles for currently-watched channels.
crons.interval('episode sweep', { minutes: 60 }, internal.geo.showbiz.sweepEpisodes, {});

// C2 - viewership decay: recount live sessions + prune stale ones every 45s.
crons.interval('viewership decay', { seconds: 45 }, internal.geo.viewers.decayViewership, {});

// B1 - "Reflections on yesterday": rotate 1 resident per ~15 min tick (paced for macmini proxy).
crons.interval('yesterday reflections', { minutes: 15 }, internal.geo.reflect.reflectTick, {});

// B2 - evolving life goals: evolve ONE resident's goal per ~10 min tick.
crons.interval('evolve life goals', { minutes: 10 }, internal.geo.life.evolveGoalTick, {});

// E1 - World Director storylines: advance due beats every 30 min.
crons.interval('world director storylines', { minutes: 30 }, internal.geo.director.tick, {});

// D3 - town polls: close expired polls (applies winning option as producer nudge) + daily auto-seed.
crons.interval('close town polls', { minutes: 10 }, internal.geo.polls.closeExpiredPolls, {});
crons.daily('seed town polls', { hourUTC: 8, minuteUTC: 30 }, internal.geo.polls.seedDailyPolls, {});

// B5 - nightly diary consolidation: ≤10/hub/night rotating subset, dedupe-guarded.
crons.daily('nightly diaries', { hourUTC: 8, minuteUTC: 30 }, internal.geo.nightdiary.nightDiaryTick, {});

// B3 - advance resident story arcs (romance/career/rivalry/family beats).
crons.interval('story arcs', { minutes: 20 }, internal.geo.arc.tick, {});

// D2 - prune expired watch parties (20-min idle TTL, 4h lifetime cap).
crons.interval('prune watch parties', { minutes: 10 }, internal.geo.parties.pruneParties, {});

// Google Location History: rotate across hubs every 5 min, refreshing live GPS fixes & Timeline checkpoints.
crons.interval(
  'sync location history',
  { minutes: 5 },
  internal.geo.locationHistory.syncLocationHistoryTick,
  {},
);

// Real Gmail IMAPS Inbox Poller: rotate up to 3 connected active/warming Gmails every 5 min (no-op when 0 connected).
crons.interval(
  'poll connected character gmails',
  { minutes: 5 },
  internal.geo.realCommsNode.pollConnectedGmailsTick,
  {},
);

// Stale SMS outbox & approved Gmail reply recovery every 5 min.
crons.interval(
  'recover stale comms',
  { minutes: 5 },
  internal.geo.realComms.recoverStaleCommsTick,
  {},
);

// Daily retention sweep: prune characterLocationHistory rows older than 30 days.
crons.daily(
  'prune old location history',
  { hourUTC: 4, minuteUTC: 50 },
  internal.geo.locationHistory.pruneOldLocationHistoryTick,
  {},
);

// Daily 21-day Gmail warmup graduation sweep & SIM refill / 45-day keep-alive alerting.
crons.daily(
  'advance gmail warmup stages',
  { hourUTC: 13, minuteUTC: 15 },
  (internal.geo as any).operatorAlerts.advanceGmailWarmupTick,
  {},
);

crons.daily(
  'sim keepalive and refill sweep',
  { hourUTC: 13, minuteUTC: 30 },
  (internal.geo as any).operatorAlerts.simKeepAliveAndRefillTick,
  {},
);

// Autonomy wave 2: reclaim computer jobs stuck past (timeoutSec + 60s) and idle their PC.
crons.interval(
  'reclaim stale computer jobs',
  { minutes: 10 },
  (internal.geo as any).characterComputers.reclaimStaleComputerJobsInternal,
  {},
);

// Autonomy wave 2: requeue Stalwart outbox rows claimed >10 min ago by a dead mail daemon.
crons.interval(
  'reclaim stale stalwart claims',
  { minutes: 10 },
  (internal.geo as any).stalwartOutbox.reclaimStaleStalwartClaimsInternal,
  {},
);

// AI Town · Carolinas: real Carolinas local feeds (NWS alerts, NCDOT/SCDOT traffic, local RSS).
crons.interval(
  'sync carolinas local feeds',
  { minutes: 15 },
  (internal.geo as any).localFeeds.syncAll,
  {},
);

// Community Desk: sync real local threads, reconcile sends, draft up to 3 resident comments.
// Drafts never send themselves — approval is an operator action in /admin.
crons.interval(
  'community desk sweep',
  { minutes: 45 },
  (internal.geo as any).community.communityTick,
  {},
);

// Town Square: open forum threads on fresh real stories and add resident voices.
// Entirely local to aitown.tv — seedThreads/reactToRecentThreads only read
// `communityThreads` and `localFeedItems`; they never post to external systems.
crons.interval(
  'town forum sweep',
  { minutes: 45 },
  (internal.geo as any).townForum.townForumTick,
  {},
);

export default crons;

const TablesToVacuum: TableNames[] = [
  'inputs',
  'memories',
  'memoryEmbeddings',
];

export const vacuumOldEntries = internalMutation({
  args: {},
  handler: async (ctx) => {
    const before = Date.now() - VACUUM_MAX_AGE;
    for (const tableName of TablesToVacuum) {
      const exists = await ctx.db
        .query(tableName)
        .withIndex('by_creation_time', (q) => q.lt('_creationTime', before))
        .first();
      if (exists) {
        await ctx.scheduler.runAfter(0, internal.crons.vacuumTable, {
          tableName,
          before,
          cursor: null,
          soFar: 0,
        });
      }
    }
  },
});

export const vacuumTable = internalMutation({
  args: {
    tableName: v.string(),
    before: v.number(),
    cursor: v.union(v.string(), v.null()),
    soFar: v.number(),
  },
  handler: async (ctx, { tableName, before, cursor, soFar }) => {
    const results = await ctx.db
      .query(tableName as TableNames)
      .withIndex('by_creation_time', (q) => q.lt('_creationTime', before))
      .paginate({ cursor, numItems: DELETE_BATCH_SIZE });
    for (const row of results.page) {
      await ctx.db.delete(row._id);
    }
    if (!results.isDone) {
      await ctx.scheduler.runAfter(0, internal.crons.vacuumTable, {
        tableName,
        before,
        soFar: results.page.length + soFar,
        cursor: results.continueCursor,
      });
    }
  },
});
