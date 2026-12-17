import { buildHome, buildRichSchedules } from './schedules';
import { positionAt, statusAt } from './geometry';
import { assignBeatIntent, parkCast } from './intent';
import {
  INTENT_WINDOW_MINUTES,
  activeIntent,
  buildBeatIntent,
  type TownIntent,
} from './intentLogic';
import hubData from '../../data/geo/hubs.json';

/**
 * The consequence unit: a due beat must change where its participants are.
 * `statusAt` is the single place every view asks "where is this person", so a
 * focused test here covers the camera, the resident card, the picker and the
 * share metadata at once.
 */
describe('Consequence engine — an intent moves the resident', () => {
  const hubs = (hubData as any).hubs as any[];
  const hub = hubs.find((h) => h.slug === 'asheville')!;

  const home = buildHome(hub, 4);
  const sched = buildRichSchedules(hub, 4, 'office_day', 'attorney', 'Asheville', home.homeName);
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

  const minute = 12 * 60; // noon, a minute the plan spends at a venue
  const day = 3;
  const venue = hub.places.find(
    (place: any) => place.id && place.name !== (statusAt(agent, minute, day) as any).placeName,
  )!;

  const intent = (overrides: Partial<TownIntent> = {}): TownIntent => ({
    kind: 'storyline-beat',
    placeName: venue.name,
    placeId: venue.id,
    placeKind: venue.kind,
    reason: 'Harbor Fest goes up on the waterfront',
    sourceId: 'storyline:test',
    fromSimMinute: day * 1440 + minute - 10,
    untilSimMinute: day * 1440 + minute - 10 + INTENT_WINDOW_MINUTES,
    createdAt: day * 1440 * 60_000,
    ...overrides,
  });

  test('without an intent the resident follows the day plan', () => {
    const plan = statusAt(agent, minute, day);

    expect(plan.state).toBe('at');
    expect((plan as any).placeName).not.toBe(venue.name);
    expect(statusAt({ ...agent, currentIntent: undefined }, minute, day)).toEqual(plan);
  });

  test('an active intent puts the resident at the beat venue, with the beat as activity', () => {
    const moved = statusAt({ ...agent, currentIntent: intent() } as never, minute, day);

    expect(moved.state).toBe('at');
    expect((moved as any).placeName).toBe(venue.name);
    expect((moved as any).placeId).toBe(venue.id);
    expect((moved as any).kind).toBe(venue.kind);
    expect((moved as any).activity).toBe('Harbor Fest goes up on the waterfront');
    // The window is clipped to the day it belongs to, so a card never says "until 3pm tomorrow".
    expect((moved as any).since).toBe(minute - 10);
    expect((moved as any).until).toBe(minute - 10 + INTENT_WINDOW_MINUTES);
  });

  test('the intent starts and ends on its own minute, and then the plan resumes', () => {
    const live = intent();
    const before = { ...agent, currentIntent: live };

    // One minute before the beat the plan still runs.
    expect(statusAt(before as never, minute - 11, day)).toEqual(statusAt(agent, minute - 11, day));
    // The first minute of the window is the venue.
    expect((statusAt(before as never, minute - 10, day) as any).placeName).toBe(venue.name);
    // The last minute is still the venue; the exact end is not.
    expect((statusAt(before as never, minute - 10 + INTENT_WINDOW_MINUTES - 1, day) as any).placeName).toBe(
      venue.name,
    );
    expect(statusAt(before as never, minute - 10 + INTENT_WINDOW_MINUTES, day)).toEqual(
      statusAt(agent, minute - 10 + INTENT_WINDOW_MINUTES, day),
    );
  });

  test('the window is absolute, so it cannot replay on a later day', () => {
    const before = { ...agent, currentIntent: intent() };

    expect(activeIntent(intent(), 0, day + 1)).toBeUndefined();
    expect(statusAt(before as never, minute, day + 1)).toEqual(statusAt(agent, minute, day + 1));
  });

  test('positionAt moves the body to the venue, not only the label', () => {
    const plan = positionAt(agent, hub, minute, day);
    const moved = positionAt({ ...agent, currentIntent: intent() } as never, hub, minute, day);

    expect(Math.abs(moved.lat - venue.lat)).toBeLessThan(0.001);
    expect(Math.abs(moved.lng - venue.lng)).toBeLessThan(0.001);
    expect(moved.placeName).toBe(venue.name);
    expect(moved.walking).toBe(false);
    expect(`${moved.lat},${moved.lng}`).not.toBe(`${plan.lat},${plan.lng}`);
  });

  test('a malformed stored intent is ignored instead of trusted', () => {
    for (const broken of [
      { ...intent(), placeName: '   ' },
      { ...intent(), reason: '' },
      { ...intent(), fromSimMinute: Number.NaN },
      { ...intent(), untilSimMinute: day * 1440 + minute - 10 },
      { ...intent(), sourceId: '' },
      'not an intent',
      null,
    ]) {
      expect(statusAt({ ...agent, currentIntent: broken } as never, minute, day)).toEqual(
        statusAt(agent, minute, day),
      );
    }
  });

  test('a beat writes the intent onto the resident row, and statusAt reads it back', async () => {
    const patches: { id: unknown; value: any }[] = [];
    const ctx = {
      db: {
        patch: async (id: unknown, value: any) => {
          patches.push({ id, value });
        },
      },
    };
    const resident = { _id: 'resident-4', hubSlug: 'asheville', idx: 4 };
    const input = {
      kind: 'storyline-beat' as const,
      placeName: venue.name,
      placeId: venue.id,
      placeKind: venue.kind,
      reason: 'Harbor Fest goes up on the waterfront',
      sourceId: 'storyline:test',
      simMinute: day * 1440 + minute - 10,
      now: 0,
    };

    const written = await assignBeatIntent(ctx as never, resident as never, input);

    expect(written).not.toBeNull();
    expect(patches).toHaveLength(1);
    expect(patches[0].id).toBe('resident-4');
    const status = statusAt(
      { ...agent, currentIntent: patches[0].value.currentIntent } as never,
      minute,
      day,
    );
    expect((status as any).placeName).toBe(venue.name);
    expect((status as any).activity).toBe(input.reason);
  });

  test('a beat with no venue writes nothing, so nobody teleports', async () => {
    const patches: unknown[] = [];
    const ctx = { db: { patch: async (...args: unknown[]) => void patches.push(args) } };

    const written = await assignBeatIntent(ctx as never, { _id: 'x', hubSlug: 'asheville', idx: 4 } as never, {
      kind: 'arc-beat',
      placeName: '   ',
      reason: 'nowhere',
      sourceId: 'arc:test',
      simMinute: day * 1440 + minute,
      now: 0,
    });

    expect(written).toBeNull();
    expect(patches).toHaveLength(0);
  });

  /** The smallest ctx that the producer primitive uses: one indexed read, one patch. */
  function fakeCtx(residents: Record<number, { _id: string; hubSlug: string; idx: number }>) {
    const patches: { id: unknown; value: any }[] = [];
    const ctx = {
      db: {
        patch: async (id: unknown, value: any) => {
          patches.push({ id, value });
        },
        query: () => ({
          withIndex: (_name: string, build: (q: any) => any) => {
            const eqs: Record<string, unknown> = {};
            const chain: any = {
              eq: (field: string, value: unknown) => {
                eqs[field] = value;
                return chain;
              },
            };
            build(chain);
            return { unique: async () => residents[Number(eqs.idx)] ?? null };
          },
        }),
      },
    };
    return { ctx, patches };
  }

  test('a due arc beat parks both participants at its venue, on the tick minute', async () => {
    const { ctx, patches } = fakeCtx({
      4: { _id: 'resident-4', hubSlug: 'asheville', idx: 4 },
      5: { _id: 'resident-5', hubSlug: 'asheville', idx: 5 },
    });
    const simMinute = day * 1440 + minute;

    const written = await parkCast(ctx as never, {
      cast: [
        { hubSlug: 'asheville', idx: 4 },
        { hubSlug: 'asheville', idx: 5 },
      ],
      kind: 'arc-beat',
      venue: { name: venue.name, id: venue.id, kind: venue.kind },
      reason: 'A second chance — a first date',
      sourceId: 'arc:test',
      simMinute,
      now: 0,
    });

    expect(written).toBe(2);
    expect(patches.map((patch) => patch.id).sort()).toEqual(['resident-4', 'resident-5']);
    for (const patch of patches) {
      expect(patch.value.currentIntent.placeName).toBe(venue.name);
      expect(patch.value.currentIntent.fromSimMinute).toBe(simMinute);
      expect(patch.value.currentIntent.untilSimMinute).toBe(simMinute + INTENT_WINDOW_MINUTES);
    }
    // The writer starts where the beat fired, so a delayed tick cannot write an expired window.
    const status = statusAt(
      { ...agent, currentIntent: patches[0].value.currentIntent } as never,
      minute,
      day,
    );
    expect((status as any).placeName).toBe(venue.name);
  });

  test('a cast member with no row is skipped, and a venue with no name parks nobody', async () => {
    const { ctx, patches } = fakeCtx({
      4: { _id: 'resident-4', hubSlug: 'asheville', idx: 4 },
    });
    const input = {
      cast: [
        { hubSlug: 'asheville', idx: 4 },
        { hubSlug: 'asheville', idx: 99 },
      ],
      kind: 'storyline-beat' as const,
      venue: { name: venue.name, id: venue.id, kind: venue.kind },
      reason: 'Harbor Fest',
      sourceId: 'storyline:test',
      simMinute: day * 1440 + minute,
      now: 0,
    };

    expect(await parkCast(ctx as never, input)).toBe(1);
    expect(patches).toHaveLength(1);
    expect(patches[0].id).toBe('resident-4');

    const blank = { ...input, venue: { name: '   ' } };
    expect(await parkCast(ctx as never, blank)).toBe(0);
    expect(patches).toHaveLength(1);
  });

  test('buildBeatIntent refuses a beat with no venue and clips a long reason', () => {
    const base = {
      kind: 'storyline-beat',
      placeName: venue.name,
      placeId: venue.id,
      placeKind: venue.kind,
      reason: 'Harbor Fest',
      sourceId: 'storyline:test',
      simMinute: day * 1440 + minute,
      now: 0,
    };

    expect(buildBeatIntent({ ...base, placeName: '  ' })).toBeNull();
    const built = buildBeatIntent({ ...base, reason: `${'a long beat headline '.repeat(10)}end` })!;
    expect(built.reason.length).toBeLessThanOrEqual(80);
    expect(built.reason.endsWith('…')).toBe(true);
    // 90 minutes, starting at the beat's own minute.
    expect(built.fromSimMinute).toBe(base.simMinute);
    expect(built.untilSimMinute - built.fromSimMinute).toBe(INTENT_WINDOW_MINUTES);
  });
});
