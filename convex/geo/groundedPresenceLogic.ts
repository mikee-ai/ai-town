/**
 * Grounded Local Presence & Authentic Voice Engine (# A)
 *
 * Pure deterministic enforcement of:
 * 1. Grounded Experience Rule (real GPS/activity visit + realistic dwell time + ~1-in-9 cadence)
 * 2. Authentic Voice & Anti-Slop (stable per-character quirks, natural 2-5 star spread, zero marketing copy)
 * 3. Timing & Rhythm (post hours/days after visit, persona active hours, max 1/day, cross-character business cooldown)
 * 4. Reddit & Local Behavior (lurker-turned-regular, no aitown.tv links in posts)
 * 5. Location Integrity (home connection at home, mobile in town; never datacenter IPs)
 * 6. 4-Point Pre-Post Self-Check (approve_draft | delay | rewrite | skip)
 */

export type PlaceCategory = 'cafe' | 'restaurant' | 'shop' | 'park' | 'trail' | 'venue' | 'commute' | 'other';
export type PresencePlatform = 'local_feed' | 'reddit_comment' | 'reddit_post' | 'review_draft';
export type SelfCheckDecision = 'approve_draft' | 'delay' | 'rewrite' | 'skip';

export interface LoggedVisit {
  visitId: string;
  placeKey: string;
  placeName: string;
  category: PlaceCategory;
  startedAt: number;
  endedAt: number;
  lat: number;
  lng: number;
  activityDetail: string;
  companions?: string[];
}

export interface VoiceProfile {
  channelNumber: number;
  casing: 'lowercase' | 'standard';
  lengthStyle: 'short' | 'medium' | 'rambling';
  typoQuirk: boolean;
  ratingBias: 'picky' | 'balanced' | 'optimist';
  chronotype: 'early_bird' | 'daytime' | 'night_owl';
  activeHourStart: number; // local 0-23
  activeHourEnd: number;   // local 0-23 (may wrap past midnight)
  preferredSubreddits: string[];
}

export interface LocationContext {
  ipClass: 'residential_home' | 'mobile_carrier' | 'datacenter' | 'vpn' | 'unknown';
  originMode: 'home' | 'mobile';
  gpsLat: number;
  gpsLng: number;
  homeLat: number;
  homeLng: number;
  townRadiusKm?: number;
}

export interface SelfCheckInput {
  channelNumber: number;
  platform: PresencePlatform;
  visit: LoggedVisit | null;
  draftText: string;
  rating?: number; // 1-5 for review_draft
  scheduledPostAt: number;
  localHour: number; // 0-23 in America/New_York
  lastCharacterPostAt?: number;
  lastCharacterReviewAt?: number;
  lastFleetBusinessTouchAt?: number;
  recentFleetTexts?: string[];
  location: LocationContext;
  voice: VoiceProfile;
  bypassSamplingForTest?: boolean;
}

export interface SelfCheckResult {
  pass: boolean;
  decision: SelfCheckDecision;
  checks: {
    groundedInLog: boolean;
    timestampAndLocationMatch: boolean;
    authenticLocalVoice: boolean;
    noSpamAnomalies: boolean;
  };
  reasons: string[];
}

const MIN_DWELL_MINUTES: Record<PlaceCategory, number> = {
  cafe: 15,
  restaurant: 25,
  shop: 10,
  park: 45,
  trail: 45,
  venue: 45,
  commute: 10,
  other: 15,
};

const FORBIDDEN_SLOP_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: 'marketing phrase "hidden gem"', re: /\bhidden\s+gem\b/i },
  { label: 'marketing phrase "must-visit"', re: /\bmust[\s-]visit\b/i },
  { label: 'marketing phrase "game changer"', re: /\bgame[\s-]changer\b/i },
  { label: 'marketing phrase "10/10 would recommend"', re: /\b10\/10\s+would\s+recommend\b/i },
  { label: 'marketing phrase "cannot recommend enough"', re: /\bcan(?:not|'t)\s+recommend\s+(?:this\s+|them\s+)?enough\b/i },
  { label: 'marketing phrase "elevated experience"', re: /\belevated\s+experience\b/i },
  { label: 'excessive exclamation marks', re: /!{2,}/ },
  { label: 'aitown.tv link in post body', re: /aitown\.tv/i },
];

function fnv1a(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const r = 6371;
  const p1 = (lat1 * Math.PI) / 180;
  const p2 = (lat2 * Math.PI) / 180;
  const dp = ((lat2 - lat1) * Math.PI) / 180;
  const dl = ((lon2 - lon1) * Math.PI) / 180;
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(a));
}

export function deriveVoiceProfile(channelNumber: number, hubSlug = 'charlotte'): VoiceProfile {
  const seed = fnv1a(`voice:ch:${channelNumber}`);
  const casing: VoiceProfile['casing'] = seed % 4 === 0 ? 'lowercase' : 'standard';
  const lenMod = (seed >>> 3) % 3;
  const lengthStyle: VoiceProfile['lengthStyle'] =
    lenMod === 0 ? 'short' : lenMod === 1 ? 'medium' : 'rambling';
  const typoQuirk = ((seed >>> 6) % 5) === 0;
  const biasMod = (seed >>> 9) % 3;
  const ratingBias: VoiceProfile['ratingBias'] =
    biasMod === 0 ? 'picky' : biasMod === 1 ? 'balanced' : 'optimist';
  const chronoMod = (seed >>> 12) % 3;
  const chronotype: VoiceProfile['chronotype'] =
    chronoMod === 0 ? 'early_bird' : chronoMod === 1 ? 'daytime' : 'night_owl';
  const [activeHourStart, activeHourEnd] =
    chronotype === 'early_bird' ? [6, 19] : chronotype === 'daytime' ? [9, 22] : [13, 1];

  const cleanHub = (hubSlug || 'charlotte').toLowerCase().replace(/[^a-z0-9]/g, '');
  return {
    channelNumber,
    casing,
    lengthStyle,
    typoQuirk,
    ratingBias,
    chronotype,
    activeHourStart,
    activeHourEnd,
    preferredSubreddits: [`r/${cleanHub}`, 'r/NorthCarolina', 'r/SouthCarolina'],
  };
}

export function isVisitEligibleForPost(visit: LoggedVisit | null): { ok: boolean; reason?: string } {
  if (!visit) return { ok: false, reason: 'No logged GPS/activity visit provided (no visit = no post)' };
  if (!visit.placeKey?.trim() || !visit.placeName?.trim()) {
    return { ok: false, reason: 'Visit is missing placeKey or placeName' };
  }
  const dwellMin = (visit.endedAt - visit.startedAt) / 60_000;
  const minRequired = MIN_DWELL_MINUTES[visit.category] ?? 15;
  if (!Number.isFinite(dwellMin) || dwellMin < minRequired) {
    return {
      ok: false,
      reason: `Dwell time ${Math.max(0, Math.round(dwellMin))}m is below ${minRequired}m minimum for ${visit.category}`,
    };
  }
  if (!visit.activityDetail || visit.activityDetail.trim().length < 12) {
    return { ok: false, reason: 'Visit log lacks a concrete activity detail to ground the post' };
  }
  return { ok: true };
}

/**
 * Deterministic ~1-in-9 (~11.1%) visit-to-post gate so most days produce nothing.
 */
export function shouldPostForVisit(channelNumber: number, visitId: string): boolean {
  return fnv1a(`post-gate:${channelNumber}:${visitId}`) % 9 === 0;
}

export function isHourWithinActiveWindow(hour: number, start: number, end: number): boolean {
  const h = ((Math.floor(hour) % 24) + 24) % 24;
  if (start <= end) return h >= start && h <= end;
  return h >= start || h <= end;
}

export function normalizeForOverlap(text: string): Set<string> {
  const words = (text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 4);
  return new Set(words);
}

export function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const w of a) if (b.has(w)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

export function lintAuthenticCopy(
  text: string,
  recentFleetTexts: string[] = [],
): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const trimmed = (text ?? '').trim();
  if (trimmed.length < 15) {
    reasons.push('Draft text is too short to be a grounded local post');
  }
  for (const p of FORBIDDEN_SLOP_PATTERNS) {
    if (p.re.test(trimmed)) {
      reasons.push(`Contains forbidden ${p.label}`);
    }
  }
  const tokens = normalizeForOverlap(trimmed);
  for (const peer of recentFleetTexts) {
    const sim = jaccardSimilarity(tokens, normalizeForOverlap(peer));
    if (sim >= 0.55) {
      reasons.push(`Phrasing overlap (${Math.round(sim * 100)}%) with another character's recent post`);
      break;
    }
  }
  return { ok: reasons.length === 0, reasons };
}

export function checkLocationIntegrity(loc: LocationContext): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (loc.ipClass === 'datacenter' || loc.ipClass === 'vpn' || loc.ipClass === 'unknown') {
    reasons.push(`Disallowed IP class "${loc.ipClass}" (never post from datacenter/VPN IPs)`);
  }
  const homeDistKm = haversineKm(loc.homeLat, loc.homeLng, loc.gpsLat, loc.gpsLng);
  const townRadius = loc.townRadiusKm ?? 35;
  if (loc.originMode === 'home') {
    if (loc.ipClass !== 'residential_home') {
      reasons.push('Home origin must use residential_home connection');
    }
    if (homeDistKm > 2.0) {
      reasons.push(`GPS is ${homeDistKm.toFixed(1)}km from home while originMode is "home"`);
    }
  } else {
    if (loc.ipClass !== 'mobile_carrier') {
      reasons.push('Out-and-about origin must use mobile_carrier connection');
    }
    if (homeDistKm > townRadius) {
      reasons.push(`Mobile GPS is ${homeDistKm.toFixed(1)}km from home hub (max ${townRadius}km)`);
    }
  }
  return { ok: reasons.length === 0, reasons };
}

export function runPrePostSelfCheck(input: SelfCheckInput): SelfCheckResult {
  const reasons: string[] = [];

  // 1. Grounded in activity log
  const visitCheck = isVisitEligibleForPost(input.visit);
  let groundedInLog = visitCheck.ok;
  if (!visitCheck.ok && visitCheck.reason) reasons.push(visitCheck.reason);

  if (groundedInLog && input.visit && !input.bypassSamplingForTest) {
    if (!shouldPostForVisit(input.channelNumber, input.visit.visitId)) {
      groundedInLog = false;
      reasons.push('Skipped by ~1-in-9 natural posting cadence (most visits produce no post)');
    }
  }

  // 2. Timestamp + Location integrity
  let timestampAndLocationMatch = true;
  const locCheck = checkLocationIntegrity(input.location);
  if (!locCheck.ok) {
    timestampAndLocationMatch = false;
    reasons.push(...locCheck.reasons);
  }
  if (input.visit) {
    const delayHours = (input.scheduledPostAt - input.visit.endedAt) / 3_600_000;
    if (delayHours < 2) {
      timestampAndLocationMatch = false;
      reasons.push(`Post scheduled too soon (${delayHours.toFixed(1)}h after visit; require >= 2h)`);
    } else if (delayHours > 24 * 14) {
      timestampAndLocationMatch = false;
      reasons.push(`Post scheduled too late (${Math.round(delayHours / 24)}d after visit; max 14d)`);
    }
  }
  if (!isHourWithinActiveWindow(input.localHour, input.voice.activeHourStart, input.voice.activeHourEnd)) {
    timestampAndLocationMatch = false;
    reasons.push(
      `Local hour ${input.localHour}:00 outside ${input.voice.chronotype} window (${input.voice.activeHourStart}:00-${input.voice.activeHourEnd}:00)`,
    );
  }

  // 3. Authentic local voice & anti-slop
  const voiceLint = lintAuthenticCopy(input.draftText, input.recentFleetTexts ?? []);
  const authenticLocalVoice = voiceLint.ok;
  if (!voiceLint.ok) reasons.push(...voiceLint.reasons);

  // 4. Anti-spam / cadence / cross-character business cooldown
  let noSpamAnomalies = true;
  const DAY_MS = 24 * 3_600_000;
  const TWO_WEEKS_MS = 14 * DAY_MS;

  if (input.lastCharacterPostAt && input.scheduledPostAt - input.lastCharacterPostAt < DAY_MS) {
    noSpamAnomalies = false;
    reasons.push('Character already posted within the last 24h (max 1 public action/day)');
  }
  if (
    input.platform === 'review_draft' &&
    input.lastCharacterReviewAt &&
    input.scheduledPostAt - input.lastCharacterReviewAt < TWO_WEEKS_MS
  ) {
    noSpamAnomalies = false;
    reasons.push('Review cadence too frequent (require >= 14 days between reviews per character)');
  }
  if (
    input.lastFleetBusinessTouchAt &&
    input.scheduledPostAt - input.lastFleetBusinessTouchAt < TWO_WEEKS_MS
  ) {
    noSpamAnomalies = false;
    reasons.push('Another character touched this same business within the last 14 days (business cooldown)');
  }

  const pass = groundedInLog && timestampAndLocationMatch && authenticLocalVoice && noSpamAnomalies;
  let decision: SelfCheckDecision = 'approve_draft';
  if (!pass) {
    if (!groundedInLog || !noSpamAnomalies) {
      decision = 'skip';
    } else if (!authenticLocalVoice) {
      decision = 'rewrite';
    } else {
      decision = 'delay';
    }
  }

  return {
    pass,
    decision,
    checks: {
      groundedInLog,
      timestampAndLocationMatch,
      authenticLocalVoice,
      noSpamAnomalies,
    },
    reasons,
  };
}
