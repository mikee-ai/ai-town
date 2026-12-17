import { diaryFallback, rotateOffset } from './nightdiary';
import { dayOf, MINUTES_PER_DAY, minuteOfDay } from './geometry';

describe('B5 nightly diary', () => {
  test('rotateOffset is deterministic, spreads across residents, and survives zero counts', () => {
    expect(rotateOffset(3, 2, 108)).toBe(rotateOffset(3, 2, 108));
    expect(rotateOffset(0, 0, 108)).toBe(0);
    // Different (day, hub) pairs produce different rotations across 108 residents.
    const offs = new Set<number>();
    for (let day = 0; day < 30; day++) offs.add(rotateOffset(day, day % 15, 108));
    expect(offs.size).toBeGreaterThan(15);
    // Empty hub must not divide by zero.
    expect(rotateOffset(5, 7, 0)).toBe(0);
    expect(rotateOffset(5, 7, 1)).toBe(0);
  });

  test('day-window math: a night covers the PREVIOUS sim day', () => {
    const simMin = 5 * MINUTES_PER_DAY + 3 * 60; // day 5, 03:00
    expect(dayOf(simMin)).toBe(5);
    expect(minuteOfDay(simMin)).toBe(180);
    // Cron runs at ~03:30 ET → prior day window = day 4 (minutes 5760..7200)
    const w = { start: 4 * MINUTES_PER_DAY, end: 5 * MINUTES_PER_DAY };
    expect(w.end - w.start).toBe(MINUTES_PER_DAY);
  });

  test('diaryFallback composes only from given memory rows and is deterministic', () => {
    const src = {
      name: 'Dana',
      hubName: 'Beaufort',
      memories: [
        { text: 'Sold out of shrimp po’boys by noon', placeName: 'Dockside Market' },
        { text: 'Argued about the paint order', withName: 'Marcus' },
      ],
    };
    const a = diaryFallback(src);
    const b = diaryFallback(src);
    expect(a).toBe(b);
    expect(a).toContain('Beaufort');
    expect(a).toContain('Dockside Market');
    expect(a).toContain('Marcus');
    expect(a.length).toBeLessThanOrEqual(480);
    // No memories → still a usable, honest entry, never fabricated.
    const empty = diaryFallback({ name: 'Dana', hubName: 'Beaufort', memories: [] });
    expect(empty).toContain('quiet day');
    expect(empty.length).toBeGreaterThan(20);
  });
});
