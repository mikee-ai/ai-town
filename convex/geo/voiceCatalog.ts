/**
 * The town voice catalogue.
 *
 * One allowlist shared by the browser and the Convex TTS proxy, so a resident
 * can never ask `api.mikee.ai/voice` for a voice the operator did not choose.
 * Everything is deterministic in the channel number: no per-resident state.
 */

export const TOWN_VOICE_IDS = [
  'mikee',
  'mikee-calm',
  'mikee-punchy',
  'pocket-flash',
  'studio-narrator',
] as const;

export type TownVoiceId = (typeof TOWN_VOICE_IDS)[number];

export type TownVoiceProfile = {
  voiceId: TownVoiceId;
  /** Playback rate. 1 is the recorded pace. */
  rate: number;
  /** Browser-speech pitch only; the cloned API voice keeps its own timbre. */
  pitch: number;
};

export function isTownVoiceId(value: unknown): value is TownVoiceId {
  return typeof value === 'string' && (TOWN_VOICE_IDS as readonly string[]).includes(value);
}

/** Stable 32-bit mixer for a non-negative channel number. */
function mix(n: number): number {
  let h = (n | 0) + 0x9e3779b9;
  h = Math.imul(h ^ (h >>> 16), 0x21f0aaad);
  h = Math.imul(h ^ (h >>> 15), 0x735a2d97);
  h ^= h >>> 15;
  return h >>> 0;
}

/**
 * Every channel gets a stable voice id plus a small pace/pitch offset, so two
 * residents sharing a voice still sound like different people.
 */
export function voiceProfileForChannel(channelNumber: number): TownVoiceProfile {
  const ch = Number.isFinite(channelNumber) ? Math.abs(Math.floor(channelNumber)) : 1;
  const h = mix(ch);
  const voiceId = TOWN_VOICE_IDS[h % TOWN_VOICE_IDS.length];
  const rate = 0.94 + ((h >>> 8) % 5) * 0.02;
  const pitch = 0.88 + ((h >>> 12) % 6) * 0.04;
  return { voiceId, rate: Number(rate.toFixed(2)), pitch: Number(pitch.toFixed(2)) };
}
