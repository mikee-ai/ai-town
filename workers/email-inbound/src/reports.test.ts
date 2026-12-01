import { describe, expect, test } from 'bun:test';
import {
  maybeGunzip,
  parseDeliverabilityReport,
  parseDmarcXml,
  parseTlsRptJson,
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
