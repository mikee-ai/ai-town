/**
 * `POST /voice/tts` — the town's only door to api.mikee.ai/voice.
 *
 * The ElevenLabs-compatible key stays on the Convex deployment. The browser
 * sends a short line and a voice id from the shared catalogue; the action
 * validates both, rate-limits by client, caches the MP3 bytes for a while, and
 * returns audio/mpeg. If no key is configured it answers 503 and the client
 * falls back to the browser's own speech voices.
 */

import { httpAction } from '../_generated/server';
import {
  TTS_MAX_CHARS,
  sanitizeTtsRequest,
  ttsCacheKey,
  ttsUpstreamBody,
  ttsUpstreamHeaders,
  ttsUpstreamUrl,
} from './voiceProxy';
import type { TownVoiceId } from './voiceCatalog';

const TTS_TIMEOUT_MS = 15_000;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_PER_WINDOW = 30;
const CACHE_MAX_ENTRIES = 64;
const CACHE_TTL_MS = 30 * 60_000;
const MAX_AUDIO_BYTES = 2_000_000;

type CacheEntry = { audio: Uint8Array; at: number };

const audioCache = new Map<string, CacheEntry>();
const requestLog = new Map<string, number[]>();

function allowedOrigin(origin: string | null): boolean {
  if (!origin) return true;
  if (origin === 'https://aitown.tv' || origin === 'https://www.aitown.tv') return true;
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}

function corsHeaders(origin: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
  if (origin) headers['Access-Control-Allow-Origin'] = origin;
  return headers;
}

function jsonResponse(
  status: number,
  body: Record<string, unknown>,
  origin: string | null,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) },
  });
}

function clientKey(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0].trim();
  return request.headers.get('cf-connecting-ip') ?? request.headers.get('x-real-ip') ?? 'local';
}

function withinRateLimit(key: string, now = Date.now()): boolean {
  const recent = (requestLog.get(key) ?? []).filter((at) => now - at < RATE_WINDOW_MS);
  if (recent.length >= RATE_MAX_PER_WINDOW) {
    requestLog.set(key, recent);
    return false;
  }
  recent.push(now);
  requestLog.set(key, recent);
  if (requestLog.size > 500) {
    for (const [k, hits] of requestLog) {
      if (!hits.some((at) => now - at < RATE_WINDOW_MS)) requestLog.delete(k);
    }
  }
  return true;
}

function readCache(key: string, now = Date.now()): Uint8Array | null {
  const entry = audioCache.get(key);
  if (!entry) return null;
  if (now - entry.at > CACHE_TTL_MS) {
    audioCache.delete(key);
    return null;
  }
  return entry.audio;
}

function writeCache(key: string, audio: Uint8Array, now = Date.now()): void {
  if (audioCache.size >= CACHE_MAX_ENTRIES) {
    const oldest = audioCache.keys().next().value;
    if (oldest !== undefined) audioCache.delete(oldest);
  }
  audioCache.set(key, { audio, at: now });
}

function audioResponse(audio: Uint8Array, origin: string | null): Response {
  // Copy so a cached buffer is never detached by the Response constructor.
  return new Response(audio.slice(), {
    status: 200,
    headers: {
      'Content-Type': 'audio/mpeg',
      'Cache-Control': 'public, max-age=3600',
      ...corsHeaders(origin),
    },
  });
}

export const voiceTtsOptions = httpAction(async (_ctx, request) => {
  const origin = request.headers.get('origin');
  if (!allowedOrigin(origin)) return jsonResponse(403, { error: 'origin_not_allowed' }, origin);
  return new Response(null, { status: 204, headers: corsHeaders(origin) });
});

export const voiceTts = httpAction(async (_ctx, request) => {
  const origin = request.headers.get('origin');
  if (!allowedOrigin(origin)) return jsonResponse(403, { error: 'origin_not_allowed' }, origin);

  if (!withinRateLimit(clientKey(request))) {
    return jsonResponse(429, { error: 'rate_limited' }, origin);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(400, { error: 'invalid_body' }, origin);
  }

  const sanitized = sanitizeTtsRequest(body);
  if (!sanitized.ok) {
    return jsonResponse(400, { error: sanitized.reason, maxChars: TTS_MAX_CHARS }, origin);
  }

  const cacheKey = ttsCacheKey(sanitized.voiceId, sanitized.text);
  const cached = readCache(cacheKey);
  if (cached) return audioResponse(cached, origin);

  const apiKey = process.env.MIKEE_VOICE_API_KEY ?? process.env.LLM_API_KEY ?? '';
  if (!apiKey) return jsonResponse(503, { error: 'voice_not_configured' }, origin);

  let upstream: Response;
  try {
    upstream = await fetch(ttsUpstreamUrl(sanitized.voiceId as TownVoiceId), {
      method: 'POST',
      headers: ttsUpstreamHeaders(apiKey),
      body: ttsUpstreamBody(sanitized.text),
      signal: AbortSignal.timeout(TTS_TIMEOUT_MS),
    });
  } catch (err) {
    console.error('[voice-tts] upstream request failed:', err instanceof Error ? err.message : 'network');
    return jsonResponse(502, { error: 'voice_upstream_unreachable' }, origin);
  }

  if (!upstream.ok) {
    const detail = await upstream.text().catch(() => '');
    console.error('[voice-tts] upstream rejected:', upstream.status, detail.slice(0, 160));
    return jsonResponse(502, { error: 'voice_upstream_failed', status: upstream.status }, origin);
  }

  const contentType = upstream.headers.get('content-type') ?? '';
  if (!contentType.startsWith('audio/')) {
    return jsonResponse(502, { error: 'voice_upstream_not_audio' }, origin);
  }

  const audio = new Uint8Array(await upstream.arrayBuffer());
  if (audio.byteLength === 0 || audio.byteLength > MAX_AUDIO_BYTES) {
    return jsonResponse(502, { error: 'voice_upstream_bad_audio' }, origin);
  }

  writeCache(cacheKey, audio);
  return audioResponse(audio, origin);
});
