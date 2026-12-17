/**
 * Validation and request shaping for the `/voice/tts` Convex HTTP action.
 *
 * Kept free of Convex imports so Jest can test it directly. The proxy is the
 * only place the voice key lives; the browser never sees it.
 */

import { isTownVoiceId, type TownVoiceId } from './voiceCatalog';

export const TTS_MAX_CHARS = 180;

export const TTS_DEFAULT_VOICE: TownVoiceId = 'mikee';
export const TTS_UPSTREAM_BASE = 'https://api.mikee.ai/voice/v1/text-to-speech';
export const TTS_MODEL_ID = 'eleven_flash_v2_5';

export type SanitizedTtsRequest =
  | { ok: true; text: string; voiceId: TownVoiceId }
  | { ok: false; reason: string };

/** Collapse control characters and runs of whitespace; trim the ends. */
export function cleanSpokenText(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function sanitizeTtsRequest(body: unknown): SanitizedTtsRequest {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, reason: 'invalid_body' };
  }
  const record = body as Record<string, unknown>;
  if (typeof record.text !== 'string') return { ok: false, reason: 'invalid_text' };

  const text = cleanSpokenText(record.text);
  if (text.length < 2) return { ok: false, reason: 'empty_text' };
  if (text.length > TTS_MAX_CHARS) return { ok: false, reason: 'text_too_long' };

  const requested = record.voiceId;
  if (requested !== undefined && requested !== null && !isTownVoiceId(requested)) {
    return { ok: false, reason: 'unknown_voice' };
  }

  return {
    ok: true,
    text,
    voiceId: isTownVoiceId(requested) ? requested : TTS_DEFAULT_VOICE,
  };
}

export function ttsUpstreamUrl(voiceId: TownVoiceId, outputFormat = 'mp3_44100_128'): string {
  return `${TTS_UPSTREAM_BASE}/${encodeURIComponent(voiceId)}?output_format=${encodeURIComponent(outputFormat)}`;
}

export function ttsUpstreamHeaders(apiKey: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Accept: 'audio/mpeg',
    'xi-api-key': apiKey,
  };
}

export function ttsUpstreamBody(text: string): string {
  return JSON.stringify({ text, model_id: TTS_MODEL_ID });
}

export function ttsCacheKey(voiceId: TownVoiceId, text: string): string {
  return `${voiceId}\u0000${text}`;
}
