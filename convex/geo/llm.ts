/**
 * Dual-tier local LLM client for the Carolinas town.
 *
 * Primary: LLM_API_URL (https://api.mikee.ai/v1 or SSH tunnel 127.0.0.1:18888 ->
 * RadixArk/Qwen3.8-Flash-Next-NVFP4; ds4-server/DeepSeek is parked on spark).
 * Sends `X-Spark-Priority: batch` for background simulation crons so interactive
 * coding/user turns on spark always preempt town chatter, and `normal` for live
 * viewer Q&A ("Call In").
 *
 * Optional fast lane: FAST_LLM_API_URL. If fast fails or times out (>22s),
 * automatically falls back to primary.
 */

import { internal } from '../_generated/api';
import { classifyLlmError } from './llmTelemetryLogic';

export type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string };
export type LlmTier = 'hero' | 'fast';
export type LlmPriority = 'normal' | 'batch';

export type LlmTelemetryEvent = {
  source: 'convex' | 'computer_worker';
  tier: 'fast' | 'hero' | 'bridge';
  model: string;
  latencyMs: number;
  fallbackUsed: boolean;
  ok: boolean;
  errorKind?: string;
  channelNumber?: number;
  operation?: string;
};

export type LlmTelemetryOptions = {
  ctx?: { runMutation: (ref: any, args: any) => Promise<any> };
  channelNumber?: number;
  operation?: string;
  record?: (event: LlmTelemetryEvent) => void | Promise<void>;
};

export async function emitLlmTelemetry(
  telemetry: LlmTelemetryOptions | undefined,
  base: Omit<LlmTelemetryEvent, 'channelNumber' | 'operation'>,
): Promise<void> {
  if (!telemetry) return;
  const event: LlmTelemetryEvent = {
    ...base,
    ...(typeof telemetry.channelNumber === 'number' &&
    Number.isFinite(telemetry.channelNumber) &&
    telemetry.channelNumber > 0
      ? { channelNumber: Math.floor(telemetry.channelNumber) }
      : {}),
    ...(telemetry.operation ? { operation: telemetry.operation } : {}),
  };
  try {
    if (telemetry.record) {
      await telemetry.record(event);
    } else if (telemetry.ctx?.runMutation) {
      await telemetry.ctx.runMutation(
        (internal.geo as any).llmTelemetry.recordTelemetryInternal,
        event,
      );
    }
  } catch {
    // Telemetry must never break primary LLM calls.
  }
}

export const DEFAULT_LIVE_LLM_MODEL = 'RadixArk/Qwen3.8-Flash-Next-NVFP4';

export function llmConfigured(tier: LlmTier = 'hero') {
  if (tier === 'fast' && process.env.FAST_LLM_API_URL) {
    return true;
  }
  return Boolean(process.env.LLM_API_URL);
}

function targetFor(tier: LlmTier) {
  if (tier === 'fast' && process.env.FAST_LLM_API_URL) {
    return {
      base: process.env.FAST_LLM_API_URL.replace(/\/+$/, ''),
      model: process.env.FAST_LLM_MODEL || DEFAULT_LIVE_LLM_MODEL,
      key: process.env.FAST_LLM_API_KEY ?? '',
      timeoutMs: 22_000,
    };
  }
  return {
    base: (process.env.LLM_API_URL ?? '').replace(/\/+$/, ''),
    model: process.env.LLM_MODEL || DEFAULT_LIVE_LLM_MODEL,
    key: process.env.LLM_API_KEY ?? '',
    timeoutMs: 180_000,
  };
}

async function postChat(
  target: { base: string; model: string; key: string; timeoutMs: number },
  messages: ChatMessage[],
  maxTokens: number,
  temperature: number,
  priority: LlmPriority,
  reasoningEffort: 'none' | 'low' = 'none',
) {
  const res = await fetch(`${target.base}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Spark-Priority': priority,
      ...(target.key ? { Authorization: `Bearer ${target.key}` } : {}),
    },
    body: JSON.stringify({
      model: target.model,
      messages,
      max_tokens: maxTokens,
      temperature,
      reasoning_effort: reasoningEffort,
      stop: ['\n\n\n'],
    }),
    signal: AbortSignal.timeout(target.timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`LLM HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
  const json = (await res.json()) as {
    choices?: { message?: { content?: string } }[];
    timings?: { decode_tok_s?: number };
  };
  const text = json.choices?.[0]?.message?.content ?? '';
  if (!text.trim()) throw new Error('LLM returned an empty reply');
  return { text: text.trim(), tokPerSec: json.timings?.decode_tok_s, model: target.model };
}

export async function chat(
  messages: ChatMessage[],
  maxTokens = 260,
  temperature = 0.9,
  tier: LlmTier = 'hero',
  priority: LlmPriority = 'batch',
  telemetry?: LlmTelemetryOptions,
) {
  const started = Date.now();
  if (!llmConfigured(tier)) {
    await emitLlmTelemetry(telemetry, {
      source: 'convex',
      tier,
      model: '',
      latencyMs: 0,
      fallbackUsed: false,
      ok: false,
      errorKind: 'not_configured',
    });
    throw new Error('LLM_API_URL / LLM_MODEL are not set on this deployment');
  }
  const primary = targetFor('hero');
  const effort: 'none' | 'low' = tier === 'fast' || priority === 'batch' ? 'none' : 'low';
  let fallbackUsed = false;
  if (tier === 'fast' && process.env.FAST_LLM_API_URL) {
    const fast = targetFor('fast');
    if (fast.base !== primary.base || fast.model !== primary.model) {
      try {
        const res = await postChat(fast, messages, maxTokens, temperature, priority, effort);
        await emitLlmTelemetry(telemetry, {
          source: 'convex',
          tier: 'fast',
          model: res.model,
          latencyMs: Date.now() - started,
          fallbackUsed: false,
          ok: true,
        });
        return res;
      } catch {
        fallbackUsed = true;
        // Fall through to primary if fast lane is unavailable or overloaded.
      }
    }
  }
  try {
    const res = await postChat(primary, messages, maxTokens, temperature, priority, effort);
    await emitLlmTelemetry(telemetry, {
      source: 'convex',
      tier: 'hero',
      model: res.model,
      latencyMs: Date.now() - started,
      fallbackUsed,
      ok: true,
    });
    return res;
  } catch (err) {
    await emitLlmTelemetry(telemetry, {
      source: 'convex',
      tier: 'hero',
      model: primary.model,
      latencyMs: Date.now() - started,
      fallbackUsed,
      ok: false,
      errorKind: classifyLlmError(err),
    });
    throw err;
  }
}

/** Extract and parse a JSON object or array from an LLM reply (tolerating markdown fences). */
export function parseJsonBlock<T>(text: string): T | null {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const raw = fenced ? fenced[1] : text;
  const objOrArr = raw.match(/(\{[\s\S]*\}|\[[\s\S]*\])/);
  if (!objOrArr) return null;
  try {
    return JSON.parse(objOrArr[1]) as T;
  } catch {
    return null;
  }
}

/** Pull `Name: line` dialogue out of a model reply, tolerating stray markdown. */
export function parseDialogue(text: string, names: string[]): { speaker: string; text: string }[] {
  const lines = text
    .replace(/\*\*/g, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const out: { speaker: string; text: string }[] = [];
  for (const line of lines) {
    const m = line.match(/^([A-Za-z'’.\- ]{2,40}):\s*(.+)$/);
    if (!m) continue;
    const rawName = m[1].trim();
    const body = m[2].replace(/^["“]|["”]$/g, '').trim();
    if (!body) continue;
    const speaker =
      names.find((n) => n.toLowerCase() === rawName.toLowerCase()) ??
      names.find((n) => n.toLowerCase().startsWith(rawName.toLowerCase().split(' ')[0])) ??
      null;
    if (!speaker) continue;
    out.push({ speaker, text: body.slice(0, 320) });
  }
  if (out.length >= 2) return out.slice(0, 10);
  const sentences = text
    .replace(/\s+/g, ' ')
    .split(/(?<=[.?!])\s+/)
    .filter((s) => s.length > 8)
    .slice(0, 4);
  return sentences.map((s, i) => ({
    speaker: names[i % names.length],
    text: s.replace(/^[-•*\d.\s]+/, '').slice(0, 280),
  }));
}
