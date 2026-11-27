import { selectHandsetProfile, type HandsetProfile } from './calendarAndPhotosLogic';
import {
  resolveChannelNumber,
  roundCoord,
  type LocationHubInput,
  type LocationResidentInput,
} from './locationHistoryLogic';

/**
 * Pure 1:1 Character Android Device Identity, Real SIM Baseband Mapping,
 * Sticky-IP Continuity Guard, and Carolinas Metro Geo-Fence Engine (`L3`, `L6`, `P8`).
 *
 * Zero Node-only imports so this module runs identically in Convex V8, browsers, and Jest.
 */

export type AndroidRuntimeKind =
  | 'redroid_arm64'
  | 'waydroid_arm64'
  | 'qemu_kvm_arm64'
  | 'physical_adb';

export type AndroidEgressMode =
  | 'lte_modem_netns'
  | 'wireguard_sticky'
  | 'socks5_tun2socks';

export type DeviceLockComplianceStatus =
  | 'pending_egress'
  | 'verified_locked'
  | 'blocked_device_mismatch'
  | 'blocked_ip_mismatch'
  | 'blocked_geo_drift';

export interface MetroGeoFence {
  hubSlug: string;
  state: 'NC' | 'SC';
  latMin: number;
  latMax: number;
  lngMin: number;
  lngMax: number;
  homeLat: number;
  homeLng: number;
}

export interface AndroidHardwareTemplate {
  make: string;
  model: string;
  marketingName: string;
  tac8: string;
  buildFingerprint: string;
  widthPx: number;
  heightPx: number;
  dpi: number;
  wifiOui: [number, number, number];
}

const OEM_TEMPLATES: Record<string, AndroidHardwareTemplate> = {
  'Pixel 7a': {
    make: 'Google',
    model: 'Pixel 7a',
    marketingName: 'Google Pixel 7a',
    tac8: '35772910',
    buildFingerprint:
      'google/lynx/lynx:14/AP2A.240905.003/12231197:user/release-keys',
    widthPx: 1080,
    heightPx: 2400,
    dpi: 420,
    wifiOui: [0x3c, 0x28, 0x6d],
  },
  'Pixel 6a': {
    make: 'Google',
    model: 'Pixel 6a',
    marketingName: 'Google Pixel 6a',
    tac8: '35190872',
    buildFingerprint:
      'google/bluejay/bluejay:14/AP2A.240905.003/12231197:user/release-keys',
    widthPx: 1080,
    heightPx: 2400,
    dpi: 420,
    wifiOui: [0x94, 0xeb, 0x2c],
  },
  'SM-A546U': {
    make: 'Samsung',
    model: 'SM-A546U',
    marketingName: 'Samsung Galaxy A54 5G',
    tac8: '35284190',
    buildFingerprint:
      'samsung/a54xsqw/a54x:14/UP1A.231005.007/A546USQU9CXH4:user/release-keys',
    widthPx: 1080,
    heightPx: 2340,
    dpi: 450,
    wifiOui: [0x24, 0xfc, 0xe5],
  },
  'XT2315-4': {
    make: 'Motorola',
    model: 'XT2315-4',
    marketingName: 'Motorola Moto G Stylus 5G',
    tac8: '35891204',
    buildFingerprint:
      'motorola/genevn_g/genevn:14/U1TGS34.22-86-3/7a19e:user/release-keys',
    widthPx: 1080,
    heightPx: 2400,
    dpi: 400,
    wifiOui: [0x60, 0xbe, 0xb5],
  },
  'SM-S911U': {
    make: 'Samsung',
    model: 'SM-S911U',
    marketingName: 'Samsung Galaxy S23',
    tac8: '35069823',
    buildFingerprint:
      'samsung/dm1qsqw/dm1q:14/UP1A.231005.007/S911USQU4CXH7:user/release-keys',
    widthPx: 1080,
    heightPx: 2340,
    dpi: 425,
    wifiOui: [0xd0, 0x22, 0xbe],
  },
};

export const CAROLINAS_HUB_GEO_FENCES: Record<
  string,
  { state: 'NC' | 'SC'; latMin: number; latMax: number; lngMin: number; lngMax: number }
> = {
  asheville: { state: 'NC', latMin: 35.4, latMax: 35.78, lngMin: -82.75, lngMax: -82.35 },
  ballantyne: { state: 'NC', latMin: 34.9, latMax: 35.25, lngMin: -81.05, lngMax: -80.65 },
  beaufort: { state: 'SC', latMin: 32.25, latMax: 32.62, lngMin: -80.88, lngMax: -80.45 },
  bluffton: { state: 'SC', latMin: 32.08, latMax: 32.42, lngMin: -81.06, lngMax: -80.66 },
  charleston: { state: 'SC', latMin: 32.6, latMax: 33.1, lngMin: -80.35, lngMax: -79.6 },
  charlotte: { state: 'NC', latMin: 34.9, latMax: 35.42, lngMin: -81.08, lngMax: -80.62 },
  dilworth: { state: 'NC', latMin: 35.05, latMax: 35.4, lngMin: -81.05, lngMax: -80.65 },
  columbia: { state: 'SC', latMin: 33.82, latMax: 34.2, lngMin: -81.25, lngMax: -80.82 },
  'fort-mill': { state: 'SC', latMin: 34.85, latMax: 35.18, lngMin: -81.12, lngMax: -80.76 },
  greenville: { state: 'SC', latMin: 34.68, latMax: 35.04, lngMin: -82.6, lngMax: -82.2 },
  'lake-norman': { state: 'NC', latMin: 35.3, latMax: 35.65, lngMin: -81.08, lngMax: -80.7 },
  monroe: { state: 'NC', latMin: 34.8, latMax: 35.16, lngMin: -80.75, lngMax: -80.35 },
  'mount-pleasant': { state: 'SC', latMin: 32.6, latMax: 33.1, lngMin: -80.35, lngMax: -79.6 },
  raleigh: { state: 'NC', latMin: 35.62, latMax: 35.98, lngMin: -78.85, lngMax: -78.45 },
  spartanburg: { state: 'SC', latMin: 34.78, latMax: 35.14, lngMin: -82.12, lngMax: -81.74 },
  summerville: { state: 'SC', latMin: 32.6, latMax: 33.15, lngMin: -80.35, lngMax: -79.6 },
  weddington: { state: 'NC', latMin: 34.86, latMax: 35.2, lngMin: -80.95, lngMax: -80.58 },
};

function fnv1a32(input: string, seed = 0x811c9dc5): number {
  let h = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export function computeLuhnCheckDigit(digits14: string): string {
  if (!/^\d{14}$/.test(digits14)) {
    throw new Error('Expected 14 digits to compute IMEI Luhn check digit');
  }
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    let n = Number(digits14[i]);
    if (i % 2 === 1) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
  }
  const check = (10 - (sum % 10)) % 10;
  return String(check);
}

export function isValidLuhnImei(imei: string): boolean {
  if (!/^\d{15}$/.test(imei)) return false;
  return computeLuhnCheckDigit(imei.slice(0, 14)) === imei[14];
}

export function resolveCarrierTelephony(carrierRaw?: string): {
  mccMnc: string;
  operatorAlpha: string;
  defaultAsn: string;
} {
  const norm = (carrierRaw ?? '').toLowerCase();
  if (norm.includes('warp') || norm.includes('verizon') || norm.includes('visible')) {
    return { mccMnc: '311480', operatorAlpha: 'Verizon', defaultAsn: 'AS6167' };
  }
  if (norm.includes('at&t') || norm.includes('att') || norm.includes('cricket') || norm.includes('dark star')) {
    return { mccMnc: '310410', operatorAlpha: 'AT&T', defaultAsn: 'AS20057' };
  }
  return { mccMnc: '310260', operatorAlpha: 'T-Mobile', defaultAsn: 'AS21928' };
}

function formatMacBytes(bytes: number[]): string {
  return bytes.map((b) => (b & 0xff).toString(16).padStart(2, '0')).join(':');
}

export interface CharacterAndroidDeviceSpec {
  deviceId: string;
  channelNumber: number;
  hubSlug: string;
  idx: number;
  characterName: string;
  runtimeKind: AndroidRuntimeKind;
  egressMode: AndroidEgressMode;
  make: string;
  model: string;
  marketingName: string;
  buildFingerprint: string;
  imei: string;
  androidId: string;
  wifiMac: string;
  wifiBssid: string;
  wifiSsid: string;
  widthPx: number;
  heightPx: number;
  dpi: number;
  mccMnc: string;
  simOperatorName: string;
  expectedAsn: string;
  modemSlot: string;
  adbPort: number;
  timezone: 'America/New_York';
  locale: 'en-US';
  ipLockPolicy: 'strict_sticky';
  geoLock: MetroGeoFence;
}

export function buildCharacterAndroidDeviceSpec(opts: {
  resident: {
    idx: number;
    channelNumber?: number;
    name: string;
    homeName: string;
    homeLat: number;
    homeLng: number;
    hubSlug?: string;
    hubName?: string;
  };
  hub: Pick<LocationHubInput, 'slug' | 'city' | 'state' | 'lat' | 'lng'> & { order?: number };
  carrier?: string;
  modemSlot?: string;
}): CharacterAndroidDeviceSpec {
  const { resident, hub } = opts;
  const ch = resolveChannelNumber(resident as unknown as LocationResidentInput, hub);
  const chPad = String(ch).padStart(4, '0');
  const handset: HandsetProfile = selectHandsetProfile(ch);
  const tpl = OEM_TEMPLATES[handset.model] ?? OEM_TEMPLATES['Pixel 7a'];
  const telephony = resolveCarrierTelephony(opts.carrier);

  const h1 = fnv1a32(`imei:${hub.slug}:${resident.idx}:${ch}`);
  const h2 = fnv1a32(`aid:${hub.slug}:${resident.idx}:${resident.name}`);
  const h3 = fnv1a32(`wifi:${hub.slug}:${resident.homeName}:${ch}`);

  const snr6 = String((h1 % 899_999) + 100_000).padStart(6, '0');
  const imei14 = `${tpl.tac8}${snr6}`;
  const imei = `${imei14}${computeLuhnCheckDigit(imei14)}`;

  const androidId = `${h2.toString(16).padStart(8, '0')}${fnv1a32(`aid2:${ch}:${imei}`).toString(16).padStart(8, '0')}`;
  const wifiMac = formatMacBytes([
    tpl.wifiOui[0],
    tpl.wifiOui[1],
    tpl.wifiOui[2],
    (h1 >>> 16) & 0xff,
    (h1 >>> 8) & 0xff,
    h1 & 0xff,
  ]);
  const wifiBssid = formatMacBytes([
    0x70,
    0x3a,
    0xcb,
    (h3 >>> 16) & 0xff,
    (h3 >>> 8) & 0xff,
    (h3 & 0xfe) | 0x01,
  ]);
  const streetSlug = resident.homeName
    .replace(/[^A-Za-z0-9]+/g, '')
    .slice(0, 10) || 'Home';
  const wifiSsid = `${streetSlug}-5G`;

  const fenceBase = CAROLINAS_HUB_GEO_FENCES[hub.slug] ?? {
    state: (hub.state === 'SC' ? 'SC' : 'NC') as 'NC' | 'SC',
    latMin: roundCoord(hub.lat - 0.25),
    latMax: roundCoord(hub.lat + 0.25),
    lngMin: roundCoord(hub.lng - 0.25),
    lngMax: roundCoord(hub.lng + 0.25),
  };

  return {
    deviceId: `and-ch${chPad}`,
    channelNumber: ch,
    hubSlug: hub.slug,
    idx: resident.idx,
    characterName: resident.name,
    runtimeKind: 'redroid_arm64',
    egressMode: 'lte_modem_netns',
    make: tpl.make,
    model: tpl.model,
    marketingName: tpl.marketingName,
    buildFingerprint: tpl.buildFingerprint,
    imei,
    androidId,
    wifiMac,
    wifiBssid,
    wifiSsid,
    widthPx: tpl.widthPx,
    heightPx: tpl.heightPx,
    dpi: tpl.dpi,
    mccMnc: telephony.mccMnc,
    simOperatorName: telephony.operatorAlpha,
    expectedAsn: telephony.defaultAsn,
    modemSlot: opts.modemSlot?.trim() || `modem-ch${chPad}`,
    adbPort: 16_000 + ch,
    timezone: 'America/New_York',
    locale: 'en-US',
    ipLockPolicy: 'strict_sticky',
    geoLock: {
      hubSlug: hub.slug,
      state: fenceBase.state,
      latMin: fenceBase.latMin,
      latMax: fenceBase.latMax,
      lngMin: fenceBase.lngMin,
      lngMax: fenceBase.lngMax,
      homeLat: roundCoord(resident.homeLat),
      homeLng: roundCoord(resident.homeLng),
    },
  };
}

/* ==================== IPv4 CIDR, BOGON, & SOCKS5 VALIDATION ==================== */

const DATACENTER_ASNS = new Set([
  'AS16509',
  'AS14618',
  'AS15169',
  'AS396982',
  'AS8075',
  'AS13335',
  'AS14061',
  'AS24940',
  'AS16276',
  'AS63949',
  'AS20473',
  'AS9009',
]);

export function isDatacenterAsn(rawAsn?: string): boolean {
  if (!rawAsn) return false;
  return DATACENTER_ASNS.has(rawAsn.trim().toUpperCase());
}

export function sanitizeSlotIdentifier(raw?: string, fallback = 'modem-default'): string {
  const cleaned = (raw ?? '').trim();
  if (!cleaned) return fallback;
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(cleaned)) {
    throw new Error('Slot identifier must contain only letters, digits, dots, underscores, or hyphens');
  }
  return cleaned;
}

export function parseIpv4ToUint32(rawIp: string): number | null {
  const trimmed = rawIp.trim();
  const parts = trimmed.split('.');
  if (parts.length !== 4) return null;
  let out = 0;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    out = ((out << 8) | n) >>> 0;
  }
  return out >>> 0;
}

/**
 * Rejects loopback, RFC1918 private LAN, link-local, CGNAT internal 100.64/10,
 * documentation/benchmark blocks, and multicast/reserved ranges (`P8` / `L6`).
 */
export function isPublicAssignableIpv4(rawIp: string): boolean {
  const val = parseIpv4ToUint32(rawIp);
  if (val === null) return false;
  const o1 = (val >>> 24) & 0xff;
  const o2 = (val >>> 16) & 0xff;
  const o3 = (val >>> 8) & 0xff;

  if (o1 === 0 || o1 === 10 || o1 === 127 || o1 >= 224) return false;
  if (o1 === 169 && o2 === 254) return false;
  if (o1 === 172 && o2 >= 16 && o2 <= 31) return false;
  if (o1 === 192 && o2 === 168) return false;
  if (o1 === 100 && o2 >= 64 && o2 <= 127) return false;
  if (o1 === 192 && o2 === 0 && (o3 === 0 || o3 === 2)) return false;
  if (o1 === 198 && (o2 === 18 || o2 === 19)) return false;
  if (o1 === 198 && o2 === 51 && o3 === 100) return false;
  if (o1 === 203 && o2 === 0 && o3 === 113) return false;
  return true;
}

export function isStrictPublicIpv4Cidr(rawCidr: string): boolean {
  const clean = rawCidr.trim();
  const segments = clean.split('/');
  if (segments.length !== 2) return false;
  const [baseStr, prefixStr] = segments;
  if (!isPublicAssignableIpv4(baseStr) || !/^(?:[89]|[12]\d|3[0-2])$/.test(prefixStr)) {
    return false;
  }
  return true;
}

export function ipv4MatchesCidr(ip: string, cidrOrIp: string): boolean {
  const cleanTarget = cidrOrIp.trim();
  if (!cleanTarget.includes('/')) {
    const a = parseIpv4ToUint32(ip);
    const b = parseIpv4ToUint32(cleanTarget);
    return a !== null && a === b;
  }
  const segments = cleanTarget.split('/');
  if (segments.length !== 2) return false;
  const [baseStr, prefixStr] = segments;
  const ipNum = parseIpv4ToUint32(ip);
  const baseNum = parseIpv4ToUint32(baseStr);
  if (ipNum === null || baseNum === null || !/^(?:[89]|[12]\d|3[0-2])$/.test(prefixStr)) {
    return false;
  }
  const prefix = Number(prefixStr);
  const mask = prefix === 32 ? 0xffffffff : (~((1 << (32 - prefix)) - 1)) >>> 0;
  return ((ipNum & mask) >>> 0) === ((baseNum & mask) >>> 0);
}

export function deriveDefaultStickyCidr24(ip: string): string {
  const num = parseIpv4ToUint32(ip);
  if (num === null) throw new Error(`Invalid IPv4 address "${ip}"`);
  return `${(num >>> 24) & 0xff}.${(num >>> 16) & 0xff}.${(num >>> 8) & 0xff}.0/24`;
}

export function maskIpAddress(ip?: string): string | undefined {
  if (!ip) return undefined;
  const parts = ip.trim().split('.');
  if (parts.length === 4) {
    return `${parts[0]}.${parts[1]}.*.*`;
  }
  return '***';
}

export function maskImei(imei?: string): string | undefined {
  if (!imei) return undefined;
  if (imei.length >= 15) {
    return `${imei.slice(0, 6)}*****${imei.slice(-4)}`;
  }
  return '***';
}

export function maskProxyEndpoint(proxyUrl?: string): string | undefined {
  if (!proxyUrl) return undefined;
  return proxyUrl.replace(/(\/\/)([^/@]+)(@)/, '$1***$3');
}

export interface Socks5Endpoint {
  host: string;
  port: number;
  username?: string;
  password?: string;
}

export function parseSocks5Endpoint(rawUrl?: string): Socks5Endpoint | null {
  if (!rawUrl || !rawUrl.trim()) return null;
  const trimmed = rawUrl.trim();
  if (!/^socks5h?:\/\//i.test(trimmed)) return null;
  const parsed = new URL(trimmed);
  const cleanHost = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!cleanHost) return null;
  const port = parsed.port ? Number(parsed.port) : 1080;
  if (!Number.isFinite(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid SOCKS5 proxy port in ${maskProxyEndpoint(trimmed)}`);
  }
  const username = parsed.username ? decodeURIComponent(parsed.username) : undefined;
  const password = parsed.password ? decodeURIComponent(parsed.password) : undefined;
  if (username && Buffer.byteLength(username, 'utf8') > 255) {
    throw new Error('SOCKS5 username exceeds 255 bytes');
  }
  if (password && Buffer.byteLength(password, 'utf8') > 255) {
    throw new Error('SOCKS5 password exceeds 255 bytes');
  }
  return {
    host: cleanHost,
    port,
    username,
    password,
  };
}

/* ==================== STICKY-IP + DEVICE + METRO GEO SESSION GUARD ==================== */

export interface DeviceSessionGuardInput {
  deviceId: string;
  pinnedExitIp?: string;
  stickyIpCidr?: string;
  expectedAsn?: string;
  timezone: string;
  geoLock: MetroGeoFence;
}

export interface DeviceSessionProbe {
  deviceId: string;
  observedIp: string;
  observedAsn?: string;
  lat: number;
  lng: number;
  ipRegionState?: string;
  timezone?: string;
}

export interface DeviceSessionVerdict {
  allowed: boolean;
  status: DeviceLockComplianceStatus;
  reason: string;
  autoPinExitIp?: string;
  autoPinCidr?: string;
}

export function evaluateDeviceSessionGuard(
  device: DeviceSessionGuardInput,
  probe: DeviceSessionProbe,
): DeviceSessionVerdict {
  // 1. Law L3: One-Device Law — character account never logs in from any other deviceId
  if (probe.deviceId.trim() !== device.deviceId) {
    return {
      allowed: false,
      status: 'blocked_device_mismatch',
      reason: `One-Device Law (L3): account bound to ${device.deviceId}, refused login from ${probe.deviceId}`,
    };
  }

  // 2. Law P8 / L6: Public non-bogon, non-datacenter carrier/residential exit IP required
  const cleanIp = probe.observedIp.trim();
  if (!isPublicAssignableIpv4(cleanIp)) {
    return {
      allowed: false,
      status: 'blocked_ip_mismatch',
      reason: `Non-public exit IP refused (P8): ${maskIpAddress(cleanIp) ?? 'invalid'}`,
    };
  }
  if (isDatacenterAsn(probe.observedAsn)) {
    return {
      allowed: false,
      status: 'blocked_ip_mismatch',
      reason: `Cloud/datacenter ASN refused (P8): ${probe.observedAsn}`,
    };
  }

  // First-session auto-pinning requires explicit Carolinas state & timezone proof
  if (!device.pinnedExitIp && !device.stickyIpCidr) {
    const initState = (probe.ipRegionState ?? '').trim().toUpperCase();
    if (initState !== 'NC' && initState !== 'SC') {
      return {
        allowed: false,
        status: 'blocked_geo_drift',
        reason: 'Initial sticky-IP pin requires verified Carolinas (NC/SC) exit region',
      };
    }
  }

  // 3. Sticky-IP / CIDR + ASN Continuity
  if (device.stickyIpCidr) {
    if (!ipv4MatchesCidr(cleanIp, device.stickyIpCidr)) {
      return {
        allowed: false,
        status: 'blocked_ip_mismatch',
        reason: `Exit IP ${maskIpAddress(cleanIp)} is outside character's pinned sticky range ${device.stickyIpCidr}`,
      };
    }
  } else if (device.pinnedExitIp && cleanIp !== device.pinnedExitIp) {
    return {
      allowed: false,
      status: 'blocked_ip_mismatch',
      reason: `Exit IP ${maskIpAddress(cleanIp)} differs from character's pinned IP ${maskIpAddress(device.pinnedExitIp)}`,
    };
  }

  if (
    device.expectedAsn &&
    probe.observedAsn &&
    device.expectedAsn.trim().toUpperCase() !== probe.observedAsn.trim().toUpperCase()
  ) {
    return {
      allowed: false,
      status: 'blocked_ip_mismatch',
      reason: `Exit ASN ${probe.observedAsn} does not match expected carrier/ISP ${device.expectedAsn}`,
    };
  }

  // 4. Law L6: Carolinas Metro Geo-Fence + Timezone Lock
  if (probe.timezone && probe.timezone.trim() !== device.timezone) {
    return {
      allowed: false,
      status: 'blocked_geo_drift',
      reason: `Timezone ${probe.timezone} mismatches locked handset timezone ${device.timezone}`,
    };
  }

  if (probe.ipRegionState) {
    const st = probe.ipRegionState.trim().toUpperCase();
    if (st !== 'NC' && st !== 'SC') {
      return {
        allowed: false,
        status: 'blocked_geo_drift',
        reason: `Exit IP geolocated to ${st}, outside Carolinas (NC/SC) region`,
      };
    }
  }

  const { latMin, latMax, lngMin, lngMax, hubSlug } = device.geoLock;
  if (
    !Number.isFinite(probe.lat) ||
    !Number.isFinite(probe.lng) ||
    probe.lat < latMin ||
    probe.lat > latMax ||
    probe.lng < lngMin ||
    probe.lng > lngMax
  ) {
    return {
      allowed: false,
      status: 'blocked_geo_drift',
      reason: `GPS (${probe.lat.toFixed(5)}, ${probe.lng.toFixed(5)}) is outside ${hubSlug} metro fence`,
    };
  }

  return {
    allowed: true,
    status: 'verified_locked',
    reason: `Locked to ${device.deviceId} inside ${hubSlug} on ${maskIpAddress(cleanIp)}`,
    autoPinExitIp: device.pinnedExitIp ?? cleanIp,
    autoPinCidr: device.stickyIpCidr ?? deriveDefaultStickyCidr24(cleanIp),
  };
}

/* ==================== REDROID ARM64 + NETNS KILL-SWITCH BUNDLE ==================== */

export function buildRedroidInstanceBundle(opts: {
  device: CharacterAndroidDeviceSpec & {
    pinnedExitIp?: string;
    stickyIpCidr?: string;
    proxyEndpoint?: string;
  };
  liveLat: number;
  liveLng: number;
  baseOrigin?: string;
}): {
  instanceDirName: string;
  files: Record<string, string>;
} {
  const { device } = opts;
  const chPad = String(device.channelNumber).padStart(4, '0');
  const origin = (opts.baseOrigin ?? 'https://aitown.tv').replace(/\/$/, '');
  const safeSlot = sanitizeSlotIdentifier(device.modemSlot, `modem-ch${chPad}`);
  const safeOrigin = new URL(origin).origin;
  const allowedCidr =
    device.stickyIpCidr && isStrictPublicIpv4Cidr(device.stickyIpCidr)
      ? device.stickyIpCidr
      : device.pinnedExitIp && isPublicAssignableIpv4(device.pinnedExitIp)
        ? `${device.pinnedExitIp}/32`
        : 'REQUIRED_PINNED_CIDR';

  const redroidProp = [
    `# Dedicated 1:1 Android 14 Profile for CH ${chPad}`,
    `ro.product.manufacturer=${device.make}`,
    `ro.product.brand=${device.make.toLowerCase()}`,
    `ro.product.model=${device.model}`,
    `ro.build.fingerprint=${device.buildFingerprint}`,
    `persist.sys.timezone=${device.timezone}`,
    `persist.sys.locale=${device.locale}`,
    `gsm.sim.operator.numeric=${device.mccMnc}`,
    `gsm.sim.operator.alpha=${device.simOperatorName}`,
    'ro.boot.verifiedbootstate=green',
    '',
  ].join('\n');

  const egressPolicyJson = JSON.stringify(
    {
      deviceId: device.deviceId,
      channelNumber: device.channelNumber,
      expectedStickyCidr: allowedCidr,
      expectedAsn: device.expectedAsn ?? null,
      egressMode: device.egressMode,
      modemSlot: safeSlot,
      timezone: device.timezone,
      geoLock: device.geoLock,
      calendarFeedUrl: `${safeOrigin}/calendar/ch${chPad}.ics`,
    },
    null,
    2,
  );

  const composeYml = [
    'services:',
    '  netguard:',
    '    image: python:3.12-slim-bookworm',
    `    container_name: netguard-${device.deviceId}`,
    '    cap_add:',
    '      - NET_ADMIN',
    '    devices:',
    '      - /dev/net/tun:/dev/net/tun',
    '    volumes:',
    '      - ./egress-policy.json:/etc/aitown/egress-policy.json:ro',
    '      - ./netns-guard.py:/usr/local/bin/netns-guard.py:ro',
    '    command: ["python3", "/usr/local/bin/netns-guard.py"]',
    '    healthcheck:',
    '      test: ["CMD", "test", "-f", "/tmp/netguard.ready"]',
    '      interval: 5s',
    '      timeout: 3s',
    '      retries: 6',
    '    ports:',
    `      - "127.0.0.1:${device.adbPort}:5555"`,
    '    restart: unless-stopped',
    '',
    '  android:',
    '    image: redroid/redroid:14.0.0_64only-latest',
    `    container_name: ${device.deviceId}`,
    '    privileged: true',
    '    network_mode: "service:netguard"',
    '    depends_on:',
    '      netguard:',
    '        condition: service_healthy',
    '    volumes:',
    '      - ./data:/data',
    '    command:',
    `      - androidboot.redroid_width=${device.widthPx}`,
    `      - androidboot.redroid_height=${device.heightPx}`,
    `      - androidboot.redroid_dpi=${device.dpi}`,
    '      - androidboot.redroid_fps=30',
    '      - androidboot.redroid_gpu_mode=guest',
    '      - ro.boot.verifiedbootstate=green',
    `      - ro.product.manufacturer=${device.make}`,
    `      - ro.product.model=${device.model}`,
    `      - ro.build.fingerprint=${device.buildFingerprint}`,
    `      - persist.sys.timezone=${device.timezone}`,
    `      - persist.sys.locale=${device.locale}`,
    `      - gsm.sim.operator.numeric=${device.mccMnc}`,
    `      - gsm.sim.operator.alpha=${device.simOperatorName}`,
    '    restart: unless-stopped',
    '',
  ].join('\n');

  const netnsGuardPy = [
    '#!/usr/bin/env python3',
    'import ipaddress, json, pathlib, time, urllib.request',
    'policy = json.loads(pathlib.Path("/etc/aitown/egress-policy.json").read_text())',
    'cidr = policy["expectedStickyCidr"]',
    'if cidr == "REQUIRED_PINNED_CIDR":',
    '    raise SystemExit("Refusing start: configure stickyIpCidr before launching container")',
    'net = ipaddress.ip_network(cidr, strict=False)',
    'with urllib.request.urlopen("https://ipinfo.io/json", timeout=12) as resp:',
    '    info = json.loads(resp.read().decode("utf-8"))',
    'obs_ip = ipaddress.ip_address(info.get("ip", ""))',
    'region = info.get("region", "")',
    'if obs_ip.is_private or obs_ip not in net:',
    '    raise SystemExit(f"Exit IP {obs_ip} outside sticky CIDR {cidr}")',
    'if region not in ("North Carolina", "South Carolina", "NC", "SC"):',
    '    raise SystemExit(f"Exit region {region!r} outside Carolinas")',
    'pathlib.Path("/tmp/netguard.ready").write_text("ok\\n")',
    'while True:',
    '    time.sleep(3600)',
    '',
  ].join('\n');

  const syncLocationArgsJson = JSON.stringify(
    {
      adbTarget: `127.0.0.1:${device.adbPort}`,
      deviceId: device.deviceId,
      liveLat: Number(opts.liveLat.toFixed(6)),
      liveLng: Number(opts.liveLng.toFixed(6)),
      timezone: device.timezone,
      modemSlot: safeSlot,
    },
    null,
    2,
  );

  return {
    instanceDirName: `ch${chPad}`,
    files: {
      'redroid.prop': redroidProp,
      'egress-policy.json': egressPolicyJson,
      'netns-guard.py': netnsGuardPy,
      'docker-compose.redroid.yml': composeYml,
      'sync-state.json': syncLocationArgsJson,
    },
  };
}
