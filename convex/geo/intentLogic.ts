/**
 * The consequence engine's pure half.
 *
 * A due arc or storyline beat is not only text. It writes one `currentIntent`
 * onto each participant's `townsfolk` row, and `statusAt` reads that here. A
 * resident with an active intent is standing at the beat's venue, so the
 * camera, the conversation picker and the ticker all agree about where that
 * person is.
 *
 * Pure on purpose: no Convex context, no clock read. `convex/geo/intent.ts`
 * owns the write, and `convex/geo/intent.test.ts` pins the window maths.
 */

/** Mirrors `geometry.MINUTES_PER_DAY`; kept local so this module stays free of that cycle. */
export const MINUTES_PER_DAY = 1440;

/**
 * How long one beat holds its participants: the walk-in plus the visit. The
 * cast stands at the venue for the last 75 of these 90 minutes.
 */
export const INTENT_WINDOW_MINUTES = 90;

/**
 * How long the cast spends walking to the venue, starting on the beat minute.
 * `statusAt` reports `walking` for these minutes, so the camera follows a body
 * down the street instead of snapping it to the door.
 */
export const WALK_IN_MINUTES = 15;

/**
 * Town night, 1 AM to 6 AM. A beat that fires here keeps its text (the event,
 * the memory, the arc stage) but moves nobody: the town is asleep, and a line
 * of story is not a reason to wake it. Half-open, like every other window here.
 */
export const NIGHT_START_MINUTE = 60;
export const NIGHT_END_MINUTE = 6 * 60;

/** The activity line a beat can show without crowding the resident card. */
const REASON_LIMIT = 80;

export interface TownIntent {
  /** `storyline-beat` or `arc-beat`; free text so a new beat source needs no schema change. */
  kind: string;
  placeName: string;
  placeId?: string;
  placeKind?: string;
  /** Short, human-readable line shown as the resident's activity. */
  reason: string;
  /** The storyline or arc id, so the intent can be traced back to its beat. */
  sourceId: string;
  /** Absolute town minutes, the same clock `easternMinute` and `simMinute` use. */
  fromSimMinute: number;
  untilSimMinute: number;
  createdAt: number;
}

/** The `at` half of `AgentStatus`, which `statusAt` returns for an active intent. */
export interface IntentStatus {
  state: 'at';
  placeName: string;
  placeId: string;
  kind: string;
  since: number;
  until: number;
  activity: string;
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * A stored row is data a person may have edited, so a malformed intent is
 * ignored instead of trusted. An intent that cannot name a place or a window
 * is treated as no intent at all.
 */
export function isTownIntent(value: unknown): value is TownIntent {
  if (!value || typeof value !== 'object') return false;
  const intent = value as Partial<TownIntent>;
  return (
    nonEmpty(intent.kind) &&
    nonEmpty(intent.placeName) &&
    nonEmpty(intent.reason) &&
    nonEmpty(intent.sourceId) &&
    finite(intent.fromSimMinute) &&
    finite(intent.untilSimMinute) &&
    intent.untilSimMinute > intent.fromSimMinute &&
    finite(intent.createdAt) &&
    (intent.placeId === undefined || typeof intent.placeId === 'string') &&
    (intent.placeKind === undefined || typeof intent.placeKind === 'string')
  );
}

/**
 * The first live beat wins. A row that already carries an unexpired intent from
 * a different source is left alone, so a second storyline cannot yank a resident
 * who is out on the first one. A re-fire from the same source is a refresh.
 */
export function holdsLiveIntent(current: unknown, simMinute: number, sourceId: string): boolean {
  if (!isTownIntent(current)) return false;
  if (current.sourceId === sourceId) return false;
  // A row with no readable clock cannot prove the old intent is over, so it holds.
  if (!finite(simMinute)) return true;
  return current.untilSimMinute > simMinute;
}

/** True inside the town night, from a beat's absolute town minute. */
export function isNightSimMinute(simMinute: number): boolean {
  if (!finite(simMinute)) return false;
  const minute = ((simMinute % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  return minute >= NIGHT_START_MINUTE && minute < NIGHT_END_MINUTE;
}

/** Cut a beat headline to a readable activity line without splitting a word. */
export function clipReason(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= REASON_LIMIT) return collapsed;
  const cut = collapsed.slice(0, REASON_LIMIT - 1);
  const boundary = cut.lastIndexOf(' ');
  return `${(boundary > REASON_LIMIT / 2 ? cut.slice(0, boundary) : cut).trimEnd()}…`;
}

export interface BeatIntentInput {
  kind: string;
  placeName: string;
  placeId?: string;
  placeKind?: string;
  reason: string;
  sourceId: string;
  /** The absolute town minute the beat fired on. */
  simMinute: number;
  now: number;
}

/**
 * Build the row a beat writes; a missing venue or source returns null, so nobody
 * teleports and no write is made that the reader would reject.
 */
export function buildBeatIntent(input: BeatIntentInput): TownIntent | null {
  if (
    !nonEmpty(input.placeName) ||
    !nonEmpty(input.sourceId) ||
    !Number.isFinite(input.simMinute)
  ) {
    return null;
  }
  const intent: TownIntent = {
    kind: input.kind,
    placeName: input.placeName.trim(),
    reason: clipReason(input.reason) || input.placeName.trim(),
    sourceId: input.sourceId,
    fromSimMinute: input.simMinute,
    untilSimMinute: input.simMinute + INTENT_WINDOW_MINUTES,
    createdAt: input.now,
  };
  if (input.placeId) intent.placeId = input.placeId;
  if (input.placeKind) intent.placeKind = input.placeKind;
  return intent;
}

/**
 * The intent in force at a minute of a town day, or undefined. `minute` is the
 * town-day clock (0..1439) and `dayNumber` the day, because that is what
 * `statusAt` is given. The window itself is absolute, so a beat that fired on
 * day 3 for 90 minutes cannot repeat on day 4.
 */
export function activeIntent(
  intent: unknown,
  minute: number,
  dayNumber: number,
): TownIntent | undefined {
  if (!isTownIntent(intent)) return undefined;
  const simMinute = dayNumber * MINUTES_PER_DAY + minute;
  if (!Number.isFinite(simMinute)) return undefined;
  if (simMinute < intent.fromSimMinute || simMinute >= intent.untilSimMinute) return undefined;
  return intent;
}

export interface IntentWalkIn {
  /** 0 on the beat minute, just under 1 on the arrival minute. */
  progress: number;
  /** Absolute town minute the cast reaches the venue. */
  arrivalSimMinute: number;
}

/**
 * The walk that opens an intent window, or null when the cast is already at the
 * venue or the walk is over. The walk is capped by the window itself, so an
 * edited row with a short window still arrives before it ends.
 */
export function intentWalkIn(
  intent: TownIntent,
  minute: number,
  dayNumber: number,
): IntentWalkIn | null {
  if (!isTownIntent(intent)) return null;
  const simMinute = dayNumber * MINUTES_PER_DAY + minute;
  if (!finite(simMinute)) return null;
  const span = Math.min(WALK_IN_MINUTES, Math.max(1, intent.untilSimMinute - intent.fromSimMinute));
  const arrivalSimMinute = intent.fromSimMinute + span;
  if (simMinute < intent.fromSimMinute || simMinute >= arrivalSimMinute) return null;
  return { progress: (simMinute - intent.fromSimMinute) / span, arrivalSimMinute };
}

/** The `at` status an active intent produces, clamped to the resident's day. */
export function intentStatus(intent: TownIntent, dayNumber: number): IntentStatus {
  const dayStart = dayNumber * MINUTES_PER_DAY;
  return {
    state: 'at',
    placeName: intent.placeName,
    placeId: intent.placeId ?? `intent:${intent.sourceId}`,
    kind: intent.placeKind ?? 'event',
    since: Math.max(0, Math.round(intent.fromSimMinute - dayStart)),
    until: Math.min(MINUTES_PER_DAY, Math.round(intent.untilSimMinute - dayStart)),
    activity: intent.reason,
  };
}
