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

/** How long one beat parks its participants at the venue. */
export const INTENT_WINDOW_MINUTES = 90;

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

/** Build the row a beat writes; a missing venue returns null, so nobody teleports. */
export function buildBeatIntent(input: BeatIntentInput): TownIntent | null {
  if (!nonEmpty(input.placeName) || !Number.isFinite(input.simMinute)) return null;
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
