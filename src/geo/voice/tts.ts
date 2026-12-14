/**
 * Town voice playback.
 *
 * Preferred path: `POST /voice/tts` on the Convex site, which holds the
 * api.mikee.ai key and returns MP3 for one short line. If that is not
 * configured or fails, the browser's own speech voices take over, using the
 * same per-channel pitch/pace so characters still sound distinct.
 *
 * Imported on demand from TvChannelView, so the main page bundle stays light.
 */

import { voiceProfileForChannel } from '../../../convex/geo/voiceCatalog';

export type TownVoiceLine = {
  text: string;
  channelNumber: number;
};

let audioEl: HTMLAudioElement | null = null;
let currentUrl: string | null = null;
let playToken = 0;
let proxyDisabledUntil = 0;

const blobCache = new Map<string, Blob>();
const BLOB_CACHE_MAX = 40;

function apiBase(): string | null {
  const base = ((import.meta.env.VITE_CONVEX_SITE_URL as string | undefined) ?? '').replace(/\/+$/, '');
  return base || null;
}

function rememberBlob(key: string, blob: Blob): void {
  if (blobCache.size >= BLOB_CACHE_MAX) {
    const oldest = blobCache.keys().next().value;
    if (oldest !== undefined) blobCache.delete(oldest);
  }
  blobCache.set(key, blob);
}

function stopElement(): void {
  if (audioEl) {
    audioEl.onended = null;
    audioEl.onerror = null;
    audioEl.pause();
    audioEl = null;
  }
  if (currentUrl) {
    URL.revokeObjectURL(currentUrl);
    currentUrl = null;
  }
}

export function cancelTownVoice(): void {
  playToken += 1;
  stopElement();
  if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
    window.speechSynthesis.cancel();
  }
}

/**
 * Warm the browser voice list. Safe to call from the audio toggle; the API
 * path does not need it.
 */
export function primeTownVoice(): void {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
  window.speechSynthesis.getVoices();
}

function browserSpeak(text: string, channelNumber: number): void {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
  const profile = voiceProfileForChannel(channelNumber);
  const voices = window.speechSynthesis.getVoices().filter((v) => /^en([-_]|$)/i.test(v.lang));
  try {
    const utterance = new SpeechSynthesisUtterance(text);
    if (voices.length) {
      utterance.voice = voices[Math.abs(channelNumber) % voices.length];
    }
    utterance.volume = 0.86;
    utterance.rate = profile.rate;
    utterance.pitch = profile.pitch;
    window.speechSynthesis.speak(utterance);
  } catch {
    /* A browser with speech disabled is a silent stage, never a crash. */
  }
}

function playBlob(
  blob: Blob,
  rate: number,
  channelNumber: number,
  text: string,
  run: number,
): void {
  if (typeof window === 'undefined' || typeof Audio === 'undefined') {
    browserSpeak(text, channelNumber);
    return;
  }
  const url = URL.createObjectURL(blob);
  const el = new Audio(url);
  el.preload = 'auto';
  el.volume = 0.92;
  el.playbackRate = rate;
  audioEl = el;
  currentUrl = url;
  el.onended = () => {
    if (audioEl === el) {
      audioEl = null;
      currentUrl = null;
      URL.revokeObjectURL(url);
    }
  };
  el.onerror = () => {
    if (audioEl === el) {
      audioEl = null;
      currentUrl = null;
    }
    URL.revokeObjectURL(url);
    if (run === playToken) browserSpeak(text, channelNumber);
  };
  void el.play().catch(() => {
    if (audioEl === el) {
      audioEl = null;
      currentUrl = null;
    }
    URL.revokeObjectURL(url);
    if (run === playToken) browserSpeak(text, channelNumber);
  });
}

/** Speak one line. A newer call cancels this one; overlap is never intended. */
export async function speakTownLine(line: TownVoiceLine): Promise<void> {
  if (typeof window === 'undefined') return;
  const text = line.text.replace(/\s+/g, ' ').trim().slice(0, 180);
  if (!text) return;

  cancelTownVoice();
  const run = playToken;
  const profile = voiceProfileForChannel(line.channelNumber);
  const cacheKey = `${profile.voiceId}\u0000${text}`;
  const cached = blobCache.get(cacheKey);
  if (cached) {
    playBlob(cached, profile.rate, line.channelNumber, text, run);
    return;
  }

  const base = apiBase();
  if (base && Date.now() >= proxyDisabledUntil) {
    try {
      const res = await fetch(`${base}/voice/tts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, voiceId: profile.voiceId }),
        signal: AbortSignal.timeout(8000),
      });
      if (run !== playToken) return;
      const type = res.headers.get('content-type') ?? '';
      if (res.ok && type.startsWith('audio/')) {
        const blob = await res.blob();
        if (run !== playToken) return;
        rememberBlob(cacheKey, blob);
        playBlob(blob, profile.rate, line.channelNumber, text, run);
        return;
      }
      if (res.status === 429) proxyDisabledUntil = Date.now() + 30_000;
      else if (res.status === 401 || res.status === 403 || res.status === 404 || res.status === 503) {
        proxyDisabledUntil = Date.now() + 5 * 60_000;
      } else if (res.ok) {
        // A 200 that is not audio means the route is not the voice proxy.
        proxyDisabledUntil = Date.now() + 5 * 60_000;
      }
    } catch {
      proxyDisabledUntil = Date.now() + 30_000;
    }
  }

  if (run === playToken) browserSpeak(text, line.channelNumber);
}
