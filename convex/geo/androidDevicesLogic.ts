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
  // 1. Law L3: One-Device Law - character account never logs in from any other deviceId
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

export function assertPhysicalHandsetForReview(device: {
  runtimeKind: string;
  deviceId?: string;
}): void {
  if (!device || device.runtimeKind !== 'physical_adb') {
    const label = device?.deviceId ? ` (${device.deviceId})` : '';
    throw new Error(
      `Law P4: public review actuation requires a physical handset (runtimeKind="physical_adb")${label}, got "${device?.runtimeKind ?? 'unknown'}"`,
    );
  }
}

/* ==================== REDROID ARM64 + NETNS KILL-SWITCH BUNDLE ==================== */

export function buildRedroidInstanceBundle(opts: {
  device: CharacterAndroidDeviceSpec & {
    pinnedExitIp?: string;
    stickyIpCidr?: string;
    proxyEndpoint?: string;
    wireguardEndpoint?: string;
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
  const calendarFeedUrl = `${safeOrigin}/calendar/ch${chPad}.ics`;
  const parsedSocks = parseSocks5Endpoint(device.proxyEndpoint);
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
    'gsm.sim.operator.iso-country=us',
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
      tunnelPeerHost: parsedSocks?.host ?? null,
      tunnelPeerPort: parsedSocks?.port ?? null,
      proxyEndpoint: device.proxyEndpoint ?? null,
      wireguardEndpoint: device.wireguardEndpoint ?? null,
      timezone: device.timezone,
      geoLock: device.geoLock,
      calendarFeedUrl,
    },
    null,
    2,
  );

  const netguardVolumes = [
    '      - ./egress-policy.json:/etc/aitown/egress-policy.json:ro',
    '      - ./netns-guard.py:/usr/local/bin/netns-guard.py:ro',
    '      - ./socks5-forwarder.py:/usr/local/bin/socks5-forwarder.py:ro',
    ...(device.egressMode === 'wireguard_sticky'
      ? ['      - ./wg0.conf:/etc/aitown/wg0.conf:ro']
      : []),
  ];

  const composeYml = [
    'services:',
    '  netguard:',
    '    image: nicolaka/netshoot:v0.13',
    `    container_name: netguard-${device.deviceId}`,
    '    cap_add:',
    '      - NET_ADMIN',
    '    devices:',
    '      - /dev/net/tun:/dev/net/tun',
    '    volumes:',
    ...netguardVolumes,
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
    '    image: redroid/redroid:14.0.0_64only',
    `    container_name: ${device.deviceId}`,
    '    privileged: true',
    '    network_mode: "service:netguard"',
    '    depends_on:',
    '      netguard:',
    '        condition: service_healthy',
    '    volumes:',
    '      - ./data:/data',
    '    command:',
    `      - androidboot.serialno=${device.deviceId}`,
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
    '      - gsm.sim.operator.iso-country=us',
    '    restart: unless-stopped',
    '',
  ].join('\n');

  const socks5ForwarderPy = [
    '#!/usr/bin/env python3',
    '# Transparent netns TCP + DNS-over-TCP SOCKS5 forwarder (zero CLI secret exposure).',
    'import argparse, asyncio, json, pathlib, socket, struct, urllib.parse',
    '',
    'SO_ORIGINAL_DST = 80',
    '',
    'def load_cfg(path_str: str) -> dict:',
    '    p = pathlib.Path(path_str)',
    '    st = p.stat().st_mode & 0o077',
    '    if st != 0:',
    '        raise SystemExit(f"Config {p} must be 0600")',
    '    return json.loads(p.read_text(encoding="utf-8"))',
    '',
    'async def socks5_connect(proxy_host: str, proxy_port: int, user: str, pw: str, dst_ip: str, dst_port: int):',
    '    reader, writer = await asyncio.wait_for(asyncio.open_connection(proxy_host, proxy_port), timeout=15)',
    '    try:',
    '        writer.write(bytes([5, 2, 0, 2]) if user else bytes([5, 1, 0]))',
    '        await writer.drain()',
    '        greet = await asyncio.wait_for(reader.readexactly(2), timeout=10)',
    '        if greet[0] != 5 or greet[1] == 0xFF:',
    '            raise RuntimeError("SOCKS5 method rejected")',
    '        if greet[1] == 2:',
    '            ub, pb = user.encode("utf-8"), pw.encode("utf-8")',
    '            writer.write(bytes([1, len(ub)]) + ub + bytes([len(pb)]) + pb)',
    '            await writer.drain()',
    '            ares = await asyncio.wait_for(reader.readexactly(2), timeout=10)',
    '            if ares != bytes([1, 0]):',
    '                raise RuntimeError("SOCKS5 auth failed")',
    '        req = bytes([5, 1, 0, 1]) + socket.inet_aton(dst_ip) + struct.pack("!H", dst_port)',
    '        writer.write(req)',
    '        await writer.drain()',
    '        head = await asyncio.wait_for(reader.readexactly(4), timeout=15)',
    '        if head[0] != 5 or head[1] != 0:',
    '            raise RuntimeError(f"SOCKS5 connect failed ({head[1]})")',
    '        atyp = head[3]',
    '        if atyp == 1:',
    '            await reader.readexactly(6)',
    '        elif atyp == 4:',
    '            await reader.readexactly(18)',
    '        elif atyp == 3:',
    '            ln = (await reader.readexactly(1))[0]',
    '            await reader.readexactly(ln + 2)',
    '        return reader, writer',
    '    except Exception:',
    '        writer.close()',
    '        raise',
    '',
    'async def pipe_stream(r, w):',
    '    try:',
    '        while True:',
    '            buf = await r.read(16384)',
    '            if not buf:',
    '                break',
    '            w.write(buf)',
    '            await w.drain()',
    '    except Exception:',
    '        pass',
    '    finally:',
    '        try:',
    '            w.close()',
    '        except Exception:',
    '            pass',
    '',
    'class DnsUdpProtocol(asyncio.DatagramProtocol):',
    '    def __init__(self, proxy_host, proxy_port, user, pw, upstream_dns="1.1.1.1"):',
    '        self.proxy_host = proxy_host',
    '        self.proxy_port = proxy_port',
    '        self.user = user',
    '        self.pw = pw',
    '        self.upstream_dns = upstream_dns',
    '        self.transport = None',
    '    def connection_made(self, transport):',
    '        self.transport = transport',
    '    def datagram_received(self, data, addr):',
    '        asyncio.create_task(self._handle(data, addr))',
    '    async def _handle(self, data, addr):',
    '        try:',
    '            r, w = await socks5_connect(self.proxy_host, self.proxy_port, self.user, self.pw, self.upstream_dns, 53)',
    '            w.write(struct.pack("!H", len(data)) + data)',
    '            await w.drain()',
    '            rlen = struct.unpack("!H", await asyncio.wait_for(r.readexactly(2), timeout=8))[0]',
    '            ans = await asyncio.wait_for(r.readexactly(rlen), timeout=8)',
    '            w.close()',
    '            if self.transport:',
    '                self.transport.sendto(ans, addr)',
    '        except Exception:',
    '            pass',
    '',
    'async def main():',
    '    ap = argparse.ArgumentParser()',
    '    ap.add_argument("--config", required=True)',
    '    args = ap.parse_args()',
    '    cfg = load_cfg(args.config)',
    '    parsed = urllib.parse.urlparse(cfg["proxyEndpoint"])',
    '    phost = cfg["peerIp"]',
    '    pport = int(cfg["peerPort"])',
    '    user = urllib.parse.unquote(parsed.username or "")',
    '    pw = urllib.parse.unquote(parsed.password or "")',
    '    tcp_port = int(cfg.get("redirTcpPort", 10800))',
    '    dns_port = int(cfg.get("redirDnsPort", 10853))',
    '',
    '    async def handle_tcp(client_r, client_w):',
    '        sock = client_w.get_extra_info("socket")',
    '        try:',
    '            raw = sock.getsockopt(socket.SOL_IP, SO_ORIGINAL_DST, 16)',
    '            dst_port, dst_ip_raw = struct.unpack("!2xH4s8x", raw)',
    '            dst_ip = socket.inet_ntoa(dst_ip_raw)',
    '            if dst_ip.startswith("127.") and dst_port == tcp_port:',
    '                client_w.close()',
    '                return',
    '            up_r, up_w = await socks5_connect(phost, pport, user, pw, dst_ip, dst_port)',
    '        except Exception:',
    '            client_w.close()',
    '            return',
    '        await asyncio.gather(pipe_stream(client_r, up_w), pipe_stream(up_r, client_w))',
    '',
    '    srv = await asyncio.start_server(handle_tcp, "127.0.0.1", tcp_port)',
    '    loop = asyncio.get_running_loop()',
    '    await loop.create_datagram_endpoint(',
    '        lambda: DnsUdpProtocol(phost, pport, user, pw),',
    '        local_addr=("127.0.0.1", dns_port),',
    '    )',
    '    async with srv:',
    '        await srv.serve_forever()',
    '',
    'if __name__ == "__main__":',
    '    asyncio.run(main())',
    '',
  ].join('\n');

  const attachModemSh = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `CONTAINER="netguard-${device.deviceId}"`,
    `HOST_IF="\${1:-${safeSlot}}"`,
    'PID="$(docker inspect -f "{{.State.Pid}}" "$CONTAINER")"',
    'if [ -z "$PID" ] || [ "$PID" = "0" ]; then',
    '  echo "netguard container $CONTAINER is not running" >&2',
    '  exit 1',
    'fi',
    'ip link set "$HOST_IF" netns "$PID" name wwan0',
    '',
  ].join('\n');

  const netnsGuardPy = [
    '#!/usr/bin/env python3',
    'import ipaddress, json, os, pathlib, re, shutil, socket, subprocess, time, urllib.parse, urllib.request',
    '',
    'POLICY_PATH = pathlib.Path("/etc/aitown/egress-policy.json")',
    'READY_PATH = pathlib.Path("/tmp/netguard.ready")',
    'RUN_DIR = pathlib.Path("/run/aitown-netguard")',
    'FORWARDER_SCRIPT = pathlib.Path("/usr/local/bin/socks5-forwarder.py")',
    'DATACENTER_ASNS = {',
    '    "AS16509", "AS14618", "AS15169", "AS396982", "AS8075", "AS13335",',
    '    "AS14061", "AS24940", "AS16276", "AS63949", "AS20473", "AS9009",',
    '}',
    'BOGON_V4_CIDRS = (',
    '    "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16",',
    '    "169.254.0.0/16", "100.64.0.0/10", "127.0.0.0/8",',
    ')',
    'WEBRTC_PORTS = ("3478", "3479", "5349", "19302:19309")',
    'DNS_PORTS = ("53", "853")',
    '',
    'def run_cmd(args, check=True):',
    '    return subprocess.run(list(args), check=check, text=True, capture_output=True)',
    '',
    'def write_secret_0600(path: pathlib.Path, text: str) -> None:',
    '    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)',
    '    fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)',
    '    try:',
    '        os.write(fd, text.encode("utf-8"))',
    '    finally:',
    '        os.close(fd)',
    '    os.chmod(path, 0o600)',
    '',
    'def resolve_peer_ipv4(raw_host: str) -> str:',
    '    cleaned = str(raw_host).strip()',
    '    try:',
    '        return str(ipaddress.IPv4Address(cleaned))',
    '    except ValueError:',
    '        resolved = socket.gethostbyname(cleaned)',
    '        return str(ipaddress.IPv4Address(resolved))',
    '',
    'def detect_eth0_gateway() -> str | None:',
    '    r = run_cmd(["ip", "-4", "route", "show", "default", "dev", "eth0"], check=False)',
    '    m = re.search(r"\\bvia\\s+(\\d+\\.\\d+\\.\\d+\\.\\d+)\\b", r.stdout or "")',
    '    return m.group(1) if m else None',
    '',
    'policy = json.loads(POLICY_PATH.read_text())',
    'cidr = policy["expectedStickyCidr"]',
    'if cidr == "REQUIRED_PINNED_CIDR":',
    '    raise SystemExit("Refusing start: configure stickyIpCidr before launching container")',
    'net = ipaddress.ip_network(cidr, strict=False)',
    'expected_asn = (policy.get("expectedAsn") or "").strip().upper()',
    'egress_mode = (policy.get("egressMode") or "lte_modem_netns").strip()',
    'tun_if = (',
    '    "tun0" if egress_mode == "socks5_tun2socks"',
    '    else ("wg0" if egress_mode == "wireguard_sticky" else "wwan0")',
    ')',
    '',
    'peer_ip = None',
    'peer_port = None',
    'peer_proto = None',
    'if egress_mode == "socks5_tun2socks":',
    '    raw_host = policy.get("tunnelPeerHost")',
    '    raw_port = policy.get("tunnelPeerPort")',
    '    if (not raw_host or not raw_port) and policy.get("proxyEndpoint"):',
    '        parsed = urllib.parse.urlparse(policy["proxyEndpoint"])',
    '        raw_host = parsed.hostname',
    '        raw_port = parsed.port or 1080',
    '    if not raw_host or not raw_port or not policy.get("proxyEndpoint"):',
    '        raise SystemExit("Refusing start: socks5_tun2socks requires proxyEndpoint with peer IP:port")',
    '    peer_ip = resolve_peer_ipv4(raw_host)',
    '    peer_port = int(raw_port)',
    '    peer_proto = "tcp"',
    'elif egress_mode == "wireguard_sticky":',
    '    wg_ep = (policy.get("wireguardEndpoint") or "").strip()',
    '    if not wg_ep:',
    '        for cand in ("/etc/aitown/wg0.conf", "/etc/wireguard/wg0.conf"):',
    '            p = pathlib.Path(cand)',
    '            if p.exists():',
    '                m = re.search(r"^Endpoint\\s*=\\s*([^:\\s]+):(\\d+)", p.read_text(), re.M)',
    '                if m:',
    '                    wg_ep = f"{m.group(1)}:{m.group(2)}"',
    '                    break',
    '    if not wg_ep or ":" not in wg_ep:',
    '        raise SystemExit("Refusing start: wireguard_sticky requires peer Endpoint IP:port")',
    '    ep_host, ep_port = wg_ep.rsplit(":", 1)',
    '    peer_ip = resolve_peer_ipv4(ep_host)',
    '    peer_port = int(ep_port)',
    '    peer_proto = "udp"',
    '',
    'orig_eth0_gw = detect_eth0_gateway()',
    '',
    'def install_firewall():',
    '    READY_PATH.unlink(missing_ok=True)',
    '    run_cmd(["iptables", "-P", "OUTPUT", "DROP"])',
    '    run_cmd(["iptables", "-P", "FORWARD", "DROP"])',
    '    run_cmd(["iptables", "-F", "OUTPUT"])',
    '    run_cmd(["iptables", "-F", "FORWARD"])',
    '    run_cmd(["iptables", "-t", "nat", "-F", "OUTPUT"], check=False)',
    '    run_cmd(["ip6tables", "-P", "INPUT", "DROP"])',
    '    run_cmd(["ip6tables", "-P", "OUTPUT", "DROP"])',
    '    run_cmd(["ip6tables", "-P", "FORWARD", "DROP"])',
    '    run_cmd(["ip6tables", "-F", "INPUT"])',
    '    run_cmd(["ip6tables", "-F", "OUTPUT"])',
    '    run_cmd(["ip6tables", "-F", "FORWARD"])',
    '    # Gate non-root Android UIDs (1000+) from reaching local forwarder ports before verify_exit()',
    '    run_cmd(["iptables", "-A", "OUTPUT", "-m", "owner", "!", "--uid-owner", "0", "-d", "127.0.0.1", "-p", "tcp", "--dport", "10800", "-j", "DROP"])',
    '    run_cmd(["iptables", "-A", "OUTPUT", "-m", "owner", "!", "--uid-owner", "0", "-d", "127.0.0.1", "-p", "udp", "--dport", "10853", "-j", "DROP"])',
    '    run_cmd(["iptables", "-A", "OUTPUT", "-o", "lo", "-j", "ACCEPT"])',
    '    run_cmd(["ip6tables", "-A", "INPUT", "-i", "lo", "-j", "ACCEPT"])',
    '    run_cmd(["ip6tables", "-A", "OUTPUT", "-o", "lo", "-j", "ACCEPT"])',
    '    run_cmd([',
    '        "iptables", "-A", "OUTPUT", "-p", "tcp", "--sport", "5555",',
    '        "-m", "conntrack", "--ctstate", "ESTABLISHED,RELATED", "-j", "ACCEPT",',
    '    ])',
    '    for chain in ("OUTPUT", "FORWARD"):',
    '        for proto in ("udp", "tcp"):',
    '            for dport in WEBRTC_PORTS:',
    '                run_cmd(["iptables", "-A", chain, "-p", proto, "--dport", dport, "-j", "DROP"])',
    '            for dport in DNS_PORTS:',
    '                run_cmd(["iptables", "-A", chain, "!", "-o", tun_if, "-p", proto, "--dport", dport, "-j", "DROP"])',
    '    if peer_ip and peer_port and peer_proto and peer_ip != "127.0.0.1":',
    '        run_cmd([',
    '            "iptables", "-A", "OUTPUT", "-o", "eth0", "-m", "owner", "--uid-owner", "0",',
    '            "-p", peer_proto, "-d", peer_ip, "--dport", str(peer_port), "-j", "ACCEPT",',
    '        ])',
    '    run_cmd(["iptables", "-A", "OUTPUT", "-o", "eth0", "-j", "DROP"])',
    '    run_cmd(["iptables", "-A", "FORWARD", "-o", "eth0", "-j", "DROP"])',
    '    for bogon in BOGON_V4_CIDRS:',
    '        run_cmd(["iptables", "-A", "OUTPUT", "-o", tun_if, "-d", bogon, "-j", "DROP"])',
    '        run_cmd(["iptables", "-A", "FORWARD", "-o", tun_if, "-d", bogon, "-j", "DROP"])',
    '    # Pre-verification: allow ONLY root UID 0 probe packets on tun_if; Android UIDs unlock after verify_exit()',
    '    run_cmd(["iptables", "-A", "OUTPUT", "-o", tun_if, "-m", "owner", "--uid-owner", "0", "-j", "ACCEPT"])',
    '',
    'def unlock_app_egress():',
    '    run_cmd(["iptables", "-D", "OUTPUT", "-m", "owner", "!", "--uid-owner", "0", "-d", "127.0.0.1", "-p", "tcp", "--dport", "10800", "-j", "DROP"], check=False)',
    '    run_cmd(["iptables", "-D", "OUTPUT", "-m", "owner", "!", "--uid-owner", "0", "-d", "127.0.0.1", "-p", "udp", "--dport", "10853", "-j", "DROP"], check=False)',
    '    if run_cmd(["iptables", "-C", "OUTPUT", "-o", tun_if, "-j", "ACCEPT"], check=False).returncode != 0:',
    '        run_cmd(["iptables", "-A", "OUTPUT", "-o", tun_if, "-j", "ACCEPT"])',
    '    if run_cmd(["iptables", "-C", "FORWARD", "-o", tun_if, "-j", "ACCEPT"], check=False).returncode != 0:',
    '        run_cmd(["iptables", "-A", "FORWARD", "-o", tun_if, "-j", "ACCEPT"])',
    '',
    'def pin_peer_route():',
    '    if peer_ip and peer_ip != "127.0.0.1":',
    '        if orig_eth0_gw:',
    '            run_cmd(["ip", "route", "replace", f"{peer_ip}/32", "via", orig_eth0_gw, "dev", "eth0"])',
    '        else:',
    '            run_cmd(["ip", "route", "replace", f"{peer_ip}/32", "dev", "eth0"])',
    '',
    'tun2socks_proc = None',
    'nat_installed = False',
    '',
    'def ensure_tunnel():',
    '    global tun2socks_proc, nat_installed',
    '    if egress_mode == "socks5_tun2socks":',
    '        pin_peer_route()',
    '        chk = run_cmd(["ip", "link", "show", "dev", "tun0"], check=False)',
    '        if chk.returncode != 0:',
    '            run_cmd(["ip", "tuntap", "add", "mode", "tun", "dev", "tun0"])',
    '            run_cmd(["ip", "addr", "add", "198.18.0.1/15", "dev", "tun0"])',
    '            run_cmd(["ip", "link", "set", "dev", "tun0", "up"])',
    '        run_cmd(["ip", "route", "replace", "default", "dev", "tun0"])',
    '        if tun2socks_proc is None or tun2socks_proc.poll() is not None:',
    '            t2s_bin = shutil.which("tun2socks")',
    '            if t2s_bin:',
    '                cfg_yaml = RUN_DIR / "tun2socks.yaml"',
    '                write_secret_0600(',
    '                    cfg_yaml,',
    '                    "\\n".join(["tunnel:", "  name: tun0", "  mtu: 1500", "proxy:", "  url: " + json.dumps(policy["proxyEndpoint"]), ""]),',
    '                )',
    '                tun2socks_proc = subprocess.Popen([t2s_bin, "-config", str(cfg_yaml)])',
    '            elif FORWARDER_SCRIPT.is_file():',
    '                cfg_json = RUN_DIR / "socks5-forwarder.json"',
    '                write_secret_0600(',
    '                    cfg_json,',
    '                    json.dumps({',
    '                        "proxyEndpoint": policy["proxyEndpoint"],',
    '                        "peerIp": peer_ip,',
    '                        "peerPort": peer_port,',
    '                        "redirTcpPort": 10800,',
    '                        "redirDnsPort": 10853,',
    '                    }),',
    '                )',
    '                if not nat_installed:',
    '                    run_cmd(["iptables", "-t", "nat", "-A", "OUTPUT", "-p", "udp", "--dport", "53", "-j", "REDIRECT", "--to-ports", "10853"])',
    '                    run_cmd(["iptables", "-t", "nat", "-A", "OUTPUT", "-p", "tcp", "!", "-d", "127.0.0.0/8", "!", "-d", f"{peer_ip}/32", "-j", "REDIRECT", "--to-ports", "10800"])',
    '                    nat_installed = True',
    '                tun2socks_proc = subprocess.Popen(["python3", str(FORWARDER_SCRIPT), "--config", str(cfg_json)])',
    '            else:',
    '                raise RuntimeError("Missing tun2socks binary and socks5-forwarder.py in netguard container")',
    '            time.sleep(0.2)',
    '            if tun2socks_proc is not None and tun2socks_proc.poll() is not None:',
    '                raise RuntimeError(f"SOCKS5 forwarder exited prematurely ({tun2socks_proc.returncode})")',
    '        st = run_cmd(["ip", "link", "show", "dev", "tun0"])',
    '        if "UP" not in (st.stdout or ""):',
    '            raise RuntimeError("tun0 interface is not UP")',
    '    elif egress_mode == "wireguard_sticky":',
    '        pin_peer_route()',
    '        chk = run_cmd(["ip", "link", "show", "dev", "wg0"], check=False)',
    '        if chk.returncode != 0:',
    '            started_wg = False',
    '            for cand in ("/etc/aitown/wg0.conf", "/etc/wireguard/wg0.conf"):',
    '                if pathlib.Path(cand).is_file():',
    '                    run_cmd(["wg-quick", "up", cand])',
    '                    started_wg = True',
    '                    break',
    '            if not started_wg:',
    '                raise RuntimeError("Missing /etc/aitown/wg0.conf for wireguard_sticky")',
    '        st = run_cmd(["ip", "link", "show", "dev", "wg0"])',
    '        if "UP" not in (st.stdout or ""):',
    '            raise RuntimeError("wg0 interface is not UP")',
    '    else:',
    '        modem_if = (policy.get("modemInterface") or "wwan0").strip()',
    '        for _ in range(15):',
    '            if run_cmd(["ip", "link", "show", "dev", modem_if], check=False).returncode == 0:',
    '                break',
    '            time.sleep(1)',
    '        else:',
    '            raise RuntimeError(f"LTE interface {modem_if} not present in netguard netns; attach host modem first")',
    '        run_cmd(["ip", "link", "set", "dev", modem_if, "up"])',
    '        run_cmd(["ip", "route", "replace", "default", "dev", modem_if])',
    '        st = run_cmd(["ip", "link", "show", "dev", modem_if])',
    '        if "UP" not in (st.stdout or ""):',
    '            raise RuntimeError(f"{modem_if} interface is not UP")',
    '',
    'def verify_exit():',
    '    with urllib.request.urlopen("https://ipinfo.io/json", timeout=12) as resp:',
    '        info = json.loads(resp.read().decode("utf-8"))',
    '    obs_ip = ipaddress.ip_address(str(info.get("ip", "")).strip())',
    '    if (obs_ip.is_private or obs_ip.is_loopback or obs_ip.is_link_local',
    '            or obs_ip.is_multicast or obs_ip.is_reserved or obs_ip not in net):',
    '        raise RuntimeError(f"Exit IP {obs_ip} outside sticky CIDR {cidr}")',
    '    org = str(info.get("org", "")).strip()',
    '    asn_match = re.match(r"^(AS\\d+)\\b", org, re.I)',
    '    obs_asn = asn_match.group(1).upper() if asn_match else ""',
    '    if obs_asn in DATACENTER_ASNS:',
    '        raise RuntimeError(f"Datacenter ASN refused: {obs_asn}")',
    '    if expected_asn and obs_asn != expected_asn:',
    '        raise RuntimeError(f"Exit ASN {obs_asn!r} mismatches expected {expected_asn!r}")',
    '    region = str(info.get("region", "")).strip()',
    '    if region not in ("North Carolina", "South Carolina", "NC", "SC"):',
    '        raise RuntimeError(f"Exit region {region!r} outside Carolinas")',
    '',
    'def hard_fail():',
    '    READY_PATH.unlink(missing_ok=True)',
    '    run_cmd(["iptables", "-D", "OUTPUT", "-o", tun_if, "-j", "ACCEPT"], check=False)',
    '    run_cmd(["iptables", "-D", "FORWARD", "-o", tun_if, "-j", "ACCEPT"], check=False)',
    '    run_cmd(["iptables", "-F", "FORWARD"], check=False)',
    '    run_cmd(["iptables", "-t", "nat", "-F", "OUTPUT"], check=False)',
    '    if tun2socks_proc is not None and tun2socks_proc.poll() is None:',
    '        tun2socks_proc.terminate()',
    '    raise SystemExit(1)',
    '',
    'install_firewall()',
    'try:',
    '    ensure_tunnel()',
    '    verify_exit()',
    '    unlock_app_egress()',
    'except Exception:',
    '    hard_fail()',
    'READY_PATH.write_text("ok\\n")',
    'while True:',
    '    time.sleep(60)',
    '    try:',
    '        ensure_tunnel()',
    '        verify_exit()',
    '        unlock_app_egress()',
    '    except Exception:',
    '        hard_fail()',
    '',
  ].join('\n');

  const syncLocationArgsJson = JSON.stringify(
    {
      adbTarget: `127.0.0.1:${device.adbPort}`,
      deviceId: device.deviceId,
      androidId: device.androidId,
      wifiMac: device.wifiMac,
      wifiBssid: device.wifiBssid,
      wifiSsid: device.wifiSsid,
      mccMnc: device.mccMnc,
      simOperatorName: device.simOperatorName,
      calendarFeedUrl,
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
      'docker-compose.redroid.yml': composeYml,
      'netns-guard.py': netnsGuardPy,
      'socks5-forwarder.py': socks5ForwarderPy,
      'attach-modem-netns.sh': attachModemSh,
      'sync-state.json': syncLocationArgsJson,
    },
  };
}
