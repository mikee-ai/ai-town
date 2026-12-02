import { v } from 'convex/values';
import {
  internalMutation,
  mutation,
  query,
  type DatabaseReader,
  type DatabaseWriter,
} from '../_generated/server';
import { requireAdminToken } from './admin';
import {
  DEFAULT_LLM_TELEMETRY_WINDOW_MS,
  summarizeLlmTelemetry,
  validateTelemetryInput,
  type LlmTelemetryRow,
} from './llmTelemetryLogic';

const DEFAULT_TELEMETRY_LIMIT = 2000;
const MAX_TELEMETRY_LIMIT = 5000;

function clampLimit(limit?: number): number {
  const n = Math.floor(limit ?? DEFAULT_TELEMETRY_LIMIT);
  if (!Number.isFinite(n)) return DEFAULT_TELEMETRY_LIMIT;
  return Math.min(Math.max(n, 1), MAX_TELEMETRY_LIMIT);
}

export const llmTelemetryHandlers = {
  async recordTelemetry(
    db: DatabaseWriter,
    args: {
      source: string;
      tier: string;
      model: string;
      latencyMs: number;
      fallbackUsed: boolean;
      ok: boolean;
      errorKind?: string;
      channelNumber?: number;
      operation?: string;
    },
    nowMs: number = Date.now(),
  ) {
    const validated = validateTelemetryInput(args);
    if (!validated.ok) {
      return { ok: false as const, error: validated.error };
    }
    const id = await db.insert('llmTelemetry', {
      ...validated.value,
      createdAt: nowMs,
    });
    return {
      ok: true as const,
      id: String(id),
      createdAt: nowMs,
    };
  },

  async getSummary(
    db: DatabaseReader,
    args: {
      sinceMs?: number;
      windowMs?: number;
      source?: string;
      limit?: number;
      nowMs?: number;
    } = {},
  ) {
    const nowMs =
      typeof args.nowMs === 'number' && Number.isFinite(args.nowMs) ? args.nowMs : Date.now();
    const limit = clampLimit(args.limit);

    let sinceMs: number | undefined;
    if (typeof args.sinceMs === 'number' && Number.isFinite(args.sinceMs)) {
      sinceMs = Math.floor(args.sinceMs);
    } else if (args.windowMs === 0) {
      sinceMs = undefined;
    } else {
      const windowMs =
        typeof args.windowMs === 'number' && Number.isFinite(args.windowMs) && args.windowMs > 0
          ? Math.floor(args.windowMs)
          : DEFAULT_LLM_TELEMETRY_WINDOW_MS;
      sinceMs = nowMs - windowMs;
    }

    let rows;
    if (sinceMs !== undefined) {
      const minCreatedAt = sinceMs;
      rows = await db
        .query('llmTelemetry')
        .withIndex('createdAt', (q) => q.gte('createdAt', minCreatedAt))
        .order('desc')
        .take(limit);
    } else {
      rows = await db.query('llmTelemetry').withIndex('createdAt').order('desc').take(limit);
    }

    const sourceFilter = args.source ? args.source.trim().toLowerCase() : undefined;
    const scoped = (
      sourceFilter ? rows.filter((r: any) => r.source === sourceFilter) : rows
    ) as LlmTelemetryRow[];

    const summary = summarizeLlmTelemetry(scoped, { sinceMs });
    return {
      ok: true as const,
      sinceMs: sinceMs ?? null,
      windowMs: sinceMs !== undefined ? Math.max(0, nowMs - sinceMs) : null,
      ...summary,
    };
  },
};

export const recordTelemetryInternal = internalMutation({
  args: {
    source: v.string(),
    tier: v.string(),
    model: v.string(),
    latencyMs: v.number(),
    fallbackUsed: v.boolean(),
    ok: v.boolean(),
    errorKind: v.optional(v.string()),
    channelNumber: v.optional(v.number()),
    operation: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    return llmTelemetryHandlers.recordTelemetry(ctx.db, args);
  },
});

export const recordTelemetry = mutation({
  args: {
    token: v.string(),
    source: v.string(),
    tier: v.string(),
    model: v.string(),
    latencyMs: v.number(),
    fallbackUsed: v.boolean(),
    ok: v.boolean(),
    errorKind: v.optional(v.string()),
    channelNumber: v.optional(v.number()),
    operation: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    const { token: _tok, ...rest } = args;
    return llmTelemetryHandlers.recordTelemetry(ctx.db, rest);
  },
});

export const getSummary = query({
  args: {
    token: v.string(),
    sinceMs: v.optional(v.number()),
    windowMs: v.optional(v.number()),
    source: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    requireAdminToken(args.token);
    return llmTelemetryHandlers.getSummary(ctx.db, {
      sinceMs: args.sinceMs,
      windowMs: args.windowMs,
      source: args.source,
      limit: args.limit,
    });
  },
});
