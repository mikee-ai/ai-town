import type { Doc } from '../_generated/dataModel';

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
 * B1 — Pure day-window for "yesterday" relative to an absolute town minute.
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
 * Small deterministic day-to-day jitter so residents don't move like clockwork
 * robots, while still agreeing across server and every viewer.
 */
export function dayShift(idx: number, day: number) {
  const h = Math.sin((idx + 1) * 12.9898 + (day + 1) * 78.233) * 43758.5453;
  const unit = h - Math.floor(h);
  return Math.round((unit - 0.5) * 34);
}

export function dayScheduleFor(
  agent: Pick<Doc<'townsfolk'>, 'day'> & { weekendDay?: Doc<'townsfolk'>['day'] },
  dayNumber = 0,
): DayStop[] {
  const dow = ((dayNumber % 7) + 7) % 7;
  if (dow >= 5 && agent.weekendDay && agent.weekendDay.length) {
    return agent.weekendDay;
  }
  return agent.day;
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
    }
  | {
      state: 'home';
      placeName: string;
      since?: number;
      until?: number;
      activity?: string;
    };

/** Where a resident is at a given minute of the town day. */
export function statusAt(
  agent: Pick<Doc<'townsfolk'>, 'day' | 'homeName'> & {
    idx?: number;
    weekendDay?: Doc<'townsfolk'>['day'];
  },
  minute: number,
  dayNumber = 0,
): AgentStatus {
  const shift = dayShift(agent.idx ?? 0, dayNumber);
  const shifted = (((minute - shift) % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  const day = dayScheduleFor(agent, dayNumber);
  if (!day.length) return { state: 'home', placeName: agent.homeName, activity: 'resting at home' };

  if (shifted < day[0].arrive) {
    return {
      state: 'home',
      placeName: agent.homeName,
      since: 0,
      until: day[0].arrive,
      activity: day[0].kind === 'home' ? day[0].activity : 'sleeping',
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
  if (/bartender|bar manager|cocktail|server|line cook|chef|musician|gallery|events|concierge/.test(r) || t.includes('night owl')) {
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
  if ((kind === 'museum' || kind === 'culture') && /curator|gallery|docent|stage manager|box office/.test(role)) return true;
  if ((kind === 'market' || kind === 'grocery' || kind === 'shop') && /grocer|shopkeeper|clerk|florist|butcher|cashier|owner|manager|boutique/.test(role)) {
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
    /working shift|pulling espresso|wiping down the|closing out tabs|reviewing case notes|head-down on client|wrapping afternoon briefs|prepping the counter|working the busy shift|stocking pastries|behind the bar|sorting pill|filling prescriptions/.test(
      act,
    )
  ) {
    return true;
  }
  return false;
}

/**
 * Compute individualized human circadian home phase for a resident at `minute` (0..1439).
 * Shifts wake & bedtime naturally per archetype, resident idx, and schedule boundaries.
 */
export function computeHomePhase(
  agent: Pick<RoutineAgentInput, 'idx' | 'role' | 'archetype' | 'traits'>,
  minute: number,
  homeWindow?: { since?: number; until?: number },
): HomePhase {
  const m = ((minute % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  const arch = inferArchetypeFromAgent(agent);
  const jitter = ((agent.idx * 37 + 13) % 45) - 22; // -22..+22 min individual variation

  let wakeMin = 390 + jitter; // ~6:30 AM default
  let bedMin = 1355 + jitter; // ~10:35 PM default

  if (arch === 'early_craft') {
    wakeMin = 330 + jitter; // ~5:08–5:52 AM
    bedMin = 1305 + jitter; // ~9:23–10:07 PM
  } else if (arch === 'community_roamer') {
    wakeMin = 425 + jitter; // ~6:43–7:27 AM
    bedMin = 1375 + jitter; // ~10:33–11:17 PM
  } else if (arch === 'evening_service') {
    wakeMin = 565 + jitter; // ~9:03–9:47 AM
    bedMin = 1440 + 50 + jitter; // ~12:28–1:12 AM (next morning!)
  }

  // Respect actual morning departure so they're awake before walking out the door
  if (homeWindow?.until !== undefined && homeWindow.until > 180 && homeWindow.until < 780) {
    wakeMin = Math.min(wakeMin, Math.max(240, homeWindow.until - 38));
  }
  // Respect late evening arrival: give at least 35 min to unwind & prep for bed before sleep
  if (homeWindow?.since !== undefined && homeWindow.since > 960 && homeWindow.since < 1440) {
    bedMin = Math.max(bedMin, Math.min(1435, homeWindow.since + 36));
  }

  // Handle overnight bedMin >= 1440 (e.g., evening_service sleeping 00:40..09:20)
  const bedOverMidnight = bedMin >= MINUTES_PER_DAY;
  const sleepStartMod = bedMin % MINUTES_PER_DAY;

  if (bedOverMidnight) {
    if (m >= sleepStartMod && m < wakeMin) return 'deep_sleep';
    // Minutes before sleepStartMod (wrapping around midnight)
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

  // Evening dinner vs night unwind vs daytime at home
  const dinnerStart = arch === 'evening_service' ? 1230 : 1035; // 8:30 PM vs 5:15 PM
  const unwindStart = arch === 'evening_service' ? 1315 : 1190; // 9:55 PM vs 7:50 PM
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

function workplaceShiftActivity(agent: RoutineAgentInput, placeName: string, kind: string, slot: number): { activity: string; thought: string; mood: string } {
  const r = (agent.role || '').toLowerCase();
  const seed = agent.idx * 17 + slot * 11;

  if (kind === 'bar' || /bartender|bar manager|mixologist/.test(r)) {
    const acts = [
      `pouring bourbon neat & polishing glassware behind the bar at ${placeName}`,
      `wiping down the mahogany counter & swapping stories with regulars`,
      `pulling cold drafts at the tap tower & checking bar tabs`,
      `restocking top-shelf bottles along the backlit bar shelf`,
    ];
    const thoughts = [
      `Good crowd tonight — need to restock rye before last call.`,
      `Nothing beats the clink of heavy rocks glasses on oak.`,
      `Keep the regulars’ pours steady and the music right.`,
    ];
    return { activity: detPick(acts, seed), thought: detPick(thoughts, seed + 3), mood: 'Lively' };
  }

  if (kind === 'bakery' || /baker|pastry/.test(r)) {
    const acts = [
      `pulling golden sourdough boules from the hearth oven at ${placeName}`,
      `dusting flour & arranging warm pastries along the marble counter`,
      `scoring loaves & checking proofing racks by the oven`,
      `boxing warm rolls & greeting regulars across the counter`,
    ];
    return {
      activity: detPick(acts, seed),
      thought: `Crust color is spot on today — smell carries half a block down.`,
      mood: 'Focused',
    };
  }

  if (kind === 'cafe' || /barista|roaster/.test(r)) {
    const acts = [
      `pulling double espresso shots & steaming velvet microfoam at ${placeName}`,
      `wiping down the espresso bar & calling out cortado orders`,
      `restocking the glass pastry case & dialing in the grinder`,
      `chatting with regulars while pouring a clean latte art rosetta`,
    ];
    return {
      activity: detPick(acts, seed),
      thought: `Dialed the espresso extraction right on 28 seconds this shift.`,
      mood: 'Caffeinated',
    };
  }

  if (kind === 'restaurant') {
    const isKitchen = /chef|cook/.test(r);
    const acts = isKitchen
      ? [
          `plating hot entrées at the kitchen pass inside ${placeName}`,
          `reading hanging order tickets & finishing pan sauces`,
          `wiping plate rims & calling pickups to the dining room`,
        ]
      : [
          `checking in on candlelit tables & pouring house wine at ${placeName}`,
          `running warm plates from the kitchen pass to guests`,
          `resetting linen tables & updating the host stand`,
        ];
    return {
      activity: detPick(acts, seed),
      thought: isKitchen ? `Tickets are moving cleanly — keep the pass hot.` : `Table two looks happy; check if they want dessert next.`,
      mood: 'Focused',
    };
  }

  if (kind === 'health' || /pharmacist|nurse|doctor|clinic/.test(r)) {
    const acts = [
      `verifying prescriptions & sorting apothecary bottles at ${placeName}`,
      `counseling a neighbor at the pharmacy counter`,
      `checking inventory along the medicine cabinets & logging orders`,
    ];
    return {
      activity: detPick(acts, seed),
      thought: `Double-checking every dosage label before handing it over.`,
      mood: 'Focused',
    };
  }

  if (kind === 'office') {
    const isReception = /front desk|reception|coordinator|clerk|assistant|lead/.test(r);
    const acts = isReception
      ? [
          `greeting visitors at the front desk & organizing daily schedules at ${placeName}`,
          `updating the office board, answering calls & sorting courier packages`,
          `checking guests in at reception & reviewing afternoon appointments`,
          `coordinating the front desk queue with a fresh mug of coffee at ${placeName}`,
        ]
      : [
          `typing through client files across dual monitors at ${placeName}`,
          `sketching timelines & strategy notes on the glass whiteboard`,
          `pulling archived folders from the credenza & returning calls`,
          `reviewing spreadsheets with a fresh mug of coffee at the desk`,
        ];
    const hasWatercolor = /watercolor|paint|sketch/i.test(agent.bio ?? '');
    return {
      activity: detPick(acts, seed),
      thought: hasWatercolor
        ? `Keeping the front desk humming so I can paint skyline watercolors once my shift wraps.`
        : agent.currentGoal
          ? `Clearing this stack so I can focus on ${agent.currentGoal.toLowerCase()}.`
          : `Once this brief is out, I’m stepping out for fresh air.`,
      mood: 'Focused',
    };
  }

  if (kind === 'library' || kind === 'bookstore') {
    const acts = [
      `shelving returned hardcovers along the oak stacks at ${placeName}`,
      `curating the front display table & recommending novels`,
      `organizing local history volumes & straightening reading lamps`,
    ];
    return { activity: detPick(acts, seed), thought: `Love finding the exact book a neighbor didn’t know they needed.`, mood: 'Content' };
  }

  if (kind === 'museum' || kind === 'culture') {
    const acts = [
      `patrolling the gallery floor & checking spotlight angles at ${placeName}`,
      `logging exhibit condition notes on a clipboard beside the sculptures`,
      `welcoming visitors & sharing stories about the local artists`,
    ];
    return { activity: detPick(acts, seed), thought: `The gallery lighting makes the bronze knot gleam tonight.`, mood: 'Inspired' };
  }

  if (kind === 'gym') {
    const acts = [
      `coaching form by the squat rack & tracking sets at ${placeName}`,
      `leading a mobility stretch flow on the gym floor mat`,
      `adjusting treadmill intervals & encouraging members`,
    ];
    return { activity: detPick(acts, seed), thought: `Good energy on the floor — form first, weight second.`, mood: 'Energized' };
  }

  if (kind === 'school') {
    const acts = [
      `writing lesson diagrams across the green chalkboard at ${placeName}`,
      `reviewing student notebooks at the teacher’s desk`,
      `walking between desks answering questions`,
    ];
    return { activity: detPick(acts, seed), thought: `That geometry proof finally clicked for the back row.`, mood: 'Inspired' };
  }

  if (kind === 'church') {
    const acts = [
      `rehearsing Sunday remarks at the carved oak pulpit in ${placeName}`,
      `lighting altar candles & welcoming neighbors in the sanctuary`,
      `arranging choir hymnals along the walnut pews`,
    ];
    return { activity: detPick(acts, seed), thought: `Quiet peace under the stained glass before everyone arrives.`, mood: 'Peaceful' };
  }

  if (kind === 'hotel') {
    const acts = [
      `checking guests in at the mahogany reception desk at ${placeName}`,
      `sorting numbered room keys along the walnut cubby rack`,
      `rolling the brass luggage cart across the marble lobby`,
    ];
    return { activity: detPick(acts, seed), thought: `Keeping the lobby spotless and every guest feeling at home.`, mood: 'Warm' };
  }

  if (kind === 'community') {
    const acts = [
      `pinning fresh town flyers onto the cork notice board at ${placeName}`,
      `refilling the stainless coffee urn & welcoming neighbors`,
      `setting up sign-in sheets at the civic folding table`,
    ];
    return { activity: detPick(acts, seed), thought: `Half the town finds out what’s happening right at this board.`, mood: 'Warm' };
  }

  if (kind === 'market' || kind === 'grocery' || kind === 'shop') {
    const acts =
      kind === 'shop'
        ? [
            `steaming garments on the brass rack & tidying displays at ${placeName}`,
            `ringing up purchases & wrapping ceramics at the checkout counter`,
          ]
        : [
            `stacking fresh local produce crates & weighing orders at ${placeName}`,
            `restocking shelves & greeting regulars along the aisles`,
          ];
    return { activity: detPick(acts, seed), thought: `Fresh shipment looks crisp — customers are going to love it.`, mood: 'Busy' };
  }

  return {
    activity: `working shift as ${agent.role.split(' at ')[0]} at ${placeName}`,
    thought: `Steady rhythm on shift at ${placeName}.`,
    mood: 'Focused',
  };
}

/**
 * Context-aware baseline life vitals + backstory- & time-driven activity/thought.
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
  const seed = agent.idx * 23 + slot * 7;

  let energy = 74;
  let hunger = 72;
  let social = 62;
  let focus = 68;
  let mood = 'Content';
  let activity = 'taking in the neighborhood';
  let thought = agent.currentGoal
    ? `Still thinking about ${agent.currentGoal.toLowerCase()}.`
    : 'Another steady day in town.';

  if (status.state === 'home') {
    const phase = computeHomePhase(agent, m, { since: status.since, until: status.until });
    const hasDog = /mutt|dog|pup/i.test(agent.householdNote ?? '');
    const hasHerbs = /herb|porch|plant/i.test(agent.householdNote ?? '');

    if (phase === 'deep_sleep') {
      const sleptFrac = m < 540 ? Math.min(1, (m + 90) / 480) : 0.25;
      energy = Math.min(98, 48 + sleptFrac * 48);
      hunger = 58 - sleptFrac * 18;
      social = 44;
      focus = 18;
      mood = 'Asleep';
      activity = detPick(
        [
          'fast asleep tucked under the duvet',
          'sleeping deeply with the nightstand dimmed',
          'sound asleep dreaming before the morning alarm',
        ],
        agent.idx + 1,
      );
      thought = 'Quiet night on the block — alarm is set for morning.';
    } else if (phase === 'wake_up') {
      energy = 68 + jitter * 0.5;
      hunger = 38;
      social = 42;
      focus = 48;
      mood = 'Waking Up';
      activity = detPick(
        [
          'stretching out of bed & opening the curtains',
          'brushing teeth & splashing cold water on the face',
          'making the bed & picking out clothes from the dresser',
        ],
        seed,
      );
      thought = `Five quiet minutes to wake up properly before heading out from ${agent.homeName.split('·')[0].trim()}.`;
    } else if (phase === 'morning_prep') {
      energy = 78 + jitter * 0.5;
      hunger = 76;
      social = 52;
      focus = 66;
      mood = 'Fresh';
      const morningActs = [
        hasHerbs ? 'watering the sunny porch herbs before brewing coffee' : 'brewing fresh coffee & buttering toast',
        hasDog ? 'feeding the rescue mutt & pouring morning coffee' : 'making breakfast & checking the local forecast',
        hobby === 'fitness'
          ? 'doing a quick morning stretch flow on the rug'
          : 'getting dressed, checking keys & reviewing today’s plans',
      ];
      activity = detPick(morningActs, seed);
      thought = weather?.isRaining
        ? `Rain outside (${Math.round(weather.tempF)}°F) — better grab my rain jacket before leaving.`
        : `Fresh coffee hits right before stepping out into ${agent.homeName.split('·')[1]?.trim() ?? 'town'}.`;
    } else if (phase === 'day_home') {
      energy = 74 + jitter * 0.6;
      hunger = 68;
      social = 54;
      focus = 70;
      mood = hobby === 'creative' ? 'Inspired' : 'Relaxed';
      const dayByHobby: Record<typeof hobby, string[]> = {
        plants: ['misting indoor plants & pruning windowsill herbs', 'repotting cuttings & tidying the kitchen counter'],
        creative: ['sketching new ideas in a worn notebook', 'rearranging art books & practicing craft notes'],
        bookish: ['reading a local history chapter in the armchair', 'organizing notes & jotting thoughts in a journal'],
        fitness: ['doing a mobility & core stretch session on the rug', 'prepping a high-protein lunch & refilling water'],
        culinary: ['simmering broth & testing a new seasoning blend', 'tidying spice jars & sharpening kitchen knives'],
        social: ['catching up on neighborhood group texts from the sofa', 'tidying the living room & making iced tea'],
      };
      activity = detPick(dayByHobby[hobby], seed);
      thought = agent.currentGoal
        ? `Using a quiet hour at home to make headway on ${agent.currentGoal.toLowerCase()}.`
        : `Nice to have the place to myself for a slow afternoon reset.`;
    } else if (phase === 'evening_dinner') {
      energy = 58 + jitter * 0.5;
      hunger = 82;
      social = 56;
      focus = 55;
      mood = 'Cozy';
      const dinnerActs = [
        hobby === 'culinary'
          ? 'cooking a scratch-made skillet dinner on the stove'
          : 'cooking a warm dinner & setting out a plate',
        'eating dinner & decompressing from the day',
        'rinsing dinner dishes & wiping down the counter',
        hasDog ? 'feeding the rescue mutt & heating up supper' : 'simmering tea & unpacking today’s bag',
      ];
      activity = detPick(dinnerActs, seed);
      thought = `Glad to be back on ${agent.homeName.split('·')[0].trim()} with the shoes off and something warm on the stove.`;
    } else if (phase === 'night_unwind') {
      energy = 46 + jitter * 0.5;
      hunger = 76;
      social = 52;
      focus = 60;
      mood = 'Unwinding';
      const unwindByHobby: Record<typeof hobby, string[]> = {
        plants: ['checking soil on indoor plants & steeping chamomile tea', 'reading a gardening almanac by the warm lamp'],
        creative: ['writing late-night pages in a private journal', 'sketching scenes from today in a sketchbook'],
        bookish: ['curled up reading a novel by the warm lamp', 'browsing the bookshelf & planning tomorrow’s notes'],
        fitness: ['doing gentle evening stretches on the rug to loosen up', 'sipping herbal tea & rolling out sore shoulders'],
        culinary: ['prepping coffee beans & ingredients for tomorrow morning', 'steeping hot tea & flipping through recipes'],
        social: ['texting friends about tomorrow’s plans from the couch', 'winding down with music & scrolling messages'],
      };
      activity = detPick(unwindByHobby[hobby], seed);
      thought = agent.currentGoal
        ? `Winding down tonight — still mulling over ${agent.currentGoal.toLowerCase()}.`
        : `Warm lamp on, quiet street outside — best hour of the evening.`;
    } else if (phase === 'bedtime_prep') {
      energy = 32 + jitter * 0.4;
      hunger = 72;
      social = 44;
      focus = 40;
      mood = 'Sleepy';
      activity = detPick(
        [
          'getting ready for bed — brushing teeth & washing up',
          'changing into pajamas & laying out tomorrow’s clothes',
          'checking the front lock, dimming lamps & plugging in phone',
        ],
        seed,
      );
      thought = `Eyes are getting heavy — time to brush up and call it a night.`;
    } else {
      // in_bed_reading
      energy = 26 + jitter * 0.4;
      hunger = 70;
      social = 40;
      focus = 36;
      mood = 'Drowsy';
      activity = detPick(
        [
          'reading a few pages propped up in bed under the lamp',
          'setting tomorrow’s alarm & tucking in for the night',
          'jotting one last line in the bedside notebook before lights out',
        ],
        seed,
      );
      thought = `Two more pages and then the lamp goes off.`;
    }
  } else if (status.state === 'walking') {
    const mins = Math.max(1, Math.round(status.etaMinutes));
    energy = 68 + jitter;
    hunger = 60 + jitter;
    social = 56;
    focus = 64;
    mood = weather?.isRaining ? 'Brisk' : 'Observant';
    activity = `walking from ${status.fromName} toward ${status.toName}`;
    thought = weather?.isRaining
      ? `Should have grabbed a better jacket for ${Math.round(weather.tempF)}°F and rain.`
      : `About ${mins} ${mins === 1 ? 'minute' : 'minutes'} out from ${status.toName}.`;
  } else {
    const k = status.kind;
    const working = isWorkingAtVenue(agent, status.placeName, k, status.activity);
    // Ignore leftover work-shift strings on schedule stops when this resident is visiting as a patron
    const rawStopAct =
      !working &&
      status.activity &&
      /working shift|working the busy shift|prepping the counter|closing out tabs|pulling espresso|stocking pastries|wiping down the/i.test(
        status.activity,
      )
        ? undefined
        : status.activity;
    if (working) {
      const work = workplaceShiftActivity(agent, status.placeName, k, slot);
      energy = 68 + jitter * 0.6;
      hunger = 62;
      social = k === 'bar' || k === 'cafe' || k === 'restaurant' || k === 'hotel' ? 84 : 66;
      focus = 88;
      mood = work.mood;
      activity = work.activity;
      thought = work.thought;
    } else if (k === 'cafe' || k === 'bakery') {
      energy = 84 + jitter * 0.5;
      hunger = 82;
      social = 74;
      focus = 76;
      mood = hobby === 'creative' ? 'Inspired' : 'Caffeinated';
      const raw = rawStopAct ? sanitizeMealTimeText(rawStopAct, m) : null;
      const isGenericCafe =
        !raw ||
        /^grabbing (?:(?:morning|afternoon|evening|late-night) )?coffee|^having coffee|^getting coffee|^spending time/i.test(
          raw,
        );
      const hasWatercolor = /watercolor|paint/i.test(agent.bio ?? '');
      const hasSketch = /sketch|journal|poet|write/i.test(agent.bio ?? '');
      activity =
        !isGenericCafe && raw
          ? raw
          : hasWatercolor
            ? `painting skyline watercolors over a cortado at ${status.placeName}`
            : hasSketch || hobby === 'creative'
              ? `sketching in a worn notebook with fresh espresso at ${status.placeName}`
              : hobby === 'bookish'
                ? `reading a hardcover chapter over a pour-over at ${status.placeName}`
                : detPick(
                    [
                      `sipping an espresso & reading at ${status.placeName}`,
                      `enjoying a warm pastry by the window at ${status.placeName}`,
                    ],
                    seed,
                  );
      thought = hasWatercolor
        ? `Window table at ${status.placeName} has the exact afternoon light for this skyline wash.`
        : `Smells like fresh roast inside ${status.placeName} right now.`;
    } else if (k === 'office') {
      energy = 66 + jitter;
      hunger = 58;
      social = 64;
      focus = 86;
      mood = 'Focused';
      activity = rawStopAct ? sanitizeMealTimeText(rawStopAct, m) : `working through files at ${status.placeName}`;
      thought = `Once this stack clears, I'm swinging by ${agent.favoritePlaceName ?? 'Main Street'}.`;
    } else if (k === 'restaurant') {
      energy = 72;
      hunger = 90;
      social = 78;
      focus = 58;
      mood = 'Satisfied';
      const mealWord = m < 630 ? 'breakfast' : m < 960 ? 'lunch' : m < 1260 ? 'dinner' : 'a late-night supper';
      activity = rawStopAct
        ? sanitizeMealTimeText(rawStopAct, m)
        : `sitting down for ${mealWord} at ${status.placeName}`;
      thought = `Best table in ${status.placeName} is always by the candlelit window.`;
    } else if (k === 'bar' || k === 'culture') {
      energy = 65;
      hunger = 74;
      social = 88;
      focus = 48;
      mood = 'Lively';
      activity = rawStopAct
        ? sanitizeMealTimeText(rawStopAct, m)
        : detPick(
            [
              `perched at the bar sipping a drink & chatting regulars at ${status.placeName}`,
              `unwinding at a candlelit table inside ${status.placeName}`,
            ],
            seed,
          );
      thought = `Everybody's got a story tonight at ${status.placeName}.`;
    } else if (k === 'park' || k === 'gym') {
      energy = 78;
      hunger = 56;
      social = 62;
      focus = 72;
      mood = 'Energized';
      activity =
        rawStopAct
          ? sanitizeMealTimeText(rawStopAct, m)
          : k === 'gym'
            ? detPick(
                [
                  `logging miles on the treadmill at ${status.placeName}`,
                  `working through dumbbell sets by the rack at ${status.placeName}`,
                  `stretching out on the teal mat at ${status.placeName}`,
                ],
                seed,
              )
            : `getting fresh air along the paths at ${status.placeName}`;
      thought = weather?.isRaining
        ? `Cutting this short at ${status.placeName} if the rain picks up.`
        : `Nothing beats moving around ${status.placeName} in ${weather ? `${Math.round(weather.tempF)}°F` : 'this'} weather.`;
    } else {
      activity = rawStopAct ? sanitizeMealTimeText(rawStopAct, m) : `spending time at ${status.placeName}`;
      thought = agent.currentGoal
        ? `Still thinking about my goal: ${agent.currentGoal.toLowerCase()}.`
        : `Checking out what's new around ${status.placeName}.`;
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

  // Reject stale activity from a previous location (e.g., workplace pulse bleeding into home!)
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

  // Reject obvious walking/street action text when resident is indoors at a venue or at home!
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
  }

  // Reject obvious workplace/outside action text when resident is currently at home at night
  if (status.state === 'home') {
    const actLow = stateAct.toLowerCase();
    if (
      /pharmacy counter|pill bottle|ringing up|customer|behind the bar|espresso machine|order ticket|squat rack|reception desk|pulpit|chalkboard|sidewalk|crosswalk|walking toward|strolling|heading to|commuting|on the street/.test(
        actLow,
      )
    ) {
      return base;
    }
    // When resident is deep asleep per circadian clock, keep them asleep unless LLM also says asleep/drowsy/sleepy
    if (base.mood === 'Asleep' && !/asleep|sleep|drowsy|dream|bed/.test(`${stateMood} ${actLow}`.toLowerCase())) {
      return base;
    }
  }

  const m = ((minute % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  const bogusAct = !stateAct || stateAct.length < 4 || /^(none|n\/a|null|undefined|nothing|idle|-+)$/i.test(stateAct);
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
