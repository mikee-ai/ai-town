/**
 * LLM Latency & Fallback Telemetry — pure validation, classification, and percentile engine.
 *
 * Keeps zero Convex runtime imports so both `bun test` and Jest can unit-test all math.
 */

export const LLM_TELEMETRY_SOURCES = ['convex', 'computer_worker'] as const;
export type LlmTelemetrySource = (typeof LLM_TELEMETRY_SOURCES)[number];

export const LLM_TELEMETRY_TIERS = ['fast', 'hero', 'bridge'] as const;
export type LlmTelemetryTier = (typeof LLM_TELEMETRY_TIERS)[number];

export const DEFAULT_LLM_TELEMETRY_WINDOW_MS = 86_400_000;

export interface LlmTelemetryInput {
  source: string;
  tier: string;
  model: string;
  latencyMs: number;
  fallbackUsed: boolean;
  ok: boolean;
  errorKind?: string;
  channelNumber?: number;
  operation?: string;
}

export interface LlmTelemetryRow extends LlmTelemetryInput {
  createdAt: number;
}

export interface LlmTierStats {
  calls: number;
  okCount: number;
  errorCount: number;
  fallbackCount: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
}

export interface LlmSourceStats extends LlmTierStats {
  errorRate: number;
  fallbackRate: number;
}

export interface LlmTelemetrySummary {
  totalCalls: number;
  okCount: number;
  errorCount: number;
  errorRate: number;
  fallbackCount: number;
  fallbackRate: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  avgLatencyMs: number;
  maxLatencyMs: number;
  byTier: Record<string, LlmTierStats>;
  bySource: Record<string, LlmSourceStats>;
  errorBreakdown: Record<string, number>;
  lastCallAt: number | null;
}

/** Classifies an arbitrary thrown error into a bounded category without leaking secrets. */
export function classifyLlmError(err: unknown): string {
  const name = err instanceof Error ? err.name : '';
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const combined = `${name} ${msg}`;
  if (/TimeoutError|AbortError|timed out|timeout|aborted/i.test(combined)) {
    return 'timeout';
  }
  if (/HTTP\s*4\d\d/i.test(combined)) {
    return 'http_4xx';
  }
  if (/HTTP\s*5\d\d/i.test(combined)) {
    return 'http_5xx';
  }
  if (/empty reply/i.test(combined)) {
    return 'empty_reply';
  }
  if (/not configured|not set/i.test(combined)) {
    return 'not_configured';
  }
  if (/ECONNREFUSED|ENOTFOUND|ECONNRESET|fetch failed|network|URLError|socket/i.test(combined)) {
    return 'network';
  }
  return 'unknown';
}

export function validateTelemetryInput(
  input: Partial<LlmTelemetryInput>,
): { ok: true; value: LlmTelemetryInput } | { ok: false; error: string } {
  const source = String(input.source ?? '').trim().toLowerCase();
  if (!LLM_TELEMETRY_SOURCES.includes(source as LlmTelemetrySource)) {
    return {
      ok: false,
      error: `source must be one of ${LLM_TELEMETRY_SOURCES.join(', ')}`,
    };
  }

  const tier = String(input.tier ?? '').trim().toLowerCase();
  if (!LLM_TELEMETRY_TIERS.includes(tier as LlmTelemetryTier)) {
    return {
      ok: false,
      error: `tier must be one of ${LLM_TELEMETRY_TIERS.join(', ')}`,
    };
  }

  if (typeof input.latencyMs !== 'number' || !Number.isFinite(input.latencyMs) || input.latencyMs < 0) {
    return { ok: false, error: 'latencyMs must be a finite non-negative number' };
  }
  const latencyMs = Math.max(0, Math.round(input.latencyMs));

  const model = String(input.model ?? '').trim().slice(0, 120);
  const fallbackUsed = Boolean(input.fallbackUsed);
  const ok = Boolean(input.ok);

  let errorKind: string | undefined;
  if (!ok && input.errorKind !== undefined) {
    const cleaned = String(input.errorKind)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_]/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 48);
    if (cleaned) errorKind = cleaned;
  }

  let channelNumber: number | undefined;
  if (input.channelNumber !== undefined && input.channelNumber !== null) {
    const ch = Math.floor(Number(input.channelNumber));
    if (!Number.isFinite(ch) || ch <= 0) {
      return { ok: false, error: 'channelNumber must be a positive integer' };
    }
    channelNumber = ch;
  }

  let operation: string | undefined;
  if (input.operation !== undefined && input.operation !== null) {
    const op = String(input.operation).trim().slice(0, 64);
    if (op) operation = op;
  }

  return {
    ok: true,
    value: {
      source,
      tier,
      model,
      latencyMs,
      fallbackUsed,
      ok,
      ...(errorKind !== undefined ? { errorKind } : {}),
      ...(channelNumber !== undefined ? { channelNumber } : {}),
      ...(operation !== undefined ? { operation } : {}),
    },
  };
}

export function computeNearestRankPercentile(sortedAsc: number[], pct: number): number {
  if (!sortedAsc.length) return 0;
  const clampedPct = Math.min(100, Math.max(0, pct));
  if (clampedPct === 0) return sortedAsc[0];
  const idx = Math.min(
    sortedAsc.length - 1,
    Math.max(0, Math.ceil((clampedPct / 100) * sortedAsc.length) - 1),
  );
  return sortedAsc[idx];
}

function summarizeGroup(rows: LlmTelemetryRow[]): LlmTierStats {
  const latencies = rows
    .filter((r) => typeof r.latencyMs === 'number' && Number.isFinite(r.latencyMs) && r.latencyMs >= 0)
    .map((r) => Math.round(r.latencyMs))
    .sort((a, b) => a - b);
  let okCount = 0;
  let errorCount = 0;
  let fallbackCount = 0;
  for (const r of rows) {
    if (r.ok) okCount++;
    else errorCount++;
    if (r.fallbackUsed) fallbackCount++;
  }
  return {
    calls: rows.length,
    okCount,
    errorCount,
    fallbackCount,
    p50LatencyMs: computeNearestRankPercentile(latencies, 50),
    p95LatencyMs: computeNearestRankPercentile(latencies, 95),
  };
}

export function summarizeLlmTelemetry(
  rows: LlmTelemetryRow[],
  opts: { sinceMs?: number } = {},
): LlmTelemetrySummary {
  const sinceMs =
    typeof opts.sinceMs === 'number' && Number.isFinite(opts.sinceMs) ? opts.sinceMs : undefined;
  const scoped = sinceMs === undefined ? rows : rows.filter((r) => r.createdAt >= sinceMs);

  const latencies: number[] = [];
  let okCount = 0;
  let errorCount = 0;
  let fallbackCount = 0;
  let latencySum = 0;
  let maxLatencyMs = 0;
  let lastCallAt: number | null = null;
  const tierGroups = new Map<string, LlmTelemetryRow[]>();
  const sourceGroups = new Map<string, LlmTelemetryRow[]>();
  const errorBreakdown: Record<string, number> = {};

  for (const r of scoped) {
    const lat = Math.max(0, Math.round(Number.isFinite(r.latencyMs) ? r.latencyMs : 0));
    latencies.push(lat);
    latencySum += lat;
    if (lat > maxLatencyMs) maxLatencyMs = lat;
    if (lastCallAt === null || r.createdAt > lastCallAt) lastCallAt = r.createdAt;

    if (r.ok) {
      okCount++;
    } else {
      errorCount++;
      const kind = r.errorKind || 'unknown';
      errorBreakdown[kind] = (errorBreakdown[kind] ?? 0) + 1;
    }
    if (r.fallbackUsed) fallbackCount++;

    const tierList = tierGroups.get(r.tier) ?? [];
    tierList.push(r);
    tierGroups.set(r.tier, tierList);

    const srcList = sourceGroups.get(r.source) ?? [];
    srcList.push(r);
    sourceGroups.set(r.source, srcList);
  }

  latencies.sort((a, b) => a - b);
  const totalCalls = scoped.length;
  const avgLatencyMs = totalCalls > 0 ? Math.round(latencySum / totalCalls) : 0;

  const byTier: Record<string, LlmTierStats> = {};
  for (const [tier, group] of tierGroups.entries()) {
    byTier[tier] = summarizeGroup(group);
  }

  const bySource: Record<string, LlmSourceStats> = {};
  for (const [source, group] of sourceGroups.entries()) {
    const base = summarizeGroup(group);
    bySource[source] = {
      ...base,
      errorRate: base.calls > 0 ? base.errorCount / base.calls : 0,
      fallbackRate: base.calls > 0 ? base.fallbackCount / base.calls : 0,
    };
  }

  return {
    totalCalls,
    okCount,
    errorCount,
    errorRate: totalCalls > 0 ? errorCount / totalCalls : 0,
    fallbackCount,
    fallbackRate: totalCalls > 0 ? fallbackCount / totalCalls : 0,
    p50LatencyMs: computeNearestRankPercentile(latencies, 50),
    p95LatencyMs: computeNearestRankPercentile(latencies, 95),
    avgLatencyMs,
    maxLatencyMs,
    byTier,
    bySource,
    errorBreakdown,
    lastCallAt,
  };
}
