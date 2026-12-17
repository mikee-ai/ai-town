import PostalMime from 'postal-mime';
import {
  extractReportPayloads,
  parseDeliverabilityReport,
  type DeliverabilityReportKind,
  type ParsedDeliverabilityReport,
} from './reports';

export interface Env {
  AITOWN_ADMIN_TOKEN: string;
  AITOWN_INBOUND_URL?: string;
  AITOWN_DELIVERABILITY_URL?: string;
}

interface ForwardableEmailMessage {
  readonly from: string;
  readonly to: string;
  readonly headers: Headers;
  readonly raw: ReadableStream<Uint8Array>;
  readonly rawSize: number;
  setReject(reason: string): void;
}

interface ParsedAttachment {
  filename?: string | null;
  mimeType?: string;
  content: ArrayBuffer | Uint8Array | string;
}

interface ParsedEmail {
  to?: Array<{ address?: string; group?: Array<{ address?: string }> }>;
  from?: { address?: string };
  subject?: string;
  text?: string;
  html?: string;
  messageId?: string;
  attachments?: ParsedAttachment[];
}

/** Report mailboxes are operational inboxes, not resident inboxes. */
const REPORT_INBOXES: Record<string, DeliverabilityReportKind> = {
  'dmarc@aitown.tv': 'dmarc_aggregate',
  'tlsrpt@aitown.tv': 'tls_rpt',
};

/** RFC 5321/2142 role addresses that must accept cleanly instead of 404-rejecting. */
const ROLE_INBOXES = new Set([
  'postmaster@aitown.tv',
  'abuse@aitown.tv',
]);

const DEFAULT_INBOUND_URL = 'https://aitown.tv/admin-api/comms/inbound';
const DEFAULT_DELIVERABILITY_URL = 'https://aitown.tv/admin-api/email/deliverability/ingest';

function stripHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function recipientAddresses(
  message: ForwardableEmailMessage,
  parsed: ParsedEmail,
): string[] {
  const out: string[] = [];
  const push = (value: string | undefined | null) => {
    for (const part of (value ?? '').split(',')) {
      const trimmed = part.trim().toLowerCase();
      const angled = /<([^<>]+)>/.exec(trimmed);
      const address = (angled ? angled[1] : trimmed).trim();
      if (address && !out.includes(address)) out.push(address);
    }
  };

  push(message.to);
  for (const address of parsed.to ?? []) {
    if ('group' in address && address.group) {
      for (const member of address.group) push(member.address);
    } else {
      push(address.address);
    }
  }
  return out;
}

function reportInboxFor(recipients: string[]): DeliverabilityReportKind | undefined {
  for (const recipient of recipients) {
    const kind = REPORT_INBOXES[recipient];
    if (kind) return kind;
  }
  return undefined;
}

function isRoleInbox(recipients: string[]): boolean {
  return recipients.some((recipient) => ROLE_INBOXES.has(recipient));
}

function toBytes(content: ParsedAttachment['content']): Uint8Array {
  if (typeof content === 'string') return new TextEncoder().encode(content);
  if (content instanceof Uint8Array) return content;
  return new Uint8Array(content);
}

function looksLikeReport(fileName: string, mimeType: string): boolean {
  const name = fileName.toLowerCase();
  const mime = mimeType.toLowerCase();
  return (
    /\.(xml|json|gz|gzip|zip)$/.test(name) ||
    mime.includes('xml') ||
    mime.includes('json') ||
    mime.includes('gzip') ||
    mime.includes('zip') ||
    name.includes('dmarc') ||
    name.includes('tlsrpt') ||
    name.includes('tls-rpt')
  );
}

/**
 * Pulls every parseable deliverability report out of a message: report attachments
 * first (gzip/zip-inflated when needed, including multi-entry zip archives), then
 * the plain-text body as a fallback for providers that inline the XML/JSON.
 */
async function extractReports(parsed: ParsedEmail): Promise<ParsedDeliverabilityReport[]> {
  const candidates: Uint8Array[] = [];

  for (const attachment of parsed.attachments ?? []) {
    if (!looksLikeReport(attachment.filename ?? '', attachment.mimeType ?? '')) continue;
    candidates.push(toBytes(attachment.content));
  }
  if (typeof parsed.text === 'string') candidates.push(new TextEncoder().encode(parsed.text));

  const reports: ParsedDeliverabilityReport[] = [];
  const seen = new Set<string>();

  for (const candidate of candidates) {
    let payloads: Uint8Array[];
    try {
      payloads = await extractReportPayloads(candidate);
    } catch {
      continue;
    }
    for (const bytes of payloads) {
      const report = parseDeliverabilityReport(new TextDecoder().decode(bytes));
      if (!report) continue;

      const key = `${report.reportType}:${report.reportId ?? `${report.domain}:${report.dateRangeEnd ?? ''}`}`;
      if (seen.has(key)) continue;
      seen.add(key);
      reports.push(report);
    }
  }

  return reports;
}

async function postReport(
  endpoint: string,
  token: string,
  report: ParsedDeliverabilityReport,
): Promise<Response> {
  return fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(report),
  });
}

async function handleReportMessage(
  message: ForwardableEmailMessage,
  env: Env,
  kind: DeliverabilityReportKind,
  parsed: ParsedEmail,
): Promise<void> {
  const reports = await extractReports(parsed);
  if (reports.length === 0) {
    message.setReject(`No parseable ${kind} report found`);
    return;
  }

  const endpoint = env.AITOWN_DELIVERABILITY_URL || DEFAULT_DELIVERABILITY_URL;
  for (const report of reports) {
    const res = await postReport(endpoint, env.AITOWN_ADMIN_TOKEN, report);
    if (res.ok) continue;

    const errText = (await res.text()).slice(0, 200);
    if (res.status === 400) {
      message.setReject(`Report rejected (${res.status}): ${errText}`);
      return;
    }
    throw new Error(`Deliverability ingest returned ${res.status}: ${errText}`);
  }
}

async function handleRoleMessage(
  env: Env,
  parsed: ParsedEmail,
): Promise<void> {
  const reports = await extractReports(parsed);
  if (reports.length === 0) return;

  const endpoint = env.AITOWN_DELIVERABILITY_URL || DEFAULT_DELIVERABILITY_URL;
  for (const report of reports) {
    const res = await postReport(endpoint, env.AITOWN_ADMIN_TOKEN, report);
    if (res.ok || res.status === 400) continue;
    const errText = (await res.text()).slice(0, 200);
    throw new Error(`Deliverability ingest returned ${res.status}: ${errText}`);
  }
}

export default {
  async email(message: ForwardableEmailMessage, env: Env): Promise<void> {
    if (!env.AITOWN_ADMIN_TOKEN) {
      message.setReject('Inbound bridge not configured');
      return;
    }

    const raw = await new Response(message.raw).arrayBuffer();
    const parser = new PostalMime();
    const parsed = (await parser.parse(raw)) as ParsedEmail;

    const recipients = recipientAddresses(message, parsed);
    const reportKind = reportInboxFor(recipients);
    if (reportKind) {
      await handleReportMessage(message, env, reportKind, parsed);
      return;
    }
    if (isRoleInbox(recipients)) {
      await handleRoleMessage(env, parsed);
      return;
    }

    const toAddress = (message.to || parsed.to?.[0]?.address || '').trim();
    const fromAddress = (message.from || parsed.from?.address || '').trim();
    const subject = (parsed.subject || message.headers.get('subject') || '').trim().slice(0, 200);
    const textBody = (parsed.text || stripHtml(parsed.html || '') || '(empty message)')
      .trim()
      .slice(0, 4000);
    const externalId = (parsed.messageId || message.headers.get('message-id') || '').trim() || undefined;
    const authResults = message.headers.get('authentication-results') || '';
    const senderAuthenticated =
      /\bspf=pass\b/i.test(authResults) || /\bdkim=pass\b/i.test(authResults);

    const endpoint = env.AITOWN_INBOUND_URL || DEFAULT_INBOUND_URL;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.AITOWN_ADMIN_TOKEN}`,
      },
      body: JSON.stringify({
        channel: 'gmail',
        toAddress,
        fromAddress,
        subject,
        body: textBody,
        externalId,
        senderAuthenticated,
      }),
    });

    if (!res.ok) {
      const errText = (await res.text()).slice(0, 200);
      if (res.status === 400 || res.status === 404) {
        message.setReject(`Recipient not found (${res.status}): ${errText}`);
        return;
      }
      throw new Error(`Inbound bridge returned ${res.status}: ${errText}`);
    }
  },
};
