'use node';

import { randomUUID } from 'node:crypto';
import * as net from 'node:net';
import * as tls from 'node:tls';
import { v } from 'convex/values';
import { internal } from '../_generated/api';
import { action, internalAction, type ActionCtx } from '../_generated/server';
import { requireAdminToken } from './admin';
import {
  evaluateDeviceSessionGuard,
  isDatacenterAsn,
  isPublicAssignableIpv4,
  maskIpAddress,
  parseSocks5Endpoint,
  type Socks5Endpoint,
} from './androidDevicesLogic';
import {
  evaluateGmailOriginAccessGuard,
  type SealedGmailOrigin,
} from './gmailSignupLogic';
import { generateTotpCode, normalizeGmailAddress } from './identityVault';
import { chat, llmConfigured, parseJsonBlock } from './llm';
import { isAitownEmailAddress, resolveResidentAitownMailbox } from './realComms';
import { isQuarantineTriggerError } from './warmupLogic';

const DEFAULT_SMTP_HOST = 'smtp.gmail.com';
const DEFAULT_SMTP_PORT = 465;
const DEFAULT_IMAP_HOST = 'imap.gmail.com';
const DEFAULT_IMAP_PORT = 993;
const SOCKET_TIMEOUT_MS = 20_000;
const SOCKS5_PROBE_CACHE_TTL_MS = 5 * 60 * 1000;

let testTlsCaCertPem: string | undefined;

export function setTestTlsCaCertForTests(caPem?: string): void {
  testTlsCaCertPem = caPem;
}

interface CachedSocks5ExitProbe {
  verifiedAt: number;
  ip: string;
  observedAsn?: string;
  ipRegionState?: string;
  timezone?: string;
}

const socks5ExitProbeCache = new Map<string, CachedSocks5ExitProbe>();

export function clearSocks5ExitProbeCacheForTests(): void {
  socks5ExitProbeCache.clear();
}

function buildXoauth2Payload(email: string, accessToken: string): string {
  return Buffer.from(`user=${email}\x01auth=Bearer ${accessToken}\x01\x01`, 'utf8').toString(
    'base64',
  );
}

async function resolveGmailAuth(
  gmail: {
    email: string;
    appPassword?: string;
    password?: string;
    oauthRefreshToken?: string;
  },
  proxyEndpoint?: string,
): Promise<{ kind: 'plain'; secret: string } | { kind: 'xoauth2'; accessToken: string }> {
  if (gmail.appPassword) {
    return { kind: 'plain', secret: gmail.appPassword };
  }
  if (gmail.oauthRefreshToken) {
    const accessToken = await exchangeOauthRefreshToken(gmail.oauthRefreshToken, proxyEndpoint);
    return { kind: 'xoauth2', accessToken };
  }
  if (gmail.password) {
    return { kind: 'plain', secret: gmail.password };
  }
  throw new Error(
    `No Gmail credential stored for ${gmail.email}. Add a 16-char Google App Password or OAuth refresh token in the Vault.`,
  );
}

async function exchangeOauthRefreshToken(
  refreshToken: string,
  proxyEndpoint?: string,
): Promise<string> {
  const cleanProxy = proxyEndpoint?.trim() || undefined;
  if (!cleanProxy && process.env.ALLOW_UNVERIFIED_GMAIL_EGRESS !== '1') {
    throw new Error(
      'Refusing unproxied OAuth token refresh (P8): configure a socks5://host:port proxyEndpoint so OAuth traffic uses the resident tunnel.',
    );
  }
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error(
      'OAuth refresh token is stored, but GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET are not set; configure a 16-char Gmail App Password or OAuth client credentials.',
    );
  }
  const formBody = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  }).toString();

  if (cleanProxy) {
    const socks = parseSocks5Endpoint(cleanProxy);
    if (!socks) {
      throw new Error(
        'Refusing direct OAuth TLS egress (P8): proxyEndpoint must be a valid socks5://host:port URL',
      );
    }
    const oauthHost = process.env.GOOGLE_OAUTH_HOST || 'oauth2.googleapis.com';
    const oauthPort = Number(process.env.GOOGLE_OAUTH_PORT || 443);
    const rawTcp = await openSocks5Tunnel(socks, oauthHost, oauthPort);
    const tlsSock = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const s: tls.TLSSocket = tls.connect(
        {
          socket: rawTcp,
          servername: oauthHost,
          minVersion: 'TLSv1.2',
          ...(testTlsCaCertPem ? { ca: testTlsCaCertPem } : {}),
        },
        () => resolve(s),
      );
      s.once('error', reject);
      s.setTimeout(SOCKET_TIMEOUT_MS, () => {
        s.destroy(new Error('OAuth over SOCKS5 TLS timeout'));
      });
    });

    const rawHttp = await new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      tlsSock.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > 65_536) {
          tlsSock.destroy(new Error('OAuth response exceeded 64 KiB cap'));
          return;
        }
        chunks.push(chunk);
      });
      tlsSock.once('error', reject);
      tlsSock.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      tlsSock.once('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
      const reqPayload = [
        'POST /token HTTP/1.1',
        `Host: ${oauthHost}`,
        'Content-Type: application/x-www-form-urlencoded',
        `Content-Length: ${Buffer.byteLength(formBody, 'utf8')}`,
        'Accept: application/json',
        'Connection: close',
        '',
        formBody,
      ].join('\r\n');
      tlsSock.write(reqPayload, 'utf8', (err) => {
        if (err) reject(err);
      });
    }).finally(() => {
      tlsSock.destroy();
    });

    const sepIdx = rawHttp.indexOf('\r\n\r\n');
    if (sepIdx === -1) {
      throw new Error('Malformed HTTP response from Google OAuth over SOCKS5');
    }
    const head = rawHttp.slice(0, sepIdx);
    let respBody = rawHttp.slice(sepIdx + 4);
    const statusMatch = head.match(/^HTTP\/1\.[01]\s+(\d{3})/i);
    const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
    if (statusCode !== 200) {
      throw new Error(`Google OAuth token refresh failed (${statusCode || 'unknown'})`);
    }
    if (/^Transfer-Encoding:\s*chunked/im.test(head)) {
      respBody = decodeChunkedHttpBody(respBody);
    }
    const parsed = JSON.parse(respBody.trim()) as { access_token?: string };
    if (!parsed.access_token) {
      throw new Error('Google OAuth token response missing access_token');
    }
    return parsed.access_token;
  }

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: formBody,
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
            ...(testTlsCaCertPem ? { ca: testTlsCaCertPem } : {}),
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

    if (process.env.ALLOW_UNVERIFIED_GMAIL_EGRESS !== '1') {
      throw new Error(
        `Refusing unproxied TLS connection to ${host}:${port} (P8): configure a socks5://host:port proxyEndpoint`,
      );
    }

    const socket = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const s: tls.TLSSocket = tls.connect(
        {
          host,
          port,
          servername: host,
          minVersion: 'TLSv1.2',
          ...(testTlsCaCertPem ? { ca: testTlsCaCertPem } : {}),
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
    let settled = false;
    const cleanup = () => {
      sock.off('data', onData);
      sock.off('error', onErr);
      sock.off('close', onClose);
      sock.pause();
    };
    const onData = (chunk: Buffer) => {
      acc = Buffer.concat([acc, chunk]);
      if (acc.length >= count) {
        settled = true;
        cleanup();
        const needed = acc.subarray(0, count);
        const extra = acc.subarray(count);
        if (extra.length > 0) sock.unshift(extra);
        resolve(needed);
      }
    };
    const onErr = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('SOCKS5 socket closed during handshake'));
    };
    if (sock.readableLength > 0) {
      const buffered = sock.read() as Buffer | null;
      if (buffered) {
        acc = Buffer.concat([acc, buffered]);
        if (acc.length >= count) {
          settled = true;
          const needed = acc.subarray(0, count);
          const extra = acc.subarray(count);
          if (extra.length > 0) sock.unshift(extra);
          resolve(needed);
          return;
        }
      }
    }
    sock.on('data', onData);
    sock.once('error', onErr);
    sock.once('close', onClose);
    sock.resume();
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

function decodeChunkedHttpBody(rawBody: string): string {
  let idx = 0;
  let out = '';
  while (idx < rawBody.length) {
    const lineEnd = rawBody.indexOf('\r\n', idx);
    if (lineEnd === -1) break;
    const sizeHex = rawBody.slice(idx, lineEnd).split(';')[0]?.trim() ?? '';
    const chunkLen = parseInt(sizeHex, 16);
    if (!Number.isFinite(chunkLen) || chunkLen <= 0) break;
    const start = lineEnd + 2;
    out += rawBody.slice(start, start + chunkLen);
    idx = start + chunkLen + 2;
  }
  return out;
}

function normalizeIpinfoRegionState(rawRegion?: string): string | undefined {
  if (!rawRegion || !rawRegion.trim()) return undefined;
  const clean = rawRegion.trim();
  const upper = clean.toUpperCase();
  if (upper === 'NORTH CAROLINA' || upper === 'NC') return 'NC';
  if (upper === 'SOUTH CAROLINA' || upper === 'SC') return 'SC';
  return clean;
}

export async function probeSocks5ExitIdentity(socks: Socks5Endpoint): Promise<{
  ip: string;
  org?: string;
  region?: string;
  ipRegionState?: string;
  observedAsn?: string;
  timezone?: string;
}> {
  const rawTcp = await openSocks5Tunnel(socks, 'ipinfo.io', 443);
  const tlsSock = await new Promise<tls.TLSSocket>((resolve, reject) => {
    const s: tls.TLSSocket = tls.connect(
      {
        socket: rawTcp,
        servername: 'ipinfo.io',
        minVersion: 'TLSv1.2',
        ...(testTlsCaCertPem ? { ca: testTlsCaCertPem } : {}),
      },
      () => resolve(s),
    );
    s.once('error', reject);
    s.setTimeout(SOCKET_TIMEOUT_MS, () => {
      s.destroy(new Error('SOCKS5 ipinfo TLS probe timeout'));
    });
  });

  const rawHttp = await new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    tlsSock.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > 65_536) {
        tlsSock.destroy(new Error('ipinfo response exceeded 64 KiB cap'));
        return;
      }
      chunks.push(chunk);
    });
    tlsSock.once('error', reject);
    tlsSock.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    tlsSock.once('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
    tlsSock.write(
      'GET /json HTTP/1.1\r\nHost: ipinfo.io\r\nUser-Agent: aitown-netguard/1.0\r\nAccept: application/json\r\nConnection: close\r\n\r\n',
      'utf8',
      (err) => {
        if (err) reject(err);
      },
    );
  }).finally(() => {
    tlsSock.destroy();
  });

  const sepIdx = rawHttp.indexOf('\r\n\r\n');
  if (sepIdx === -1) {
    throw new Error('Malformed HTTP response from ipinfo.io over SOCKS5');
  }
  const head = rawHttp.slice(0, sepIdx);
  let body = rawHttp.slice(sepIdx + 4);
  const statusMatch = head.match(/^HTTP\/1\.[01]\s+(\d{3})/i);
  if (!statusMatch || Number(statusMatch[1]) !== 200) {
    throw new Error(`SOCKS5 exit probe HTTP error (${statusMatch?.[1] ?? 'unknown'})`);
  }
  if (/^Transfer-Encoding:\s*chunked/im.test(head)) {
    body = decodeChunkedHttpBody(body);
  }

  let parsed: { ip?: string; org?: string; region?: string; timezone?: string };
  try {
    parsed = JSON.parse(body.trim());
  } catch {
    throw new Error('Failed to parse JSON payload from ipinfo.io over SOCKS5');
  }

  const ip = String(parsed.ip ?? '').trim();
  if (!ip) {
    throw new Error('ipinfo.io SOCKS5 probe returned empty ip');
  }
  const org = typeof parsed.org === 'string' && parsed.org.trim() ? parsed.org.trim() : undefined;
  const asnMatch = org?.match(/^(AS\d+)\b/i);
  const observedAsn = asnMatch ? asnMatch[1].toUpperCase() : undefined;
  const region =
    typeof parsed.region === 'string' && parsed.region.trim() ? parsed.region.trim() : undefined;
  const ipRegionState = normalizeIpinfoRegionState(region);
  const timezone =
    typeof parsed.timezone === 'string' && parsed.timezone.trim()
      ? parsed.timezone.trim()
      : undefined;

  return {
    ip,
    org,
    region,
    ipRegionState,
    observedAsn,
    timezone,
  };
}

function extractSealedOrigin(gmail: any): SealedGmailOrigin | null {
  if (
    !gmail ||
    gmail.signupState !== 'sealed' ||
    !gmail.signupStickyCidr ||
    !gmail.signupDeviceId
  ) {
    return null;
  }
  return {
    signupDeviceId: String(gmail.signupDeviceId),
    signupHomeLat: Number(gmail.signupHomeLat),
    signupHomeLng: Number(gmail.signupHomeLng),
    signupHomeAddress: String(gmail.signupHomeAddress ?? ''),
    signupHubSlug: String(gmail.signupHubSlug ?? ''),
    signupCity: String(gmail.signupCity ?? ''),
    signupRegionState: String(gmail.signupRegionState ?? 'NC'),
    signupTimezone: String(gmail.signupTimezone ?? 'America/New_York'),
    signupExitIp: String(gmail.signupExitIp ?? ''),
    signupStickyCidr: String(gmail.signupStickyCidr),
    signupAsn: typeof gmail.signupAsn === 'string' ? gmail.signupAsn : undefined,
  };
}

export function assertCharacterSessionUnlocked(context: any): string | undefined {
  const dev = context?.device;
  const seal = extractSealedOrigin(context?.gmail);
  const rawProxy = dev?.proxyEndpoint || context?.gmail?.proxyEndpoint || undefined;
  const proxyUrl = typeof rawProxy === 'string' && rawProxy.trim() ? rawProxy.trim() : undefined;
  if (proxyUrl && !parseSocks5Endpoint(proxyUrl)) {
    throw new Error(
      'Refusing direct TLS egress (P8): proxyEndpoint must be a valid socks5://host:port URL',
    );
  }
  if (seal) {
    if (!dev || dev.deviceId !== seal.signupDeviceId) {
      throw new Error(
        `Immutable Origin Seal (L3): Gmail permanently bound to ${seal.signupDeviceId}, refused access from ${dev?.deviceId ?? 'missing-device'}`,
      );
    }
    if (!proxyUrl) {
      throw new Error(
        `Immutable Origin Seal (P8): sealed Gmail ${context.gmail.email} requires socks5:// egress bound to ${seal.signupStickyCidr}`,
      );
    }
  }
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
  }
  if (!proxyUrl && process.env.ALLOW_UNVERIFIED_GMAIL_EGRESS !== '1') {
    const targetLabel = dev?.deviceId ?? context?.resident?.name ?? 'resident';
    throw new Error(
      `Refusing unproxied server-side Gmail egress (P8): configure a socks5://host:port proxyEndpoint for ${targetLabel}`,
    );
  }
  return proxyUrl;
}

async function verifyCharacterSocks5Egress(
  ctx: ActionCtx,
  context: any,
): Promise<{ proxyEndpoint?: string; maskedExitIp?: string }> {
  const proxyEndpoint = assertCharacterSessionUnlocked(context);
  const dev = context?.device;
  const seal = extractSealedOrigin(context?.gmail);
  const probeLat = Number(context?.liveFix?.lat ?? dev?.geoLock?.homeLat ?? seal?.signupHomeLat);
  const probeLng = Number(context?.liveFix?.lng ?? dev?.geoLock?.homeLng ?? seal?.signupHomeLng);

  if (!proxyEndpoint || process.env.SKIP_SOCKS5_EXIT_PROBE === '1') {
    if (seal) {
      if (!dev || !(dev.lastObservedIp || dev.pinnedExitIp)) {
        throw new Error(
          `Immutable Origin Seal: cannot bypass SOCKS5 exit probe for ${seal.signupDeviceId} without a verified exit IP`,
        );
      }
      const offlineOrigin = evaluateGmailOriginAccessGuard(seal, {
        deviceId: dev.deviceId,
        observedIp: String(dev.lastObservedIp ?? dev.pinnedExitIp),
        observedAsn: dev.expectedAsn,
        ipRegionState: dev.geoLock?.state,
        timezone: dev.timezone ?? 'America/New_York',
        lat: probeLat,
        lng: probeLng,
      });
      if (!offlineOrigin.allowed) {
        throw new Error(
          `Immutable Origin Seal blocked Gmail session (${offlineOrigin.status}): ${offlineOrigin.reason}`,
        );
      }
    }
    return {
      proxyEndpoint,
      maskedExitIp: maskIpAddress(dev?.pinnedExitIp ?? dev?.lastObservedIp),
    };
  }

  const socks = parseSocks5Endpoint(proxyEndpoint);
  if (!socks) {
    throw new Error('proxyEndpoint must be a valid socks5://host:port URL');
  }

  if (dev) {
    const cacheKey = `${dev.deviceId}|${proxyEndpoint}`;
    const now = Date.now();
    const cached = socks5ExitProbeCache.get(cacheKey);
    const guardDevice = {
      deviceId: dev.deviceId as string,
      pinnedExitIp: dev.pinnedExitIp as string | undefined,
      stickyIpCidr: dev.stickyIpCidr as string | undefined,
      expectedAsn: dev.expectedAsn as string | undefined,
      timezone: (dev.timezone as string | undefined) ?? 'America/New_York',
      geoLock: dev.geoLock,
    };

    if (cached && now - cached.verifiedAt < SOCKS5_PROBE_CACHE_TTL_MS) {
      const recheck = evaluateDeviceSessionGuard(guardDevice, {
        deviceId: dev.deviceId,
        observedIp: cached.ip,
        observedAsn: cached.observedAsn,
        lat: probeLat,
        lng: probeLng,
        ipRegionState: cached.ipRegionState,
        timezone: cached.timezone,
      });
      const originRecheck = seal
        ? evaluateGmailOriginAccessGuard(seal, {
            deviceId: dev.deviceId,
            observedIp: cached.ip,
            observedAsn: cached.observedAsn,
            ipRegionState: cached.ipRegionState,
            timezone: cached.timezone,
            lat: probeLat,
            lng: probeLng,
          })
        : { allowed: true };
      if (recheck.allowed && originRecheck.allowed) {
        return {
          proxyEndpoint,
          maskedExitIp: maskIpAddress(cached.ip),
        };
      }
      socks5ExitProbeCache.delete(cacheKey);
    }

    const probe = await probeSocks5ExitIdentity(socks);
    const verdict = evaluateDeviceSessionGuard(guardDevice, {
      deviceId: dev.deviceId,
      observedIp: probe.ip,
      observedAsn: probe.observedAsn,
      lat: probeLat,
      lng: probeLng,
      ipRegionState: probe.ipRegionState,
      timezone: probe.timezone,
    });
    const originVerdict = seal
      ? evaluateGmailOriginAccessGuard(seal, {
          deviceId: dev.deviceId,
          observedIp: probe.ip,
          observedAsn: probe.observedAsn,
          ipRegionState: probe.ipRegionState,
          timezone: probe.timezone,
          lat: probeLat,
          lng: probeLng,
        })
      : null;

    await ctx.runMutation(internal.geo.androidDevices.recordDeviceSessionHeartbeatInternal, {
      hubSlug: context.resident.hubSlug,
      idx: context.resident.idx,
      channelNumber: context.resident.channelNumber,
      deviceId: dev.deviceId,
      observedIp: probe.ip,
      observedAsn: probe.observedAsn,
      lat: probeLat,
      lng: probeLng,
      ipRegionState: probe.ipRegionState,
      timezone: probe.timezone,
      actor: 'socks5-exit-probe',
    });

    if (!verdict.allowed) {
      socks5ExitProbeCache.delete(cacheKey);
      throw new Error(`SOCKS5 exit guard refused Gmail session (${verdict.status}): ${verdict.reason}`);
    }
    if (originVerdict && !originVerdict.allowed) {
      socks5ExitProbeCache.delete(cacheKey);
      throw new Error(
        `SOCKS5 exit guard refused Gmail session (${originVerdict.status}): ${originVerdict.reason}`,
      );
    }

    socks5ExitProbeCache.set(cacheKey, {
      verifiedAt: now,
      ip: probe.ip,
      observedAsn: probe.observedAsn,
      ipRegionState: probe.ipRegionState,
      timezone: probe.timezone,
    });
    return {
      proxyEndpoint,
      maskedExitIp: maskIpAddress(probe.ip),
    };
  }

  const probe = await probeSocks5ExitIdentity(socks);
  if (!isPublicAssignableIpv4(probe.ip) || isDatacenterAsn(probe.observedAsn)) {
    throw new Error(
      `SOCKS5 exit guard refused non-residential or bogon exit (${maskIpAddress(probe.ip) ?? 'invalid'} ${probe.observedAsn ?? ''})`.trim(),
    );
  }
  if (probe.ipRegionState && probe.ipRegionState !== 'NC' && probe.ipRegionState !== 'SC') {
    throw new Error(
      `SOCKS5 exit guard refused non-Carolinas region (${probe.ipRegionState})`,
    );
  }
  return {
    proxyEndpoint,
    maskedExitIp: maskIpAddress(probe.ip),
  };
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
        {
          ctx,
          channelNumber: context.resident?.channelNumber ?? args.channelNumber,
          operation: 'email_draft',
        },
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

    const { proxyEndpoint } = await verifyCharacterSocks5Egress(ctx, context);
    const secretAuth = await resolveGmailAuth(context.gmail, proxyEndpoint);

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
  const { proxyEndpoint } = await verifyCharacterSocks5Egress(ctx, context);
  const secretAuth = await resolveGmailAuth(context.gmail, proxyEndpoint);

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
          {
            ctx,
            channelNumber: resident?.channelNumber ?? inbound?.channelNumber,
            operation: 'inbound_reply_draft',
          },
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
      await runDispatchApprovedGmailById(ctx, record._id);
    }

    return { drafted: true, commId: record._id, status: record.status };
  },
});

export async function runDispatchApprovedGmailById(ctx: ActionCtx, commId: string) {
  const claim: any = await ctx.runMutation(
    internal.geo.realComms.claimApprovedGmailForSendInternal,
    { commId },
  );
  if (!claim.claimed) {
    return {
      skipped: true,
      status: claim.status,
      comm: claim.comm,
    };
  }
  const context: any = await ctx.runQuery(
    internal.geo.realComms.getCharacterCommsContextInternal,
    { hubSlug: claim.hubSlug, idx: claim.idx },
  );

  const fromClaimAitown = isAitownEmailAddress(claim.fromAddress);
  const inboundAitown = isAitownEmailAddress(claim.inboundToAddress);
  const residentAitownMailbox = resolveResidentAitownMailbox(
    context.resident,
    claim.channelNumber,
  );
  const shouldRouteViaStalwart =
    fromClaimAitown ||
    inboundAitown ||
    (!context.gmail && Boolean(residentAitownMailbox));

  if (shouldRouteViaStalwart) {
    const fromAddress = fromClaimAitown
      ? String(claim.fromAddress).trim().toLowerCase()
      : inboundAitown
        ? String(claim.inboundToAddress).trim().toLowerCase()
        : residentAitownMailbox!;
    const enq: any = await ctx.runMutation(
      (internal.geo as any).stalwartOutbox.enqueueStalwartReplyFromCommInternal,
      {
        commId,
        channelNumber: claim.channelNumber ?? context.resident.channelNumber,
        toAddress: claim.peerAddress,
        subject: claim.subject || `Re: Note from ${context.resident.name}`,
        body: claim.body,
        fromAddress,
        replyToCommId: claim.replyToCommId ?? commId,
        inReplyTo: claim.inReplyTo,
        references: claim.references,
      },
    );
    if (!enq?.ok) {
      const errMsg = enq?.error || 'Failed to enqueue @aitown.tv reply into stalwartOutbox';
      await ctx.runMutation(internal.geo.realComms.finalizeApprovedGmailSendInternal, {
        commId,
        status: 'failed',
        fromEmail: fromAddress,
        error: String(errMsg).slice(0, 280),
      });
      throw new Error(errMsg);
    }
    return {
      ...enq,
      _id: commId,
      via: 'stalwart',
    };
  }

  if (!context.gmail) {
    const missingMsg = `No active Gmail connected to ${claim.characterName}`;
    await ctx.runMutation(internal.geo.realComms.finalizeApprovedGmailSendInternal, {
      commId,
      status: 'failed',
      error: missingMsg.slice(0, 280),
    });
    throw new Error(missingMsg);
  }
  try {
    const { proxyEndpoint } = await verifyCharacterSocks5Egress(ctx, context);
    const secretAuth = await resolveGmailAuth(context.gmail, proxyEndpoint);
    const sent = await sendViaSmtps({
      fromName: context.resident.name,
      fromEmail: context.gmail.email,
      toEmail: claim.peerAddress,
      subject: claim.subject || `Re: Note from ${context.resident.name}`,
      body: claim.body,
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

export const dispatchApprovedGmailById = internalAction({
  args: { commId: v.string() },
  handler: async (ctx, args): Promise<any> => {
    return runDispatchApprovedGmailById(ctx, args.commId);
  },
});

async function verifyLiveImapAndSmtp(opts: {
  email: string;
  secretAuth: { kind: 'plain'; secret: string } | { kind: 'xoauth2'; accessToken: string };
  proxyEndpoint?: string;
}): Promise<{ unseenCount: number }> {
  const imapHost = process.env.GMAIL_IMAP_HOST || DEFAULT_IMAP_HOST;
  const imapPort = Number(process.env.GMAIL_IMAP_PORT || DEFAULT_IMAP_PORT);
  const smtpHost = process.env.GMAIL_SMTP_HOST || DEFAULT_SMTP_HOST;
  const smtpPort = Number(process.env.GMAIL_SMTP_PORT || DEFAULT_SMTP_PORT);

  let unseenCount = 0;
  const imapSession = await TlsLineSession.connect(imapHost, imapPort, opts.proxyEndpoint);
  try {
    const greeting = await imapSession.readLine();
    if (!greeting.startsWith('* OK')) {
      throw new Error('IMAP server did not return * OK greeting');
    }
    if (opts.secretAuth.kind === 'xoauth2') {
      await imapSession.writeLine(
        `A001 AUTHENTICATE XOAUTH2 ${buildXoauth2Payload(opts.email, opts.secretAuth.accessToken)}`,
      );
    } else {
      await imapSession.writeLine(
        `A001 LOGIN ${quoteImapString(opts.email)} ${quoteImapString(opts.secretAuth.secret)}`,
      );
    }
    const authRes = await imapSession.readUntilImapTag('A001');
    if (authRes.status !== 'OK') {
      throw new Error('Gmail IMAP authentication failed');
    }
    await imapSession.writeLine('A002 SELECT INBOX');
    const selRes = await imapSession.readUntilImapTag('A002');
    if (selRes.status !== 'OK') {
      throw new Error('Gmail IMAP SELECT INBOX failed');
    }
    await imapSession.writeLine('A003 UID SEARCH UNSEEN');
    const searchRes = await imapSession.readUntilImapTag('A003');
    if (searchRes.status === 'OK') {
      const searchLine = searchRes.raw.match(/^\*\s+SEARCH(?:\s+([0-9\s]+))?$/m);
      const uids = searchLine?.[1]
        ? searchLine[1]
            .trim()
            .split(/\s+/)
            .filter((u) => /^\d+$/.test(u))
        : [];
      unseenCount = uids.length;
    }
    await imapSession.writeLine('A004 LOGOUT').catch(() => undefined);
  } finally {
    imapSession.close();
  }

  const smtpSession = await TlsLineSession.connect(smtpHost, smtpPort, opts.proxyEndpoint);
  try {
    const smtpGreet = await smtpSession.readSmtpResponse();
    if (smtpGreet.code !== 220) {
      throw new Error(`Gmail SMTP greeting rejected (${smtpGreet.code})`);
    }
    await smtpSession.writeLine('EHLO aitown.tv');
    const ehlo = await smtpSession.readSmtpResponse();
    if (ehlo.code !== 250) {
      throw new Error(`Gmail SMTP EHLO failed (${ehlo.code})`);
    }
    if (opts.secretAuth.kind === 'xoauth2') {
      await smtpSession.writeLine(
        `AUTH XOAUTH2 ${buildXoauth2Payload(opts.email, opts.secretAuth.accessToken)}`,
      );
    } else {
      const plain = Buffer.from(`\x00${opts.email}\x00${opts.secretAuth.secret}`, 'utf8').toString(
        'base64',
      );
      await smtpSession.writeLine(`AUTH PLAIN ${plain}`);
    }
    const smtpAuth = await smtpSession.readSmtpResponse();
    if (smtpAuth.code !== 235) {
      throw new Error(`Gmail SMTP authentication failed (${smtpAuth.code})`);
    }
    await smtpSession.writeLine('QUIT').catch(() => undefined);
  } finally {
    smtpSession.close();
  }

  return { unseenCount };
}

export const testGmailConnection = action({
  args: {
    token: v.string(),
    channelNumber: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    includeSecrets: v.optional(v.boolean()),
  },
  handler: async (
    ctx,
    args,
  ): Promise<{
    ok: boolean;
    email: string;
    unseenCount: number;
    latencyMs: number;
    verificationState: string;
    maskedExitIp: string | undefined;
    totp: { code: string; periodSeconds: number; remainingSeconds: number } | null;
  }> => {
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

    const startedAt = Date.now();
    const totp =
      args.includeSecrets && context.gmail.totpSecret
        ? generateTotpCode(context.gmail.totpSecret)
        : null;
    const { proxyEndpoint, maskedExitIp } = await verifyCharacterSocks5Egress(ctx, context);

    try {
      const secretAuth = await resolveGmailAuth(context.gmail, proxyEndpoint);
      const { unseenCount } = await verifyLiveImapAndSmtp({
        email: context.gmail.email,
        secretAuth,
        proxyEndpoint,
      });

      const latencyMs = Math.max(1, Date.now() - startedAt);
      await ctx.runMutation(internal.geo.realComms.recordLiveGmailVerificationInternal, {
        gmailId: context.gmail._id,
        hubSlug: context.resident.hubSlug,
        idx: context.resident.idx,
        channelNumber: context.resident.channelNumber,
        characterName: context.resident.name,
        email: context.gmail.email,
        verificationState: 'live_verified',
        maskedExitIp,
      });

      return {
        ok: true,
        email: context.gmail.email,
        unseenCount,
        latencyMs,
        verificationState: 'live_verified',
        maskedExitIp,
        totp,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await ctx.runMutation(internal.geo.realComms.recordLiveGmailVerificationInternal, {
        gmailId: context.gmail._id,
        hubSlug: context.resident.hubSlug,
        idx: context.resident.idx,
        channelNumber: context.resident.channelNumber,
        characterName: context.resident.name,
        email: context.gmail.email,
        verificationState: 'live_auth_failed',
        maskedExitIp,
        error: msg.slice(0, 240),
      });
      throw new Error(msg);
    }
  },
});

async function resolveVerifiedSignupOriginProbe(
  resolvedProxy: string | undefined,
  args: {
    observedIp?: string;
    observedAsn?: string;
    ipRegionState?: string;
    timezone?: string;
  },
  characterName: string,
): Promise<{
  observedIp: string;
  observedAsn?: string;
  ipRegionState?: string;
  timezone?: string;
  probedViaSocks5: boolean;
}> {
  if (resolvedProxy) {
    const socks = parseSocks5Endpoint(resolvedProxy);
    if (!socks) {
      throw new Error('proxyEndpoint must be a valid socks5://host:port URL');
    }
    const probe = await probeSocks5ExitIdentity(socks);
    return {
      observedIp: probe.ip,
      observedAsn: probe.observedAsn,
      ipRegionState: probe.ipRegionState,
      timezone: probe.timezone,
      probedViaSocks5: true,
    };
  }

  const observedIp = args.observedIp?.trim() || '';
  if (!observedIp) {
    throw new Error(
      `Provide a socks5://host:port proxyEndpoint or live modem exit probe (observedIp + ipRegionState) for ${characterName}'s home Gmail origin`,
    );
  }
  return {
    observedIp,
    observedAsn: args.observedAsn?.trim() || undefined,
    ipRegionState: args.ipRegionState?.trim() || undefined,
    timezone: args.timezone?.trim() || undefined,
    probedViaSocks5: false,
  };
}

export const prepareCharacterGmailSignup = action({
  args: {
    token: v.string(),
    channelNumber: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    proxyEndpoint: v.optional(v.string()),
    observedIp: v.optional(v.string()),
    observedAsn: v.optional(v.string()),
    ipRegionState: v.optional(v.string()),
    timezone: v.optional(v.string()),
    lat: v.optional(v.number()),
    lng: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<any> => {
    requireAdminToken(args.token);
    const gmailSignupInternal = (internal.geo as any).gmailSignup;
    const plan: any = await ctx.runQuery(gmailSignupInternal.getGmailSignupContextInternal, {
      channelNumber: args.channelNumber,
      hubSlug: args.hubSlug,
      idx: args.idx,
    });

    const resolvedProxy =
      args.proxyEndpoint?.trim() ||
      plan.prepared?.proxyEndpoint ||
      plan.deviceLock?.proxyEndpoint ||
      undefined;

    const originProbe = await resolveVerifiedSignupOriginProbe(
      resolvedProxy,
      args,
      plan.characterName,
    );

    return ctx.runMutation(gmailSignupInternal.prepareHomeGmailSignupInternal, {
      channelNumber: args.channelNumber,
      hubSlug: args.hubSlug,
      idx: args.idx,
      proxyEndpoint: resolvedProxy,
      observedIp: originProbe.observedIp,
      observedAsn: originProbe.observedAsn,
      ipRegionState: originProbe.ipRegionState,
      timezone: originProbe.timezone,
      lat: args.lat,
      lng: args.lng,
      actor: 'admin-node-preflight',
    });
  },
});

export const completeCharacterGmailSignup = action({
  args: {
    token: v.string(),
    channelNumber: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    email: v.string(),
    password: v.optional(v.string()),
    appPassword: v.optional(v.string()),
    totpSecret: v.optional(v.string()),
    recoveryEmail: v.optional(v.string()),
    recoveryPhone: v.optional(v.string()),
    oauthRefreshToken: v.optional(v.string()),
    proxyEndpoint: v.optional(v.string()),
    observedIp: v.optional(v.string()),
    observedAsn: v.optional(v.string()),
    ipRegionState: v.optional(v.string()),
    timezone: v.optional(v.string()),
    lat: v.optional(v.number()),
    lng: v.optional(v.number()),
    notes: v.optional(v.string()),
    verifyLive: v.optional(v.boolean()),
  },
  handler: async (ctx, args): Promise<any> => {
    requireAdminToken(args.token);
    const gmailSignupInternal = (internal.geo as any).gmailSignup;
    const plan: any = await ctx.runQuery(gmailSignupInternal.getGmailSignupContextInternal, {
      channelNumber: args.channelNumber,
      hubSlug: args.hubSlug,
      idx: args.idx,
    });

    if (!plan.prepared) {
      throw new Error(
        `Prepare & lock ${plan.characterName}'s home origin first before sealing a newly signed-up Gmail account`,
      );
    }

    const resolvedProxy =
      args.proxyEndpoint?.trim() ||
      plan.prepared.proxyEndpoint ||
      plan.deviceLock?.proxyEndpoint ||
      undefined;

    const originProbe = await resolveVerifiedSignupOriginProbe(
      resolvedProxy,
      args,
      plan.characterName,
    );

    const normalizedEmail = normalizeGmailAddress(args.email).email;
    const cleanAppPassword = args.appPassword
      ? args.appPassword.replace(/\s+/g, '').trim()
      : undefined;

    const sealed: any = await ctx.runMutation(gmailSignupInternal.sealHomeGmailSignupInternal, {
      channelNumber: args.channelNumber,
      hubSlug: args.hubSlug,
      idx: args.idx,
      email: normalizedEmail,
      password: args.password,
      appPassword: args.appPassword,
      totpSecret: args.totpSecret,
      recoveryEmail: args.recoveryEmail,
      recoveryPhone: args.recoveryPhone,
      oauthRefreshToken: args.oauthRefreshToken,
      proxyEndpoint: resolvedProxy,
      observedIp: originProbe.observedIp,
      observedAsn: originProbe.observedAsn,
      ipRegionState: originProbe.ipRegionState,
      timezone: originProbe.timezone,
      lat: args.lat,
      lng: args.lng,
      notes: args.notes,
      actor: 'admin-node-seal',
    });

    // Warm SOCKS5 probe cache ONLY when verified via a live SOCKS5 ipinfo TLS probe
    if (originProbe.probedViaSocks5 && resolvedProxy && sealed?.gmail?.signupDeviceId) {
      socks5ExitProbeCache.set(`${sealed.gmail.signupDeviceId}|${resolvedProxy}`, {
        verifiedAt: Date.now(),
        ip: originProbe.observedIp,
        observedAsn: originProbe.observedAsn,
        ipRegionState: originProbe.ipRegionState,
        timezone: originProbe.timezone,
      });
    }

    let liveVerification:
      | {
          ok: boolean;
          verificationState: string;
          unseenCount?: number;
          latencyMs?: number;
          maskedExitIp?: string;
          error?: string;
        }
      | null = null;

    const hasLiveAuth = Boolean(cleanAppPassword || args.oauthRefreshToken);
    if (args.verifyLive !== false && resolvedProxy && hasLiveAuth) {
      const startedAt = Date.now();
      const maskedExitIp = maskIpAddress(originProbe.observedIp);
      try {
        const secretAuth = await resolveGmailAuth(
          {
            email: normalizedEmail,
            appPassword: cleanAppPassword,
            oauthRefreshToken: args.oauthRefreshToken,
          },
          resolvedProxy,
        );
        const { unseenCount } = await verifyLiveImapAndSmtp({
          email: normalizedEmail,
          secretAuth,
          proxyEndpoint: resolvedProxy,
        });
        const latencyMs = Math.max(1, Date.now() - startedAt);
        await ctx.runMutation(internal.geo.realComms.recordLiveGmailVerificationInternal, {
          gmailId: sealed.gmail._id,
          hubSlug: plan.profile.hubSlug,
          idx: sealed.gmail.idx,
          channelNumber: sealed.channelNumber,
          characterName: sealed.characterName,
          email: normalizedEmail,
          verificationState: 'live_verified',
          maskedExitIp,
        });
        liveVerification = {
          ok: true,
          verificationState: 'live_verified',
          unseenCount,
          latencyMs,
          maskedExitIp,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await ctx.runMutation(internal.geo.realComms.recordLiveGmailVerificationInternal, {
          gmailId: sealed.gmail._id,
          hubSlug: plan.profile.hubSlug,
          idx: sealed.gmail.idx,
          channelNumber: sealed.channelNumber,
          characterName: sealed.characterName,
          email: normalizedEmail,
          verificationState: 'live_auth_failed',
          maskedExitIp,
          error: msg.slice(0, 240),
        });
        liveVerification = {
          ok: false,
          verificationState: 'live_auth_failed',
          maskedExitIp,
          error: msg.slice(0, 240),
        };
      }
    }

    return {
      ...sealed,
      liveVerification,
    };
  },
});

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
    const sentComm = await runDispatchApprovedGmailById(ctx, approved._id);
    return { channel: 'gmail', status: sentComm?.status ?? 'sent', comm: sentComm };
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
        if (isQuarantineTriggerError(msg)) {
          await ctx.runMutation(
            (internal.geo as any).operatorAlerts.quarantineCharacterGmailInternal,
            {
              gmailId: item.gmailId,
              hubSlug: item.hubSlug,
              idx: item.idx,
              reason: msg.slice(0, 240),
            },
          );
        }
      }
    }
    return { polled, ingestedTotal };
  },
});
