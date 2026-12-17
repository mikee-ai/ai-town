import type { Doc } from '../_generated/dataModel';
import { nightActivityFor } from './dayPlan';
import { activeIntent, intentStatus, intentWalkIn, type TownIntent } from './intentLogic';
import { facetsFor, hashUnit, shapeFor } from './lifeShapes';

export type DayStop = Doc<'townsfolk'>['day'][number];
export type Hub = Doc<'hubs'>;

export const MINUTES_PER_DAY = 24 * 60;

/** Town clock: absolute minutes since day 0 midnight. Pure function of wall clock. */
export function simMinute(anchorReal: number, anchorMinute: number, speed: number, now = Date.now()) {
  return anchorMinute + ((now - anchorReal) / 1000) * (speed / 60);
}

export function dayOf(simMin: number) {
  return Math.floor(simMin / MINUTES_PER_DAY);
}

export function minuteOfDay(simMin: number) {
  return simMin - dayOf(simMin) * MINUTES_PER_DAY;
}

/**
 * B1 - Pure day-window for "yesterday" relative to an absolute town minute.
 * Returns the inclusive-exclusive minute range [start, end) of the prior town day.
 * Pure + unit-testable without any Convex context (see convex/geo/living.test.ts).
 */
export function priorDayWindow(simMin: number): { start: number; end: number; day: number } {
  const day = dayOf(simMin) - 1;
  return { start: day * MINUTES_PER_DAY, end: (day + 1) * MINUTES_PER_DAY, day };
}

/** True if an absolute town minute falls inside a prior-day window. */
export function inPriorDayWindow(simMin: number, minute: number): boolean {
  const w = priorDayWindow(simMin);
  return minute >= w.start && minute < w.end;
}

export function formatTownTime(minute: number) {
  const m = ((Math.round(minute) % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  const h = Math.floor(m / 60);
  const mm = Math.floor(m % 60);
  const suffix = h < 12 ? 'AM' : 'PM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(mm).padStart(2, '0')} ${suffix}`;
}

/** Day 0 of the town is anchored to a real calendar date for display. */
export const TOWN_EPOCH = Date.UTC(2026, 10, 2); // Monday 2026-11-02

const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

export function townDate(day: number) {
  const d = new Date(TOWN_EPOCH + day * 86400000);
  const label = DAY_NAMES[((day % 7) + 7) % 7];
  return {
    label,
    iso: d.toISOString().slice(0, 10),
    short: d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }),
  };
}

/**
 * Detect live music halls, comedy clubs, amphitheaters, and stage theaters so they
 * never receive art-museum sculpture copy when tagged `culture`.
 */
export function isPerformanceHallName(placeName: string, kind?: string): boolean {
  const n = (placeName || '').toLowerCase();
  if (
    /orange peel|comedy|amphitheater|amphitheatre|music hall|concert|stage hall|stagehouse|auditorium|opera house|symphony|ballroom|pavilion|cat's cradle|motorco|grey eagle|pour house|visulite|neighborhood theatre|tin roof|windjammer|dock street theatre|trustus|peace center|handlebar|radio room|brooklyn arts|salvage station| Eulogy|local 506|haw river|lincoln theatre|fillmore|knights theater|gaillard|riviera|charleston pour/i.test(
      n,
    )
  ) {
    return true;
  }
  if ((kind === 'culture' || kind === 'bar' || kind === 'attraction') && /\b(theatre|theater|stage|live|club|hall)\b/i.test(n)) {
    return !/\b(city hall|town hall|county hall|museum|gallery|art museum|history)\b/i.test(n);
  }
  return false;
}

/**
 * Small deterministic day-to-day jitter so residents don't move like clockwork
 * robots, while still agreeing across server and every viewer.
 */
export function dayShift(idx: number, day: number) {
  const h = Math.sin((idx + 1) * 12.9898 + (day + 1) * 78.233) * 43758.5453;
  const unit = h - Math.floor(h);
  return Math.round((unit - 0.5) * 34);
}

const WEEKDAY_ANCHOR_NOTES: Record<number, string[]> = {
  0: [
    'checking the week’s schedule board before the rush',
    'catching up on Monday notes over a quiet table',
    'sorting through the week’s list one line at a time',
  ],
  1: [
    'claiming the regular Tuesday table with neighbors',
    'staying for Tuesday trivia & half-finished stories',
    'meeting the Tuesday evening regulars right on cue',
  ],
  2: [
    'stopping in for the midweek check-in',
    'taking the unhurried Wednesday loop through town',
    'crossing off the midweek errand before supper',
  ],
  3: [
    'picking up supplies ahead of Friday',
    'lingering an extra ten minutes on a Thursday evening',
    'settling the tab & trading weekend plans',
  ],
  4: [
    'unwinding into Friday night with the room half-packed',
    'staying out late for the Friday crowd & live noise',
    'stretching Friday evening one more round before heading home',
  ],
  5: [
    'taking Saturday at an unhurried weekend pace',
    'making the Saturday rounds while the block is lively',
    'lingering through Saturday’s best hour',
  ],
  6: [
    'keeping Sunday morning slow before the week resets',
    'taking the quiet Sunday loop with nowhere urgent to be',
    'wrapping up Sunday early before heading home',
  ],
};

/**
 * Build a 7-day differentiated schedule from the resident's real weekday/weekend stops.
 * Preserves 100% real hub venues (`placeId`, `placeName`, `kind`, `leg`) while giving
 * Monday..Sunday distinct rhythms, punctuality offsets, and weekly anchors.
 */
export function dayScheduleFor(
  agent: Pick<Doc<'townsfolk'>, 'day'> & {
    idx?: number;
    weekendDay?: Doc<'townsfolk'>['day'];
    workplace?: string;
  },
  dayNumber = 0,
): DayStop[] {
  const dow = ((dayNumber % 7) + 7) % 7;
  const isWknd = dow >= 5 && Boolean(agent.weekendDay && agent.weekendDay.length);
  const rawBase = isWknd ? agent.weekendDay! : agent.day;
  if (!rawBase || rawBase.length < 2) return rawBase ?? [];
  const firstRaw = rawBase[0];
  const firstRawIsSleep = /^(asleep|sleeping|resting)/i.test(firstRaw?.activity ?? '');

  // Preserve exact raw schedule on dayNumber === 0 (Monday epoch baseline) so legacy snapshot tests stay byte-identical.
  if (dayNumber === 0) return rawBase;

  const idx = agent.idx ?? 0;
  const facets = facetsFor(idx);
  const punctShift = Math.round(-facets.punctuality * 5);

  // Per-day-of-week timing offset: Sunday sleeps in (+26m), Friday stays out later, Tue/Wed/Thu shift subtly.
  const dowMorningOffset =
    dow === 6
      ? 26 + (idx % 9)
      : dow === 5
        ? 6 + (idx % 5)
        : dow === 4
          ? -3
          : dow === 1
            ? 4
            : dow === 2
              ? -5
              : dow === 3
                ? 7
                : 0;

  const cloned: DayStop[] = rawBase.map((s) => ({ ...s }));

  // Pull a real non-home venue from weekendDay (if available) to serve as Tuesday/Friday social anchor swap when appropriate
  const wkndVenues = (agent.weekendDay ?? []).filter((s) => s.kind !== 'home');
  const anchorNotes = WEEKDAY_ANCHOR_NOTES[dow] ?? WEEKDAY_ANCHOR_NOTES[0];
  const anchorNote = anchorNotes[(idx + dow) % anchorNotes.length];

  let cursor = 0;
  for (let i = 0; i < cloned.length; i++) {
    const stop = cloned[i];
    const isFirst = i === 0;
    const isLast = i === cloned.length - 1;
    const isWorkStop =
      stop.kind !== 'home' &&
      ((agent.workplace && stop.placeName === agent.workplace) || /working shift|on shift/i.test(stop.activity ?? ''));

    if (isFirst && stop.kind === 'home') {
      const rawArrive = firstRaw?.arrive ?? 0;
      if (rawArrive > 0) {
        // A night-duty window that begins after midnight keeps its real start.
        stop.arrive = rawArrive;
        stop.depart = Math.max(rawArrive + 1, stop.depart + dowMorningOffset);
      } else if (!firstRawIsSleep) {
        // An awake beat at midnight keeps its real end. The 3 AM floor is for an
        // ordinary first home stop, which is the overnight sleep block.
        stop.arrive = 0;
        stop.depart = Math.max(1, stop.depart + dowMorningOffset);
      } else {
        stop.arrive = 0;
        stop.depart = Math.max(180, Math.min(900, stop.depart + dowMorningOffset));
      }
      cursor = stop.depart;
      continue;
    }

    if (isLast && stop.kind === 'home') {
      const lateDelta = dow === 4 ? 26 : dow === 5 ? 18 : dow === 6 ? -24 : dow === 1 ? 14 : 0;
      const minGap = i > 0 && cloned[i - 1].kind === 'home' ? 0 : 4;
      const minArrive = Math.max(cursor + minGap, Math.min(1432, stop.arrive + lateDelta));
      stop.arrive = minArrive;
      stop.depart = 1440;
      cursor = 1440;
      continue;
    }

    const prevRaw = i > 0 ? rawBase[i - 1] : null;
    // Adjacent blocks at the same place (home then asleep, or two stops at one venue)
    // are one continuous stay. Compare the transformed predecessor: the day-of-week
    // swap may have moved it to the place this stop is at. A gap would read as
    // walking from the place to itself.
    const samePlace = Boolean(i > 0 && cloned[i - 1].placeId === stop.placeId);
    const walkGap = prevRaw ? (samePlace ? 0 : Math.max(3, rawBase[i].arrive - prevRaw.depart)) : 6;
    const baseDur = Math.max(18, stop.depart - stop.arrive);
    let durDelta = 0;
    if (!isWorkStop) {
      if (dow === 4 && stop.arrive >= 960) durDelta = 24; // Friday night lingers
      else if (dow === 1 && stop.arrive >= 960) durDelta = 16; // Tuesday league/table night
      else if (dow === 6 && stop.arrive >= 1020) durDelta = -18; // Sunday wraps early
      else if (dow === 2 && stop.arrive >= 660 && stop.arrive < 960) durDelta = 10; // Wednesday midday errand/visit
      else if (dow === 3 && stop.arrive >= 900) durDelta = 12; // Thursday stock-up
    }

    const nextArrive =
      i === 0 && stop.arrive === 0
        ? 0
        : samePlace
          ? cursor
          : Math.max(cursor + walkGap, stop.arrive + (i === 1 ? dowMorningOffset : punctShift));
    const clampedArrive = Math.min(1410, nextArrive);
    const clampedDepart =
      isLast && stop.depart >= 1440
        ? 1440
        : Math.min(1426, Math.max(clampedArrive + 16, clampedArrive + baseDur + durDelta));
    stop.arrive = clampedArrive;
    stop.depart = clampedDepart;

    // Give one non-work stop per day its day-of-week anchor flavor (and on Tue/Fri optionally visit their real weekend social spot)
    if (!isWorkStop && stop.kind !== 'home') {
      const isEveningSlot = stop.arrive >= 980 || i === cloned.length - 2;
      if ((dow === 1 || dow === 4) && isEveningSlot && wkndVenues.length > 0) {
        const alt = wkndVenues[(idx + dow) % wkndVenues.length];
        if (alt && alt.placeName !== stop.placeName && hashUnit(idx * 3.7 + dow * 5.1) > 0.35) {
          stop.placeId = alt.placeId;
          stop.placeName = alt.placeName;
          stop.kind = alt.kind;
          stop.leg = -1;
          // If the swap lands where the previous stop already is, stay put: no walk.
          if (i > 0 && cloned[i - 1].placeId === stop.placeId) {
            stop.arrive = cloned[i - 1].depart;
            stop.depart = Math.max(stop.depart, stop.arrive + 16);
          }
        }
        stop.activity = anchorNote;
      } else if (dow === 6 && i === 1) {
        stop.activity = anchorNote;
      } else if ((dow === 2 || dow === 3) && i === Math.min(2, cloned.length - 2)) {
        stop.activity = anchorNote;
      }
    }

    cursor = stop.depart;
  }

  const lastHomeRaw = [...rawBase].reverse().find((s) => s.kind === 'home');
  const carry =
    firstRaw?.kind === 'home' && firstRaw.arrive > 0
      ? {
          ...(lastHomeRaw ?? firstRaw),
          arrive: 0,
          depart: firstRaw.arrive,
          leg: -1,
        }
      : null;
  const out = carry ? [carry, ...cloned] : cloned;
  return out.filter((s) => s.depart > s.arrive);
}

export type AgentStatus =
  | {
      state: 'at';
      placeName: string;
      placeId: string;
      kind: string;
      since: number;
      until: number;
      activity?: string;
    }
  | {
      state: 'walking';
      fromName: string;
      toName: string;
      fromPlaceId: string;
      toPlaceId: string;
      legIndex: number;
      reverse: boolean;
      progress: number;
      etaMinutes: number;
      distanceM: number;
      /**
       * Set on the walk-in to a beat venue: the beat's town minute. `positionAt`
       * starts the walk from where the plan really put the body then, so a beat
       * that fires mid-leg does not snap the walk to the end of that leg.
       */
      walkFromSimMinute?: number;
    }
  | {
      state: 'home';
      placeName: string;
      since?: number;
      until?: number;
      activity?: string;
    };

/**
 * The walk-in: on the opening minutes of an intent the resident is on the
 * street, not at the door. The day plan still owns where the walk starts, so a
 * beat never invents an origin. Returns null when the plan already has them at
 * the venue; then the intent status stands for the whole window.
 */
function walkInStatus(
  agent: Pick<Doc<'townsfolk'>, 'day' | 'homeName'> & {
    idx?: number;
    weekendDay?: Doc<'townsfolk'>['day'];
    workplace?: string;
    currentIntent?: unknown;
  },
  intent: TownIntent,
  walk: { progress: number; arrivalSimMinute: number },
): AgentStatus | null {
  const startMinute = intent.fromSimMinute % MINUTES_PER_DAY;
  const startDay = Math.floor(intent.fromSimMinute / MINUTES_PER_DAY);
  // The plan, not the beat, says where this body starts the walk.
  const origin = statusAt({ ...agent, currentIntent: undefined }, startMinute, startDay);
  // A plan that is already on the street keeps its own leg as the label; the
  // body itself starts from its real point on that leg (see `positionAt`).
  const fromName = origin.state === 'walking' ? origin.fromName : origin.placeName;
  const fromPlaceId =
    origin.state === 'walking' ? origin.fromPlaceId : origin.state === 'at' ? origin.placeId : 'home';
  const toPlaceId = intent.placeId ?? `intent:${intent.sourceId}`;
  // Two equal ends are not a walk; the `at` status is the honest answer.
  if (fromPlaceId === toPlaceId || fromName === intent.placeName) return null;
  const span = Math.max(1, walk.arrivalSimMinute - intent.fromSimMinute);
  return {
    state: 'walking',
    fromName,
    toName: intent.placeName,
    fromPlaceId,
    toPlaceId,
    // No routed leg exists between a plan stop and a beat venue; `positionAt`
    // interpolates from the body's beat-minute position to the venue.
    legIndex: -1,
    reverse: false,
    progress: walk.progress,
    etaMinutes: Math.max(0, Math.round(span * (1 - walk.progress))),
    distanceM: 0,
    walkFromSimMinute: intent.fromSimMinute,
  };
}

/** Where a resident is at a given minute of the town day. */
export function statusAt(
  agent: Pick<Doc<'townsfolk'>, 'day' | 'homeName'> & {
    idx?: number;
    weekendDay?: Doc<'townsfolk'>['day'];
    workplace?: string;
    /** Written by a due arc or storyline beat; see `geo/intentLogic.ts`. */
    currentIntent?: unknown;
  },
  minute: number,
  dayNumber = 0,
): AgentStatus {
  // The consequence engine runs before the plan: a beat that is due has already
  // changed this resident's day. The window is absolute town minutes, so it is
  // checked against the unshifted day clock, not the resident's shifted one.
  const intent = activeIntent(agent.currentIntent, minute, dayNumber);
  if (intent) {
    // The window opens with the walk to the venue, not with a body at the door.
    const walk = intentWalkIn(intent, minute, dayNumber);
    const walked = walk ? walkInStatus(agent, intent, walk) : null;
    return walked ?? intentStatus(intent, dayNumber);
  }

  const shift = dayShift(agent.idx ?? 0, dayNumber);
  const shifted = (((minute - shift) % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  const day = dayScheduleFor(agent, dayNumber);
  if (!day.length) return { state: 'home', placeName: agent.homeName, activity: 'resting at home' };

  if (shifted < day[0].arrive) {
    const last = day[day.length - 1];
    return {
      state: 'home',
      placeName: agent.homeName,
      since: 0,
      until: day[0].arrive,
      activity: last?.kind === 'home' ? last.activity : 'sleeping',
    };
  }

  for (let i = 0; i < day.length; i++) {
    const stop = day[i];
    if (shifted >= stop.arrive && shifted < stop.depart) {
      if (stop.kind === 'home') {
        return {
          state: 'home',
          placeName: agent.homeName,
          since: stop.arrive,
          until: stop.depart,
          activity: stop.activity,
        };
      }
      return {
        state: 'at',
        placeName: stop.placeName,
        placeId: stop.placeId,
        kind: stop.kind,
        since: stop.arrive,
        until: stop.depart,
        activity: stop.activity,
      };
    }
    const next = day[i + 1];
    if (next && shifted >= stop.depart && shifted < next.arrive) {
      // Never narrate a walk whose endpoints are the same place.
      if (stop.placeId === next.placeId) {
        if (stop.kind === 'home') {
          return {
            state: 'home',
            placeName: agent.homeName,
            since: stop.depart,
            until: next.arrive,
            activity: stop.activity,
          };
        }
        return {
          state: 'at',
          placeName: stop.placeName,
          placeId: stop.placeId,
          kind: stop.kind,
          since: stop.depart,
          until: next.arrive,
          activity: stop.activity,
        };
      }
      const span = Math.max(1, next.arrive - stop.depart);
      const fromName = stop.kind === 'home' ? agent.homeName : stop.placeName;
      const toName = next.kind === 'home' ? agent.homeName : next.placeName;
      return {
        state: 'walking',
        fromName,
        toName,
        fromPlaceId: stop.placeId,
        toPlaceId: next.placeId,
        legIndex: next.leg,
        reverse: Boolean(next.reverse),
        progress: (shifted - stop.depart) / span,
        etaMinutes: next.arrive - shifted,
        distanceM: 0,
      };
    }
  }
  return { state: 'home', placeName: agent.homeName, activity: 'winding down for the night' };
}

/** Interpolate a position along a real routed polyline. */
export function pointAlong(shape: number[][], progress: number): { lat: number; lng: number } {
  if (!shape.length) return { lat: 0, lng: 0 };
  if (shape.length === 1) return { lat: shape[0][0], lng: shape[0][1] };
  const p = Math.min(0.999999, Math.max(0, progress));
  const seg: number[] = [0];
  for (let i = 1; i < shape.length; i++) {
    const dx = shape[i][1] - shape[i - 1][1];
    const dy = shape[i][0] - shape[i - 1][0];
    seg.push(seg[i - 1] + Math.hypot(dx, dy));
  }
  const total = seg[seg.length - 1] || 1;
  const target = p * total;
  let i = 1;
  while (i < seg.length - 1 && seg[i] < target) i++;
  const t = (target - seg[i - 1]) / (seg[i] - seg[i - 1] || 1);
  return {
    lat: shape[i - 1][0] + (shape[i][0] - shape[i - 1][0]) * t,
    lng: shape[i - 1][1] + (shape[i][1] - shape[i - 1][1]) * t,
  };
}

function resolvePlaceCoords(
  placeId: string,
  placeName: string,
  agent: { homeLat: number; homeLng: number },
  hub: { places?: { id?: string; name: string; lat: number; lng: number }[] },
): { lat: number; lng: number } {
  if (placeId === 'home') return { lat: agent.homeLat, lng: agent.homeLng };
  const byId = hub.places?.find((p) => p.id && p.id === placeId);
  if (byId) return { lat: byId.lat, lng: byId.lng };
  const byName = hub.places?.find((p) => p.name === placeName);
  if (byName) return { lat: byName.lat, lng: byName.lng };
  return { lat: agent.homeLat, lng: agent.homeLng };
}

/** Small deterministic offset (~6 m) so residents at the same cafe don't overlap on 1 px. */
function venueSpread(idx: number) {
  const angle = ((idx * 137.5) % 360) * (Math.PI / 180);
  const r = 0.000055 * (1 + (idx % 3) * 0.35);
  return { dLat: Math.sin(angle) * r, dLng: Math.cos(angle) * r };
}

/** Position of a resident at a minute of the day, using the hub's real route geometry. */
export function positionAt(
  agent: Pick<Doc<'townsfolk'>, 'day' | 'homeName' | 'homeLat' | 'homeLng'> & {
    idx?: number;
    weekendDay?: Doc<'townsfolk'>['day'];
    workplace?: string;
    /** Written by a due arc or storyline beat; `statusAt` reads it. */
    currentIntent?: unknown;
  },
  hub: Pick<Doc<'hubs'>, 'legs'> & {
    places?: { id?: string; name: string; lat: number; lng: number }[];
  },
  minute: number,
  dayNumber = 0,
): { lat: number; lng: number; placeName: string; walking: boolean } {
  const status = statusAt(agent, minute, dayNumber);
  const idx = agent.idx ?? 0;

  if (status.state === 'home') {
    return { lat: agent.homeLat, lng: agent.homeLng, placeName: agent.homeName, walking: false };
  }

  if (status.state === 'at') {
    const pt = resolvePlaceCoords(status.placeId, status.placeName, agent, hub);
    const sp = venueSpread(idx);
    return {
      lat: pt.lat + sp.dLat,
      lng: pt.lng + sp.dLng,
      placeName: status.placeName,
      walking: false,
    };
  }

  // The walk-in to a beat venue starts where the body really was on the beat
  // minute, so a beat that fires mid-leg does not snap the walk to the leg end.
  if (status.walkFromSimMinute !== undefined) {
    const fromMinute = ((status.walkFromSimMinute % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
    const fromDay = Math.floor(status.walkFromSimMinute / MINUTES_PER_DAY);
    const fromPos = positionAt({ ...agent, currentIntent: undefined }, hub, fromMinute, fromDay);
    const toPos = resolvePlaceCoords(status.toPlaceId, status.toName, agent, hub);
    const t = Math.min(1, Math.max(0, status.progress));
    return {
      lat: fromPos.lat + (toPos.lat - fromPos.lat) * t,
      lng: fromPos.lng + (toPos.lng - fromPos.lng) * t,
      placeName: status.toName,
      walking: true,
    };
  }

  // Walking between two stops
  const leg = status.legIndex >= 0 ? hub.legs[status.legIndex] : undefined;
  if (leg && leg.shape?.length >= 2) {
    const prog = status.reverse ? 1 - status.progress : status.progress;
    const p = pointAlong(leg.shape, prog);
    return { lat: p.lat, lng: p.lng, placeName: status.toName, walking: true };
  }
  const fromPt = resolvePlaceCoords(status.fromPlaceId, status.fromName, agent, hub);
  const toPt = resolvePlaceCoords(status.toPlaceId, status.toName, agent, hub);
  return {
    lat: fromPt.lat + (toPt.lat - fromPt.lat) * status.progress,
    lng: fromPt.lng + (toPt.lng - fromPt.lng) * status.progress,
    placeName: status.toName,
    walking: true,
  };
}

export type LiveVitals = {
  energy: number;
  hunger: number;
  social: number;
  focus: number;
  mood: string;
  moodScore: number;
  activity: string;
  thought: string;
};

export type HomePhase =
  | 'deep_sleep'
  | 'night_awake'
  | 'wake_up'
  | 'morning_prep'
  | 'day_home'
  | 'evening_dinner'
  | 'night_unwind'
  | 'bedtime_prep'
  | 'in_bed_reading';

export type RoutineAgentInput = {
  idx: number;
  name: string;
  role: string;
  workplace?: string;
  archetype?: string;
  traits?: string[];
  bio?: string;
  householdNote?: string;
  currentGoal?: string;
  favoritePlaceName?: string;
  homeName: string;
};

function detPick<T>(arr: T[], seed: number): T {
  const n = Math.abs(Math.floor(Math.sin(seed * 12.9898 + 0.713) * 43758.5453));
  return arr[n % arr.length];
}

function inferArchetypeFromAgent(agent: Pick<RoutineAgentInput, 'role' | 'archetype' | 'traits' | 'idx'>): string {
  if (agent.archetype) return agent.archetype;
  const r = (agent.role || '').toLowerCase();
  const t = (agent.traits ?? []).join(' ').toLowerCase();
  if (/bartender|bar manager|cocktail|server|line cook|chef|musician|gallery|events|concierge|venue attendant/.test(r) || t.includes('night owl')) {
    return 'evening_service';
  }
  if (/barista|baker|pastry|trainer|yoga|groundskeeper|dog walker|mail carrier|nurse/.test(r) || t.includes('early riser')) {
    return 'early_craft';
  }
  if (/attorney|paralegal|legal|practice manager|billing|accountant|software|planner|bank|insurance/.test(r)) {
    return 'office_day';
  }
  return agent.idx % 3 === 0 ? 'community_roamer' : agent.idx % 3 === 1 ? 'office_day' : 'early_craft';
}

/**
 * Determine whether a resident is actively working their job at the given venue.
 * Works for both full Resident records (with `workplace`) and NeighborLite records (with `role`).
 */
export function isWorkingAtVenue(
  agent: { role?: string; workplace?: string },
  placeName: string,
  kind: string,
  stopActivity?: string,
): boolean {
  const pn = (placeName || '').trim().toLowerCase();
  const wp = (agent.workplace || '').trim().toLowerCase();
  const role = (agent.role || '').trim().toLowerCase();
  const act = (stopActivity || '').trim().toLowerCase();

  if (pn && wp && (wp === pn || wp.includes(pn) || pn.includes(wp))) return true;
  if (pn && pn.length >= 4 && role.includes(pn)) return true;

  // Role matches specialized venue kind directly
  if (kind === 'bar' && /bartender|bar manager|mixologist|cocktail|bouncer/.test(role)) return true;
  if ((kind === 'cafe' || kind === 'bakery') && /barista|baker|pastry|roaster/.test(role)) return true;
  if (kind === 'restaurant' && /chef|line cook|sous chef|server|waiter|waitress|hostess|sommelier|busser/.test(role)) return true;
  if (kind === 'health' && /pharmacist|nurse|doctor|clinic|therapist|dentist|hygienist|apothecary/.test(role)) return true;
  if (kind === 'school' && /teacher|professor|principal|tutor|counselor|coach/.test(role)) return true;
  if (kind === 'church' && /pastor|minister|priest|choir|deacon|clergy/.test(role)) return true;
  if (kind === 'hotel' && /concierge|bellhop|front desk|hotel|innkeeper|housekeep/.test(role)) return true;
  if (kind === 'gym' && /trainer|fitness|yoga instructor|pilates|coach/.test(role)) return true;
  if ((kind === 'library' || kind === 'bookstore') && /librarian|bookseller|archivist/.test(role)) return true;
  if ((kind === 'museum' || kind === 'culture') && /curator|gallery|docent|stage manager|box office|venue attendant|sound tech|usher/.test(role)) {
    return true;
  }
  if ((kind === 'market' || kind === 'grocery' || kind === 'shop') && /grocer|shopkeeper|clerk|florist|butcher|cashier|owner|manager|boutique|mechanic/.test(role)) {
    return true;
  }
  if (kind === 'office' && /attorney|paralegal|investigator|legal|accountant|software|planner|analyst|bank|insurance|architect|office|front desk|reception|coordinator|director|admin|clerk|assistant|lead/.test(role)) {
    return true;
  }
  if (kind === 'community' && /organizer|coordinator|director|front desk|volunteer|social worker|counselor|lead/.test(role)) {
    return true;
  }

  // If the resident's workplace is known and is a DIFFERENT venue, they are visiting as a patron here
  if (wp && pn && wp !== pn && !wp.includes(pn) && !pn.includes(wp)) {
    return false;
  }

  // Explicit work activity markers from schedule (only when workplace wasn't contradicted)
  if (
    /working shift|pulling espresso|wiping down the|closing out tabs|reviewing case notes|head-down on client|wrapping afternoon briefs|prepping the counter|working the busy shift|stocking pastries|behind the bar|sorting pill|filling prescriptions|on shift/.test(
      act,
    )
  ) {
    return true;
  }
  return false;
}

/**
 * Compute individualized human circadian home phase for a resident at `minute` (0..1439).
 * Integrates the 3 AM night-population duties (`nightActivityFor`) so insomniacs,
 * new parents, early bakers, and split-shift workers are genuinely awake at home.
 */
export function computeHomePhase(
  agent: Pick<RoutineAgentInput, 'idx' | 'role' | 'archetype' | 'traits'>,
  minute: number,
  homeWindow?: { since?: number; until?: number },
): HomePhase {
  const m = ((minute % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  const nightDuty = nightActivityFor(agent.idx, m);
  if (nightDuty && nightDuty.where === 'home') {
    return 'night_awake';
  }

  const arch = inferArchetypeFromAgent(agent);
  const jitter = ((agent.idx * 37 + 13) % 45) - 22; // -22..+22 min individual variation

  let wakeMin = 390 + jitter; // ~6:30 AM default
  let bedMin = 1355 + jitter; // ~10:35 PM default

  if (arch === 'early_craft') {
    wakeMin = 330 + jitter;
    bedMin = 1305 + jitter;
  } else if (arch === 'community_roamer') {
    wakeMin = 425 + jitter;
    bedMin = 1375 + jitter;
  } else if (arch === 'evening_service') {
    wakeMin = 565 + jitter;
    bedMin = 1440 + 50 + jitter;
  }

  if (homeWindow?.until !== undefined && homeWindow.until > 180 && homeWindow.until < 780) {
    wakeMin = Math.min(wakeMin, Math.max(240, homeWindow.until - 38));
  }
  if (homeWindow?.since !== undefined && homeWindow.since > 960 && homeWindow.since < 1440) {
    bedMin = Math.max(bedMin, Math.min(1435, homeWindow.since + 36));
  }

  const bedOverMidnight = bedMin >= MINUTES_PER_DAY;
  const sleepStartMod = bedMin % MINUTES_PER_DAY;

  if (bedOverMidnight) {
    if (m >= sleepStartMod && m < wakeMin) return 'deep_sleep';
    const minsToBed = m < sleepStartMod ? sleepStartMod - m : MINUTES_PER_DAY - m + sleepStartMod;
    if (minsToBed <= 14) return 'in_bed_reading';
    if (minsToBed <= 38) return 'bedtime_prep';
  } else {
    if (m < wakeMin || m >= bedMin) return 'deep_sleep';
    if (m >= bedMin - 14) return 'in_bed_reading';
    if (m >= bedMin - 38) return 'bedtime_prep';
  }

  if (m >= wakeMin && m < wakeMin + 24) return 'wake_up';
  if (m >= wakeMin + 24 && m < Math.max(wakeMin + 85, 620)) return 'morning_prep';

  const dinnerStart = arch === 'evening_service' ? 1230 : 1035;
  const unwindStart = arch === 'evening_service' ? 1315 : 1190;
  if (m >= unwindStart || (bedOverMidnight && m < sleepStartMod)) return 'night_unwind';
  if (m >= dinnerStart) return 'evening_dinner';
  return 'day_home';
}

function backstoryHobbyProfile(agent: RoutineAgentInput): 'plants' | 'creative' | 'bookish' | 'fitness' | 'culinary' | 'social' {
  const blob = `${agent.role} ${(agent.traits ?? []).join(' ')} ${agent.bio ?? ''} ${agent.householdNote ?? ''} ${agent.currentGoal ?? ''}`.toLowerCase();
  if (/herb|plant|garden|porch|florist|botan|greenhouse/.test(blob)) return 'plants';
  if (/music|guitar|paint|sketch|art|write|journal|poet|photo|craft|pottery|woodwork|knit|sew|creative|gallery/.test(blob)) {
    return 'creative';
  }
  if (/trainer|yoga|run|hike|gym|cycl|swim|athletic|fitness|outdoor|dog/.test(blob)) return 'fitness';
  if (/chef|cook|bake|pastry|barista|recipe|sourdough|culinary|food|roast/.test(blob)) return 'culinary';
  if (/read|book|librar|history|analyt|curious|attorney|paralegal|teacher|professor|quiet|study|chess|research/.test(blob)) {
    return 'bookish';
  }
  const fallback: ('plants' | 'creative' | 'bookish' | 'fitness' | 'culinary' | 'social')[] = [
    'bookish',
    'social',
    'creative',
    'culinary',
    'plants',
    'fitness',
  ];
  return fallback[Math.abs(agent.idx) % fallback.length];
}

function sanitizeMealTimeText(text: string, m: number): string {
  const lower = text.toLowerCase();
  if (lower.includes('lunch') && (m >= 960 || m < 630)) {
    return m >= 1260 || m < 300
      ? text.replace(/lunch/gi, 'a late-night bite')
      : m < 630
        ? text.replace(/lunch/gi, 'breakfast')
        : text.replace(/lunch/gi, 'dinner');
  }
  if (lower.includes('breakfast') && m >= 720) {
    return m >= 1020 ? text.replace(/breakfast/gi, 'dinner') : text.replace(/breakfast/gi, 'lunch');
  }
  if (lower.includes('dinner') && m >= 300 && m < 870) {
    return m < 630 ? text.replace(/dinner/gi, 'breakfast') : text.replace(/dinner/gi, 'lunch');
  }
  if (lower.includes('afternoon') && (m < 720 || m >= 1140)) {
    return m < 720 ? text.replace(/afternoon/gi, 'morning') : text.replace(/afternoon/gi, 'evening');
  }
  if (lower.includes('morning') && m >= 780) {
    return m >= 1080 ? text.replace(/morning/gi, 'evening') : text.replace(/morning/gi, 'afternoon');
  }
  return text;
}

type StopPhase = 'early' | 'mid' | 'late';

function computeStopPhase(m: number, since?: number, until?: number): StopPhase {
  if (since === undefined || until === undefined || until <= since) {
    return m % 60 < 20 ? 'early' : m % 60 < 44 ? 'mid' : 'late';
  }
  const u = (m - since) / Math.max(1, until - since);
  if (u < 0.25) return 'early';
  if (u < 0.76) return 'mid';
  return 'late';
}

/**
 * Human-Texture Rule #1 undercurrent: a quiet, physical second thought drawn from
 * the resident's canonical LifeShape (`unfinished` / `distractions`) so inner thoughts
 * never read like generic fortune cookies.
 */
function shapeUndercurrentThought(agent: RoutineAgentInput, placeName: string, seed: number): string {
  const shape = shapeFor(agent.idx);
  const street = agent.homeName.split('·')[0].trim();
  const options = [
    `Still have ${shape.unfinished} waiting back on ${street}.`,
    `Need to remember what came up earlier at ${placeName} before the day gets away.`,
    `${detPick(shape.cannedBeats, seed + 5)} Keeping ${shape.want} quietly in view around ${placeName}.`,
  ];
  return detPick(options, seed);
}

function workplaceShiftActivity(
  agent: RoutineAgentInput,
  placeName: string,
  kind: string,
  slot: number,
  phase: StopPhase,
  m: number,
): { activity: string; thought: string; mood: string } {
  const r = (agent.role || '').toLowerCase();
  const seed = agent.idx * 17 + slot * 11;
  const isPerfHall = isPerformanceHallName(placeName, kind);

  // Live concert halls, comedy clubs, amphitheaters & stage houses (`The Orange Peel`, `The Comedy Zone`, etc.)
  if (isPerfHall) {
    const isPreShow = phase === 'early' || (m >= 480 && m < 1080);
    const isLoadOut = phase === 'late' || m >= 1380 || m < 150;
    const acts = isPreShow
      ? [
          `checking stage monitor levels & taping paper setlists along the edge of the stage at ${placeName}`,
          `stacking entry wristbands at the front door & walking the floor sightlines at ${placeName}`,
          `testing the house mic & restocking ice wells before doors open at ${placeName}`,
        ]
      : isLoadOut
        ? [
            `coiling XLR stage cables & counting out the merch table sheet after the encore at ${placeName}`,
            `sweeping ticket stubs under the house work-lights & locking the side load-in door at ${placeName}`,
            `stacking empty glassware & checking the green-room call sheet as the crowd clears ${placeName}`,
          ]
        : [
            `keeping the center floor aisle clear while the band plays under the stage wash at ${placeName}`,
            `checking wristbands by the rail & watching crowd levels during the live set at ${placeName}`,
            `running cold cans to the side bar between songs as the drums echo through ${placeName}`,
          ];
    const thoughts = isPreShow
      ? [
          `Doors open soon at ${placeName} - snare mic still rings a hair hot on channel four.`,
          `Setlist tape is down on stage; tonight's opener brought two full amp rigs.`,
        ]
      : isLoadOut
        ? [
            `Ears still humming from the encore - load-out goes twice as fast if the van backs up clean.`,
            `Good room tonight at ${placeName}; two cables left to coil before lockup.`,
          ]
        : [
            `Crowd pushed right up to the stage rail once the rhythm section locked in.`,
            `House mix sits right in the pocket tonight - loud enough to feel it in the floorboards.`,
          ];
    return {
      activity: detPick(acts, seed),
      thought: detPick(thoughts, seed + 3),
      mood: isLoadOut ? 'Focused' : 'Lively',
    };
  }

  if (kind === 'bar' || /bartender|bar manager|mixologist/.test(r)) {
    const acts =
      phase === 'early'
        ? [
            `cutting fresh citrus wedges & stocking rye bottles along the backbar at ${placeName}`,
            `checking draft line pressure & chalking tonight's pours at ${placeName}`,
          ]
        : phase === 'late'
          ? [
              `closing out open tabs, wiping down the oak rail & stacking rocks glasses at ${placeName}`,
              `running the last rack of glassware & tallying the register drawer at ${placeName}`,
            ]
          : [
              `pouring bourbon neat & sliding heavy rocks glasses across the oak bar at ${placeName}`,
              `pulling cold drafts at the tap tower & trading dry remarks with regulars at ${placeName}`,
              `wiping down the mahogany counter between two orders at ${placeName}`,
            ];
    const thoughts = [
      `Good crowd tonight - need to pull another bottle of rye from the back before eleven.`,
      `Keep the regulars' pours steady and don't let the end of the bar wait.`,
      shapeUndercurrentThought(agent, placeName, seed),
    ];
    return { activity: detPick(acts, seed), thought: detPick(thoughts, seed + 3), mood: 'Lively' };
  }

  if (kind === 'bakery' || /baker|pastry/.test(r)) {
    const acts =
      phase === 'early'
        ? [
            `scoring cold-proofed sourdough loaves & loading the deck oven at ${placeName}`,
            `scaling butter & laminating pastry dough on the floured bench at ${placeName}`,
          ]
        : phase === 'late'
          ? [
              `scraping down the wooden pastry bench & bagging day-old loaves at ${placeName}`,
              `feeding the starter jar & wiping flour off the display glass at ${placeName}`,
            ]
          : [
              `pulling blistered sourdough boules from the hearth oven at ${placeName}`,
              `boxing warm morning buns & sliding parchment bags across the counter at ${placeName}`,
              `restocking cooling racks while the espresso steamer hisses at ${placeName}`,
            ];
    return {
      activity: detPick(acts, seed),
      thought: `Oven spring came up high on the second batch - crust is singing on the rack.`,
      mood: 'Focused',
    };
  }

  if (kind === 'cafe' || /barista|roaster/.test(r)) {
    const acts =
      phase === 'early'
        ? [
            `dialing in the burr grinder & purging the espresso groupheads at ${placeName}`,
            `setting out ceramic mugs & chalking today's single-origin roast at ${placeName}`,
          ]
        : phase === 'late'
          ? [
              `backflushing the espresso machine & wiping steam wands clean at ${placeName}`,
              `counting down the tip jar & stacking café chairs by the window at ${placeName}`,
            ]
          : [
              `pulling double espresso shots & steaming velvet microfoam at ${placeName}`,
              `calling out cortado orders & wiping the counter between rushes at ${placeName}`,
              `pouring a clean rosetta while half-listening to counter gossip at ${placeName}`,
            ];
    return {
      activity: detPick(acts, seed),
      thought: `Dialed the shot right onto 28 seconds - line to the door and nobody's waiting long.`,
      mood: 'Caffeinated',
    };
  }

  if (kind === 'restaurant') {
    const isKitchen = /chef|cook/.test(r);
    const acts = isKitchen
      ? phase === 'early'
        ? [
            `breaking down mirepoix & simmering stock pots on the back burners at ${placeName}`,
            `sharpening chef knives & setting stainless prep pans along the line at ${placeName}`,
          ]
        : phase === 'late'
          ? [
              `scrubbing down the flattop grill & wrapping prep labels for tomorrow at ${placeName}`,
              `cooling down sauce reductions & checking walk-in cooler shelves at ${placeName}`,
            ]
          : [
              `plating hot entrées under the heat lamps at the pass inside ${placeName}`,
              `reading hanging rail tickets & finishing pan sauces on the burner at ${placeName}`,
              `wiping plate rims & calling table pickups across the pass at ${placeName}`,
            ]
      : phase === 'early'
        ? [
            `folding linen napkins & penciling tonight's reservations at the host stand at ${placeName}`,
            `polishing wine glasses & lighting table candles before the rush at ${placeName}`,
          ]
        : phase === 'late'
          ? [
              `printing final checks & resetting corner booths for morning at ${placeName}`,
              `clearing dessert plates & cashing out server slips at ${placeName}`,
            ]
          : [
              `checking on candlelit tables & pouring house red at ${placeName}`,
              `carrying three hot plates from the kitchen pass to booth four at ${placeName}`,
              `updating wait times at the host stand while greeting regulars at ${placeName}`,
            ];
    return {
      activity: detPick(acts, seed),
      thought: isKitchen
        ? `Six tickets on the rail - keep the pass hot and table four moving together.`
        : `Booth three has been nursing coffee twenty minutes; drop the check without rushing them.`,
      mood: 'Focused',
    };
  }

  if (kind === 'health' || /pharmacist|nurse|doctor|clinic/.test(r)) {
    const acts =
      phase === 'early'
        ? [
            `unlocking the prescription cabinet & reconciling overnight refill faxes at ${placeName}`,
            `calibrating the pill tray & organizing morning patient charts at ${placeName}`,
          ]
        : phase === 'late'
          ? [
              `filing signed pickup slips & locking controlled inventory at ${placeName}`,
              `calling one last patient back about a dosage question before closing ${placeName}`,
            ]
          : [
              `verifying prescription interactions & counting amber vials at ${placeName}`,
              `walking a neighbor through dosage timing across the pharmacy counter at ${placeName}`,
              `checking shelf stock & logging wholesaler orders at ${placeName}`,
            ];
    return {
      activity: detPick(acts, seed),
      thought: `Read the label twice before stapling the bag - insurances have been slow all afternoon.`,
      mood: 'Focused',
    };
  }

  if (kind === 'office') {
    const isReception = /front desk|reception|coordinator|clerk|assistant|lead/.test(r);
    const acts = isReception
      ? phase === 'early'
        ? [
            `opening the front desk ledger, sorting morning mail & greeting early arrivals at ${placeName}`,
            `confirming morning appointments & brewing the reception pot at ${placeName}`,
          ]
        : phase === 'late'
          ? [
              `logging outgoing courier envelopes & tidying the front desk calendar at ${placeName}`,
              `forwarding the desk phone line & checking tomorrow's appointment sheet at ${placeName}`,
            ]
          : [
              `greeting visitors at the front desk & coordinating afternoon schedules at ${placeName}`,
              `answering calls at reception & routing signed paperwork across ${placeName}`,
            ]
      : phase === 'early'
        ? [
            `opening dual monitors & redlining morning case files with black coffee at ${placeName}`,
            `mapping out project deadlines on the glass board at ${placeName}`,
          ]
        : phase === 'late'
          ? [
              `saving markups, filing manila folders & clearing the desk inbox at ${placeName}`,
              `sending one last status note before shutting the laptop lid at ${placeName}`,
            ]
          : [
              `typing through client files across two screens with a legal pad beside the keyboard at ${placeName}`,
              `pulling archived folders from the credenza & returning calls at ${placeName}`,
              `cross-checking spreadsheet totals line by line at ${placeName}`,
            ];
    const hasWatercolor = /watercolor|paint|sketch/i.test(agent.bio ?? '');
    return {
      activity: detPick(acts, seed),
      thought: hasWatercolor
        ? `Keeping the front desk humming so I can catch the late light for skyline watercolors after work.`
        : shapeUndercurrentThought(agent, placeName, seed),
      mood: 'Focused',
    };
  }

  if (kind === 'library' || kind === 'bookstore') {
    const acts =
      phase === 'early'
        ? [
            `emptying the overnight book drop & sorting returned hardcovers onto the brass cart at ${placeName}`,
            `unpacking fresh publisher cartons & hand-writing staff-pick cards at ${placeName}`,
          ]
        : phase === 'late'
          ? [
              `straightening oak reading tables & shelving stray volumes left near the armchairs at ${placeName}`,
              `reconciling special-order slips at the front desk before closing ${placeName}`,
            ]
          : [
              `shelving hardcovers along the quiet stacks & tracking down a local-history volume at ${placeName}`,
              `looking up an out-of-print paperback at the counter for a regular at ${placeName}`,
            ];
    return {
      activity: detPick(acts, seed),
      thought: `Three people asked for the same regional history title this week - ordering two extra copies.`,
      mood: 'Content',
    };
  }

  if (kind === 'museum' || kind === 'culture') {
    const acts =
      phase === 'early'
        ? [
            `switching on gallery track lights & checking humidity gauges in the main room at ${placeName}`,
            `setting fresh exhibition pamphlets neatly along the lobby desk at ${placeName}`,
          ]
        : phase === 'late'
          ? [
              `walking a quiet final perimeter through the rooms & signing the closing log at ${placeName}`,
              `dimming the display cases & locking the courtyard doors at ${placeName}`,
            ]
          : [
              `walking the gallery floor & answering a visitor's question about a local painter at ${placeName}`,
              `checking frame alignments & updating the attendance clicker at ${placeName}`,
            ];
    return {
      activity: detPick(acts, seed),
      thought: `Afternoon light hits the north wall differently every hour in here.`,
      mood: 'Inspired',
    };
  }

  if (kind === 'gym') {
    const acts =
      phase === 'early'
        ? [
            `racking stray bumper plates & chalking today's circuit on the board at ${placeName}`,
            `setting out foam rollers & testing rowers before the morning class at ${placeName}`,
          ]
        : phase === 'late'
          ? [
              `wiping down benches, rolling up mats & restocking clean towels at ${placeName}`,
              `logging membership check-ins & resetting kettlebells by weight at ${placeName}`,
            ]
          : [
              `spotting barbell sets by the squat rack & cueing posture at ${placeName}`,
              `leading a mobility stretch block on the turf lane at ${placeName}`,
            ];
    return { activity: detPick(acts, seed), thought: `Slow down the eccentric - nobody pulls a hamstring on my floor.`, mood: 'Energized' };
  }

  if (kind === 'school') {
    const acts =
      phase === 'early'
        ? [
            `chalking today's diagram on the green board & stacking handouts on row one at ${placeName}`,
            `propping the classroom door & greeting early students in the corridor at ${placeName}`,
          ]
        : phase === 'late'
          ? [
              `marking quiz margins in red ink & erasing the side chalkboard at ${placeName}`,
              `packing graded notebooks into a canvas tote after the last bell at ${placeName}`,
            ]
          : [
              `walking between scuffed desks working through a problem step by step at ${placeName}`,
              `coaching a small group around the front table at ${placeName}`,
            ];
    return { activity: detPick(acts, seed), thought: `Back row stayed with the problem today once we drew it out.`, mood: 'Inspired' };
  }

  if (kind === 'church') {
    const acts =
      phase === 'early'
        ? [
            `unlocking the heavy sanctuary doors & setting folded bulletins on the narthex table at ${placeName}`,
            `straightening hymnals along the walnut pews at ${placeName}`,
          ]
        : phase === 'late'
          ? [
              `stacking folding chairs in the fellowship hall & rinsing the coffee urn at ${placeName}`,
              `turning down the chancel lamps & checking the side chapel latch at ${placeName}`,
            ]
          : [
              `reviewing handwritten notes at the oak pulpit & speaking with neighbors in the aisle at ${placeName}`,
              `checking the Wednesday volunteer roster on the hall clipboard at ${placeName}`,
            ];
    return { activity: detPick(acts, seed), thought: `Old floorboards creak in the exact same spot by row three.`, mood: 'Peaceful' };
  }

  if (kind === 'hotel') {
    const acts =
      phase === 'early'
        ? [
            `reviewing morning departures & setting fresh lobby coffee out at ${placeName}`,
            `coordinating room turnovers with housekeeping at the front desk of ${placeName}`,
          ]
        : phase === 'late'
          ? [
              `auditing night folios & handing keycards to a late highway arrival at ${placeName}`,
              `dimming the lobby sconces & straightening armchairs across ${placeName}`,
            ]
          : [
              `checking guests in at the mahogany desk & circling local dinner spots on a paper map at ${placeName}`,
              `tagging weekender bags on the brass bell cart inside ${placeName}`,
            ];
    return { activity: detPick(acts, seed), thought: `Room 204 asked for an extra blanket and quiet street-side windows.`, mood: 'Warm' };
  }

  if (kind === 'community') {
    const acts =
      phase === 'early'
        ? [
            `unlocking the main room, unfolding tables & starting the big stainless coffee percolator at ${placeName}`,
            `pinning updated town notices onto the cork board at ${placeName}`,
          ]
        : phase === 'late'
          ? [
              `stacking metal chairs against the wall & bagging paper cups at ${placeName}`,
              `collecting sign-in clipboards & flicking off the corridor lights at ${placeName}`,
            ]
          : [
              `welcoming neighbors at the sign-in table & answering three questions at once at ${placeName}`,
              `sorting supply boxes & keeping the meeting agenda moving at ${placeName}`,
            ];
    return { activity: detPick(acts, seed), thought: `Two volunteers swapped shifts again, so I brought the extra key ring.`, mood: 'Warm' };
  }

  if (kind === 'market' || kind === 'grocery' || kind === 'shop') {
    const acts =
      kind === 'shop'
        ? phase === 'early'
          ? [
              `flipping the door sign to OPEN, counting the till & steaming front-rack goods at ${placeName}`,
              `unpacking brown-paper vendor boxes behind the counter at ${placeName}`,
            ]
          : phase === 'late'
            ? [
                `recounting the cash drawer twice & sweeping by the front mat at ${placeName}`,
                `pulling the display rack inside & squaring tomorrow's order ledger at ${placeName}`,
              ]
            : [
                `helping a customer compare sizes & ringing up an order at ${placeName}`,
                `restocking wooden shelves & pricing new stock by hand at ${placeName}`,
              ]
        : phase === 'early'
          ? [
              `culling bruised greens & stacking crisp local produce crates out front at ${placeName}`,
              `rolling loaded pallets down aisle two before the morning rush at ${placeName}`,
            ]
          : phase === 'late'
            ? [
                `misting the leafy greens case & Facing canned goods down the center aisle at ${placeName}`,
                `closing down register two & tallying vendor receipts at ${placeName}`,
              ]
            : [
                `weighing heirloom tomatoes on the hanging scale & bagging orders at ${placeName}`,
                `restocking dairy shelves & pointing a neighbor toward the local honey jar at ${placeName}`,
              ];
    return { activity: detPick(acts, seed), thought: `Delivery truck ran ten minutes late, but the crates came off cold and clean.`, mood: 'Busy' };
  }

  return {
    activity:
      phase === 'early'
        ? `opening up for the shift & checking the day's list as ${agent.role.split(' at ')[0]} at ${placeName}`
        : phase === 'late'
          ? `wrapping up final tasks & squaring away the workspace at ${placeName}`
          : `working through the heart of the shift as ${agent.role.split(' at ')[0]} at ${placeName}`,
    thought: shapeUndercurrentThought(agent, placeName, seed),
    mood: 'Focused',
  };
}

/**
 * Patron micro-activity & inner thought across ALL 20+ venue kinds and 3 stop phases
 * (`early` arrival -> `mid` core visit -> `late` wrap-up). Zero generic "spending time at" fallbacks.
 */
function patronVenueActivity(
  agent: RoutineAgentInput,
  placeName: string,
  kind: string,
  m: number,
  slot: number,
  phase: StopPhase,
  hobby: ReturnType<typeof backstoryHobbyProfile>,
  rawStopAct: string | undefined,
  weather?: { tempF: number; condition: string; isRaining: boolean } | null,
): { energy: number; hunger: number; social: number; focus: number; mood: string; activity: string; thought: string } {
  const seed = agent.idx * 29 + slot * 13 + (phase === 'early' ? 1 : phase === 'mid' ? 2 : 3);
  const shape = shapeFor(agent.idx);
  const isPerfHall = isPerformanceHallName(placeName, kind);

  // Preserve genuinely specific custom stop activities (while filtering out generic seeds)
  const cleanCustom = rawStopAct ? sanitizeMealTimeText(rawStopAct, m) : undefined;
  const hasSpecificCustom =
    Boolean(cleanCustom) &&
    !/^(grabbing (?:(?:morning|afternoon|evening|late-night) )?coffee|having coffee|getting coffee|spending time.*|out at a show|at .*|visiting .*|running errands|taking a walk|getting dinner|eating dinner|eating breakfast|eating a late-night bite|having a drink)$/i.test(
      (cleanCustom ?? '').trim(),
    );

  // 1. Live Concert / Comedy / Stage Hall Patron (`The Orange Peel`, `The Comedy Zone`, etc.)
  if (isPerfHall) {
    const acts =
      phase === 'early'
        ? [
            `getting a wristband at the door & claiming a spot with a clear view of the stage at ${placeName}`,
            `checking the hand-written set times by the merch table & grabbing a cold drink at ${placeName}`,
          ]
        : phase === 'late'
          ? [
              `staying near the front rail through the encore & glancing over vinyl at the merch table in ${placeName}`,
              `lingering on the main floor talking through the best song of the set as house lights rise at ${placeName}`,
            ]
          : [
              `nodding along to the live band in front of the stage with a cold drink in hand at ${placeName}`,
              `watching the guitarist & drummer lock into the groove under the stage lights at ${placeName}`,
              `leaning in to trade a grin with the crowd between songs right in front of the stage at ${placeName}`,
            ];
    return {
      energy: 76,
      hunger: 70,
      social: 90,
      focus: 68,
      mood: 'Lively',
      activity: detPick(acts, seed),
      thought: `Whole floor felt that kick drum come in - glad I didn't stay on the couch tonight.`,
    };
  }

  // 2. Cafe & Bakery
  if (kind === 'cafe' || kind === 'bakery') {
    const hasWatercolor = /watercolor|paint/i.test(agent.bio ?? '');
    const hasSketch = /sketch|journal|poet|write/i.test(agent.bio ?? '');
    const acts = hasWatercolor
      ? phase === 'early'
        ? [`ordering a cortado & laying out watercolor brushes by the window at ${placeName}`]
        : phase === 'late'
          ? [`letting a skyline watercolor wash dry beside an empty espresso cup at ${placeName}`]
          : [`painting skyline watercolors over a cortado at ${placeName}`]
      : hasSketch || hobby === 'creative'
        ? phase === 'early'
          ? [`waiting at the counter for an espresso with a worn notebook tucked under one arm at ${placeName}`]
          : phase === 'late'
            ? [`capping a fountain pen & finishing the last sip of coffee at ${placeName}`]
            : [`sketching in a worn notebook beside a steaming mug at ${placeName}`]
        : kind === 'bakery'
          ? phase === 'early'
            ? [`studying the warm pastry case & ordering drip coffee at ${placeName}`]
            : phase === 'late'
              ? [`tucking a paper-bagged sourdough loaf under one arm before heading out of ${placeName}`]
              : [`tearing into a flaky morning pastry at a corner table inside ${placeName}`]
          : phase === 'early'
            ? [`glancing up at the slate menu & ordering a pour-over at the counter of ${placeName}`]
            : phase === 'late'
              ? [`draining the last cold sip of coffee & checking messages by the window at ${placeName}`]
              : hobby === 'bookish'
                ? [`reading two chapters with a ceramic mug beside the elbow at ${placeName}`]
                : [`sitting by the front glass with hot coffee watching ${placeName}'s sidewalk pass by`];
    return {
      energy: 84,
      hunger: 82,
      social: 74,
      focus: 76,
      mood: hobby === 'creative' ? 'Inspired' : 'Caffeinated',
      activity: hasSpecificCustom && phase === 'mid' ? cleanCustom! : detPick(acts, seed),
      thought: hasWatercolor
        ? `Window table at ${placeName} has the exact light for this skyline wash.`
        : shape.id === 'carrying_a_number'
          ? `Ordered the small drip without looking at the pastry case twice.`
          : `Warm mug in both hands - half the neighborhood eventually walks past this window.`,
    };
  }

  // 3. Restaurant
  if (kind === 'restaurant') {
    const mealWord = m < 630 ? 'breakfast' : m < 960 ? 'lunch' : m < 1260 ? 'dinner' : 'a late-night supper';
    const acts =
      phase === 'early'
        ? [`sliding into a booth & scanning the specials board for ${mealWord} at ${placeName}`]
        : phase === 'late'
          ? [`splitting the check & finishing water glasses after ${mealWord} at ${placeName}`]
          : [`sitting down for ${mealWord} & passing plates across the table at ${placeName}`];
    return {
      energy: 72,
      hunger: 90,
      social: 78,
      focus: 58,
      mood: 'Satisfied',
      activity: hasSpecificCustom && phase === 'mid' ? cleanCustom! : detPick(acts, seed),
      thought: `Good call stopping into ${placeName} - kitchen has everything coming out hot.`,
    };
  }

  // 4. Bar / Taproom / Lounge
  if (kind === 'bar') {
    const acts =
      phase === 'early'
        ? [`claiming a worn barstool & ordering a first pour from the tap list at ${placeName}`]
        : phase === 'late'
          ? [`settling the bar tab & buttoning up by the door before leaving ${placeName}`]
          : [
              `nursing a cold glass at the end of the oak bar & trading local stories at ${placeName}`,
              `leaning over a scarred high-top table in easy conversation inside ${placeName}`,
            ];
    return {
      energy: 65,
      hunger: 74,
      social: 88,
      focus: 48,
      mood: 'Lively',
      activity: hasSpecificCustom && phase === 'mid' ? cleanCustom! : detPick(acts, seed),
      thought: `Low hum in ${placeName} tonight - nobody in a rush to look at their watch.`,
    };
  }

  // 5. Library & Bookstore
  if (kind === 'library' || kind === 'bookstore') {
    const acts =
      kind === 'bookstore'
        ? phase === 'early'
          ? [`browsing the hand-lettered staff-picks table just inside ${placeName}`]
          : phase === 'late'
            ? [`asking at the register about a paperback order & pocketing a bookmark at ${placeName}`]
            : [`crouched by the lower shelves reading back-cover blurbs at ${placeName}`]
        : phase === 'early'
          ? [`scanning the new-arrivals cart & local-history shelves inside ${placeName}`]
          : phase === 'late'
            ? [`stacking notes together & checking return dates at the circulation desk of ${placeName}`]
            : [`spread out at a quiet oak reading table with two open volumes at ${placeName}`];
    return {
      energy: 70,
      hunger: 66,
      social: 52,
      focus: 86,
      mood: 'Focused',
      activity: detPick(acts, seed),
      thought: `Quiet enough in ${placeName} to hear pages turn two tables over.`,
    };
  }

  // 6. Art Museum / Historic Gallery
  if (kind === 'museum' || kind === 'culture') {
    const acts =
      phase === 'early'
        ? [`picking up a folded floor map at the front desk & entering the first gallery at ${placeName}`]
        : phase === 'late'
          ? [`pausing by the lobby display case for one last look before stepping out of ${placeName}`]
          : [
              `stepping back from a framed canvas to read the wall placard at ${placeName}`,
              `walking slowly through the quiet exhibition room with hands clasped behind the back at ${placeName}`,
            ];
    return {
      energy: 71,
      hunger: 64,
      social: 60,
      focus: 80,
      mood: 'Inspired',
      activity: detPick(acts, seed),
      thought: `Always notice a detail in the corner of the frame you missed the first time through ${placeName}.`,
    };
  }

  // 7. Gym & Fitness Studio
  if (kind === 'gym') {
    const acts =
      phase === 'early'
        ? [`lacing training shoes & loosening up shoulders on the stretch mat at ${placeName}`]
        : phase === 'late'
          ? [`wiping down the bench with a towel & refilling a water bottle at ${placeName}`]
          : [
              `working through steady barbell & dumbbell sets by the rack at ${placeName}`,
              `logging brisk incline intervals on the window treadmill at ${placeName}`,
            ];
    return {
      energy: 78,
      hunger: 54,
      social: 62,
      focus: 82,
      mood: 'Energized',
      activity: detPick(acts, seed),
      thought: `Left shoulder clicks on the warm-up set and settles right down by set three.`,
    };
  }

  // 8. Park & Waterfront / Trail
  if (kind === 'park') {
    const acts =
      phase === 'early'
        ? [`turning onto the shaded gravel loop with hands in coat pockets at ${placeName}`]
        : phase === 'late'
          ? [`cutting back across the lawn toward the street gate at ${placeName}`]
          : hobby === 'fitness'
            ? [`keeping an easy jogging cadence along the outer path at ${placeName}`]
            : [`sitting on a weathered wooden bench watching dogs & tree shadows across ${placeName}`];
    return {
      energy: 77,
      hunger: 60,
      social: 62,
      focus: 70,
      mood: weather?.isRaining ? 'Brisk' : 'Peaceful',
      activity: hasSpecificCustom && phase === 'mid' ? cleanCustom! : detPick(acts, seed),
      thought: weather?.isRaining
        ? `Rain's coming down steady across ${placeName} - cutting the loop short.`
        : `Ten quiet minutes at ${placeName} clears the head faster than another cup of coffee.`,
    };
  }

  // 9. Grocery, Farmers Market & Local Shop
  if (kind === 'grocery' || kind === 'market' || kind === 'shop') {
    const acts =
      kind === 'grocery'
        ? phase === 'early'
          ? [`grabbing a wire basket by the entrance & checking a folded paper list at ${placeName}`]
          : phase === 'late'
            ? [`loading milk, bread & produce onto the checkout belt at ${placeName}`]
            : [`comparing unit labels twice in aisle four before dropping a jar in the basket at ${placeName}`]
        : kind === 'market'
          ? phase === 'early'
            ? [`walking the stalls with a canvas tote & checking chalked farm prices at ${placeName}`]
            : phase === 'late'
              ? [`counting small bills at the corner stand & tucking greens into a tote at ${placeName}`]
              : [`testing ripe tomatoes & chatting briefly with a grower at ${placeName}`]
          : phase === 'early'
            ? [`stepping inside ${placeName} as the door bell chimes & scanning the front counter`]
            : phase === 'late'
              ? [`pocketing a paper receipt & thanking the clerk on the way out of ${placeName}`]
              : [`turning over a price tag & inspecting shelves along the middle aisle at ${placeName}`];
    return {
      energy: 70,
      hunger: 66,
      social: 64,
      focus: 72,
      mood: 'Observant',
      activity: detPick(acts, seed),
      thought:
        shape.id === 'carrying_a_number'
          ? `Came into ${placeName} for three things and keeping it to three.`
          : `Always run into somebody you haven't seen all month in the middle aisle at ${placeName}.`,
    };
  }

  // 10. Health / Pharmacy / Clinic
  if (kind === 'health') {
    const acts =
      phase === 'early'
        ? [`signing the clipboard at the sliding window & checking an appointment card at ${placeName}`]
        : phase === 'late'
          ? [`tucking a stapled white pharmacy bag into a coat pocket at ${placeName}`]
          : [`thumbing through an old magazine in the waiting chair while listening for their name at ${placeName}`];
    return {
      energy: 64,
      hunger: 62,
      social: 50,
      focus: 68,
      mood: 'Calm',
      activity: detPick(acts, seed),
      thought: `Glad I swung by ${placeName} before the five-o'clock refill line backed up.`,
    };
  }

  // 11. Church / Sanctuary
  if (kind === 'church') {
    const acts =
      phase === 'early'
        ? [`stepping quietly into the back aisle & picking up a folded program at ${placeName}`]
        : phase === 'late'
          ? [`lingering on the stone steps in low conversation with neighbors outside ${placeName}`]
          : [`sitting three pews from the back in quiet stillness under the tall windows at ${placeName}`];
    return {
      energy: 70,
      hunger: 65,
      social: 68,
      focus: 74,
      mood: 'Peaceful',
      activity: detPick(acts, seed),
      thought: `Sun through the side glass lays warm stripes right across the walnut pews.`,
    };
  }

  // 12. School / Campus
  if (kind === 'school') {
    const acts =
      phase === 'early'
        ? [`checking room numbers along the brick corridor & shifting a strap bag at ${placeName}`]
        : phase === 'late'
          ? [`zipping folders into a backpack & heading down the hall steps at ${placeName}`]
          : [`jotting margin notes in a spiral binder during a session at ${placeName}`];
    return {
      energy: 72,
      hunger: 60,
      social: 66,
      focus: 82,
      mood: 'Focused',
      activity: detPick(acts, seed),
      thought: `Wrote the dates down on paper so they don't get buried in an email thread.`,
    };
  }

  // 13. Hotel / Inn
  if (kind === 'hotel') {
    const acts =
      phase === 'early'
        ? [`crossing the tiled lobby toward the reception desk at ${placeName}`]
        : phase === 'late'
          ? [`checking phone directions from the lobby armchair before stepping out of ${placeName}`]
          : [`meeting an out-of-town acquaintance over lobby coffee inside ${placeName}`];
    return {
      energy: 71,
      hunger: 68,
      social: 70,
      focus: 66,
      mood: 'Warm',
      activity: detPick(acts, seed),
      thought: `Hotel lobbies always feel half a beat calmer than the street outside.`,
    };
  }

  // 14. Office / Civic Visit
  if (kind === 'office') {
    const acts =
      phase === 'early'
        ? [`checking in at the reception desk with a manila folder at ${placeName}`]
        : phase === 'late'
          ? [`folding a stamped copy into an envelope & wrapping up business at ${placeName}`]
          : [`going over paperwork across the conference table at ${placeName}`];
    return {
      energy: 66,
      hunger: 58,
      social: 64,
      focus: 84,
      mood: 'Focused',
      activity: hasSpecificCustom && phase === 'mid' ? cleanCustom! : detPick(acts, seed),
      thought: `Glad to get this form signed in person instead of trading voicemails all week.`,
    };
  }

  // 15. Community Hall / Civic Center
  if (kind === 'community') {
    const acts =
      phase === 'early'
        ? [`scanning pinned flyers on the corkboard & pouring paper-cup coffee at ${placeName}`]
        : phase === 'late'
          ? [`helping stack two folding chairs & saying prolonged goodbyes by the door of ${placeName}`]
          : [`pulled up at the long folding table trading neighborhood updates at ${placeName}`];
    return {
      energy: 72,
      hunger: 66,
      social: 80,
      focus: 68,
      mood: 'Warm',
      activity: detPick(acts, seed),
      thought: `Same six people keep half the events in this town running.`,
    };
  }

  // 16. Landmark / Attraction / Overlook / Pier
  const attractionActs =
    phase === 'early'
      ? [`walking up to the overlook rail & taking in the wide view at ${placeName}`]
      : phase === 'late'
        ? [`pocketing the phone after snapping one photo & heading back from ${placeName}`]
        : [`leaning forearms on the railing watching light shift across ${placeName}`];
  return {
    energy: 75,
    hunger: 64,
    social: 66,
    focus: 72,
    mood: 'Observant',
    activity: hasSpecificCustom && phase === 'mid' ? cleanCustom! : detPick(attractionActs, seed),
    thought: shapeUndercurrentThought(agent, placeName, seed),
  };
}

/**
 * Context-aware baseline life vitals + backstory-, life-shape- & time-driven activity/thought.
 * Ensures every one of the 1,620 channels behaves like a real human around the clock.
 */
export function baselineVitals(
  agent: RoutineAgentInput,
  status: AgentStatus,
  minute: number,
  weather?: { tempF: number; condition: string; isRaining: boolean } | null,
): LiveVitals {
  const m = ((minute % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  const slot = Math.floor(m / 15); // Rotates micro-activities smoothly every 15 town minutes!
  const h = Math.sin((agent.idx + 1) * 19.31 + Math.floor(m / 30) * 3.17) * 43758.5453;
  const jitter = (h - Math.floor(h) - 0.5) * 10;
  const hobby = backstoryHobbyProfile(agent);
  const shape = shapeFor(agent.idx);
  const seed = agent.idx * 23 + slot * 7;

  let energy = 74;
  let hunger = 72;
  let social = 62;
  let focus = 68;
  let mood = 'Content';
  let activity = 'taking in the neighborhood';
  let thought = shapeUndercurrentThought(agent, agent.homeName.split('·')[0].trim(), seed);

  if (status.state === 'home') {
    const phase = computeHomePhase(agent, m, { since: status.since, until: status.until });
    const hasDog = /mutt|dog|pup/i.test(agent.householdNote ?? '');
    const hasHerbs = /herb|porch|plant/i.test(agent.householdNote ?? '');

    if (phase === 'night_awake') {
      const nd = nightActivityFor(agent.idx, m);
      energy = 38 + jitter * 0.4;
      hunger = 54;
      social = 36;
      focus = 58;
      mood = 'Quiet';
      activity = nd ? nd.activity : 'the kitchen light on, phone face-down on the table';
      thought = nd
        ? `${nd.cause.charAt(0).toUpperCase() + nd.cause.slice(1)} - house is dead quiet outside.`
        : `House is completely still at this hour.`;
    } else if (phase === 'deep_sleep') {
      const sleptFrac = m < 540 ? Math.min(1, (m + 90) / 480) : 0.25;
      energy = Math.min(98, 48 + sleptFrac * 48);
      hunger = 58 - sleptFrac * 18;
      social = 44;
      focus = 18;
      mood = 'Asleep';
      activity = detPick(
        [
          'fast asleep with the bedroom curtains drawn',
          'sleeping deeply with the nightstand lamp off',
          'asleep on their side with the alarm set on the dresser',
        ],
        agent.idx + 1,
      );
      thought = 'Quiet night on the block - alarm is set for morning.';
    } else if (phase === 'wake_up') {
      energy = 68 + jitter * 0.5;
      hunger = 38;
      social = 42;
      focus = 48;
      mood = 'Waking Up';
      activity = detPick(
        [
          'sitting on the edge of the bed & opening the curtains',
          'running hot water at the sink & getting dressed at the dresser',
          'putting the kettle on before checking the street through the blinds',
        ],
        seed,
      );
      thought = `Five quiet minutes before stepping out from ${agent.homeName.split('·')[0].trim()}.`;
    } else if (phase === 'morning_prep') {
      energy = 78 + jitter * 0.5;
      hunger = 76;
      social = 52;
      focus = 66;
      mood = 'Fresh';
      const morningActs = [
        hasHerbs ? 'watering the porch herbs while the coffee drips' : 'pouring black coffee & buttering toast at the counter',
        hasDog ? 'clipping the dog lead by the door & pouring morning coffee' : 'making eggs & checking keys on the entry dish',
        hobby === 'fitness'
          ? 'loosening stiff shoulders on the living-room rug before heading out'
          : 'packing today’s bag & checking the sky from the kitchen window',
      ];
      activity = detPick(morningActs, seed);
      thought = weather?.isRaining
        ? `Rain outside (${Math.round(weather.tempF)}°F) - grabbing the jacket with the working zipper.`
        : `First cup hits right before heading out into ${agent.homeName.split('·')[1]?.trim() ?? 'town'}.`;
    } else if (phase === 'day_home') {
      energy = 74 + jitter * 0.6;
      hunger = 68;
      social = 54;
      focus = 70;
      mood = hobby === 'creative' ? 'Inspired' : 'Relaxed';
      const dayByHobby: Record<typeof hobby, string[]> = {
        plants: ['pruning windowsill herbs & wiping potting soil off the counter', 'checking porch planters & sorting mail at the table'],
        creative: ['working on rough sketches in a spiral notebook by the window', 'tinkering with a half-built project on the worktable'],
        bookish: ['reading with a pencil in hand in the living-room armchair', 'sorting stacked papers & jotting margin notes at the table'],
        fitness: ['rolling out calves on the rug & refilling a tall water glass', 'putting together a quick lunch at the kitchen counter'],
        culinary: ['simmering a pot of stock on the back burner & tasting salt', 'sharpening the good kitchen knife & wiping spice jars'],
        social: ['returning two missed calls while pacing by the front window', 'straightening the living room & putting iced tea in the fridge'],
      };
      activity = detPick(dayByHobby[hobby], seed);
      thought = `Still have ${shape.unfinished} sitting right where I left it Tuesday.`;
    } else if (phase === 'evening_dinner') {
      energy = 58 + jitter * 0.5;
      hunger = 82;
      social = 56;
      focus = 55;
      mood = 'Cozy';
      const dinnerActs = [
        hobby === 'culinary'
          ? 'searing supper in a cast-iron skillet with the kitchen fan humming'
          : 'heating up supper on the stove & setting one plate on the table',
        'eating dinner at the table with shoes kicked off by the door',
        'rinsing skillet & plates in hot suds at the kitchen sink',
        hasDog ? 'filling the dog bowl & warming leftovers on the stove' : 'unpacking today’s bag on the counter while supper simmers',
      ];
      activity = detPick(dinnerActs, seed);
      thought = `Back on ${agent.homeName.split('·')[0].trim()} with the boots off and the porch light on.`;
    } else if (phase === 'night_unwind') {
      energy = 46 + jitter * 0.5;
      hunger = 76;
      social = 52;
      focus = 60;
      mood = 'Unwinding';
      const unwindByHobby: Record<typeof hobby, string[]> = {
        plants: ['checking porch pots in the cool air & steeping herbal tea', 'flipping through a seed catalog under the table lamp'],
        creative: ['adding three quiet lines to a notebook under the warm lamp', 'working twenty minutes on the unfinished piece on the desk'],
        bookish: ['reading a paperback chapter in the armchair until the eyes slow down', 'marking a page & checking tomorrow’s start time'],
        fitness: ['stretching tight hamstrings on the rug with the radio low', 'drinking cold water at the counter & laying out morning gear'],
        culinary: ['measuring tomorrow’s coffee grounds into the filter basket', 'wiping the stove top & sipping tea by the window'],
        social: ['answering a late text from the sofa with the lamp turned low', 'listening to the street quiet down with a glass of water'],
      };
      activity = detPick(unwindByHobby[hobby], seed);
      thought = shapeUndercurrentThought(agent, agent.homeName.split('·')[0].trim(), seed);
    } else if (phase === 'bedtime_prep') {
      energy = 32 + jitter * 0.4;
      hunger = 72;
      social = 44;
      focus = 40;
      mood = 'Sleepy';
      activity = detPick(
        [
          'brushing teeth & splashing warm water at the sink',
          'changing into sleepwear & hanging tomorrow’s shirt on the chair',
          'turning the deadbolt, clicking off the kitchen light & plugging in the phone',
        ],
        seed,
      );
      thought = `Front lock is turned - early enough if I put the phone down now.`;
    } else {
      energy = 26 + jitter * 0.4;
      hunger = 70;
      social = 40;
      focus = 36;
      mood = 'Drowsy';
      activity = detPick(
        [
          'reading two pages propped against the headboard under the bedside lamp',
          'double-checking tomorrow’s alarm & pulling up the blanket',
          'staring half-asleep at the same paragraph under the dim lamp',
        ],
        seed,
      );
      thought = `Two more pages and the bedside switch goes off.`;
    }
  } else if (status.state === 'walking') {
    const mins = Math.max(1, Math.round(status.etaMinutes));
    const goingHome = status.toPlaceId === 'home' || status.toName === agent.homeName;
    const periodTag =
      m < 540
        ? 'in the crisp morning air'
        : m < 960
          ? 'along the sidewalk'
          : m < 1230
            ? 'under the evening streetlights'
            : 'down the quiet late-night block';
    energy = 68 + jitter;
    hunger = 60 + jitter;
    social = 56;
    focus = 64;
    mood = weather?.isRaining ? 'Brisk' : 'Observant';
    activity = goingHome
      ? `walking home toward ${status.toName.split('·')[0].trim()} ${periodTag}`
      : `walking from ${status.fromName.split('·')[0].trim()} toward ${status.toName} ${periodTag}`;
    thought = weather?.isRaining
      ? `Wore the wrong jacket for ${Math.round(weather.tempF)}°F and rain - about ${mins} ${mins === 1 ? 'minute' : 'minutes'} out from ${status.toName}.`
      : `About ${mins} ${mins === 1 ? 'minute' : 'minutes'} out from ${status.toName}.`;
  } else {
    const k = status.kind;
    const stopPhase = computeStopPhase(m, status.since, status.until);
    const working = isWorkingAtVenue(agent, status.placeName, k, status.activity);
    const rawStopAct =
      !working &&
      status.activity &&
      /working shift|working the busy shift|prepping the counter|closing out tabs|pulling espresso|stocking pastries|wiping down the|on shift/i.test(
        status.activity,
      )
        ? undefined
        : status.activity;

    if (working) {
      const work = workplaceShiftActivity(agent, status.placeName, k, slot, stopPhase, m);
      energy = (stopPhase === 'late' ? 58 : 70) + jitter * 0.6;
      hunger = stopPhase === 'late' ? 54 : 64;
      social = k === 'bar' || k === 'cafe' || k === 'restaurant' || k === 'hotel' || isPerformanceHallName(status.placeName, k) ? 84 : 66;
      focus = 88;
      mood = work.mood;
      activity = work.activity;
      thought = work.thought;
    } else {
      const pv = patronVenueActivity(agent, status.placeName, k, m, slot, stopPhase, hobby, rawStopAct, weather);
      energy = pv.energy + jitter * 0.5;
      hunger = pv.hunger;
      social = pv.social;
      focus = pv.focus;
      mood = pv.mood;
      activity = pv.activity;
      thought = pv.thought;
    }
  }

  const clamp100 = (n: number) => Math.max(8, Math.min(99, Math.round(n)));
  const moodScore = clamp100((energy + hunger + social) / 3);
  return {
    energy: clamp100(energy),
    hunger: clamp100(hunger),
    social: clamp100(social),
    focus: clamp100(focus),
    mood,
    moodScore,
    activity,
    thought,
  };
}

/**
 * Merge live LLM residentState with real-time schedule vitals, rejecting stale sleep states,
 * stale wrong-venue activities (e.g. pharmacy work text while home at night), and time mismatches.
 */
export function effectiveVitals(
  agent: RoutineAgentInput,
  status: AgentStatus,
  minute: number,
  weather?: { tempF: number; condition: string; isRaining: boolean } | null,
  stateDoc?: {
    energy?: number;
    hunger?: number;
    social?: number;
    focus?: number;
    mood?: string;
    moodScore?: number;
    currentActivity?: string;
    currentThought?: string;
    lastPlaceName?: string;
    lastThoughtAt?: number;
  } | null,
  nowMs = Date.now(),
): LiveVitals {
  const base = baselineVitals(agent, status, minute, weather);
  if (!stateDoc) return base;
  const fresh = (stateDoc.lastThoughtAt ?? 0) > 0 && nowMs - (stateDoc.lastThoughtAt ?? 0) < 2_400_000;
  const stateMood = (stateDoc.mood ?? '').trim();
  const stateAct = (stateDoc.currentActivity ?? '').trim();
  const statePlace = (stateDoc.lastPlaceName ?? '').trim().toLowerCase();

  const staleSleep = status.state !== 'home' && stateMood.toLowerCase() === 'asleep';
  if (!fresh || staleSleep) return base;

  if (statePlace) {
    if (status.state === 'home') {
      const homeKey = agent.homeName.trim().toLowerCase();
      const homeStreet = homeKey.split('·')[0].trim();
      if (statePlace !== homeKey && !statePlace.includes(homeStreet) && !homeKey.includes(statePlace)) {
        return base;
      }
    } else if (status.state === 'at') {
      const curPlace = status.placeName.trim().toLowerCase();
      if (statePlace !== curPlace && !statePlace.includes(curPlace) && !curPlace.includes(statePlace)) {
        return base;
      }
    } else if (status.state === 'walking') {
      if (!statePlace.includes('walking')) return base;
    }
  }

  if (status.state === 'at') {
    const actLow = stateAct.toLowerCase();
    if (
      /walking in the park|walking toward|walking from|heading to|strolling down|on the sidewalk|crosswalk|commuting|on my way to/.test(
        actLow,
      ) &&
      status.kind !== 'park'
    ) {
      return base;
    }
    // Reject art-gallery hallucinations inside live concert/comedy halls
    if (isPerformanceHallName(status.placeName, status.kind) && /bronze knot|sculpture|exhibit condition|gallery wall/i.test(actLow)) {
      return base;
    }
  }

  if (status.state === 'home') {
    const actLow = stateAct.toLowerCase();
    if (
      /pharmacy counter|pill bottle|ringing up|customer|behind the bar|espresso machine|order ticket|squat rack|reception desk|pulpit|chalkboard|sidewalk|crosswalk|walking toward|strolling|heading to|commuting|on the street/.test(
        actLow,
      )
    ) {
      return base;
    }
    if (base.mood === 'Asleep' && !/asleep|sleep|drowsy|dream|bed/.test(`${stateMood} ${actLow}`.toLowerCase())) {
      return base;
    }
  }

  const m = ((minute % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  const bogusAct =
    !stateAct ||
    stateAct.length < 4 ||
    /^(none|n\/a|null|undefined|nothing|idle|-+|spending time at .*)$/i.test(stateAct);
  const rawThought = (stateDoc.currentThought ?? '').trim();
  const thirdPersonLeak =
    rawThought.length > 0 &&
    agent.name &&
    rawThought.toLowerCase().startsWith(agent.name.split(' ')[0].toLowerCase() + ' ');
  return {
    energy: stateDoc.energy ?? base.energy,
    hunger: stateDoc.hunger ?? base.hunger,
    social: stateDoc.social ?? base.social,
    focus: stateDoc.focus ?? base.focus,
    mood: stateMood && !/^(none|null|n\/a)$/i.test(stateMood) ? stateMood : base.mood,
    moodScore: stateDoc.moodScore ?? base.moodScore,
    activity: !bogusAct ? sanitizeMealTimeText(stateAct, m) : base.activity,
    thought: rawThought && !thirdPersonLeak && !/^(none|null|n\/a)$/i.test(rawThought) ? rawThought : base.thought,
  };
}
