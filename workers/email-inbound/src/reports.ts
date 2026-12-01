/**
 * Pure parsers for the deliverability report mailboxes (dmarc@ / tlsrpt@).
 *
 * Cloudflare Email Workers get the raw MIME bytes; postal-mime hands us the
 * attachments and body. Everything here is string/bytes in, plain object out — no
 * I/O and no bindings — so the parsing rules are unit-testable under `bun test`
 * without a Worker runtime. The returned objects are already shaped like the body
 * `/admin-api/email/deliverability/ingest` accepts.
 */

export type DeliverabilityReportKind = 'dmarc_aggregate' | 'tls_rpt';

export interface ParsedDeliverabilityReport {
  reportType: DeliverabilityReportKind;
  reportId?: string;
  orgName?: string;
  domain?: string;
  reporterEmail?: string;
  dateRangeBegin?: number;
  dateRangeEnd?: number;
  totalMessages: number;
  spfPassCount: number;
  dkimPassCount: number;
  dmarcAlignedCount: number;
  tlsSuccessCount: number;
  tlsFailureCount: number;
}

const MAX_TEXT_CHARS = 8_000_000;

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function decodeEntities(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_match, code: string) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_match, code: string) =>
      String.fromCharCode(parseInt(code, 16)),
    )
    .replace(/&amp;/g, '&');
}

function firstBlock(text: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'i').exec(text);
  return match ? match[1] : undefined;
}

function allBlocks(text: string, tag: string): string[] {
  const pattern = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'gi');
  const out: string[] = [];
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    out.push(match[1]);
  }
  return out;
}

function tagText(text: string, tag: string): string | undefined {
  const raw = firstBlock(text, tag);
  if (raw === undefined) return undefined;
  const value = decodeEntities(raw.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
  return value || undefined;
}

function toCount(value: string | undefined, fallback = 0): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return Math.floor(parsed);
}

/** DMARC `<date_range><begin>` is unix seconds; TLS-RPT uses ISO-8601 strings. */
function toEpochMs(value: string | number | undefined): number | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return undefined;
    return Math.floor(value < 1e12 ? value * 1000 : value);
  }
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) return toEpochMs(numeric);
  const parsed = Date.parse(String(value).trim());
  return Number.isFinite(parsed) ? parsed : undefined;
}

function aligned(authDomain: string | undefined, headerFrom: string): boolean {
  const domain = (authDomain ?? '').trim().toLowerCase();
  if (!domain) return false;
  if (!headerFrom) return true;
  return domain === headerFrom || domain.endsWith(`.${headerFrom}`);
}

/**
 * Result of an `auth_results` mechanism, but only when it is aligned with the
 * header From domain. Non-aligned passes do not count toward DMARC alignment.
 */
function alignedAuthResult(
  authResults: string,
  mechanism: 'spf' | 'dkim',
  headerFrom: string,
): string | undefined {
  for (const block of allBlocks(authResults, mechanism)) {
    const result = (tagText(block, 'result') ?? '').toLowerCase();
    if (result !== 'pass') continue;
    if (aligned(tagText(block, 'domain'), headerFrom)) return 'pass';
  }
  return undefined;
}

/**
 * Parses a DMARC aggregate report (`<feedback>`) from RFC 7489 Appendix C.
 *
 * `policy_evaluated` already reflects alignment, so it wins. When it is missing we
 * fall back to `auth_results`, counting a mechanism only if its domain is aligned
 * with `<header_from>`.
 */
export function parseDmarcXml(xmlText: string): ParsedDeliverabilityReport | null {
  const xml = stripBom(xmlText ?? '').slice(0, MAX_TEXT_CHARS);
  if (!/<feedback[\s>]/i.test(xml) && !/<record[\s>]/i.test(xml)) return null;

  const metadata = firstBlock(xml, 'report_metadata') ?? '';
  const policy = firstBlock(xml, 'policy_published') ?? '';
  const dateRange = firstBlock(metadata, 'date_range') ?? '';
  const policyDomain = (tagText(policy, 'domain') ?? '').toLowerCase();

  const records = allBlocks(xml, 'record');
  let totalMessages = 0;
  let spfPassCount = 0;
  let dkimPassCount = 0;
  let dmarcAlignedCount = 0;
  let firstHeaderFrom: string | undefined;

  for (const record of records) {
    const identifiers = firstBlock(record, 'identifiers') ?? '';
    const headerFrom = (tagText(identifiers, 'header_from') ?? policyDomain).toLowerCase();
    if (!firstHeaderFrom && headerFrom) firstHeaderFrom = headerFrom;

    const evaluated = firstBlock(record, 'policy_evaluated') ?? '';
    const authResults = firstBlock(record, 'auth_results') ?? '';
    const spfResult = (tagText(evaluated, 'spf') ?? alignedAuthResult(authResults, 'spf', headerFrom) ?? '').toLowerCase();
    const dkimResult = (tagText(evaluated, 'dkim') ?? alignedAuthResult(authResults, 'dkim', headerFrom) ?? '').toLowerCase();

    const count = toCount(tagText(record, 'count'), 1);
    const spfPassed = spfResult === 'pass';
    const dkimPassed = dkimResult === 'pass';

    totalMessages += count;
    if (spfPassed) spfPassCount += count;
    if (dkimPassed) dkimPassCount += count;
    if (spfPassed || dkimPassed) dmarcAlignedCount += count;
  }

  const reportId = tagText(metadata, 'report_id');
  const orgName = tagText(metadata, 'org_name');
  const reporterEmail = tagText(metadata, 'email');
  const begin = toEpochMs(tagText(dateRange, 'begin'));
  const end = toEpochMs(tagText(dateRange, 'end'));

  const report: ParsedDeliverabilityReport = {
    reportType: 'dmarc_aggregate',
    totalMessages,
    spfPassCount,
    dkimPassCount,
    dmarcAlignedCount,
    tlsSuccessCount: 0,
    tlsFailureCount: 0,
  };
  if (reportId) report.reportId = reportId;
  if (orgName) report.orgName = orgName;
  const domain = policyDomain || firstHeaderFrom;
  if (domain) report.domain = domain;
  if (reporterEmail) report.reporterEmail = reporterEmail;
  if (begin !== undefined) report.dateRangeBegin = begin;
  if (end !== undefined) report.dateRangeEnd = end;
  return report;
}

function pickNumber(source: unknown, ...keys: string[]): number {
  if (!source || typeof source !== 'object') return 0;
  const record = source as Record<string, unknown>;
  for (const key of keys) {
    const value = record[key];
    const parsed = typeof value === 'string' ? Number(value) : value;
    if (typeof parsed === 'number' && Number.isFinite(parsed) && parsed >= 0) {
      return Math.floor(parsed);
    }
  }
  return 0;
}

function pickString(source: unknown, ...keys: string[]): string | undefined {
  if (!source || typeof source !== 'object') return undefined;
  const record = source as Record<string, unknown>;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

/**
 * Parses a TLS-RPT report (RFC 8460) from its JSON attachment. Session counters are
 * summed across every `policies[]` entry; `policy-domain` gives the reporting domain.
 */
export function parseTlsRptJson(jsonText: string): ParsedDeliverabilityReport | null {
  let document: unknown;
  try {
    document = JSON.parse(stripBom(jsonText ?? '').slice(0, MAX_TEXT_CHARS));
  } catch {
    return null;
  }
  if (!document || typeof document !== 'object') return null;

  const root = document as Record<string, unknown>;
  const policies = Array.isArray(root.policies) ? root.policies : [];
  if (policies.length === 0 && !('organization-name' in root) && !('organizationName' in root)) {
    return null;
  }

  let tlsSuccessCount = 0;
  let tlsFailureCount = 0;
  let domain: string | undefined;

  for (const entry of policies) {
    const policyEntry = (entry ?? {}) as Record<string, unknown>;
    const summary = policyEntry.summary;
    tlsSuccessCount += pickNumber(
      summary,
      'total-successful-session-count',
      'totalSuccessfulSessionCount',
    );
    tlsFailureCount += pickNumber(
      summary,
      'total-failure-session-count',
      'totalFailureSessionCount',
    );
    const policy = policyEntry.policy;
    if (!domain) {
      domain = pickString(policy, 'policy-domain', 'policyDomain')?.toLowerCase();
    }
  }

  const report: ParsedDeliverabilityReport = {
    reportType: 'tls_rpt',
    totalMessages: 0,
    spfPassCount: 0,
    dkimPassCount: 0,
    dmarcAlignedCount: 0,
    tlsSuccessCount,
    tlsFailureCount,
  };

  const reportId = pickString(root, 'report-id', 'reportId');
  if (reportId) report.reportId = reportId;
  const orgName = pickString(root, 'organization-name', 'organizationName');
  if (orgName) report.orgName = orgName;
  if (domain) report.domain = domain;
  const contact = pickString(root, 'contact-info', 'contactInfo');
  if (contact) report.reporterEmail = contact;

  const range = (root['date-range'] ?? root.dateRange) as Record<string, unknown> | undefined;
  if (range && typeof range === 'object') {
    const begin = toEpochMs(
      (range['start-datetime'] ?? range.startDatetime ?? range.start) as string | number | undefined,
    );
    const end = toEpochMs(
      (range['end-datetime'] ?? range.endDatetime ?? range.end) as string | number | undefined,
    );
    if (begin !== undefined) report.dateRangeBegin = begin;
    if (end !== undefined) report.dateRangeEnd = end;
  }

  return report;
}

/** Sniffs XML vs JSON so the worker does not need to guess from the file name. */
export function parseDeliverabilityReport(text: string): ParsedDeliverabilityReport | null {
  const trimmed = stripBom(text ?? '').trimStart();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) return parseTlsRptJson(trimmed);
  if (trimmed.startsWith('<')) return parseDmarcXml(trimmed);
  return null;
}

/**
 * Inflates a gzip payload when (and only when) it starts with the gzip magic bytes,
 * so plain XML/JSON attachments pass through untouched.
 */
export async function maybeGunzip(
  bytes: Uint8Array | ArrayBuffer | string,
): Promise<Uint8Array> {
  const data =
    typeof bytes === 'string'
      ? new TextEncoder().encode(bytes)
      : bytes instanceof Uint8Array
        ? bytes
        : new Uint8Array(bytes);

  if (data.length < 2 || data[0] !== 0x1f || data[1] !== 0x8b) return data;
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('gzip report needs DecompressionStream support');
  }

  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
