import { syncTuneInSession } from './life';
import { buildFallbackReflection, extractReflectionsFromReply } from './reflect';
import { baselineVitals, dayOf, effectiveVitals, formatTownTime, inPriorDayWindow, minuteOfDay, positionAt, priorDayWindow, statusAt } from './geometry';
import { buildBaselinePersona, buildHome, buildRichSchedules, classifyArchetype } from './schedules';
import hubData from '../../data/geo/hubs.json';

describe('Geo living simulation core', () => {
  const hubs = (hubData as any).hubs as any[];
  const asheville = hubs.find((h) => h.slug === 'asheville')!;

  // B1 — "Reflections on yesterday": the pure prior-day window used by reflect.ts.
  test('priorDayWindow covers minute 0 and 1439 of the prior day, and nothing else', () => {
    // Currently mid day 5 → prior day is day 4: minutes [5760, 7200).
    const midDay5 = 5 * 1440 + 12 * 60 + 30;
    let w = priorDayWindow(midDay5);
    expect(w.day).toBe(4);
    expect(w.start).toBe(4 * 1440);
    expect(w.end).toBe(5 * 1440);
    expect(inPriorDayWindow(midDay5, 4 * 1440)).toBe(true); // minute 0 of prior day
    expect(inPriorDayWindow(midDay5, 4 * 1440 + 1439)).toBe(true); // last minute of prior day
    expect(inPriorDayWindow(midDay5, 5 * 1440)).toBe(false); // first minute of today
    expect(inPriorDayWindow(midDay5, 5 * 1440 - 1)).toBe(true); // inclusive-exclusive end

    // Boundary: exactly at the start of day 0 → prior "day" is day -1 (unseeded history).
    w = priorDayWindow(0);
    expect(w.day).toBe(-1);
    expect(w.start).toBe(-1440);
    expect(w.end).toBe(0);

    // Boundary: first minute of day 1 (minute 1440) → prior day 0, minute 0..1439.
    w = priorDayWindow(1440);
    expect(w.day).toBe(0);
    expect(inPriorDayWindow(1440, 0)).toBe(true);
    expect(inPriorDayWindow(1440, 1439)).toBe(true);
    expect(inPriorDayWindow(1440, 1440)).toBe(false);

    // Last minute of day 7 (minute 8*1440 - 1) → prior day 6 fully covered.
    w = priorDayWindow(8 * 1440 - 1);
    expect(w.day).toBe(6);
    expect(inPriorDayWindow(8 * 1440 - 1, 6 * 1440 + 1439)).toBe(true);
    expect(inPriorDayWindow(8 * 1440 - 1, 7 * 1440)).toBe(false);
  });

  test('buildHome produces 108 unique addresses and coordinates on land', () => {
    const coords = new Set<string>();
    const names = new Set<string>();
    for (let i = 0; i < 108; i++) {
      const h = buildHome(asheville, i);
      coords.add(`${h.homeLat},${h.homeLng}`);
      names.add(h.homeName);
      expect(Math.abs(h.homeLat - asheville.lat)).toBeLessThan(0.05);
      expect(Math.abs(h.homeLng - asheville.lng)).toBeLessThan(0.05);
    }
    expect(coords.size).toBe(108);
    expect(names.size).toBeGreaterThan(95);
  });

  test('statusAt accurately separates home overnight from daytime venues and walking', () => {
    const home = buildHome(asheville, 4);
    const sched = buildRichSchedules(asheville, 4, 'office_day', 'attorney', 'Asheville', home.homeName);
    const agent = {
      idx: 4,
      name: 'Ada Bailey',
      role: 'attorney',
      day: sched.day,
      weekendDay: sched.weekendDay,
      homeName: home.homeName,
      homeLat: home.homeLat,
      homeLng: home.homeLng,
    };

    const nightStatus = statusAt(agent, 2 * 60, 0);
    expect(nightStatus.state).toBe('home');

    const noonStatus = statusAt(agent, 12 * 60, 0);
    expect(noonStatus.state).not.toBe('home');

    const posNight = positionAt(agent, asheville, 2 * 60, 0);
    expect(posNight.lat).toBe(home.homeLat);
    expect(posNight.lng).toBe(home.homeLng);
    expect(posNight.walking).toBe(false);
  });

  test('evening_service residents remain active late at night', () => {
    const home = buildHome(asheville, 12);
    const sched = buildRichSchedules(asheville, 12, 'evening_service', 'bartender', 'The Rhu', home.homeName);
    const agent = {
      idx: 12,
      day: sched.day,
      weekendDay: sched.weekendDay,
      homeName: home.homeName,
      homeLat: home.homeLat,
      homeLng: home.homeLng,
    };
    // 10:30 PM
    const lateStatus = statusAt(agent, 22 * 60 + 30, 0);
    expect(lateStatus.state).toBe('at');
  });

  test('weekend schedules differ from weekday schedules', () => {
    const home = buildHome(asheville, 1);
    const sched = buildRichSchedules(asheville, 1, 'office_day', 'paralegal', 'Asheville', home.homeName);
    expect(sched.day).not.toEqual(sched.weekendDay);
  });

  test('baselineVitals & persona generation cover all archetypes cleanly', () => {
    expect(classifyArchetype('bartender at Bar', [], 0)).toBe('evening_service');
    expect(classifyArchetype('barista at Cafe', [], 0)).toBe('early_craft');
    expect(classifyArchetype('attorney', [], 0)).toBe('office_day');

    const home = buildHome(asheville, 0);
    const sched = buildRichSchedules(asheville, 0, 'early_craft', 'barista', 'The Rhu', home.homeName);
    const persona = buildBaselinePersona({
      idx: 0,
      name: 'Lola Payne',
      age: 29,
      role: 'barista at The Rhu',
      workplace: 'The Rhu',
      bio: 'Local barista.',
      traits: ['early riser', 'warm'],
      hubName: asheville.name,
      city: asheville.city,
      state: asheville.state,
      region: asheville.region,
      homeName: home.homeName,
      favoritePlaceName: sched.favoritePlace.name,
      archetype: 'early_craft',
    });
    expect(persona.persona.characterfile.secrets.length).toBeGreaterThan(0);
    expect(persona.persona.bigFive.openness).toBeGreaterThanOrEqual(0);

    const vitals = baselineVitals(
      { idx: 0, name: 'Lola Payne', role: 'barista', homeName: home.homeName },
      { state: 'home', placeName: home.homeName },
      120,
      { tempF: 48, condition: 'Clear sky', isRaining: false },
    );
    expect(vitals.energy).toBeGreaterThan(0);
    expect(formatTownTime(minuteOfDay(120))).toBe('2:00 AM');
    expect(dayOf(1500)).toBe(1);

    const walkingVitals = effectiveVitals(
      { idx: 0, name: 'Lola Payne', role: 'barista', homeName: home.homeName },
      {
        state: 'walking',
        fromName: 'Home',
        toName: 'The Rhu',
        fromPlaceId: 'home',
        toPlaceId: 'cafe-1',
        legIndex: -1,
        reverse: false,
        progress: 0.5,
        etaMinutes: 1,
        distanceM: 100,
      },
      480,
      { tempF: 55, condition: 'Clear', isRaining: false },
      { mood: 'Asleep', currentActivity: 'sleeping', currentThought: 'old', lastThoughtAt: Date.now() },
    );
    expect(walkingVitals.mood).not.toBe('Asleep');
    expect(walkingVitals.thought).toContain('1 minute out');
  });

  test('syncTuneInSession deduplicates racing session rows and throttles OCC read/write contention', async () => {
    const tables: Record<string, any[]> = {
      geoViewSessions: [
        { _id: 'vs:1', sessionId: 'tab-abc', channelNumber: 110, hubSlug: 'charlotte', idx: 1, lastSeenAt: 100_000 },
        { _id: 'vs:2', sessionId: 'tab-abc', channelNumber: 110, hubSlug: 'charlotte', idx: 1, lastSeenAt: 100_050 },
      ],
      geoViewership: [
        { _id: 'vw:110', hubSlug: 'charlotte', idx: 1, channelNumber: 110, viewers: 1, peakViewers: 2, updatedAt: 100_000 },
      ],
    };
    let patchCalls = 0;
    let deleteCalls = 0;
    const fakeDb = {
      query: (table: string) => ({
        withIndex: (_idx: string, fn?: (q: any) => any) => {
          let rows = [...(tables[table] ?? [])];
          if (fn) {
            const preds: Array<(r: any) => boolean> = [];
            const b = {
              eq: (k: string, v: any) => { preds.push((r) => r[k] === v); return b; },
              gt: (k: string, v: any) => { preds.push((r) => r[k] > v); return b; },
            };
            fn(b);
            rows = rows.filter((r) => preds.every((p) => p(r)));
          }
          return {
            collect: async () => rows,
            unique: async () => {
              if (rows.length > 1) throw new Error('Duplicate unique row');
              return rows[0] ?? null;
            },
          };
        },
      }),
      patch: async (id: string, fields: Record<string, any>) => {
        patchCalls++;
        for (const list of Object.values(tables)) {
          const hit = list.find((r) => r._id === id);
          if (hit) Object.assign(hit, fields);
        }
      },
      insert: async (table: string, doc: Record<string, any>) => {
        const id = `${table}:${tables[table].length + 10}`;
        tables[table].push({ _id: id, ...doc });
        return id;
      },
      delete: async (id: string) => {
        deleteCalls++;
        for (const k of Object.keys(tables)) {
          tables[k] = tables[k].filter((r) => r._id !== id);
        }
      },
    };

    // Within 35s on same channel: deduplicates extra session row, zero patches, zero viewership bumps
    const r1 = await syncTuneInSession(fakeDb as any, {
      sessionId: 'tab-abc',
      ch: 110,
      hubSlug: 'charlotte',
      idx: 1,
      now: 110_000,
    });
    expect(r1.deduped).toBe(1);
    expect(deleteCalls).toBe(1);
    expect(r1.wroteSession).toBe(false);
    expect(r1.bumpedViewership).toBe(false);
    expect(patchCalls).toBe(0);

    // Same-channel heartbeat at +40s updates lastSeenAt ONLY without bumping geoViewership
    const r2 = await syncTuneInSession(fakeDb as any, {
      sessionId: 'tab-abc',
      ch: 110,
      hubSlug: 'charlotte',
      idx: 1,
      now: 145_000,
    });
    expect(r2.wroteSession).toBe(true);
    expect(r2.bumpedViewership).toBe(false);
    expect(patchCalls).toBe(1);

    // Returning after >=90s stale decay revives geoViewership aggregate
    tables.geoViewership[0].viewers = 0;
    const r3 = await syncTuneInSession(fakeDb as any, {
      sessionId: 'tab-abc',
      ch: 110,
      hubSlug: 'charlotte',
      idx: 1,
      now: 250_000,
    });
    expect(r3.wroteSession).toBe(true);
    expect(r3.bumpedViewership).toBe(true);
    expect(tables.geoViewership[0].viewers).toBe(1);
  });

  test('extractReflectionsFromReply handles wrapped JSON, city/state labels, and grounded fallback', () => {
    const src = {
      resident: {
        name: 'Lola Payne',
        age: 29,
        role: 'barista',
        traits: ['warm', 'observant'],
        currentGoal: 'Become a regular at The Rhu',
        hubName: 'Downtown Asheville',
      },
      city: 'Asheville',
      state: 'NC',
      weather: '58F, Clear',
      memories: [
        { kind: 'chat', text: 'Talked espresso roast profiles.', withName: 'Ada Bailey', placeName: 'The Rhu' },
        { kind: 'event', text: 'Walked past Pack Square after closing.', placeName: 'Pack Square' },
        { kind: 'chat', text: 'Shared umbrella tips before the drizzle.', withName: 'Ada Bailey', placeName: 'The Rhu' },
      ],
      people: ['Lola Payne', 'Ada Bailey'],
      places: ['The Rhu', 'Pack Square'],
    };
    const wrapped = JSON.stringify({
      reflections: [
        {
          text: 'Talking espresso roast profiles with Ada Bailey at The Rhu reminded me why I love mornings in Asheville.',
          importance: 8,
        },
      ],
    });
    const out = extractReflectionsFromReply(wrapped, src);
    expect(out).toHaveLength(1);
    expect(out[0].importance).toBe(8);
    expect(out[0].text).toContain('Ada Bailey');

    const fb = buildFallbackReflection(src);
    expect(fb.length).toBeGreaterThanOrEqual(25);
    expect(fb).toContain('The Rhu');
  });
});
