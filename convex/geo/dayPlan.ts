/**
 * Day plans derived from life shape + facets.
 *
 * Replaces the four fixed timelines in `buildRichSchedules`. Everything here is
 * a pure function of (hub, idx, archetype, role, day-of-week), so a resident's
 * day is reproducible, and every block traces back to a facet:
 *
 *   wake time        <- archetype envelope + shape.wakeBias + punctuality
 *   stop order       <- shape.preferKinds + shape.stopOrder
 *   dwell            <- archetype dwell * shape.dwellMul * conscientiousness
 *   dropped stops    <- planChangesPerDay (neuroticism)
 *   night blocks     <- idx % 108 (third shift, closing, new parent, ...)
 */

import { Facets, LifeShape, facetsFor, hashUnit } from './lifeShapes';

export type PlanPlace = { id: string; name: string; kind: string; lat: number; lng: number };
export type PlanHub = {
  slug: string;
  name: string;
  city: string;
  state: string;
  region: string;
  home: { lat: number; lng: number; name: string };
  places: PlanPlace[];
  stops: { name: string; lat: number; lng: number }[];
  legs: { from: number; to: number; distanceM: number; durationS: number; shape: number[][] }[];
};

export type PlanStop = {
  placeId: string;
  placeName: string;
  kind: string;
  arrive: number;
  depart: number;
  leg: number;
  reverse?: boolean;
  activity?: string;
};

export type Archetype = 'early_craft' | 'office_day' | 'evening_service' | 'community_roamer';

const WAKE_BASE: Record<Archetype, number> = {
  early_craft: 372, // 06:12
  office_day: 428, // 07:08
  community_roamer: 452, // 07:32
  evening_service: 640, // 10:40
};

/* ------------------------------------------------------------------ */
/* Night population - 7 of every 108 residents are awake at 03:00     */
/* ------------------------------------------------------------------ */

export type NightWindow = { from: number; to: number; where: 'home' | 'work'; activity: string };
export type NightDuty = { slot: number; cause: string; windows: NightWindow[] };

export const NIGHT_DUTIES: NightDuty[] = [
  {
    slot: 0,
    cause: 'third shift - the building is theirs until six',
    windows: [
      { from: 0, to: 420, where: 'work', activity: 'on the shift alone, radio on low, sandwich from yesterday' },
      { from: 1360, to: 1440, where: 'work', activity: 'back on the shift, coat still on, lights half up' },
    ],
  },
  {
    slot: 1,
    cause: 'third shift - half of it still to go',
    windows: [
      { from: 0, to: 420, where: 'work', activity: 'the same work as the day crew, quieter, nobody to ask' },
      { from: 1340, to: 1440, where: 'work', activity: 'in early again, doing the part nobody else wants' },
    ],
  },
  {
    slot: 2,
    cause: 'closed up and has not gone home yet',
    windows: [
      { from: 0, to: 100, where: 'work', activity: 'stacking stools, counting the till for the second time' },
      { from: 100, to: 150, where: 'home', activity: 'in the car outside the house, radio on, not going in' },
      { from: 150, to: 200, where: 'home', activity: 'at the kitchen table with her coat on, listening to the fridge' },
      { from: 1020, to: 1440, where: 'work', activity: 'working the floor, wiping the same three feet of counter' },
    ],
  },
  {
    slot: 3,
    cause: 'new baby - awake in forty-minute pieces',
    windows: [
      { from: 60, to: 130, where: 'home', activity: 'a bottle warming, the hallway light on' },
      { from: 170, to: 218, where: 'home', activity: 'rocking, both of them half asleep' },
      { from: 300, to: 358, where: 'home', activity: 'the kitchen, eating standing up with one hand' },
    ],
  },
  {
    slot: 4,
    cause: 'cannot sleep - third night this week',
    windows: [{ from: 40, to: 268, where: 'home', activity: 'the kitchen light on, phone face-down on the table' }],
  },
  {
    slot: 5,
    cause: 'baker - up before the town',
    windows: [
      { from: 150, to: 205, where: 'home', activity: 'dressed in the dark, boots by the door' },
      { from: 208, to: 390, where: 'work', activity: 'first bake, radio on, nobody else in yet' },
    ],
  },
  {
    slot: 6,
    cause: 'two jobs - the gap between them is not sleep',
    windows: [
      { from: 0, to: 110, where: 'home', activity: 'awake in the chair, boots still on, the house dark except the kitchen' },
      { from: 110, to: 170, where: 'home', activity: 'boots by the door, lunch packed, the second job starts at six' },
      { from: 170, to: 340, where: 'home', activity: 'awake in the chair, the ledger open to the column that does not add up' },
    ],
  },
];

/** Stable per-resident slot: 7 of 108 awake at 03:00. */
export function nightSlotFor(idx: number): number | null {
  const slot = idx % 108;
  return slot < NIGHT_DUTIES.length ? slot : null;
}

export function nightDutyFor(idx: number): NightDuty | null {
  const slot = nightSlotFor(idx);
  return slot === null ? null : NIGHT_DUTIES[slot];
}

/**
 * The first thing the body does when the duty ends. Must start with "asleep"
 * so `planAudit`'s SLEEPING regex still classifies it as sleep.
 * Resident briefs own the four keys they name; this helper owns the rest.
 */
const SLEEP_AFTER_DUTY: Partial<Record<LifeShape['id'], string>> = {
  returned: 'asleep with the laptop still open on the quilt',
  lifer: 'asleep in the chair with the radio still on',
  departing: 'asleep in the clothes she means to travel in',
  newcomer: 'asleep in a room that still smells like the last tenant',
  cold_war: 'asleep on the far side of the bed, the light still on',
  invisible_engine: 'asleep with the clipboard on the floor beside her',
  restart_at_fifty: 'asleep in the clothes from the interview',
  caretaker: 'asleep with the phone in her hand, ringer on',
  actually_fine: 'asleep with the window open, the dog on the floor',
  last_of_it: 'asleep with her boots off, the ledger on the floor',
};

function sleepAfterDuty(idx: number, shape: LifeShape, fallback: string): string {
  const duty = nightDutyFor(idx);
  if (!duty) return fallback;
  return SLEEP_AFTER_DUTY[shape.id] ?? `asleep after ${duty.cause}`;
}

/**
 * Fallback used by `statusAt`/`baselineVitals` for rows whose stored schedule
 * still has the old canned sleep block. Returns a real cause, or null.
 */
export function nightActivityFor(idx: number, minuteOfDay: number) {
  const duty = nightDutyFor(idx);
  if (!duty) return null;
  for (const w of duty.windows) {
    const m = ((minuteOfDay % 1440) + 1440) % 1440;
    if (m >= w.from && m < w.to) return { cause: duty.cause, activity: w.activity, where: w.where };
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Vocabulary                                                          */
/* ------------------------------------------------------------------ */

const KIND_ACTIVITY: Record<string, string[]> = {
  cafe: ['at the window with a cup going cold', 'in the corner seat with the newspaper nobody else wants'],
  bakery: ['in the queue looking at the case', 'waiting while the baker boxes something'],
  restaurant: ['at a small table against the wall', 'at the counter, menu face-down'],
  bar: ['at the end of the bar with one drink', 'outside on the kerb with a glass'],
  park: ['on the bench facing the water', 'walking the loop with hands in pockets'],
  library: ['at the back table with a stack', 'in the stacks, reading standing up'],
  gym: ['on the machine nearest the window', 'wiping down a bench, out of breath'],
  market: ['in the aisle with a basket', 'at the till counting change'],
  grocery: ['in the aisle reading a label twice', 'at the self-checkout, swearing quietly'],
  bookstore: ['crouched at the bottom shelf', 'at the counter asking about an order'],
  shop: ['at the counter, hands busy', 'in the back, moving the same box twice'],
  museum: ['in the quiet room, reading a label'],
  culture: ['in the lobby before the doors', 'at the back, coat still on'],
  church: ['in the third row from the back', 'in the hall after, holding a paper cup'],
  office: ['at the desk with the second screen on', 'in the corridor, in a doorway conversation'],
  home: ['at the kitchen table with the light on'],
};

const SHAPE_ACTIVITY: Record<string, Record<string, string>> = {
  carrying_a_number: { coffee: 'the small size, and she notices the price', lunch: 'half a sandwich, the rest wrapped for later' },
  last_of_it: { work: 'on the ledger at the counter, door propped open', lunch: 'standing behind the counter, eating quickly' },
  actually_fine: { evening: 'on the bench with the dog, staying longer than planned' },
  caretaker: { lunch: 'eating in the car outside, phone on the seat' },
  mismatched_gift: { work: 'with both hands in the job nobody else will take' },
  departing: { coffee: 'with a laptop open to a form' },
  invisible_engine: { work: 'with a clipboard, answering three questions at once' },
  newcomer: { evening: 'at the thing nobody else from town came to' },
  cold_war: { coffee: 'at the counter, angled away from the other end' },
  restart_at_fifty: { lunch: 'with a notebook open, writing the steps down' },
  returned: { evening: 'watching the block like it owes him something' },
};

function pickOne<T>(arr: T[], seed: number): T {
  return arr[Math.floor(hashUnit(seed) * arr.length) % arr.length];
}

function activityFor(place: PlanPlace, shape: LifeShape, isWork: boolean, seed: number, keyword?: string) {
  const shapeTable = SHAPE_ACTIVITY[shape.id] ?? {};
  if (keyword && shapeTable[keyword]) return shapeTable[keyword];
  if (isWork) {
    if (shapeTable.work) return shapeTable.work;
    if (place.kind === 'office') return pickOne(['at the desk with a second screen on', 'in the corridor, held up by someone'], seed);
    if (place.kind === 'cafe' || place.kind === 'bakery') return pickOne(['behind the counter during the rush', 'wiping the bar down between customers'], seed);
    if (place.kind === 'restaurant' || place.kind === 'bar') return pickOne(['working the floor, tray on the hip', 'closing out tabs, stacking glasses'], seed);
    return `on shift at ${place.name}`;
  }
  return pickOne(KIND_ACTIVITY[place.kind] ?? [`at ${place.name}`], seed);
}

/* ------------------------------------------------------------------ */
/* Walking legs                                                        */
/* ------------------------------------------------------------------ */

function walkMinutes(hub: PlanHub, a: PlanPlace | null, b: PlanPlace) {
  if (a) {
    const ia = hub.stops.findIndex((s) => s.name === a.name);
    const ib = hub.stops.findIndex((s) => s.name === b.name);
    if (ia >= 0 && ib >= 0 && Math.abs(ia - ib) === 1) {
      const leg = hub.legs[Math.min(ia, ib)];
      if (leg) return { leg: Math.min(ia, ib), reverse: ia > ib, minutes: Math.max(2, Math.round(leg.durationS / 60)) };
    }
    const distM = Math.hypot((b.lat - a.lat) * 111_000, (b.lng - a.lng) * 91_000);
    return { leg: -1, reverse: false, minutes: Math.max(2, Math.min(24, Math.round(distM / 72))) };
  }
  return { leg: -1, reverse: false, minutes: 6 };
}

/* ------------------------------------------------------------------ */
/* The plan                                                            */
/* ------------------------------------------------------------------ */

export function buildDayPlan(opts: {
  hub: PlanHub;
  idx: number;
  archetype: Archetype;
  role: string;
  workplace: string;
  homeName: string;
  isWeekend: boolean;
}): { day: PlanStop[]; weekendDay: PlanStop[]; favoritePlace: PlanPlace; shape: LifeShape; facets: Facets } {
  const f = facetsFor(opts.idx);
  const day = planOne({ ...opts, isWeekend: false, facets: f });
  const weekendDay = planOne({ ...opts, isWeekend: true, facets: f });
  return { day, weekendDay, favoritePlace: favoriteFor(opts.hub, opts.idx, f.shape), shape: f.shape, facets: f };
}

function favoriteFor(hub: PlanHub, idx: number, shape: LifeShape): PlanPlace {
  const preferred = hub.places.filter((p) => shape.preferKinds.includes(p.kind));
  const pool = preferred.length ? preferred : hub.places;
  return pool[Math.floor(hashUnit(idx * 4.19 + hub.slug.length * 7) * pool.length) % pool.length];
}

function planOne(opts: {
  hub: PlanHub;
  idx: number;
  archetype: Archetype;
  role: string;
  workplace: string;
  homeName: string;
  isWeekend: boolean;
  facets: Facets;
}): PlanStop[] {
  const { hub, idx, archetype, role, workplace, homeName, isWeekend, facets } = opts;
  const shape = facets.shape;
  const places = hub.places;
  const byKinds = (kinds: string[]) => places.filter((p) => kinds.includes(p.kind));
  const pickFrom = (kinds: string[], seed: number, fallback: PlanPlace) => {
    const prefer = byKinds(kinds.filter((k) => shape.preferKinds.includes(k)));
    const pool = prefer.length ? prefer : byKinds(kinds);
    const use = pool.length ? pool : [fallback];
    return use[Math.floor(hashUnit(seed) * use.length) % use.length];
  };

  const office = places.find((p) => p.kind === 'office') ?? places[0];
  const workPlace = places.find((p) => p.name === workplace) ?? office;
  const favorite = favoriteFor(hub, idx, shape);
  const coffee = pickFrom(['cafe', 'bakery'], idx * 3.3 + 1, favorite);
  const lunch = pickFrom(['restaurant', 'cafe', 'market'], idx * 4.7 + 2, favorite);
  const errand = pickFrom(['park', 'library', 'bookstore', 'shop', 'market', 'grocery', 'gym'], idx * 6.1 + 3, favorite);
  const evening = pickFrom(['bar', 'restaurant', 'culture', 'park'], idx * 8.9 + 4, favorite);

  // 1. Wake - archetype envelope, shape bias, and punctuality.
  const baseWake = WAKE_BASE[archetype];
  const wake = clamp(
    Math.round(baseWake + shape.wakeBias - facets.punctuality * 12 + (hashUnit(idx * 1.9) - 0.5) * 22 + (isWeekend ? 52 : 0)),
    300,
    760,
  );

  // 2. Dwell multiplier: shape, plus conscientiousness lengthening work.
  const c = facets.bigFive.conscientiousness;
  const workMul = 0.7 + c / 140;
  const dwell = (m: number, isWork = false) => Math.max(18, Math.round(m * shape.dwellMul * (isWork ? workMul : 1)));

  // 3. Which stops, in what order.
  type Spec = { place: PlanPlace; mins: number; isWork?: boolean; keyword?: string };
  const specs: Spec[] = [];
  const addCoffee = () => specs.push({ place: coffee, mins: dwell(jitter(idx, 20, 38, 2)), keyword: 'coffee' });
  const addLunch = () => specs.push({ place: lunch, mins: dwell(jitter(idx, 38, 62, 4)), keyword: 'lunch' });
  const addErrand = () => specs.push({ place: errand, mins: dwell(jitter(idx, 40, 85, 5)) });
  const addEvening = () => specs.push({ place: evening, mins: dwell(jitter(idx, 45, 95, 6)), keyword: 'evening' });
  const addWork = (mins: number) => specs.push({ place: workPlace, mins: dwell(mins, true), isWork: true, keyword: 'work' });

  if (isWeekend) {
    addCoffee();
    specs.push({ place: favorite, mins: dwell(jitter(idx, 55, 105, 11)) });
    addLunch();
    addErrand();
    if (shape.id === 'invisible_engine' || hashUnit(idx * 5.2) > 0.3) addEvening();
  } else if (archetype === 'early_craft') {
    addCoffee();
    addWork(jitter(idx, 210, 270, 3));
    addLunch();
    addErrand();
    if (hashUnit(idx * 4.4) > 0.45) addEvening();
  } else if (archetype === 'evening_service') {
    // Service lives turn over at close: coffee and errands, then the shift tail below
    // keeps them at the venue until midnight instead of sending them home at dusk.
    addCoffee();
    addErrand();
    addLunch();
  } else if (archetype === 'community_roamer') {
    addCoffee();
    addErrand();
    addLunch();
    addWork(jitter(idx, 90, 160, 5));
    addEvening();
  } else {
    if (hashUnit(idx * 2.9) > 0.3) addCoffee();
    addWork(jitter(idx, 165, 215, 3));
    addLunch();
    addWork(jitter(idx, 150, 210, 5));
    if (hashUnit(idx * 8.1) > 0.4) addEvening();
    else addErrand();
  }

  // Shape-specific extra: lifers and content people have one place that is not a stop.
  if (!isWeekend && (shape.id === 'lifer' || shape.id === 'actually_fine') && hashUnit(idx * 6.7) > 0.4) {
    specs.splice(Math.min(1, specs.length), 0, { place: favorite, mins: dwell(jitter(idx, 15, 30, 7)), keyword: 'evening' });
  }

  // 4. planChangesPerDay - drop optional stops (never work, never lunch).
  let dropped = facets.planChangesPerDay;
  for (let s = specs.length - 1; s >= 0 && dropped > 0; s--) {
    const spec = specs[s];
    if (spec.isWork || spec.keyword === 'lunch' || spec === specs[0]) continue;
    if (hashUnit(idx * 12.1 + s * 3.7) < 0.45) {
      if (specs.length > 2) {
        specs.splice(s, 1);
        dropped -= 1;
      }
    }
  }

  // 5. Lay out the day with real walk times.
  const walkOut = Math.max(4, Math.round(6 + hashUnit(idx * 2.1) * 7));
  const departHome = Math.max(wake + 18, wake + 22 + Math.floor(hashUnit(idx * 1.9) * 26));
  const out: PlanStop[] = [];
  let prev: PlanPlace | null = null;
  let t = departHome + walkOut;

  for (let s = 0; s < specs.length; s++) {
    const spec = specs[s];
    const walk = prev ? walkMinutes(hub, prev, spec.place) : { leg: -1, reverse: false, minutes: walkOut };
    const arrive = prev ? t + walk.minutes : t;
    // punctuality shifts every arrival a little; late people get later through the day.
    const shift = Math.round(-facets.punctuality * 4 - s * Math.max(0, -facets.punctuality) * 2);
    // Two consecutive stops at the same venue are one stay: never insert a fake walk.
    const arriveAt =
      prev && prev.id === spec.place.id ? t : clamp(arrive + shift, prev ? t : 0, 1420);
    const departAt = clamp(arriveAt + spec.mins, 0, 1430);
    if (arriveAt >= 1420) break;
    out.push({
      placeId: spec.place.id,
      placeName: spec.place.name,
      kind: spec.place.kind,
      arrive: arriveAt,
      depart: departAt,
      leg: walk.leg,
      reverse: walk.reverse || undefined,
      activity: activityFor(spec.place, shape, Boolean(spec.isWork), idx * 17 + s * 5, spec.keyword),
    });
    t = departAt;
    prev = spec.place;
  }

  const last = out[out.length - 1];
  const homeArrive = clamp((last?.depart ?? t) + Math.max(5, Math.round(6 + hashUnit(idx * 3.9) * 8)), 0, 1425);

  // 6. Assemble: night duty block, day, home.
  const head: PlanStop[] = [];
  const duty = nightDutyFor(idx);
  const wakeFloor = Math.min(wake, headEnd(duty) ?? wake);
  if (duty) {
    for (const w of duty.windows) {
      if (w.to <= departHome && w.to <= 480) {
        head.push({
          placeId: w.where === 'work' ? workPlace.id : 'home',
          placeName: w.where === 'work' ? workPlace.name : homeName,
          kind: w.where === 'work' ? 'workplace' : 'home',
          arrive: w.from,
          depart: w.to,
          leg: -1,
          activity: w.activity,
        });
      }
    }
  }
  const headTail = head.length ? Math.max(...head.map((h) => h.depart)) : 0;

  const dayStart = out.length ? out[0].arrive : departHome;
  const homeBlock: PlanStop = {
    placeId: 'home',
    placeName: homeName,
    kind: 'home',
    arrive: headTail,
    depart: Math.max(headTail + 1, dayStart),
    leg: -1,
    activity: sleepAfterDuty(idx, shape, headTail > 0 ? 'asleep again, badly' : 'asleep'),
  };

  const stops: PlanStop[] = [];
  if (head.length) stops.push(...sortStops(head));
  stops.push(homeBlock);
  stops.push(...out);
  stops.push({ placeId: 'home', placeName: homeName, kind: 'home', arrive: homeArrive, depart: 1440, leg: -1, activity: nightHomeAct(idx, shape) });

  // 7. Evenings: closers and service shifts take the day out to midnight.
  const lateWork = duty?.windows.find((w) => w.where === 'work' && w.to >= 1440);
  const serviceShiftFrom =
    archetype === 'evening_service' ? (last?.depart ?? homeArrive) : undefined;
  // A service shift starts as soon as the errands end; a night-duty window that starts
  // later is part of the same stay at work, not a hole in the afternoon.
  const lateFrom = serviceShiftFrom ?? lateWork?.from;
  if (lateFrom !== undefined) {
    const before = stops.filter((s) => s.depart <= lateFrom);
    // Keep a home block up to the shift start instead of leaving a hole between the
    // last errand and a late night-duty window.
    const finalHome = stops[stops.length - 1];
    const homeBefore =
      finalHome && finalHome.kind === 'home' && finalHome.arrive < lateFrom
        ? { ...finalHome, depart: lateFrom }
        : null;
    // If the last stop is already the workplace, the shift continues from there.
    const prevStop = homeBefore ?? before[before.length - 1] ?? null;
    const tailArrive = prevStop && prevStop.placeId === workPlace.id ? prevStop.depart : lateFrom;
    const tail: PlanStop = {
      placeId: workPlace.id,
      placeName: workPlace.name,
      kind: 'workplace',
      arrive: tailArrive,
      depart: 1440,
      leg: -1,
      activity:
        serviceShiftFrom === undefined && lateWork
          ? lateWork.activity
          : activityFor(workPlace, shape, true, idx * 17 + 99, 'work'),
    };
    stops.length = 0;
    stops.push(...before);
    if (homeBefore) stops.push(homeBefore);
    stops.push(tail);
  }

  return mergeAdjacent(bridgeSamePlace(stops));
}

/** Consecutive stops at one place are a single stay: fill the gap between them. */
function bridgeSamePlace(stops: PlanStop[]) {
  for (let i = 1; i < stops.length; i++) {
    const prev = stops[i - 1];
    const cur = stops[i];
    if (prev.placeId === cur.placeId && cur.arrive > prev.depart) prev.depart = cur.arrive;
  }
  return stops;
}

function headEnd(duty: NightDuty | null) {
  if (!duty) return null;
  const early = duty.windows.filter((w) => w.to <= 480).map((w) => w.to);
  return early.length ? Math.max(...early) : null;
}

function nightHomeAct(idx: number, shape: LifeShape) {
  if (shape.id === 'caretaker') return 'phone on the arm of the chair, light still on';
  if (shape.id === 'invisible_engine') return 'the list on the table, pen still capped';
  if (shape.id === 'actually_fine') return 'reading in the chair until the words stop working';
  return 'in the chair, not quite watching the television';
}

function sortStops(stops: PlanStop[]) {
  return [...stops].sort((a, b) => a.arrive - b.arrive);
}

/** Collapse consecutive stops at the same place so statusAt never sees duplicates. */
function mergeAdjacent(stops: PlanStop[]) {
  const out: PlanStop[] = [];
  for (const s of stops) {
    const prev = out[out.length - 1];
    if (prev && prev.placeName === s.placeName && prev.activity === s.activity && s.arrive <= prev.depart + 1) {
      prev.depart = Math.max(prev.depart, s.depart);
      continue;
    }
    out.push({ ...s });
  }
  return out.filter((s) => s.depart > s.arrive);
}

function jitter(idx: number, lo: number, hi: number, s: number) {
  return lo + Math.floor(hashUnit(idx * 7.3 + s) * (hi - lo));
}

function clamp(n: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(hi, n));
}

/** 412 → "06:52". Used by the verify harness and by admin views. */
export function townClock(m: number) {
  const t = ((Math.round(m) % 1440) + 1440) % 1440;
  return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
}
