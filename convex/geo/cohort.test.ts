import { describe, expect, test } from 'bun:test';
import { registerAdminHttpRoutes } from './adminHttp';
import { cohortHandlers } from './cohort';
import {
  evaluateResidentReadiness,
  summarizeCohortStatus,
  validateCohortChannels,
} from './cohortLogic';

function makeFakeDb(seed: Record<string, any[]> = {}) {
  const rows: Record<string, any[]> = {};
  for (const [table, list] of Object.entries(seed)) rows[table] = list.map((r) => ({ ...r }));
  let seq = 1;
  const clone = (row: any) => ({ ...row });

  const chain = (table: string, preds: Array<(r: any) => boolean>) => {
    const filtered = () => (rows[table] ?? []).filter((r) => preds.every((p) => p(r)));
    const ordered = (dir: 'asc' | 'desc') => {
      const sorted = () => {
        const copy = [...filtered()];
        copy.sort((a, b) => {
          const av = a.createdAt ?? a.channelNumber ?? 0;
          const bv = b.createdAt ?? b.channelNumber ?? 0;
          return dir === 'desc' ? bv - av : av - bv;
        });
        return copy;
      };
      return {
        take: async (n: number) => sorted().slice(0, n).map(clone),
        first: async () => {
          const hit = sorted()[0];
          return hit ? clone(hit) : null;
        },
        collect: async () => sorted().map(clone),
      };
    };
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
    };
  };

  const db: any = {
    query: (table: string) => {
      if (table === 'characterLocationHistory') {
        throw new Error('cohort.getCohortStatus must NOT scan characterLocationHistory');
      }
      return chain(table, []);
    },
    insert: async (table: string, doc: any) => {
      const id = `${table}:${seq++}`;
      rows[table] = rows[table] ?? [];
      rows[table].push({ _id: id, ...doc });
      return id;
    },
    patch: async (id: string, patch: any) => {
      for (const list of Object.values(rows)) {
        const hit = list.find((r) => r._id === id);
        if (hit) Object.assign(hit, patch);
      }
    },
  };
  return { db, rows };
}

describe('F5 Cohort Onboarding & Readiness', () => {
  test('validateCohortChannels rejects invalid inputs atomically and deduplicates valid channels', () => {
    expect(() => validateCohortChannels([])).toThrow();
    expect(() => validateCohortChannels('110')).toThrow();
    expect(() => validateCohortChannels([0])).toThrow();
    expect(() => validateCohortChannels([1621])).toThrow();
    expect(() => validateCohortChannels([999, 1621])).toThrow();
    expect(() => validateCohortChannels([true])).toThrow();
    expect(() => validateCohortChannels([12.5])).toThrow();
    expect(validateCohortChannels([110, 111, 110, 205])).toEqual([110, 111, 205]);
  });

  test('evaluateResidentReadiness & summarizeCohortStatus compute all 7 readiness dimensions', () => {
    const ready = evaluateResidentReadiness({
      channelNumber: 110,
      hubSlug: 'ballantyne',
      idx: 1,
      name: 'Luca Floyd',
      locationHistoryAttached: true,
      googleCalendarId: 'cal-110',
      computer: { status: 'idle' },
      device: {
        deviceId: 'and-ch0110',
        lockComplianceStatus: 'verified_locked',
        proxyEndpoint: 'socks5://127.0.0.1:1080',
      },
      gmail: { warmupStatus: 'active' },
    });
    expect(ready.ready).toBe(true);
    expect(ready.missingDimensions).toEqual([]);

    const summary = summarizeCohortStatus({
      hubs: [{ slug: 'ballantyne', name: 'Ballantyne', order: 1 }],
      residents: [
        {
          channelNumber: 110,
          hubSlug: 'ballantyne',
          idx: 1,
          name: 'Luca Floyd',
          locationHistoryAttached: true,
          googleCalendarId: 'cal-110',
          computer: { status: 'idle' },
          device: {
            deviceId: 'and-ch0110',
            lockComplianceStatus: 'verified_locked',
            proxyEndpoint: 'socks5://127.0.0.1:1080',
          },
          gmail: { warmupStatus: 'active' },
        },
        {
          channelNumber: 111,
          hubSlug: 'ballantyne',
          idx: 2,
          name: 'Maya Lin',
        },
      ],
      computers: [{ channelNumber: 110, status: 'idle' }],
    });

    expect(summary.ok).toBe(true);
    expect(summary.totalResidents).toBe(2);
    expect(summary.computersProvisioned).toBe(1);
    expect(summary.mailboxesReady).toBe(1);
    expect(summary.missingChannels).toEqual([111]);
    expect(Array.isArray(summary.byHub)).toBe(false);
    expect(Object.keys(summary.byHub)).toEqual(['ballantyne']);
    expect(summary.byHub.ballantyne.fullyReady).toBe(1);
    expect(summary.byHub.ballantyne.total).toBe(2);
  });

  test('cohortHandlers.getCohortStatus avoids characterLocationHistory scans and reports status', async () => {
    const { db } = makeFakeDb({
      hubs: [{ _id: 'hubs:1', slug: 'ballantyne', name: 'Ballantyne', order: 1 }],
      townsfolk: [
        {
          _id: 't:110',
          hubSlug: 'ballantyne',
          idx: 1,
          channelNumber: 110,
          name: 'Luca Floyd',
          locationHistoryAttached: true,
          googleCalendarId: 'ch0110.ics',
        },
        {
          _id: 't:111',
          hubSlug: 'ballantyne',
          idx: 2,
          channelNumber: 111,
          name: 'Maya Lin',
        },
      ],
      characterComputers: [{ _id: 'cc:110', channelNumber: 110, status: 'running' }],
      characterDevices: [
        {
          _id: 'cd:110',
          hubSlug: 'ballantyne',
          idx: 1,
          deviceId: 'dev-110',
          lockComplianceStatus: 'verified_locked',
          proxyEndpoint: 'socks5://127.0.0.1:1081',
        },
      ],
      stalwartOutbox: [{ _id: 'so:110', channelNumber: 110, status: 'sent', createdAt: 1000 }],
    });

    const status = await cohortHandlers.getCohortStatus(db, {});
    expect(status.ok).toBe(true);
    expect(status.totalResidents).toBe(2);
    expect(status.computersProvisioned).toBe(1);
    expect(status.activeComputers).toBe(1);
    expect(status.quarantinedComputers).toBe(0);
    expect(status.mailboxesReady).toBe(1);
    expect(status.missingChannels).toEqual([111]);
    expect(Array.isArray(status.byHub)).toBe(false);
    expect(status.byHub.ballantyne).toMatchObject({
      slug: 'ballantyne',
      total: 2,
      computersProvisioned: 1,
      mailboxesReady: 1,
    });

    const scopedStatus = await cohortHandlers.getCohortStatus(db, { channels: [110] });
    expect(scopedStatus.totalResidents).toBe(1);
    expect(scopedStatus.computersProvisioned).toBe(1);
    expect(scopedStatus.mailboxesReady).toBe(1);
    expect(scopedStatus.missingChannels).toEqual([]);
  });

  test('cohortHandlers.onboardCohort supports dryRun (zero mutations) and idempotent provisioning + audit log', async () => {
    const { db, rows } = makeFakeDb({
      townsfolk: [
        { _id: 't:110', hubSlug: 'ballantyne', idx: 1, channelNumber: 110, name: 'Luca Floyd' },
        { _id: 't:111', hubSlug: 'ballantyne', idx: 2, channelNumber: 111, name: 'Maya Lin' },
      ],
    });

    const dry = await cohortHandlers.onboardCohort(db, {
      channels: [110, 111],
      dryRun: true,
      nowMs: 1_760_000_000_000,
    });
    expect(dry.ok).toBe(true);
    expect(dry.dryRun).toBe(true);
    expect(dry.provisioned).toBe(0);
    expect(dry.results.map((r) => r.status)).toEqual(['would_provision', 'would_provision']);
    expect(rows.characterComputers ?? []).toHaveLength(0);
    expect(rows.adminAuditLog ?? []).toHaveLength(0);

    const first = await cohortHandlers.onboardCohort(db, {
      channels: [110, 111],
      dryRun: false,
      nowMs: 1_760_000_010_000,
    });
    expect(first.ok).toBe(true);
    expect(first.provisioned).toBe(2);
    expect(first.alreadyReady).toBe(0);
    expect(rows.characterComputers).toHaveLength(2);
    expect(rows.adminAuditLog).toHaveLength(1);
    expect(rows.adminAuditLog[0].action).toBe('cohort_onboard');

    // Second run is idempotent
    const second = await cohortHandlers.onboardCohort(db, {
      channels: [110, 111],
      dryRun: false,
      nowMs: 1_760_000_020_000,
    });
    expect(second.provisioned).toBe(0);
    expect(second.alreadyReady).toBe(2);
    expect(second.results.map((r) => r.status)).toEqual(['already_ready', 'already_ready']);
    expect(rows.characterComputers).toHaveLength(2);
  });

  test('cohortHandlers.onboardCohort supports hubSlug + count selection and rejects invalid hub/count', async () => {
    const { db, rows } = makeFakeDb({
      hubs: [
        { _id: 'h:1', slug: 'ballantyne', name: 'Ballantyne', order: 1 },
        { _id: 'h:2', slug: 'south-end', name: 'South End', order: 2 },
      ],
      townsfolk: [
        { _id: 't:110', hubSlug: 'ballantyne', idx: 1, channelNumber: 110, name: 'Luca Floyd' },
        { _id: 't:112', hubSlug: 'ballantyne', idx: 3, channelNumber: 112, name: 'Aria Chen' },
        { _id: 't:111', hubSlug: 'ballantyne', idx: 2, channelNumber: 111, name: 'Maya Lin' },
        { _id: 't:201', hubSlug: 'south-end', idx: 0, channelNumber: 201, name: 'Noah Brooks' },
      ],
      characterComputers: [
        { _id: 'cc:110', channelNumber: 110, hubSlug: 'ballantyne', status: 'idle' },
      ],
    });

    // Dry run with hubSlug + count selects unprovisioned channels first, sorted by channelNumber
    const dryHub = await cohortHandlers.onboardCohort(db, {
      hubSlug: 'ballantyne',
      count: 2,
      dryRun: true,
      nowMs: 1_760_000_000_000,
    });
    expect(dryHub.ok).toBe(true);
    expect(dryHub.dryRun).toBe(true);
    expect(dryHub.requested).toBe(2);
    expect(dryHub.wouldProvision).toBe(2);
    expect(dryHub.results.map((r) => r.channelNumber)).toEqual([111, 112]);
    expect(rows.characterComputers).toHaveLength(1);
    expect(rows.adminAuditLog ?? []).toHaveLength(0);

    // Real run provisions 111 first when count: 1
    const first = await cohortHandlers.onboardCohort(db, {
      hubSlug: 'ballantyne',
      count: 1,
      dryRun: false,
      nowMs: 1_760_000_010_000,
    });
    expect(first.provisioned).toBe(1);
    expect(first.results.map((r) => r.channelNumber)).toEqual([111]);
    expect(rows.characterComputers).toHaveLength(2);
    expect(rows.adminAuditLog).toHaveLength(1);

    // Count-only across all hubs selects next unprovisioned (112, 201)
    const crossHub = await cohortHandlers.onboardCohort(db, {
      count: 2,
      dryRun: false,
      nowMs: 1_760_000_020_000,
    });
    expect(crossHub.provisioned).toBe(2);
    expect(crossHub.results.map((r) => r.channelNumber)).toEqual([112, 201]);

    // Unknown hubSlug and invalid counts reject cleanly with zero writes
    await expect(
      cohortHandlers.onboardCohort(db, { hubSlug: 'nonexistent-hub', count: 2 }),
    ).rejects.toThrow(/Unknown hubSlug/i);
    await expect(
      cohortHandlers.onboardCohort(db, { hubSlug: 'ballantyne', count: 0 }),
    ).rejects.toThrow(/count must be a positive integer/i);
    await expect(
      cohortHandlers.onboardCohort(db, { hubSlug: 'ballantyne', count: 1621 }),
    ).rejects.toThrow(/count must be a positive integer/i);
    await expect(cohortHandlers.onboardCohort(db, {})).rejects.toThrow(/channels|hubSlug/i);
    expect(rows.characterComputers).toHaveLength(4);
  });

  test('adminHttp registers F4/F5 routes and maps error statuses cleanly', async () => {
    const prevAdmin = process.env.ADMIN_TOKEN;
    process.env.ADMIN_TOKEN = 'op-tok';
    try {
      const registered: Array<{ path: string; method: string; handler: any }> = [];
      registerAdminHttpRoutes({ route: (spec: any) => registered.push(spec) } as any);

      const memoriesRoute = registered.find((r) => r.path === '/admin-api/memories' && r.method === 'GET');
      const statusRoute = registered.find((r) => r.path === '/admin-api/cohort/status' && r.method === 'GET');
      const onboardRoute = registered.find((r) => r.path === '/admin-api/cohort/onboard' && r.method === 'POST');
      const runRoute = registered.find((r) => r.path === '/admin-api/computer/run' && r.method === 'POST');
      const completeRoute = registered.find(
        (r) => r.path === '/admin-api/computer/complete' && r.method === 'POST',
      );

      expect(memoriesRoute).toBeDefined();
      expect(statusRoute).toBeDefined();
      expect(onboardRoute).toBeDefined();

      const badOnboard = await onboardRoute!.handler._handler(
        { runMutation: async () => ({ ok: true }) },
        new Request('https://aitown.tv/admin-api/cohort/onboard', {
          method: 'POST',
          headers: { Authorization: 'Bearer op-tok', 'Content-Type': 'application/json' },
          body: JSON.stringify({ channels: 'invalid' }),
        }),
      );
      expect(badOnboard.status).toBe(400);
      expect((await badOnboard.json()).ok).toBe(false);

      // Empty {} body -> 400
      const emptyOnboard = await onboardRoute!.handler._handler(
        { runMutation: async () => ({ ok: true }) },
        new Request('https://aitown.tv/admin-api/cohort/onboard', {
          method: 'POST',
          headers: { Authorization: 'Bearer op-tok', 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        }),
      );
      expect(emptyOnboard.status).toBe(400);

      // Preserves atomic 400 on channels: [], [0], [1621], [999, 1621] via real cohortHandlers
      const { db: atomicDb, rows: atomicRows } = makeFakeDb({
        hubs: [{ _id: 'h:1', slug: 'ballantyne', name: 'Ballantyne', order: 1 }],
        townsfolk: [
          { _id: 't:110', hubSlug: 'ballantyne', idx: 1, channelNumber: 110, name: 'Luca Floyd' },
        ],
      });
      for (const badPayload of [
        { channels: [] },
        { channels: [0] },
        { channels: [1621] },
        { channels: [999, 1621] },
        { hubSlug: '', count: 1 },
        { hubSlug: 'ballantyne', count: 0 },
        { hubSlug: 'ballantyne', count: 1.5 },
        { hubSlug: 'unknown-hub', count: 2 },
      ]) {
        const resp = await onboardRoute!.handler._handler(
          {
            runMutation: async (_fn: any, args: any) =>
              cohortHandlers.onboardCohort(atomicDb, {
                channels: args.channels,
                hubSlug: args.hubSlug,
                count: args.count,
                dryRun: args.dryRun,
                actor: args.actor,
              }),
          },
          new Request('https://aitown.tv/admin-api/cohort/onboard', {
            method: 'POST',
            headers: { Authorization: 'Bearer op-tok', 'Content-Type': 'application/json' },
            body: JSON.stringify(badPayload),
          }),
        );
        expect(resp.status).toBe(400);
        expect((await resp.json()).ok).toBe(false);
      }
      expect(atomicRows.characterComputers ?? []).toHaveLength(0);

      // HTTP route forwards { hubSlug, count, dryRun } without channels
      let capturedHubOnboardArgs: any = null;
      const okHubOnboard = await onboardRoute!.handler._handler(
        {
          runMutation: async (_fn: any, args: any) => {
            capturedHubOnboardArgs = args;
            return { ok: true, dryRun: true, requested: 2, provisioned: 0, alreadyReady: 0, wouldProvision: 2, results: [] };
          },
        },
        new Request('https://aitown.tv/admin-api/cohort/onboard', {
          method: 'POST',
          headers: { Authorization: 'Bearer op-tok', 'Content-Type': 'application/json' },
          body: JSON.stringify({ hubSlug: 'ballantyne', count: 2, dryRun: true }),
        }),
      );
      expect(okHubOnboard.status).toBe(200);
      expect(capturedHubOnboardArgs).toMatchObject({
        hubSlug: 'ballantyne',
        count: 2,
        dryRun: true,
      });
      expect(capturedHubOnboardArgs.channels).toBeUndefined();

      const badRun = await runRoute!.handler._handler(
        { runMutation: async () => ({ ok: false, error: 'prompt is required' }) },
        new Request('https://aitown.tv/admin-api/computer/run', {
          method: 'POST',
          headers: { Authorization: 'Bearer op-tok', 'Content-Type': 'application/json' },
          body: JSON.stringify({ channelNumber: 110, prompt: '' }),
        }),
      );
      expect(badRun.status).toBe(400);

      const conflictComplete = await completeRoute!.handler._handler(
        {
          runMutation: async () => ({
            ok: false,
            error: 'Invalid computer job transition: completed + complete',
          }),
        },
        new Request('https://aitown.tv/admin-api/computer/complete', {
          method: 'POST',
          headers: { Authorization: 'Bearer op-tok', 'Content-Type': 'application/json' },
          body: JSON.stringify({ channelNumber: 110, jobId: 'ch0110-job-0001' }),
        }),
      );
      expect(conflictComplete.status).toBe(409);

      let capturedCompleteArgs: any = null;
      const okComplete = await completeRoute!.handler._handler(
        {
          runMutation: async (_fn: any, args: any) => {
            capturedCompleteArgs = args;
            return { ok: true, memoriesWritten: 1 };
          },
        },
        new Request('https://aitown.tv/admin-api/computer/complete', {
          method: 'POST',
          headers: { Authorization: 'Bearer op-tok', 'Content-Type': 'application/json' },
          body: JSON.stringify({
            channelNumber: 110,
            jobId: 'ch0110-job-0001',
            memoryWritebacks: [{ kind: 'observation', text: 'Visited market' }],
            goalUpdate: 'Bake sourdough',
          }),
        }),
      );
      expect(okComplete.status).toBe(200);
      expect(capturedCompleteArgs.memoryWritebacks).toHaveLength(1);
      expect(capturedCompleteArgs.goalUpdate).toBe('Bake sourdough');
    } finally {
      if (prevAdmin === undefined) delete process.env.ADMIN_TOKEN;
      else process.env.ADMIN_TOKEN = prevAdmin;
    }
  });
});
