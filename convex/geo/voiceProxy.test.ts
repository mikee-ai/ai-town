import {
  TTS_MAX_CHARS,
  cleanSpokenText,
  sanitizeTtsRequest,
  ttsCacheKey,
  ttsUpstreamBody,
  ttsUpstreamHeaders,
  ttsUpstreamUrl,
} from './voiceProxy';
import { TOWN_VOICE_IDS, isTownVoiceId, voiceProfileForChannel } from './voiceCatalog';

describe('town voice catalogue', () => {
  test('every channel maps to a stable allowed voice with human-rate offsets', () => {
    for (const ch of [1, 37, 110, 541, 1619]) {
      const a = voiceProfileForChannel(ch);
      const b = voiceProfileForChannel(ch);
      expect(a).toEqual(b);
      expect(isTownVoiceId(a.voiceId)).toBe(true);
      expect(a.rate).toBeGreaterThanOrEqual(0.94);
      expect(a.rate).toBeLessThanOrEqual(1.02);
      expect(a.pitch).toBeGreaterThanOrEqual(0.88);
      expect(a.pitch).toBeLessThanOrEqual(1.08);
    }
  });

  test('the fleet uses more than one voice', () => {
    const used = new Set(
      Array.from({ length: 120 }, (_, i) => voiceProfileForChannel(i + 1).voiceId),
    );
    expect(used.size).toBeGreaterThanOrEqual(3);
  });

  test('garbage channel input still yields a catalogued voice', () => {
    for (const bad of [Number.NaN, -12, 1.9, Number.POSITIVE_INFINITY]) {
      expect(isTownVoiceId(voiceProfileForChannel(bad).voiceId)).toBe(true);
    }
  });
});

describe('sanitizeTtsRequest', () => {
  test('trims and collapses a spoken line', () => {
    const result = sanitizeTtsRequest({ text: '  They finally   fixed\nthat light.  ', voiceId: 'mikee-calm' });
    expect(result).toEqual({ ok: true, text: 'They finally fixed that light.', voiceId: 'mikee-calm' });
  });

  test('drops control characters instead of reading them aloud', () => {
    expect(cleanSpokenText('Two\u0000minutes\u0007.')).toBe('Two minutes .');
  });

  test('uses the default voice when none is requested', () => {
    const result = sanitizeTtsRequest({ text: 'I am almost there.' });
    expect(result.ok && result.voiceId).toBe('mikee');
  });

  test('rejects empty, short, long, and malformed bodies', () => {
    expect(sanitizeTtsRequest(null).ok).toBe(false);
    expect(sanitizeTtsRequest([]).ok).toBe(false);
    expect(sanitizeTtsRequest({ text: '   ' }).ok).toBe(false);
    expect(sanitizeTtsRequest({ text: 'a' }).ok).toBe(false);
    expect(sanitizeTtsRequest({ text: 'x'.repeat(TTS_MAX_CHARS + 1) }).ok).toBe(false);
    expect(sanitizeTtsRequest({ text: 'Fine.' }).ok).toBe(true);
    expect(sanitizeTtsRequest({ text: 'x'.repeat(TTS_MAX_CHARS) }).ok).toBe(true);
  });

  test('only catalogued voices pass', () => {
    const bad = sanitizeTtsRequest({ text: 'Good evening.', voiceId: 'not-a-voice' });
    expect(bad).toEqual({ ok: false, reason: 'unknown_voice' });
    expect(TOWN_VOICE_IDS).toContain('pocket-flash');
  });
});

describe('voice upstream request', () => {
  test('builds the ElevenLabs-compatible path and output format', () => {
    expect(ttsUpstreamUrl('mikee')).toBe(
      'https://api.mikee.ai/voice/v1/text-to-speech/mikee?output_format=mp3_44100_128',
    );
  });

  test('carries the key only in the proxy header', () => {
    expect(ttsUpstreamUrl('mikee')).not.toContain('test-key');
    expect(ttsUpstreamBody('Good evening.')).not.toContain('test-key');
    expect(ttsUpstreamHeaders('test-key')['xi-api-key']).toBe('test-key');
  });

  test('sends the short-line model and text', () => {
    expect(JSON.parse(ttsUpstreamBody('Good evening.'))).toEqual({
      text: 'Good evening.',
      model_id: 'eleven_flash_v2_5',
    });
  });

  test('cache keys keep voice and text apart', () => {
    expect(ttsCacheKey('mikee', 'Hi.')).not.toBe(ttsCacheKey('mikee-calm', 'Hi.'));
    expect(ttsCacheKey('mikee', 'Hi.')).toBe(ttsCacheKey('mikee', 'Hi.'));
  });
});
