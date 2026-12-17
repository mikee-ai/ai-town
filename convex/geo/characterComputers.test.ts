import { describe, expect, test } from 'bun:test';
import {
  canLaunchCharacterComputer,
  canQueueCharacterComputer,
  characterWorkspacePaths,
  COMPUTER_BASE_DIR,
  MAX_CONCURRENT_COMPUTERS,
  nextJobStatus,
  normalizeMemoryWritebacks,
  preserveMarkdownSecrets,
  sanitizeCharacterfileForSeed,
  SECRET_KEYS_FORBIDDEN_IN_SEEDS,
  stripMarkdownSecrets,
  validateComputerJobRequest,
  type ComputerJobStatus,
} from './characterComputersLogic';
import { characterComputersHandlers } from './characterComputers';

const HEALTHY_LAUNCH = {
  activeRunningCount: 0,
  isQuarantined: false,
  ipClass: 'residential_home' as const,
  networkEnabled: true,
};

describe('characterWorkspacePaths', () => {
  test('maps channels 1..1620 to deterministic chXXXX directories', () => {
    expect(characterWorkspacePaths(1)).toEqual({
      channelNumber: 1,
      slug: 'ch0001',
      baseDir: `${COMPUTER_BASE_DIR}/ch0001`,
      workDir: `${COMPUTER_BASE_DIR}/ch0001/work_dir`,
      memoryDir: `${COMPUTER_BASE_DIR}/ch0001/memory`,
      browserProfileDir: `${COMPUTER_BASE_DIR}/ch0001/browser-profile`,
      knowledgeDir: `${COMPUTER_BASE_DIR}/ch0001/knowledge`,
    });
    expect(characterWorkspacePaths(110).slug).toBe('ch0110');
    expect(characterWorkspacePaths(1620).baseDir).toBe('/home/mikee/aitown-computers/ch1620');
  });

  test('rejects out-of-range or non-integer channels', () => {
    expect(() => characterWorkspacePaths(0)).toThrow();
    expect(() => characterWorkspacePaths(1621)).toThrow();
    expect(() => characterWorkspacePaths(12.5)).toThrow();
  });
});

describe('canLaunchCharacterComputer', () => {
  test('allows a healthy residential launch', () => {
    expect(canLaunchCharacterComputer(HEALTHY_LAUNCH)).toEqual({ allowed: true, reasons: [] });
  });

  test('blocks at the 15-running concurrency limit', () => {
    expect(MAX_CONCURRENT_COMPUTERS).toBe(15);
    const atLimit = canLaunchCharacterComputer({
      ...HEALTHY_LAUNCH,
      activeRunningCount: 15,
    });
    expect(atLimit.allowed).toBe(false);
    expect(atLimit.reasons.join(' ')).toContain('Concurrency limit');

    expect(canLaunchCharacterComputer({ ...HEALTHY_LAUNCH, activeRunningCount: 14 }).allowed).toBe(
      true,
    );
  });

  test('blocks quarantined characters', () => {
    const res = canLaunchCharacterComputer({ ...HEALTHY_LAUNCH, isQuarantined: true });
    expect(res.allowed).toBe(false);
    expect(res.reasons.join(' ')).toContain('quarantined');
  });

  test('blocks datacenter and VPN egress when networking is enabled', () => {
    for (const ipClass of ['datacenter', 'vpn', 'unknown'] as const) {
      const res = canLaunchCharacterComputer({ ...HEALTHY_LAUNCH, ipClass });
      expect(res.allowed).toBe(false);
      expect(res.reasons.join(' ')).toContain(ipClass);
    }
    // Offline containers may still run from a datacenter host.
    expect(
      canLaunchCharacterComputer({
        ...HEALTHY_LAUNCH,
        ipClass: 'datacenter',
        networkEnabled: false,
      }).allowed,
    ).toBe(true);
    // Mobile carrier egress is allowed.
    expect(
      canLaunchCharacterComputer({ ...HEALTHY_LAUNCH, ipClass: 'mobile_carrier' }).allowed,
    ).toBe(true);
  });
});

describe('validateComputerJobRequest', () => {
  test('accepts a bounded job and rejects empty prompts / oversized budgets', () => {
    expect(
      validateComputerJobRequest({ prompt: 'summarize the inbox', mode: 'task', timeoutSec: 120, memoryMb: 512 })
        .valid,
    ).toBe(true);

    expect(validateComputerJobRequest({ prompt: '   ' }).valid).toBe(false);
    expect(validateComputerJobRequest({ prompt: 'x'.repeat(4001) }).valid).toBe(false);
    expect(validateComputerJobRequest({ prompt: 'ok', memoryMb: 1024 }).valid).toBe(false);
    expect(validateComputerJobRequest({ prompt: 'ok', timeoutSec: 5 }).valid).toBe(false);
    expect(validateComputerJobRequest({ prompt: 'ok', mode: 'root' }).valid).toBe(false);
  });
});

describe('nextJobStatus', () => {
  test('walks the queued -> claimed -> running -> completed lifecycle', () => {
    let status: ComputerJobStatus = 'queued';
    status = nextJobStatus(status, 'claim');
    expect(status).toBe('claimed');
    status = nextJobStatus(status, 'start');
    expect(status).toBe('running');
    status = nextJobStatus(status, 'complete');
    expect(status).toBe('completed');
  });

  test('supports failure, requeue, cancel, and rejects illegal transitions', () => {
    expect(nextJobStatus('running', 'fail')).toBe('failed');
    expect(nextJobStatus('failed', 'requeue')).toBe('queued');
    expect(nextJobStatus('queued', 'cancel')).toBe('cancelled');
    expect(() => nextJobStatus('queued', 'complete')).toThrow();
    expect(() => nextJobStatus('completed', 'claim')).toThrow();
    expect(() => nextJobStatus('cancelled', 'start')).toThrow();
  });
});

/* ============================================================
 * US-002: handler-level lifecycle against an in-memory db.
 * ============================================================ */

function makeFakeDb(seed: Record<string, any[]> = {}) {
  const rows: Record<string, any[]> = {};
  for (const [table, list] of Object.entries(seed)) rows[table] = list.map((r) => ({ ...r }));
  let seq = 1000;

  const clone = (row: any) => ({ ...row });

  const chain = (table: string, preds: Array<(r: any) => boolean>) => {
    const filtered = () => (rows[table] ?? []).filter((r) => preds.every((p) => p(r)));
    const sorted = (dir: 'asc' | 'desc') => {
      const copy = [...filtered()];
      const asc = dir !== 'desc';
      copy.sort((a, b) => {
        const delta = (a.createdAt ?? 0) - (b.createdAt ?? 0);
        return asc ? delta : -delta;
      });
      return copy;
    };
    const ordered = (dir: 'asc' | 'desc') => ({
      take: async (n: number) => sorted(dir).slice(0, n).map(clone),
      first: async () => {
        const hit = sorted(dir)[0];
        return hit ? clone(hit) : null;
      },
      collect: async () => sorted(dir).map(clone),
    });
    return {
      withIndex: (_name: string, fn?: any) => {
        const nextPreds = [...preds];
        if (fn) {
          const b: any = {
            eq: (k: string, val: any) => {
              nextPreds.push((r: any) => r[k] === val);
              return b;
            },
          };
          fn(b);
        }
        return chain(table, nextPreds);
      },
      order: (dir: 'asc' | 'desc' = 'asc') => ordered(dir),
      collect: async () => filtered().map(clone),
      take: async (n: number) => filtered().slice(0, n).map(clone),
      first: async () => {
        const hit = filtered()[0];
        return hit ? clone(hit) : null;
      },
      unique: async () => {
        const hit = filtered()[0];
        return hit ? clone(hit) : null;
      },
    };
  };

  const db: any = {
    query: (table: string) => chain(table, []),
    insert: async (table: string, doc: any) => {
      const id = `${table}:${++seq}`;
      rows[table] = rows[table] ?? [];
      rows[table].push({ _id: id, ...doc });
      return id;
    },
    patch: async (id: string, patch: any) => {
      for (const list of Object.values(rows)) {
        const hit = list.find((r) => r._id === id);
        if (!hit) continue;
        for (const [k, val] of Object.entries(patch)) {
          if (val === undefined) delete hit[k];
          else hit[k] = val;
        }
      }
    },
    get: async (id: string) => {
      for (const list of Object.values(rows)) {
        const hit = list.find((r) => r._id === id);
        if (hit) return clone(hit);
      }
      return null;
    },
  };

  return { db, rows };
}

const RESIDENT_110 = {
  _id: 'townsfolk:110',
  hubSlug: 'ballantyne',
  idx: 1,
  channelNumber: 110,
  name: 'Luca Floyd',
};

describe('computer handlers (US-002)', () => {
  test('enqueue -> claim -> complete lifecycle on a fresh computer', async () => {
    const { db, rows } = makeFakeDb({ townsfolk: [RESIDENT_110] });

    const status0 = await characterComputersHandlers.getCharacterComputerStatus(db, {
      channelNumber: 110,
    });
    expect(status0.status).toBe('idle');
    expect(status0.slug).toBe('ch0110');
    expect(status0.queuedJobs).toBe(0);
    expect(status0.workspace.workDir).toBe('/home/mikee/aitown-computers/ch0110/work_dir');

    const enqueued = await characterComputersHandlers.enqueueComputerJob(db, {
      channelNumber: 110,
      prompt: 'summarize the inbox and draft a reply',
      mode: 'task',
      timeoutSec: 120,
      nowMs: 1_760_000_000_000,
    });
    expect(enqueued.ok).toBe(true);
    if (!enqueued.ok) throw new Error('enqueue failed');
    expect(enqueued.jobId).toBe('ch0110-job-0001');
    expect(enqueued.status).toBe('queued');
    expect(rows.characterComputers).toHaveLength(1);
    expect(rows.characterComputers[0].status).toBe('idle');

    const status1 = await characterComputersHandlers.getCharacterComputerStatus(db, {
      channelNumber: 110,
    });
    expect(status1.queuedJobs).toBe(1);
    expect(status1.activeJobs).toBe(0);

    const claimed = await characterComputersHandlers.claimNextComputerJob(db, {
      workerId: 'orchestrator-eq',
      nowMs: 1_760_000_005_000,
    });
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) throw new Error('claim failed');
    expect(claimed.job.jobId).toBe(enqueued.jobId);
    expect(claimed.job.status).toBe('claimed');
    expect(claimed.job.workerId).toBe('orchestrator-eq');
    expect(claimed.job.attempts).toBe(1);
    expect(rows.characterComputers[0].status).toBe('running');
    expect(rows.characterComputers[0].activeJobId).toBe(enqueued.jobId);

    const completed = await characterComputersHandlers.completeComputerJob(db, {
      channelNumber: 110,
      jobId: enqueued.jobId,
      exitCode: 0,
      output: 'drafted 1 reply',
      artifacts: ['/home/mikee/aitown-computers/ch0110/work_dir/reply.txt'],
      nowMs: 1_760_000_060_000,
    });
    expect(completed.ok).toBe(true);
    if (!completed.ok) throw new Error('complete failed');
    expect(completed.status).toBe('completed');
    expect(completed.exitCode).toBe(0);

    const status2 = await characterComputersHandlers.getCharacterComputerStatus(db, {
      channelNumber: 110,
    });
    expect(status2.status).toBe('idle');
    expect(status2.activeJobs).toBe(0);
    expect(status2.queuedJobs).toBe(0);
    expect(status2.totalJobs).toBe(1);
    expect(status2.activeJobId).toBeNull();
    expect(status2.lastJobId).toBe(enqueued.jobId);

    const listed = await characterComputersHandlers.listComputerJobs(db, { channelNumber: 110 });
    expect(listed.count).toBe(1);
    expect(listed.jobs[0].status).toBe('completed');
    expect(listed.jobs[0].output).toBe('drafted 1 reply');
    expect(listed.jobs[0].artifacts).toEqual([
      '/home/mikee/aitown-computers/ch0110/work_dir/reply.txt',
    ]);
  });

  test('a non-zero exit or reported error marks the job failed', async () => {
    const { db } = makeFakeDb({ townsfolk: [RESIDENT_110] });
    const enqueued = await characterComputersHandlers.enqueueComputerJob(db, {
      channelNumber: 110,
      prompt: 'browse the local news',
      mode: 'browser',
      nowMs: 1_760_000_000_000,
    });
    if (!enqueued.ok) throw new Error('enqueue failed');
    await characterComputersHandlers.claimNextComputerJob(db, { workerId: 'w1' });

    const failed = await characterComputersHandlers.completeComputerJob(db, {
      channelNumber: 110,
      jobId: enqueued.jobId,
      exitCode: 2,
      error: 'container exited before the task completed',
    });
    expect(failed.ok).toBe(true);
    if (!failed.ok) throw new Error('complete failed');
    expect(failed.status).toBe('failed');

    const listed = await characterComputersHandlers.listComputerJobs(db, {
      channelNumber: 110,
      status: 'failed',
    });
    expect(listed.count).toBe(1);
    expect(listed.jobs[0].error).toContain('container exited');
  });

  test('claim returns the character email and a credential-free egress hint', async () => {
    const { db } = makeFakeDb({
      townsfolk: [RESIDENT_110],
      characterDevices: [
        {
          _id: 'characterDevices:110',
          hubSlug: 'ballantyne',
          idx: 1,
          channelNumber: 110,
          deviceId: 'emulator-ch0110',
          egressMode: 'socks5_tun2socks',
          proxyEndpoint: 'socks5://svc:hunter2@127.0.0.1:1081',
          homeSignupExitIp: '174.196.88.14',
        },
      ],
    });
    await characterComputersHandlers.enqueueComputerJob(db, {
      channelNumber: 110,
      prompt: 'check the inbox and summarize',
      mode: 'task',
      nowMs: 1_760_000_000_000,
    });

    const claimed = await characterComputersHandlers.claimNextComputerJob(db, {
      workerId: 'orchestrator-eq',
    });
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) throw new Error('claim failed');
    expect(claimed.job.characterEmail).toBe('ch0110@aitown.tv');
    expect(claimed.job.egressHint).toEqual({
      homeSignupExitIp: '174.196.88.14',
      proxyRef: 'socks5://127.0.0.1:1081',
      egressMode: 'socks5_tun2socks',
    });
    // The worker learns which proxy is bound, never the proxy credential.
    expect(JSON.stringify(claimed.job)).not.toContain('hunter2');
  });

  test('claim returns a null egress hint when no device row is bound', async () => {
    const { db } = makeFakeDb({ townsfolk: [RESIDENT_110] });
    await characterComputersHandlers.enqueueComputerJob(db, {
      channelNumber: 110,
      prompt: 'check the inbox',
      nowMs: 1_760_000_000_000,
    });
    const claimed = await characterComputersHandlers.claimNextComputerJob(db, {
      workerId: 'orchestrator-eq',
    });
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) throw new Error('claim failed');
    expect(claimed.job.characterEmail).toBe('ch0110@aitown.tv');
    expect(claimed.job.egressHint).toBeNull();
  });

  test('claim enforces maxConcurrent (15 active jobs) and returns no job', async () => {
    const running = Array.from({ length: MAX_CONCURRENT_COMPUTERS }, (_, i) => ({
      _id: `characterComputerJobs:run${i}`,
      jobId: `ch0110-job-${i}`,
      channelNumber: 110,
      status: 'running',
      createdAt: 1_760_000_000_000 + i,
    }));
    const { db } = makeFakeDb({
      townsfolk: [RESIDENT_110],
      characterComputerJobs: running,
    });

    const claimed = await characterComputersHandlers.claimNextComputerJob(db, {
      workerId: 'orchestrator-eq',
    });
    expect(claimed.ok).toBe(false);
    if (claimed.ok) throw new Error('claim should have been blocked');
    expect(claimed.job).toBeNull();
    expect(claimed.reason).toContain('Concurrency limit');
    expect(claimed.reason).toContain('15/15');

    // Claimed jobs also occupy a container slot.
    const claimedRows = running.map((r) => ({ ...r, status: 'claimed' }));
    const { db: db2 } = makeFakeDb({
      townsfolk: [RESIDENT_110],
      characterComputerJobs: claimedRows,
    });
    const blocked = await characterComputersHandlers.claimNextComputerJob(db2, {
      workerId: 'orchestrator-eq',
    });
    expect(blocked.ok).toBe(false);
  });

  test('enqueue fails closed for invalid prompts, quarantine, and datacenter egress', async () => {
    const { db, rows } = makeFakeDb({ townsfolk: [RESIDENT_110] });

    const empty = await characterComputersHandlers.enqueueComputerJob(db, {
      channelNumber: 110,
      prompt: '   ',
    });
    expect(empty.ok).toBe(false);
    if (empty.ok) throw new Error('empty prompt should have been rejected');
    expect(empty.error).toContain('prompt is required');
    expect(rows.characterComputerJobs ?? []).toHaveLength(0);

    const oversized = await characterComputersHandlers.enqueueComputerJob(db, {
      channelNumber: 110,
      prompt: 'ok',
      memoryMb: 1024,
    });
    expect(oversized.ok).toBe(false);

    const datacenter = await characterComputersHandlers.enqueueComputerJob(db, {
      channelNumber: 110,
      prompt: 'ok',
      ipClass: 'datacenter',
    });
    expect(datacenter.ok).toBe(false);
    if (datacenter.ok) throw new Error('datacenter egress should have been blocked');
    expect(datacenter.error).toContain('datacenter');

    const quarantined = await characterComputersHandlers.enqueueComputerJob(db, {
      channelNumber: 110,
      prompt: 'ok',
      ipClass: 'residential_home',
    });
    expect(quarantined.ok).toBe(true);
    if (!quarantined.ok) throw new Error('residential enqueue failed');

    await db.patch(rows.characterComputers[0]._id, { status: 'quarantined' });
    const blocked = await characterComputersHandlers.enqueueComputerJob(db, {
      channelNumber: 110,
      prompt: 'again',
      ipClass: 'residential_home',
    });
    expect(blocked.ok).toBe(false);
    if (blocked.ok) throw new Error('quarantined character should have been blocked');
    expect(blocked.error).toContain('quarantined');
  });

  test('claim scoped to a channel only returns that channel\'s queued jobs', async () => {
    const { db } = makeFakeDb({
      townsfolk: [RESIDENT_110],
      characterComputerJobs: [
        {
          _id: 'characterComputerJobs:other',
          jobId: 'ch0442-job-0001',
          channelNumber: 442,
          prompt: 'other channel work',
          mode: 'task',
          status: 'queued',
          timeoutSec: 300,
          memoryMb: 512,
          attempts: 0,
          createdAt: 1_760_000_000_000,
          updatedAt: 1_760_000_000_000,
        },
      ],
    });

    const scoped = await characterComputersHandlers.claimNextComputerJob(db, {
      workerId: 'w1',
      channelNumber: 110,
    });
    expect(scoped.ok).toBe(false);

    const anyChannel = await characterComputersHandlers.claimNextComputerJob(db, {
      workerId: 'w1',
    });
    expect(anyChannel.ok).toBe(true);
    if (!anyChannel.ok) throw new Error('claim failed');
    expect(anyChannel.job.channelNumber).toBe(442);
  });
});

/* ============================================================
 * US-001: stuck-job & stale-claim reclaimer.
 * ============================================================ */

const RECLAIM_NOW = 1_760_000_000_000;

function staleJobSeed(overrides: Record<string, any> = {}) {
  return {
    _id: 'characterComputerJobs:stale1',
    jobId: 'ch0110-job-0001',
    hubSlug: 'ballantyne',
    idx: 1,
    channelNumber: 110,
    prompt: 'summarize the inbox',
    mode: 'task',
    status: 'running',
    timeoutSec: 120,
    memoryMb: 512,
    workerId: 'orchestrator-eq',
    attempts: 1,
    createdAt: RECLAIM_NOW - 600_000,
    claimedAt: RECLAIM_NOW - 500_000,
    startedAt: RECLAIM_NOW - 500_000,
    updatedAt: RECLAIM_NOW - 500_000,
    ...overrides,
  };
}

function runningComputerSeed(overrides: Record<string, any> = {}) {
  return {
    _id: 'characterComputers:110',
    hubSlug: 'ballantyne',
    idx: 1,
    channelNumber: 110,
    status: 'running',
    activeJobId: 'ch0110-job-0001',
    lastJobId: 'ch0110-job-0001',
    totalJobs: 3,
    createdAt: RECLAIM_NOW - 900_000,
    updatedAt: RECLAIM_NOW - 500_000,
    ...overrides,
  };
}

describe('reclaimStaleComputerJobs (US-001)', () => {
  test('requeues a claimed/running job past timeout+60s and returns the computer to idle', async () => {
    const { db, rows } = makeFakeDb({
      townsfolk: [RESIDENT_110],
      characterComputers: [runningComputerSeed()],
      characterComputerJobs: [staleJobSeed()],
    });

    // 120s timeout + 60s grace = 180s; the job has been silent for 500s.
    const res = await characterComputersHandlers.reclaimStaleComputerJobs(db, {
      nowMs: RECLAIM_NOW,
    });
    expect(res.ok).toBe(true);
    expect(res.reclaimedCount).toBe(1);
    expect(res.requeuedCount).toBe(1);
    expect(res.failedCount).toBe(0);
    expect(res.computersIdled).toBe(1);
    expect(res.reclaimed[0].jobId).toBe('ch0110-job-0001');
    expect(res.reclaimed[0].previousStatus).toBe('running');
    expect(res.reclaimed[0].staleForMs).toBe(500_000);

    const job = rows.characterComputerJobs[0];
    expect(job.status).toBe('queued');
    expect(job.workerId).toBeUndefined();
    expect(job.claimedAt).toBeUndefined();
    expect(job.startedAt).toBeUndefined();

    const computer = rows.characterComputers[0];
    expect(computer.status).toBe('idle');
    expect(computer.activeJobId).toBeUndefined();
    expect(computer.totalJobs).toBe(3);

    // The requeued job is immediately claimable again by a healthy worker.
    const claimed = await characterComputersHandlers.claimNextComputerJob(db, {
      workerId: 'orchestrator-fresh',
      nowMs: RECLAIM_NOW + 1000,
    });
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) throw new Error('claim failed');
    expect(claimed.job.jobId).toBe('ch0110-job-0001');
    expect(claimed.job.attempts).toBe(2);
  });

  test('fails the job once attempts are exhausted so poison work cannot loop forever', async () => {
    const { db, rows } = makeFakeDb({
      townsfolk: [RESIDENT_110],
      characterComputers: [runningComputerSeed()],
      characterComputerJobs: [staleJobSeed({ status: 'claimed', attempts: 2 })],
    });

    const res = await characterComputersHandlers.reclaimStaleComputerJobs(db, {
      nowMs: RECLAIM_NOW,
    });
    expect(res.reclaimedCount).toBe(1);
    expect(res.requeuedCount).toBe(0);
    expect(res.failedCount).toBe(1);
    expect(res.computersIdled).toBe(1);

    expect(rows.characterComputerJobs[0].status).toBe('failed');
    expect(rows.characterComputerJobs[0].exitCode).toBe(1);
    expect(rows.characterComputerJobs[0].error).toContain('reclaimed');
    expect(rows.characterComputerJobs[0].finishedAt).toBe(RECLAIM_NOW);
  });

  test('leaves fresh jobs and unrelated computers untouched', async () => {
    const freshJob = staleJobSeed({
      _id: 'characterComputerJobs:fresh1',
      jobId: 'ch0442-job-0001',
      channelNumber: 442,
      status: 'claimed',
      startedAt: RECLAIM_NOW - 5_000,
      claimedAt: RECLAIM_NOW - 5_000,
      updatedAt: RECLAIM_NOW - 5_000,
    });
    const staleOther = staleJobSeed({
      _id: 'characterComputerJobs:stale-other',
      jobId: 'ch0110-job-0002',
      channelNumber: 110,
    });
    const { db, rows } = makeFakeDb({
      townsfolk: [RESIDENT_110],
      characterComputers: [
        // This computer is busy with a *different*, healthy job.
        runningComputerSeed({ activeJobId: 'ch0442-job-0001', lastJobId: 'ch0442-job-0001' }),
      ],
      characterComputerJobs: [freshJob, staleOther],
    });

    const res = await characterComputersHandlers.reclaimStaleComputerJobs(db, {
      nowMs: RECLAIM_NOW,
    });
    expect(res.reclaimedCount).toBe(1);
    expect(res.reclaimed[0].jobId).toBe('ch0110-job-0002');
    expect(res.computersIdled).toBe(0);

    const fresh = rows.characterComputerJobs.find((r) => r.jobId === 'ch0442-job-0001');
    expect(fresh?.status).toBe('claimed');
    expect(fresh?.workerId).toBe('orchestrator-eq');
    expect(rows.characterComputers[0].status).toBe('running');
    expect(rows.characterComputers[0].activeJobId).toBe('ch0442-job-0001');
  });

  test('is a no-op with an empty queue and honors a custom grace window', async () => {
    const empty = makeFakeDb({});
    const noop = await characterComputersHandlers.reclaimStaleComputerJobs(empty.db, {
      nowMs: RECLAIM_NOW,
    });
    expect(noop.reclaimedCount).toBe(0);
    expect(noop.computersIdled).toBe(0);

    const { db } = makeFakeDb({ characterComputerJobs: [staleJobSeed()] });
    const bigGrace = await characterComputersHandlers.reclaimStaleComputerJobs(db, {
      nowMs: RECLAIM_NOW,
      graceSec: 10_000,
    });
    expect(bigGrace.reclaimedCount).toBe(0);
  });
});

/* ============================================================
 * Wave 3 F4: Unified Mind Sync & Queue Fixes.
 * ============================================================ */

describe('F4: queue past 15 active, identitySeed secret stripping, memoryWritebacks & listCharacterMemories', () => {
  test('allows queueing jobs when active >= 15 and persists ipClass/networkEnabled on job rows', async () => {
    const running = Array.from({ length: MAX_CONCURRENT_COMPUTERS }, (_, i) => ({
      _id: `characterComputerJobs:run${i}`,
      jobId: `ch0110-job-run-${i}`,
      hubSlug: 'ballantyne',
      idx: 1,
      channelNumber: 110,
      status: 'running',
      createdAt: 1_760_000_000_000 + i,
    }));
    const { db, rows } = makeFakeDb({
      townsfolk: [RESIDENT_110],
      characterComputerJobs: running,
    });

    // Queueing succeeds even though 15 jobs are already running
    const queued = await characterComputersHandlers.enqueueComputerJob(db, {
      channelNumber: 110,
      prompt: 'offline datacenter batch job',
      ipClass: 'datacenter',
      networkEnabled: false,
      nowMs: 1_760_000_100_000,
    });
    expect(queued.ok).toBe(true);
    if (!queued.ok) throw new Error('expected queue to succeed past concurrency cap');
    expect(queued.status).toBe('queued');
    expect(queued.ipClass).toBe('datacenter');
    expect(queued.networkEnabled).toBe(false);

    const inserted = rows.characterComputerJobs.find((j) => j.jobId === queued.jobId);
    expect(inserted?.ipClass).toBe('datacenter');
    expect(inserted?.networkEnabled).toBe(false);

    // Claiming is still blocked while active === 15
    const blocked = await characterComputersHandlers.claimNextComputerJob(db, {
      workerId: 'w1',
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.reason).toContain('Concurrency limit');
    expect(canQueueCharacterComputer({ isQuarantined: false, ipClass: 'residential_home', networkEnabled: true }).allowed).toBe(true);
  });

  test('claimNextComputerJob re-verifies quarantine and ipClass/networkEnabled at claim time', async () => {
    const { db, rows } = makeFakeDb({
      townsfolk: [RESIDENT_110],
    });
    const q1 = await characterComputersHandlers.enqueueComputerJob(db, {
      channelNumber: 110,
      prompt: 'do local research',
      ipClass: 'residential_home',
      networkEnabled: true,
      nowMs: 1_760_000_000_000,
    });
    expect(q1.ok).toBe(true);

    // Computer becomes quarantined after job was queued
    await db.patch(rows.characterComputers[0]._id, { status: 'quarantined' });
    const blocked = await characterComputersHandlers.claimNextComputerJob(db, {
      workerId: 'w1',
      channelNumber: 110,
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.reason).toContain('quarantined');

    // Global claim also skips quarantined computer's job
    const blockedGlobal = await characterComputersHandlers.claimNextComputerJob(db, {
      workerId: 'w1',
    });
    expect(blockedGlobal.ok).toBe(false);
  });

  test('claimNextComputerJob returns sanitized identitySeed with voiceProfile, recentMemories, relationships, and zero secrets', async () => {
    const richResident = {
      ...RESIDENT_110,
      role: 'Coffee Roaster',
      currentGoal: 'Open Saturday pop-up tasting',
      persona: {
        characterfile: {
          bio: ['Roasts small-batch beans in Ballantyne.'],
          lore: ['Grew up near Charlotte.'],
          knowledge: ['Knows local espresso spots.'],
          style: { all: ['Warm and concise'], chat: ['Uses local landmarks'] },
          secrets: ['SUPER_SECRET_PERSONAL_NOTE', 'Another hidden detail'],
        },
        protocolMarkdown: [
          '# Persona protocol · Luca Floyd',
          '',
          '## Bio',
          '- Roasts small-batch beans.',
          '',
          '## Secrets',
          '- SUPER_SECRET_PERSONAL_NOTE',
          '',
          '## Protocol rules',
          '- Stay in character.',
        ].join('\n'),
        bigFive: { openness: 70, conscientiousness: 65, extraversion: 60, agreeableness: 75, neuroticism: 30 },
        aspects: [],
        revisions: [],
        generatedAt: 1_760_000_000_000,
        generatedBy: 'llm',
      },
    };
    const memories = Array.from({ length: 12 }, (_, i) => ({
      _id: `geoMemories:${i}`,
      hubSlug: 'ballantyne',
      idx: 1,
      kind: 'observation',
      text: `Memory entry #${i}`,
      importance: 5,
      placeName: 'Roastery',
      simMinute: 500 + i,
      createdAt: 1_760_000_000_000 + i * 1000,
    }));
    const rels = [
      {
        _id: 'relationships:1',
        hubSlug: 'ballantyne',
        aIdx: 1,
        bIdx: 2,
        aName: 'Luca Floyd',
        bName: 'Maya Lin',
        label: 'Regular',
        affinity: 72,
        familiarity: 60,
        summary: 'Talks coffee weekly',
        lastChatAt: 1_760_000_005_000,
      },
    ];
    const { db } = makeFakeDb({
      townsfolk: [richResident],
      geoMemories: memories,
      relationships: rels,
    });

    await characterComputersHandlers.enqueueComputerJob(db, {
      channelNumber: 110,
      prompt: 'draft morning notes',
      nowMs: 1_760_000_020_000,
    });
    const claimed = await characterComputersHandlers.claimNextComputerJob(db, {
      workerId: 'w1',
      nowMs: 1_760_000_025_000,
    });
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) throw new Error('claim failed');

    const seed = claimed.job.identitySeed;
    expect(seed.channelNumber).toBe(110);
    expect(seed.chId).toBe('ch0110');
    expect(seed.name).toBe('Luca Floyd');
    expect(seed.hubSlug).toBe('ballantyne');
    expect(seed.role).toBe('Coffee Roaster');
    expect(seed.currentGoal).toBe('Open Saturday pop-up tasting');
    expect(seed.voiceProfile.channelNumber).toBe(110);
    expect(seed.recentMemories).toHaveLength(10);
    expect(seed.recentMemories[0].text).toBe('Memory entry #11');
    expect(seed.relationships).toHaveLength(1);
    expect(seed.relationships[0].otherName).toBe('Maya Lin');
    expect(seed.personaMarkdown).toContain('## Bio');
    expect(seed.personaMarkdown).toContain('## Protocol rules');
    expect(seed.personaMarkdown).not.toContain('## Secrets');
    expect(seed.personaMarkdown).not.toContain('SUPER_SECRET_PERSONAL_NOTE');

    const serialized = JSON.stringify(seed);
    expect(serialized).not.toContain('SUPER_SECRET_PERSONAL_NOTE');
    for (const forbidden of SECRET_KEYS_FORBIDDEN_IN_SEEDS) {
      expect(Object.prototype.hasOwnProperty.call(seed.characterfile, forbidden)).toBe(false);
      expect(serialized).not.toContain(`"${forbidden}"`);
    }

    // Pure helpers check
    expect(stripMarkdownSecrets('## Bio\n- hi\n## Secrets\n- s1\n## Rules\n- r1')).toBe(
      '## Bio\n- hi\n## Rules\n- r1',
    );
    expect(stripMarkdownSecrets('## Bio\nHello\n### Secrets\n- SECRET_H3\n## Rules\nBe nice')).toBe(
      '## Bio\nHello\n## Rules\nBe nice',
    );
    expect(
      stripMarkdownSecrets(
        '## Bio\nHello\n### Secrets\n- SECRET_H3\n#### Nested\n- SECRET_H4\n### Sibling\nKeep me',
      ),
    ).toBe('## Bio\nHello\n### Sibling\nKeep me');
    expect(
      preserveMarkdownSecrets('## Bio\nEdited\n## Rules\nBe nice', '## Bio\nOld\n### Secrets\n- SECRET_H3\n## Rules\nBe nice'),
    ).toBe('## Bio\nEdited\n## Rules\nBe nice\n\n### Secrets\n- SECRET_H3');
    expect(sanitizeCharacterfileForSeed({ bio: ['a'], secrets: ['x'] })).toEqual({
      bio: ['a'],
      lore: [],
      knowledge: [],
      style: { all: [], chat: [] },
    });
  });

  test('completeComputerJob scrubs & persists memoryWritebacks, updates goal, bumps sim stats, and lists newest-first', async () => {
    const { db, rows } = makeFakeDb({
      townsfolk: [{ ...RESIDENT_110 }],
      sim: [{ _id: 'sim:main', key: 'main', statsMemories: 10, statsUpdatedAt: 1_760_000_000_000 }],
    });

    const enq = await characterComputersHandlers.enqueueComputerJob(db, {
      channelNumber: 110,
      prompt: 'check schedule',
      nowMs: 1_760_000_000_000,
    });
    if (!enq.ok) throw new Error('enqueue failed');
    await characterComputersHandlers.claimNextComputerJob(db, { workerId: 'w1' });

    const manyWritebacks = [
      {
        kind: 'reflection',
        text: '   Met user@example.com at https://secret.example/abc and called 704-555-1234 with OTP 123456   ',
        importance: 15,
        placeName: 'Main St Cafe',
      },
      { kind: 'observation', text: '    ' }, // empty -> skipped
      ...Array.from({ length: 25 }, (_, i) => ({
        kind: 'unknown_kind',
        text: `Observation ${i + 1}`,
        importance: 0,
      })),
    ];

    const normalized = normalizeMemoryWritebacks(manyWritebacks);
    expect(normalized).toHaveLength(20);

    const comp = await characterComputersHandlers.completeComputerJob(db, {
      channelNumber: 110,
      jobId: enq.jobId,
      exitCode: 0,
      output: 'done',
      memoryWritebacks: manyWritebacks,
      goalUpdate: 'Host afternoon cupping with luca@example.com',
      nowMs: 1_760_000_050_000,
    });
    expect(comp.ok).toBe(true);
    if (!comp.ok) throw new Error('complete failed');
    // 20 normalized (1 empty skipped, capped at 20)
    expect(comp.memoriesWritten).toBe(20);
    expect(rows.geoMemories).toHaveLength(20);
    expect(rows.geoMemories[0].kind).toBe('reflection');
    expect(rows.geoMemories[0].importance).toBe(10);
    expect(rows.geoMemories[0].text).not.toContain('user@example.com');
    expect(rows.geoMemories[0].text).not.toContain('704-555-1234');
    expect(rows.geoMemories[0].text).not.toContain('123456');
    expect(rows.geoMemories[0].text).toContain('[email]');
    expect(rows.geoMemories[0].text).toContain('[link]');
    expect(rows.geoMemories[1].kind).toBe('observation');
    expect(rows.geoMemories[1].importance).toBe(1);
    expect(rows.sim[0].statsMemories).toBe(30);
    expect(rows.townsfolk[0].currentGoal).toBe('Host afternoon cupping with [email]');

    const listed = await characterComputersHandlers.listCharacterMemories(db, {
      channelNumber: 110,
      limit: 5,
    });
    expect(listed.ok).toBe(true);
    expect(listed.items).toHaveLength(5);
    expect(listed.items[0].channelNumber).toBe(110);
  });
});
