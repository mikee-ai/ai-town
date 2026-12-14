import { v } from 'convex/values';
import { internalMutation } from '../_generated/server';
import { Doc, Id } from '../_generated/dataModel';
import { dayOf, minuteOfDay } from './geometry';
import { currentSimMinute } from './sim';
import { hashUnit } from './schedules';
import { parkCast, residentFor } from './intent';

/**
 * E1 — World Director: multi-day storylines.
 *
 * A *storyline* is a scripted, multi-beat arc that outlives a single event: it starts on a
 * town day, plays out over 2–3 days, and every beat lands as a real `townEvents` row at a real
 * OSM place — which means the existing chat prompt (`geo/chat.ts` injects the active event),
 * the network ticker and the town panel all pick it up for free.
 *
 * Everything here derives from rows that already exist:
 *   - venues come from `hubs.places` (real OSM places), never invented,
 *   - participants come from `townsfolk` and must actually work at / walk to those venues,
 *   - the clock comes from the live town clock (`sim` doc, Eastern realtime).
 *
 * Cost discipline: zero LLM calls. The director is deterministic templates over real rows, so
 * it can tick every 30 minutes forever without spending anything. Caps enforced per tick:
 * at most 1 new storyline seeded, at most 1 hub storyline per hub, at most 2 town-wide.
 */

const MINUTES_PER_DAY = 1440;
const HOUR = 60;
/** How long a single beat stays in the ticker / as the "active event" for chat context. */
const BEAT_LIVE_MS = 6 * 60 * 60_000;
const MAX_CAST = 8;
const MAX_HUB_STORYLINES = 1;
const MAX_TOWN_WIDE = 2;

const WATERFRONT = /water|creek|harbor|harbour|river|battery|pier|marsh|bay|landing/i;

type Beat = Doc<'geoStorylines'>['beats'][number];
type Participant = Doc<'geoStorylines'>['participants'][number];
type Storyline = Doc<'geoStorylines'>;

function pickFrom<T>(pool: T[], seed: number): T | null {
  if (!pool.length) return null;
  return pool[Math.floor(hashUnit(seed) * pool.length) % pool.length];
}

/**
 * Venue lookup that respects kind priority, so a "market" beat can never resolve to a hair
 * salon just because both are `shop`-ish. Only falls through to the next kind when the town
 * genuinely has none of the preferred kind.
 */
function placeInPriority(hub: Doc<'hubs'>, kindsInPriority: string[], seed: number) {
  for (const kind of kindsInPriority) {
    const hit = pickFrom(
      hub.places.filter((p) => p.kind === kind),
      seed,
    );
    if (hit) return hit;
  }
  return null;
}

function walksTo(resident: Doc<'townsfolk'>, venueName: string) {
  return [...resident.day, ...(resident.weekendDay ?? [])].some((stop) => stop.placeName === venueName);
}

/**
 * Cast selection is grounded: only residents who work at one of the venues or whose real day
 * schedule walks them there can join. Residents who work there rank first.
 */
function castFor(
  hub: Doc<'hubs'>,
  roster: Doc<'townsfolk'>[],
  venueNames: string[],
  max: number,
  salt: number,
): Participant[] {
  return roster
    .map((resident) => {
      const works = venueNames.includes(resident.workplace) ? 2 : 0;
      const goes = venueNames.some((venue) => walksTo(resident, venue)) ? 1 : 0;
      return { resident, score: works + goes, tie: hashUnit(resident.idx * 4.7 + salt) };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.tie - b.tie)
    .slice(0, max)
    .map(({ resident }) => ({ hubSlug: hub.slug, idx: resident.idx, name: resident.name }));
}

function festivalBrand(hub: Doc<'hubs'>) {
  return hub.places.some((place) => WATERFRONT.test(place.name)) ? 'Harbor Fest' : 'Harvest Festival';
}

function firstName(name: string) {
  return name.split(' ')[0];
}

/** E2 — the 3-day festival template: opening → market evening → cookout → music → awards. */
export function festivalBeats(
  brand: string,
  market: { name: string },
  park: { name: string },
  hall: { name: string },
  cast: Participant[],
  startDay: number,
): Beat[] {
  const base = startDay * MINUTES_PER_DAY;
  const name = (i: number) => firstName(cast[i % cast.length]?.name ?? '');
  const pair = `${name(0)} and ${name(1)}`;
  const trio = `${name(0)}, ${name(1)} and ${name(2)}`;
  const beat = (
    title: string,
    body: string,
    placeKinds: string[],
    place: string,
    dayOffset: number,
    at: number,
  ): Beat => ({
    title,
    body,
    placeKinds,
    places: [place],
    simMinuteDue: base + dayOffset * MINUTES_PER_DAY + at,
    status: 'due',
  });

  return [
    beat(
      `${brand} · Day 1 — ribbon at ${market.name}`,
      `${pair} are setting up the stalls outside ${market.name} for opening morning; the sidewalk is already busy.`,
      ['market', 'grocery', 'shop'],
      market.name,
      0,
      10 * HOUR,
    ),
    beat(
      `${brand} · Day 1 — lantern market at ${market.name}`,
      `Lanterns go up along ${market.name} after dark and ${name(2)} is still working a stall.`,
      ['market', 'grocery', 'shop'],
      market.name,
      0,
      19 * HOUR,
    ),
    beat(
      `${brand} · Day 2 — cookout at ${park.name}`,
      `${trio} have claimed the picnic tables at ${park.name}; smoke and music carry across the lawn.`,
      ['park'],
      park.name,
      1,
      12 * HOUR + 30,
    ),
    beat(
      `${brand} · Day 2 — music on the green at ${park.name}`,
      `A crowd is spread out on the grass at ${park.name} and ${name(3)} is near the front of it.`,
      ['park'],
      park.name,
      1,
      19 * HOUR,
    ),
    beat(
      `${brand} · Day 3 — maker's awards at ${hall.name}`,
      `${brand} closes at ${hall.name} with the maker's awards; ${pair} are the ones reading the list.`,
      ['office', 'culture', 'community'],
      hall.name,
      2,
      11 * HOUR,
    ),
  ];
}

/**
 * Multi-day hub storyline: "Evening Makers & Street Market"
 * Setup at the market → tasting & acoustic set → second-night rush → late-night coffee wrap.
 */
export function nightMarketBeats(
  hubName: string,
  market: { name: string },
  cafe: { name: string },
  park: { name: string },
  cast: Participant[],
  startDay: number,
): Beat[] {
  const base = startDay * MINUTES_PER_DAY;
  const name = (i: number) => firstName(cast[i % Math.max(1, cast.length)]?.name ?? '');
  const pair = cast.length >= 2 ? `${name(0)} and ${name(1)}` : name(0) || 'local makers';
  const trio =
    cast.length >= 3 ? `${name(0)}, ${name(1)} and ${name(2)}` : pair;
  const beat = (
    title: string,
    body: string,
    placeKinds: string[],
    place: string,
    dayOffset: number,
    at: number,
  ): Beat => ({
    title,
    body,
    placeKinds,
    places: [place],
    simMinuteDue: base + dayOffset * MINUTES_PER_DAY + at,
    status: 'due',
  });

  return [
    beat(
      `Evening Makers & Street Market · setup at ${market.name}`,
      `${pair} roll out tables and string lights outside ${market.name} as ${hubName} makers set up for the evening crowd.`,
      ['market', 'grocery', 'shop'],
      market.name,
      0,
      16 * HOUR + 30,
    ),
    beat(
      `Evening Makers & Street Market · tasting & acoustic set at ${park.name}`,
      `Small-batch tastings and an acoustic set draw ${hubName} neighbors onto ${park.name}, with ${trio} trading plates near the lamps.`,
      ['park', 'culture', 'community'],
      park.name,
      0,
      19 * HOUR + 30,
    ),
    beat(
      `Evening Makers & Street Market · night two stalls at ${market.name}`,
      `Second-night stalls pack the sidewalk outside ${market.name} while ${name(2)} keeps the busiest table moving.`,
      ['market', 'grocery', 'shop'],
      market.name,
      1,
      18 * HOUR,
    ),
    beat(
      `Evening Makers & Street Market · late-night coffee wrap at ${cafe.name}`,
      `Vendors fold up their tents in ${hubName} and gather at ${cafe.name}, where ${pair} wind down over late-night coffee.`,
      ['cafe', 'bakery', 'bar'],
      cafe.name,
      1,
      21 * HOUR + 30,
    ),
  ];
}

/**
 * Multi-day hub storyline: "Neighborhood Book & Care Drive"
 * Drop-off boxes → counter overflow → sorting afternoon → block thank-you gathering.
 */
export function bookAndCareDriveBeats(
  hubName: string,
  libraryOrHall: { name: string },
  cafe: { name: string },
  park: { name: string },
  cast: Participant[],
  startDay: number,
): Beat[] {
  const base = startDay * MINUTES_PER_DAY;
  const name = (i: number) => firstName(cast[i % Math.max(1, cast.length)]?.name ?? '');
  const pair = cast.length >= 2 ? `${name(0)} and ${name(1)}` : name(0) || 'volunteers';
  const trio =
    cast.length >= 3 ? `${name(0)}, ${name(1)} and ${name(2)}` : pair;
  const beat = (
    title: string,
    body: string,
    placeKinds: string[],
    place: string,
    dayOffset: number,
    at: number,
  ): Beat => ({
    title,
    body,
    placeKinds,
    places: [place],
    simMinuteDue: base + dayOffset * MINUTES_PER_DAY + at,
    status: 'due',
  });

  return [
    beat(
      `Neighborhood Book & Care Drive · drop-off boxes at ${libraryOrHall.name}`,
      `${pair} set out labeled drop-off boxes inside ${libraryOrHall.name} as ${hubName} regulars bring paperbacks, coats, and pantry staples.`,
      ['library', 'bookstore', 'community', 'office'],
      libraryOrHall.name,
      0,
      10 * HOUR,
    ),
    beat(
      `Neighborhood Book & Care Drive · afternoon bin at ${cafe.name}`,
      `The counter drop-off box at ${cafe.name} fills before mid-afternoon, and ${name(2)} carries an extra stack over to ${libraryOrHall.name}.`,
      ['cafe', 'bakery'],
      cafe.name,
      0,
      15 * HOUR + 30,
    ),
    beat(
      `Neighborhood Book & Care Drive · sorting afternoon at ${libraryOrHall.name}`,
      `${trio} clear the long tables at ${libraryOrHall.name} for the sorting afternoon, bundling books and care kits for ${hubName} blocks.`,
      ['library', 'bookstore', 'community', 'office'],
      libraryOrHall.name,
      1,
      14 * HOUR,
    ),
    beat(
      `Neighborhood Book & Care Drive · block thank-you gathering at ${park.name}`,
      `Volunteers and neighbors meet at ${park.name} for the block thank-you gathering in ${hubName}, led by ${pair}.`,
      ['park', 'community'],
      park.name,
      2,
      17 * HOUR + 30,
    ),
  ];
}

/**
 * E4 — candidates come straight out of the real social graph: the most *familiar* resident in
 * town (the one everybody already knows) runs against the best-liked resident (highest average
 * affinity). That contrast is what makes an election watchable, and it is 100% derived data.
 */
export function electionCandidates(
  rels: Pick<Doc<'relationships'>, 'aIdx' | 'bIdx' | 'affinity' | 'familiarity'>[],
  residents: { idx: number; name: string }[],
): [Participant, Participant] | null {
  const familiar = new Map<number, number>();
  const affinitySum = new Map<number, number>();
  const affinityCount = new Map<number, number>();
  for (const rel of rels) {
    for (const idx of [rel.aIdx, rel.bIdx]) {
      familiar.set(idx, (familiar.get(idx) ?? 0) + rel.familiarity);
      affinitySum.set(idx, (affinitySum.get(idx) ?? 0) + rel.affinity);
      affinityCount.set(idx, (affinityCount.get(idx) ?? 0) + 1);
    }
  }
  const nameOf = new Map(residents.map((r) => [r.idx, r.name]));
  const scored = [...familiar.keys()].filter((idx) => nameOf.has(idx));
  if (scored.length < 4) return null;
  scored.sort((a, b) => (familiar.get(b) ?? 0) - (familiar.get(a) ?? 0) || a - b);
  const best = scored[0];
  const avg = (idx: number) => (affinitySum.get(idx) ?? 0) / Math.max(1, affinityCount.get(idx) ?? 1);
  const rival = scored.filter((idx) => idx !== best).sort((a, b) => avg(b) - avg(a) || a - b)[0];
  if (rival === undefined) return null;
  return [
    { idx: best, name: nameOf.get(best) ?? '', hubSlug: '' },
    { idx: rival, name: nameOf.get(rival) ?? '', hubSlug: '' },
  ];
}

/** E4 — five town days: announce → two campaign stops → debate → vote + result. */
export function electionBeats(
  townName: string,
  candidates: [Participant, Participant],
  venues: { hall: { name: string }; market: { name: string }; cafe: { name: string } },
  startDay: number,
): Beat[] {
  const [a, b] = candidates;
  const base = startDay * MINUTES_PER_DAY;
  const beat = (
    title: string,
    body: string,
    placeKinds: string[],
    place: string,
    dayOffset: number,
    at: number,
  ): Beat => ({
    title,
    body,
    placeKinds,
    places: [place],
    simMinuteDue: base + dayOffset * MINUTES_PER_DAY + at,
    status: 'due',
  });

  return [
    beat(
      `${firstName(a.name)} and ${firstName(b.name)} file papers for mayor of ${townName}`,
      `Both names go on the board at ${venues.hall.name}: ${a.name} versus ${b.name}. The sidewalk outside is already arguing about it.`,
      ['office', 'community', 'culture'],
      venues.hall.name,
      0,
      9 * HOUR + 30,
    ),
    beat(
      `${firstName(a.name)} works the lunch crowd at ${venues.market.name}`,
      `${a.name} spends the lunch hour outside ${venues.market.name} shaking hands, while ${b.name} works the same block an hour later.`,
      ['market', 'grocery'],
      venues.market.name,
      1,
      12 * HOUR,
    ),
    beat(
      `${firstName(a.name)} and ${firstName(b.name)} take the evening shift at ${venues.cafe.name}`,
      `The ${townName} race lands at ${venues.cafe.name}: ${a.name} near the window, ${b.name} working the counter line.`,
      ['cafe', 'bakery'],
      venues.cafe.name,
      2,
      18 * HOUR,
    ),
    beat(
      `Mayor's debate at ${venues.hall.name}`,
      `${a.name} and ${b.name} take questions in the same room at ${venues.hall.name}, and the room is standing at the back.`,
      ['office', 'community', 'culture'],
      venues.hall.name,
      3,
      19 * HOUR,
    ),
    beat(
      `${townName} votes: {winner} takes it {votesA}–{votesB}`,
      `Voters in ${townName} went {votesA} to {votesB} for {winner}; the numbers are read out at ${venues.hall.name}.`,
      ['office', 'community', 'culture'],
      venues.hall.name,
      4,
      20 * HOUR,
    ),
  ];
}

/** Deterministic tally over the real affinity graph: how a town would actually vote. */
export function tallyElection(
  rels: Pick<Doc<'relationships'>, 'aIdx' | 'bIdx' | 'affinity' | 'familiarity'>[],
  voters: { idx: number }[],
  a: Participant,
  b: Participant,
): { votesA: number; votesB: number; winner: Participant; total: number } {
  // Affinity decides, familiarity breaks near-ties, so votes rarely land on an exact draw.
  const affinity = new Map<string, number>();
  const familiar = new Map<string, number>();
  for (const rel of rels) {
    affinity.set(`${rel.aIdx}:${rel.bIdx}`, rel.affinity);
    affinity.set(`${rel.bIdx}:${rel.aIdx}`, rel.affinity);
    familiar.set(`${rel.aIdx}:${rel.bIdx}`, rel.familiarity);
    familiar.set(`${rel.bIdx}:${rel.aIdx}`, rel.familiarity);
  }
  const score = (voterIdx: number, candidateIdx: number) =>
    (affinity.get(`${voterIdx}:${candidateIdx}`) ?? 0) * 1000 +
    (familiar.get(`${voterIdx}:${candidateIdx}`) ?? 0);

  let votesA = 0;
  let votesB = 0;
  for (const voter of voters) {
    if (voter.idx === a.idx || voter.idx === b.idx) continue;
    const toA = score(voter.idx, a.idx);
    const toB = score(voter.idx, b.idx);
    if (toA === toB) {
      // Still undecided: split on ballot order, deterministically.
      if (voter.idx % 2 === 0) votesA++;
      else votesB++;
    } else if (toA > toB) votesA++;
    else votesB++;
  }

  // A drawn vote is broken by how well known each candidate already is in town.
  let winner = votesA >= votesB ? a : b;
  if (votesA === votesB) {
    const townFamiliarity = (idx: number) =>
      rels.reduce((sum, rel) => sum + (rel.aIdx === idx ? rel.familiarity : 0) + (rel.bIdx === idx ? rel.familiarity : 0), 0);
    const famA = townFamiliarity(a.idx);
    const famB = townFamiliarity(b.idx);
    winner = famA === famB ? (a.idx <= b.idx ? a : b) : famA > famB ? a : b;
  }
  return { votesA, votesB, winner, total: votesA + votesB };
}

async function seedElection(
  ctx: { db: any },
  hub: Doc<'hubs'>,
  simMin: number,
  now: number,
): Promise<string | null> {
  const rels: Doc<'relationships'>[] = await ctx.db
    .query('relationships')
    .withIndex('hub', (q: any) => q.eq('hubSlug', hub.slug))
    .take(400);
  if (rels.length < 12) return null;
  const roster: Doc<'townsfolk'>[] = await ctx.db
    .query('townsfolk')
    .withIndex('hub', (q: any) => q.eq('hubSlug', hub.slug))
    .take(400);
  if (roster.length < 6) return null;

  const picked = electionCandidates(rels, roster.map((r) => ({ idx: r.idx, name: r.name })));
  if (!picked) return null;
  const candidates: [Participant, Participant] = [
    { ...picked[0], hubSlug: hub.slug },
    { ...picked[1], hubSlug: hub.slug },
  ];

  const hall = placeInPriority(hub, ['office', 'community', 'culture'], hub.order * 3.1 + 5);
  const market = placeInPriority(hub, ['market', 'grocery'], hub.order * 4.3 + 6);
  const cafe = placeInPriority(hub, ['cafe', 'bakery'], hub.order * 5.9 + 7);
  if (!hall || !market || !cafe) return null;

  const nowMin = minuteOfDay(simMin);
  const startDay = nowMin < 14 * HOUR ? dayOf(simMin) : dayOf(simMin) + 1;
  const beats = electionBeats(hub.name, candidates, { hall, market, cafe }, startDay);
  const endSimMinute = (startDay + 5) * MINUTES_PER_DAY - 1;

  await ctx.db.insert('geoStorylines', {
    hubSlug: hub.slug,
    hubName: hub.name,
    title: `Mayor's race · ${hub.name}`,
    kind: 'election',
    phase: 'active',
    beatIndex: 0,
    beats,
    participants: candidates,
    startSimMinute: simMin,
    endSimMinute,
    activeUntil: now + Math.max(HOUR, endSimMinute - simMin) * 60_000,
    createdAt: now,
    updatedAt: now,
  });
  return `Mayor's race · ${hub.name}`;
}

/**
 * Called once, when the results beat fires: tally the real affinity graph, name the winner in the
 * event text, hand the winner a goal that matches what just happened, and file campaign posts it
 * can point back to.
 */
async function resolveElection(
  ctx: { db: any },
  hub: Doc<'hubs'>,
  storyline: Storyline,
  simMin: number,
  now: number,
): Promise<{ tokens: Record<string, string>; posts: number }> {
  const [a, b] = storyline.participants;
  if (!a || !b) return { tokens: {}, posts: 0 };
  const rels: Doc<'relationships'>[] = await ctx.db
    .query('relationships')
    .withIndex('hub', (q: any) => q.eq('hubSlug', hub.slug))
    .collect();
  const roster: Doc<'townsfolk'>[] = await ctx.db
    .query('townsfolk')
    .withIndex('hub', (q: any) => q.eq('hubSlug', hub.slug))
    .take(400);

  const result = tallyElection(
    rels,
    roster.map((r) => ({ idx: r.idx })),
    a,
    b,
  );
  const winner = result.winner;
  const winnerDoc = roster.find((r) => r.idx === winner.idx) ?? null;
  if (winnerDoc) {
    await ctx.db.patch(winnerDoc._id, {
      currentGoal: `Hold ${hub.city} together as its next mayor — the town just voted for it.`,
    });
  }

  // The goal alone is fragile: the evolving-goals cron (B2) rewrites `currentGoal` from recent
  // memories, so the result is also written into the stream at importance 8. That keeps the win
  // alive in later dialogue instead of being overwritten by the next goal tick.
  for (const candidate of [a, b]) {
    await ctx.db.insert('geoMemories', {
      hubSlug: hub.slug,
      idx: candidate.idx,
      kind: 'event',
      text:
        `${hub.name} voted ${result.votesA}–${result.votesB}; ${winner.name} is the town's next mayor.`,
      importance: 8,
      placeName: hub.name,
      simMinute: simMin,
      createdAt: now,
    });
  }

  // Campaign artifacts are real `feedPosts` rows (kind 'news'), one per candidate per beat.
  let posts = 0;
  for (const candidate of [a, b]) {
    const doc = roster.find((r) => r.idx === candidate.idx);
    await ctx.db.insert('feedPosts', {
      hubSlug: hub.slug,
      hubName: hub.name,
      idx: candidate.idx,
      channelNumber: doc?.channelNumber ?? 0,
      authorName: candidate.name,
      kind: 'news',
      placeName: 'the campaign trail',
      text: `${candidate.name} closes out the ${hub.name} mayor's race on ${result.votesA + result.votesB} votes cast.`,
      simMinute: simMin,
      createdAt: now,
    });
    posts++;
  }

  return {
    tokens: {
      winner: winner.name,
      votesA: String(result.votesA),
      votesB: String(result.votesB),
      tally: `${result.votesA}–${result.votesB}`,
    },
    posts,
  };
}

/** Town-wide mystery: same three beats, played at each town's own library → café → museum. */
export function mysteryBeats(startDay: number): Beat[] {
  const base = startDay * MINUTES_PER_DAY;
  const beat = (title: string, body: string, placeKinds: string[], dayOffset: number, at: number): Beat => ({
    title,
    body,
    placeKinds,
    places: [],
    simMinuteDue: base + dayOffset * MINUTES_PER_DAY + at,
    status: 'due',
  });
  return [
    beat(
      'A box of unlabelled photographs turns up at {venue}',
      'A shoebox of old photographs with no names on them is found at {venue}; nobody in {town} recognizes the street corner in the first one.',
      ['library', 'bookstore'],
      0,
      15 * HOUR,
    ),
    beat(
      'The photographs go up on the corkboard at {venue}',
      'Copies of the photographs are pinned up at {venue} so people can stand and argue about who is in them.',
      ['cafe', 'bakery'],
      1,
      12 * HOUR,
    ),
    beat(
      'The last photograph is placed at {venue}',
      'The final photograph is matched to a street people still walk in {town}, and {venue} keeps the box on display.',
      ['museum', 'culture', 'library'],
      1,
      18 * HOUR + 30,
    ),
  ];
}

async function seedFestival(
  ctx: { db: any },
  hub: Doc<'hubs'>,
  simMin: number,
  now: number,
): Promise<string | null> {
  const roster: Doc<'townsfolk'>[] = await ctx.db
    .query('townsfolk')
    .withIndex('hub', (q: any) => q.eq('hubSlug', hub.slug))
    .take(400);
  if (roster.length < 6) return null;

  const market = placeInPriority(hub, ['market', 'grocery', 'shop'], hub.order * 2.1 + 1);
  const park = placeInPriority(hub, ['park'], hub.order * 3.3 + 2);
  const hall = placeInPriority(hub, ['office', 'culture', 'community'], hub.order * 4.5 + 3);
  if (!market || !park || !hall) return null;

  const cast = castFor(hub, roster, [market.name, park.name, hall.name], MAX_CAST, hub.order * 6.1);
  // A festival needs a crowd that the town's own schedules actually send to these venues.
  if (cast.length < 4) return null;

  const brand = festivalBrand(hub);
  const nowMin = minuteOfDay(simMin);
  const startDay = nowMin < 16 * HOUR ? dayOf(simMin) : dayOf(simMin) + 1;
  const beats = festivalBeats(brand, market, park, hall, cast, startDay);
  const endSimMinute = (startDay + 3) * MINUTES_PER_DAY - 1;

  await ctx.db.insert('geoStorylines', {
    hubSlug: hub.slug,
    hubName: hub.name,
    title: `${brand} · 3 days in ${hub.name}`,
    kind: 'festival',
    phase: 'active',
    beatIndex: 0,
    beats,
    participants: cast,
    startSimMinute: simMin,
    endSimMinute,
    activeUntil: now + Math.max(HOUR, endSimMinute - simMin) * 60_000,
    createdAt: now,
    updatedAt: now,
  });
  return `${brand} · ${hub.name}`;
}

async function seedNightMarket(
  ctx: { db: any },
  hub: Doc<'hubs'>,
  simMin: number,
  now: number,
): Promise<string | null> {
  const roster: Doc<'townsfolk'>[] = await ctx.db
    .query('townsfolk')
    .withIndex('hub', (q: any) => q.eq('hubSlug', hub.slug))
    .take(400);
  if (roster.length < 6) return null;

  const market = placeInPriority(hub, ['market', 'grocery', 'shop'], hub.order * 2.7 + 11);
  const cafe = placeInPriority(hub, ['cafe', 'bakery', 'bar'], hub.order * 3.9 + 12);
  const park = placeInPriority(hub, ['park', 'culture', 'community'], hub.order * 5.1 + 13);
  if (!market || !cafe || !park) return null;

  const cast = castFor(hub, roster, [market.name, cafe.name, park.name], MAX_CAST, hub.order * 7.3);
  if (cast.length < 3) return null;

  const nowMin = minuteOfDay(simMin);
  const startDay = nowMin < 16 * HOUR ? dayOf(simMin) : dayOf(simMin) + 1;
  const beats = nightMarketBeats(hub.name, market, cafe, park, cast, startDay);
  const endSimMinute = (startDay + 2) * MINUTES_PER_DAY - 1;

  await ctx.db.insert('geoStorylines', {
    hubSlug: hub.slug,
    hubName: hub.name,
    title: `Evening Makers & Street Market · ${hub.name}`,
    kind: 'festival',
    phase: 'active',
    beatIndex: 0,
    beats,
    participants: cast,
    startSimMinute: simMin,
    endSimMinute,
    activeUntil: now + Math.max(HOUR, endSimMinute - simMin) * 60_000,
    createdAt: now,
    updatedAt: now,
  });
  return `Evening Makers & Street Market · ${hub.name}`;
}

async function seedBookAndCareDrive(
  ctx: { db: any },
  hub: Doc<'hubs'>,
  simMin: number,
  now: number,
): Promise<string | null> {
  const roster: Doc<'townsfolk'>[] = await ctx.db
    .query('townsfolk')
    .withIndex('hub', (q: any) => q.eq('hubSlug', hub.slug))
    .take(400);
  if (roster.length < 6) return null;

  const libraryOrHall = placeInPriority(
    hub,
    ['library', 'bookstore', 'community', 'office', 'culture'],
    hub.order * 3.5 + 17,
  );
  const cafe = placeInPriority(hub, ['cafe', 'bakery'], hub.order * 4.7 + 18);
  const park = placeInPriority(hub, ['park', 'community'], hub.order * 6.1 + 19);
  if (!libraryOrHall || !cafe || !park) return null;

  const cast = castFor(
    hub,
    roster,
    [libraryOrHall.name, cafe.name, park.name],
    MAX_CAST,
    hub.order * 8.9,
  );
  if (cast.length < 3) return null;

  const nowMin = minuteOfDay(simMin);
  const startDay = nowMin < 14 * HOUR ? dayOf(simMin) : dayOf(simMin) + 1;
  const beats = bookAndCareDriveBeats(hub.name, libraryOrHall, cafe, park, cast, startDay);
  const endSimMinute = (startDay + 3) * MINUTES_PER_DAY - 1;

  await ctx.db.insert('geoStorylines', {
    hubSlug: hub.slug,
    hubName: hub.name,
    title: `Neighborhood Book & Care Drive · ${hub.name}`,
    kind: 'festival',
    phase: 'active',
    beatIndex: 0,
    beats,
    participants: cast,
    startSimMinute: simMin,
    endSimMinute,
    activeUntil: now + Math.max(HOUR, endSimMinute - simMin) * 60_000,
    createdAt: now,
    updatedAt: now,
  });
  return `Neighborhood Book & Care Drive · ${hub.name}`;
}

async function seedMystery(
  ctx: { db: any },
  hubs: Doc<'hubs'>[],
  simMin: number,
  now: number,
): Promise<string | null> {
  const cast: Participant[] = [];
  let picked = 0;
  for (const hub of hubs) {
    if (picked >= 4) break;
    const library = placeInPriority(hub, ['library', 'bookstore'], hub.order * 5.7 + 1);
    const cafe = placeInPriority(hub, ['cafe', 'bakery'], hub.order * 6.3 + 2);
    const hall = placeInPriority(hub, ['museum', 'culture', 'library'], hub.order * 7.1 + 3);
    if (!library || !cafe || !hall) continue;
    const roster: Doc<'townsfolk'>[] = await ctx.db
      .query('townsfolk')
      .withIndex('hub', (q: any) => q.eq('hubSlug', hub.slug))
      .take(200);
    const two = castFor(hub, roster, [library.name, cafe.name, hall.name], 2, hub.order * 9.3);
    if (two.length < 2) continue;
    cast.push(...two);
    picked++;
  }
  if (picked < 2) return null;

  const startDay = minuteOfDay(simMin) < 15 * HOUR ? dayOf(simMin) : dayOf(simMin) + 1;
  const beats = mysteryBeats(startDay);
  const endSimMinute = (startDay + 2) * MINUTES_PER_DAY - 1;

  await ctx.db.insert('geoStorylines', {
    hubSlug: null,
    hubName: 'Carolinas network',
    title: 'The box of photographs',
    kind: 'mystery',
    phase: 'active',
    beatIndex: 0,
    beats,
    participants: cast,
    startSimMinute: simMin,
    endSimMinute,
    activeUntil: now + Math.max(HOUR, endSimMinute - simMin) * 60_000,
    createdAt: now,
    updatedAt: now,
  });
  return 'The box of photographs';
}

/** Turn a beat into a real townEvent at a real place, plus memories for the cast standing there. */
async function fireBeat(
  ctx: { db: any },
  storyline: Storyline,
  beatIndex: number,
  simMin: number,
  now: number,
  hubs: Doc<'hubs'>[],
): Promise<{ beatTitle: string; finished: boolean } | null> {
  const beat = storyline.beats[beatIndex];
  if (!beat) return null;

  const scoped = storyline.hubSlug;
  const targets = scoped ? hubs.filter((hub) => hub.slug === scoped) : hubs;
  let fired = 0;
  let firstEventId: Id<'townEvents'> | undefined;

  for (const hub of targets) {
    const venue =
      beat.places[0] ?? placeInPriority(hub, beat.placeKinds, hub.order * 11.3 + beatIndex * 3.1)?.name ?? '';
    if (!venue) continue;

    const cast = storyline.participants.filter((p) => p.hubSlug === hub.slug);
    if (scoped && !cast.length) continue;

    // E4 — the results beat is resolved against the real affinity graph before it airs, so the
    // headline carries the actual tally and the winner's goal changes because of it.
    const needsTally = /\{(winner|votesA|votesB|tally)\}/.test(beat.title + beat.body);
    let tokens: Record<string, string> = {};
    if (needsTally && storyline.kind === 'election') {
      const resolved = await resolveElection(ctx, hub, storyline, simMin, now);
      tokens = resolved.tokens;
    }

    const fill = (text: string) => {
      let out = text.replace(/\{venue\}/g, venue).replace(/\{town\}/g, hub.name);
      for (const [key, value] of Object.entries(tokens)) out = out.split(`{${key}}`).join(value);
      return out;
    };
    const title = fill(beat.title);
    const body = fill(beat.body);

    const eventId = await ctx.db.insert('townEvents', {
      hubSlug: hub.slug,
      hubName: hub.name,
      title,
      description: `${body} (${storyline.title})`,
      kind: 'storyline',
      placeName: venue,
      activeUntil: now + BEAT_LIVE_MS,
      createdAt: now,
    });
    firstEventId ??= eventId;

    const venuePlace = hub.places.find((place) => place.name === venue);
    for (const person of cast.slice(0, MAX_CAST)) {
      await ctx.db.insert('geoMemories', {
        hubSlug: person.hubSlug,
        idx: person.idx,
        kind: 'event',
        text: `${title} — ${body}`.slice(0, 240),
        importance: 6,
        placeName: venue,
        simMinute: simMin,
        createdAt: now,
      });
    }
    // The beat does not only write a memory: it moves the cast to the venue.
    // Only the resolved hub place can host them, never a bare name with no coordinates.
    if (venuePlace) {
      await parkCast(ctx, {
        cast: cast.slice(0, MAX_CAST),
        kind: 'storyline-beat',
        venue: venuePlace,
        reason: title,
        sourceId: String(storyline._id),
        simMinute: simMin,
        now,
      });
    }

    // Campaign artifacts: every election beat except the result files one post per candidate.
    if (storyline.kind === 'election' && !needsTally) {
      for (const candidate of storyline.participants.slice(0, 2)) {
        const doc = await residentFor(ctx, hub.slug, candidate.idx);
        await ctx.db.insert('feedPosts', {
          hubSlug: hub.slug,
          hubName: hub.name,
          idx: candidate.idx,
          channelNumber: doc?.channelNumber ?? 0,
          authorName: candidate.name,
          kind: 'news',
          placeName: venue,
          text: `${candidate.name} is on the ballot for mayor of ${hub.name} and working ${venue} today.`,
          simMinute: simMin,
          createdAt: now,
        });
      }
    }
    fired++;
  }

  if (!fired) return null;

  const beats: Beat[] = storyline.beats.map((b, i) =>
    i === beatIndex ? { ...b, status: 'done', doneAtSimMinute: simMin, eventId: firstEventId } : b,
  );
  const finished = beats.every((b) => b.status !== 'due');
  await ctx.db.patch(storyline._id, {
    beats,
    beatIndex: Math.max(storyline.beatIndex, beatIndex + 1),
    phase: finished ? 'complete' : 'active',
    updatedAt: now,
  });
  return { beatTitle: beat.title, finished };
}

async function expire(ctx: { db: any }, storyline: Storyline, now: number) {
  const beats: Beat[] = storyline.beats.map((b) =>
    b.status === 'due' ? { ...b, status: 'skipped' } : b,
  );
  await ctx.db.patch(storyline._id, { beats, phase: 'complete', updatedAt: now });
}

/**
 * The director tick (cron, every 30 minutes):
 *  1. advance every active storyline whose next beat is due (max one beat per storyline per tick),
 *  2. seed at most one new storyline, honouring the per-hub and town-wide caps.
 */
export const tick = internalMutation({
  args: {
    now: v.optional(v.number()),
    /** Operator knob (producer / verification): force one new storyline of this kind. */
    force: v.optional(v.union(v.literal('election'), v.literal('festival'), v.literal('mystery'))),
    /** Operator knob: restrict seeding to one hub. */
    hubSlug: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const now = args.now ?? Date.now();
    // The same clock the screen renders, so a beat's intent lines up with the town minute.
    const simMin = await currentSimMinute(ctx, now);

    const hubs = (await ctx.db.query('hubs').collect()).sort((a, b) => a.order - b.order);
    if (!hubs.length) return { ok: false, reason: 'no hubs' };

    const active = await ctx.db
      .query('geoStorylines')
      .withIndex('active', (q) => q.eq('phase', 'active'))
      .collect();

    const advanced: { title: string; beat: string }[] = [];
    const completed: string[] = [];

    for (const storyline of active) {
      if (simMin > storyline.endSimMinute) {
        await expire(ctx, storyline, now);
        completed.push(storyline.title);
        continue;
      }
      const due = storyline.beats.findIndex((b) => b.status === 'due' && b.simMinuteDue <= simMin);
      if (due === -1) continue;
      const result = await fireBeat(ctx, storyline, due, simMin, now, hubs);
      if (!result) continue;
      advanced.push({ title: storyline.title, beat: result.beatTitle });
      if (result.finished) completed.push(storyline.title);
    }

    // Re-read: the beats above may have completed a storyline, freeing a slot.
    const after = await ctx.db
      .query('geoStorylines')
      .withIndex('active', (q) => q.eq('phase', 'active'))
      .collect();
    const townWide = after.filter((s) => s.hubSlug === null).length;
    const day = dayOf(simMin);
    const offset = day % hubs.length;
    const rotation = [...hubs.slice(offset), ...hubs.slice(0, offset)];

    let seeded: string | null = null;
    const forced = args.force ?? null;
    const onlyHub = args.hubSlug ?? null;
    const freeHubs = rotation.filter(
      (hub) =>
        after.filter((s) => s.hubSlug === hub.slug).length < MAX_HUB_STORYLINES &&
        (!onlyHub || hub.slug === onlyHub),
    );
    // Election days: on every fifth town day the director tries to open a mayor's race first and
    // falls back to the rotating hub storyline candidates (festival, evening makers market,
    // neighborhood book & care drive) where no race can be cast.
    const hubStorySeeders = [seedFestival, seedNightMarket, seedBookAndCareDrive];
    if (forced === 'election' || forced === 'festival') {
      const seeder = forced === 'election' ? seedElection : seedFestival;
      for (const hub of freeHubs) {
        seeded = await seeder(ctx, hub, simMin, now);
        if (seeded) break;
      }
    } else {
      if (day % 5 === 0) {
        for (const hub of freeHubs) {
          seeded = await seedElection(ctx, hub, simMin, now);
          if (seeded) break;
        }
      }
      if (!seeded) {
        for (const hub of freeHubs) {
          const rot = (day + hub.order) % hubStorySeeders.length;
          const ordered = [...hubStorySeeders.slice(rot), ...hubStorySeeders.slice(0, rot)];
          for (const seeder of ordered) {
            seeded = await seeder(ctx, hub, simMin, now);
            if (seeded) break;
          }
          if (seeded) break;
        }
      }
    }
    if (!seeded && !forced && townWide < MAX_TOWN_WIDE && day % 2 === 0) {
      seeded = await seedMystery(ctx, hubs, simMin, now);
    }

    return {
      ok: true,
      simMinute: simMin,
      day,
      active: after.length + (seeded ? 1 : 0),
      advanced,
      completed,
      seeded,
    };
  },
});
