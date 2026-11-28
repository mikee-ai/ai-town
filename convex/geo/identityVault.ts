/**
 * Pure domain validation, normalization, masking, RFC 6238 TOTP generation,
 * constant-time auth comparison, and audit log redaction for AI Town's
 * character eSIM & Gmail identity vault.
 *
 * Zero Node-only imports so every helper runs deterministically inside Convex's
 * V8 isolate runtime, HTTP actions, browser UI, and Jest.
 */

export const ESIM_STATUSES = [
  'unassigned',
  'provisioned',
  'active',
  'suspended',
  'recycled',
  'retired',
] as const;
export type EsimStatus = (typeof ESIM_STATUSES)[number];

export const GMAIL_WARMUP_STATUSES = [
  'unassigned',
  'warming',
  'active',
  'challenged',
  'suspended',
  'retired',
] as const;
export type GmailWarmupStatus = (typeof GMAIL_WARMUP_STATUSES)[number];

const TOLL_FREE_AREA_CODES = new Set([
  '800',
  '833',
  '844',
  '855',
  '866',
  '877',
  '888',
]);

const NON_GEOGRAPHIC_OR_PREMIUM_NPAS = new Set([
  '500',
  '521',
  '522',
  '523',
  '524',
  '525',
  '526',
  '527',
  '528',
  '529',
  '533',
  '544',
  '566',
  '577',
  '588',
  '710',
  '900',
]);

const BANNED_VOIP_CARRIER_PATTERNS = [
  /\bgoogle\s*voice\b/i,
  /\btwilio\b/i,
  /\bbandwidth\b/i,
  /\btextnow\b/i,
  /\btextfree\b/i,
  /\bvonage\b/i,
  /\bnexmo\b/i,
  /\bplivo\b/i,
  /\btelnyx\b/i,
  /\bsignalwire\b/i,
  /\bopenphone\b/i,
  /\bgrasshopper\b/i,
  /\bringcentral\b/i,
  /\bdingtone\b/i,
  /\bhushed\b/i,
  /\bskype\b/i,
  /\bvoip\b/i,
];

const HOSTNAME_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const EMAIL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** Validate a real NANP mobile number and return canonical `+1XXXXXXXXXX`. */
export function normalizeNanpPhone(raw: string): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('Phone number is required');
  }
  let digits = raw.replace(/\D+/g, '');
  if (digits.length === 11 && digits.startsWith('1')) {
    digits = digits.slice(1);
  }
  if (digits.length !== 10) {
    throw new Error(`"${raw}" is not a valid 10-digit NANP mobile number (+1XXXXXXXXXX)`);
  }
  const area = digits.slice(0, 3);
  const exchange = digits.slice(3, 6);
  const line = digits.slice(6, 10);
  if (area[0] === '0' || area[0] === '1') {
    throw new Error(`Invalid NANP area code ${area}: cannot start with 0 or 1`);
  }
  if (exchange[0] === '0' || exchange[0] === '1') {
    throw new Error(`Invalid NANP exchange ${exchange}: cannot start with 0 or 1`);
  }
  if (exchange.slice(1) === '11') {
    throw new Error(`Exchange ${exchange} is an N11 service code, not a mobile line`);
  }
  if (TOLL_FREE_AREA_CODES.has(area) || NON_GEOGRAPHIC_OR_PREMIUM_NPAS.has(area)) {
    throw new Error(
      `Area code ${area} is toll-free, non-geographic VOIP, or premium-rate; real eSIMs require a geographic mobile number`,
    );
  }
  const lineNum = Number(line);
  if (exchange === '555' && lineNum >= 100 && lineNum <= 199) {
    throw new Error('555-01xx numbers are reserved for fiction, not a real eSIM');
  }
  if (lineNum === 0) {
    throw new Error('Line number 0000 is not assignable');
  }
  return `+1${digits}`;
}

/** Validate carrier name and refuse VOIP/virtual providers (Prohibition P11). */
export function validateCarrier(raw: string): string {
  const cleaned = (raw ?? '').trim().slice(0, 80);
  if (!cleaned) {
    throw new Error('eSIM carrier name is required');
  }
  for (const pattern of BANNED_VOIP_CARRIER_PATTERNS) {
    if (pattern.test(cleaned)) {
      throw new Error(`Carrier "${cleaned}" is a VOIP/virtual provider; only real MNO/MVNO eSIMs are permitted`);
    }
  }
  return cleaned;
}

/** Validate optional ITU-T E.118 telecom ICCID (`89...`, 18-22 digits). */
export function normalizeIccid(raw?: string | null): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const digits = trimmed.replace(/[\s-]+/g, '');
  if (!/^\d+$/.test(digits)) {
    throw new Error('ICCID must contain digits only');
  }
  if (!digits.startsWith('89')) {
    throw new Error('ICCID must start with telecom issuer prefix 89');
  }
  if (digits.length < 18 || digits.length > 22) {
    throw new Error('ICCID must be between 18 and 22 digits');
  }
  return digits;
}

/** Validate optional 32-digit eUICC EID. */
export function normalizeEid(raw?: string | null): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const cleaned = raw.trim().replace(/[\s-]+/g, '');
  if (!cleaned) return undefined;
  if (!/^\d{32}$/.test(cleaned)) {
    throw new Error('EID must be a 32-digit eUICC identifier');
  }
  return cleaned;
}

export interface ParsedLpa {
  lpaUri?: string;
  smdpAddress?: string;
  matchingId?: string;
}

/**
 * Parse a GSMA `LPA:1$<smdpAddress>$<matchingId>[$<oid>]` activation string or
 * build one from `smdpAddress` + `matchingId`.
 */
export function parseOrBuildLpa(input: {
  lpaUri?: string | null;
  smdpAddress?: string | null;
  matchingId?: string | null;
}): ParsedLpa {
  const rawLpa = input.lpaUri?.trim() || '';
  const rawSmdp = input.smdpAddress?.trim() || '';
  const rawMatch = input.matchingId?.trim() || '';

  if (rawLpa) {
    if (!rawLpa.startsWith('LPA:1$')) {
      throw new Error('eSIM activation URI must start with "LPA:1$" (format: LPA:1$<smdp>$<matchingId>)');
    }
    const parts = rawLpa.slice('LPA:1$'.length).split('$');
    if (parts.length < 2 || !parts[0] || !parts[1]) {
      throw new Error('Malformed LPA:1$ URI: expected LPA:1$<smdpAddress>$<matchingId>');
    }
    const smdpAddress = parts[0].trim().toLowerCase();
    const matchingId = parts[1].trim();
    if (!HOSTNAME_RE.test(smdpAddress)) {
      throw new Error(`Invalid SM-DP+ hostname "${smdpAddress}"`);
    }
    if (/\s/.test(matchingId) || matchingId.length > 128) {
      throw new Error('Invalid LPA matchingId');
    }
    const oid = parts[2]?.trim();
    const canonicalLpa = oid
      ? `LPA:1$${smdpAddress}$${matchingId}$${oid}`
      : `LPA:1$${smdpAddress}$${matchingId}`;
    return {
      lpaUri: canonicalLpa,
      smdpAddress,
      matchingId,
    };
  }

  if (!rawSmdp && !rawMatch) {
    return {};
  }
  if (!rawSmdp || !rawMatch) {
    throw new Error('Both SM-DP+ address and matching ID are required when provisioning LPA details');
  }
  const smdpAddress = rawSmdp.toLowerCase();
  if (!HOSTNAME_RE.test(smdpAddress)) {
    throw new Error(`Invalid SM-DP+ hostname "${rawSmdp}"`);
  }
  if (/\s/.test(rawMatch) || rawMatch.length > 128) {
    throw new Error('Invalid LPA matchingId');
  }
  return {
    lpaUri: `LPA:1$${smdpAddress}$${rawMatch}`,
    smdpAddress,
    matchingId: rawMatch,
  };
}

export interface NormalizedGmail {
  email: string;
  inboxKey: string;
  isConsumerGmail: boolean;
}

/** Normalize a Gmail or Google Workspace address and compute its canonical inbox key. */
export function normalizeGmailAddress(raw: string): NormalizedGmail {
  const email = (raw ?? '').trim().toLowerCase();
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
    throw new Error(`Invalid email address "${raw}"`);
  }
  const atIdx = email.lastIndexOf('@');
  const local = email.slice(0, atIdx);
  const domain = email.slice(atIdx + 1);
  if (!local || local.startsWith('.') || local.endsWith('.') || local.includes('..')) {
    throw new Error(`Invalid email local-part in "${raw}"`);
  }
  const isConsumerGmail = domain === 'gmail.com' || domain === 'googlemail.com';
  if (isConsumerGmail) {
    const baseLocal = local.split('+')[0].replace(/\./g, '');
    if (!baseLocal) {
      throw new Error(`Invalid Gmail username in "${raw}"`);
    }
    return {
      email,
      inboxKey: `${baseLocal}@gmail.com`,
      isConsumerGmail: true,
    };
  }
  return {
    email,
    inboxKey: email,
    isConsumerGmail: false,
  };
}

/** Normalize an optional 16-character Google App Password. */
export function normalizeAppPassword(raw?: string | null): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const compact = raw.replace(/\s+/g, '');
  if (!compact) return undefined;
  if (compact.length < 8 || compact.length > 64) {
    throw new Error('App password must be between 8 and 64 characters');
  }
  return compact;
}

/** Validate and normalize an optional Base32 TOTP secret (`A-Z2-7`, min 16 chars). */
export function normalizeTotpSecret(raw?: string | null): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const cleaned = raw.replace(/[\s-]+/g, '').replace(/=+$/, '').toUpperCase();
  if (!cleaned) return undefined;
  if (!/^[A-Z2-7]+$/.test(cleaned)) {
    throw new Error('TOTP secret must be valid Base32 (characters A-Z and 2-7)');
  }
  if (cleaned.length < 16 || cleaned.length > 128) {
    throw new Error('TOTP secret must be at least 16 Base32 characters');
  }
  return cleaned;
}

function decodeBase32(secret: string): Uint8Array {
  const bytes: number[] = [];
  let buffer = 0;
  let bitsLeft = 0;
  for (let i = 0; i < secret.length; i++) {
    const val = BASE32_ALPHABET.indexOf(secret[i]);
    if (val === -1) throw new Error('Invalid Base32 character in TOTP secret');
    buffer = (buffer << 5) | val;
    bitsLeft += 5;
    if (bitsLeft >= 8) {
      bitsLeft -= 8;
      bytes.push((buffer >>> bitsLeft) & 0xff);
    }
  }
  return new Uint8Array(bytes);
}

/** Pure synchronous SHA-1 (FIPS 180-4) for RFC 6238 HMAC-SHA1 inside Convex V8 isolates. */
function sha1(message: Uint8Array): Uint8Array {
  const ml = message.length;
  const bitLen = ml * 8;
  const padLen = ((56 - ((ml + 1) % 64)) + 64) % 64;
  const totalLen = ml + 1 + padLen + 8;
  const buf = new Uint8Array(totalLen);
  buf.set(message, 0);
  buf[ml] = 0x80;
  const highBits = Math.floor(bitLen / 0x100000000);
  const lowBits = bitLen >>> 0;
  const view = new DataView(buf.buffer);
  view.setUint32(totalLen - 8, highBits, false);
  view.setUint32(totalLen - 4, lowBits, false);

  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;
  const w = new Uint32Array(80);

  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 80; i++) {
      const n = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
      w[i] = ((n << 1) | (n >>> 31)) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;

    for (let i = 0; i < 80; i++) {
      let f = 0;
      let k = 0;
      if (i < 20) {
        f = ((b & c) | (~b & d)) >>> 0;
        k = 0x5a827999;
      } else if (i < 40) {
        f = (b ^ c ^ d) >>> 0;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = ((b & c) | (b & d) | (c & d)) >>> 0;
        k = 0x8f1bbcdc;
      } else {
        f = (b ^ c ^ d) >>> 0;
        k = 0xca62c1d6;
      }
      const rotA = ((a << 5) | (a >>> 27)) >>> 0;
      const temp = (rotA + f + e + k + w[i]) >>> 0;
      e = d;
      d = c;
      c = ((b << 30) | (b >>> 2)) >>> 0;
      b = a;
      a = temp;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }

  const out = new Uint8Array(20);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  return out;
}

function hmacSha1(keyBytes: Uint8Array, message: Uint8Array): Uint8Array {
  const blockSize = 64;
  const normalizedKey = keyBytes.length > blockSize ? sha1(keyBytes) : keyBytes;
  const keyBlock = new Uint8Array(blockSize);
  keyBlock.set(normalizedKey, 0);

  const ipad = new Uint8Array(blockSize + message.length);
  const opad = new Uint8Array(blockSize + 20);
  for (let i = 0; i < blockSize; i++) {
    ipad[i] = keyBlock[i] ^ 0x36;
    opad[i] = keyBlock[i] ^ 0x5c;
  }
  ipad.set(message, blockSize);
  const inner = sha1(ipad);
  opad.set(inner, blockSize);
  return sha1(opad);
}

/** Compute a 6-digit RFC 6238 SHA-1 TOTP code for `nowMs` (period = 30s). */
export function generateTotpCode(
  rawSecret: string,
  nowMs: number = Date.now(),
  periodSeconds = 30,
): { code: string; periodSeconds: number; remainingSeconds: number } {
  const normalized = normalizeTotpSecret(rawSecret);
  if (!normalized) {
    throw new Error('TOTP secret is empty');
  }
  const key = decodeBase32(normalized);
  const epochSeconds = Math.floor(nowMs / 1000);
  const counter = Math.floor(epochSeconds / periodSeconds);
  const remainingSeconds = periodSeconds - (epochSeconds % periodSeconds);

  const counterBytes = new Uint8Array(8);
  const view = new DataView(counterBytes.buffer);
  view.setUint32(0, Math.floor(counter / 0x100000000), false);
  view.setUint32(4, counter >>> 0, false);

  const mac = hmacSha1(key, counterBytes);
  const offset = mac[mac.length - 1] & 0x0f;
  const binary =
    ((mac[offset] & 0x7f) << 24) |
    ((mac[offset + 1] & 0xff) << 16) |
    ((mac[offset + 2] & 0xff) << 8) |
    (mac[offset + 3] & 0xff);
  const code = String(binary % 1_000_000).padStart(6, '0');
  return { code, periodSeconds, remainingSeconds };
}

/** Constant-time string comparison (UTF-8 byte level) to prevent timing leaks on ADMIN_TOKEN. */
export function constantTimeEqual(left: string, right: string): boolean {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  if (!left || !right) return false;
  const enc = new TextEncoder();
  const a = enc.encode(left);
  const b = enc.encode(right);
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

export function maskPhone(phone?: string | null): string | undefined {
  if (!phone) return undefined;
  const digits = phone.replace(/\D+/g, '');
  const ten = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  if (ten.length === 10) {
    return `+1 (${ten.slice(0, 3)}) ***-${ten.slice(6)}`;
  }
  return `***${phone.slice(-4)}`;
}

export function maskIccid(iccid?: string | null): string | undefined {
  if (!iccid) return undefined;
  if (iccid.length <= 8) return '********';
  return `${iccid.slice(0, 4)}${'*'.repeat(iccid.length - 8)}${iccid.slice(-4)}`;
}

export function maskLpaUri(lpaUri?: string | null): string | undefined {
  if (!lpaUri) return undefined;
  if (!lpaUri.startsWith('LPA:1$')) return 'LPA:1$****';
  const parts = lpaUri.slice('LPA:1$'.length).split('$');
  const smdp = parts[0] ?? '';
  const match = parts[1] ?? '';
  const tail = match.length >= 4 ? match.slice(-4) : '';
  return `LPA:1$${smdp}$****${tail}`;
}

export function maskEmail(email?: string | null): string | undefined {
  if (!email) return undefined;
  const at = email.indexOf('@');
  if (at <= 0) return '***';
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  if (local.length <= 2) return `${local[0] ?? '*'}***@${domain}`;
  return `${local.slice(0, 2)}***${local.slice(-1)}@${domain}`;
}

export function maskSecret(secret?: string | null): string | undefined {
  if (!secret) return undefined;
  return '********';
}

export function maskBssid(bssid?: string | null): string | undefined {
  if (!bssid || !bssid.trim()) return undefined;
  const clean = bssid.trim();
  return clean.length >= 8 ? `${clean.slice(0, 8)}:**:**:**` : '**:**:**:**:**:**';
}

const SECRET_KEYS = new Set([
  'password',
  'appPassword',
  'totpSecret',
  'oauthRefreshToken',
  'matchingId',
  'confirmationCode',
  'androidId',
  'token',
]);

/** Strip or mask secrets before writing an entry to `adminAuditLog`. */
export function redactAuditDetails(details: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(details)) {
    if (value === undefined) continue;
    if (SECRET_KEYS.has(key)) {
      out[`has_${key}`] = Boolean(value);
      continue;
    }
    if (
      (key === 'phoneNumber' || key === 'recoveryPhone' || key === 'toPhone' || key === 'fromPhone') &&
      typeof value === 'string'
    ) {
      out[key] = maskPhone(value);
      continue;
    }
    if (
      (key === 'peerAddress' || key === 'fromAddress' || key === 'toAddress') &&
      typeof value === 'string'
    ) {
      out[key] = value.includes('@') ? maskEmail(value) : maskPhone(value);
      continue;
    }
    if (key === 'iccid' && typeof value === 'string') {
      out[key] = maskIccid(value);
      continue;
    }
    if (key === 'imei' && typeof value === 'string') {
      out[key] = value.length >= 15 ? `${value.slice(0, 6)}*****${value.slice(-4)}` : '***';
      continue;
    }
    if ((key === 'wifiMac' || key === 'wifiBssid') && typeof value === 'string') {
      out[key] = `${value.slice(0, 8)}:**:**:**`;
      continue;
    }
    if (
      (key === 'pinnedExitIp' ||
        key === 'observedIp' ||
        key === 'lastObservedIp' ||
        key === 'signupExitIp' ||
        key === 'homeSignupExitIp' ||
        key === 'stickyIpCidr' ||
        key === 'signupStickyCidr' ||
        key === 'homeSignupStickyCidr') &&
      typeof value === 'string'
    ) {
      const [ipPart, prefix] = value.split('/');
      const octets = ipPart.split('.');
      const maskedIp = octets.length === 4 ? `${octets[0]}.${octets[1]}.*.*` : '***';
      out[key] = prefix ? `${maskedIp}/${prefix}` : maskedIp;
      continue;
    }
    if (key === 'proxyEndpoint' && typeof value === 'string') {
      out[key] = value.replace(/(\/\/)([^/@]+)(@)/, '$1***$3');
      continue;
    }
    if (key === 'lpaUri' && typeof value === 'string') {
      out[key] = maskLpaUri(value);
      continue;
    }
    if (
      (key === 'email' || key === 'recoveryEmail' || key === 'toEmail' || key === 'fromEmail') &&
      typeof value === 'string'
    ) {
      out[key] = maskEmail(value);
      continue;
    }
    if (key === 'error' && typeof value === 'string') {
      out[key] = value
        .replace(/[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@([a-z0-9-]+\.)+[a-z]{2,63}/gi, '[email]')
        .replace(/(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/g, '[phone]')
        .replace(/\b\d{4,22}\b/g, '[redacted]');
      continue;
    }
    out[key] = value;
  }
  return out;
}
