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
const MAX_ZIP_ENTRIES = 32;
const MAX_ZIP_ENTRY_BYTES = 16 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES = 32 * 1024 * 1024;

const ZIP_LOCAL_FILE_HEADER_SIG = 0x04034b50;
const ZIP_CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_METHOD_STORED = 0;
const ZIP_METHOD_DEFLATE = 8;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function toUint8Array(bytes: Uint8Array | ArrayBuffer | string): Uint8Array {
  if (typeof bytes === 'string') return new TextEncoder().encode(bytes);
  if (bytes instanceof Uint8Array) return bytes;
  return new Uint8Array(bytes);
}

export function isZipPayload(bytes: Uint8Array): boolean {
  if (bytes.length < 4) return false;
  // PK\x03\x04 (Local File Header) or PK\x05\x06 (Empty archive EOCD)
  return (
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    ((bytes[2] === 0x03 && bytes[3] === 0x04) || (bytes[2] === 0x05 && bytes[3] === 0x06))
  );
}

async function decompressStreamWithLimit(
  data: Uint8Array,
  format: 'gzip' | 'deflate-raw',
  maxBytes: number,
): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error(`${format} report needs DecompressionStream support`);
  }

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (data.byteLength > 0) controller.enqueue(data);
      controller.close();
    },
  }).pipeThrough(
    new DecompressionStream(format) as unknown as TransformStream<Uint8Array, Uint8Array>,
  );

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel('Decompressed payload exceeds size limit').catch(() => {});
        throw new Error(`Decompressed ${format} payload exceeds ${maxBytes} bytes limit`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export interface ZipEntry {
  name: string;
  data: Uint8Array;
}

/**
 * Pure-TypeScript ZIP archive reader supporting stored (method 0) and raw deflate
 * (method 8) entries via Web Streams `DecompressionStream('deflate-raw')`.
 * Enforces bounded entry count and per-entry/total inflated size limits.
 */
export async function unzipEntries(
  bytes: Uint8Array | ArrayBuffer,
  options?: { maxEntries?: number; maxEntryBytes?: number; maxTotalBytes?: number },
): Promise<ZipEntry[]> {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const maxEntries = options?.maxEntries ?? MAX_ZIP_ENTRIES;
  const maxEntryBytes = options?.maxEntryBytes ?? MAX_ZIP_ENTRY_BYTES;
  const maxTotalBytes = options?.maxTotalBytes ?? MAX_ZIP_TOTAL_BYTES;

  if (data.byteLength < 22) {
    throw new Error('Invalid or truncated ZIP archive');
  }

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const minEocdOffset = Math.max(0, data.byteLength - 22 - 0xffff);
  let eocdOffset = -1;
  for (let offset = data.byteLength - 22; offset >= minEocdOffset; offset--) {
    if (view.getUint32(offset, true) === ZIP_EOCD_SIG) {
      const commentLen = view.getUint16(offset + 20, true);
      if (offset + 22 + commentLen === data.byteLength) {
        eocdOffset = offset;
        break;
      }
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid or truncated ZIP: missing End of Central Directory');
  }

  const diskNumber = view.getUint16(eocdOffset + 4, true);
  const cdStartDisk = view.getUint16(eocdOffset + 6, true);
  const entriesOnDisk = view.getUint16(eocdOffset + 8, true);
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  if (diskNumber !== 0 || cdStartDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw new Error('Unsupported multi-disk ZIP archive');
  }
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error('Unsupported ZIP64 archive');
  }
  if (totalEntries > maxEntries) {
    throw new Error(`ZIP archive exceeds maximum entry limit (${maxEntries})`);
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error('Corrupt ZIP: Central Directory exceeds archive bounds');
  }

  const entries: ZipEntry[] = [];
  const nameDecoder = new TextDecoder('utf-8');
  let cursor = cdOffset;
  let totalInflatedBytes = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > cdOffset + cdSize) {
      throw new Error('Corrupt ZIP: truncated Central Directory header');
    }
    if (view.getUint32(cursor, true) !== ZIP_CENTRAL_DIR_HEADER_SIG) {
      throw new Error('Corrupt ZIP: invalid Central Directory signature');
    }

    const flags = view.getUint16(cursor + 8, true);
    const compressionMethod = view.getUint16(cursor + 10, true);
    const expectedCrc = view.getUint32(cursor + 16, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const fileNameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);

    const headerEnd = cursor + 46 + fileNameLength + extraLength + commentLength;
    if (headerEnd > cdOffset + cdSize) {
      throw new Error('Corrupt ZIP: Central Directory entry extends past directory bounds');
    }

    const name = nameDecoder.decode(data.subarray(cursor + 46, cursor + 46 + fileNameLength));
    cursor = headerEnd;

    if (name.endsWith('/') && compressedSize === 0 && uncompressedSize === 0) {
      continue;
    }
    if ((flags & 0x01) !== 0) {
      throw new Error(`Unsupported encrypted ZIP entry: ${name}`);
    }
    if (uncompressedSize > maxEntryBytes) {
      throw new Error(`ZIP entry "${name}" exceeds maximum uncompressed size (${maxEntryBytes})`);
    }
    if (localHeaderOffset + 30 > cdOffset) {
      throw new Error(`Corrupt ZIP: invalid local header offset for "${name}"`);
    }
    if (view.getUint32(localHeaderOffset, true) !== ZIP_LOCAL_FILE_HEADER_SIG) {
      throw new Error(`Corrupt ZIP: invalid local file header signature for "${name}"`);
    }

    const localMethod = view.getUint16(localHeaderOffset + 8, true);
    if (localMethod !== compressionMethod) {
      throw new Error(`Corrupt ZIP: compression method mismatch for "${name}"`);
    }
    const localNameLen = view.getUint16(localHeaderOffset + 26, true);
    const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;

    if (dataEnd > cdOffset) {
      throw new Error(`Corrupt ZIP: entry "${name}" data extends past Central Directory`);
    }

    const compressedSlice = data.subarray(dataStart, dataEnd);
    let inflated: Uint8Array;
    if (compressionMethod === ZIP_METHOD_STORED) {
      if (compressedSize !== uncompressedSize) {
        throw new Error(`Corrupt stored ZIP entry "${name}": size mismatch`);
      }
      inflated = compressedSlice.slice();
    } else if (compressionMethod === ZIP_METHOD_DEFLATE) {
      inflated = await decompressStreamWithLimit(compressedSlice, 'deflate-raw', maxEntryBytes);
    } else {
      throw new Error(`Unsupported ZIP compression method ${compressionMethod} for "${name}"`);
    }

    if (inflated.byteLength !== uncompressedSize) {
      throw new Error(
        `Corrupt ZIP entry "${name}": expected ${uncompressedSize} bytes, got ${inflated.byteLength}`,
      );
    }
    if (crc32(inflated) !== expectedCrc) {
      throw new Error(`Corrupt ZIP entry "${name}": CRC-32 mismatch`);
    }

    totalInflatedBytes += inflated.byteLength;
    if (totalInflatedBytes > maxTotalBytes) {
      throw new Error(`ZIP archive exceeds maximum total uncompressed size (${maxTotalBytes})`);
    }

    entries.push({ name, data: inflated });
  }

  return entries;
}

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

function isGzipPayload(data: Uint8Array): boolean {
  return data.length >= 2 && data[0] === 0x1f && data[1] === 0x8b;
}

/**
 * Extracts one or more raw report payloads from a plain, `.gz`, or `.zip` buffer
 * (including nested `.xml.gz` or `.json.gz` entries inside a `.zip` archive).
 */
export async function extractReportPayloads(
  bytes: Uint8Array | ArrayBuffer | string,
): Promise<Uint8Array[]> {
  const data = toUint8Array(bytes);
  if (isZipPayload(data)) {
    const entries = await unzipEntries(data);
    const out: Uint8Array[] = [];
    for (const entry of entries) {
      if (isGzipPayload(entry.data)) {
        try {
          out.push(await decompressStreamWithLimit(entry.data, 'gzip', MAX_ZIP_ENTRY_BYTES));
        } catch {
          // Skip corrupt nested gzip entry without discarding sibling entries.
        }
      } else {
        out.push(entry.data);
      }
    }
    return out;
  }

  if (isGzipPayload(data)) {
    return [await decompressStreamWithLimit(data, 'gzip', MAX_ZIP_ENTRY_BYTES)];
  }
  return [data];
}

/**
 * Inflates a gzip or zip payload when magic bytes are present,
 * so plain XML/JSON attachments pass through untouched.
 */
export async function maybeGunzip(
  bytes: Uint8Array | ArrayBuffer | string,
): Promise<Uint8Array> {
  const data = toUint8Array(bytes);
  if (isGzipPayload(data)) {
    return decompressStreamWithLimit(data, 'gzip', MAX_ZIP_ENTRY_BYTES);
  }
  if (isZipPayload(data)) {
    const payloads = await extractReportPayloads(data);
    if (payloads.length === 0) return new Uint8Array(0);
    const decoder = new TextDecoder();
    for (const payload of payloads) {
      if (parseDeliverabilityReport(decoder.decode(payload))) return payload;
    }
    return payloads[0];
  }
  return data;
}
