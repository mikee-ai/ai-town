/**
 * One voice lifecycle for the town.
 *
 * TvChannelView has three ways to produce speech: a stage line, a map-mode
 * fallback, and a channel change that must cut the previous resident off.
 * Keeping them here means the cancel rules cannot drift apart.
 *
 * `tts` is imported on demand, so opening a channel without audio costs
 * nothing.
 */

import { useEffect, useRef } from 'react';
import type { BubbleLine } from '../stage3d/chatter';

type Options = {
  /** The viewer's audio toggle. */
  enabled: boolean;
  /** Line the 3D stage reports as current, or null between lines. */
  liveLine: BubbleLine | null;
  /** Map mode has no stage; speak this line instead. */
  mapText: string | null;
  /** Tuning a different resident cancels the old voice. */
  channelNumber: number | null;
  /** Clear the stage line so the next one is not treated as already spoken. */
  onChannelReset?: () => void;
};

export function useTownVoice({
  enabled,
  liveLine,
  mapText,
  channelNumber,
  onChannelReset,
}: Options): void {
  const spokenRef = useRef<string>('');
  const resetRef = useRef(onChannelReset);
  resetRef.current = onChannelReset;

  // Stage line: speak each signature once. A cleared line does not cancel the
  // audio, so a long sentence can finish after its bubble moves on.
  useEffect(() => {
    if (!enabled) {
      void import('./tts').then(({ cancelTownVoice }) => cancelTownVoice());
      return;
    }
    if (!liveLine) return;
    if (spokenRef.current === liveLine.signature) return;
    spokenRef.current = liveLine.signature;
    let cancelled = false;
    void import('./tts').then(({ speakTownLine }) => {
      if (!cancelled) {
        void speakTownLine({ text: liveLine.text, channelNumber: liveLine.channelNumber });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [enabled, liveLine]);

  // Map fallback: the latest transcript line, else the resident's thought.
  useEffect(() => {
    if (!enabled || !mapText || channelNumber === null) return;
    const sig = `map:${channelNumber}:${mapText}`;
    if (spokenRef.current === sig) return;
    spokenRef.current = sig;
    // No cleanup cancellation: a query update re-runs this effect, and the
    // in-flight import must still reach the speaker.
    void import('./tts').then(({ speakTownLine }) => {
      void speakTownLine({ text: mapText, channelNumber });
    });
  }, [enabled, mapText, channelNumber]);

  // A channel change must not speak the previous resident's last line.
  useEffect(() => {
    spokenRef.current = '';
    resetRef.current?.();
    void import('./tts').then(({ cancelTownVoice }) => cancelTownVoice());
  }, [channelNumber]);

  // Leaving the page stops the voice.
  useEffect(() => {
    return () => {
      void import('./tts').then(({ cancelTownVoice }) => cancelTownVoice());
    };
  }, []);
}
