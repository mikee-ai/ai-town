import { buildHome, buildRichSchedules } from './schedules';
import { positionAt, statusAt } from './geometry';
import { assignBeatIntent, parkCast } from './intent';
import {
  INTENT_WINDOW_MINUTES,
  WALK_IN_MINUTES,
  activeIntent,
  buildBeatIntent,
  type TownIntent,
} from './intentLogic';
import { applyTick } from './arc';
import { tick as directorTick } from './director';
import {
  channelShareMeta,
  channels,
  channelsChunk,
  multiCam,
  sanitizePublicResident,
  watchChannel,
} from './queries';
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
    hubSlug: 'asheville',
    hubName: 'Asheville',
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
    fromSimMinute: day * 1440 + minute - 30,
    untilSimMinute: day * 1440 + minute - 30 + INTENT_WINDOW_MINUTES,
    createdAt: day * 1440 * 60_000,
    ...overrides,
  });

  const parkInput = {
    cast: [{ hubSlug: 'asheville', idx: 4 }],
    kind: 'arc-beat' as const,
    venue: { name: venue.name, id: venue.id, kind: venue.kind },
    reason: 'A second chance — a first date',
    sourceId: 'arc:test',
    simMinute: 0,
    now: 0,
  };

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
    expect((moved as any).since).toBe(minute - 30);
    expect((moved as any).until).toBe(minute - 30 + INTENT_WINDOW_MINUTES);
  });

  test('the window opens with a walk, then the venue, then the plan resumes', () => {
    const live = intent();
    const before = { ...agent, currentIntent: live };
    const start = minute - 30; // the fixture's beat minute

    // One minute before the beat the plan still runs.
    expect(statusAt(before as never, start - 1, day)).toEqual(statusAt(agent, start - 1, day));
    // The first minute is the walk, not the venue.
    expect((statusAt(before as never, start, day) as any).state).toBe('walking');
    // The arrival minute is the venue.
    expect((statusAt(before as never, start + WALK_IN_MINUTES, day) as any).placeName).toBe(venue.name);
    // The last minute is still the venue; the exact end is not.
    expect((statusAt(before as never, start + INTENT_WINDOW_MINUTES - 1, day) as any).placeName).toBe(venue.name);
    expect(statusAt(before as never, start + INTENT_WINDOW_MINUTES, day)).toEqual(
      statusAt(agent, start + INTENT_WINDOW_MINUTES, day),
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
      simMinute: day * 1440 + minute - 30,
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

  /**
   * One in-memory ctx for every test that needs a db: real index predicates, one
   * patch log and one insert log. Producers, projections and the TV payload all
   * use it, so the fake behaves the same way the real reader does.
   */
  type Row = Record<string, any>;
  function memoryCtx(tables: Record<string, Row[]>) {
    const writes: { id: unknown; value: any }[] = [];
    const inserts: { table: string; value: any }[] = [];
    const chain = (table: string, preds: ((row: Row) => boolean)[] = []): any => {
      const rows = () => (tables[table] ?? []).filter((row) => preds.every((pred) => pred(row)));
      const c: any = {
        withIndex: (_name: string, build?: (q: any) => any) => {
          const next = [...preds];
          const q: any = {
            eq: (field: string, value: any) => {
              next.push((row) => row[field] === value);
              return q;
            },
            gt: (field: string, value: any) => {
              next.push((row) => row[field] > value);
              return q;
            },
            gte: (field: string, value: any) => {
              next.push((row) => row[field] >= value);
              return q;
            },
            lte: (field: string, value: any) => {
              next.push((row) => row[field] <= value);
              return q;
            },
          };
          build?.(q);
          return chain(table, next);
        },
        order: () => c,
        collect: async () => rows(),
        take: async (n: number) => rows().slice(0, n),
        first: async () => rows()[0] ?? null,
        unique: async () => rows()[0] ?? null,
      };
      return c;
    };
    const ctx = {
      db: {
        query: (table: string) => chain(table),
        get: async (id: unknown) =>
          Object.values(tables).flat().find((row) => row._id === id) ?? null,
        patch: async (id: unknown, value: any) => {
          writes.push({ id, value });
          const row = Object.values(tables).flat().find((r) => r._id === id);
          if (row) Object.assign(row, value);
        },
        insert: async (table: string, value: any) => {
          const row = { _id: `${table}:new-${inserts.length + 1}`, ...value };
          (tables[table] ??= []).push(row);
          inserts.push({ table, value: row });
          return row._id;
        },
      },
    };
    return { ctx, writes, inserts };
  }

  test('a due arc beat sends both participants toward its venue, on the tick minute', async () => {
    const { ctx, writes: patches } = memoryCtx({
      townsfolk: [
        { _id: 'resident-4', hubSlug: 'asheville', idx: 4 },
        { _id: 'resident-5', hubSlug: 'asheville', idx: 5 },
      ],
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
    // The tick minute is the first minute of the walk, so the body is on the street.
    const status = statusAt(
      { ...agent, currentIntent: patches[0].value.currentIntent } as never,
      minute,
      day,
    ) as any;
    expect(status.state).toBe('walking');
    expect(status.toName).toBe(venue.name);
    const arrived = statusAt(
      { ...agent, currentIntent: patches[0].value.currentIntent } as never,
      minute + WALK_IN_MINUTES,
      day,
    ) as any;
    expect(arrived.placeName).toBe(venue.name);
  });

  test('a due arc beat moves both participants through the real applyTick', async () => {
    const simMin = day * 1440 + minute;
    const { ctx, writes } = memoryCtx({
      townsfolk: [
        { _id: 'resident-4', hubSlug: 'asheville', idx: 4 },
        { _id: 'resident-5', hubSlug: 'asheville', idx: 5 },
      ],
      geoArcs: [
        {
          _id: 'geoArcs:1',
          status: 'active',
          kind: 'career',
          stage: 0,
          hubSlug: 'asheville',
          aIdx: 4,
          aName: 'Ada Bailey',
          bIdx: 5,
          bName: 'Boyd Pratt',
          title: 'A new job',
          beat: '',
          beatReady: false,
        },
      ],
      hubs: [],
      geoMemories: [],
      // A frozen town clock at the tick minute.
      sim: [
        {
          key: 'main',
          mode: 'anchored',
          anchorReal: Date.now(),
          anchorMinute: simMin,
          speed: 0,
          paused: true,
        },
      ],
    });

    const result = await (applyTick as any)._handler(ctx, {
      beats: [
        {
          arcId: 'geoArcs:1',
          beat: 'The offer lands',
          place: venue.name,
          placeId: venue.id,
          placeKind: venue.kind,
        },
      ],
    });

    expect(result.applied).toBe(1);
    const moved = writes.filter((write) => write.value.currentIntent);
    expect(moved.map((write) => write.id).sort()).toEqual(['resident-4', 'resident-5']);
    for (const write of moved) {
      expect(write.value.currentIntent.placeName).toBe(venue.name);
      expect(write.value.currentIntent.fromSimMinute).toBe(simMin);
      expect(write.value.currentIntent.untilSimMinute).toBe(simMin + INTENT_WINDOW_MINUTES);
      expect(write.value.currentIntent.sourceId).toBe('geoArcs:1');
    }
    const status = statusAt({ ...agent, currentIntent: moved[0].value.currentIntent } as never, minute, day) as any;
    expect(status.state).toBe('walking');
    const arrived = statusAt(
      { ...agent, currentIntent: moved[0].value.currentIntent } as never,
      minute + WALK_IN_MINUTES,
      day,
    ) as any;
    expect(arrived.placeName).toBe(venue.name);
  });

  test('a due storyline beat moves its cast through the real director tick', async () => {
    const simMin = day * 1440 + minute;
    const { ctx, writes } = memoryCtx({
      hubs: [
        {
          _id: 'hubs:1',
          slug: 'asheville',
          order: 0,
          name: 'Asheville',
          places: hub.places,
        },
      ],
      townsfolk: [
        { _id: 'resident-4', hubSlug: 'asheville', idx: 4 },
        { _id: 'resident-5', hubSlug: 'asheville', idx: 5 },
      ],
      geoStorylines: [
        {
          _id: 'geoStorylines:1',
          kind: 'festival',
          title: 'Harbor Fest',
          hubSlug: 'asheville',
          phase: 'active',
          beatIndex: 0,
          endSimMinute: simMin + 5 * 1440,
          participants: [
            { hubSlug: 'asheville', idx: 4, name: 'Ada Bailey' },
            { hubSlug: 'asheville', idx: 5, name: 'Boyd Pratt' },
          ],
          beats: [
            {
              title: 'The photographs go up',
              body: 'The cast hangs the prints at the venue.',
              status: 'due',
              simMinuteDue: simMin - 1,
              places: [venue.name],
              placeKinds: [],
            },
            {
              title: 'The opening',
              body: 'The doors open.',
              status: 'scheduled',
              simMinuteDue: simMin + 1440,
              places: [venue.name],
              placeKinds: [],
            },
          ],
        },
      ],
      townEvents: [],
      geoMemories: [],
      sim: [
        {
          key: 'main',
          mode: 'anchored',
          anchorReal: Date.now(),
          anchorMinute: simMin,
          speed: 0,
          paused: true,
        },
      ],
    });

    // `force` keeps the seeding branch out; the live storyline already fills the hub slot.
    const result = await (directorTick as any)._handler(ctx, { force: 'festival' });

    expect(result.ok).toBe(true);
    expect(result.advanced).toEqual([{ title: 'Harbor Fest', beat: 'The photographs go up' }]);
    const moved = writes.filter((write) => write.value.currentIntent);
    expect(moved.map((write) => write.id).sort()).toEqual(['resident-4', 'resident-5']);
    for (const write of moved) {
      expect(write.value.currentIntent.placeName).toBe(venue.name);
      expect(write.value.currentIntent.fromSimMinute).toBe(simMin);
      expect(write.value.currentIntent.sourceId).toBe('geoStorylines:1');
    }
    const status = statusAt({ ...agent, currentIntent: moved[0].value.currentIntent } as never, minute, day) as any;
    expect(status.state).toBe('walking');
    const arrived = statusAt(
      { ...agent, currentIntent: moved[0].value.currentIntent } as never,
      minute + WALK_IN_MINUTES,
      day,
    ) as any;
    expect(arrived.placeName).toBe(venue.name);
    expect(arrived.activity).toBe('The photographs go up');
  });

  test('a cast member with no row is skipped, and a venue with no name parks nobody', async () => {
    const { ctx, writes: patches } = memoryCtx({
      townsfolk: [{ _id: 'resident-4', hubSlug: 'asheville', idx: 4 }],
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

  /**
   * The client asks `statusAt` with a projected row, not the db row. A projection
   * that drops `currentIntent` shows the plan while the beat is live, so every
   * public projection is checked here, plus the TV payload's neighbor rows.
   */
  test('every public projection keeps the intent that the client reads statusAt with', async () => {
    const row = {
      ...agent,
      _id: 'townsfolk:541',
      channelNumber: 541,
      hubName: 'Asheville',
      traits: [],
      currentIntent: intent(),
    };
    const ctx = memoryCtx({ townsfolk: [row] }).ctx as never;

    const chunks = await (channelsChunk as any)._handler(ctx, { start: 1, end: 1620 });
    const guide = await (channels as any)._handler(ctx, {});
    const cams = await (multiCam as any)._handler(ctx, { channels: [541] });
    const card = sanitizePublicResident(row, 0);

    for (const projected of [chunks[0], guide.channels[0], cams[0].resident, card]) {
      expect(projected.currentIntent).toEqual(intent());
      expect((statusAt(projected as never, minute, day) as any).placeName).toBe(venue.name);
    }
  });

  test('the TV payload moves the neighbors too, not only the star', async () => {
    const star = {
      ...agent,
      _id: 'townsfolk:541',
      channelNumber: 541,
      hubName: 'Asheville',
      traits: [],
      currentIntent: intent(),
    };
    const neighbor = {
      ...star,
      _id: 'townsfolk:542',
      idx: 5,
      channelNumber: 542,
      name: 'Boyd Pratt',
      currentIntent: intent({ sourceId: 'storyline:test-b' }),
    };
    const ctx = memoryCtx({
      townsfolk: [star, neighbor],
      hubs: [{ _id: 'hubs:1', slug: 'asheville', order: 0, name: 'Asheville', places: hub.places }],
    }).ctx as never;

    const payload = await (watchChannel as any)._handler(ctx, { channelNumber: 541 });
    const row = payload.resident;
    const other = payload.neighbors.find((n: any) => n.idx === 5);

    expect(row.currentIntent.placeName).toBe(venue.name);
    expect(other.currentIntent.placeName).toBe(venue.name);
    for (const person of [row, other]) {
      expect((statusAt(person as never, minute, day) as any).placeName).toBe(venue.name);
    }
  });

  test('the share card reads the town clock, so its preview matches the screen', async () => {
    const simMin = day * 1440 + minute;
    const row = {
      ...agent,
      _id: 'townsfolk:541',
      channelNumber: 541,
      hubName: 'Asheville',
      traits: [],
      currentIntent: intent(),
    };
    // A paused, anchored clock at the beat minute: the share card must use it,
    // not UTC epoch minutes (a different clock that would miss the window).
    const ctx = memoryCtx({
      townsfolk: [row],
      hubs: [{ slug: 'asheville', name: 'Asheville', places: hub.places }],
      hubWeather: [],
      sim: [
        {
          key: 'main',
          mode: 'anchored',
          anchorReal: Date.now(),
          anchorMinute: simMin,
          speed: 1,
          paused: true,
        },
      ],
    }).ctx as never;

    const meta = await (channelShareMeta as any)._handler(ctx, { channelNumber: 541 });

    expect(meta.location).toBe(venue.name);
    expect(meta.activity).toBe(intent().reason);
    expect(meta.liveState).toBe('at');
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
    // A blank source would write a row that `statusAt` rejects on read.
    expect(buildBeatIntent({ ...base, sourceId: '  ' })).toBeNull();
    const built = buildBeatIntent({ ...base, reason: `${'a long beat headline '.repeat(10)}end` })!;
    expect(built.reason.length).toBeLessThanOrEqual(80);
    expect(built.reason.endsWith('…')).toBe(true);
    // 90 minutes, starting at the beat's own minute.
    expect(built.fromSimMinute).toBe(base.simMinute);
    expect(built.untilSimMinute - built.fromSimMinute).toBe(INTENT_WINDOW_MINUTES);
  });

  test('the cast walks in from the plan place instead of snapping to the venue', () => {
    const from = day * 1440 + minute;
    const live = intent({ fromSimMinute: from, untilSimMinute: from + INTENT_WINDOW_MINUTES });
    const plan = statusAt(agent, minute, day) as any;

    const first = statusAt({ ...agent, currentIntent: live } as never, minute, day) as any;
    expect(first.state).toBe('walking');
    expect(first.fromName).toBe(plan.placeName);
    expect(first.toName).toBe(venue.name);
    expect(first.progress).toBe(0);
    expect(first.etaMinutes).toBe(WALK_IN_MINUTES);

    const middle = statusAt({ ...agent, currentIntent: live } as never, minute + WALK_IN_MINUTES / 2, day) as any;
    expect(middle.state).toBe('walking');
    expect(middle.progress).toBeGreaterThan(0.4);
    expect(middle.progress).toBeLessThan(0.6);

    const arrival = statusAt({ ...agent, currentIntent: live } as never, minute + WALK_IN_MINUTES, day) as any;
    expect(arrival.state).toBe('at');
    expect(arrival.placeName).toBe(venue.name);
    expect(arrival.activity).toBe(live.reason);
  });

  test('the walk-in moves the body, on foot, between both places', () => {
    const from = day * 1440 + minute;
    const live = intent({ fromSimMinute: from, untilSimMinute: from + INTENT_WINDOW_MINUTES });
    const walkingAgent = { ...agent, currentIntent: live } as never;
    const start = positionAt(agent, hub, minute, day);
    const middle = positionAt(walkingAgent, hub, minute + 5, day);
    const arrival = positionAt(walkingAgent, hub, minute + WALK_IN_MINUTES, day);

    expect(middle.walking).toBe(true);
    expect(middle.placeName).toBe(venue.name);
    expect(Math.hypot(middle.lat - start.lat, middle.lng - start.lng)).toBeGreaterThan(0.00001);
    expect(Math.hypot(middle.lat - venue.lat, middle.lng - venue.lng)).toBeGreaterThan(0.00001);
    expect(arrival.walking).toBe(false);
    expect(Math.abs(arrival.lat - venue.lat)).toBeLessThan(0.001);
    expect(Math.abs(arrival.lng - venue.lng)).toBeLessThan(0.001);
  });

  test('a beat that fires mid-leg starts the walk from the body, not the leg end', () => {
    const walkMinute = Array.from({ length: 1400 }, (_, m) => m).find(
      (m) => statusAt(agent, m, day).state === 'walking',
    );
    expect(walkMinute).toBeDefined();
    const planWalk = statusAt(agent, walkMinute!, day) as any;
    const other = hub.places.find(
      (place: any) => place.id && place.name !== planWalk.fromName && place.name !== planWalk.toName,
    )!;
    const from = day * 1440 + walkMinute!;
    const live = intent({
      placeName: other.name,
      placeId: other.id,
      placeKind: other.kind,
      fromSimMinute: from,
      untilSimMinute: from + INTENT_WINDOW_MINUTES,
    });
    const walkingAgent = { ...agent, currentIntent: live } as never;
    const planPos = positionAt(agent, hub, walkMinute!, day);
    const startPos = positionAt(walkingAgent, hub, walkMinute!, day);

    // The body stands where the plan put it: no jump to the end of the leg.
    expect(Math.hypot(startPos.lat - planPos.lat, startPos.lng - planPos.lng)).toBeLessThan(1e-9);
    expect(startPos.walking).toBe(true);
    const status = statusAt(walkingAgent, walkMinute!, day) as any;
    expect(status.state).toBe('walking');
    expect(status.fromName).toBe(planWalk.fromName);
    expect(status.toName).toBe(other.name);
  });

  test('a beat at the place the plan already walks to keeps the walk instead of snapping', () => {
    const found = Array.from({ length: 1400 }, (_, m) => m)
      .map((m) => ({ m, st: statusAt(agent, m, day) as any }))
      .find(
        ({ st }) =>
          st.state === 'walking' &&
          st.toPlaceId !== 'home' &&
          hub.places.some((place: any) => place.id === st.toPlaceId),
      );
    expect(found).toBeDefined();
    const target = hub.places.find((place: any) => place.id === found!.st.toPlaceId)!;
    const from = day * 1440 + found!.m;
    const live = intent({
      placeName: target.name,
      placeId: target.id,
      placeKind: target.kind,
      fromSimMinute: from,
      untilSimMinute: from + INTENT_WINDOW_MINUTES,
    });
    const walkingAgent = { ...agent, currentIntent: live } as never;

    // The rest of the plan's leg is not skipped: the body keeps walking.
    const status = statusAt(walkingAgent, found!.m, day) as any;
    expect(status.state).toBe('walking');
    const planPos = positionAt(agent, hub, found!.m, day);
    const startPos = positionAt(walkingAgent, hub, found!.m, day);
    expect(Math.hypot(startPos.lat - planPos.lat, startPos.lng - planPos.lng)).toBeLessThan(1e-9);
    const arrived = positionAt(walkingAgent, hub, found!.m + WALK_IN_MINUTES, day);
    expect(arrived.walking).toBe(false);
    expect(Math.abs(arrived.lat - target.lat)).toBeLessThan(0.001);
  });

  test('a resident the plan already has at the venue does not walk', () => {
    const plan = statusAt(agent, minute, day) as any;
    const from = day * 1440 + minute;
    const live = intent({
      placeName: plan.placeName,
      placeId: plan.placeId,
      placeKind: plan.kind,
      fromSimMinute: from,
      untilSimMinute: from + INTENT_WINDOW_MINUTES,
    });

    const status = statusAt({ ...agent, currentIntent: live } as never, minute, day) as any;
    expect(status.state).toBe('at');
    expect(status.placeName).toBe(plan.placeName);
  });

  test('parkCast leaves a live intent from another source alone, and frees it when it ends', async () => {
    const simMin = day * 1440 + minute;
    const held = intent({
      sourceId: 'arc:other',
      fromSimMinute: simMin - 5,
      untilSimMinute: simMin - 5 + INTENT_WINDOW_MINUTES,
    });
    const row = { _id: 'resident-4', hubSlug: 'asheville', idx: 4, currentIntent: held };
    const { ctx, writes } = memoryCtx({ townsfolk: [row] });

    expect(await parkCast(ctx as never, { ...parkInput, simMinute: simMin })).toBe(0);
    expect(writes).toHaveLength(0);
    expect((row.currentIntent as any).sourceId).toBe('arc:other');

    // One minute after that window, the row is free again.
    const after = simMin - 5 + INTENT_WINDOW_MINUTES + 1;
    expect(await parkCast(ctx as never, { ...parkInput, simMinute: after })).toBe(1);
    expect((row.currentIntent as any).sourceId).toBe('arc:test');
    expect((row.currentIntent as any).fromSimMinute).toBe(after);
  });

  test('a re-fire from the same source refreshes its own row', async () => {
    const simMin = day * 1440 + minute;
    const held = intent({ sourceId: 'arc:test', fromSimMinute: simMin - 5, untilSimMinute: simMin + 10 });
    const row = { _id: 'resident-4', hubSlug: 'asheville', idx: 4, currentIntent: held };
    const { ctx } = memoryCtx({ townsfolk: [row] });

    expect(await parkCast(ctx as never, { ...parkInput, simMinute: simMin })).toBe(1);
    expect((row.currentIntent as any).fromSimMinute).toBe(simMin);
    expect((row.currentIntent as any).untilSimMinute).toBe(simMin + INTENT_WINDOW_MINUTES);
  });

  test('a 3 AM arc beat keeps its text and parks nobody', async () => {
    const simMin = day * 1440 + 3 * 60 + 20; // 3:20 AM, inside the town night
    const { ctx, writes } = memoryCtx({
      townsfolk: [
        { _id: 'resident-4', hubSlug: 'asheville', idx: 4 },
        { _id: 'resident-5', hubSlug: 'asheville', idx: 5 },
      ],
      geoArcs: [
        {
          _id: 'geoArcs:1',
          status: 'active',
          kind: 'career',
          stage: 0,
          hubSlug: 'asheville',
          aIdx: 4,
          aName: 'Ada Bailey',
          bIdx: 5,
          bName: 'Boyd Pratt',
          title: 'A new job',
          beat: '',
          beatReady: false,
        },
      ],
      hubs: [],
      geoMemories: [],
      sim: [
        {
          key: 'main',
          mode: 'anchored',
          anchorReal: Date.now(),
          anchorMinute: simMin,
          speed: 0,
          paused: true,
        },
      ],
    });

    const result = await (applyTick as any)._handler(ctx, {
      beats: [
        {
          arcId: 'geoArcs:1',
          beat: 'The offer lands at 3 AM',
          place: venue.name,
          placeId: venue.id,
          placeKind: venue.kind,
        },
      ],
    });

    expect(result.applied).toBe(1);
    // The text still airs: the stage advances and the beat is ready to play.
    const arcWrite = writes.find((write) => write.id === 'geoArcs:1') as any;
    expect(arcWrite?.value.beat).toBe('The offer lands at 3 AM');
    expect(arcWrite?.value.beatReady).toBe(true);
    expect(arcWrite?.value.stage).toBe(1);
    // Nobody is woken up to stand at the venue.
    expect(writes.filter((write) => write.value.currentIntent)).toHaveLength(0);
  });

  test('parkCast refuses the move in the town night but parks at six', async () => {
    const { ctx, writes } = memoryCtx({
      townsfolk: [{ _id: 'resident-4', hubSlug: 'asheville', idx: 4 }],
    });
    const park = (simMinute: number) => parkCast(ctx as never, { ...parkInput, simMinute });

    expect(await park(day * 1440 + 3 * 60)).toBe(0);
    expect(await park(day * 1440 + 60)).toBe(0); // 1 AM, the guard's first minute
    expect(writes).toHaveLength(0);
    expect(await park(day * 1440 + 6 * 60)).toBe(1);
    expect(writes).toHaveLength(1);
  });
});
