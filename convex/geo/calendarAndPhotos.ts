import { v } from 'convex/values';
import { internal } from '../_generated/api';
import {
  action,
  internalMutation,
  mutation,
  query,
  type DatabaseReader,
  type DatabaseWriter,
} from '../_generated/server';
import { requireAdminToken, resolveResident, writeAudit } from './admin';
import {
  buildCharacterCameraRollManifest,
  buildCharacterIcsCalendar,
  buildGeotaggedCameraRollJpeg,
  calendarFeedUrlForChannel,
  resolvePublicCalendarUrl,
  uint8ToBase64,
} from './calendarAndPhotosLogic';
import { resolveChannelNumber } from './locationHistoryLogic';
import { easternMinute } from './sim';

type CharacterLocator = {
  channelNumber?: number;
  hubSlug?: string;
  idx?: number;
};

export const calendarAndPhotosHandlers = {
  async getPublicCharacterIcs(
    db: DatabaseReader,
    args: CharacterLocator & { daysCount?: number; nowMs?: number },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const resident = await resolveResident(db, args);
    const hub = await db
      .query('hubs')
      .withIndex('slug', (q) => q.eq('slug', resident.hubSlug))
      .unique();
    if (!hub) {
      throw new Error(`Hub not found: ${resident.hubSlug}`);
    }
    const ch = resolveChannelNumber(resident, hub);
    const simMin = easternMinute(nowMs);
    const ics = buildCharacterIcsCalendar({
      resident,
      hub,
      simMin,
      daysCount: args.daysCount ?? 7,
      nowMs,
    });
    return {
      channelNumber: ch,
      characterName: resident.name,
      filename: `aitown-ch${String(ch).padStart(4, '0')}.ics`,
      calendarUrl: resolvePublicCalendarUrl(ch, resident.googleCalendarId),
      ics,
    };
  },

  async getCharacterCameraRoll(
    db: DatabaseReader,
    args: CharacterLocator & { count?: number; nowMs?: number },
  ) {
    const nowMs = args.nowMs ?? Date.now();
    const resident = await resolveResident(db, args);
    const hub = await db
      .query('hubs')
      .withIndex('slug', (q) => q.eq('slug', resident.hubSlug))
      .unique();
    if (!hub) {
      throw new Error(`Hub not found: ${resident.hubSlug}`);
    }
    const simMin = easternMinute(nowMs);
    const manifest = buildCharacterCameraRollManifest({
      resident,
      hub,
      simMin,
      count: args.count ?? 6,
    });
    return {
      ...manifest,
      calendarUrl: resolvePublicCalendarUrl(manifest.channelNumber, resident.googleCalendarId),
    };
  },

  async renderCharacterPhotoJpeg(
    db: DatabaseReader,
    args: CharacterLocator & { shotIndex?: number; nowMs?: number },
  ) {
    const manifest = await calendarAndPhotosHandlers.getCharacterCameraRoll(db, {
      ...args,
      count: 8,
    });
    const idx = Math.min(
      Math.max(Math.floor(args.shotIndex ?? 0), 0),
      Math.max(0, manifest.shots.length - 1),
    );
    const shot = manifest.shots[idx];
    if (!shot) {
      throw new Error(`No camera-roll shot available for ${manifest.characterName}`);
    }
    const bytes = buildGeotaggedCameraRollJpeg(shot);
    return {
      channelNumber: manifest.channelNumber,
      characterName: manifest.characterName,
      filename: shot.filename,
      shot,
      byteLength: bytes.length,
      base64Jpeg: uint8ToBase64(bytes),
    };
  },

  async attachHubCalendars(
    db: DatabaseWriter,
    args: {
      hubSlug: string;
      baseOrigin?: string;
      overwrite?: boolean;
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

    let updated = 0;
    for (const r of residents) {
      const ch = resolveChannelNumber(r, hub);
      const url = calendarFeedUrlForChannel(ch, args.baseOrigin ?? 'https://aitown.tv');
      if (args.overwrite || !r.googleCalendarId) {
        await db.patch(r._id, {
          googleCalendarId: url,
          profileUpdatedAt: nowMs,
          profileUpdatedBy: args.actor ?? 'admin',
        });
        updated++;
      }
    }

    await db.patch(hub._id, {
      calendarCount: residents.length,
    });

    if (args.actor) {
      await writeAudit(db, {
        action: 'calendar.attach_hub',
        actor: args.actor,
        hubSlug: hub.slug,
        details: {
          residentsTotal: residents.length,
          residentsUpdated: updated,
        },
        nowMs,
      });
    }

    return {
      hubSlug: hub.slug,
      residentsTotal: residents.length,
      residentsUpdated: updated,
    };
  },
};

export const getPublicCharacterIcs = query({
  args: {
    channelNumber: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    daysCount: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    return calendarAndPhotosHandlers.getPublicCharacterIcs(ctx.db, {
      ...args,
      daysCount: Math.min(Math.max(args.daysCount ?? 7, 1), 14),
    });
  },
});

export const getAdminCharacterCameraRoll = query({
  args: {
    token: v.string(),
    channelNumber: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    count: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return calendarAndPhotosHandlers.getCharacterCameraRoll(ctx.db, args);
  },
});

export const renderAdminCharacterPhotoJpeg = query({
  args: {
    token: v.string(),
    channelNumber: v.optional(v.number()),
    hubSlug: v.optional(v.string()),
    idx: v.optional(v.number()),
    shotIndex: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return calendarAndPhotosHandlers.renderCharacterPhotoJpeg(ctx.db, args);
  },
});

export const attachHubCalendarsInternal = internalMutation({
  args: {
    hubSlug: v.string(),
    baseOrigin: v.optional(v.string()),
    overwrite: v.optional(v.boolean()),
    actor: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    return calendarAndPhotosHandlers.attachHubCalendars(ctx.db, args);
  },
});

export const attachHubCalendars = mutation({
  args: {
    token: v.string(),
    hubSlug: v.string(),
    overwrite: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return calendarAndPhotosHandlers.attachHubCalendars(ctx.db, {
      hubSlug: args.hubSlug,
      overwrite: args.overwrite,
      actor: 'admin',
    });
  },
});

export const attachAllCalendars = action({
  args: {
    token: v.string(),
    overwrite: v.optional(v.boolean()),
  },
  handler: async (
    ctx,
    args,
  ): Promise<{ hubsProcessed: number; residentsTotal: number; residentsUpdated: number }> => {
    requireAdminToken(args.token);
    const slugs: string[] = await ctx.runQuery(
      internal.geo.locationHistory.listHubSlugsInternal,
      {},
    );
    let residentsTotal = 0;
    let residentsUpdated = 0;
    for (const hubSlug of slugs) {
      const res = await ctx.runMutation(
        internal.geo.calendarAndPhotos.attachHubCalendarsInternal,
        {
          hubSlug,
          overwrite: args.overwrite,
          actor: 'admin-calendar-sync',
        },
      );
      residentsTotal += res.residentsTotal;
      residentsUpdated += res.residentsUpdated;
    }
    return {
      hubsProcessed: slugs.length,
      residentsTotal,
      residentsUpdated,
    };
  },
});
