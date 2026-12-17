import { v } from 'convex/values';
import { internalMutation, query } from '../_generated/server';
import { easternMinute } from './sim';

/**
 * C2 — Trending now + viewer counts.
 * Sessions: one `geoViewSessions` row per browser tab (upserted by geo.life.tuneIn).
 * Viewers = live sessions (lastSeenAt within 90s). This module:
 *   - decayViewership (cron): recounts live viewers per aggregate row, prunes
 *     stale sessions (bounded index scans).
 *   - trending: top 8 channels by live viewers for the ChannelGuide strip.
 *   - channelViewers: single-channel chip for TvChannelView.
 */

export const decayViewership = internalMutation({
  args: {},
  handler: async (ctx): Promise<{ pruned: number; updated: number }> => {
    const now = Date.now();
    const cutoff = now - 90_000;

    // Prune stale sessions — bounded scan on the stale index.
    const stale = await ctx.db
      .query('geoViewSessions')
      .withIndex('stale', (q) => q.lt('lastSeenAt', cutoff))
      .take(60);
    for (const s of stale) await ctx.db.delete(s._id);

    // Recount only aggregate rows not freshly touched by tuneIn (prevents OCC contention).
    const rows = await ctx.db
      .query('geoViewership')
      .withIndex('viewers', (q) => q.gt('viewers', 0))
      .take(40);
    let updated = 0;
    for (const row of rows) {
      if (now - row.updatedAt < 40_000) continue;
      const live = await ctx.db
        .query('geoViewSessions')
        .withIndex('channel', (q) => q.eq('channelNumber', row.channelNumber).gt('lastSeenAt', cutoff))
        .collect();
      const viewers = live.length;
      if (viewers !== row.viewers) {
        await ctx.db.patch(row._id, { viewers, updatedAt: now });
        updated++;
      }
    }
    return { pruned: stale.length, updated };
  },
});

/** 🔥 Top 8 channels by live viewers (bounded: aggregates with viewers > 0). */
export const trending = query({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const cutoff = now - 90_000;
    const rows = await ctx.db
      .query('geoViewership')
      .withIndex('viewers', (q) => q.gt('viewers', 0))
      .take(40);
    const live = rows
      .filter((r) => now - r.updatedAt < 3_600_000)
      .map((r) => ({ ...r, liveViewers: r.viewers }));
    live.sort((a, b) => b.liveViewers - a.liveViewers);
    const top = live.slice(0, 8);

    const out = [];
    for (const t of top) {
      const resident = await ctx.db
        .query('townsfolk')
        .withIndex('hubIdx', (q) => q.eq('hubSlug', t.hubSlug).eq('idx', t.idx))
        .unique();
      if (!resident) continue;
      // Recount precisely so the strip matches the actual live sessions.
      const sessions = await ctx.db
        .query('geoViewSessions')
        .withIndex('channel', (q) => q.eq('channelNumber', t.channelNumber).gt('lastSeenAt', cutoff))
        .collect();
      out.push({
        channelNumber: t.channelNumber,
        hubSlug: t.hubSlug,
        hubName: resident.hubName,
        idx: t.idx,
        name: resident.name,
        role: resident.role,
        color: resident.color,
        avatar: resident.avatar,
        viewers: sessions.length || t.viewers,
        peakViewers: t.peakViewers,
      });
    }
    out.sort((a, b) => b.viewers - a.viewers);
    return out;
  },
});

/** Single-channel viewer chip: live count + peak. */
export const channelViewers = query({
  args: { channelNumber: v.number() },
  handler: async (ctx, args) => {
    const now = Date.now();
    const cutoff = now - 90_000;
    const sessions = await ctx.db
      .query('geoViewSessions')
      .withIndex('channel', (q) => q.eq('channelNumber', args.channelNumber).gt('lastSeenAt', cutoff))
      .collect();
    const agg = await ctx.db
      .query('geoViewership')
      .withIndex('channel', (q) => q.eq('channelNumber', args.channelNumber))
      .unique();
    return {
      viewers: sessions.length,
      peakViewers: agg?.peakViewers ?? sessions.length,
      checkedAt: easternMinute(now),
    };
  },
});
