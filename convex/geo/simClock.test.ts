/**
 * Town clock mode rules (geo/sim).
 *
 * The town runs on the REAL Eastern wall clock. An operator can still anchor or pause it
 * through the admin mutations, but a `sim` doc that was never explicitly anchored must never
 * silently fast-forward the on-screen clock away from the simulation (the 60x legacy doc bug).
 */
import { easternMinute, isRealtimeDoc } from './sim';

describe('town clock mode (geo/sim)', () => {
  it('treats a missing doc, an explicit realtime doc, and a legacy un-paused doc as real time', () => {
    expect(isRealtimeDoc(null)).toBe(true);
    expect(isRealtimeDoc(undefined)).toBe(true);
    expect(isRealtimeDoc({ mode: 'realtime', paused: false })).toBe(true);
    // Legacy doc written before `mode` existed: 60x fast-forward, never paused.
    expect(isRealtimeDoc({ speed: 60, paused: false } as never)).toBe(true);
  });

  it('honours an explicitly anchored doc and a deliberately paused legacy doc', () => {
    expect(isRealtimeDoc({ mode: 'anchored', paused: false })).toBe(false);
    expect(isRealtimeDoc({ mode: 'anchored', paused: true })).toBe(false);
    expect(isRealtimeDoc({ paused: true } as never)).toBe(false);
  });

  it('easternMinute is the real Eastern wall clock, minute-accurate, day-aligned to the town epoch', () => {
    // 2026-12-08 16:09 EST (21:09 UTC) — day 36 after the 2026-11-02 town epoch.
    const at = Date.UTC(2026, 11, 8, 21, 9, 30);
    expect(easternMinute(at)).toBe(36 * 1440 + 16 * 60 + 9);
    // Midnight Eastern is minute 0 of the next day, never hour 24.
    const midnight = Date.UTC(2026, 11, 9, 5, 0, 0);
    expect(easternMinute(midnight)).toBe(37 * 1440);
  });
});
