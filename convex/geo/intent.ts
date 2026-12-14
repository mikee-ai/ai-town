/**
 * The consequence engine's write half.
 *
 * `src/geo` and every reader of `statusAt` already receive the full `townsfolk`
 * row, so one optional field is enough to move a resident: the beat writes it,
 * and `statusAt` reads it (see `intentLogic.ts`). No new table, no migration,
 * no second source of truth.
 *
 * Only the two beat producers call this: the World Director (`director.fireBeat`)
 * and the arc tick (`arc.applyTick`). Both are mutations, so the write is a
 * plain patch in the same transaction as the event and the memory it belongs to.
 */

import { Doc } from '../_generated/dataModel';
import { buildBeatIntent, type TownIntent } from './intentLogic';

type Db = {
  patch: (id: any, value: any) => Promise<any>;
  query: (table: 'townsfolk') => any;
};

export interface BeatIntentWrite {
  kind: 'storyline-beat' | 'arc-beat';
  placeName: string;
  placeId?: string;
  placeKind?: string;
  reason: string;
  sourceId: string;
  /** Absolute town minute the beat fired on. */
  simMinute: number;
  now: number;
}

/**
 * Park one resident at the beat venue. Returns the row written, or null when
 * the beat has no venue (nothing is patched in that case).
 */
export async function assignBeatIntent(
  ctx: { db: Db },
  resident: Pick<Doc<'townsfolk'>, '_id' | 'hubSlug' | 'idx'>,
  input: BeatIntentWrite,
): Promise<TownIntent | null> {
  const intent = buildBeatIntent(input);
  if (!intent) return null;
  await ctx.db.patch(resident._id, { currentIntent: intent });
  return intent;
}

export interface CastParkInput {
  cast: { hubSlug: string; idx: number }[];
  kind: 'storyline-beat' | 'arc-beat';
  /** A real hub place. A name with no coordinates would park the card, not the body. */
  venue: { name: string; id?: string; kind?: string };
  reason: string;
  sourceId: string;
  /** Absolute town minute the beat fired on, from the town clock. */
  simMinute: number;
  now: number;
}

/**
 * The one producer primitive both beat paths use: park every cast member at the
 * venue. Returns how many rows were written, so a caller can report it.
 */
export async function parkCast(
  ctx: { db: Db },
  input: CastParkInput,
): Promise<number> {
  if (!input.venue?.name) return 0;
  let written = 0;
  for (const person of input.cast) {
    const resident = await residentFor(ctx, person.hubSlug, person.idx);
    if (!resident) continue;
    const intent = await assignBeatIntent(ctx, resident, {
      kind: input.kind,
      placeName: input.venue.name,
      placeId: input.venue.id,
      placeKind: input.venue.kind,
      reason: input.reason,
      sourceId: input.sourceId,
      simMinute: input.simMinute,
      now: input.now,
    });
    if (intent) written += 1;
  }
  return written;
}

/** Read one resident for an intent write; the beat paths already know hub + idx. */
export async function residentFor(
  ctx: { db: Db },
  hubSlug: string,
  idx: number,
): Promise<Doc<'townsfolk'> | null> {
  return await ctx.db
    .query('townsfolk')
    .withIndex('hubIdx', (q: any) => q.eq('hubSlug', hubSlug).eq('idx', idx))
    .unique();
}
