import { v } from 'convex/values';
import { internal } from '../_generated/api';
import type { Doc } from '../_generated/dataModel';
import {
  action,
  internalMutation,
  internalQuery,
  mutation,
  query,
  type DatabaseReader,
  type DatabaseWriter,
} from '../_generated/server';
import { requireAdminToken, resolveResident, writeAudit } from './admin';
import { CAROLINAS_HUB_GEO_FENCES } from './androidDevicesLogic';
import {
  buildCharacterGpxTrack,
  buildCharacterMultiDayHistory,
  buildGoogleSemanticTimelineJson,
  classifyMotionBySpeed,
  compassLabel,
  computeLiveGpsFix,
  geoIntentUri,
  openStreetMapUrl,
  parseLocationHistoryImport,
  resolveChannelNumber,
  roundCoord,
  toE7,
  validateGpsCoord,
  type GpsWaypoint,
  type LocationHistorySource,
  type SemanticLocationType,
  type TimelineActivityType,
} from './locationHistoryLogic';
import { easternMinute } from './sim';

const MAX_IMPORT_PER_CALL = 250;

type CharacterLocator = {
  channelNumber?: number;
  hubSlug?: string;
  idx?: number;
};

function normalizeSemanticType(raw: string): SemanticLocationType | 'WALKING' {
  if (raw === 'TYPE_HOME' || raw === 'TYPE_WORK' || raw === 'WALKING') return raw;
  return 'TYPE_VISIT';
}

function normalizeActivityType(raw: string): TimelineActivityType {
  if (raw === 'WALKING' || raw === 'IN_VEHICLE') return raw;
  return 'STILL';
}

function normalizeHistorySource(raw: string): LocationHistorySource {
  if (
    raw === 'google_timeline_sim' ||
    raw === 'google_takeout' ||
    raw === 'phone_farm_gps'
  ) {
    return raw;
  }
  return 'operator';
}

function assertWithinHubMetroFence(hubSlug: string, lat: number, lng: number): void {
  const fence = CAROLINAS_HUB_GEO_FENCES[hubSlug];
  if (!fence) return;
  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    lat < fence.latMin ||
    lat > fence.latMax ||
    lng < fence.lngMin ||
    lng > fence.lngMax
  ) {
    throw new Error(
      `OutsideMetro (L6): coordinate (${lat.toFixed(5)}, ${lng.toFixed(5)}) is outside ${hubSlug} (${fence.state}) metro fence`,
    );
  }
}

function formatRecordedFix(doc: Doc<'characterLocationHistory'>): GpsWaypoint & {
  _id: string;
  compass: string;
  osmUrl: string;
  geoUri: string;
  deviceId?: string;
  routeId?: string;
} {
  const brg = typeof doc.bearingDeg === 'number' ? doc.bearingDeg : 0;
  return {
    _id: String(doc._id),
    lat: doc.lat,
    lng: doc.lng,
    latE7: doc.latE7,
    lngE7: doc.lngE7,
    timestampMs: doc.timestampMs,
    timestampIso: new Date(doc.timestampMs).toISOString(),
    accuracyM: doc.accuracyM,
    speedMps: doc.speedMps ?? 0,
    bearingDeg: brg,
    compass: compassLabel(brg),
    placeName: doc.placeName,
    address: doc.address,
    semanticType: normalizeSemanticType(doc.semanticType),
    activityType: normalizeActivityType(doc.activityType),
    source: normalizeHistorySource(doc.source),
    osmUrl: openStreetMapUrl(doc.lat, doc.lng),
    geoUri: geoIntentUri(doc.lat, doc.lng),
    deviceId: doc.deviceId,
    routeId: doc.routeId,
  };
}

export const locationHistoryHandlers = {
  async getCharacterLocationHistory(
    db: DatabaseReader,
    args: CharacterLocator & { daysCount?: number; recordedLimit?: number; nowMs?: number },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const resident = await resolveResident(db, args);
    const hub = await db
      .query('hubs')
      .withIndex('slug', (q) => q.eq('slug', resident.hubSlug))
      .unique();
    if (!hub) {
      throw new Error(`Hub not found for ${resident.hubSlug}`);
    }

    const simMin = easternMinute(nowMs);
    const daysCount = Math.min(Math.max(Math.floor(args.daysCount ?? 7), 1), 14);
    const recordedLimit = Math.min(Math.max(Math.floor(args.recordedLimit ?? 80), 1), 200);

    const liveFix = computeLiveGpsFix(resident, hub, simMin);
    const days = buildCharacterMultiDayHistory({
      resident,
      hub,
      simMin,
      daysCount,
    });

    const recordedRows = await db
      .query('characterLocationHistory')
      .withIndex('characterTime', (q) =>
        q.eq('hubSlug', resident.hubSlug).eq('idx', resident.idx),
      )
      .order('desc')
      .take(recordedLimit);

    const recordedFixes = recordedRows.map(formatRecordedFix);
    const totalDistanceMeters = days.reduce(
      (sum, d) => sum + d.summary.totalDistanceMeters,
      0,
    );
    const totalVisits = days.reduce((sum, d) => sum + d.summary.visitCount, 0);

    return {
      attached: Boolean(resident.locationHistoryAttached),
      channelNumber: resolveChannelNumber(resident, hub),
      characterName: resident.name,
      hubSlug: hub.slug,
      hubName: hub.name,
      city: hub.city,
      state: hub.state,
      homeLat: resident.homeLat,
      homeLng: resident.homeLng,
      homeName: resident.homeName,
      liveFix,
      days,
      recordedFixes,
      stats: {
        daysCount: days.length,
        totalDistanceMeters,
        totalVisits,
        recordedFixCount: recordedFixes.length,
      },
    };
  },

  async exportCharacterLocationHistory(
    db: DatabaseReader,
    args: CharacterLocator & {
      daysCount?: number;
      format?: string;
      nowMs?: number;
    },
  ) {
    const data = await locationHistoryHandlers.getCharacterLocationHistory(db, args);
    const fmt = (args.format ?? 'timeline').trim().toLowerCase();
    if (fmt === 'gpx') {
      return {
        format: 'gpx' as const,
        filename: `aitown-ch${String(data.channelNumber).padStart(4, '0')}-gps.gpx`,
        contentType: 'application/gpx+xml; charset=utf-8',
        body: buildCharacterGpxTrack(
          data.characterName,
          data.channelNumber,
          data.days,
          data.recordedFixes,
        ),
      };
    }
    const jsonObj = buildGoogleSemanticTimelineJson(
      data.characterName,
      data.channelNumber,
      data.days,
      data.recordedFixes,
    );
    return {
      format: 'timeline' as const,
      filename: `aitown-ch${String(data.channelNumber).padStart(4, '0')}-Timeline.json`,
      contentType: 'application/json; charset=utf-8',
      body: JSON.stringify(jsonObj, null, 2),
      timeline: jsonObj,
    };
  },

  async attachHubLocationHistory(
    db: DatabaseWriter,
    args: {
      hubSlug: string;
      seedCheckpoints?: boolean;
      actor?: string;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const hub = await db
      .query('hubs')
      .withIndex('slug', (q) => q.eq('slug', args.hubSlug))
      .unique();
    if (!hub) {
      throw new Error(`Hub not found: ${args.hubSlug}`);
    }

    const residents = await db
      .query('townsfolk')
      .withIndex('hub', (q) => q.eq('hubSlug', hub.slug))
      .collect();

    const simMin = easternMinute(nowMs);
    let seeded = 0;

    for (const r of residents) {
      const ch = resolveChannelNumber(r, hub);
      const fix = computeLiveGpsFix(r, hub, simMin);
      const needsResidentPatch =
        !r.locationHistoryAttached ||
        r.lastGpsPlace !== fix.placeName ||
        Math.abs((r.lastGpsLat ?? 0) - fix.lat) > 0.0002 ||
        Math.abs((r.lastGpsLng ?? 0) - fix.lng) > 0.0002;
      if (needsResidentPatch) {
        await db.patch(r._id, {
          locationHistoryAttached: true,
          lastGpsLat: fix.lat,
          lastGpsLng: fix.lng,
          lastGpsPlace: fix.placeName,
          lastGpsAt: nowMs,
        });
      }

      if (args.seedCheckpoints !== false) {
        const existingRecent = await db
          .query('characterLocationHistory')
          .withIndex('characterTime', (q) =>
            q.eq('hubSlug', hub.slug).eq('idx', r.idx),
          )
          .order('desc')
          .first();
        const FOUR_HOURS_MS = 4 * 3_600_000;
        const isSamePlace = Boolean(existingRecent && existingRecent.placeName === fix.placeName);
        const isSameCoords = Boolean(
          existingRecent &&
            Math.abs(existingRecent.lat - fix.lat) < 0.0002 &&
            Math.abs(existingRecent.lng - fix.lng) < 0.0002,
        );
        const isWithin4Hours = Boolean(
          existingRecent && nowMs - existingRecent.timestampMs < FOUR_HOURS_MS,
        );
        const isRedundantSameSpot = isSamePlace && isSameCoords && isWithin4Hours;
        const shouldInsertCheckpoint =
          !existingRecent ||
          (!isRedundantSameSpot &&
            (!isSamePlace || !isSameCoords || nowMs - existingRecent.timestampMs >= 900_000));
        if (shouldInsertCheckpoint) {
          await db.insert('characterLocationHistory', {
            hubSlug: hub.slug,
            idx: r.idx,
            channelNumber: ch,
            timestampMs: nowMs,
            lat: fix.lat,
            lng: fix.lng,
            latE7: fix.latE7,
            lngE7: fix.lngE7,
            accuracyM: fix.accuracyM,
            speedMps: fix.speedMps,
            bearingDeg: fix.bearingDeg,
            placeName: fix.placeName,
            address: fix.address,
            semanticType: fix.semanticType,
            activityType: fix.activityType,
            source: 'google_timeline_sim',
            createdAt: nowMs,
          });
          seeded++;
        }
      }
    }

    if (hub.locationHistoryCount !== residents.length) {
      await db.patch(hub._id, {
        locationHistoryCount: residents.length,
      });
    }

    if (args.actor) {
      await writeAudit(db, {
        action: 'location_history.attach_hub',
        actor: args.actor,
        hubSlug: hub.slug,
        details: {
          residentsAttached: residents.length,
          checkpointsSeeded: seeded,
        },
        nowMs,
      });
    }

    return {
      hubSlug: hub.slug,
      residentsAttached: residents.length,
      checkpointsSeeded: seeded,
    };
  },

  async importLocationHistory(
    db: DatabaseWriter,
    args: CharacterLocator & {
      payload: string;
      source?: string;
      deviceId?: string;
      actor?: string;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const resident = await resolveResident(db, args);
    const hub = await db
      .query('hubs')
      .withIndex('slug', (q) => q.eq('slug', resident.hubSlug))
      .unique();
    const ch = resolveChannelNumber(resident, hub);

    const src = (
      args.source === 'phone_farm_gps' || args.source === 'operator'
        ? args.source
        : 'google_takeout'
    ) as LocationHistorySource;

    const parsed = parseLocationHistoryImport(args.payload, src, MAX_IMPORT_PER_CALL);

    for (const fx of parsed.fixes) {
      assertWithinHubMetroFence(resident.hubSlug, fx.lat, fx.lng);
    }

    for (const fx of parsed.fixes) {
      await db.insert('characterLocationHistory', {
        hubSlug: resident.hubSlug,
        idx: resident.idx,
        channelNumber: ch,
        timestampMs: fx.timestampMs,
        lat: fx.lat,
        lng: fx.lng,
        latE7: toE7(fx.lat),
        lngE7: toE7(fx.lng),
        accuracyM: fx.accuracyM,
        speedMps: fx.speedMps,
        bearingDeg: fx.bearingDeg,
        placeName: fx.placeName,
        address: fx.address,
        semanticType: fx.semanticType,
        activityType: fx.activityType,
        source: fx.source,
        deviceId: args.deviceId?.trim() || fx.deviceId,
        routeId: fx.routeId,
        createdAt: nowMs,
      });
    }

    const latest = parsed.fixes[parsed.fixes.length - 1];
    const wasUnattached = !resident.locationHistoryAttached;
    await db.patch(resident._id, {
      locationHistoryAttached: true,
      lastGpsLat: latest.lat,
      lastGpsLng: latest.lng,
      lastGpsPlace: latest.placeName,
      lastGpsAt: latest.timestampMs,
    });

    if (wasUnattached && hub) {
      await db.patch(hub._id, {
        locationHistoryCount: Math.min(
          hub.agentCount ?? 108,
          (hub.locationHistoryCount ?? 0) + 1,
        ),
      });
    }

    await writeAudit(db, {
      action: 'location_history.import',
      actor: args.actor ?? 'admin',
      hubSlug: resident.hubSlug,
      idx: resident.idx,
      channelNumber: ch,
      characterName: resident.name,
      details: {
        format: parsed.format,
        importedCount: parsed.fixes.length,
        latestLat: latest.lat,
        latestLng: latest.lng,
      },
      nowMs,
    });

    return {
      channelNumber: ch,
      characterName: resident.name,
      format: parsed.format,
      importedCount: parsed.fixes.length,
      latestFix: {
        lat: latest.lat,
        lng: latest.lng,
        placeName: latest.placeName,
        timestampMs: latest.timestampMs,
      },
    };
  },

  async recordCharacterGpsFix(
    db: DatabaseWriter,
    args: CharacterLocator & {
      lat: number;
      lng: number;
      accuracyM?: number;
      speedMps?: number;
      bearingDeg?: number;
      placeName?: string;
      address?: string;
      source?: string;
      deviceId?: string;
      actor?: string;
      nowMs?: number;
    },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    validateGpsCoord(args.lat, args.lng);
    const resident = await resolveResident(db, args);
    const hub = await db
      .query('hubs')
      .withIndex('slug', (q) => q.eq('slug', resident.hubSlug))
      .unique();
    const ch = resolveChannelNumber(resident, hub);
    const lat = roundCoord(args.lat);
    const lng = roundCoord(args.lng);
    assertWithinHubMetroFence(resident.hubSlug, lat, lng);
    const spd = args.speedMps !== undefined && args.speedMps >= 0 ? args.speedMps : 0;
    const motion = classifyMotionBySpeed(spd);
    const placeName = (args.placeName ?? '').trim().slice(0, 140) || `${hub?.city ?? 'Town'} GPS Check-In`;

    const wasUnattached = !resident.locationHistoryAttached;
    const id = await db.insert('characterLocationHistory', {
      hubSlug: resident.hubSlug,
      idx: resident.idx,
      channelNumber: ch,
      timestampMs: nowMs,
      lat,
      lng,
      latE7: toE7(lat),
      lngE7: toE7(lng),
      accuracyM: args.accuracyM && args.accuracyM > 0 ? args.accuracyM : 5.0,
      speedMps: spd,
      bearingDeg: args.bearingDeg ?? 0,
      placeName,
      address: args.address?.trim().slice(0, 200),
      semanticType: motion.semanticType,
      activityType: motion.activityType,
      source: args.source?.trim() || 'operator',
      deviceId: args.deviceId?.trim(),
      createdAt: nowMs,
    });

    await db.patch(resident._id, {
      locationHistoryAttached: true,
      lastGpsLat: lat,
      lastGpsLng: lng,
      lastGpsPlace: placeName,
      lastGpsAt: nowMs,
    });

    if (wasUnattached && hub) {
      await db.patch(hub._id, {
        locationHistoryCount: Math.min(
          hub.agentCount ?? 108,
          (hub.locationHistoryCount ?? 0) + 1,
        ),
      });
    }

    await writeAudit(db, {
      action: 'location_history.checkin',
      actor: args.actor ?? 'admin',
      hubSlug: resident.hubSlug,
      idx: resident.idx,
      channelNumber: ch,
      characterName: resident.name,
      details: { lat, lng, placeName, deviceId: args.deviceId },
      nowMs,
    });

    return {
      _id: String(id),
      channelNumber: ch,
      lat,
      lng,
      placeName,
      timestampMs: nowMs,
    };
  },

  async pruneOldLocationHistory(
    db: DatabaseWriter,
    args?: {
      nowMs?: number;
      maxAgeMs?: number;
      batchSize?: number;
      scheduler?: { runAfter: (delayMs: number, fn: any, args: any) => Promise<any> };
    },
  ) {
    const nowMs = args?.nowMs ?? Date.now();
    const maxAgeMs = args?.maxAgeMs ?? 30 * 86_400_000;
    const batchSize = Math.min(Math.max(Math.floor(args?.batchSize ?? 400), 1), 400);
    const cutoffMs = nowMs - maxAgeMs;
    const stale = await db
      .query('characterLocationHistory')
      .withIndex('recent', (q) => q.lt('timestampMs', cutoffMs))
      .order('asc')
      .take(batchSize);
    for (const row of stale) {
      await db.delete(row._id);
    }
    const hasMore = stale.length === batchSize;
    if (hasMore && args?.scheduler) {
      await args.scheduler.runAfter(
        0,
        internal.geo.locationHistory.pruneOldLocationHistoryTick,
        {},
      );
    }
    return {
      deleted: stale.length,
      cutoffMs,
      hasMore,
    };
  },
};

/* ==================== PUBLIC VIEWER & OPERATOR ENDPOINTS ==================== */

/** Public viewer query: returns real Carolinas GPS Location History for TV & Map views (zero private secrets). */
export const getPublicCharacterLocationHistory = query({
  args: {
    channelNumber: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    daysCount: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    return locationHistoryHandlers.getCharacterLocationHistory(ctx.db, {
      ...args,
      daysCount: Math.min(args.daysCount ?? 3, 7),
      recordedLimit: 30,
    });
  },
});

export const getAdminCharacterLocationHistory = query({
  args: {
    token: v.string(),
    channelNumber: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    daysCount: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return locationHistoryHandlers.getCharacterLocationHistory(ctx.db, {
      ...args,
      daysCount: args.daysCount ?? 7,
      recordedLimit: 100,
    });
  },
});

export const exportCharacterLocationHistory = query({
  args: {
    token: v.string(),
    channelNumber: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    daysCount: v.optional(v.number()),
    format: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return locationHistoryHandlers.exportCharacterLocationHistory(ctx.db, args);
  },
});

export const importLocationHistory = mutation({
  args: {
    token: v.string(),
    channelNumber: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    payload: v.string(),
    source: v.optional(v.string()),
    deviceId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return locationHistoryHandlers.importLocationHistory(ctx.db, args);
  },
});

export const recordCharacterGpsFix = mutation({
  args: {
    token: v.string(),
    channelNumber: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    lat: v.number(),
    lng: v.number(),
    accuracyM: v.optional(v.number()),
    speedMps: v.optional(v.number()),
    bearingDeg: v.optional(v.number()),
    placeName: v.optional(v.string()),
    address: v.optional(v.string()),
    source: v.optional(v.string()),
    deviceId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return locationHistoryHandlers.recordCharacterGpsFix(ctx.db, args);
  },
});

export const listHubSlugsInternal = internalQuery({
  args: {},
  handler: async (ctx) => {
    const hubs = await ctx.db.query('hubs').collect();
    hubs.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    return hubs.map((h) => h.slug);
  },
});

export const attachHubLocationHistoryInternal = internalMutation({
  args: {
    hubSlug: v.string(),
    seedCheckpoints: v.optional(v.boolean()),
    actor: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    return locationHistoryHandlers.attachHubLocationHistory(ctx.db, args);
  },
});

export const attachHubLocationHistory = mutation({
  args: {
    token: v.string(),
    hubSlug: v.string(),
    seedCheckpoints: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return locationHistoryHandlers.attachHubLocationHistory(ctx.db, {
      hubSlug: args.hubSlug,
      seedCheckpoints: args.seedCheckpoints ?? true,
      actor: 'admin',
    });
  },
});

/** Idempotent fleet action: attaches Google Location History + live GPS fixes across all 1,620 residents. */
export const attachAllLocationHistory = action({
  args: {
    token: v.string(),
    seedCheckpoints: v.optional(v.boolean()),
  },
  handler: async (
    ctx,
    args,
  ): Promise<{ hubsProcessed: number; residentsAttached: number; checkpointsSeeded: number }> => {
    requireAdminToken(args.token);
    const slugs: string[] = await ctx.runQuery(
      internal.geo.locationHistory.listHubSlugsInternal,
      {},
    );
    let residentsAttached = 0;
    let checkpointsSeeded = 0;
    for (const hubSlug of slugs) {
      const res = await ctx.runMutation(
        internal.geo.locationHistory.attachHubLocationHistoryInternal,
        {
          hubSlug,
          seedCheckpoints: args.seedCheckpoints ?? true,
          actor: 'admin-fleet-sync',
        },
      );
      residentsAttached += res.residentsAttached;
      checkpointsSeeded += res.checkpointsSeeded;
    }
    return {
      hubsProcessed: slugs.length,
      residentsAttached,
      checkpointsSeeded,
    };
  },
});

/**
 * 5-minute background cron: rotates one Carolinas hub per tick so all 1,620 characters
 * continuously refresh live GPS coordinates and accumulate real Google Location History checkpoints.
 */
export const syncLocationHistoryTick = internalMutation({
  args: {},
  handler: async (ctx) => {
    const hubs = await ctx.db.query('hubs').collect();
    if (!hubs.length) return { updated: 0 };
    hubs.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    const nowMs = Date.now();
    const slot = Math.floor(nowMs / 300_000) % hubs.length;
    const targetHub = hubs[slot];
    const res = await locationHistoryHandlers.attachHubLocationHistory(ctx.db, {
      hubSlug: targetHub.slug,
      seedCheckpoints: true,
      nowMs,
    });
    return {
      hubSlug: targetHub.slug,
      updated: res.residentsAttached,
      seeded: res.checkpointsSeeded,
    };
  },
});

export const pruneOldLocationHistoryTick = internalMutation({
  args: {},
  handler: async (ctx) => {
    return locationHistoryHandlers.pruneOldLocationHistory(ctx.db, {
      scheduler: ctx.scheduler,
    });
  },
});
