import {
  CAROLINAS_HUB_GEO_FENCES,
  deriveDefaultStickyCidr24,
  ipv4MatchesCidr,
  isDatacenterAsn,
  isPublicAssignableIpv4,
  isStrictPublicIpv4Cidr,
  maskIpAddress,
  type DeviceLockComplianceStatus,
} from './androidDevicesLogic';
import {
  haversineMeters,
  resolveChannelNumber,
  roundCoord,
  type LocationHubInput,
  type LocationResidentInput,
} from './locationHistoryLogic';

/**
 * Pure Home-Origin Gmail Signup Preflight & Lifetime Origin Continuity Engine.
 *
 * Enforces two core real-world invariants without Node-only imports:
 *  1. Home-Origin Signup Law: A character's Gmail account may ONLY be signed up while
 *     their dedicated 1:1 Android handset is located at their home address (`<= 75m`
 *     from `homeLat, homeLng`) on a non-datacenter Carolinas (`NC`/`SC`) residential or
 *     carrier IP in `America/New_York`.
 *  2. Immutable Lifetime Origin Continuity: Once sealed at signup, EVERY future access
 *     (IMAPS, SMTPS, OAuth refresh, ADB phone sync, session heartbeat) MUST originate
 *     from that exact `signupDeviceId`, `signupStickyCidr`, `signupAsn`, `America/New_York`
 *     timezone, and within the character's local town radius (`<= 25 km` of home and inside
 *     the hub's Carolinas metro fence).
 */

export const HOME_SIGNUP_MAX_RADIUS_M = 75;
export const MAX_LIFETIME_ACCESS_RADIUS_M = 25_000;

export type GmailSignupState = 'sealed' | 'legacy_unsealed' | 'blocked_origin_drift';

export interface SealedGmailOrigin {
  signupDeviceId: string;
  signupHomeLat: number;
  signupHomeLng: number;
  signupHomeAddress: string;
  signupHubSlug: string;
  signupCity: string;
  signupRegionState: string;
  signupTimezone: string;
  signupExitIp: string;
  signupStickyCidr: string;
  signupAsn?: string;
}

export interface HomeSignupSpec {
  deviceId: string;
  hubSlug: string;
  city: string;
  state: 'NC' | 'SC';
  homeAddress: string;
  homeLat: number;
  homeLng: number;
  timezone: string;
  pinnedExitIp?: string;
  stickyIpCidr?: string;
  expectedAsn?: string;
}

export interface OriginProbeInput {
  deviceId: string;
  observedIp: string;
  observedAsn?: string;
  ipRegionState?: string;
  timezone?: string;
  lat: number;
  lng: number;
}

export interface HomeSignupPreflightVerdict {
  allowed: boolean;
  status: DeviceLockComplianceStatus;
  reason: string;
  distanceFromHomeM: number;
  sealedOrigin?: SealedGmailOrigin;
}

export interface GmailOriginAccessVerdict {
  allowed: boolean;
  status: DeviceLockComplianceStatus;
  reason: string;
  distanceFromHomeM: number;
}

function fnv1a32(input: string, seed = 0x811c9dc5): number {
  let h = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export function normalizeCarolinasRegion(raw?: string): string | undefined {
  if (!raw || !raw.trim()) return undefined;
  const clean = raw.trim();
  const upper = clean.toUpperCase();
  if (upper === 'NORTH CAROLINA' || upper === 'NC') return 'NC';
  if (upper === 'SOUTH CAROLINA' || upper === 'SC') return 'SC';
  return upper;
}

/**
 * Deterministic indoor Wi-Fi/GPS home coordinate (`2m..10m` from exact home centroid)
 * so the handset sits naturally inside the character's residence rather than at `.000000`.
 */
export function computeHomeJitteredGps(
  homeLat: number,
  homeLng: number,
  channelNumber: number,
): { lat: number; lng: number; offsetMeters: number } {
  const hAngle = fnv1a32(`home-gps-angle:${channelNumber}`);
  const hRadius = fnv1a32(`home-gps-radius:${channelNumber}`);
  const angleRad = ((hAngle % 3600) / 3600) * Math.PI * 2;
  const radiusM = 2.5 + ((hRadius % 700) / 100); // 2.5m .. 9.5m
  const dLat = (radiusM * Math.cos(angleRad)) / 111_132;
  const cosLat = Math.max(0.2, Math.cos((homeLat * Math.PI) / 180));
  const dLng = (radiusM * Math.sin(angleRad)) / (111_320 * cosLat);
  const lat = roundCoord(homeLat + dLat);
  const lng = roundCoord(homeLng + dLng);
  return {
    lat,
    lng,
    offsetMeters: Math.round(haversineMeters(homeLat, homeLng, lat, lng) * 10) / 10,
  };
}

export interface CharacterGmailSignupProfile {
  channelNumber: number;
  characterName: string;
  firstName: string;
  lastName: string;
  birthDate: string;
  hubSlug: string;
  city: string;
  state: 'NC' | 'SC';
  postal: string;
  homeAddress: string;
  homeLat: number;
  homeLng: number;
  signupLat: number;
  signupLng: number;
  distanceFromHomeM: number;
  timezone: 'America/New_York';
  deviceId: string;
  handsetMarketingName: string;
  wifiSsid?: string;
  wifiBssid?: string;
  maskedWifiBssid?: string;
  candidateEmails: string[];
  recoveryEmail?: string;
  recoveryPhone?: string;
  operatorSteps: string[];
}

export function buildCharacterGmailSignupProfile(opts: {
  resident: {
    idx: number;
    channelNumber?: number;
    name: string;
    age: number;
    homeName: string;
    homeLat: number;
    homeLng: number;
    hubSlug?: string;
  };
  hub: Pick<LocationHubInput, 'slug' | 'city' | 'state' | 'lat' | 'lng'> & {
    order?: number;
    postal?: string;
  };
  device: {
    deviceId: string;
    marketingName: string;
    wifiSsid: string;
    wifiBssid: string;
  };
  esimPhone?: string;
  referenceYear?: number;
}): CharacterGmailSignupProfile {
  const { resident, hub, device } = opts;
  const ch = resolveChannelNumber(resident as unknown as LocationResidentInput, hub);
  const refYear = opts.referenceYear ?? new Date().getUTCFullYear();
  const birthYear = Math.max(1940, Math.min(refYear - 18, refYear - Math.floor(resident.age || 30)));
  const hDob = fnv1a32(`dob:${hub.slug}:${resident.idx}:${resident.name}`);
  const birthMonth = ((hDob % 12) + 1);
  const birthDay = (((hDob >>> 8) % 28) + 1);
  const birthDate = `${birthYear}-${String(birthMonth).padStart(2, '0')}-${String(birthDay).padStart(2, '0')}`;

  const parts = resident.name.trim().split(/\s+/).filter(Boolean);
  const firstRaw = parts[0] ?? 'Resident';
  const lastRaw = parts.length > 1 ? parts[parts.length - 1] : 'Carolinas';
  const cleanFirst = firstRaw.toLowerCase().replace(/[^a-z0-9]/g, '') || 'resident';
  const cleanLast = lastRaw.toLowerCase().replace(/[^a-z0-9]/g, '') || 'local';
  const hHandle = fnv1a32(`handle:${ch}:${hub.slug}:${resident.name}`);
  const midAlpha = 'abcdefghjklmnprstvw';
  const midInit = midAlpha[hHandle % midAlpha.length];
  const n2 = ((hHandle >>> 5) % 83) + 14;
  const n3 = ((hHandle >>> 11) % 819) + 108;
  const streetWord =
    resident.homeName
      .toLowerCase()
      .replace(/[^a-z\s]/g, ' ')
      .split(/\s+/)
      .find((w) => w.length >= 4 && !['north', 'south', 'east', 'west', 'unit', 'apt'].includes(w))
      ?.slice(0, 5) ?? 'oak';

  const handlePool = [
    `${cleanFirst}.${midInit}.${cleanLast}@gmail.com`,
    `${cleanFirst}${cleanLast}${n2}@gmail.com`,
    `${cleanLast}.${cleanFirst}${n2}@gmail.com`,
    `${cleanFirst}.${cleanLast}${n3}@gmail.com`,
    `${cleanFirst[0]}${cleanLast}.${streetWord}@gmail.com`,
    `${cleanFirst}.${streetWord}${n2}@gmail.com`,
  ];
  const startIdx = hHandle % handlePool.length;
  const candidateEmails = [
    handlePool[startIdx],
    handlePool[(startIdx + 2) % handlePool.length],
    handlePool[(startIdx + 4) % handlePool.length],
  ];

  const homeFix = computeHomeJitteredGps(resident.homeLat, resident.homeLng, ch);
  const postal = (hub.postal ?? '').trim() || (hub.state === 'SC' ? '29401' : '28202');
  const stateNorm: 'NC' | 'SC' = hub.state === 'SC' ? 'SC' : 'NC';
  const fullHomeAddress = `${resident.homeName}, ${hub.city}, ${stateNorm} ${postal}`;
  const maskedWifiBssid =
    device.wifiBssid && device.wifiBssid.length >= 8
      ? `${device.wifiBssid.slice(0, 8)}:**:**:**`
      : undefined;

  const operatorSteps = [
    `1. Run Prepare & Lock Home Origin so ${device.deviceId} (${device.marketingName}) verifies its sticky ${stateNorm} residential/carrier exit IP and pins GPS to ${fullHomeAddress} (${homeFix.lat.toFixed(5)}, ${homeFix.lng.toFixed(5)}).`,
    `2. On spark, run: python3 scripts/android_emulator_manager.py prepare-gmail-signup --channel ${ch} --apply (locks handset GPS to home, sets America/New_York, and opens Android Add Account UI).`,
    `3. Complete Google account creation manually on the handset screen via scrcpy using ${resident.name}, birth date ${birthDate}, and the character's dedicated SIM phone line (never attach a shared @aitown.tv domain as Google recovery email).`,
    `4. Enable 2-Step Verification (TOTP) and create a 16-char Google App Password on that same handset session, then click Seal Signed-Up Gmail to Home Origin so every future access is locked to ${device.deviceId} + that sticky CIDR.`,
  ];

  return {
    channelNumber: ch,
    characterName: resident.name,
    firstName: firstRaw,
    lastName: lastRaw,
    birthDate,
    hubSlug: hub.slug,
    city: hub.city,
    state: stateNorm,
    postal,
    homeAddress: fullHomeAddress,
    homeLat: roundCoord(resident.homeLat),
    homeLng: roundCoord(resident.homeLng),
    signupLat: homeFix.lat,
    signupLng: homeFix.lng,
    distanceFromHomeM: homeFix.offsetMeters,
    timezone: 'America/New_York',
    deviceId: device.deviceId,
    handsetMarketingName: device.marketingName,
    wifiSsid: device.wifiSsid,
    wifiBssid: device.wifiBssid,
    maskedWifiBssid,
    candidateEmails,
    recoveryEmail: undefined,
    recoveryPhone: opts.esimPhone,
    operatorSteps,
  };
}

export function evaluateHomeSignupPreflight(
  spec: HomeSignupSpec,
  probe: OriginProbeInput,
): HomeSignupPreflightVerdict {
  const distM =
    Number.isFinite(probe.lat) && Number.isFinite(probe.lng)
      ? Math.round(haversineMeters(spec.homeLat, spec.homeLng, probe.lat, probe.lng) * 10) / 10
      : Number.POSITIVE_INFINITY;

  if (probe.deviceId.trim() !== spec.deviceId) {
    return {
      allowed: false,
      status: 'blocked_device_mismatch',
      reason: `One-Device Law (L3): Gmail signup for ${spec.deviceId} refused on ${probe.deviceId}`,
      distanceFromHomeM: distM,
    };
  }

  const cleanIp = (probe.observedIp ?? '').trim();
  if (!isPublicAssignableIpv4(cleanIp)) {
    return {
      allowed: false,
      status: 'blocked_ip_mismatch',
      reason: `Home Gmail signup requires a public, non-bogon IPv4 exit (P8); got ${maskIpAddress(cleanIp) ?? 'invalid'}`,
      distanceFromHomeM: distM,
    };
  }

  const normAsn = probe.observedAsn?.trim().toUpperCase() || undefined;
  if (isDatacenterAsn(normAsn)) {
    return {
      allowed: false,
      status: 'blocked_ip_mismatch',
      reason: `Cloud/datacenter ASN refused for Gmail signup (P8): ${normAsn}`,
      distanceFromHomeM: distM,
    };
  }

  if (spec.stickyIpCidr && isStrictPublicIpv4Cidr(spec.stickyIpCidr)) {
    if (!ipv4MatchesCidr(cleanIp, spec.stickyIpCidr)) {
      return {
        allowed: false,
        status: 'blocked_ip_mismatch',
        reason: `Exit IP ${maskIpAddress(cleanIp)} is outside character's configured sticky range ${spec.stickyIpCidr}`,
        distanceFromHomeM: distM,
      };
    }
  } else if (spec.pinnedExitIp && cleanIp !== spec.pinnedExitIp) {
    return {
      allowed: false,
      status: 'blocked_ip_mismatch',
      reason: `Exit IP ${maskIpAddress(cleanIp)} mismatches character's pinned IP ${maskIpAddress(spec.pinnedExitIp)}`,
      distanceFromHomeM: distM,
    };
  }

  if (spec.expectedAsn) {
    if (!normAsn || spec.expectedAsn.trim().toUpperCase() !== normAsn) {
      return {
        allowed: false,
        status: 'blocked_ip_mismatch',
        reason: `Exit ASN ${normAsn ?? 'missing'} mismatches character's carrier/ISP ${spec.expectedAsn.toUpperCase()}`,
        distanceFromHomeM: distM,
      };
    }
  }

  const normState = normalizeCarolinasRegion(probe.ipRegionState);
  if (normState !== spec.state) {
    return {
      allowed: false,
      status: 'blocked_geo_drift',
      reason: `Home Gmail signup for ${spec.city}, ${spec.state} requires a verified ${spec.state} exit IP; got ${probe.ipRegionState || 'unknown'}`,
      distanceFromHomeM: distM,
    };
  }

  const tz = (probe.timezone ?? '').trim();
  if (tz !== 'America/New_York') {
    return {
      allowed: false,
      status: 'blocked_geo_drift',
      reason: `Timezone ${tz || 'missing'} mismatches character home timezone America/New_York`,
      distanceFromHomeM: distM,
    };
  }

  const fence = CAROLINAS_HUB_GEO_FENCES[spec.hubSlug];
  if (
    fence &&
    (probe.lat < fence.latMin ||
      probe.lat > fence.latMax ||
      probe.lng < fence.lngMin ||
      probe.lng > fence.lngMax)
  ) {
    return {
      allowed: false,
      status: 'blocked_geo_drift',
      reason: `GPS (${probe.lat.toFixed(5)}, ${probe.lng.toFixed(5)}) is outside ${spec.hubSlug} metro fence`,
      distanceFromHomeM: distM,
    };
  }

  if (!Number.isFinite(distM) || distM > HOME_SIGNUP_MAX_RADIUS_M) {
    return {
      allowed: false,
      status: 'blocked_geo_drift',
      reason: `Home-Origin Law: handset GPS must be within ${HOME_SIGNUP_MAX_RADIUS_M}m of character home (${spec.homeAddress}); observed ${Number.isFinite(distM) ? `${distM}m` : 'invalid'} away`,
      distanceFromHomeM: distM,
    };
  }

  const stickyCidr =
    spec.stickyIpCidr && isStrictPublicIpv4Cidr(spec.stickyIpCidr)
      ? spec.stickyIpCidr
      : deriveDefaultStickyCidr24(cleanIp);

  return {
    allowed: true,
    status: 'verified_locked',
    reason: `Home signup origin locked at ${spec.homeAddress} (${distM}m from home) on ${stickyCidr}`,
    distanceFromHomeM: distM,
    sealedOrigin: {
      signupDeviceId: spec.deviceId,
      signupHomeLat: roundCoord(spec.homeLat),
      signupHomeLng: roundCoord(spec.homeLng),
      signupHomeAddress: spec.homeAddress,
      signupHubSlug: spec.hubSlug,
      signupCity: spec.city,
      signupRegionState: normState,
      signupTimezone: 'America/New_York',
      signupExitIp: cleanIp,
      signupStickyCidr: stickyCidr,
      signupAsn: normAsn ?? spec.expectedAsn?.trim().toUpperCase(),
    },
  };
}

export function evaluateGmailOriginAccessGuard(
  seal: SealedGmailOrigin,
  probe: OriginProbeInput,
): GmailOriginAccessVerdict {
  const distM =
    Number.isFinite(probe.lat) && Number.isFinite(probe.lng)
      ? Math.round(haversineMeters(seal.signupHomeLat, seal.signupHomeLng, probe.lat, probe.lng) * 10) / 10
      : Number.POSITIVE_INFINITY;

  if (probe.deviceId.trim() !== seal.signupDeviceId) {
    return {
      allowed: false,
      status: 'blocked_device_mismatch',
      reason: `Immutable Origin Seal (L3): Gmail permanently bound to ${seal.signupDeviceId}, refused access from ${probe.deviceId}`,
      distanceFromHomeM: distM,
    };
  }

  const cleanIp = (probe.observedIp ?? '').trim();
  if (!isPublicAssignableIpv4(cleanIp) || isDatacenterAsn(probe.observedAsn)) {
    return {
      allowed: false,
      status: 'blocked_ip_mismatch',
      reason: `Immutable Origin Seal (P8): refused non-residential or bogon exit ${maskIpAddress(cleanIp) ?? 'invalid'}`,
      distanceFromHomeM: distM,
    };
  }

  if (!ipv4MatchesCidr(cleanIp, seal.signupStickyCidr)) {
    return {
      allowed: false,
      status: 'blocked_ip_mismatch',
      reason: `Immutable Origin Seal (P8): exit IP ${maskIpAddress(cleanIp)} drifted outside signup sticky subnet ${seal.signupStickyCidr}`,
      distanceFromHomeM: distM,
    };
  }

  const obsAsn = probe.observedAsn?.trim().toUpperCase();
  if (seal.signupAsn && (!obsAsn || seal.signupAsn.trim().toUpperCase() !== obsAsn)) {
    return {
      allowed: false,
      status: 'blocked_ip_mismatch',
      reason: `Immutable Origin Seal (P8): exit ASN ${obsAsn ?? 'missing'} drifted from signup carrier/ISP ${seal.signupAsn.toUpperCase()}`,
      distanceFromHomeM: distM,
    };
  }

  const obsTz = (probe.timezone ?? '').trim();
  if (!obsTz || obsTz !== seal.signupTimezone) {
    return {
      allowed: false,
      status: 'blocked_geo_drift',
      reason: `Immutable Origin Seal (L6): timezone ${obsTz || 'missing'} drifted from signup timezone ${seal.signupTimezone}`,
      distanceFromHomeM: distM,
    };
  }

  const normState = normalizeCarolinasRegion(probe.ipRegionState);
  const expectedState = normalizeCarolinasRegion(seal.signupRegionState) ?? 'NC';
  if (!normState || normState !== expectedState) {
    return {
      allowed: false,
      status: 'blocked_geo_drift',
      reason: `Immutable Origin Seal (L6): exit IP region ${probe.ipRegionState || 'missing'} drifted from signup state ${expectedState}`,
      distanceFromHomeM: distM,
    };
  }

  const fence = CAROLINAS_HUB_GEO_FENCES[seal.signupHubSlug];
  if (
    fence &&
    (!Number.isFinite(probe.lat) ||
      !Number.isFinite(probe.lng) ||
      probe.lat < fence.latMin ||
      probe.lat > fence.latMax ||
      probe.lng < fence.lngMin ||
      probe.lng > fence.lngMax)
  ) {
    return {
      allowed: false,
      status: 'blocked_geo_drift',
      reason: `Immutable Origin Seal (L6): GPS (${probe.lat.toFixed(5)}, ${probe.lng.toFixed(5)}) left character home metro ${seal.signupHubSlug}`,
      distanceFromHomeM: distM,
    };
  }

  if (!Number.isFinite(distM) || distM > MAX_LIFETIME_ACCESS_RADIUS_M) {
    return {
      allowed: false,
      status: 'blocked_geo_drift',
      reason: `Immutable Origin Seal (L6): GPS is ${Number.isFinite(distM) ? `${Math.round(distM / 1000)}km` : 'invalid'} from signup home (${seal.signupHomeAddress}), exceeding ${MAX_LIFETIME_ACCESS_RADIUS_M / 1000}km neighborhood radius`,
      distanceFromHomeM: distM,
    };
  }

  return {
    allowed: true,
    status: 'verified_locked',
    reason: `Origin-verified on ${seal.signupDeviceId} inside ${seal.signupStickyCidr} (${distM}m from signup home)`,
    distanceFromHomeM: distM,
  };
}
