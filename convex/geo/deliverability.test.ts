import { describe, expect, test } from 'bun:test';
import {
  DELIVERABILITY_HEALTHY_RATE,
  DELIVERABILITY_WARNING_RATE,
  summarizeDeliverabilityReports,
} from './deliverabilityLogic';
import { deliverabilityHandlers } from './deliverability';

describe('summarizeDeliverabilityReports', () => {
  test('thresholds are 98% healthy / 90% warning', () => {
    expect(DELIVERABILITY_HEALTHY_RATE).toBe(0.98);
    expect(DELIVERABILITY_WARNING_RATE).toBe(0.9);
  });

  test('empty state reports no data and never claims healthy', () => {
    const summary = summarizeDeliverabilityReports([]);
    expect(summary.totalMessages).toBe(0);
    expect(summary.spfPassRate).toBe(0);
    expect(summary.dkimPassRate).toBe(0);
    expect(summary.dmarcAlignedRate).toBe(0);
    expect(summary.tlsSuccessRate).toBe(0);
    expect(summary.healthGrade).toBe('warning');
    expect(summary.hasData).toBe(false);
    expect(summary.reasons[0]).toContain('no deliverability reports');
  });

  test('requires TLS-RPT data before grading healthy (DMARC-only grades warning)', () => {
    const dmarcOnly = summarizeDeliverabilityReports([
      {
        reportType: 'dmarc_aggregate',
        totalMessages: 100,
        spfPassCount: 100,
        dkimPassCount: 100,
        dmarcAlignedCount: 100,
      },
    ]);
    expect(dmarcOnly.healthGrade).toBe('warning');
    expect(dmarcOnly.hasData).toBe(true);
    expect(dmarcOnly.tlsReportCount).toBe(0);
    expect(dmarcOnly.tlsSessionCount).toBe(0);
    expect(dmarcOnly.reasons.join(' ')).toContain('TLS-RPT');

    const zeroSessionTls = summarizeDeliverabilityReports([
      { reportType: 'dmarc_aggregate', totalMessages: 100, dmarcAlignedCount: 100 },
      { reportType: 'tls_rpt', tlsSuccessCount: 0, tlsFailureCount: 0 },
    ]);
    expect(zeroSessionTls.healthGrade).toBe('warning');
    expect(zeroSessionTls.reasons.join(' ')).toContain('TLS-RPT');
  });

  test('grades healthy at or above 98% DMARC alignment when TLS-RPT is also healthy', () => {
    const summary = summarizeDeliverabilityReports([
      {
        reportType: 'dmarc_aggregate',
        totalMessages: 100,
        spfPassCount: 100,
        dkimPassCount: 99,
        dmarcAlignedCount: 100,
      },
      {
        reportType: 'tls_rpt',
        tlsSuccessCount: 50,
        tlsFailureCount: 0,
      },
    ]);
    expect(summary.healthGrade).toBe('healthy');
    expect(summary.hasData).toBe(true);
    expect(summary.reasons).toEqual([]);
    expect(summary.dmarcAlignedRate).toBe(1);
    expect(summary.dkimPassRate).toBeCloseTo(0.99, 6);

    // Exactly 98% is still healthy when TLS-RPT is present and passing.
    expect(
      summarizeDeliverabilityReports([
        { reportType: 'dmarc_aggregate', totalMessages: 50, dmarcAlignedCount: 49 },
        { reportType: 'tls_rpt', tlsSuccessCount: 50, tlsFailureCount: 0 },
      ]).healthGrade,
    ).toBe('healthy');
  });

  test('grades warning between 90% and 98% alignment', () => {
    const summary = summarizeDeliverabilityReports([
      { reportType: 'dmarc_aggregate', totalMessages: 100, dmarcAlignedCount: 95 },
    ]);
    expect(summary.healthGrade).toBe('warning');
    expect(summary.reasons[0]).toContain('DMARC alignment');
    expect(summary.reasons[0]).toContain('95.00%');

    expect(
      summarizeDeliverabilityReports([
        { reportType: 'dmarc_aggregate', totalMessages: 10, dmarcAlignedCount: 9 },
      ]).healthGrade,
    ).toBe('warning');
  });

  test('grades critical below 90% alignment', () => {
    const summary = summarizeDeliverabilityReports([
      { reportType: 'dmarc_aggregate', totalMessages: 100, dmarcAlignedCount: 80 },
    ]);
    expect(summary.healthGrade).toBe('critical');
    expect(summary.hasData).toBe(true);
    expect(summary.reasons[0]).toContain('DMARC alignment');

    expect(
      summarizeDeliverabilityReports([
        { reportType: 'dmarc_aggregate', totalMessages: 10, dmarcAlignedCount: 0 },
      ]).healthGrade,
    ).toBe('critical');
  });

  test('folds several reports and clamps over-reported counters', () => {
    const summary = summarizeDeliverabilityReports([
      {
        reportType: 'dmarc_aggregate',
        totalMessages: 60,
        spfPassCount: 60,
        dkimPassCount: 30,
        dmarcAlignedCount: 60,
      },
      {
        reportType: 'DMARC_Aggregate',
        totalMessages: 40,
        spfPassCount: 500, // over-reported -> clamped to 40
        dkimPassCount: -10, // negative -> 0
        dmarcAlignedCount: 38,
      },
      {
        reportType: 'tls_rpt',
        tlsSuccessCount: 100,
        tlsFailureCount: 0,
      },
    ]);
    expect(summary.dmarcReportCount).toBe(2);
    expect(summary.totalMessages).toBe(100);
    expect(summary.spfPassCount).toBe(100);
    expect(summary.spfPassRate).toBe(1);
    expect(summary.dkimPassCount).toBe(30);
    expect(summary.dkimPassRate).toBeCloseTo(0.3, 6);
    expect(summary.dmarcAlignedCount).toBe(98);
    expect(summary.dmarcAlignedRate).toBeCloseTo(0.98, 6);
    expect(summary.healthGrade).toBe('healthy');
  });

  test('tls-rpt rows are graded on sessions, not message counts', () => {
    const healthy = summarizeDeliverabilityReports([
      { reportType: 'tls_rpt', tlsSuccessCount: 100, tlsFailureCount: 0 },
    ]);
    expect(healthy.dmarcReportCount).toBe(0);
    expect(healthy.tlsReportCount).toBe(1);
    expect(healthy.totalMessages).toBe(0);
    expect(healthy.tlsSessionCount).toBe(100);
    expect(healthy.tlsSuccessRate).toBe(1);
    expect(healthy.healthGrade).toBe('healthy');

    const failing = summarizeDeliverabilityReports([
      { reportType: 'tls_rpt', tlsSuccessCount: 50, tlsFailureCount: 50 },
    ]);
    expect(failing.tlsSuccessRate).toBeCloseTo(0.5, 6);
    expect(failing.healthGrade).toBe('critical');

    const both = summarizeDeliverabilityReports([
      { reportType: 'dmarc_aggregate', totalMessages: 100, dmarcAlignedCount: 100 },
      { reportType: 'tls_rpt', tlsSuccessCount: 90, tlsFailureCount: 10 },
    ]);
    expect(both.healthGrade).toBe('warning');
    expect(both.reasons.join(' ')).toContain('TLS delivery');
  });
});

function makeFakeDb(seed: Record<string, any[]> = {}) {
  const rows: Record<string, any[]> = {};
  for (const [table, list] of Object.entries(seed)) rows[table] = list.map((r) => ({ ...r }));
  let seq = 1000;

  const clone = (row: any) => ({ ...row });
  const timeOf = (row: any) => row.receivedAt ?? row.createdAt ?? 0;

  const chain = (table: string, preds: Array<(r: any) => boolean>) => {
    const filtered = () => (rows[table] ?? []).filter((r) => preds.every((p) => p(r)));
    const sorted = (dir: 'asc' | 'desc') => {
      const copy = [...filtered()];
      const asc = dir !== 'desc';
      copy.sort((a, b) => (asc ? timeOf(a) - timeOf(b) : timeOf(b) - timeOf(a)));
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
  };

  return { db, rows };
}

const NOW = 1_760_000_000_000;

const HEALTHY_REPORT = {
  _id: 'emailDeliverabilityReports:1',
  reportId: 'google.com-aitown.tv-1',
  reportType: 'dmarc_aggregate',
  totalMessages: 100,
  spfPassCount: 100,
  dkimPassCount: 99,
  dmarcAlignedCount: 100,
  tlsSuccessCount: 0,
  tlsFailureCount: 0,
  receivedAt: NOW - 1000,
  createdAt: NOW - 1000,
  updatedAt: NOW - 1000,
};

describe('deliverability handlers (US-005)', () => {
  test('empty summary reports the warning empty state', async () => {
    const { db } = makeFakeDb({});
    const summary = await deliverabilityHandlers.getDeliverabilitySummary(db);
    expect(summary.ok).toBe(true);
    expect(summary.totalMessages).toBe(0);
    expect(summary.healthGrade).toBe('warning');
    expect(summary.hasData).toBe(false);
    expect(summary.sinceMs).toBeNull();
  });

  test('ingest -> summary folds DMARC and TLS-RPT reports', async () => {
    const { db, rows } = makeFakeDb({});

    const dmarc = await deliverabilityHandlers.ingestDeliverabilityReport(db, {
      reportType: 'dmarc_aggregate',
      reportId: 'report-dmarc-1',
      orgName: 'google.com',
      domain: 'aitown.tv',
      reporterEmail: 'noreply-dmarc-support@google.com',
      dateRangeBegin: NOW - 86_400_000,
      dateRangeEnd: NOW,
      totalMessages: 200,
      spfPassCount: 198,
      dkimPassCount: 196,
      dmarcAlignedCount: 195,
      receivedAt: NOW,
    });
    expect(dmarc.ok).toBe(true);
    if (!dmarc.ok) throw new Error('ingest failed');
    expect(dmarc.duplicate).toBe(false);
    expect(dmarc.reportId).toBe('report-dmarc-1');

    const tls = await deliverabilityHandlers.ingestDeliverabilityReport(db, {
      reportType: 'tls_rpt',
      reportId: 'report-tls-1',
      orgName: 'google.com',
      domain: 'aitown.tv',
      tlsSuccessCount: 95,
      tlsFailureCount: 5,
      receivedAt: NOW,
    });
    expect(tls.ok).toBe(true);
    expect(rows.emailDeliverabilityReports).toHaveLength(2);
    expect(rows.emailDeliverabilityReports[0].domain).toBe('aitown.tv');
    expect(rows.emailDeliverabilityReports[0].tlsSuccessCount).toBe(0);

    const summary = await deliverabilityHandlers.getDeliverabilitySummary(db);
    expect(summary.totalMessages).toBe(200);
    expect(summary.spfPassRate).toBeCloseTo(198 / 200, 6);
    expect(summary.dkimPassRate).toBeCloseTo(196 / 200, 6);
    expect(summary.dmarcAlignedRate).toBeCloseTo(195 / 200, 6);
    expect(summary.tlsSessionCount).toBe(100);
    expect(summary.tlsSuccessRate).toBeCloseTo(0.95, 6);
    expect(summary.healthGrade).toBe('warning');
    expect(summary.reasons.join(' ')).toContain('DMARC alignment');
    expect(summary.reasons.join(' ')).toContain('TLS delivery');
  });

  test('re-ingesting the same reportId upserts instead of double counting', async () => {
    const { db, rows } = makeFakeDb({
      emailDeliverabilityReports: [
        HEALTHY_REPORT,
        {
          _id: 'emailDeliverabilityReports:tls1',
          reportId: 'google.com-aitown.tv-tls-1',
          reportType: 'tls_rpt',
          totalMessages: 0,
          spfPassCount: 0,
          dkimPassCount: 0,
          dmarcAlignedCount: 0,
          tlsSuccessCount: 50,
          tlsFailureCount: 0,
          receivedAt: NOW - 1000,
          createdAt: NOW - 1000,
          updatedAt: NOW - 1000,
        },
      ],
    });

    const replay = await deliverabilityHandlers.ingestDeliverabilityReport(db, {
      reportType: 'dmarc_aggregate',
      reportId: 'google.com-aitown.tv-1',
      domain: 'aitown.tv',
      totalMessages: 100,
      spfPassCount: 100,
      dkimPassCount: 100,
      dmarcAlignedCount: 100,
      receivedAt: NOW,
    });
    expect(replay.ok).toBe(true);
    if (!replay.ok) throw new Error('replay should be accepted');
    expect(replay.duplicate).toBe(true);
    expect(rows.emailDeliverabilityReports).toHaveLength(2);

    const summary = await deliverabilityHandlers.getDeliverabilitySummary(db);
    expect(summary.totalMessages).toBe(100);
    expect(summary.dkimPassCount).toBe(100);
    expect(summary.healthGrade).toBe('healthy');
  });

  test('ingest rejects unknown report types and negative or non-numeric counts', async () => {
    const { db, rows } = makeFakeDb({});

    const badType = await deliverabilityHandlers.ingestDeliverabilityReport(db, {
      reportType: 'spf_only',
      totalMessages: 10,
    });
    expect(badType.ok).toBe(false);
    if (badType.ok) throw new Error('unknown reportType should be rejected');
    expect(badType.error).toContain('reportType');

    const negative = await deliverabilityHandlers.ingestDeliverabilityReport(db, {
      reportType: 'dmarc_aggregate',
      totalMessages: -5,
    });
    expect(negative.ok).toBe(false);
    if (negative.ok) throw new Error('negative count should be rejected');
    expect(negative.error).toContain('totalMessages');

    const notANumber = await deliverabilityHandlers.ingestDeliverabilityReport(db, {
      reportType: 'tls_rpt',
      tlsSuccessCount: Number.NaN,
    });
    expect(notANumber.ok).toBe(false);

    expect(rows.emailDeliverabilityReports ?? []).toHaveLength(0);
  });

  test('summary honors the sinceMs window', async () => {
    const { db } = makeFakeDb({
      emailDeliverabilityReports: [
        {
          ...HEALTHY_REPORT,
          _id: 'emailDeliverabilityReports:old',
          reportId: 'old-report',
          totalMessages: 1000,
          dmarcAlignedCount: 0,
          receivedAt: NOW - 30 * 86_400_000,
          createdAt: NOW - 30 * 86_400_000,
        },
        { ...HEALTHY_REPORT, _id: 'emailDeliverabilityReports:new', reportId: 'new-report' },
        {
          _id: 'emailDeliverabilityReports:new-tls',
          reportId: 'new-tls-report',
          reportType: 'tls_rpt',
          totalMessages: 0,
          spfPassCount: 0,
          dkimPassCount: 0,
          dmarcAlignedCount: 0,
          tlsSuccessCount: 50,
          tlsFailureCount: 0,
          receivedAt: NOW - 1000,
          createdAt: NOW - 1000,
          updatedAt: NOW - 1000,
        },
      ],
    });

    const all = await deliverabilityHandlers.getDeliverabilitySummary(db);
    expect(all.reportCount).toBe(3);
    expect(all.totalMessages).toBe(1100);
    expect(all.healthGrade).toBe('critical');

    const recent = await deliverabilityHandlers.getDeliverabilitySummary(db, {
      sinceMs: NOW - 7 * 86_400_000,
    });
    expect(recent.sinceMs).toBe(NOW - 7 * 86_400_000);
    expect(recent.reportCount).toBe(2);
    expect(recent.totalMessages).toBe(100);
    expect(recent.healthGrade).toBe('healthy');
  });
});
