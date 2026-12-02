import { v } from 'convex/values';
import { query, type DatabaseReader } from '../_generated/server';
import { requireAdminToken } from './admin';
import { CAROLINAS_HUB_LOCATIONS } from './localFeedsLogic';
import { resolveChannelNumber } from './locationHistoryLogic';
import {
  buildPairTouchMap,
  clampPeerLimit,
  getNeighborHubSlugs,
  MAX_CHANNEL_NUMBER,
  normalizeHubSlug,
  PEER_EMAIL_COOLDOWN_MS,
  scoreAndRankPeers,
  type CooldownBlockedPeer,
  type PeerCandidate,
  type PeerRelationshipInput,
  type PeerResidentInput,
  type PeerTouchRecord,
} from './peerEmailGraphLogic';

const MAX_OUTBOX_COOLDOWN_SCAN = 2000;
const MAX_SRC_COMMS_SCAN = 200;
const MAX_PEER_COMMS_CHECK = 150;
const MAX_PEER_COMMS_PER_CHANNEL = 50;
const MAX_RELATIONSHIPS_SCAN = 1000;
const BOUNDED_EMPTY_HUB_FALLBACK_TAKE = 200;

export interface PeerEmailQueryArgs {
  channelNumber?: number;
  ch?: number;
  limit?: number;
  includeCrossHub?: boolean;
  cooldownMs?: number;
  nowMs?: number;
}

export interface PeerEmailGraphResponse {
  ok: true;
  channelNumber: number;
  peers: PeerCandidate[];
  suggestions: PeerCandidate[];
  blockedByCooldown: CooldownBlockedPeer[];
  count: number;
}

function validateChannelNumber(rawChannel: unknown): number {
  if (
    typeof rawChannel !== 'number' ||
    !Number.isFinite(rawChannel) ||
    !Number.isInteger(rawChannel) ||
    rawChannel <= 0
  ) {
    throw new Error('Invalid channel number');
  }
  if (rawChannel > MAX_CHANNEL_NUMBER) {
    throw new Error(`Resident not found for channel ${rawChannel}`);
  }
  return rawChannel;
}

function toPeerResidentInput(
  doc: any,
  hubBySlug: Map<string, any>,
): PeerResidentInput | null {
  if (!doc) return null;
  const hubSlug = String(doc.hubSlug ?? '');
  const hub = hubBySlug.get(normalizeHubSlug(hubSlug)) ?? null;
  const channelNumber = resolveChannelNumber(
    { idx: Number(doc.idx ?? 0), channelNumber: doc.channelNumber },
    hub,
  );
  if (!Number.isInteger(channelNumber) || channelNumber < 1 || channelNumber > MAX_CHANNEL_NUMBER) {
    return null;
  }
  return {
    channelNumber,
    idx: Number(doc.idx ?? 0),
    hubSlug,
    name: String(doc.name ?? `Channel ${channelNumber}`),
    status: typeof doc.status === 'string' ? doc.status : undefined,
  };
}

function isExcludedPeerStatus(status: string | undefined): boolean {
  const norm = typeof status === 'string' ? status.trim().toLowerCase() : '';
  return norm === 'retired' || norm === 'inactive';
}

async function resolveSourceResident(
  db: DatabaseReader,
  ch: number,
  hubByOrder: Map<number, any>,
): Promise<any> {
  const direct = await db
    .query('townsfolk')
    .withIndex('channel', (q) => q.eq('channelNumber', ch))
    .first();
  if (direct) return direct;

  const hubOrder = Math.floor((ch - 1) / 108);
  const idx = (ch - 1) % 108;
  const hub = hubByOrder.get(hubOrder);
  if (hub) {
    const byHubIdx = await db
      .query('townsfolk')
      .withIndex('hubIdx', (q) => q.eq('hubSlug', hub.slug).eq('idx', idx))
      .first();
    if (byHubIdx) return byHubIdx;
  }

  throw new Error(`Resident not found for channel ${ch}`);
}

async function computePeerEmailGraph(
  db: DatabaseReader,
  args: PeerEmailQueryArgs,
): Promise<PeerEmailGraphResponse> {
  const ch = validateChannelNumber(args.channelNumber ?? args.ch);
  const limit = clampPeerLimit(args.limit);
  const includeCrossHub = args.includeCrossHub !== false;
  const cooldownMs =
    typeof args.cooldownMs === 'number' && Number.isFinite(args.cooldownMs)
      ? Math.max(0, args.cooldownMs)
      : PEER_EMAIL_COOLDOWN_MS;
  const nowMs =
    typeof args.nowMs === 'number' && Number.isFinite(args.nowMs) ? args.nowMs : Date.now();
  const cutoff = cooldownMs > 0 ? nowMs - cooldownMs : nowMs;

  const hubs = await db.query('hubs').collect();
  const hubBySlug = new Map<string, any>();
  const hubByOrder = new Map<number, any>();
  for (const hub of hubs as any[]) {
    if (typeof hub.slug === 'string') {
      hubBySlug.set(normalizeHubSlug(hub.slug), hub);
    }
    if (typeof hub.order === 'number' && Number.isFinite(hub.order)) {
      hubByOrder.set(hub.order, hub);
    }
  }

  const srcDoc = await resolveSourceResident(db, ch, hubByOrder);
  const srcResident = toPeerResidentInput(srcDoc, hubBySlug);
  if (!srcResident) {
    throw new Error(`Resident not found for channel ${ch}`);
  }
  const srcHubRaw = String(srcDoc.hubSlug ?? '');
  const srcHubNorm = normalizeHubSlug(srcHubRaw);

  const [srcHubResidentsRaw, relRowsRaw, quarantinedRowsRaw, recentOutboxRaw, srcCommsRaw] =
    await Promise.all([
      db
        .query('townsfolk')
        .withIndex('hub', (q) => q.eq('hubSlug', srcHubRaw))
        .collect(),
      db
        .query('relationships')
        .withIndex('hub', (q) => q.eq('hubSlug', srcHubRaw))
        .order('desc')
        .take(MAX_RELATIONSHIPS_SCAN),
      db
        .query('characterComputers')
        .withIndex('status', (q) => q.eq('status', 'quarantined'))
        .collect(),
      cooldownMs > 0
        ? db
            .query('stalwartOutbox')
            .withIndex('createdAt', (q) => q.gte('createdAt', cutoff))
            .order('desc')
            .take(MAX_OUTBOX_COOLDOWN_SCAN)
        : Promise.resolve([]),
      cooldownMs > 0
        ? db
            .query('characterComms')
            .withIndex('channelNum', (q) => q.eq('channelNumber', ch).gte('createdAt', cutoff))
            .order('desc')
            .take(MAX_SRC_COMMS_SCAN)
        : Promise.resolve([]),
    ]);

  const quarantinedChannels = new Set<number>();
  for (const comp of quarantinedRowsRaw as any[]) {
    const cNum = Number(comp?.channelNumber);
    if (Number.isInteger(cNum) && cNum > 0) {
      quarantinedChannels.add(cNum);
    }
  }

  const outboxRows = (recentOutboxRaw as any[]).map(
    (r): PeerTouchRecord => ({
      channelNumber: Number(r.channelNumber),
      toAddress: typeof r.toAddress === 'string' ? r.toAddress : undefined,
      createdAt: Number(r.createdAt),
      status: typeof r.status === 'string' ? r.status : undefined,
    }),
  );

  const commsRows: PeerTouchRecord[] = (srcCommsRaw as any[]).map((r) => ({
    channelNumber: Number(r.channelNumber),
    peerAddress: typeof r.peerAddress === 'string' ? r.peerAddress : undefined,
    fromAddress: typeof r.fromAddress === 'string' ? r.fromAddress : undefined,
    createdAt: Number(r.createdAt),
    status: typeof r.status === 'string' ? r.status : undefined,
  }));

  const prelimTouchMap = buildPairTouchMap(ch, outboxRows, commsRows);

  const residentByChannel = new Map<number, PeerResidentInput>();
  const queriedHubSlugs = new Set<string>([srcHubNorm]);

  const addResidents = (docs: any[]) => {
    for (const doc of docs) {
      const mapped = toPeerResidentInput(doc, hubBySlug);
      if (mapped && !residentByChannel.has(mapped.channelNumber)) {
        residentByChannel.set(mapped.channelNumber, mapped);
      }
    }
  };

  addResidents(srcHubResidentsRaw as any[]);

  const countEligibleSoFar = (): number => {
    let eligible = 0;
    for (const peer of residentByChannel.values()) {
      if (peer.channelNumber === ch) continue;
      if (isExcludedPeerStatus(peer.status)) continue;
      if (quarantinedChannels.has(peer.channelNumber)) continue;
      const lastTouch = prelimTouchMap.get(peer.channelNumber);
      if (lastTouch !== undefined && cooldownMs > 0 && cooldownMs - (nowMs - lastTouch) > 0) {
        continue;
      }
      eligible += 1;
    }
    return eligible;
  };

  if (includeCrossHub) {
    const neighborSlugs = getNeighborHubSlugs(srcHubRaw, hubs as any[]).filter(
      (slug) => !queriedHubSlugs.has(slug),
    );
    if (neighborSlugs.length > 0) {
      for (const s of neighborSlugs) queriedHubSlugs.add(s);
      const neighborBatches = await Promise.all(
        neighborSlugs.map((slug) => {
          const querySlug = String(hubBySlug.get(slug)?.slug ?? slug);
          return db
            .query('townsfolk')
            .withIndex('hub', (q) => q.eq('hubSlug', querySlug))
            .collect();
        }),
      );
      for (const batch of neighborBatches) {
        addResidents(batch as any[]);
      }
    }

    if (countEligibleSoFar() < limit) {
      const remainingSlugs = new Set<string>();
      for (const hub of hubs as any[]) {
        const norm = normalizeHubSlug(hub?.slug);
        if (norm && !queriedHubSlugs.has(norm)) remainingSlugs.add(norm);
      }
      for (const loc of CAROLINAS_HUB_LOCATIONS.slice(0, 15)) {
        const norm = normalizeHubSlug(loc.slug);
        if (norm && !queriedHubSlugs.has(norm)) remainingSlugs.add(norm);
      }

      const remainingList = Array.from(remainingSlugs);
      const batchTake = Math.max(limit * 2, 108);
      for (let i = 0; i < remainingList.length; i += 4) {
        if (countEligibleSoFar() >= limit) break;
        const slice = remainingList.slice(i, i + 4);
        for (const s of slice) queriedHubSlugs.add(s);
        const batches = await Promise.all(
          slice.map((slug) => {
            const querySlug = String(hubBySlug.get(slug)?.slug ?? slug);
            return db
              .query('townsfolk')
              .withIndex('hub', (q) => q.eq('hubSlug', querySlug))
              .take(batchTake);
          }),
        );
        for (const batch of batches) {
          addResidents(batch as any[]);
        }
      }

      if (hubs.length === 0 && countEligibleSoFar() < limit) {
        const fallbackRows = await db.query('townsfolk').take(BOUNDED_EMPTY_HUB_FALLBACK_TAKE);
        addResidents(fallbackRows as any[]);
      }
    }
  }

  const relationships: PeerRelationshipInput[] = (relRowsRaw as any[]).map((rel) => ({
    hubSlug: String(rel.hubSlug ?? srcHubRaw),
    aIdx: Number(rel.aIdx),
    bIdx: Number(rel.bIdx),
    label: typeof rel.label === 'string' ? rel.label : undefined,
    affinity: typeof rel.affinity === 'number' ? rel.affinity : undefined,
    familiarity: typeof rel.familiarity === 'number' ? rel.familiarity : undefined,
  }));

  const residentsList = Array.from(residentByChannel.values());

  // Check reverse-direction characterComms (peerCh -> srcCh) for top non-blocked candidates
  // so inbound/peer-initiated comms also enforce the bidirectional 24h cooldown.
  if (cooldownMs > 0) {
    const prelimResult = scoreAndRankPeers({
      sourceResident: srcResident,
      residents: residentsList,
      relationships,
      quarantinedChannels,
      outboxRows,
      commsRows,
      extraHubLocations: hubs as any[],
      includeCrossHub,
      limit: Math.max(limit * 3, MAX_PEER_COMMS_CHECK),
      cooldownMs,
      nowMs,
    });

    const peersToCheck = prelimResult.peers
      .slice(0, MAX_PEER_COMMS_CHECK)
      .map((p) => p.channelNumber);

    if (peersToCheck.length > 0) {
      const peerCommsBatches = await Promise.all(
        peersToCheck.map((peerCh) =>
          db
            .query('characterComms')
            .withIndex('channelNum', (q) =>
              q.eq('channelNumber', peerCh).gte('createdAt', cutoff),
            )
            .order('desc')
            .take(MAX_PEER_COMMS_PER_CHANNEL),
        ),
      );
      for (const batch of peerCommsBatches) {
        for (const r of batch as any[]) {
          commsRows.push({
            channelNumber: Number(r.channelNumber),
            peerAddress: typeof r.peerAddress === 'string' ? r.peerAddress : undefined,
            fromAddress: typeof r.fromAddress === 'string' ? r.fromAddress : undefined,
            createdAt: Number(r.createdAt),
            status: typeof r.status === 'string' ? r.status : undefined,
          });
        }
      }
    }
  }

  const ranked = scoreAndRankPeers({
    sourceResident: srcResident,
    residents: residentsList,
    relationships,
    quarantinedChannels,
    outboxRows,
    commsRows,
    extraHubLocations: hubs as any[],
    includeCrossHub,
    limit,
    cooldownMs,
    nowMs,
  });

  return {
    ok: true,
    channelNumber: ch,
    peers: ranked.peers,
    suggestions: ranked.peers,
    blockedByCooldown: ranked.blockedByCooldown,
    count: ranked.peers.length,
  };
}

export const peerEmailGraphHandlers = {
  async getPeerEmailCandidates(
    db: DatabaseReader,
    args: PeerEmailQueryArgs,
  ): Promise<PeerEmailGraphResponse> {
    return computePeerEmailGraph(db, args);
  },

  async suggestPeerEmails(
    db: DatabaseReader,
    args: PeerEmailQueryArgs,
  ): Promise<PeerEmailGraphResponse> {
    return computePeerEmailGraph(db, args);
  },
};

export const getPeerEmailCandidates = query({
  args: {
    token: v.string(),
    channelNumber: v.number(),
    limit: v.optional(v.number()),
    includeCrossHub: v.optional(v.boolean()),
    cooldownMs: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return peerEmailGraphHandlers.getPeerEmailCandidates(ctx.db, {
      channelNumber: args.channelNumber,
      limit: args.limit,
      includeCrossHub: args.includeCrossHub,
      cooldownMs: args.cooldownMs,
    });
  },
});

export const suggestPeerEmails = query({
  args: {
    token: v.string(),
    channelNumber: v.number(),
    limit: v.optional(v.number()),
    includeCrossHub: v.optional(v.boolean()),
    cooldownMs: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return peerEmailGraphHandlers.suggestPeerEmails(ctx.db, {
      channelNumber: args.channelNumber,
      limit: args.limit,
      includeCrossHub: args.includeCrossHub,
      cooldownMs: args.cooldownMs,
    });
  },
});
