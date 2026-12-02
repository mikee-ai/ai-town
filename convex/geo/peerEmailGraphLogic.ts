/**
 * Pure Neighbor / Hub-Aware Peer Email Graph Engine (zero Convex runtime imports).
 *
 * Ranks internal `@aitown.tv` residents as organic peer-correspondence candidates:
 *   - Same hub (+40) > immediate neighbor hub (+20) > distant cross-hub (+5)
 *   - Weighted by relationship affinity + 0.5 * familiarity
 *   - Enforces self, retired/inactive, quarantined-computer, and bidirectional
 *     24-hour pair-cooldown exclusions
 *   - Strictly emits `chXXXX@aitown.tv` internal addresses only
 */

import { CAROLINAS_HUB_LOCATIONS, haversineKm } from './localFeedsLogic';

export const PEER_EMAIL_COOLDOWN_MS = 24 * 3_600_000;
export const DEFAULT_PEER_LIMIT = 10;
export const MAX_PEER_LIMIT = 50;
export const MAX_CHANNEL_NUMBER = 1620;
export const NEIGHBOR_HUB_RADIUS_KM = 110;
export const INTERNAL_EMAIL_DOMAIN = 'aitown.tv';

export const CHANNEL_EMAIL_RE = /^ch\d{4}@aitown\.tv$/;

const LOCAL_PART_RE = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;

/**
 * Curated adjacency map across all 15 seeded Carolinas hubs plus `charlotte` and
 * `raleigh` regional aliases.
 */
export const HUB_NEIGHBORS: Record<string, readonly string[]> = {
  asheville: ['greenville', 'spartanburg'],
  ballantyne: ['dilworth', 'weddington', 'fort-mill', 'monroe', 'charlotte', 'lake-norman'],
  beaufort: ['bluffton', 'charleston', 'summerville', 'mount-pleasant'],
  bluffton: ['beaufort', 'charleston'],
  charleston: ['mount-pleasant', 'summerville', 'beaufort', 'bluffton'],
  columbia: ['fort-mill', 'summerville', 'spartanburg'],
  dilworth: ['ballantyne', 'charlotte', 'lake-norman', 'weddington', 'fort-mill', 'monroe'],
  'fort-mill': ['ballantyne', 'dilworth', 'weddington', 'charlotte', 'monroe', 'columbia', 'spartanburg'],
  greenville: ['spartanburg', 'asheville'],
  'lake-norman': ['dilworth', 'charlotte', 'ballantyne'],
  monroe: ['weddington', 'ballantyne', 'fort-mill', 'dilworth', 'charlotte'],
  'mount-pleasant': ['charleston', 'summerville', 'beaufort'],
  spartanburg: ['greenville', 'asheville', 'fort-mill', 'columbia'],
  summerville: ['charleston', 'mount-pleasant', 'beaufort', 'columbia'],
  weddington: ['ballantyne', 'monroe', 'dilworth', 'fort-mill', 'charlotte'],
  charlotte: ['dilworth', 'ballantyne', 'lake-norman', 'weddington', 'fort-mill', 'monroe', 'raleigh'],
  raleigh: ['charlotte', 'columbia'],
};

const HUB_LOCATION_BY_SLUG = new Map(
  CAROLINAS_HUB_LOCATIONS.map((hub) => [hub.slug.toLowerCase(), hub]),
);

export type PeerReason =
  | 'same_hub_relationship'
  | 'same_hub'
  | 'neighbor_hub'
  | 'cross_hub';

export interface PeerResidentInput {
  channelNumber: number;
  idx: number;
  hubSlug: string;
  name: string;
  status?: string;
}

export interface PeerRelationshipInput {
  hubSlug?: string;
  aIdx?: number;
  bIdx?: number;
  fromChannel?: number;
  toChannel?: number;
  label?: string;
  affinity?: number;
  familiarity?: number;
}

export interface PeerTouchRecord {
  channelNumber: number;
  peerAddress?: string;
  fromAddress?: string;
  toAddress?: string;
  createdAt: number;
  status?: string;
}

export interface PeerCandidate {
  channelNumber: number;
  email: string;
  name: string;
  hubSlug: string;
  sameHub: boolean;
  score: number;
  relationshipLabel: string;
  reason: PeerReason;
  cooldownRemainingMs: 0;
}

export interface CooldownBlockedPeer {
  channelNumber: number;
  email: string;
  cooldownRemainingMs: number;
  reason: 'pair_cooldown_active';
}

export interface ScoreAndRankPeersInput {
  sourceResident: PeerResidentInput;
  residents: readonly PeerResidentInput[];
  relationships?: readonly PeerRelationshipInput[];
  quarantinedChannels?: ReadonlySet<number> | readonly number[];
  outboxRows?: readonly PeerTouchRecord[];
  commsRows?: readonly PeerTouchRecord[];
  pairTouchMsByPeer?: ReadonlyMap<number, number>;
  extraHubLocations?: ReadonlyArray<{ slug: string; lat?: number; lng?: number }>;
  includeCrossHub?: boolean;
  limit?: number;
  cooldownMs?: number;
  nowMs?: number;
}

export interface ScoreAndRankPeersResult {
  peers: PeerCandidate[];
  blockedByCooldown: CooldownBlockedPeer[];
}

export function normalizeHubSlug(hubSlug: string | undefined | null): string {
  return typeof hubSlug === 'string' ? hubSlug.trim().toLowerCase() : '';
}

export function formatInternalChannelEmail(channelNumber: number): string {
  if (!Number.isInteger(channelNumber) || channelNumber < 1 || channelNumber > 9999) {
    throw new Error(`Invalid channel number "${channelNumber}" for internal @aitown.tv email`);
  }
  return `ch${String(channelNumber).padStart(4, '0')}@${INTERNAL_EMAIL_DOMAIN}`;
}

/**
 * Strictly validates that `addr` is a single internal `@aitown.tv` email address
 * with no whitespace, control characters, multi-recipient separators, or angle brackets.
 */
export function isInternalAitownEmail(addr: string): boolean {
  if (typeof addr !== 'string') return false;
  if (/[\r\n\u0000-\u001f\u007f,;<>\s]/.test(addr)) return false;
  const normalized = addr.toLowerCase();
  const parts = normalized.split('@');
  if (parts.length !== 2) return false;
  const [local, domain] = parts;
  if (!local || local.length > 64 || domain !== INTERNAL_EMAIL_DOMAIN) return false;
  return LOCAL_PART_RE.test(local);
}

/**
 * Stricter check requiring canonical peer-suggestion syntax `^ch\d{4}@aitown\.tv$`.
 */
export function isChannelAitownEmail(addr: string): boolean {
  return isInternalAitownEmail(addr) && CHANNEL_EMAIL_RE.test(addr.toLowerCase());
}

/**
 * Extracts a valid resident channel number `1..1620` from an internal `@aitown.tv`
 * mailbox address (e.g. `ch0110@aitown.tv` or `alex.ch0110@aitown.tv`).
 */
export function parseChannelEmail(addr: string | undefined | null): number | null {
  if (typeof addr !== 'string') return null;
  const trimmed = addr.trim();
  if (!isInternalAitownEmail(trimmed)) return null;
  const match = trimmed.toLowerCase().match(/^(?:[a-z0-9._+-]+\.)?ch0*(\d{1,4})@aitown\.tv$/);
  if (!match) return null;
  const ch = Number(match[1]);
  if (!Number.isInteger(ch) || ch < 1 || ch > MAX_CHANNEL_NUMBER) return null;
  return ch;
}

export function clampPeerLimit(limit?: number | null): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) {
    return DEFAULT_PEER_LIMIT;
  }
  return Math.max(1, Math.min(MAX_PEER_LIMIT, Math.floor(limit)));
}

export function isNeighborHub(
  srcHubRaw: string,
  peerHubRaw: string,
  extraHubLocations?: ReadonlyArray<{ slug: string; lat?: number; lng?: number }>,
): boolean {
  const srcHub = normalizeHubSlug(srcHubRaw);
  const peerHub = normalizeHubSlug(peerHubRaw);
  if (!srcHub || !peerHub || srcHub === peerHub) return false;

  const curated = HUB_NEIGHBORS[srcHub];
  if (curated && curated.includes(peerHub)) return true;

  const reverseCurated = HUB_NEIGHBORS[peerHub];
  if (reverseCurated && reverseCurated.includes(srcHub)) return true;

  const srcExtra = extraHubLocations?.find((h) => normalizeHubSlug(h.slug) === srcHub);
  const peerExtra = extraHubLocations?.find((h) => normalizeHubSlug(h.slug) === peerHub);
  const srcLoc = HUB_LOCATION_BY_SLUG.get(srcHub) ?? srcExtra;
  const peerLoc = HUB_LOCATION_BY_SLUG.get(peerHub) ?? peerExtra;
  if (
    srcLoc &&
    peerLoc &&
    typeof srcLoc.lat === 'number' &&
    typeof srcLoc.lng === 'number' &&
    typeof peerLoc.lat === 'number' &&
    typeof peerLoc.lng === 'number' &&
    Number.isFinite(srcLoc.lat) &&
    Number.isFinite(srcLoc.lng) &&
    Number.isFinite(peerLoc.lat) &&
    Number.isFinite(peerLoc.lng)
  ) {
    return haversineKm(srcLoc.lat, srcLoc.lng, peerLoc.lat, peerLoc.lng) <= NEIGHBOR_HUB_RADIUS_KM;
  }
  return false;
}

export function getNeighborHubSlugs(
  srcHubRaw: string,
  extraHubLocations?: ReadonlyArray<{ slug: string; lat?: number; lng?: number }>,
): string[] {
  const srcHub = normalizeHubSlug(srcHubRaw);
  if (!srcHub) return [];

  const result = new Set<string>();
  for (const neighbor of HUB_NEIGHBORS[srcHub] ?? []) {
    if (neighbor && neighbor !== srcHub) result.add(neighbor);
  }
  for (const [slug, neighbors] of Object.entries(HUB_NEIGHBORS)) {
    if (slug !== srcHub && neighbors.includes(srcHub)) {
      result.add(slug);
    }
  }

  const srcLoc = HUB_LOCATION_BY_SLUG.get(srcHub);
  if (srcLoc) {
    for (const loc of CAROLINAS_HUB_LOCATIONS) {
      const slug = normalizeHubSlug(loc.slug);
      if (slug && slug !== srcHub && haversineKm(srcLoc.lat, srcLoc.lng, loc.lat, loc.lng) <= NEIGHBOR_HUB_RADIUS_KM) {
        result.add(slug);
      }
    }
  }

  if (extraHubLocations) {
    const srcExtra = extraHubLocations.find((h) => normalizeHubSlug(h.slug) === srcHub);
    const refLat = srcLoc?.lat ?? srcExtra?.lat;
    const refLng = srcLoc?.lng ?? srcExtra?.lng;
    if (typeof refLat === 'number' && typeof refLng === 'number' && Number.isFinite(refLat) && Number.isFinite(refLng)) {
      for (const h of extraHubLocations) {
        const slug = normalizeHubSlug(h.slug);
        if (
          slug &&
          slug !== srcHub &&
          typeof h.lat === 'number' &&
          typeof h.lng === 'number' &&
          Number.isFinite(h.lat) &&
          Number.isFinite(h.lng) &&
          haversineKm(refLat, refLng, h.lat, h.lng) <= NEIGHBOR_HUB_RADIUS_KM
        ) {
          result.add(slug);
        }
      }
    }
  }

  return Array.from(result);
}

function recordTouch(
  touchMap: Map<number, number>,
  peerCh: number | null,
  createdAt: number,
  srcCh: number,
): void {
  if (peerCh === null || peerCh === srcCh || !Number.isFinite(createdAt)) return;
  const prev = touchMap.get(peerCh);
  if (prev === undefined || createdAt > prev) {
    touchMap.set(peerCh, createdAt);
  }
}

export function buildPairTouchMap(
  srcCh: number,
  outboxRows: readonly PeerTouchRecord[] = [],
  commsRows: readonly PeerTouchRecord[] = [],
  initialMap?: ReadonlyMap<number, number>,
): Map<number, number> {
  const touchMap = new Map<number, number>();
  if (initialMap) {
    for (const [peerCh, ts] of initialMap.entries()) {
      recordTouch(touchMap, peerCh, ts, srcCh);
    }
  }

  for (const row of outboxRows) {
    if (!row || row.status === 'cancelled') continue;
    const createdAt = Number(row.createdAt);
    if (!Number.isFinite(createdAt)) continue;
    const toCh = parseChannelEmail(row.toAddress);
    if (row.channelNumber === srcCh && toCh !== null) {
      recordTouch(touchMap, toCh, createdAt, srcCh);
    } else if (row.channelNumber !== srcCh && toCh === srcCh) {
      recordTouch(touchMap, row.channelNumber, createdAt, srcCh);
    }
  }

  for (const row of commsRows) {
    if (!row) continue;
    const createdAt = Number(row.createdAt);
    if (!Number.isFinite(createdAt)) continue;
    const peerChFromAddr =
      parseChannelEmail(row.peerAddress) ?? parseChannelEmail(row.fromAddress);
    if (row.channelNumber === srcCh && peerChFromAddr !== null) {
      recordTouch(touchMap, peerChFromAddr, createdAt, srcCh);
    } else if (row.channelNumber !== srcCh && peerChFromAddr === srcCh) {
      recordTouch(touchMap, row.channelNumber, createdAt, srcCh);
    }
  }

  return touchMap;
}

function findRelationshipForPair(
  relationships: readonly PeerRelationshipInput[],
  src: PeerResidentInput,
  peer: PeerResidentInput,
): PeerRelationshipInput | undefined {
  const srcHub = normalizeHubSlug(src.hubSlug);
  const peerHub = normalizeHubSlug(peer.hubSlug);
  let best: PeerRelationshipInput | undefined;
  let bestWeight = -Infinity;

  for (const rel of relationships) {
    if (!rel) continue;
    let matches = false;
    if (rel.fromChannel !== undefined && rel.toChannel !== undefined) {
      matches =
        (rel.fromChannel === src.channelNumber && rel.toChannel === peer.channelNumber) ||
        (rel.fromChannel === peer.channelNumber && rel.toChannel === src.channelNumber);
    } else if (rel.aIdx !== undefined && rel.bIdx !== undefined) {
      const relHub = normalizeHubSlug(rel.hubSlug ?? srcHub);
      matches =
        relHub === srcHub &&
        peerHub === srcHub &&
        ((rel.aIdx === src.idx && rel.bIdx === peer.idx) ||
          (rel.aIdx === peer.idx && rel.bIdx === src.idx));
    }
    if (!matches) continue;
    const weight = (Number(rel.affinity) || 0) + 0.5 * (Number(rel.familiarity) || 0);
    if (!best || weight > bestWeight) {
      best = rel;
      bestWeight = weight;
    }
  }

  return best;
}

function isExcludedStatus(status: string | undefined): boolean {
  const norm = typeof status === 'string' ? status.trim().toLowerCase() : '';
  return norm === 'retired' || norm === 'inactive';
}

export function scoreAndRankPeers(input: ScoreAndRankPeersInput): ScoreAndRankPeersResult {
  const src = input.sourceResident;
  const srcCh = src.channelNumber;
  const srcHub = normalizeHubSlug(src.hubSlug);
  const includeCrossHub = input.includeCrossHub !== false;
  const limit = clampPeerLimit(input.limit);
  const cooldownMs =
    typeof input.cooldownMs === 'number' && Number.isFinite(input.cooldownMs)
      ? Math.max(0, input.cooldownMs)
      : PEER_EMAIL_COOLDOWN_MS;
  const nowMs =
    typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();

  const quarantinedSet =
    input.quarantinedChannels instanceof Set
      ? input.quarantinedChannels
      : new Set<number>(input.quarantinedChannels ?? []);

  const touchMap = buildPairTouchMap(
    srcCh,
    input.outboxRows,
    input.commsRows,
    input.pairTouchMsByPeer,
  );

  const relationships = input.relationships ?? [];
  const seenChannels = new Set<number>();
  const candidates: PeerCandidate[] = [];
  const blockedByCooldown: CooldownBlockedPeer[] = [];

  for (const peer of input.residents) {
    if (!peer || !Number.isInteger(peer.channelNumber)) continue;
    const peerCh = peer.channelNumber;
    if (peerCh < 1 || peerCh > MAX_CHANNEL_NUMBER) continue;
    if (peerCh === srcCh) continue;
    if (seenChannels.has(peerCh)) continue;
    seenChannels.add(peerCh);

    if (isExcludedStatus(peer.status)) continue;
    if (quarantinedSet.has(peerCh)) continue;

    const peerHub = normalizeHubSlug(peer.hubSlug);
    const sameHub = peerHub === srcHub;
    if (!includeCrossHub && !sameHub) continue;

    const email = formatInternalChannelEmail(peerCh);
    if (!isChannelAitownEmail(email)) continue;

    const lastTouch = touchMap.get(peerCh);
    if (lastTouch !== undefined && cooldownMs > 0) {
      const remainingMs = cooldownMs - (nowMs - lastTouch);
      if (remainingMs > 0) {
        blockedByCooldown.push({
          channelNumber: peerCh,
          email,
          cooldownRemainingMs: remainingMs,
          reason: 'pair_cooldown_active',
        });
        continue;
      }
    }

    const neighborHub = !sameHub && isNeighborHub(srcHub, peerHub, input.extraHubLocations);
    const rel = sameHub ? findRelationshipForPair(relationships, src, peer) : undefined;
    const affinity = Number(rel?.affinity ?? 0);
    const familiarity = Number(rel?.familiarity ?? 0);
    const baseHubScore = sameHub ? 40 : neighborHub ? 20 : 5;
    const rawScore =
      baseHubScore +
      (Number.isFinite(affinity) ? affinity : 0) +
      0.5 * (Number.isFinite(familiarity) ? familiarity : 0);
    const score = Math.round(rawScore * 100) / 100;

    const reason: PeerReason =
      sameHub && rel
        ? 'same_hub_relationship'
        : sameHub
          ? 'same_hub'
          : neighborHub
            ? 'neighbor_hub'
            : 'cross_hub';

    candidates.push({
      channelNumber: peerCh,
      email,
      name: String(peer.name ?? `Channel ${peerCh}`),
      hubSlug: String(peer.hubSlug ?? peerHub),
      sameHub,
      score,
      relationshipLabel:
        typeof rel?.label === 'string' && rel.label.trim() ? rel.label.trim() : 'resident',
      reason,
      cooldownRemainingMs: 0,
    });
  }

  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.channelNumber - b.channelNumber;
  });

  blockedByCooldown.sort((a, b) => a.channelNumber - b.channelNumber);

  return {
    peers: candidates.slice(0, limit),
    blockedByCooldown,
  };
}
