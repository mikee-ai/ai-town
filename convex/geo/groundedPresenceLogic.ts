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

import {
  buildCharacterMultiDayHistory,
  type LocationHubInput,
  type LocationResidentInput,
  type LocationVisitSegment,
} from './locationHistoryLogic';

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
  lastCharacterBusinessTouchAt?: number;
  duplicateVisitId?: boolean;
  requireGroundingTokens?: boolean;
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

const HUB_SUBREDDITS: Record<string, string[]> = {
  asheville: ['r/asheville', 'r/NorthCarolina'],
  ballantyne: ['r/Charlotte', 'r/NorthCarolina'],
  dilworth: ['r/Charlotte', 'r/NorthCarolina'],
  'lake-norman': ['r/lakenorman', 'r/Charlotte', 'r/NorthCarolina'],
  monroe: ['r/Charlotte', 'r/NorthCarolina'],
  weddington: ['r/Charlotte', 'r/NorthCarolina'],
  beaufort: ['r/beaufort', 'r/SouthCarolina'],
  bluffton: ['r/bluffton', 'r/SouthCarolina'],
  charleston: ['r/charleston', 'r/SouthCarolina'],
  columbia: ['r/ColumbiYEAH', 'r/SouthCarolina'],
  'fort-mill': ['r/fortmill', 'r/Charlotte', 'r/SouthCarolina'],
  greenville: ['r/greenville', 'r/SouthCarolina'],
  'mount-pleasant': ['r/charleston', 'r/SouthCarolina'],
  spartanburg: ['r/spartanburg', 'r/SouthCarolina'],
  summerville: ['r/summerville', 'r/charleston', 'r/SouthCarolina'],
};

export function resolveHubSubreddits(hubSlug = 'charlotte'): string[] {
  const key = (hubSlug || 'charlotte').trim().toLowerCase();
  if (HUB_SUBREDDITS[key]) return [...HUB_SUBREDDITS[key]];
  if (key.endsWith('-sc')) {
    const clean = key.slice(0, -3).replace(/[^a-z0-9]/g, '');
    return clean ? [`r/${clean}`, 'r/SouthCarolina'] : ['r/SouthCarolina'];
  }
  if (key.endsWith('-nc')) {
    const clean = key.slice(0, -3).replace(/[^a-z0-9]/g, '');
    return clean ? [`r/${clean}`, 'r/NorthCarolina'] : ['r/NorthCarolina'];
  }
  return ['r/Charlotte', 'r/NorthCarolina'];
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

  return {
    channelNumber,
    casing,
    lengthStyle,
    typoQuirk,
    ratingBias,
    chronotype,
    activeHourStart,
    activeHourEnd,
    preferredSubreddits: resolveHubSubreddits(hubSlug),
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

const LENGTH_MAX_CHARS: Record<VoiceProfile['lengthStyle'], number> = {
  short: 280,
  medium: 600,
  rambling: 1600,
};

const GROUNDING_STOP_WORDS = new Set([
  'with',
  'from',
  'that',
  'this',
  'near',
  'before',
  'after',
  'around',
  'their',
  'there',
  'stopped',
  'visited',
  'went',
  'some',
  'time',
  'minutes',
  'hours',
  'morning',
  'afternoon',
  'evening',
  'earlier',
  'today',
  'local',
]);

export function isDraftGroundedInVisit(draftText: string, visit: LoggedVisit): boolean {
  const source = `${visit.placeName} ${visit.activityDetail}`
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !GROUNDING_STOP_WORDS.has(w));
  if (source.length === 0) return true;
  const draftTokens = (draftText || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 4);
  for (const dt of draftTokens) {
    for (const st of source) {
      if (dt === st || dt.slice(0, 4) === st.slice(0, 4)) {
        return true;
      }
    }
  }
  return false;
}

export function lintAuthenticCopy(
  text: string,
  recentFleetTexts: string[] = [],
  voice?: Pick<VoiceProfile, 'casing' | 'lengthStyle'>,
  visit?: LoggedVisit | null,
  requireGroundingTokens = false,
): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const trimmed = (text ?? '').trim();
  if (trimmed.length < 15) {
    reasons.push('Draft text is too short to be a grounded local post');
  }
  if (voice) {
    const maxChars = LENGTH_MAX_CHARS[voice.lengthStyle] ?? 600;
    if (trimmed.length > maxChars) {
      reasons.push(`Draft length (${trimmed.length} chars) exceeds ${voice.lengthStyle} limit (${maxChars})`);
    }
    if (voice.casing === 'lowercase') {
      const letters = trimmed.replace(/[^a-zA-Z]/g, '');
      const upperLetters = trimmed.replace(/[^A-Z]/g, '');
      const allCapsWords = (trimmed.match(/\b[A-Z]{3,}\b/g) ?? []).length;
      const capitalizedWords = (trimmed.match(/\b[A-Z][a-z]{1,}\b/g) ?? []).length;
      if (
        allCapsWords >= 2 ||
        (letters.length >= 10 && upperLetters.length / letters.length > 0.25) ||
        capitalizedWords >= 4
      ) {
        reasons.push('Draft casing conflicts with lowercase voice profile (avoid ALL-CAPS or heavy title-case)');
      }
    }
  }
  for (const p of FORBIDDEN_SLOP_PATTERNS) {
    if (p.re.test(trimmed)) {
      reasons.push(`Contains forbidden ${p.label}`);
    }
  }
  if (requireGroundingTokens && visit && !isDraftGroundedInVisit(trimmed, visit)) {
    reasons.push('Draft text is not grounded in the recorded visit placeName or activityDetail');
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

  // 3. Authentic local voice, rating, casing, length & anti-slop
  const voiceLint = lintAuthenticCopy(
    input.draftText,
    input.recentFleetTexts ?? [],
    input.voice,
    input.visit,
    Boolean(input.requireGroundingTokens),
  );
  let authenticLocalVoice = voiceLint.ok;
  if (!voiceLint.ok) reasons.push(...voiceLint.reasons);

  if (input.rating !== undefined) {
    if (!Number.isFinite(input.rating) || !Number.isInteger(input.rating) || input.rating < 1 || input.rating > 5) {
      authenticLocalVoice = false;
      reasons.push(`Invalid review rating (${input.rating}); must be an integer 1..5`);
    }
  }

  // 4. Anti-spam / cadence / cross-character & same-character business cooldown
  let noSpamAnomalies = true;
  const DAY_MS = 24 * 3_600_000;
  const TWO_WEEKS_MS = 14 * DAY_MS;

  if (input.lastCharacterPostAt !== undefined && input.scheduledPostAt - input.lastCharacterPostAt < DAY_MS) {
    noSpamAnomalies = false;
    reasons.push('24h posting cap: character already posted within the last 24h (max 1 public action/day)');
  }
  if (
    input.platform === 'review_draft' &&
    input.lastCharacterReviewAt !== undefined &&
    input.scheduledPostAt - input.lastCharacterReviewAt < TWO_WEEKS_MS
  ) {
    noSpamAnomalies = false;
    reasons.push('Review cadence too frequent (require >= 14 days between reviews per character)');
  }
  if (input.duplicateVisitId) {
    noSpamAnomalies = false;
    reasons.push('Character already posted about this visit/business within the last 14 days (duplicate visitId)');
  }
  if (
    input.lastCharacterBusinessTouchAt !== undefined &&
    input.scheduledPostAt - input.lastCharacterBusinessTouchAt < TWO_WEEKS_MS
  ) {
    noSpamAnomalies = false;
    reasons.push('Character already posted about this visit/business within the last 14 days (same-character cooldown)');
  }
  if (
    input.lastFleetBusinessTouchAt !== undefined &&
    input.scheduledPostAt - input.lastFleetBusinessTouchAt < TWO_WEEKS_MS
  ) {
    noSpamAnomalies = false;
    reasons.push('14-day fleet business cooldown: another character touched this same business within the last 14 days');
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

export interface RecordedLocationCheckpoint {
  timestampMs: number;
  lat: number;
  lng: number;
  placeName: string;
  address?: string;
  semanticType: string;
  activityType: string;
  source?: string;
  routeId?: string;
  deviceId?: string;
}

export interface ExtractVisitsInput {
  resident: LocationResidentInput & {
    hubSlug: string;
    channelNumber?: number;
    homeName: string;
    homeLat: number;
    homeLng: number;
  };
  hub: LocationHubInput;
  recordedRows: RecordedLocationCheckpoint[];
  nowMs: number;
  simMin?: number;
  existingVisitIds?: Set<string>;
  daysCount?: number;
}

export interface ExtractedVisitCandidate {
  visit: LoggedVisit;
  draftText: string;
  platform: PresencePlatform;
  scheduledPostAt: number;
  localHour: number;
}

const TOWN_EPOCH_MS = Date.UTC(2026, 10, 1, 0, 0, 0);

function easternMinuteFromEpoch(nowMs: number): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(nowMs));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const days = Math.round((Date.UTC(get('year'), get('month') - 1, get('day')) - TOWN_EPOCH_MS) / 86_400_000);
  return days * 1440 + (get('hour') % 24) * 60 + get('minute');
}

function slugifyPlaceKey(placeName: string): string {
  const slug = placeName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'local-spot';
}

function mapKindToPlaceCategory(kindRaw: string | undefined, placeName: string): PlaceCategory {
  const k = `${kindRaw ?? ''} ${placeName}`.toLowerCase();
  if (/\b(cafe|coffee|espresso|roast|bakery|bagel|tea)\b/.test(k)) return 'cafe';
  if (/\b(restaurant|diner|bistro|grill|kitchen|pizza|taco|bar|pub|tavern|bbq|deli)\b/.test(k)) return 'restaurant';
  if (/\b(shop|market|grocery|store|book|boutique|hardware|pharmacy|florist)\b/.test(k)) return 'shop';
  if (/\b(trail|greenway|hike)\b/.test(k)) return 'trail';
  if (/\b(park|garden|lake|beach|plaza|square)\b/.test(k)) return 'park';
  if (/\b(venue|museum|gallery|theater|library|community|culture|gym|studio|office|hall)\b/.test(k)) return 'venue';
  return 'other';
}

export function synthesizeGroundedDraftText(
  visit: LoggedVisit,
  voice: VoiceProfile,
  cityName = 'town',
): string {
  const h = fnv1a(`draft:${visit.visitId}:${voice.channelNumber}`);
  const place = visit.placeName.trim();
  const detail = visit.activityDetail.trim().replace(/[.!?]+$/, '');
  const detailHasPlace = detail.toLowerCase().includes(place.toLowerCase());
  const shortTemplates = detailHasPlace
    ? [
        `Earlier today: ${detail}.`,
        `Stopped over at ${place} earlier — ${detail}.`,
        `Spent a quiet stretch at ${place}, ${detail}.`,
      ]
    : [
        `Stopped by ${place} earlier, ${detail}.`,
        `Spent a bit of time at ${place} in ${cityName} — ${detail}.`,
        `Dropped into ${place} today and ${detail}.`,
      ];
  const mediumTemplates = detailHasPlace
    ? [
        `Made it over to ${place} in ${cityName} today. ${detail}.`,
        `Got out to ${place} for a bit earlier — ${detail} before heading back.`,
        `Spent part of the day at ${place}; ${detail}.`,
      ]
    : [
        `Stopped into ${place} in ${cityName} earlier today — ${detail}.`,
        `Picked up a quick break at ${place} (${detail}) before getting back to the neighborhood.`,
        `Dropped by ${place} earlier and ${detail}, nice steady pace around ${cityName}.`,
      ];
  const ramblingTemplates = [
    `Took a walk over to ${place} around ${cityName} earlier today and stayed awhile — ${detail}. Glad I got out of the house for a bit before heading back home.`,
    `Made a point to get over to ${place} in ${cityName} today. Ended up spending a good stretch there: ${detail}, then walked back through the neighborhood.`,
  ];

  const pool =
    voice.lengthStyle === 'short'
      ? shortTemplates
      : voice.lengthStyle === 'rambling'
        ? ramblingTemplates
        : mediumTemplates;
  let text = pool[h % pool.length];
  if (voice.casing === 'lowercase') {
    text = text.toLowerCase();
  }
  const maxLen = LENGTH_MAX_CHARS[voice.lengthStyle] ?? 600;
  if (text.length > maxLen) {
    text = text.slice(0, maxLen - 1).trimEnd();
  }
  return text;
}

export function extractEligibleVisitsFromLocationHistory(
  input: ExtractVisitsInput,
): ExtractedVisitCandidate[] {
  const { resident, hub, recordedRows, nowMs, existingVisitIds } = input;
  const channelNumber = resident.channelNumber ?? 0;
  const voice = deriveVoiceProfile(channelNumber, resident.hubSlug || hub.slug);
  const simMin = input.simMin ?? easternMinuteFromEpoch(nowMs);
  const scheduleDays = buildCharacterMultiDayHistory({
    resident,
    hub,
    simMin,
    daysCount: input.daysCount ?? 14,
  });
  const scheduleVisits: LocationVisitSegment[] = [];
  for (const d of scheduleDays) {
    for (const v of d.visits) {
      if (v.semanticType !== 'TYPE_HOME') scheduleVisits.push(v);
    }
  }

  const normHome = (resident.homeName || '').trim().toLowerCase();
  const MAX_AGE_MS = 14 * 86_400_000;
  const filtered = recordedRows
    .filter((r) => {
      if (r.semanticType === 'TYPE_HOME' || r.semanticType === 'WALKING') return false;
      if (r.activityType === 'WALKING' || r.activityType === 'IN_VEHICLE') return false;
      const p = (r.placeName || '').trim();
      if (!p || p.startsWith('En route to ')) return false;
      if (normHome && p.toLowerCase() === normHome) return false;
      if (nowMs - r.timestampMs > MAX_AGE_MS || r.timestampMs > nowMs + 5 * 60_000) return false;
      return true;
    })
    .sort((a, b) => a.timestampMs - b.timestampMs);

  const MAX_GAP_MS = 3 * 3_600_000;
  type Span = {
    placeName: string;
    normName: string;
    address?: string;
    lat: number;
    lng: number;
    rows: RecordedLocationCheckpoint[];
    startedAt: number;
    endedAt: number;
  };
  const spans: Span[] = [];
  for (const row of filtered) {
    const placeName = row.placeName.trim();
    const normName = placeName.toLowerCase();
    const prev = spans[spans.length - 1];
    if (prev && prev.normName === normName && row.timestampMs - prev.endedAt <= MAX_GAP_MS) {
      prev.rows.push(row);
      prev.endedAt = row.timestampMs;
      if (!prev.address && row.address) prev.address = row.address;
    } else {
      spans.push({
        placeName,
        normName,
        address: row.address,
        lat: row.lat,
        lng: row.lng,
        rows: [row],
        startedAt: row.timestampMs,
        endedAt: row.timestampMs,
      });
    }
  }

  // Evaluate newest visits first
  spans.reverse();

  const out: ExtractedVisitCandidate[] = [];
  for (const span of spans) {
    const hubPlace =
      hub.places.find((p) => p.name.trim().toLowerCase() === span.normName) ??
      hub.places.find((p) => haversineKm(span.lat, span.lng, p.lat, p.lng) <= 0.15);

    let matchedSchedule: LocationVisitSegment | undefined;
    let bestDiff = Infinity;
    for (const sv of scheduleVisits) {
      if (sv.placeName.trim().toLowerCase() !== span.normName) continue;
      const diff = Math.min(
        Math.abs(span.startedAt - sv.startTimeMs),
        Math.abs(span.endedAt - sv.endTimeMs),
      );
      if (diff <= 4 * 3_600_000 && diff < bestDiff) {
        bestDiff = diff;
        matchedSchedule = sv;
      }
    }

    const placeKey = hubPlace?.id ?? matchedSchedule?.placeId ?? slugifyPlaceKey(span.placeName);
    const placeName = hubPlace?.name ?? span.placeName;
    const category = mapKindToPlaceCategory(
      hubPlace?.kind ?? matchedSchedule?.kind,
      placeName,
    );

    let startedAt = span.startedAt;
    let endedAt = span.endedAt;
    if (
      span.rows.length === 1 &&
      matchedSchedule &&
      span.startedAt >= matchedSchedule.startTimeMs - 15 * 60_000 &&
      span.startedAt <= matchedSchedule.endTimeMs + 15 * 60_000
    ) {
      startedAt = matchedSchedule.startTimeMs;
      endedAt = Math.min(nowMs, matchedSchedule.endTimeMs);
    }

    const visitId = `lh:${channelNumber}:${placeKey}:${startedAt}`;
    if (existingVisitIds?.has(visitId)) continue;

    let activityDetail = matchedSchedule?.activity?.trim()
      ? `${matchedSchedule.activity.trim()} at ${placeName}`
      : span.address?.trim()
        ? `visited ${placeName} at ${span.address.trim()}`
        : `stopped by ${placeName} in ${hub.city}, ${hub.state}`;
    if (activityDetail.trim().length < 12) {
      activityDetail = `${activityDetail.trim()} in ${hub.city}, ${hub.state}`;
    }

    const visit: LoggedVisit = {
      visitId,
      placeKey,
      placeName,
      category,
      startedAt,
      endedAt,
      lat: span.lat,
      lng: span.lng,
      activityDetail,
    };

    const draftText = synthesizeGroundedDraftText(visit, voice, hub.city);
    const scheduledPostAt = Math.max(nowMs, endedAt + 2.5 * 3_600_000);
    out.push({
      visit,
      draftText,
      platform: 'local_feed',
      scheduledPostAt,
      localHour: voice.activeHourStart,
    });
  }

  return out;
}
