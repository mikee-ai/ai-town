import { v } from 'convex/values';
import {
  mutation,
  query,
  type DatabaseReader,
  type DatabaseWriter,
} from '../_generated/server';
import { requireAdminToken, resolveResident } from './admin';
import {
  deriveVoiceProfile,
  extractEligibleVisitsFromLocationHistory,
  runPrePostSelfCheck,
  type LoggedVisit,
  type LocationContext,
  type PlaceCategory,
  type PresencePlatform,
} from './groundedPresenceLogic';
import { resolveChannelNumber } from './locationHistoryLogic';
import { easternMinute } from './sim';

export type OperatorDraftStatus = 'pending' | 'approved' | 'rejected';

export interface FormattedGroundedDraft {
  _id: string;
  draftId: string;
  hubSlug: string;
  idx: number;
  channelNumber: number;
  characterName: string;
  platform: string;
  placeKey: string | null;
  placeName: string | null;
  visitId: string | null;
  sourceVisitId: string | null;
  draftText: string;
  rating: number | null;
  decision: string;
  passed: boolean;
  reasons: string[];
  scheduledPostAt: number;
  createdAt: number;
  operatorStatus: OperatorDraftStatus;
  editedText: string | null;
  reviewedBy: string | null;
  reviewedAt: number | null;
  reviewNote: string | null;
}

export function formatGroundedDraft(doc: Record<string, any>): FormattedGroundedDraft {
  const opStatus: OperatorDraftStatus =
    doc.operatorStatus === 'approved' || doc.operatorStatus === 'rejected'
      ? doc.operatorStatus
      : 'pending';
  return {
    ...doc,
    _id: String(doc._id),
    draftId: String(doc._id),
    hubSlug: String(doc.hubSlug ?? ''),
    idx: Number(doc.idx ?? 0),
    channelNumber: Number(doc.channelNumber ?? 0),
    characterName: String(doc.characterName ?? ''),
    platform: String(doc.platform ?? 'local_feed'),
    placeKey: doc.placeKey ?? null,
    placeName: doc.placeName ?? null,
    visitId: doc.visitId ?? null,
    sourceVisitId: doc.sourceVisitId ?? doc.visitId ?? null,
    draftText: String(doc.draftText ?? ''),
    rating: doc.rating ?? null,
    decision: String(doc.decision ?? 'skip'),
    passed: Boolean(doc.passed),
    reasons: Array.isArray(doc.reasons) ? doc.reasons : [],
    scheduledPostAt: Number(doc.scheduledPostAt ?? 0),
    createdAt: Number(doc.createdAt ?? 0),
    operatorStatus: opStatus,
    editedText: doc.editedText ?? null,
    reviewedBy: doc.reviewedBy ?? null,
    reviewedAt: doc.reviewedAt ?? null,
    reviewNote: doc.reviewNote ?? null,
  };
}

async function hasRecordedVisitCheckpoint(
  db: DatabaseReader,
  hubSlug: string,
  idx: number,
  visit: LoggedVisit,
): Promise<boolean> {
  const rows = await db
    .query('characterLocationHistory')
    .withIndex('characterTime', (q) => q.eq('hubSlug', hubSlug).eq('idx', idx))
    .order('desc')
    .take(250);
  const targetName = visit.placeName.trim().toLowerCase();
  const minTs = visit.startedAt - 30 * 60_000;
  const maxTs = visit.endedAt + 30 * 60_000;
  return rows.some((r) => {
    if (r.semanticType === 'TYPE_HOME' || r.semanticType === 'WALKING') return false;
    if (r.activityType === 'WALKING' || r.activityType === 'IN_VEHICLE') return false;
    if ((r.placeName ?? '').trim().toLowerCase() !== targetName) return false;
    return r.timestampMs >= minTs && r.timestampMs <= maxTs;
  });
}

async function evaluateAndInsertDraft(
  db: DatabaseWriter,
  args: {
    resident: any;
    platform: string;
    draftText: string;
    rating?: number;
    scheduledPostAt: number;
    localHour: number;
    visit: LoggedVisit | null;
    location: {
      ipClass: string;
      originMode: string;
      gpsLat: number;
      gpsLng: number;
    };
    bypassSamplingForTest?: boolean;
    requireGroundingTokens?: boolean;
    requireRecordedVisit?: boolean;
    sourceVisitId?: string;
    nowMs: number;
  },
) {
  const { resident, nowMs, scheduledPostAt } = args;
  const chNum = resident.channelNumber ?? Math.floor(resident.idx ?? 0);
  const voice = deriveVoiceProfile(chNum, resident.hubSlug);

  // Character's recent passed drafts (filtered BEFORE .take so skipped drafts never hide cooldowns)
  const approvedChar = await db
    .query('groundedPresenceDrafts')
    .withIndex('character', (q) => q.eq('channelNumber', chNum))
    .order('desc')
    .filter((q) => q.eq(q.field('passed'), true))
    .take(50);

  let lastCharacterPostAt: number | undefined;
  let lastCharacterReviewAt: number | undefined;
  for (const d of approvedChar) {
    if (lastCharacterPostAt === undefined || d.scheduledPostAt > lastCharacterPostAt) {
      lastCharacterPostAt = d.scheduledPostAt;
    }
    if (
      d.platform === 'review_draft' &&
      (lastCharacterReviewAt === undefined || d.scheduledPostAt > lastCharacterReviewAt)
    ) {
      lastCharacterReviewAt = d.scheduledPostAt;
    }
  }

  let visitForCheck = args.visit;
  let unrecordedVisitReason: string | undefined;
  if (
    visitForCheck &&
    (args.requireRecordedVisit === true || visitForCheck.visitId.startsWith('lh:'))
  ) {
    const recordedOk = await hasRecordedVisitCheckpoint(
      db,
      resident.hubSlug,
      resident.idx,
      visitForCheck,
    );
    if (!recordedOk) {
      unrecordedVisitReason =
        'Visit is not backed by a recorded characterLocationHistory checkpoint';
      visitForCheck = null;
    }
  }

  // Fleet-wide & same-character business cooldown (14 days) + visitId dedupe
  let lastFleetBusinessTouchAt: number | undefined;
  let lastCharacterBusinessTouchAt: number | undefined;
  let duplicateVisitId = false;

  const effectiveVisitId = args.sourceVisitId ?? visitForCheck?.visitId;
  if (effectiveVisitId) {
    duplicateVisitId = approvedChar.some(
      (d: any) => d.visitId === effectiveVisitId || d.sourceVisitId === effectiveVisitId,
    );
  }

  if (visitForCheck?.placeKey) {
    const approvedPlace = await db
      .query('groundedPresenceDrafts')
      .withIndex('placeKey', (q) => q.eq('placeKey', visitForCheck!.placeKey))
      .order('desc')
      .filter((q) => q.eq(q.field('passed'), true))
      .take(50);
    for (const d of approvedPlace) {
      if (d.channelNumber !== chNum) {
        if (
          lastFleetBusinessTouchAt === undefined ||
          d.scheduledPostAt > lastFleetBusinessTouchAt
        ) {
          lastFleetBusinessTouchAt = d.scheduledPostAt;
        }
      } else {
        if (
          lastCharacterBusinessTouchAt === undefined ||
          d.scheduledPostAt > lastCharacterBusinessTouchAt
        ) {
          lastCharacterBusinessTouchAt = d.scheduledPostAt;
        }
      }
    }
  }

  // Recent fleet texts for phrasing overlap check
  const recentFleet = await db
    .query('groundedPresenceDrafts')
    .withIndex('decision', (q) => q.eq('decision', 'approve_draft'))
    .order('desc')
    .take(25);
  const recentFleetTexts = recentFleet
    .filter((d) => d.channelNumber !== chNum)
    .map((d) => d.draftText);

  const location: LocationContext = {
    ipClass: args.location.ipClass as LocationContext['ipClass'],
    originMode: args.location.originMode as LocationContext['originMode'],
    gpsLat: args.location.gpsLat,
    gpsLng: args.location.gpsLng,
    homeLat: resident.homeLat,
    homeLng: resident.homeLng,
  };

  const result = runPrePostSelfCheck({
    channelNumber: chNum,
    platform: args.platform as PresencePlatform,
    visit: visitForCheck,
    draftText: args.draftText,
    rating: args.rating,
    scheduledPostAt,
    localHour: args.localHour,
    lastCharacterPostAt,
    lastCharacterReviewAt,
    lastFleetBusinessTouchAt,
    lastCharacterBusinessTouchAt,
    duplicateVisitId,
    requireGroundingTokens: args.requireGroundingTokens,
    recentFleetTexts,
    location,
    voice,
    bypassSamplingForTest: args.bypassSamplingForTest,
  });

  if (unrecordedVisitReason) {
    result.reasons = [unrecordedVisitReason, ...result.reasons];
  }

  const trimmedDraft = args.draftText.trim().slice(0, 2000);
  const sourceVisitId = args.sourceVisitId ?? args.visit?.visitId;
  const draftDoc: Record<string, any> = {
    hubSlug: resident.hubSlug,
    idx: resident.idx,
    channelNumber: chNum,
    characterName: resident.name,
    platform: args.platform,
    placeKey: args.visit?.placeKey,
    placeName: args.visit?.placeName,
    visitId: args.visit?.visitId,
    sourceVisitId,
    draftText: trimmedDraft,
    rating: args.rating,
    decision: result.decision,
    passed: result.pass,
    reasons: result.reasons,
    operatorStatus: 'pending',
    scheduledPostAt,
    createdAt: nowMs,
  };

  const draftId = await db.insert('groundedPresenceDrafts', draftDoc as any);

  return {
    draftId: String(draftId),
    channelNumber: chNum,
    characterName: resident.name,
    hubSlug: resident.hubSlug,
    placeKey: args.visit?.placeKey ?? null,
    placeName: args.visit?.placeName ?? null,
    visitId: args.visit?.visitId ?? null,
    sourceVisitId: sourceVisitId ?? null,
    draftText: trimmedDraft,
    voice,
    passed: result.pass,
    operatorStatus: 'pending' as const,
    scheduledPostAt,
    createdAt: nowMs,
    ...result,
  };
}

export const groundedPresenceHandlers = {
  async getCharacterVoiceProfile(
    db: DatabaseReader,
    args: { channelNumber: number },
  ) {
    const resident = await resolveResident(db, { channelNumber: args.channelNumber });
    const chNum = resident.channelNumber ?? Math.floor(args.channelNumber);
    const voice = deriveVoiceProfile(chNum, resident.hubSlug);
    const recent = await db
      .query('groundedPresenceDrafts')
      .withIndex('character', (q) => q.eq('channelNumber', chNum))
      .order('desc')
      .take(10);
    return {
      channelNumber: chNum,
      characterName: resident.name,
      hubSlug: resident.hubSlug,
      homeLat: resident.homeLat,
      homeLng: resident.homeLng,
      voice,
      recentDraftCount: recent.length,
      lastDraftAt: recent[0]?.createdAt ?? null,
    };
  },

  async listGroundedDrafts(
    db: DatabaseReader,
    args: {
      channelNumber?: number;
      decision?: string;
      operatorStatus?: string;
      limit?: number;
    },
  ): Promise<FormattedGroundedDraft[]> {
    const limit = Math.min(Math.max(Math.floor(args.limit ?? 30), 1), 100);
    let rows: any[];
    if (args.channelNumber !== undefined) {
      rows = await db
        .query('groundedPresenceDrafts')
        .withIndex('character', (q) => q.eq('channelNumber', Math.floor(args.channelNumber!)))
        .order('desc')
        .take(limit);
    } else if (args.decision) {
      rows = await db
        .query('groundedPresenceDrafts')
        .withIndex('decision', (q) => q.eq('decision', args.decision!))
        .order('desc')
        .take(limit);
    } else {
      rows = await db.query('groundedPresenceDrafts').order('desc').take(limit);
    }
    let formatted = rows.map(formatGroundedDraft);
    if (args.decision) {
      formatted = formatted.filter((d) => d.decision === args.decision);
    }
    if (args.operatorStatus) {
      formatted = formatted.filter((d) => d.operatorStatus === args.operatorStatus);
    }
    return formatted;
  },

  async evaluateAndQueueDraft(
    db: DatabaseWriter,
    args: {
      channelNumber: number;
      platform: string;
      draftText: string;
      rating?: number;
      scheduledPostAt?: number;
      localHour: number;
      visit?: {
        visitId: string;
        placeKey: string;
        placeName: string;
        category: string;
        startedAt: number;
        endedAt: number;
        lat: number;
        lng: number;
        activityDetail: string;
      };
      location: {
        ipClass: string;
        originMode: string;
        gpsLat: number;
        gpsLng: number;
      };
      bypassSamplingForTest?: boolean;
      requireRecordedVisit?: boolean;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const scheduledPostAt = args.scheduledPostAt ?? nowMs;
    const resident = await resolveResident(db, { channelNumber: args.channelNumber });
    const chNum = resident.channelNumber ?? Math.floor(args.channelNumber);
    const residentWithCh = { ...resident, channelNumber: chNum };

    const visit: LoggedVisit | null = args.visit
      ? {
          ...args.visit,
          category: args.visit.category as PlaceCategory,
        }
      : null;

    return evaluateAndInsertDraft(db, {
      resident: residentWithCh,
      platform: args.platform,
      draftText: args.draftText,
      rating: args.rating,
      scheduledPostAt,
      localHour: args.localHour,
      visit,
      location: args.location,
      bypassSamplingForTest: args.bypassSamplingForTest,
      requireRecordedVisit: args.requireRecordedVisit,
      nowMs,
    });
  },

  async extractGroundedDrafts(
    db: DatabaseWriter,
    args: {
      ch?: number;
      channelNumber?: number;
      limit?: number;
      bypassSamplingForTest?: boolean;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const simMin = easternMinute(nowMs);
    const limit = Math.min(Math.max(Math.floor(args.limit ?? 10), 1), 50);
    const bypassSampling = args.bypassSamplingForTest ?? true;
    const targetCh = args.ch ?? args.channelNumber;

    const residentsToScan: any[] = [];
    if (targetCh !== undefined) {
      const r = await resolveResident(db, { channelNumber: targetCh });
      residentsToScan.push(r);
    } else {
      const recentCheckpoints = await db
        .query('characterLocationHistory')
        .withIndex('recent')
        .order('desc')
        .take(400);
      const seenKeys = new Set<string>();
      for (const cp of recentCheckpoints) {
        const key = `${cp.hubSlug}:${cp.idx}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        const r = await db
          .query('townsfolk')
          .withIndex('hubIdx', (q) => q.eq('hubSlug', cp.hubSlug).eq('idx', cp.idx))
          .unique();
        if (r) residentsToScan.push(r);
      }
    }

    const hubCache = new Map<string, any>();
    const created: any[] = [];
    const skipped: any[] = [];

    for (const resident of residentsToScan) {
      if (created.length >= limit) break;
      let hub = hubCache.get(resident.hubSlug);
      if (!hub) {
        hub = await db
          .query('hubs')
          .withIndex('slug', (q) => q.eq('slug', resident.hubSlug))
          .unique();
        if (hub) hubCache.set(resident.hubSlug, hub);
      }
      if (!hub) continue;

      const chNum = resolveChannelNumber(resident, hub);
      const residentWithCh = { ...resident, channelNumber: chNum };

      const recordedRows = await db
        .query('characterLocationHistory')
        .withIndex('characterTime', (q) =>
          q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx),
        )
        .order('desc')
        .take(250);

      if (!recordedRows.length) continue;

      const existingDrafts = await db
        .query('groundedPresenceDrafts')
        .withIndex('character', (q) => q.eq('channelNumber', chNum))
        .order('desc')
        .take(100);
      const existingVisitIds = new Set<string>();
      for (const d of existingDrafts as any[]) {
        if (d.sourceVisitId) existingVisitIds.add(d.sourceVisitId);
        if (d.visitId) existingVisitIds.add(d.visitId);
      }

      const candidates = extractEligibleVisitsFromLocationHistory({
        resident: residentWithCh,
        hub,
        recordedRows,
        nowMs,
        simMin,
        existingVisitIds,
      });

      for (const cand of candidates) {
        if (created.length >= limit) break;
        const inserted = await evaluateAndInsertDraft(db, {
          resident: residentWithCh,
          platform: cand.platform,
          draftText: cand.draftText,
          scheduledPostAt: cand.scheduledPostAt,
          localHour: cand.localHour,
          visit: cand.visit,
          location: {
            ipClass: 'residential_home',
            originMode: 'home',
            gpsLat: resident.homeLat,
            gpsLng: resident.homeLng,
          },
          bypassSamplingForTest: bypassSampling,
          requireGroundingTokens: true,
          requireRecordedVisit: true,
          sourceVisitId: cand.visit.visitId,
          nowMs,
        });
        if (inserted.passed) {
          created.push(inserted);
        } else {
          skipped.push(inserted);
        }
      }
    }

    return {
      ok: true,
      extractedCount: created.length,
      skippedCount: skipped.length,
      created,
      skipped,
    };
  },

  async approveGroundedDraft(
    db: DatabaseWriter,
    args: {
      draftId: string;
      editedText?: string;
      reviewedBy?: string;
      reviewNote?: string;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const idStr = (args.draftId ?? '').trim();
    let draft: any = null;
    if (idStr) {
      try {
        draft = await db.get(idStr as any);
      } catch {
        draft = null;
      }
    }
    if (!draft) {
      throw new Error(`Draft not found: ${args.draftId}`);
    }
    const currentStatus = draft.operatorStatus ?? 'pending';
    if (currentStatus === 'rejected') {
      throw new Error(`Conflict: draft ${args.draftId} already rejected`);
    }

    let nextEditedText: string | undefined;
    if (args.editedText !== undefined) {
      const trimmed = args.editedText.trim();
      if (!trimmed) {
        throw new Error('editedText cannot be empty');
      }
      nextEditedText = trimmed.slice(0, 2000);
    }

    const reviewedBy = (args.reviewedBy ?? 'operator').trim() || 'operator';
    const patch: Record<string, any> = {
      operatorStatus: 'approved',
      reviewedBy,
      reviewedAt: nowMs,
    };
    if (nextEditedText !== undefined) {
      patch.editedText = nextEditedText;
    }
    if (args.reviewNote !== undefined) {
      const note = args.reviewNote.trim().slice(0, 500);
      if (note) patch.reviewNote = note;
    }

    await db.patch(draft._id, patch as any);
    return {
      ok: true,
      draft: formatGroundedDraft({ ...draft, ...patch }),
    };
  },

  async rejectGroundedDraft(
    db: DatabaseWriter,
    args: {
      draftId: string;
      reviewNote?: string;
      reviewedBy?: string;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const idStr = (args.draftId ?? '').trim();
    let draft: any = null;
    if (idStr) {
      try {
        draft = await db.get(idStr as any);
      } catch {
        draft = null;
      }
    }
    if (!draft) {
      throw new Error(`Draft not found: ${args.draftId}`);
    }
    const currentStatus = draft.operatorStatus ?? 'pending';
    if (currentStatus === 'approved') {
      throw new Error(`Conflict: draft ${args.draftId} already approved`);
    }

    const reviewedBy = (args.reviewedBy ?? 'operator').trim() || 'operator';
    const patch: Record<string, any> = {
      operatorStatus: 'rejected',
      reviewedBy,
      reviewedAt: nowMs,
    };
    if (args.reviewNote !== undefined) {
      const note = args.reviewNote.trim().slice(0, 500);
      if (note) patch.reviewNote = note;
    }

    await db.patch(draft._id, patch as any);
    return {
      ok: true,
      draft: formatGroundedDraft({ ...draft, ...patch }),
    };
  },
};

export const getCharacterVoiceProfile = query({
  args: {
    token: v.string(),
    channelNumber: v.number(),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return groundedPresenceHandlers.getCharacterVoiceProfile(ctx.db, {
      channelNumber: args.channelNumber,
    });
  },
});

export const listGroundedDrafts = query({
  args: {
    token: v.string(),
    channelNumber: v.optional(v.number()),
    decision: v.optional(v.string()),
    operatorStatus: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return groundedPresenceHandlers.listGroundedDrafts(ctx.db, args);
  },
});

export const evaluateAndQueueDraft = mutation({
  args: {
    token: v.string(),
    channelNumber: v.number(),
    platform: v.string(),
    draftText: v.string(),
    rating: v.optional(v.number()),
    scheduledPostAt: v.optional(v.number()),
    localHour: v.number(),
    visit: v.optional(
      v.object({
        visitId: v.string(),
        placeKey: v.string(),
        placeName: v.string(),
        category: v.string(),
        startedAt: v.number(),
        endedAt: v.number(),
        lat: v.number(),
        lng: v.number(),
        activityDetail: v.string(),
      }),
    ),
    location: v.object({
      ipClass: v.string(),
      originMode: v.string(),
      gpsLat: v.number(),
      gpsLng: v.number(),
    }),
    bypassSamplingForTest: v.optional(v.boolean()),
    requireRecordedVisit: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return groundedPresenceHandlers.evaluateAndQueueDraft(ctx.db, args);
  },
});

export const extractGroundedDrafts = mutation({
  args: {
    token: v.string(),
    ch: v.optional(v.number()),
    channelNumber: v.optional(v.number()),
    limit: v.optional(v.number()),
    bypassSamplingForTest: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return groundedPresenceHandlers.extractGroundedDrafts(ctx.db, args);
  },
});

export const approveGroundedDraft = mutation({
  args: {
    token: v.string(),
    draftId: v.string(),
    editedText: v.optional(v.string()),
    reviewedBy: v.optional(v.string()),
    reviewNote: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return groundedPresenceHandlers.approveGroundedDraft(ctx.db, args);
  },
});

export const rejectGroundedDraft = mutation({
  args: {
    token: v.string(),
    draftId: v.string(),
    reviewNote: v.optional(v.string()),
    reviewedBy: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return groundedPresenceHandlers.rejectGroundedDraft(ctx.db, args);
  },
});
