import { v } from 'convex/values';
import { internal } from '../_generated/api';
import { internalMutation, mutation, query } from '../_generated/server';

/**
 * D2 — Watch parties. Shareable co-viewing rooms: the host's channel change
 * propagates to every guest (guests poll `partySync` every ~2s), party chat
 * reuses the public `geoViewerChat` rows filtered by `partyCode` (already
 * supported by showbiz:postViewerChat). Token-free, rate-limited, filtered —
 * same access model as D1. Parties expire 20 min after the last heartbeat
 * (bounded at 4 h since creation) and are pruned by a cron in convex/crons.ts.
 */

const IDLE_TTL_MS = 20 * 60_000; // expire 20 min after last activity
const MAX_LIFETIME_MS = 4 * 60 * 60_000; // hard cap: 4 h
const MAX_MEMBERS = 12;
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/** Deterministic 6-char party code generator (offline-testable). */
export function makePartyCode(rand: () => number = Math.random): string {
  let code = '';
  for (let i = 0; i < 6; i++) code += CODE_ALPHABET[Math.floor(rand() * CODE_ALPHABET.length)];
  return code;
}

/** Party membership logic shared by create/join/heartbeat (pure, testable). */
export function upsertMember(
  members: { sessionId: string; handle: string; channelNumber: number; lastSeenAt: number; joinedAt: number }[],
  member: { sessionId: string; handle: string; channelNumber: number },
  now: number,
): { members: typeof members; added: boolean } {
  const existing = members.find((m) => m.sessionId === member.sessionId);
  if (existing) {
    return {
      members: members.map((m) =>
        m.sessionId === member.sessionId
          ? { ...m, handle: member.handle || m.handle, channelNumber: member.channelNumber, lastSeenAt: now }
          : m,
      ),
      added: false,
    };
  }
  if (members.length >= MAX_MEMBERS) return { members, added: false };
  return {
    members: [...members, { ...member, handle: member.handle || 'Guest', lastSeenAt: now, joinedAt: now }],
    added: true,
  };
}

function sanitizeHandle(raw: string | undefined): string {
  return (raw ?? '')
    .replace(/[^\w '’-]/g, '')
    .trim()
    .slice(0, 24);
}

function sanitizeCode(raw: string | undefined): string {
  return (raw ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 6);
}

/** Host creates a party on the channel they're watching. ≤ 1 active party per host session. */
export const createParty = mutation({
  args: { sessionId: v.string(), handle: v.optional(v.string()), channelNumber: v.number() },
  handler: async (ctx, args) => {
    const sessionId = args.sessionId.trim().slice(0, 64);
    if (!sessionId) return { ok: false, error: 'missing session' };
    const ch = Math.max(1, Math.min(1620, Math.round(args.channelNumber)));
    const agent = await ctx.db
      .query('townsfolk')
      .withIndex('channel', (q) => q.eq('channelNumber', ch))
      .unique();
    if (!agent) return { ok: false, error: 'unknown channel' };
    const now = Date.now();

    // Rate limit: one active party per host session (bounded scan of recent parties).
    const mine = await ctx.db
      .query('geoWatchParties')
      .withIndex('expiry', (q) => q.gt('activeUntil', now))
      .take(50);
    if (mine.some((p) => p.hostSessionId === sessionId && now < p.createdAt + MAX_LIFETIME_MS)) {
      return { ok: false, error: 'already hosting' };
    }

    const handle = sanitizeHandle(args.handle) || 'Host';
    const code = makePartyCode();
    const activeUntil = Math.min(now + IDLE_TTL_MS, now + MAX_LIFETIME_MS);
    await ctx.db.insert('geoWatchParties', {
      code,
      hostSessionId: sessionId,
      hostHandle: handle,
      channelNumber: ch,
      hubSlug: agent.hubSlug,
      members: [{ sessionId, handle, channelNumber: ch, lastSeenAt: now, joinedAt: now }],
      createdAt: now,
      activeUntil,
    });
    return { ok: true, code, channelNumber: ch };
  },
});

/** Join (or heartbeat) a party — idempotent upsert of membership + activity window. */
export const joinParty = mutation({
  args: { code: v.string(), sessionId: v.string(), handle: v.optional(v.string()), channelNumber: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const code = sanitizeCode(args.code);
    const sessionId = args.sessionId.trim().slice(0, 64);
    if (!code || !sessionId) return { ok: false, error: 'missing code/session' };
    const now = Date.now();
    const party = await ctx.db
      .query('geoWatchParties')
      .withIndex('code', (q) => q.eq('code', code))
      .unique();
    if (!party || now >= party.activeUntil) return { ok: false, error: 'party not found' };
    const ch =
      args.channelNumber !== undefined
        ? Math.max(1, Math.min(1620, Math.round(args.channelNumber)))
        : party.channelNumber;
    const handle = sanitizeHandle(args.handle);
    const { members } = upsertMember(party.members, { sessionId, handle, channelNumber: ch }, now);
    await ctx.db.patch(party._id, {
      members,
      activeUntil: Math.min(now + IDLE_TTL_MS, party.createdAt + MAX_LIFETIME_MS),
    });
    return { ok: true, code: party.code, channelNumber: ch, hostHandle: party.hostHandle, members: members.length };
  },
});

/** Host-only: move the whole party to another channel (guests follow within one poll). */
export const setPartyChannel = mutation({
  args: { code: v.string(), sessionId: v.string(), channelNumber: v.number() },
  handler: async (ctx, args) => {
    const code = sanitizeCode(args.code);
    const ch = Math.max(1, Math.min(1620, Math.round(args.channelNumber)));
    const party = await ctx.db
      .query('geoWatchParties')
      .withIndex('code', (q) => q.eq('code', code))
      .unique();
    if (!party) return { ok: false, error: 'party not found' };
    if (party.hostSessionId !== args.sessionId.trim().slice(0, 64)) {
      return { ok: false, error: 'host only' };
    }
    const agent = await ctx.db
      .query('townsfolk')
      .withIndex('channel', (q) => q.eq('channelNumber', ch))
      .unique();
    if (!agent) return { ok: false, error: 'unknown channel' };
    const now = Date.now();
    await ctx.db.patch(party._id, {
      channelNumber: ch,
      hubSlug: agent.hubSlug,
      activeUntil: Math.min(now + IDLE_TTL_MS, party.createdAt + MAX_LIFETIME_MS),
      members: party.members.map((m) => (m.sessionId === args.sessionId ? { ...m, channelNumber: ch, lastSeenAt: now } : m)),
    });
    return { ok: true, channelNumber: ch };
  },
});

/** Guest/host poll (~2s): returns the live party doc if still active. */
export const partySync = query({
  args: { code: v.string() },
  handler: async (ctx, args) => {
    const code = sanitizeCode(args.code);
    if (!code) return null;
    const party = await ctx.db
      .query('geoWatchParties')
      .withIndex('code', (q) => q.eq('code', code))
      .unique();
    if (!party || Date.now() >= party.activeUntil) return null;
    return {
      code: party.code,
      channelNumber: party.channelNumber,
      hubSlug: party.hubSlug,
      hostHandle: party.hostHandle,
      members: party.members.map((m) => ({ handle: m.handle, channelNumber: m.channelNumber })),
    };
  },
});

/** Cron: delete expired parties (bounded scan on the expiry index). */
export const pruneParties = internalMutation({
  args: {},
  handler: async (ctx): Promise<{ pruned: number }> => {
    const now = Date.now();
    const expired = await ctx.db
      .query('geoWatchParties')
      .withIndex('expiry', (q) => q.lt('activeUntil', now))
      .take(50);
    for (const p of expired) await ctx.db.delete(p._id);
    return { pruned: expired.length };
  },
});

/** Internal helper for tests/verification: count live parties. */
export const livePartyCount = internalMutation({
  args: {},
  handler: async (ctx): Promise<{ live: number }> => {
    const now = Date.now();
    const live = await ctx.db
      .query('geoWatchParties')
      .withIndex('expiry', (q) => q.gt('activeUntil', now))
      .take(200);
    return { live: live.length };
  },
});

void internal;
