import { v } from 'convex/values';
import {
  internalMutation,
  mutation,
  query,
  type DatabaseReader,
  type DatabaseWriter,
} from '../_generated/server';
import { requireAdminToken, resolveResident } from './admin';
import {
  canLaunchCharacterComputer,
  canQueueCharacterComputer,
  characterWorkspacePaths,
  DEFAULT_MEMORY_MB,
  DEFAULT_TIMEOUT_SEC,
  MAX_CONCURRENT_COMPUTERS,
  MAX_MEMORY_WRITEBACK_CHARS,
  nextJobStatus,
  normalizeMemoryWritebacks,
  sanitizeCharacterfileForSeed,
  stripMarkdownSecrets,
  validateComputerJobRequest,
  type ComputerJobEvent,
  type ComputerJobStatus,
  type IpClass,
  type MemoryWritebackInput,
} from './characterComputersLogic';
import { deriveVoiceProfile } from './groundedPresenceLogic';
import { scrubPublicCommsSummary } from './realComms';
import { bumpSimStats, easternMinute } from './sim';

/**
 * Per-Character Hibernating Computers — Convex handlers (US-002).
 *
 * A character computer is a persistent workspace row (`characterComputers`, one per
 * channel) plus a queue of ephemeral container jobs (`characterComputerJobs`).
 * Flow: enqueue -> claim (orchestrator daemon) -> complete.
 *
 * Every path is fail-closed: quarantine, concurrency (> 15 active), datacenter/VPN
 * egress, and invalid prompts/budgets are rejected before a job is inserted.
 */

const DEFAULT_IMAGE = 'agent0ai/agent-zero:latest';
const DEFAULT_CPUS = 0.5;
const MAX_OUTPUT_CHARS = 8000;
const MAX_ERROR_CHARS = 2000;
const DEFAULT_JOB_LIMIT = 30;
const MAX_JOB_LIMIT = 100;
/** A claim counts as stuck when it is older than the job's timeout plus this grace. */
const STALE_JOB_GRACE_SEC = 60;
/** A reclaimed job is retried once, then failed so it cannot wedge the pool. */
const MAX_RECLAIM_ATTEMPTS = 2;

function clampLimit(value: number | undefined): number {
  const n = Math.floor(value ?? DEFAULT_JOB_LIMIT);
  if (!Number.isFinite(n)) return DEFAULT_JOB_LIMIT;
  return Math.min(Math.max(n, 1), MAX_JOB_LIMIT);
}

async function countJobsByStatus(db: DatabaseReader, status: string): Promise<number> {
  const rows = await db
    .query('characterComputerJobs')
    .withIndex('status', (q) => q.eq('status', status))
    .collect();
  return rows.length;
}

/** Claimed and running jobs both occupy a container slot. */
async function activeJobCount(db: DatabaseReader): Promise<number> {
  return (await countJobsByStatus(db, 'claimed')) + (await countJobsByStatus(db, 'running'));
}

async function loadComputer(db: DatabaseReader, channelNumber: number): Promise<any> {
  return await db
    .query('characterComputers')
    .withIndex('channelNumber', (q) => q.eq('channelNumber', channelNumber))
    .first();
}

/**
 * Drops `user:pass@` from a bound proxy endpoint so a worker learns *which* proxy a
 * character uses without ever receiving the credential.
 */
function safeProxyRef(endpoint: string | undefined | null): string | null {
  if (!endpoint) return null;
  return String(endpoint).replace(/\/\/[^/@]*@/, '//');
}

/**
 * Egress metadata for the claimed job's character: a home exit IP and a credential-free
 * proxy reference when a `characterDevices` row is bound. Never returns secrets.
 */
async function loadEgressHint(db: DatabaseReader, channelNumber: number) {
  const device: any = await db
    .query('characterDevices')
    .withIndex('channel', (q) => q.eq('channelNumber', channelNumber))
    .first();
  if (!device) return null;
  const homeSignupExitIp = (device.homeSignupExitIp as string) ?? null;
  const proxyRef = safeProxyRef(device.proxyEndpoint as string | undefined);
  const egressMode = (device.egressMode as string) ?? null;
  if (!homeSignupExitIp && !proxyRef && !egressMode) return null;
  return { homeSignupExitIp, proxyRef, egressMode };
}

/** Lazily provisions the singleton computer row for a character (idempotent). */
async function ensureComputer(
  db: DatabaseWriter,
  resident: any,
  channelNumber: number,
  nowMs: number,
): Promise<any> {
  const existing = await loadComputer(db, channelNumber);
  if (existing) return existing;

  const workspace = characterWorkspacePaths(channelNumber);
  const doc = {
    hubSlug: resident.hubSlug as string,
    idx: resident.idx as number,
    channelNumber,
    characterName: resident.name as string,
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
  };
  const id = await db.insert('characterComputers', doc);
  return { _id: id, ...doc };
}

export const characterComputersHandlers = {
  async getCharacterComputerStatus(db: DatabaseReader, args: { channelNumber: number }) {
    const resident = await resolveResident(db, { channelNumber: args.channelNumber });
    const chNum = resident.channelNumber ?? Math.floor(args.channelNumber);
    const workspace = characterWorkspacePaths(chNum);
    const row = await loadComputer(db, chNum);

    return {
      ok: true as const,
      channelNumber: chNum,
      characterName: resident.name,
      hubSlug: resident.hubSlug,
      slug: workspace.slug,
      status: (row?.status as string) ?? 'idle',
      quarantined: row?.status === 'quarantined',
      workspace,
      runtime: {
        kind: (row?.runtimeKind as string) ?? 'agent_zero_ephemeral',
        image: (row?.image as string) ?? DEFAULT_IMAGE,
        memoryMb: (row?.memoryMb as number) ?? DEFAULT_MEMORY_MB,
        cpus: (row?.cpus as number) ?? DEFAULT_CPUS,
        networkEnabled: row?.networkEnabled !== false,
        ipClass: ((row?.ipClass as string) ?? 'residential_home') as IpClass,
      },
      activeJobId: (row?.activeJobId as string) ?? null,
      lastJobId: (row?.lastJobId as string) ?? null,
      lastBootAt: (row?.lastBootAt as number) ?? null,
      lastJobAt: (row?.lastJobAt as number) ?? null,
      totalJobs: (row?.totalJobs as number) ?? 0,
      activeJobs: await activeJobCount(db),
      queuedJobs: await countJobsByStatus(db, 'queued'),
      maxConcurrent: MAX_CONCURRENT_COMPUTERS,
    };
  },

  async enqueueComputerJob(
    db: DatabaseWriter,
    args: {
      channelNumber: number;
      prompt: string;
      mode?: string;
      timeoutSec?: number;
      memoryMb?: number;
      ipClass?: string;
      networkEnabled?: boolean;
      maxConcurrent?: number;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const validation = validateComputerJobRequest({
      prompt: args.prompt,
      mode: args.mode,
      timeoutSec: args.timeoutSec,
      memoryMb: args.memoryMb,
    });
    if (!validation.valid) {
      return { ok: false as const, error: validation.reasons.join('; '), reasons: validation.reasons };
    }

    const resident = await resolveResident(db, { channelNumber: args.channelNumber });
    const chNum = resident.channelNumber ?? Math.floor(args.channelNumber);
    const workspace = characterWorkspacePaths(chNum);
    const row = await ensureComputer(db, resident, chNum, nowMs);

    const effectiveIpClass = (args.ipClass ?? row.ipClass ?? 'residential_home') as IpClass;
    const effectiveNetworkEnabled = args.networkEnabled ?? row.networkEnabled !== false;

    const guard = canQueueCharacterComputer({
      isQuarantined: row.status === 'quarantined',
      ipClass: effectiveIpClass,
      networkEnabled: effectiveNetworkEnabled,
    });
    if (!guard.allowed) {
      return { ok: false as const, error: guard.reasons.join('; '), reasons: guard.reasons };
    }

    const existingJobs = await db
      .query('characterComputerJobs')
      .withIndex('channelNumber', (q) => q.eq('channelNumber', chNum))
      .collect();
    const jobId = `${workspace.slug}-job-${String(existingJobs.length + 1).padStart(4, '0')}`;
    const mode = args.mode ?? 'task';
    const timeoutSec = args.timeoutSec ?? DEFAULT_TIMEOUT_SEC;
    const memoryMb = args.memoryMb ?? DEFAULT_MEMORY_MB;

    await db.insert('characterComputerJobs', {
      jobId,
      hubSlug: resident.hubSlug,
      idx: resident.idx,
      channelNumber: chNum,
      prompt: args.prompt.trim(),
      mode,
      status: 'queued',
      timeoutSec,
      memoryMb,
      ipClass: effectiveIpClass,
      networkEnabled: effectiveNetworkEnabled,
      attempts: 0,
      createdAt: nowMs,
      updatedAt: nowMs,
    });

    return {
      ok: true as const,
      jobId,
      channelNumber: chNum,
      status: 'queued',
      mode,
      timeoutSec,
      memoryMb,
      ipClass: effectiveIpClass,
      networkEnabled: effectiveNetworkEnabled,
      workspace,
      createdAt: nowMs,
    };
  },

  async claimNextComputerJob(
    db: DatabaseWriter,
    args: {
      workerId: string;
      channelNumber?: number;
      maxConcurrent?: number;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const maxConcurrent = args.maxConcurrent ?? MAX_CONCURRENT_COMPUTERS;
    const active = await activeJobCount(db);
    if (active >= maxConcurrent) {
      return {
        ok: false as const,
        job: null,
        reason: `Concurrency limit reached (${active}/${maxConcurrent} active)`,
      };
    }

    let candidate: any = null;
    let candidateComputer: any = null;
    let blockedReason: string | null = null;
    if (args.channelNumber !== undefined) {
      const chNum = Math.floor(args.channelNumber);
      const rows = await db
        .query('characterComputerJobs')
        .withIndex('channelNumber', (q) => q.eq('channelNumber', chNum))
        .collect();
      const firstQueued =
        rows
          .filter((r) => r.status === 'queued')
          .sort((a, b) => a.createdAt - b.createdAt)[0] ?? null;
      if (firstQueued) {
        const comp = await loadComputer(db, firstQueued.channelNumber);
        const guard = canLaunchCharacterComputer({
          activeRunningCount: active,
          maxConcurrent,
          isQuarantined: comp?.status === 'quarantined',
          ipClass: (firstQueued.ipClass ?? comp?.ipClass ?? 'residential_home') as IpClass,
          networkEnabled: firstQueued.networkEnabled ?? (comp ? comp.networkEnabled !== false : true),
        });
        if (!guard.allowed) {
          return { ok: false as const, job: null, reason: guard.reasons.join('; ') };
        }
        candidate = firstQueued;
        candidateComputer = comp;
      }
    } else {
      const queuedBatch = await db
        .query('characterComputerJobs')
        .withIndex('statusCreatedAt', (q) => q.eq('status', 'queued'))
        .order('asc')
        .take(50);
      for (const row of queuedBatch) {
        const comp = await loadComputer(db, row.channelNumber);
        const guard = canLaunchCharacterComputer({
          activeRunningCount: active,
          maxConcurrent,
          isQuarantined: comp?.status === 'quarantined',
          ipClass: (row.ipClass ?? comp?.ipClass ?? 'residential_home') as IpClass,
          networkEnabled: row.networkEnabled ?? (comp ? comp.networkEnabled !== false : true),
        });
        if (guard.allowed) {
          candidate = row;
          candidateComputer = comp;
          break;
        }
        blockedReason = guard.reasons.join('; ');
      }
    }
    if (!candidate) {
      return {
        ok: false as const,
        job: null,
        reason: blockedReason ?? 'No queued computer job available',
      };
    }

    const status = nextJobStatus(candidate.status as ComputerJobStatus, 'claim');
    const attempts = (candidate.attempts ?? 0) + 1;
    await db.patch(candidate._id, {
      status,
      workerId: args.workerId,
      claimedAt: nowMs,
      attempts,
      updatedAt: nowMs,
    });

    const computer = candidateComputer ?? (await loadComputer(db, candidate.channelNumber));
    if (computer) {
      await db.patch(computer._id, {
        status: 'running',
        activeJobId: candidate.jobId,
        lastJobId: candidate.jobId,
        lastBootAt: nowMs,
        updatedAt: nowMs,
      });
    }

    const workspace = characterWorkspacePaths(candidate.channelNumber);
    const egressHint = await loadEgressHint(db, candidate.channelNumber);

    const resident: any = await db
      .query('townsfolk')
      .withIndex('channel', (q) => q.eq('channelNumber', candidate.channelNumber))
      .first();
    const hubSlug = String(resident?.hubSlug ?? candidate.hubSlug ?? computer?.hubSlug ?? 'charlotte');
    const idx = Number(resident?.idx ?? candidate.idx ?? computer?.idx ?? 0);

    const [recentMemRows, hubRelRows] = await Promise.all([
      db
        .query('geoMemories')
        .withIndex('resident', (q) => q.eq('hubSlug', hubSlug).eq('idx', idx))
        .order('desc')
        .take(10),
      db
        .query('relationships')
        .withIndex('hub', (q) => q.eq('hubSlug', hubSlug))
        .order('desc')
        .take(100),
    ]);

    const recentMemories = recentMemRows.map((m: any) => ({
      kind: m.kind,
      text: m.text,
      importance: m.importance,
      placeName: m.placeName ?? null,
      simMinute: m.simMinute,
      createdAt: m.createdAt,
    }));

    const relationships = hubRelRows
      .filter((rel: any) => rel.aIdx === idx || rel.bIdx === idx)
      .slice(0, 10)
      .map((rel: any) => ({
        otherIdx: rel.aIdx === idx ? rel.bIdx : rel.aIdx,
        otherName: rel.aIdx === idx ? rel.bName : rel.aName,
        label: rel.label,
        affinity: rel.affinity,
        familiarity: rel.familiarity,
        summary: rel.summary,
        lastChatAt: rel.lastChatAt,
      }));

    const identitySeed = {
      channelNumber: candidate.channelNumber,
      chId: workspace.slug,
      name: String(resident?.name ?? computer?.characterName ?? workspace.slug),
      hubSlug,
      role: String(resident?.role ?? 'Resident'),
      personaMarkdown: stripMarkdownSecrets(resident?.persona?.protocolMarkdown),
      characterfile: sanitizeCharacterfileForSeed(resident?.persona?.characterfile),
      voiceProfile: deriveVoiceProfile(candidate.channelNumber, hubSlug),
      recentMemories,
      relationships,
      currentGoal: resident?.currentGoal ?? null,
    };

    return {
      ok: true as const,
      job: {
        jobId: candidate.jobId,
        channelNumber: candidate.channelNumber,
        hubSlug: candidate.hubSlug,
        idx: candidate.idx,
        characterEmail: `${workspace.slug}@aitown.tv`,
        egressHint,
        identitySeed,
        prompt: candidate.prompt,
        mode: candidate.mode,
        status,
        timeoutSec: candidate.timeoutSec,
        memoryMb: candidate.memoryMb,
        attempts,
        workerId: args.workerId,
        claimedAt: nowMs,
      },
    };
  },

  async completeComputerJob(
    db: DatabaseWriter,
    args: {
      channelNumber: number;
      jobId: string;
      exitCode?: number;
      output?: string;
      artifacts?: string[];
      error?: string;
      workerId?: string;
      memoryWritebacks?: MemoryWritebackInput[];
      goalUpdate?: string;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const chNum = Math.floor(args.channelNumber);
    const rows = await db
      .query('characterComputerJobs')
      .withIndex('channelNumber', (q) => q.eq('channelNumber', chNum))
      .collect();
    const job: any = rows.find((r) => r.jobId === args.jobId);
    if (!job) {
      throw new Error(`Computer job not found: ${args.jobId} for channel ${chNum}`);
    }

    const failed =
      (args.exitCode !== undefined && args.exitCode !== 0) ||
      (args.error !== undefined && args.error.trim() !== '');
    const event: ComputerJobEvent = failed ? 'fail' : 'complete';

    let status: ComputerJobStatus;
    try {
      status = nextJobStatus(job.status as ComputerJobStatus, event);
    } catch (err) {
      return {
        ok: false as const,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    await db.patch(job._id, {
      status,
      finishedAt: nowMs,
      exitCode: args.exitCode ?? (failed ? 1 : 0),
      output: args.output?.slice(0, MAX_OUTPUT_CHARS),
      artifacts: args.artifacts && args.artifacts.length > 0 ? args.artifacts : undefined,
      error: args.error ? args.error.slice(0, MAX_ERROR_CHARS) : undefined,
      workerId: args.workerId ?? job.workerId,
      updatedAt: nowMs,
    });

    const computer = await loadComputer(db, chNum);
    if (computer) {
      await db.patch(computer._id, {
        status: 'idle',
        activeJobId: undefined,
        lastJobId: job.jobId,
        lastJobAt: nowMs,
        totalJobs: (computer.totalJobs ?? 0) + 1,
        updatedAt: nowMs,
      });
    }

    const resident: any = await db
      .query('townsfolk')
      .withIndex('channel', (q) => q.eq('channelNumber', chNum))
      .first();
    const hubSlug = String(job.hubSlug ?? resident?.hubSlug ?? computer?.hubSlug ?? 'charlotte');
    const idx = Number(job.idx ?? resident?.idx ?? computer?.idx ?? 0);
    const simMin = easternMinute(nowMs);

    const writebacks = normalizeMemoryWritebacks(args.memoryWritebacks);
    let memoriesWritten = 0;
    for (const wb of writebacks) {
      const scrubbed = scrubPublicCommsSummary(wb.text, MAX_MEMORY_WRITEBACK_CHARS);
      if (!scrubbed) continue;
      const placeName = wb.placeName ? scrubPublicCommsSummary(wb.placeName, 120) : undefined;
      await db.insert('geoMemories', {
        hubSlug,
        idx,
        kind: wb.kind,
        text: scrubbed,
        importance: wb.importance,
        ...(placeName ? { placeName } : {}),
        simMinute: simMin,
        createdAt: nowMs,
      });
      memoriesWritten += 1;
    }
    if (memoriesWritten > 0) {
      await bumpSimStats({ db }, { memories: memoriesWritten });
    }

    if (resident && typeof args.goalUpdate === 'string' && args.goalUpdate.trim()) {
      const scrubbedGoal = scrubPublicCommsSummary(args.goalUpdate.trim(), 240);
      if (scrubbedGoal) {
        await db.patch(resident._id, {
          currentGoal: scrubbedGoal,
          currentGoalSince: nowMs,
        });
      }
    }

    return {
      ok: true as const,
      jobId: job.jobId,
      channelNumber: chNum,
      status,
      exitCode: args.exitCode ?? (failed ? 1 : 0),
      memoriesWritten,
    };
  },

  async listCharacterMemories(
    db: DatabaseReader,
    args: { channelNumber: number; limit?: number },
  ) {
    const resident = await resolveResident(db, { channelNumber: args.channelNumber });
    const chNum = resident.channelNumber ?? Math.floor(args.channelNumber);
    const limit = clampLimit(args.limit);
    const rows = await db
      .query('geoMemories')
      .withIndex('resident', (q) => q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx))
      .order('desc')
      .take(limit);
    return {
      ok: true as const,
      channelNumber: chNum,
      items: rows.map((m: any) => ({
        channelNumber: chNum,
        kind: m.kind,
        text: m.text,
        importance: m.importance,
        placeName: m.placeName ?? null,
        simMinute: m.simMinute,
        createdAt: m.createdAt,
      })),
    };
  },

  /**
   * Crash recovery: reclaim `claimed`/`running` jobs whose worker went silent past
   * (timeoutSec + graceSec). Stale jobs are requeued once (attempts < maxAttempts)
   * and failed afterwards, and the owning computer is returned to `idle` so the
   * 15-PC pool is never permanently wedged.
   *
   * `nextJobStatus` is intentionally bypassed: a crashed worker never reported a
   * transition, so the normal state machine would reject `running -> requeue`.
   */
  async reclaimStaleComputerJobs(
    db: DatabaseWriter,
    args: { nowMs?: number; graceSec?: number; maxAttempts?: number },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const graceSec = Math.max(0, Math.floor(args.graceSec ?? STALE_JOB_GRACE_SEC));
    const maxAttempts = Math.max(1, Math.floor(args.maxAttempts ?? MAX_RECLAIM_ATTEMPTS));

    const candidates = [
      ...(await db
        .query('characterComputerJobs')
        .withIndex('status', (q) => q.eq('status', 'claimed'))
        .collect()),
      ...(await db
        .query('characterComputerJobs')
        .withIndex('status', (q) => q.eq('status', 'running'))
        .collect()),
    ];

    const reclaimed: Array<{
      jobId: string;
      channelNumber: number;
      previousStatus: string;
      status: 'queued' | 'failed';
      attempts: number;
      staleForMs: number;
    }> = [];

    for (const job of candidates as any[]) {
      const lastProgressAt =
        job.startedAt ?? job.claimedAt ?? job.updatedAt ?? job.createdAt ?? 0;
      const deadlineMs = (Number(job.timeoutSec) + graceSec) * 1000;
      const staleForMs = nowMs - lastProgressAt;
      if (!Number.isFinite(staleForMs) || staleForMs <= deadlineMs) continue;

      const attempts = job.attempts ?? 0;
      const status: 'queued' | 'failed' = attempts < maxAttempts ? 'queued' : 'failed';

      if (status === 'queued') {
        await db.patch(job._id, {
          status: 'queued',
          workerId: undefined,
          claimedAt: undefined,
          startedAt: undefined,
          updatedAt: nowMs,
        });
      } else {
        await db.patch(job._id, {
          status: 'failed',
          finishedAt: nowMs,
          exitCode: 1,
          error: `reclaimed: no worker progress for ${Math.round(staleForMs / 1000)}s (timeout ${job.timeoutSec}s + ${graceSec}s grace)`.slice(
            0,
            MAX_ERROR_CHARS,
          ),
          updatedAt: nowMs,
        });
      }

      reclaimed.push({
        jobId: job.jobId,
        channelNumber: job.channelNumber,
        previousStatus: job.status,
        status,
        attempts,
        staleForMs,
      });
    }

    const reclaimedIds = new Set(reclaimed.map((r) => r.jobId));
    const channelNumbers = Array.from(new Set(reclaimed.map((r) => r.channelNumber)));
    let computersIdled = 0;
    for (const channelNumber of channelNumbers) {
      const computer = await loadComputer(db, channelNumber);
      if (!computer) continue;
      const activeJobId = String(computer.activeJobId ?? '');
      const lastJobId = String(computer.lastJobId ?? '');
      const ownsReclaimedJob =
        reclaimedIds.has(activeJobId) ||
        (computer.status === 'running' && reclaimedIds.has(lastJobId));
      if (!ownsReclaimedJob) continue;
      await db.patch(computer._id, {
        status: 'idle',
        activeJobId: undefined,
        updatedAt: nowMs,
      });
      computersIdled += 1;
    }

    return {
      ok: true as const,
      nowMs,
      graceSec,
      maxAttempts,
      reclaimedCount: reclaimed.length,
      requeuedCount: reclaimed.filter((r) => r.status === 'queued').length,
      failedCount: reclaimed.filter((r) => r.status === 'failed').length,
      computersIdled,
      reclaimed,
    };
  },

  async listComputerJobs(
    db: DatabaseReader,
    args: { channelNumber?: number; status?: string; limit?: number },
  ) {
    const limit = clampLimit(args.limit);
    if (args.channelNumber !== undefined) {
      const jobs = await db
        .query('characterComputerJobs')
        .withIndex('channelNumber', (q) => q.eq('channelNumber', Math.floor(args.channelNumber!)))
        .order('desc')
        .take(limit);
      return { ok: true as const, jobs, count: jobs.length };
    }
    if (args.status) {
      const jobs = await db
        .query('characterComputerJobs')
        .withIndex('status', (q) => q.eq('status', args.status!))
        .order('desc')
        .take(limit);
      return { ok: true as const, jobs, count: jobs.length };
    }
    const jobs = await db
      .query('characterComputerJobs')
      .order('desc')
      .take(limit);
    return { ok: true as const, jobs, count: jobs.length };
  },
};

export const getCharacterComputerStatus = query({
  args: { token: v.string(), channelNumber: v.number() },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return await characterComputersHandlers.getCharacterComputerStatus(ctx.db, {
      channelNumber: args.channelNumber,
    });
  },
});

export const enqueueComputerJob = mutation({
  args: {
    token: v.string(),
    channelNumber: v.number(),
    prompt: v.string(),
    mode: v.optional(v.string()),
    timeoutSec: v.optional(v.number()),
    memoryMb: v.optional(v.number()),
    ipClass: v.optional(v.string()),
    networkEnabled: v.optional(v.boolean()),
    maxConcurrent: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return await characterComputersHandlers.enqueueComputerJob(ctx.db, args);
  },
});

export const claimNextComputerJob = mutation({
  args: {
    token: v.string(),
    workerId: v.string(),
    channelNumber: v.optional(v.number()),
    maxConcurrent: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return await characterComputersHandlers.claimNextComputerJob(ctx.db, args);
  },
});

export const completeComputerJob = mutation({
  args: {
    token: v.string(),
    channelNumber: v.number(),
    jobId: v.string(),
    exitCode: v.optional(v.number()),
    output: v.optional(v.string()),
    artifacts: v.optional(v.array(v.string())),
    error: v.optional(v.string()),
    workerId: v.optional(v.string()),
    memoryWritebacks: v.optional(
      v.array(
        v.object({
          kind: v.optional(v.string()),
          text: v.string(),
          importance: v.optional(v.number()),
          placeName: v.optional(v.string()),
        }),
      ),
    ),
    goalUpdate: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return await characterComputersHandlers.completeComputerJob(ctx.db, args);
  },
});

export const listCharacterMemories = query({
  args: {
    token: v.string(),
    channelNumber: v.number(),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return await characterComputersHandlers.listCharacterMemories(ctx.db, {
      channelNumber: args.channelNumber,
      limit: args.limit,
    });
  },
});

export const listComputerJobs = query({
  args: {
    token: v.string(),
    channelNumber: v.optional(v.number()),
    status: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return await characterComputersHandlers.listComputerJobs(ctx.db, args);
  },
});

export const reclaimStaleComputerJobs = mutation({
  args: {
    token: v.string(),
    graceSec: v.optional(v.number()),
    maxAttempts: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return await characterComputersHandlers.reclaimStaleComputerJobs(ctx.db, {
      graceSec: args.graceSec,
      maxAttempts: args.maxAttempts,
    });
  },
});

/** Cron entrypoint (convex/crons.ts) — no admin token needed inside the deployment. */
export const reclaimStaleComputerJobsInternal = internalMutation({
  args: {},
  handler: async (ctx) => {
    return await characterComputersHandlers.reclaimStaleComputerJobs(ctx.db, {});
  },
});
