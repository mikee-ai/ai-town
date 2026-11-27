'use node';

import { randomUUID } from 'node:crypto';
import * as net from 'node:net';
import * as tls from 'node:tls';
import { v } from 'convex/values';
import { internal } from '../_generated/api';
import { action, internalAction, type ActionCtx } from '../_generated/server';
import { requireAdminToken } from './admin';
import { parseSocks5Endpoint } from './androidDevicesLogic';
import { normalizeGmailAddress } from './identityVault';
import { chat, llmConfigured, parseJsonBlock } from './llm';

const DEFAULT_SMTP_HOST = 'smtp.gmail.com';
const DEFAULT_SMTP_PORT = 465;
const DEFAULT_IMAP_HOST = 'imap.gmail.com';
const DEFAULT_IMAP_PORT = 993;
const SOCKET_TIMEOUT_MS = 20_000;

function buildXoauth2Payload(email: string, accessToken: string): string {
  return Buffer.from(`user=${email}\x01auth=Bearer ${accessToken}\x01\x01`, 'utf8').toString(
    'base64',
  );
}

async function resolveGmailAuth(gmail: {
  email: string;
  appPassword?: string;
  password?: string;
  oauthRefreshToken?: string;
}): Promise<{ kind: 'plain'; secret: string } | { kind: 'xoauth2'; accessToken: string }> {
  if (gmail.appPassword) {
    return { kind: 'plain', secret: gmail.appPassword };
  }
  if (gmail.oauthRefreshToken) {
    const accessToken = await exchangeOauthRefreshToken(gmail.oauthRefreshToken);
    return { kind: 'xoauth2', accessToken };
  }
  if (gmail.password) {
    return { kind: 'plain', secret: gmail.password };
  }
  throw new Error(
    `No Gmail credential stored for ${gmail.email}. Add a 16-char Google App Password or OAuth refresh token in the Vault.`,
  );
}

async function exchangeOauthRefreshToken(refreshToken: string): Promise<string> {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error(
      'OAuth refresh token is stored, but GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET are not set; configure a 16-char Gmail App Password or OAuth client credentials.',
    );
  }
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  });
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(`Google OAuth token refresh failed (${res.status})`);
  }
  const json = (await res.json()) as { access_token?: string };
  if (!json.access_token) {
    throw new Error('Google OAuth token response missing access_token');
  }
  return json.access_token;
}

function sanitizeHeaderValue(raw: string, maxLen = 200): string {
  return raw.replace(/[\r\n]+/g, ' ').trim().slice(0, maxLen);
}

function dotStuffBody(body: string): string {
  return body
    .replace(/\r?\n/g, '\r\n')
    .split('\r\n')
    .map((line) => (line.startsWith('.') ? `.${line}` : line))
    .join('\r\n');
}

class TlsLineSession {
  private socket: tls.TLSSocket;
  private buffer = '';
  private closedError: Error | null = null;
  private waiter: ((chunk: string) => void) | null = null;

  private constructor(socket: tls.TLSSocket) {
    this.socket = socket;
    socket.setEncoding('utf8');
    socket.setTimeout(SOCKET_TIMEOUT_MS, () => {
      this.closedError = new Error('TLS socket timed out');
      socket.destroy(this.closedError);
    });
    socket.on('data', (chunk: string) => {
      this.buffer += chunk;
      if (this.waiter) {
        const w = this.waiter;
        this.waiter = null;
        w(chunk);
      }
    });
    socket.on('error', (err) => {
      this.closedError = err;
      if (this.waiter) {
        const w = this.waiter;
        this.waiter = null;
        w('');
      }
    });
    socket.on('close', () => {
      if (!this.closedError) {
        this.closedError = new Error('TLS connection closed unexpectedly');
      }
      if (this.waiter) {
        const w = this.waiter;
        this.waiter = null;
        w('');
      }
    });
  }

  static async connect(
    host: string,
    port: number,
    proxyEndpoint?: string,
  ): Promise<TlsLineSession> {
    if (proxyEndpoint && proxyEndpoint.trim()) {
      const socks = parseSocks5Endpoint(proxyEndpoint);
      if (!socks) {
        throw new Error(
          'Refusing direct TLS egress (P8): proxyEndpoint must be a valid socks5://host:port URL',
        );
      }
      const rawTcp = await openSocks5Tunnel(socks, host, port);
      const socket = await new Promise<tls.TLSSocket>((resolve, reject) => {
        const s: tls.TLSSocket = tls.connect(
          {
            socket: rawTcp,
            servername: host,
            minVersion: 'TLSv1.2',
          },
          () => resolve(s),
        );
        s.once('error', reject);
        s.setTimeout(SOCKET_TIMEOUT_MS, () => {
          s.destroy(new Error(`TLS over SOCKS5 timeout (${host}:${port})`));
        });
      });
      return new TlsLineSession(socket);
    }

    const socket = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const s: tls.TLSSocket = tls.connect(
        {
          host,
          port,
          servername: host,
          minVersion: 'TLSv1.2',
        },
        () => resolve(s),
      );
      s.once('error', reject);
      s.setTimeout(SOCKET_TIMEOUT_MS, () => {
        s.destroy(new Error(`TLS connect timeout (${host}:${port})`));
      });
    });
    return new TlsLineSession(socket);
  }

  private async waitForData(): Promise<void> {
    if (this.closedError) throw this.closedError;
    await new Promise<string>((resolve) => {
      this.waiter = resolve;
    });
    if (this.closedError && !this.buffer) throw this.closedError;
  }

  async readLine(): Promise<string> {
    while (true) {
      const idx = this.buffer.indexOf('\n');
      if (idx !== -1) {
        const line = this.buffer.slice(0, idx).replace(/\r$/, '');
        this.buffer = this.buffer.slice(idx + 1);
        return line;
      }
      await this.waitForData();
    }
  }

  async readSmtpResponse(): Promise<{ code: number; text: string }> {
    const lines: string[] = [];
    while (true) {
      const line = await this.readLine();
      lines.push(line);
      if (/^\d{3}(\s|$)/.test(line)) {
        return {
          code: Number(line.slice(0, 3)),
          text: lines.join('\n'),
        };
      }
    }
  }

  async readUntilImapTag(tag: string): Promise<{ status: string; raw: string }> {
    const chunks: string[] = [];
    const tagPrefix = `${tag} `;
    while (true) {
      const idx = this.buffer.indexOf('\n');
      if (idx !== -1) {
        const rawLine = this.buffer.slice(0, idx + 1);
        this.buffer = this.buffer.slice(idx + 1);
        chunks.push(rawLine);
        const trimmed = rawLine.replace(/\r?\n$/, '');
        if (trimmed.startsWith(tagPrefix)) {
          const rest = trimmed.slice(tagPrefix.length).trim();
          const status = rest.split(/\s+/)[0]?.toUpperCase() ?? 'BAD';
          return { status, raw: chunks.join('') };
        }
        continue;
      }
      await this.waitForData();
    }
  }

  async writeLine(line: string): Promise<void> {
    if (this.closedError) throw this.closedError;
    await new Promise<void>((resolve, reject) => {
      this.socket.write(`${line}\r\n`, 'utf8', (err) => (err ? reject(err) : resolve()));
    });
  }

  close(): void {
    this.socket.destroy();
  }
}

function readExactBytes(sock: net.Socket, count: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let acc = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      acc = Buffer.concat([acc, chunk]);
      if (acc.length >= count) {
        cleanup();
        const needed = acc.subarray(0, count);
        const extra = acc.subarray(count);
        if (extra.length > 0) sock.unshift(extra);
        resolve(needed);
      }
    };
    const onErr = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      reject(new Error('SOCKS5 socket closed during handshake'));
    };
    const cleanup = () => {
      sock.off('data', onData);
      sock.off('error', onErr);
      sock.off('close', onClose);
    };
    sock.on('data', onData);
    sock.once('error', onErr);
    sock.once('close', onClose);
  });
}

async function openSocks5Tunnel(
  proxy: { host: string; port: number; username?: string; password?: string },
  targetHost: string,
  targetPort: number,
): Promise<net.Socket> {
  const sock = await new Promise<net.Socket>((resolve, reject) => {
    const s: net.Socket = net.connect({ host: proxy.host, port: proxy.port }, () => resolve(s));
    s.once('error', reject);
    s.setTimeout(SOCKET_TIMEOUT_MS, () => s.destroy(new Error('SOCKS5 proxy connect timeout')));
  });

  try {
    const hasAuth = Boolean(proxy.username !== undefined && proxy.username !== '');
    sock.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
    const greet = await readExactBytes(sock, 2);
    if (
      greet[0] !== 0x05 ||
      greet[1] === 0xff ||
      (!hasAuth && greet[1] !== 0x00) ||
      (hasAuth && greet[1] !== 0x00 && greet[1] !== 0x02)
    ) {
      throw new Error('SOCKS5 proxy rejected authentication methods');
    }
    if (greet[1] === 0x02) {
      const uBuf = Buffer.from(proxy.username ?? '', 'utf8');
      const pBuf = Buffer.from(proxy.password ?? '', 'utf8');
      if (uBuf.length < 1 || uBuf.length > 255 || pBuf.length > 255) {
        throw new Error('SOCKS5 credentials exceed 255-byte RFC 1929 limit');
      }
      sock.write(
        Buffer.concat([
          Buffer.from([0x01, uBuf.length]),
          uBuf,
          Buffer.from([pBuf.length]),
          pBuf,
        ]),
      );
      const authRes = await readExactBytes(sock, 2);
      if (authRes[0] !== 0x01 || authRes[1] !== 0x00) {
        throw new Error('SOCKS5 username/password authentication failed');
      }
    }

    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(targetPort, 0);
    const ipVer = net.isIP(targetHost);
    if (ipVer === 4) {
      const v4Bytes = Buffer.from(targetHost.split('.').map((o) => Number(o)));
      sock.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x01]), v4Bytes, portBuf]));
    } else {
      const hostBuf = Buffer.from(targetHost, 'utf8');
      if (hostBuf.length < 1 || hostBuf.length > 255) {
        throw new Error('SOCKS5 target hostname exceeds 255 bytes');
      }
      sock.write(
        Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]), hostBuf, portBuf]),
      );
    }

    const head = await readExactBytes(sock, 4);
    if (head[0] !== 0x05 || head[1] !== 0x00) {
      throw new Error(`SOCKS5 CONNECT failed (code ${head[1]})`);
    }
    const atyp = head[3];
    if (atyp === 0x01) {
      await readExactBytes(sock, 4 + 2);
    } else if (atyp === 0x04) {
      await readExactBytes(sock, 16 + 2);
    } else if (atyp === 0x03) {
      const lenBuf = await readExactBytes(sock, 1);
      await readExactBytes(sock, lenBuf[0] + 2);
    } else {
      throw new Error(`Unsupported SOCKS5 reply ATYP ${atyp}`);
    }
    sock.setTimeout(0);
    return sock;
  } catch (err) {
    sock.destroy();
    throw err;
  }
}

function assertCharacterSessionUnlocked(context: any): string | undefined {
  const dev = context?.device;
  const proxyUrl = dev?.proxyEndpoint || context?.gmail?.proxyEndpoint || undefined;
  if (dev) {
    if (context?.gmail?.deviceId && context.gmail.deviceId !== dev.deviceId) {
      throw new Error(
        `One-Device Law (L3): Gmail bound to ${context.gmail.deviceId} mismatches character phone ${dev.deviceId}`,
      );
    }
    if (String(dev.lockComplianceStatus).startsWith('blocked_')) {
      throw new Error(
        `Sticky IP / Geo-Fence guard blocked Gmail session for ${context.resident.name} (${dev.lockComplianceStatus}: ${dev.lastLockReason ?? 'lock violation'})`,
      );
    }
    if (
      !proxyUrl &&
      dev.lockComplianceStatus !== 'verified_locked' &&
      process.env.ALLOW_UNVERIFIED_GMAIL_EGRESS !== '1'
    ) {
      throw new Error(
        `Fail-closed sticky-IP lock: configure a Carolinas socks5:// tunnel or verify ${dev.deviceId} sticky egress before server-side Gmail access`,
      );
    }
    if (proxyUrl && context?.gmail?.oauthRefreshToken && !context?.gmail?.appPassword) {
      throw new Error(
        'Refusing direct OAuth token fetch while sticky SOCKS5 tunnel is active; configure a 16-char Gmail App Password so 100% of packets use the sticky tunnel',
      );
    }
  }
  return proxyUrl;
}

async function sendViaSmtps(opts: {
  fromName: string;
  fromEmail: string;
  toEmail: string;
  subject: string;
  body: string;
  secretAuth: { kind: 'plain'; secret: string } | { kind: 'xoauth2'; accessToken: string };
  proxyEndpoint?: string;
}): Promise<{ messageId: string }> {
  const host = process.env.GMAIL_SMTP_HOST || DEFAULT_SMTP_HOST;
  const port = Number(process.env.GMAIL_SMTP_PORT || DEFAULT_SMTP_PORT);
  const messageId = `<${randomUUID()}@aitown.tv>`;

  const session = await TlsLineSession.connect(host, port, opts.proxyEndpoint);
  try {
    const greeting = await session.readSmtpResponse();
    if (greeting.code !== 220) {
      throw new Error(`SMTP greeting rejected (${greeting.code})`);
    }

    await session.writeLine('EHLO aitown.tv');
    const ehlo = await session.readSmtpResponse();
    if (ehlo.code !== 250) {
      throw new Error(`SMTP EHLO failed (${ehlo.code})`);
    }

    if (opts.secretAuth.kind === 'xoauth2') {
      await session.writeLine(
        `AUTH XOAUTH2 ${buildXoauth2Payload(opts.fromEmail, opts.secretAuth.accessToken)}`,
      );
    } else {
      const plain = Buffer.from(
        `\x00${opts.fromEmail}\x00${opts.secretAuth.secret}`,
        'utf8',
      ).toString('base64');
      await session.writeLine(`AUTH PLAIN ${plain}`);
    }

    const authResp = await session.readSmtpResponse();
    if (authResp.code !== 235) {
      throw new Error(
        `Gmail SMTP authentication failed (${authResp.code}). Verify the 16-char Google App Password or OAuth token.`,
      );
    }

    await session.writeLine(`MAIL FROM:<${opts.fromEmail}>`);
    const mailResp = await session.readSmtpResponse();
    if (mailResp.code !== 250) {
      throw new Error(`SMTP MAIL FROM failed (${mailResp.code})`);
    }

    await session.writeLine(`RCPT TO:<${opts.toEmail}>`);
    const rcptResp = await session.readSmtpResponse();
    if (rcptResp.code !== 250 && rcptResp.code !== 251) {
      throw new Error(`SMTP RCPT TO failed (${rcptResp.code})`);
    }

    await session.writeLine('DATA');
    const dataResp = await session.readSmtpResponse();
    if (dataResp.code !== 354) {
      throw new Error(`SMTP DATA rejected (${dataResp.code})`);
    }

    const safeFromName = sanitizeHeaderValue(opts.fromName, 80).replace(/"/g, '');
    const safeSubject = sanitizeHeaderValue(opts.subject, 180);
    const mimeMessage = [
      `From: "${safeFromName}" <${opts.fromEmail}>`,
      `To: <${opts.toEmail}>`,
      `Subject: ${safeSubject}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: ${messageId}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: 8bit',
      '',
      dotStuffBody(opts.body),
      '.',
    ].join('\r\n');

    await session.writeLine(mimeMessage);
    const sendResp = await session.readSmtpResponse();
    if (sendResp.code !== 250) {
      throw new Error(`SMTP message rejected (${sendResp.code})`);
    }

    await session.writeLine('QUIT').catch(() => undefined);
    return { messageId };
  } finally {
    session.close();
  }
}

function quoteImapString(val: string): string {
  return `"${val.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function extractEmailFromHeader(rawFrom: string): string | null {
  const angle = rawFrom.match(/<([^>]+)>/);
  const candidate = (angle ? angle[1] : rawFrom).trim();
  try {
    return normalizeGmailAddress(candidate).email;
  } catch {
    return null;
  }
}

function stripMimeAndHtml(rawBody: string): string {
  let text = rawBody
    .replace(/^BODY\[TEXT\]\s*\{\d+\}\r?\n/gim, '')
    .replace(/=\r?\n/g, '')
    .replace(/=([0-9A-F]{2})/gi, (_m, hex) => String.fromCharCode(parseInt(hex, 16)));

  // Drop MIME boundary headers and base64 attachment blocks
  text = text
    .split(/\r?\n/)
    .filter(
      (line) =>
        !/^--[-A-Za-z0-9_.=]+--?$/.test(line.trim()) &&
        !/^Content-(?:Type|Transfer-Encoding|Disposition):/i.test(line.trim()) &&
        !/^[A-Za-z0-9+/=]{68,}$/.test(line.trim()),
    )
    .join('\n');

  // Strip HTML tags if message only had text/html
  text = text
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
  return text;
}

function parseImapFetchPayload(raw: string, uid: string, accountEmail: string) {
  const fromMatch = raw.match(/^From:\s*(.+)$/im);
  const subjMatch = raw.match(/^Subject:\s*(.+)$/im);
  const msgIdMatch = raw.match(/^Message-ID:\s*(.+)$/im);
  const authResultsMatch = raw.match(/^Authentication-Results:\s*(.+)$/im);

  const fromEmail = fromMatch ? extractEmailFromHeader(fromMatch[1]) : null;
  const subject = subjMatch ? subjMatch[1].trim().slice(0, 180) : undefined;
  const messageId = msgIdMatch ? msgIdMatch[1].trim() : `imap-${accountEmail}-${uid}`;
  const senderAuthenticated = Boolean(
    authResultsMatch && /\b(?:dkim|spf)=pass\b/i.test(authResultsMatch[1]),
  );

  const parts = raw.split(/\r?\n\r?\n/);
  const bodyRaw = parts
    .slice(1)
    .join('\n\n')
    .replace(/\)\s*\r?\nA\d+\s+OK[\s\S]*$/i, '')
    .trim();
  const cleanedBody = stripMimeAndHtml(bodyRaw);

  return {
    fromEmail,
    subject,
    messageId,
    senderAuthenticated,
    body: cleanedBody.slice(0, 2000) || (subject ?? 'New email message'),
  };
}

export const sendCharacterGmail = action({
  args: {
    token: v.string(),
    channelNumber: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    toEmail: v.string(),
    subject: v.optional(v.string()),
    body: v.optional(v.string()),
    draftWithLlm: v.optional(v.boolean()),
    prompt: v.optional(v.string()),
    dryRun: v.optional(v.boolean()),
  },
  handler: async (ctx, args): Promise<any> => {
    requireAdminToken(args.token);

    const recipient = normalizeGmailAddress(args.toEmail).email;
    const context: any = await ctx.runQuery(
      internal.geo.realComms.getCharacterCommsContextInternal,
      {
        channelNumber: args.channelNumber,
        hubSlug: args.hubSlug,
        idx: args.idx,
      },
    );

    if (!context.gmail) {
      throw new Error(`No active Gmail account connected to ${context.resident.name}`);
    }

    let finalSubject = (args.subject ?? '').trim();
    let finalBody = (args.body ?? '').trim();

    if (args.draftWithLlm || (!finalBody && args.prompt)) {
      if (!llmConfigured('hero')) {
        throw new Error('LLM is not configured for character email drafting');
      }
      const system = [
        `You are ${context.resident.name}, a ${context.resident.age}-year-old ${context.resident.role} in ${context.resident.hubName} (${context.resident.workplace}).`,
        `Backstory: ${context.resident.bio}`,
        `Traits: ${(context.resident.traits ?? []).join(', ')}.`,
        'Write a natural, concise plain-text email in your first-person voice. Do not use em dashes or robotic filler.',
        'Return ONLY JSON: {"subject":"<concise subject>","body":"<plain text email body>"}',
      ].join('\n');
      const cue =
        args.prompt?.trim() ||
        `Write an email with subject "${finalSubject || 'Quick hello'}"${finalBody ? ` incorporating: ${finalBody}` : ''}.`;
      const reply = await chat(
        [
          { role: 'system', content: system },
          { role: 'user', content: cue },
        ],
        360,
        0.75,
        'hero',
        'normal',
      );
      const parsed = parseJsonBlock<{ subject?: string; body?: string }>(reply.text);
      if (parsed?.subject && !finalSubject) finalSubject = parsed.subject.trim();
      if (parsed?.body) finalBody = parsed.body.trim();
      else if (!finalBody) finalBody = reply.text.trim();
    }

    if (!finalSubject) {
      finalSubject = `Note from ${context.resident.name}`;
    }
    if (!finalBody) {
      throw new Error('Email body is required (or pass draftWithLlm: true with a prompt)');
    }

    if (args.dryRun) {
      return {
        dryRun: true,
        fromEmail: context.gmail.email,
        toEmail: recipient,
        subject: finalSubject,
        body: finalBody,
      };
    }

    const proxyEndpoint = assertCharacterSessionUnlocked(context);
    const secretAuth = await resolveGmailAuth(context.gmail);

    try {
      const sent = await sendViaSmtps({
        fromName: context.resident.name,
        fromEmail: context.gmail.email,
        toEmail: recipient,
        subject: finalSubject,
        body: finalBody,
        secretAuth,
        proxyEndpoint,
      });

      const recorded = await ctx.runMutation(
        internal.geo.realComms.recordOutboundEmailInternal,
        {
          hubSlug: context.resident.hubSlug,
          idx: context.resident.idx,
          channelNumber: context.resident.channelNumber,
          characterName: context.resident.name,
          fromEmail: context.gmail.email,
          toEmail: recipient,
          subject: finalSubject,
          body: finalBody,
          status: 'sent',
          externalId: sent.messageId,
          deviceId: context.gmail.deviceId,
        },
      );
      return {
        dryRun: false,
        sent: true,
        comm: recorded,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await ctx.runMutation(internal.geo.realComms.recordOutboundEmailInternal, {
        hubSlug: context.resident.hubSlug,
        idx: context.resident.idx,
        channelNumber: context.resident.channelNumber,
        characterName: context.resident.name,
        fromEmail: context.gmail.email,
        toEmail: recipient,
        subject: finalSubject,
        body: finalBody,
        status: 'failed',
        deviceId: context.gmail.deviceId,
        error: message.slice(0, 280),
      });
      throw new Error(message);
    }
  },
});

async function pollSingleGmailContext(
  ctx: ActionCtx,
  context: any,
  opts: { maxMessages?: number; markSeen?: boolean },
) {
  const maxMessages = Math.min(Math.max(Math.floor(opts.maxMessages ?? 5), 1), 15);
  const markSeen = opts.markSeen !== false;
  const host = process.env.GMAIL_IMAP_HOST || DEFAULT_IMAP_HOST;
  const port = Number(process.env.GMAIL_IMAP_PORT || DEFAULT_IMAP_PORT);
  const proxyEndpoint = assertCharacterSessionUnlocked(context);
  const secretAuth = await resolveGmailAuth(context.gmail);

  const session = await TlsLineSession.connect(host, port, proxyEndpoint);
  try {
    const greeting = await session.readLine();
    if (!greeting.startsWith('* OK')) {
      throw new Error('IMAP server did not return * OK greeting');
    }

    if (secretAuth.kind === 'xoauth2') {
      await session.writeLine(
        `A001 AUTHENTICATE XOAUTH2 ${buildXoauth2Payload(context.gmail.email, secretAuth.accessToken)}`,
      );
    } else {
      await session.writeLine(
        `A001 LOGIN ${quoteImapString(context.gmail.email)} ${quoteImapString(secretAuth.secret)}`,
      );
    }
    const authRes = await session.readUntilImapTag('A001');
    if (authRes.status !== 'OK') {
      throw new Error(
        'Gmail IMAP authentication failed. Ensure IMAP is enabled and a 16-char Google App Password is set.',
      );
    }

    await session.writeLine('A002 SELECT INBOX');
    const selRes = await session.readUntilImapTag('A002');
    if (selRes.status !== 'OK') {
      throw new Error('IMAP SELECT INBOX failed');
    }

    await session.writeLine('A003 UID SEARCH UNSEEN');
    const searchRes = await session.readUntilImapTag('A003');
    const searchLine = searchRes.raw.match(/^\*\s+SEARCH(?:\s+([0-9\s]+))?$/m);
    const allUids = searchLine?.[1]
      ? searchLine[1]
          .trim()
          .split(/\s+/)
          .filter((u) => /^\d+$/.test(u))
      : [];
    const targetUids = allUids.slice(-maxMessages);

    let ingested = 0;
    let deduplicated = 0;
    let stepSeq = 4;

    for (const uid of targetUids) {
      const fetchTag = `A${String(stepSeq++).padStart(3, '0')}`;
      const peekField =
        'BODY.PEEK[HEADER.FIELDS (FROM SUBJECT MESSAGE-ID DATE AUTHENTICATION-RESULTS)] BODY.PEEK[TEXT]';
      await session.writeLine(`${fetchTag} UID FETCH ${uid} (${peekField})`);
      const fetched = await session.readUntilImapTag(fetchTag);
      if (fetched.status !== 'OK') continue;

      const parsed = parseImapFetchPayload(fetched.raw, uid, context.gmail.email);
      if (!parsed.fromEmail) continue;

      const res: any = await ctx.runMutation(
        internal.geo.realComms.ingestInboundInternal,
        {
          channel: 'gmail',
          hubSlug: context.resident.hubSlug,
          idx: context.resident.idx,
          fromAddress: parsed.fromEmail,
          subject: parsed.subject,
          body: parsed.body,
          externalId: parsed.messageId,
          senderAuthenticated: parsed.senderAuthenticated,
          nudgeLive: true,
          actor: 'gmail-imap',
        },
      );
      if (markSeen) {
        const storeTag = `A${String(stepSeq++).padStart(3, '0')}`;
        await session.writeLine(`${storeTag} UID STORE ${uid} +FLAGS.SILENT (\\Seen)`);
        await session.readUntilImapTag(storeTag).catch(() => undefined);
      }
      if (res.deduplicated) deduplicated++;
      else ingested++;
    }

    const logoutTag = `A${String(stepSeq).padStart(3, '0')}`;
    await session.writeLine(`${logoutTag} LOGOUT`).catch(() => undefined);

    if (context.gmail._id) {
      await ctx.runMutation(internal.geo.realComms.recordGmailInboxPollResultInternal, {
        gmailId: context.gmail._id,
        status: `ok:${ingested}_ingested_${allUids.length}_unseen`,
      });
    }

    return {
      email: context.gmail.email,
      unseenTotal: allUids.length,
      checked: targetUids.length,
      ingested,
      deduplicated,
    };
  } finally {
    session.close();
  }
}

export const pollCharacterGmailInbox = action({
  args: {
    token: v.string(),
    channelNumber: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    maxMessages: v.optional(v.number()),
    markSeen: v.optional(v.boolean()),
  },
  handler: async (ctx, args): Promise<any> => {
    requireAdminToken(args.token);

    const context: any = await ctx.runQuery(
      internal.geo.realComms.getCharacterCommsContextInternal,
      {
        channelNumber: args.channelNumber,
        hubSlug: args.hubSlug,
        idx: args.idx,
      },
    );
    if (!context.gmail) {
      throw new Error(`No active Gmail account connected to ${context.resident.name}`);
    }
    return pollSingleGmailContext(ctx, context, {
      maxMessages: args.maxMessages,
      markSeen: args.markSeen,
    });
  },
});

function buildFallbackCharacterReply(resident: {
  name: string;
  hubName: string;
  workplace: string;
}, channel: string, subject?: string): { subject?: string; body: string } {
  const firstName = resident.name.split(' ')[0] || resident.name;
  if (channel === 'sms') {
    return {
      body: `Hey, thanks for reaching out. Wrapping up things around ${resident.workplace} in ${resident.hubName} right now and will follow up shortly. - ${firstName}`,
    };
  }
  const replySubj = subject
    ? /^re:/i.test(subject)
      ? subject
      : `Re: ${subject}`
    : `Re: Hello from ${resident.name}`;
  return {
    subject: replySubj,
    body: `Hi,\n\nThanks for your note. I am over at ${resident.workplace} in ${resident.hubName} today and wanted to make sure I got back to you.\n\nBest,\n${resident.name}`,
  };
}

export const draftInboundReplyInternal = internalAction({
  args: { inboundCommId: v.string() },
  handler: async (ctx, args): Promise<any> => {
    const data: any = await ctx.runQuery(
      internal.geo.realComms.getInboundDraftContextInternal,
      { inboundCommId: args.inboundCommId },
    );
    if (!data) return { drafted: false };

    const { inbound, resident } = data;
    const isSms = inbound.channel === 'sms';
    let drafted = buildFallbackCharacterReply(resident, inbound.channel, inbound.subject);

    if (llmConfigured('fast')) {
      try {
        const system = [
          `You are ${resident.name}, a ${resident.age}-year-old ${resident.role} in ${resident.hubName} (${resident.workplace}).`,
          `Backstory: ${resident.bio}`,
          `Traits: ${(resident.traits ?? []).join(', ')}.`,
          isSms
            ? 'Write a natural, brief SMS reply (under 240 characters) in first person. No em dashes, hashtags, or robotic filler. Return ONLY JSON: {"body":"<sms text>"}'
            : 'Write a natural, concise plain-text email reply in first person. No em dashes or robotic filler. Return ONLY JSON: {"subject":"<subject>","body":"<email text>"}',
        ].join('\n');
        const userCue = isSms
          ? `Inbound SMS: "${inbound.body.slice(0, 400)}"`
          : `Inbound email subject: "${inbound.subject ?? '(none)'}"\nBody: "${inbound.body.slice(0, 700)}"`;
        const llmRes = await chat(
          [
            { role: 'system', content: system },
            { role: 'user', content: userCue },
          ],
          240,
          0.7,
          'fast',
          'batch',
        );
        const parsed = parseJsonBlock<{ subject?: string; body?: string }>(llmRes.text);
        if (parsed?.body?.trim()) {
          drafted = {
            subject: parsed.subject?.trim() || drafted.subject,
            body: parsed.body.trim().replace(/\u2014/g, ', '),
          };
        }
      } catch (err) {
        console.warn(
          '[realComms] LLM reply draft fallback:',
          err instanceof Error ? err.message : String(err),
        );
      }
    }

    const record: any = await ctx.runMutation(
      internal.geo.realComms.recordAutoReplyDraftInternal,
      {
        inboundCommId: args.inboundCommId,
        subject: drafted.subject,
        body: isSms ? drafted.body.slice(0, 459) : drafted.body,
      },
    );

    // If sender was allowlisted on Gmail (`status === 'approved'`), dispatch via SMTPS immediately
    if (record.channel === 'gmail' && record.status === 'approved') {
      await dispatchApprovedGmailById(ctx, record._id);
    }

    return { drafted: true, commId: record._id, status: record.status };
  },
});

async function dispatchApprovedGmailById(ctx: ActionCtx, commId: string) {
  const draft: any = await ctx.runQuery(
    internal.geo.realComms.getApprovedReplyDispatchContextInternal,
    { commId },
  );
  if (!draft || draft.channel !== 'gmail') {
    throw new Error(`Gmail reply draft not found: ${commId}`);
  }
  const context: any = await ctx.runQuery(
    internal.geo.realComms.getCharacterCommsContextInternal,
    { hubSlug: draft.hubSlug, idx: draft.idx },
  );
  if (!context.gmail) {
    throw new Error(`No active Gmail connected to ${draft.characterName}`);
  }
  const proxyEndpoint = assertCharacterSessionUnlocked(context);
  const secretAuth = await resolveGmailAuth(context.gmail);
  try {
    const sent = await sendViaSmtps({
      fromName: context.resident.name,
      fromEmail: context.gmail.email,
      toEmail: draft.peerAddress,
      subject: draft.subject || `Re: Note from ${context.resident.name}`,
      body: draft.body,
      secretAuth,
      proxyEndpoint,
    });
    return await ctx.runMutation(
      internal.geo.realComms.finalizeApprovedGmailSendInternal,
      {
        commId,
        status: 'sent',
        fromEmail: context.gmail.email,
        externalId: sent.messageId,
      },
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await ctx.runMutation(internal.geo.realComms.finalizeApprovedGmailSendInternal, {
      commId,
      status: 'failed',
      fromEmail: context.gmail.email,
      error: msg.slice(0, 280),
    });
    throw new Error(msg);
  }
}

export const approveAndSendCharacterReply = action({
  args: {
    token: v.string(),
    commId: v.string(),
    subject: v.optional(v.string()),
    body: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<any> => {
    requireAdminToken(args.token);
    const approved: any = await ctx.runMutation(
      internal.geo.realComms.approveCharacterReplyInternal,
      {
        commId: args.commId,
        subject: args.subject,
        body: args.body,
        actor: 'admin',
      },
    );
    if (approved.channel === 'sms') {
      return { channel: 'sms', status: approved.status, comm: approved };
    }
    const sentComm = await dispatchApprovedGmailById(ctx, approved._id);
    return { channel: 'gmail', status: 'sent', comm: sentComm };
  },
});

/**
 * 5-minute background cron: polls up to 3 connected active/warming character Gmail inboxes
 * ordered by oldest `lastInboxPollAt` (no-op when zero Gmails are connected).
 */
export const pollConnectedGmailsTick = internalAction({
  args: {},
  handler: async (ctx): Promise<{ polled: number; ingestedTotal: number }> => {
    const due: any[] = await ctx.runQuery(
      internal.geo.realComms.listGmailAccountsDueForPollInternal,
      { minIntervalMs: 240_000, limit: 3 },
    );
    if (!due.length) return { polled: 0, ingestedTotal: 0 };

    let polled = 0;
    let ingestedTotal = 0;
    for (const item of due) {
      try {
        const context: any = await ctx.runQuery(
          internal.geo.realComms.getCharacterCommsContextInternal,
          { hubSlug: item.hubSlug, idx: item.idx },
        );
        if (!context.gmail) continue;
        const res = await pollSingleGmailContext(ctx, context, {
          maxMessages: 5,
          markSeen: true,
        });
        polled++;
        ingestedTotal += res.ingested;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await ctx.runMutation(internal.geo.realComms.recordGmailInboxPollResultInternal, {
          gmailId: item.gmailId,
          status: `err:${msg.slice(0, 120)}`,
        });
      }
    }
    return { polled, ingestedTotal };
  },
});
