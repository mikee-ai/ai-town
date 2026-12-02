import { afterEach, describe, expect, test } from 'bun:test';
import worker, { type Env } from './index';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i];
    for (let k = 0; k < 8; k++) {
      crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZip(entries: Array<{ name: string; data: Uint8Array; method?: 0 | 8 }>): Uint8Array {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const method = entry.method ?? 8;
    const nameBytes = encoder.encode(entry.name);
    const compressed =
      method === 8 ? new Uint8Array(Bun.deflateSync(entry.data)) : entry.data;
    const crc = crc32(entry.data);

    const lfh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, method, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, compressed.byteLength, true);
    lv.setUint32(22, entry.data.byteLength, true);
    lv.setUint16(26, nameBytes.length, true);
    lfh.set(nameBytes, 30);

    const cdh = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cdh.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, method, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, compressed.byteLength, true);
    cv.setUint32(24, entry.data.byteLength, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cdh.set(nameBytes, 46);

    localParts.push(lfh, compressed);
    cdParts.push(cdh);
    offset += lfh.byteLength + compressed.byteLength;
  }

  const cdSize = cdParts.reduce((sum, part) => sum + part.byteLength, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const out = new Uint8Array(offset + cdSize + eocd.byteLength);
  let pos = 0;
  for (const part of [...localParts, ...cdParts, eocd]) {
    out.set(part, pos);
    pos += part.byteLength;
  }
  return out;
}

function makeRawEmail(opts: {
  from: string;
  to: string;
  subject: string;
  body: string;
  messageId?: string;
  attachment?: { filename: string; contentType: string; bytes: Uint8Array };
}): Uint8Array {
  const headers = [
    `From: ${opts.from}`,
    `To: ${opts.to}`,
    `Subject: ${opts.subject}`,
    `Message-ID: ${opts.messageId ?? '<test-msg@aitown.tv>'}`,
    'MIME-Version: 1.0',
  ];

  if (!opts.attachment) {
    return new TextEncoder().encode([...headers, '', opts.body].join('\r\n'));
  }

  const boundary = '----=_Part_123456_7890';
  const b64 = Buffer.from(opts.attachment.bytes).toString('base64');
  const lines = [
    ...headers,
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset="utf-8"',
    '',
    opts.body,
    `--${boundary}`,
    `Content-Type: ${opts.attachment.contentType}; name="${opts.attachment.filename}"`,
    'Content-Transfer-Encoding: base64',
    `Content-Disposition: attachment; filename="${opts.attachment.filename}"`,
    '',
    b64,
    `--${boundary}--`,
    '',
  ];
  return new TextEncoder().encode(lines.join('\r\n'));
}

function makeMessage(opts: {
  from: string;
  to: string;
  rawBytes: Uint8Array;
  authResults?: string;
}) {
  let rejected: string | null = null;
  const headers = new Headers();
  if (opts.authResults !== undefined) {
    headers.set('authentication-results', opts.authResults);
  }
  return {
    get rejected() {
      return rejected;
    },
    message: {
      from: opts.from,
      to: opts.to,
      headers,
      rawSize: opts.rawBytes.byteLength,
      raw: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(opts.rawBytes);
          controller.close();
        },
      }),
      setReject(reason: string) {
        rejected = reason;
      },
    },
  };
}

const TEST_ENV: Env = {
  AITOWN_ADMIN_TOKEN: 'test-admin-token',
  AITOWN_INBOUND_URL: 'https://aitown.test/admin-api/comms/inbound',
  AITOWN_DELIVERABILITY_URL: 'https://aitown.test/admin-api/email/deliverability/ingest',
};

const DMARC_XML = `<?xml version="1.0" encoding="UTF-8"?>
<feedback>
  <report_metadata>
    <org_name>google.com</org_name>
    <email>noreply-dmarc-support@google.com</email>
    <report_id>zip-worker-report-1</report_id>
    <date_range><begin>1764547200</begin><end>1764633599</end></date_range>
  </report_metadata>
  <policy_published><domain>aitown.tv</domain><p>none</p></policy_published>
  <record>
    <row><count>12</count><policy_evaluated><dkim>pass</dkim><spf>pass</spf></policy_evaluated></row>
    <identifiers><header_from>aitown.tv</header_from></identifiers>
  </record>
</feedback>`;

describe('workers/email-inbound handler', () => {
  test('forwards senderAuthenticated=true when SPF or DKIM passes', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? '{}')),
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const rawBytes = makeRawEmail({
      from: 'ch0442@aitown.tv',
      to: 'ch0110@aitown.tv',
      subject: 'Authenticated note',
      body: 'SPF and DKIM passed.',
      messageId: '<auth-true@aitown.tv>',
    });
    const wrapper = makeMessage({
      from: 'ch0442@aitown.tv',
      to: 'ch0110@aitown.tv',
      rawBytes,
      authResults: 'mx.aitown.tv; spf=pass smtp.mailfrom=aitown.tv; dkim=pass',
    });

    await worker.email(wrapper.message, TEST_ENV);

    expect(wrapper.rejected).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(TEST_ENV.AITOWN_INBOUND_URL!);
    expect(calls[0].body.senderAuthenticated).toBe(true);
    expect(calls[0].body.toAddress).toBe('ch0110@aitown.tv');
    expect(calls[0].body.fromAddress).toBe('ch0442@aitown.tv');
  });

  test('forwards senderAuthenticated=false when authentication-results fails or is absent', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? '{}')),
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const rawBytes = makeRawEmail({
      from: 'spoof@example.org',
      to: 'ch0110@aitown.tv',
      subject: 'Unauthenticated note',
      body: 'No valid SPF/DKIM.',
      messageId: '<auth-false@example.org>',
    });

    const failedAuth = makeMessage({
      from: 'spoof@example.org',
      to: 'ch0110@aitown.tv',
      rawBytes,
      authResults: 'mx.aitown.tv; spf=fail; dkim=none',
    });
    await worker.email(failedAuth.message, TEST_ENV);
    expect(failedAuth.rejected).toBeNull();
    expect(calls[0].body.senderAuthenticated).toBe(false);

    const missingAuth = makeMessage({
      from: 'spoof@example.org',
      to: 'ch0110@aitown.tv',
      rawBytes,
    });
    await worker.email(missingAuth.message, TEST_ENV);
    expect(missingAuth.rejected).toBeNull();
    expect(calls[1].body.senderAuthenticated).toBe(false);
  });

  test('accepts RFC 5321/2142 role addresses postmaster@aitown.tv and abuse@aitown.tv without setReject or resident lookup', async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response('unexpected fetch', { status: 500 });
    }) as typeof fetch;

    for (const address of ['postmaster@aitown.tv', 'abuse@aitown.tv', 'Postmaster <postmaster@aitown.tv>']) {
      const rawBytes = makeRawEmail({
        from: 'mailer-daemon@example.net',
        to: address,
        subject: 'RFC 5321/2142 role delivery',
        body: 'Operational notice for domain role address.',
      });
      const wrapper = makeMessage({
        from: 'mailer-daemon@example.net',
        to: address,
        rawBytes,
      });

      await worker.email(wrapper.message, TEST_ENV);
      expect(wrapper.rejected).toBeNull();
    }

    expect(calls).toEqual([]);
  });

  test('ingests .zip DMARC report sent to postmaster@aitown.tv to deliverability endpoint', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? '{}')),
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const zipBytes = buildZip([
      { name: 'dmarc.xml', data: new TextEncoder().encode(DMARC_XML), method: 8 },
    ]);
    const rawBytes = makeRawEmail({
      from: 'dmarc-reporter@google.com',
      to: 'postmaster@aitown.tv',
      subject: 'Report Domain: aitown.tv',
      body: 'Attached DMARC aggregate report.',
      attachment: {
        filename: 'google.com!aitown.tv!1764547200!1764633599.zip',
        contentType: 'application/zip',
        bytes: zipBytes,
      },
    });
    const wrapper = makeMessage({
      from: 'dmarc-reporter@google.com',
      to: 'postmaster@aitown.tv',
      rawBytes,
    });

    await worker.email(wrapper.message, TEST_ENV);

    expect(wrapper.rejected).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(TEST_ENV.AITOWN_DELIVERABILITY_URL!);
    expect(calls[0].body.reportType).toBe('dmarc_aggregate');
    expect(calls[0].body.totalMessages).toBe(12);
  });

  test('ingests multi-entry .zip DMARC + TLS-RPT attachments cleanly on dmarc@aitown.tv', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? '{}')),
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const encoder = new TextEncoder();
    const dmarc2 = DMARC_XML.replace('zip-worker-report-1', 'zip-worker-report-2');
    const zipBytes = buildZip([
      { name: 'report1.xml', data: encoder.encode(DMARC_XML), method: 8 },
      { name: 'report2.xml.gz', data: new Uint8Array(Bun.gzipSync(encoder.encode(dmarc2))), method: 0 },
    ]);
    const rawBytes = makeRawEmail({
      from: 'noreply-dmarc-support@google.com',
      to: 'dmarc@aitown.tv',
      subject: 'Report Domain: aitown.tv',
      body: 'See attached zip.',
      attachment: {
        filename: 'dmarc-bundle.zip',
        contentType: 'application/zip',
        bytes: zipBytes,
      },
    });
    const wrapper = makeMessage({
      from: 'noreply-dmarc-support@google.com',
      to: 'dmarc@aitown.tv',
      rawBytes,
    });

    await worker.email(wrapper.message, TEST_ENV);

    expect(wrapper.rejected).toBeNull();
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => c.url === TEST_ENV.AITOWN_DELIVERABILITY_URL)).toBe(true);
    expect(calls.map((c) => c.body.reportId)).toEqual([
      'zip-worker-report-1',
      'zip-worker-report-2',
    ]);
  });

  test('rejects corrupt .zip report cleanly and sets reject on 404 resident', async () => {
    globalThis.fetch = (async () =>
      new Response('No character bound to nobody9999@aitown.tv', { status: 404 })) as typeof fetch;

    const corruptZipRaw = makeRawEmail({
      from: 'reporter@example.org',
      to: 'dmarc@aitown.tv',
      subject: 'Corrupt zip report',
      body: 'Corrupt attachment.',
      attachment: {
        filename: 'corrupt.zip',
        contentType: 'application/zip',
        bytes: new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01, 0x02]),
      },
    });
    const corruptWrapper = makeMessage({
      from: 'reporter@example.org',
      to: 'dmarc@aitown.tv',
      rawBytes: corruptZipRaw,
    });
    await worker.email(corruptWrapper.message, TEST_ENV);
    expect(corruptWrapper.rejected).toContain('No parseable dmarc_aggregate report found');

    const unknownRaw = makeRawEmail({
      from: 'ch0110@aitown.tv',
      to: 'nobody9999@aitown.tv',
      subject: 'Unknown',
      body: 'Hello',
    });
    const unknownWrapper = makeMessage({
      from: 'ch0110@aitown.tv',
      to: 'nobody9999@aitown.tv',
      rawBytes: unknownRaw,
    });
    await worker.email(unknownWrapper.message, TEST_ENV);
    expect(unknownWrapper.rejected).toContain('Recipient not found (404)');
  });
});
