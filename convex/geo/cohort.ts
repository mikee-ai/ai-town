import { v } from 'convex/values';
import {
  mutation,
  query,
  type DatabaseReader,
  type DatabaseWriter,
} from '../_generated/server';
import { requireAdminToken, writeAudit } from './admin';
import {
  CHARACTER_COUNT,
  characterWorkspacePaths,
  DEFAULT_MEMORY_MB,
  type IpClass,
} from './characterComputersLogic';
import {
  summarizeCohortStatus,
  validateCohortChannels,
  type ResidentReadinessInput,
} from './cohortLogic';

const DEFAULT_IMAGE = 'agent0ai/agent-zero:latest';
const DEFAULT_CPUS = 0.5;
const BOUNDED_MAIL_SCAN = 2000;

export const cohortHandlers = {
  async getCohortStatus(
    db: DatabaseReader,
    args: { hubSlug?: string; channels?: number[] },
  ) {
    const scopedChannels =
      args.channels && args.channels.length > 0 ? validateCohortChannels(args.channels) : undefined;
    const hubFilter = args.hubSlug?.trim() || undefined;

    const [hubs, computers, devices, gmails] = await Promise.all([
      db.query('hubs').collect(),
      db.query('characterComputers').collect(),
      db.query('characterDevices').collect(),
      db.query('characterGmails').collect(),
    ]);

    let residentsRaw: any[];
    if (scopedChannels) {
      const fetched = await Promise.all(
        scopedChannels.map((ch) =>
          db
            .query('townsfolk')
            .withIndex('channel', (q) => q.eq('channelNumber', ch))
            .first(),
        ),
      );
      residentsRaw = fetched.filter(Boolean);
    } else if (hubFilter) {
      residentsRaw = await db
        .query('townsfolk')
        .withIndex('hub', (q) => q.eq('hubSlug', hubFilter))
        .collect();
    } else {
      residentsRaw = await db.query('townsfolk').withIndex('channel').order('asc').collect();
    }

    if (hubFilter) {
      residentsRaw = residentsRaw.filter((r) => r.hubSlug === hubFilter);
    }

    let outboxRows: any[] = [];
    let commsRows: any[] = [];
    if (scopedChannels) {
      const [outboxPerCh, commsPerCh] = await Promise.all([
        Promise.all(
          scopedChannels.map((ch) =>
            db
              .query('stalwartOutbox')
              .withIndex('channelNumber', (q) => q.eq('channelNumber', ch))
              .take(1),
          ),
        ),
        Promise.all(
          scopedChannels.map((ch) =>
            db
              .query('characterComms')
              .withIndex('channelNum', (q) => q.eq('channelNumber', ch))
              .take(1),
          ),
        ),
      ]);
      outboxRows = outboxPerCh.flat();
      commsRows = commsPerCh.flat();
    } else {
      const [outboxSample, commsSample] = await Promise.all([
        db.query('stalwartOutbox').order('desc').take(BOUNDED_MAIL_SCAN),
        db.query('characterComms').order('desc').take(BOUNDED_MAIL_SCAN),
      ]);
      outboxRows = outboxSample;
      commsRows = commsSample;
    }

    const computerByChannel = new Map<number, any>();
    for (const c of computers as any[]) {
      if (typeof c.channelNumber === 'number') {
        computerByChannel.set(c.channelNumber, c);
      }
    }

    const deviceByKey = new Map<string, any>();
    for (const d of devices as any[]) {
      if (d.hubSlug !== undefined && d.idx !== undefined) {
        deviceByKey.set(`${d.hubSlug}:${d.idx}`, d);
      }
    }

    const gmailByKey = new Map<string, any>();
    for (const g of gmails as any[]) {
      if (
        g.hubSlug !== undefined &&
        g.idx !== undefined &&
        g.warmupStatus !== 'unassigned' &&
        g.warmupStatus !== 'retired'
      ) {
        gmailByKey.set(`${g.hubSlug}:${g.idx}`, g);
      }
    }

    const outboxChannels = new Set<number>();
    for (const o of outboxRows) {
      if (typeof o.channelNumber === 'number') outboxChannels.add(o.channelNumber);
    }
    const commsChannels = new Set<number>();
    for (const cm of commsRows) {
      if (typeof cm.channelNumber === 'number') commsChannels.add(cm.channelNumber);
    }

    const hubOrderBySlug = new Map(hubs.map((h: any) => [h.slug, h.order ?? 0]));
    const residentInputs: ResidentReadinessInput[] = residentsRaw.map((r) => {
      const ch =
        typeof r.channelNumber === 'number'
          ? r.channelNumber
          : (hubOrderBySlug.get(r.hubSlug) ?? 0) * 108 + r.idx + 1;
      const key = `${r.hubSlug}:${r.idx}`;
      return {
        channelNumber: ch,
        hubSlug: r.hubSlug,
        idx: r.idx,
        name: r.name,
        locationHistoryAttached: r.locationHistoryAttached,
        googleCalendarId: r.googleCalendarId,
        contactEmail: r.contactEmail,
        androidDeviceAttached: r.androidDeviceAttached,
        computer: computerByChannel.get(ch) ?? null,
        device: deviceByKey.get(key) ?? null,
        gmail: gmailByKey.get(key) ?? null,
        hasStalwartOutbox: outboxChannels.has(ch),
        hasChannelComm: commsChannels.has(ch),
      };
    });

    const filteredHubs = hubFilter ? hubs.filter((h: any) => h.slug === hubFilter) : hubs;
    return summarizeCohortStatus({
      hubs: filteredHubs,
      residents: residentInputs,
      computers,
      includePerChannel: Boolean(scopedChannels || hubFilter),
    });
  },

  async onboardCohort(
    db: DatabaseWriter,
    args: {
      channels?: unknown;
      hubSlug?: string;
      count?: number;
      dryRun?: boolean;
      actor?: string;
      nowMs?: number;
    },
  ) {
    let validChannels: number[];
    let hubSlugFilter: string | undefined;
    let countLimit: number | undefined;

    if (args.channels !== undefined) {
      validChannels = validateCohortChannels(args.channels);
    } else if (args.hubSlug !== undefined || args.count !== undefined) {
      if (args.hubSlug !== undefined) {
        const trimmed = typeof args.hubSlug === 'string' ? args.hubSlug.trim() : '';
        if (!trimmed) {
          throw new Error('hubSlug must be a non-empty string');
        }
        hubSlugFilter = trimmed;
      }
      if (args.count !== undefined) {
        if (
          typeof args.count !== 'number' ||
          !Number.isInteger(args.count) ||
          args.count < 1 ||
          args.count > CHARACTER_COUNT
        ) {
          throw new Error(`count must be a positive integer in 1..${CHARACTER_COUNT}`);
        }
        countLimit = args.count;
      }

      const hubs = await db.query('hubs').collect();
      const hubOrderBySlug = new Map(hubs.map((h: any) => [h.slug, h.order ?? 0]));

      let candidateResidents: any[];
      if (hubSlugFilter) {
        const hubKnown = hubs.some((h: any) => h.slug === hubSlugFilter);
        candidateResidents = await db
          .query('townsfolk')
          .withIndex('hub', (q) => q.eq('hubSlug', hubSlugFilter!))
          .collect();
        if (!hubKnown && candidateResidents.length === 0) {
          throw new Error(`Unknown hubSlug: ${hubSlugFilter}`);
        }
      } else {
        candidateResidents = await db
          .query('townsfolk')
          .withIndex('channel')
          .order('asc')
          .collect();
      }

      const existingComputers = await db.query('characterComputers').collect();
      const existingChannels = new Set<number>();
      for (const c of existingComputers as any[]) {
        if (typeof c.channelNumber === 'number') {
          existingChannels.add(c.channelNumber);
        }
      }

      const seen = new Set<number>();
      const unprovisioned: number[] = [];
      const alreadyProvisioned: number[] = [];
      for (const r of candidateResidents as any[]) {
        const ch =
          typeof r.channelNumber === 'number'
            ? r.channelNumber
            : (hubOrderBySlug.get(r.hubSlug) ?? 0) * 108 + r.idx + 1;
        if (!Number.isInteger(ch) || ch < 1 || ch > CHARACTER_COUNT || seen.has(ch)) {
          continue;
        }
        seen.add(ch);
        if (existingChannels.has(ch)) alreadyProvisioned.push(ch);
        else unprovisioned.push(ch);
      }

      unprovisioned.sort((a, b) => a - b);
      alreadyProvisioned.sort((a, b) => a - b);
      const prioritized = [...unprovisioned, ...alreadyProvisioned];
      validChannels = countLimit !== undefined ? prioritized.slice(0, countLimit) : prioritized;
    } else {
      throw new Error(
        `channels must be a non-empty array of integers in 1..${CHARACTER_COUNT}, or provide hubSlug/count`,
      );
    }

    const dryRun = Boolean(args.dryRun);
    const nowMs = args.nowMs ?? Date.now();

    const results: Array<{
      channelNumber: number;
      slug: string;
      hubSlug: string;
      status: 'would_provision' | 'provisioned' | 'already_ready';
      computerStatus: string;
    }> = [];

    let provisioned = 0;
    let alreadyReady = 0;
    let wouldProvision = 0;

    for (const ch of validChannels) {
      const workspace = characterWorkspacePaths(ch);
      const existing = await db
        .query('characterComputers')
        .withIndex('channelNumber', (q) => q.eq('channelNumber', ch))
        .first();
      const resident = await db
        .query('townsfolk')
        .withIndex('channel', (q) => q.eq('channelNumber', ch))
        .first();

      const hubSlug = String(resident?.hubSlug ?? existing?.hubSlug ?? `hub-${Math.floor((ch - 1) / 108)}`);
      const idx = Number(resident?.idx ?? existing?.idx ?? (ch - 1) % 108);
      const characterName = String(resident?.name ?? existing?.characterName ?? workspace.slug);

      if (existing) {
        alreadyReady += 1;
        results.push({
          channelNumber: ch,
          slug: workspace.slug,
          hubSlug,
          status: 'already_ready',
          computerStatus: String(existing.status ?? 'idle'),
        });
        continue;
      }

      if (dryRun) {
        wouldProvision += 1;
        results.push({
          channelNumber: ch,
          slug: workspace.slug,
          hubSlug,
          status: 'would_provision',
          computerStatus: 'unprovisioned',
        });
        continue;
      }

      await db.insert('characterComputers', {
        hubSlug,
        idx,
        channelNumber: ch,
        characterName,
        slug: workspace.slug,
        baseDir: workspace.baseDir,
        status: 'idle',
        runtimeKind: 'agent_zero_ephemeral',
        image: DEFAULT_IMAGE,
        memoryMb: DEFAULT_MEMORY_MB,
        cpus: DEFAULT_CPUS,
        networkEnabled: true,
        ipClass: 'residential_home' as IpClass,
        totalJobs: 0,
        createdAt: nowMs,
        updatedAt: nowMs,
      });

      provisioned += 1;
      results.push({
        channelNumber: ch,
        slug: workspace.slug,
        hubSlug,
        status: 'provisioned',
        computerStatus: 'idle',
      });
    }

    if (!dryRun && validChannels.length > 0) {
      await writeAudit(db, {
        action: 'cohort_onboard',
        actor: args.actor ?? 'admin',
        details: {
          channels: validChannels,
          ...(hubSlugFilter ? { hubSlug: hubSlugFilter } : {}),
          ...(countLimit !== undefined ? { count: countLimit } : {}),
          provisioned,
          alreadyReady,
        },
        nowMs,
      });
    }

    return {
      ok: true as const,
      dryRun,
      requested: validChannels.length,
      provisioned,
      alreadyReady,
      ...(dryRun ? { wouldProvision } : {}),
      results,
    };
  },
};

export const getCohortStatus = query({
  args: {
    token: v.string(),
    hubSlug: v.optional(v.string()),
    channels: v.optional(v.array(v.number())),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return await cohortHandlers.getCohortStatus(ctx.db, {
      hubSlug: args.hubSlug,
      channels: args.channels,
    });
  },
});

export const onboardCohort = mutation({
  args: {
    token: v.string(),
    channels: v.optional(v.array(v.any())),
    hubSlug: v.optional(v.string()),
    count: v.optional(v.number()),
    dryRun: v.optional(v.boolean()),
    actor: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return await cohortHandlers.onboardCohort(ctx.db, {
      channels: args.channels,
      hubSlug: args.hubSlug,
      count: args.count,
      dryRun: args.dryRun,
      actor: args.actor,
    });
  },
});
