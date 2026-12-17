import { describe, expect, test } from 'bun:test';
import {
  extractReportPayloads,
  maybeGunzip,
  parseDeliverabilityReport,
  parseDmarcXml,
  parseTlsRptJson,
  unzipEntries,
} from './reports';

const DMARC_XML = `<?xml version="1.0" encoding="UTF-8"?>
<feedback>
  <report_metadata>
    <org_name>google.com</org_name>
    <email>noreply-dmarc-support@google.com</email>
    <report_id>2026-11-30T00:00:00Z_aitown.tv</report_id>
    <date_range>
      <begin>1764547200</begin>
      <end>1764633599</end>
    </date_range>
  </report_metadata>
  <policy_published>
    <domain>aitown.tv</domain>
    <adkim>r</adkim>
    <aspf>r</aspf>
    <p>none</p>
  </policy_published>
  <record>
    <row>
      <source_ip>203.0.113.10</source_ip>
      <count>10</count>
      <policy_evaluated>
        <disposition>none</disposition>
        <dkim>pass</dkim>
        <spf>pass</spf>
      </policy_evaluated>
    </row>
    <identifiers>
      <header_from>aitown.tv</header_from>
    </identifiers>
    <auth_results>
      <dkim><domain>aitown.tv</domain><result>pass</result></dkim>
      <spf><domain>aitown.tv</domain><result>pass</result></spf>
    </auth_results>
  </record>
  <record>
    <row>
      <source_ip>198.51.100.4</source_ip>
      <count>5</count>
      <policy_evaluated>
        <disposition>none</disposition>
        <dkim>fail</dkim>
        <spf>pass</spf>
      </policy_evaluated>
    </row>
    <identifiers>
      <header_from>aitown.tv</header_from>
    </identifiers>
    <auth_results>
      <spf><domain>aitown.tv</domain><result>pass</result></spf>
    </auth_results>
  </record>
</feedback>`;

describe('parseDmarcXml', () => {
  test('folds multiple records into SPF/DKIM/alignment counters', () => {
    const report = parseDmarcXml(DMARC_XML);
    expect(report).not.toBeNull();
    if (!report) throw new Error('expected a parsed DMARC report');

    expect(report.reportType).toBe('dmarc_aggregate');
    expect(report.orgName).toBe('google.com');
    expect(report.reporterEmail).toBe('noreply-dmarc-support@google.com');
    expect(report.reportId).toBe('2026-11-30T00:00:00Z_aitown.tv');
    expect(report.domain).toBe('aitown.tv');

    expect(report.totalMessages).toBe(15);
    expect(report.spfPassCount).toBe(15);
    expect(report.dkimPassCount).toBe(10);
    // Record 2 passes SPF, so it is aligned even though DKIM failed.
    expect(report.dmarcAlignedCount).toBe(15);
    expect(report.tlsSuccessCount).toBe(0);
    expect(report.tlsFailureCount).toBe(0);

    // seconds -> milliseconds
    expect(report.dateRangeBegin).toBe(1_764_547_200_000);
    expect(report.dateRangeEnd).toBe(1_764_633_599_000);
  });

  test('falls back to auth_results and only counts aligned domains', () => {
    const xml = `<feedback>
      <policy_published><domain>aitown.tv</domain></policy_published>
      <record>
        <row><count>4</count></row>
        <identifiers><header_from>aitown.tv</header_from></identifiers>
        <auth_results>
          <spf><domain>mail.aitown.tv</domain><result>pass</result></spf>
          <dkim><domain>evil.example</domain><result>pass</result></dkim>
        </auth_results>
      </record>
      <record>
        <row><count>6</count></row>
        <identifiers><header_from>aitown.tv</header_from></identifiers>
        <auth_results>
          <spf><domain>evil.example</domain><result>pass</result></spf>
          <dkim><domain>aitown.tv.evil.example</domain><result>pass</result></dkim>
        </auth_results>
      </record>
    </feedback>`;

    const report = parseDmarcXml(xml);
    expect(report).not.toBeNull();
    if (!report) throw new Error('expected a parsed DMARC report');

    expect(report.totalMessages).toBe(10);
    // Record 1: aligned subdomain SPF passes. Record 2: nothing is aligned.
    expect(report.spfPassCount).toBe(4);
    expect(report.dkimPassCount).toBe(0);
    expect(report.dmarcAlignedCount).toBe(4);
    expect(report.domain).toBe('aitown.tv');
  });

  test('ignores non-DMARC payloads', () => {
    expect(parseDmarcXml('')).toBeNull();
    expect(parseDmarcXml('hello there')).toBeNull();
    expect(parseDmarcXml('<html><body>hi</body></html>')).toBeNull();
  });
});

describe('parseTlsRptJson', () => {
  const TLS_RPT_JSON = JSON.stringify({
    'organization-name': 'Google Inc.',
    'date-range': {
      'start-datetime': '2026-11-30T00:00:00Z',
      'end-datetime': '2026-11-30T23:59:59Z',
    },
    'contact-info': 'smtp.tls.report@google.com',
    'report-id': '2026-11-30T00:00:00Z_aitown.tv',
    policies: [
      {
        policy: {
          'policy-type': 'sts',
          'policy-string': ['version: STSv1', 'mode: enforce'],
          'policy-domain': 'aitown.tv',
          'mx-host': ['mx.aitown.tv'],
        },
        summary: { 'total-successful-session-count': 60, 'total-failure-session-count': 3 },
      },
      {
        policy: { 'policy-type': 'sts', 'policy-domain': 'aitown.tv' },
        summary: { 'total-successful-session-count': 35, 'total-failure-session-count': 2 },
      },
    ],
  });

  test('sums TLS session counters across policies', () => {
    const report = parseTlsRptJson(TLS_RPT_JSON);
    expect(report).not.toBeNull();
    if (!report) throw new Error('expected a parsed TLS-RPT report');

    expect(report.reportType).toBe('tls_rpt');
    expect(report.orgName).toBe('Google Inc.');
    expect(report.reporterEmail).toBe('smtp.tls.report@google.com');
    expect(report.reportId).toBe('2026-11-30T00:00:00Z_aitown.tv');
    expect(report.domain).toBe('aitown.tv');
    expect(report.tlsSuccessCount).toBe(95);
    expect(report.tlsFailureCount).toBe(5);
    // TLS-RPT reports sessions, never message counts.
    expect(report.totalMessages).toBe(0);
    expect(report.dateRangeBegin).toBe(Date.parse('2026-11-30T00:00:00Z'));
    expect(report.dateRangeEnd).toBe(Date.parse('2026-11-30T23:59:59Z'));
  });

  test('rejects malformed or unrelated JSON', () => {
    expect(parseTlsRptJson('{ not json')).toBeNull();
    expect(parseTlsRptJson('[]')).toBeNull();
    expect(parseTlsRptJson(JSON.stringify({ policies: [] }))).toBeNull();
  });
});

describe('parseDeliverabilityReport', () => {
  test('sniffs XML vs JSON payloads', () => {
    expect(parseDeliverabilityReport(DMARC_XML)?.reportType).toBe('dmarc_aggregate');
    expect(
      parseDeliverabilityReport('{"organization-name":"Acme","policies":[]}')?.reportType,
    ).toBe('tls_rpt');
    expect(parseDeliverabilityReport('plain text body')).toBeNull();
  });
});

describe('maybeGunzip', () => {
  test('inflates gzip payloads and passes plain bytes through', async () => {
    const original = new TextEncoder().encode(DMARC_XML);
    const gzipped = new Uint8Array(Bun.gzipSync(original));

    const inflated = await maybeGunzip(gzipped);
    expect(new TextDecoder().decode(inflated)).toBe(DMARC_XML);
    expect(parseDmarcXml(new TextDecoder().decode(inflated))?.totalMessages).toBe(15);

    const plain = await maybeGunzip(original);
    expect(plain).toEqual(original);
  });
});

function testCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i];
    for (let k = 0; k < 8; k++) {
      crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildTestZip(
  entries: Array<{
    name: string;
    data: Uint8Array;
    method: 0 | 8;
    overrideUncompressedSize?: number;
    overrideCrc?: number;
  }>,
): Uint8Array {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const compressed =
      entry.method === 8 ? new Uint8Array(Bun.deflateSync(entry.data)) : entry.data;
    const crc = entry.overrideCrc ?? testCrc32(entry.data);
    const uncompSize = entry.overrideUncompressedSize ?? entry.data.byteLength;

    const lfh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0, true);
    lv.setUint16(8, entry.method, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, compressed.byteLength, true);
    lv.setUint32(22, uncompSize, true);
    lv.setUint16(26, nameBytes.length, true);
    lfh.set(nameBytes, 30);

    const cdh = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cdh.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0, true);
    cv.setUint16(10, entry.method, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, compressed.byteLength, true);
    cv.setUint32(24, uncompSize, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cdh.set(nameBytes, 46);

    localParts.push(lfh, compressed);
    cdParts.push(cdh);
    offset += lfh.byteLength + compressed.byteLength;
  }

  const cdSize = cdParts.reduce((sum, p) => sum + p.byteLength, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const totalLen = offset + cdSize + eocd.byteLength;
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const part of [...localParts, ...cdParts, eocd]) {
    out.set(part, pos);
    pos += part.byteLength;
  }
  return out;
}

describe('zip deliverability report inflation', () => {
  test('inflates valid deflated (.zip method 8) DMARC XML report', async () => {
    const original = new TextEncoder().encode(DMARC_XML);
    const zipBytes = buildTestZip([
      { name: 'google.com!aitown.tv!1764547200!1764633599.xml', data: original, method: 8 },
    ]);

    const entries = await unzipEntries(zipBytes);
    expect(entries).toHaveLength(1);
    expect(entries[0].name).toBe('google.com!aitown.tv!1764547200!1764633599.xml');
    expect(new TextDecoder().decode(entries[0].data)).toBe(DMARC_XML);

    const viaGunzip = await maybeGunzip(zipBytes);
    const parsed = parseDeliverabilityReport(new TextDecoder().decode(viaGunzip));
    expect(parsed?.reportType).toBe('dmarc_aggregate');
    expect(parsed?.totalMessages).toBe(15);
  });

  test('extracts stored (.zip method 0) DMARC XML report', async () => {
    const original = new TextEncoder().encode(DMARC_XML);
    const zipBytes = buildTestZip([{ name: 'stored-dmarc.xml', data: original, method: 0 }]);

    const payloads = await extractReportPayloads(zipBytes);
    expect(payloads).toHaveLength(1);
    const parsed = parseDeliverabilityReport(new TextDecoder().decode(payloads[0]));
    expect(parsed?.reportType).toBe('dmarc_aggregate');
    expect(parsed?.spfPassCount).toBe(15);
  });

  test('extracts multi-entry .zip with DMARC XML, nested .xml.gz, and TLS-RPT JSON', async () => {
    const dmarc2 = DMARC_XML.replace(
      '2026-11-30T00:00:00Z_aitown.tv',
      '2026-12-01T00:00:00Z_aitown.tv',
    );
    const tlsRpt = JSON.stringify({
      'organization-name': 'Yahoo Inc.',
      'report-id': 'tls-zip-1',
      policies: [
        {
          policy: { 'policy-domain': 'aitown.tv' },
          summary: { 'total-successful-session-count': 20, 'total-failure-session-count': 1 },
        },
      ],
    });
    const encoder = new TextEncoder();
    const zipBytes = buildTestZip([
      { name: 'readme.txt', data: encoder.encode('metadata'), method: 0 },
      { name: 'dmarc1.xml', data: encoder.encode(DMARC_XML), method: 8 },
      { name: 'dmarc2.xml.gz', data: new Uint8Array(Bun.gzipSync(encoder.encode(dmarc2))), method: 0 },
      { name: 'tlsrpt.json', data: encoder.encode(tlsRpt), method: 8 },
    ]);

    const payloads = await extractReportPayloads(zipBytes);
    expect(payloads).toHaveLength(4);
    const reports = payloads
      .map((p) => parseDeliverabilityReport(new TextDecoder().decode(p)))
      .filter((r) => r !== null);
    expect(reports).toHaveLength(3);
    expect(reports.map((r) => r?.reportId)).toEqual([
      '2026-11-30T00:00:00Z_aitown.tv',
      '2026-12-01T00:00:00Z_aitown.tv',
      'tls-zip-1',
    ]);
  });

  test('handles empty .zip archive cleanly without crashing', async () => {
    const emptyZip = buildTestZip([]);
    expect(await unzipEntries(emptyZip)).toEqual([]);
    expect(await extractReportPayloads(emptyZip)).toEqual([]);
    expect((await maybeGunzip(emptyZip)).byteLength).toBe(0);
  });

  test('rejects corrupt and truncated .zip payloads cleanly', async () => {
    const original = new TextEncoder().encode(DMARC_XML);
    const validZip = buildTestZip([{ name: 'dmarc.xml', data: original, method: 8 }]);

    // Truncated zip
    const truncated = validZip.subarray(0, validZip.byteLength - 10);
    await expect(unzipEntries(truncated)).rejects.toThrow(/truncated|Central Directory/i);
    await expect(extractReportPayloads(truncated)).rejects.toThrow();

    // Corrupt CRC-32
    const badCrc = buildTestZip([
      { name: 'dmarc.xml', data: original, method: 8, overrideCrc: 0xdeadbeef },
    ]);
    await expect(unzipEntries(badCrc)).rejects.toThrow(/CRC-32/i);

    // Corrupt deflate bytes inside valid container structure
    const corruptDeflate = validZip.slice();
    corruptDeflate[30 + 'dmarc.xml'.length + 1] ^= 0xff;
    await expect(unzipEntries(corruptDeflate)).rejects.toThrow();
  });

  test('rejects oversized zip-bomb payloads and excessive entry counts cleanly', async () => {
    // 17 MiB of zeros deflates to ~17 KiB (exceeds default 16 MiB per-entry cap)
    const bombBytes = new Uint8Array(17 * 1024 * 1024);
    const headerBombZip = buildTestZip([
      { name: 'bomb.xml', data: bombBytes, method: 8 },
    ]);
    await expect(unzipEntries(headerBombZip)).rejects.toThrow(/maximum uncompressed size/i);

    // Spoofed small header uncompressedSize on a payload whose stream exceeds limit
    const spoofedBombZip = buildTestZip([
      {
        name: 'spoofed.xml',
        data: new Uint8Array(4096),
        method: 8,
        overrideUncompressedSize: 64,
      },
    ]);
    await expect(
      unzipEntries(spoofedBombZip, { maxEntryBytes: 1024 }),
    ).rejects.toThrow(/exceeds/i);

    // >32 entries limit
    const encoder = new TextEncoder();
    const manyEntries = Array.from({ length: 33 }, (_, i) => ({
      name: `entry-${i}.txt`,
      data: encoder.encode('hi'),
      method: 0 as const,
    }));
    const tooManyZip = buildTestZip(manyEntries);
    await expect(unzipEntries(tooManyZip)).rejects.toThrow(/maximum entry limit/i);
  });
});
