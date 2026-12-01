import { v } from 'convex/values';
import { mutation, query } from '../_generated/server';
import { requireAdminToken, resolveResident } from './admin';
import {
  deriveVoiceProfile,
  runPrePostSelfCheck,
  type LoggedVisit,
  type LocationContext,
  type PlaceCategory,
  type PresencePlatform,
} from './groundedPresenceLogic';

export const getCharacterVoiceProfile = query({
  args: {
    token: v.string(),
    channelNumber: v.number(),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    const resident = await resolveResident(ctx.db, { channelNumber: args.channelNumber });
    const chNum = resident.channelNumber ?? Math.floor(args.channelNumber);
    const voice = deriveVoiceProfile(chNum, resident.hubSlug);
    const recent = await ctx.db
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
});

export const listGroundedDrafts = query({
  args: {
    token: v.string(),
    channelNumber: v.optional(v.number()),
    decision: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    const limit = Math.min(Math.max(Math.floor(args.limit ?? 30), 1), 100);
    if (args.channelNumber !== undefined) {
      return await ctx.db
        .query('groundedPresenceDrafts')
        .withIndex('character', (q) => q.eq('channelNumber', Math.floor(args.channelNumber!)))
        .order('desc')
        .take(limit);
    }
    if (args.decision) {
      return await ctx.db
        .query('groundedPresenceDrafts')
        .withIndex('decision', (q) => q.eq('decision', args.decision!))
        .order('desc')
        .take(limit);
    }
    return await ctx.db.query('groundedPresenceDrafts').order('desc').take(limit);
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
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    const nowMs = Date.now();
    const scheduledPostAt = args.scheduledPostAt ?? nowMs;
    const resident = await resolveResident(ctx.db, { channelNumber: args.channelNumber });
    const chNum = resident.channelNumber ?? Math.floor(args.channelNumber);
    const voice = deriveVoiceProfile(chNum, resident.hubSlug);

    // Character's recent approved drafts (for 24h / 14d cadence)
    const charDrafts = await ctx.db
      .query('groundedPresenceDrafts')
      .withIndex('character', (q) => q.eq('channelNumber', chNum))
      .order('desc')
      .take(20);
    const approvedChar = charDrafts.filter((d) => d.passed);
    const lastCharacterPostAt = approvedChar[0]?.scheduledPostAt;
    const lastCharacterReviewAt = approvedChar.find((d) => d.platform === 'review_draft')?.scheduledPostAt;

    // Fleet-wide business cooldown (14 days across all characters)
    let lastFleetBusinessTouchAt: number | undefined;
    if (args.visit?.placeKey) {
      const placeDrafts = await ctx.db
        .query('groundedPresenceDrafts')
        .withIndex('placeKey', (q) => q.eq('placeKey', args.visit!.placeKey))
        .order('desc')
        .take(10);
      const hit = placeDrafts.find((d) => d.passed && d.channelNumber !== chNum);
      lastFleetBusinessTouchAt = hit?.scheduledPostAt;
    }

    // Recent fleet texts for phrasing overlap check
    const recentFleet = await ctx.db
      .query('groundedPresenceDrafts')
      .withIndex('decision', (q) => q.eq('decision', 'approve_draft'))
      .order('desc')
      .take(25);
    const recentFleetTexts = recentFleet
      .filter((d) => d.channelNumber !== chNum)
      .map((d) => d.draftText);

    const visit: LoggedVisit | null = args.visit
      ? {
          ...args.visit,
          category: args.visit.category as PlaceCategory,
        }
      : null;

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
      visit,
      draftText: args.draftText,
      rating: args.rating,
      scheduledPostAt,
      localHour: args.localHour,
      lastCharacterPostAt,
      lastCharacterReviewAt,
      lastFleetBusinessTouchAt,
      recentFleetTexts,
      location,
      voice,
      bypassSamplingForTest: args.bypassSamplingForTest,
    });

    const draftId = await ctx.db.insert('groundedPresenceDrafts', {
      hubSlug: resident.hubSlug,
      idx: resident.idx,
      channelNumber: chNum,
      characterName: resident.name,
      platform: args.platform,
      placeKey: args.visit?.placeKey,
      placeName: args.visit?.placeName,
      visitId: args.visit?.visitId,
      draftText: args.draftText.trim().slice(0, 2000),
      rating: args.rating,
      decision: result.decision,
      passed: result.pass,
      reasons: result.reasons,
      scheduledPostAt,
      createdAt: nowMs,
    });

    return {
      draftId: String(draftId),
      channelNumber: chNum,
      characterName: resident.name,
      hubSlug: resident.hubSlug,
      voice,
      ...result,
    };
  },
});
