import { v } from 'convex/values';
import { mutation, query, type DatabaseReader, type DatabaseWriter } from '../_generated/server';
import { requireAdminToken } from './admin';
import {
  DELIVERABILITY_REPORT_TYPES,
  summarizeDeliverabilityReports,
  type DeliverabilityReportType,
} from './deliverabilityLogic';

/**
 * Self-hosted DMARC aggregate + TLS-RPT ingestion (US-005).
 *
 * The DMARC/TLS-RPT mailbox poller posts parsed counter summaries here; the operator
 * dashboard reads the folded rates. Rows are deduplicated by `reportId`, so replaying
 * the same report updates it instead of double-counting messages.
 */

const MAX_REPORT_ID_CHARS = 200;
const MAX_LABEL_CHARS = 120;
const MAX_REPORTS_PER_SUMMARY = 5000;

export interface IngestDeliverabilityReportArgs {
  reportType: string;
  reportId?: string;
  orgName?: string;
  domain?: string;
  reporterEmail?: string;
  dateRangeBegin?: number;
  dateRangeEnd?: number;
  totalMessages?: number;
  spfPassCount?: number;
  dkimPassCount?: number;
  dmarcAlignedCount?: number;
  tlsSuccessCount?: number;
  tlsFailureCount?: number;
  receivedAt?: number;
}

const COUNT_FIELDS = [
  'totalMessages',
  'spfPassCount',
  'dkimPassCount',
  'dmarcAlignedCount',
  'tlsSuccessCount',
  'tlsFailureCount',
] as const;

function count(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

function label(value: string | undefined): string {
  return (value ?? '').trim().slice(0, MAX_LABEL_CHARS);
}

function timestamp(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.floor(value);
}

export const deliverabilityHandlers = {
  async ingestDeliverabilityReport(db: DatabaseWriter, args: IngestDeliverabilityReportArgs) {
    const reportType = (args.reportType ?? '').trim().toLowerCase();
    if (!DELIVERABILITY_REPORT_TYPES.includes(reportType as DeliverabilityReportType)) {
      return {
        ok: false as const,
        error: `reportType must be one of ${DELIVERABILITY_REPORT_TYPES.join(', ')}`,
      };
    }

    for (const field of COUNT_FIELDS) {
      const value = args[field];
      if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value < 0)) {
        return { ok: false as const, error: `${field} must be a non-negative number` };
      }
    }

    const nowMs = Date.now();
    const receivedAt = timestamp(args.receivedAt, nowMs);
    const domain = label(args.domain) || 'aitown.tv';
    const dateRangeBegin = args.dateRangeBegin !== undefined ? timestamp(args.dateRangeBegin, 0) : undefined;
    const dateRangeEnd = args.dateRangeEnd !== undefined ? timestamp(args.dateRangeEnd, 0) : undefined;

    const reportId = (
      (args.reportId ?? '').trim() ||
      `${reportType}-${domain}-${dateRangeBegin ?? 0}-${dateRangeEnd ?? receivedAt}`
    ).slice(0, MAX_REPORT_ID_CHARS);

    const rows = await db
      .query('emailDeliverabilityReports')
      .withIndex('reportType', (q) => q.eq('reportType', reportType))
      .collect();
    const existing = rows.find((row) => row.reportId === reportId);

    const counters = {
      totalMessages: count(args.totalMessages),
      spfPassCount: count(args.spfPassCount),
      dkimPassCount: count(args.dkimPassCount),
      dmarcAlignedCount: count(args.dmarcAlignedCount),
      tlsSuccessCount: count(args.tlsSuccessCount),
      tlsFailureCount: count(args.tlsFailureCount),
    };

    if (existing) {
      await db.patch(existing._id, { ...counters, receivedAt, updatedAt: nowMs });
      return {
        ok: true as const,
        duplicate: true as const,
        reportId,
        reportType,
        receivedAt,
        ...counters,
      };
    }

    await db.insert('emailDeliverabilityReports', {
      reportId,
      reportType,
      orgName: label(args.orgName),
      domain,
      reporterEmail: (args.reporterEmail ?? '').trim() || undefined,
      dateRangeBegin,
      dateRangeEnd,
      ...counters,
      receivedAt,
      createdAt: nowMs,
      updatedAt: nowMs,
    });

    return {
      ok: true as const,
      duplicate: false as const,
      reportId,
      reportType,
      receivedAt,
      ...counters,
    };
  },

  async getDeliverabilitySummary(db: DatabaseReader, args: { sinceMs?: number } = {}) {
    const sinceMs =
      typeof args.sinceMs === 'number' && Number.isFinite(args.sinceMs)
        ? Math.floor(args.sinceMs)
        : undefined;

    const rows = await db
      .query('emailDeliverabilityReports')
      .withIndex('receivedAt')
      .order('desc')
      .take(MAX_REPORTS_PER_SUMMARY);

    const scoped = sinceMs === undefined ? rows : rows.filter((row) => row.receivedAt >= sinceMs);

    return {
      ok: true as const,
      sinceMs: sinceMs ?? null,
      ...summarizeDeliverabilityReports(scoped),
    };
  },
};

export const ingestDeliverabilityReport = mutation({
  args: {
    token: v.string(),
    reportType: v.string(),
    reportId: v.optional(v.string()),
    orgName: v.optional(v.string()),
    domain: v.optional(v.string()),
    reporterEmail: v.optional(v.string()),
    dateRangeBegin: v.optional(v.number()),
    dateRangeEnd: v.optional(v.number()),
    totalMessages: v.optional(v.number()),
    spfPassCount: v.optional(v.number()),
    dkimPassCount: v.optional(v.number()),
    dmarcAlignedCount: v.optional(v.number()),
    tlsSuccessCount: v.optional(v.number()),
    tlsFailureCount: v.optional(v.number()),
    receivedAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return await deliverabilityHandlers.ingestDeliverabilityReport(ctx.db, args);
  },
});

export const getDeliverabilitySummary = query({
  args: { token: v.string(), sinceMs: v.optional(v.number()) },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return await deliverabilityHandlers.getDeliverabilitySummary(ctx.db, { sinceMs: args.sinceMs });
  },
});
