/**
 * Handler-level tests for `POST /voice/tts`.
 *
 * No network: every case here is answered before the upstream fetch, so a
 * missing key or a bad request never reaches api.mikee.ai.
 */

import { TTS_MAX_CHARS } from './voiceProxy';
import { handleVoiceTts, handleVoiceTtsOptions } from './voiceHandler';

const savedKeys: Record<string, string | undefined> = {};

beforeAll(() => {
  savedKeys.MIKEE_VOICE_API_KEY = process.env.MIKEE_VOICE_API_KEY;
  savedKeys.LLM_API_KEY = process.env.LLM_API_KEY;
  delete process.env.MIKEE_VOICE_API_KEY;
  delete process.env.LLM_API_KEY;
});

afterAll(() => {
  for (const [key, value] of Object.entries(savedKeys)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

let ipCounter = 0;

function post(body: unknown, headers: Record<string, string> = {}): Request {
  ipCounter += 1;
  return new Request('https://example.convex.site/voice/tts', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://aitown.tv',
      'x-forwarded-for': `198.51.100.${ipCounter}`,
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function bodyOf(response: Response): Promise<Record<string, unknown>> {
  return response.json() as Promise<Record<string, unknown>>;
}

describe('voice TTS handler', () => {
  test('preflight answers 204 with CORS for the town origin', async () => {
    const res = await handleVoiceTtsOptions(
      new Request('https://example.convex.site/voice/tts', {
        method: 'OPTIONS',
        headers: { Origin: 'https://aitown.tv' },
      }),
    );
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe('https://aitown.tv');
    expect(res.headers.get('access-control-allow-methods')).toBe('POST, OPTIONS');
  });

  test('a foreign origin is refused', async () => {
    const res = await handleVoiceTts(post({ text: 'Hello there' }, { Origin: 'https://evil.example' }));
    expect(res.status).toBe(403);
    expect(await bodyOf(res)).toEqual({ error: 'origin_not_allowed' });
  });

  test('broken JSON is a 400, not a crash', async () => {
    const res = await handleVoiceTts(post('{"text":'));
    expect(res.status).toBe(400);
    expect(await bodyOf(res)).toEqual({ error: 'invalid_body' });
  });

  test('a line over the limit names the limit', async () => {
    const res = await handleVoiceTts(post({ text: 'x'.repeat(TTS_MAX_CHARS + 1) }));
    expect(res.status).toBe(400);
    expect(await bodyOf(res)).toEqual({ error: 'text_too_long', maxChars: TTS_MAX_CHARS });
  });

  test('an unknown voice is refused before any upstream call', async () => {
    const res = await handleVoiceTts(post({ text: 'Hello there', voiceId: 'not-a-voice' }));
    expect(res.status).toBe(400);
    expect(await bodyOf(res)).toEqual({ error: 'unknown_voice', maxChars: TTS_MAX_CHARS });
  });

  test('an oversized body stops at 413', async () => {
    const res = await handleVoiceTts(post({ text: 'ok', pad: 'y'.repeat(5000) }));
    expect(res.status).toBe(413);
    expect(await bodyOf(res)).toEqual({ error: 'payload_too_large' });
  });

  test('without a key it asks the client to use the browser voice', async () => {
    const res = await handleVoiceTts(post({ text: 'Hello there', voiceId: 'mikee' }));
    expect(res.status).toBe(503);
    expect(await bodyOf(res)).toEqual({ error: 'voice_not_configured' });
  });

  test('a configured proxy secret shuts the direct URL', async () => {
    process.env.MIKEE_VOICE_PROXY_SECRET = 'test-secret';
    try {
      const direct = await handleVoiceTts(post({ text: 'Hello there' }));
      expect(direct.status).toBe(403);
      expect(await bodyOf(direct)).toEqual({ error: 'proxy_required' });

      // The proxy hop gets past the gate and reaches the no-key branch.
      const proxied = await handleVoiceTts(
        post({ text: 'Hello there' }, { 'x-aitown-proxy': 'test-secret' }),
      );
      expect(proxied.status).toBe(503);
    } finally {
      delete process.env.MIKEE_VOICE_PROXY_SECRET;
    }
  });

  test('one caller cannot spend the key faster than the window allows', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 22; i++) {
      const res = await handleVoiceTts(
        post({ text: 'Hello there' }, { 'x-forwarded-for': '203.0.113.9' }),
      );
      statuses.push(res.status);
    }
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThan(0);
    expect(statuses[0]).not.toBe(429);
  });
});
