/**
 * Self-hosted DMARC aggregate + TLS-RPT deliverability — pure summary engine (US-005).
 *
 * Counters in, rates + health grade out. No I/O, no Convex runtime, so the grading
 * math is fully unit-testable. Ingested counters are treated as untrusted: negative,
 * fractional or over-reported values are sanitized before they reach a rate.
 */

export const DELIVERABILITY_REPORT_TYPES = ['dmarc_aggregate', 'tls_rpt'] as const;
export type DeliverabilityReportType = (typeof DELIVERABILITY_REPORT_TYPES)[number];

export type DeliverabilityHealthGrade = 'healthy' | 'warning' | 'critical';

/** At or above this rate every graded dimension is healthy. */
export const DELIVERABILITY_HEALTHY_RATE = 0.98;
/** Below this rate the summary is critical. */
export const DELIVERABILITY_WARNING_RATE = 0.9;

export interface DeliverabilityReportInput {
  reportType: string;
  totalMessages?: number;
  spfPassCount?: number;
  dkimPassCount?: number;
  dmarcAlignedCount?: number;
  tlsSuccessCount?: number;
  tlsFailureCount?: number;
}

export interface DeliverabilitySummary {
  reportCount: number;
  dmarcReportCount: number;
  tlsReportCount: number;
  /** DMARC messages only; TLS-RPT sessions are counted separately. */
  totalMessages: number;
  spfPassCount: number;
  dkimPassCount: number;
  dmarcAlignedCount: number;
  spfPassRate: number;
  dkimPassRate: number;
  dmarcAlignedRate: number;
  tlsSessionCount: number;
  tlsSuccessCount: number;
  tlsFailureCount: number;
  tlsSuccessRate: number;
  healthGrade: DeliverabilityHealthGrade;
  /** Which graded dimensions are below 98%, or why nothing could be graded. */
  reasons: string[];
  /** False when there were no DMARC messages and no TLS sessions to grade. */
  hasData: boolean;
}

function sanitizeCount(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

function pct(rate: number): string {
  return `${(rate * 100).toFixed(2)}%`;
}

/**
 * Folds DMARC aggregate and TLS-RPT rows into rates and a health grade.
 *
 * Graded dimensions: DMARC alignment (when any DMARC messages arrived) and TLS
 * session success (when any TLS sessions arrived). The worst graded rate decides
 * the grade: >= 98% healthy, >= 90% warning, below that critical. Both empty
 * data and DMARC-only data without TLS-RPT sessions grade `warning` (TLS-RPT
 * data is required before grading `healthy`).
 */
export function summarizeDeliverabilityReports(
  reports: DeliverabilityReportInput[],
): DeliverabilitySummary {
  let dmarcReportCount = 0;
  let tlsReportCount = 0;
  let totalMessages = 0;
  let spfPassCount = 0;
  let dkimPassCount = 0;
  let dmarcAlignedCount = 0;
  let tlsSuccessCount = 0;
  let tlsFailureCount = 0;

  for (const report of reports ?? []) {
    const reportType = (report.reportType ?? '').trim().toLowerCase();

    if (reportType === 'dmarc_aggregate') {
      dmarcReportCount += 1;
      const messages = sanitizeCount(report.totalMessages);
      totalMessages += messages;
      spfPassCount += Math.min(sanitizeCount(report.spfPassCount), messages);
      dkimPassCount += Math.min(sanitizeCount(report.dkimPassCount), messages);
      dmarcAlignedCount += Math.min(sanitizeCount(report.dmarcAlignedCount), messages);
    } else if (reportType === 'tls_rpt') {
      tlsReportCount += 1;
      tlsSuccessCount += sanitizeCount(report.tlsSuccessCount);
      tlsFailureCount += sanitizeCount(report.tlsFailureCount);
    }
  }

  const tlsSessionCount = tlsSuccessCount + tlsFailureCount;
  const spfPassRate = totalMessages > 0 ? spfPassCount / totalMessages : 0;
  const dkimPassRate = totalMessages > 0 ? dkimPassCount / totalMessages : 0;
  const dmarcAlignedRate = totalMessages > 0 ? dmarcAlignedCount / totalMessages : 0;
  const tlsSuccessRate = tlsSessionCount > 0 ? tlsSuccessCount / tlsSessionCount : 0;

  const graded: Array<{ label: string; rate: number }> = [];
  if (totalMessages > 0) graded.push({ label: 'DMARC alignment', rate: dmarcAlignedRate });
  if (tlsSessionCount > 0) graded.push({ label: 'TLS delivery', rate: tlsSuccessRate });

  const hasTlsRpt = tlsReportCount > 0 && tlsSessionCount > 0;
  const reasons: string[] = [];
  let healthGrade: DeliverabilityHealthGrade = 'warning';

  if (graded.length === 0) {
    reasons.push('no deliverability reports ingested yet');
  } else {
    const worst = Math.min(...graded.map((g) => g.rate));
    healthGrade =
      worst >= DELIVERABILITY_HEALTHY_RATE
        ? 'healthy'
        : worst >= DELIVERABILITY_WARNING_RATE
          ? 'warning'
          : 'critical';
    for (const dimension of graded) {
      if (dimension.rate < DELIVERABILITY_HEALTHY_RATE) {
        reasons.push(
          `${dimension.label} ${pct(dimension.rate)} is below ${pct(DELIVERABILITY_HEALTHY_RATE)}`,
        );
      }
    }
    if (!hasTlsRpt) {
      if (healthGrade === 'healthy') {
        healthGrade = 'warning';
      }
      reasons.push('TLS-RPT data is required before grading healthy');
    }
  }

  return {
    reportCount: dmarcReportCount + tlsReportCount,
    dmarcReportCount,
    tlsReportCount,
    totalMessages,
    spfPassCount,
    dkimPassCount,
    dmarcAlignedCount,
    spfPassRate,
    dkimPassRate,
    dmarcAlignedRate,
    tlsSessionCount,
    tlsSuccessCount,
    tlsFailureCount,
    tlsSuccessRate,
    healthGrade,
    reasons,
    hasData: graded.length > 0,
  };
}
