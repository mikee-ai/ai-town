/**
 * Universal Character Story & Full-Day Living Narrative Engine (`characterStories.ts`).
 *
 * Bridges the canonical Story Bible (`lifeShapes.ts`, `dayPlan.ts`, `arcVocab.ts`,
 * `01-human-texture.md`, `02-the-day.md`) with every resident's live schedule and
 * real co-scheduled neighbors across all 1,620 channels:
 *  - Zero invented people or venues: every co-star and crossing-paths regular is
 *    derived strictly from real `neighbors` whose `dayScheduleFor(n, day)` overlaps
 *    at the same real venue and time window.
 *  - Every channel (watched or freshly tuned) always has an active 4-chapter
 *    Primary Storyline + Secondary Subplot, rich Episode Title + Logline,
 *    grounded personal goal & unspoken friction, Dawn-to-Lights-Out story chapters,
 *    and ambient daily field notes/texts grounded in completed stops today.
 */

import {
  ARC_STAGES,
  KIND_META,
  arcProgress,
  arcTitle,
  isArcKind,
  stageNameFor,
  templateBeat,
  type ArcKind,
} from '../../convex/geo/arcVocab';
import { nightDutyFor } from '../../convex/geo/dayPlan';
import {
  dayScheduleFor,
  formatTownTime,
  isPerformanceHallName,
  isWorkingAtVenue,
  townDate,
  type AgentStatus,
  type DayStop,
} from '../../convex/geo/geometry';
import {
  deriveAspects,
  facetsFor,
  hashUnit,
  shapeFor,
  type BigFive,
  type LifeShape,
} from '../../convex/geo/lifeShapes';
import { fallbackEpisodeSubtitle, fallbackEpisodeTitle } from './episodeFallback';

export type StoryResidentInput = {
  idx: number;
  channelNumber: number;
  hubSlug: string;
  hubName: string;
  city?: string;
  state?: string;
  name: string;
  age: number;
  role: string;
  workplace: string;
  archetype?: string;
  traits: string[];
  bio: string;
  householdNote?: string;
  currentGoal?: string;
  favoritePlaceName?: string;
  color: string;
  avatar: string;
  homeName: string;
  day: DayStop[];
  weekendDay?: DayStop[];
};

export type StoryNeighborInput = {
  idx: number;
  channelNumber: number;
  name: string;
  role: string;
  color: string;
  avatar?: string;
  workplace?: string;
  homeName?: string;
  day?: DayStop[];
  weekendDay?: DayStop[];
};

export type LiveServerArc = {
  kind: string;
  title: string;
  stage?: number;
  stageName: string;
  totalStages?: number;
  progressPct?: number;
  progress?: number;
  latestBeat?: string;
  beat?: string;
  otherName?: string | null;
  partner?: { idx: number; name: string; channelNumber: number; avatar?: string; color: string } | null;
} | null;

export type LiveServerEpisode = {
  day: number;
  title: string;
  subtitle?: string;
} | null;

export type CrossingPathPerson = {
  idx: number;
  channelNumber: number;
  name: string;
  role: string;
  color: string;
  overlapMinutes: number;
  relationHint: string;
};

export type StoryArcCard = {
  kind: ArcKind;
  kindLabel: string;
  emoji: string;
  color: string;
  title: string;
  stage: number;
  totalStages: number;
  stageName: string;
  stages: string[];
  progressPct: number;
  latestBeat: string;
  partner: {
    idx: number;
    name: string;
    channelNumber: number;
    role: string;
    color: string;
    overlapPlace?: string;
  } | null;
  isLiveServer: boolean;
};

export type DayStoryChapter = {
  id: string;
  periodLabel: 'Overnight' | 'Dawn' | 'Morning' | 'Midday' | 'Afternoon' | 'Evening' | 'Late Night';
  startMin: number;
  endMin: number;
  timeRangeLabel: string;
  placeName: string;
  kind: string;
  isWork: boolean;
  isCurrent: boolean;
  isPast: boolean;
  progressPct: number;
  headline: string;
  narrative: string;
  crossingPaths: CrossingPathPerson[];
};

export type AmbientJournalEntry = {
  id: string;
  kind: 'note' | 'text' | 'thought';
  badgeLabel: string;
  timeLabel: string;
  placeName: string;
  text: string;
  withChannel?: number;
  withName?: string;
};

export type ResolvedCharacterStory = {
  lifeShape: LifeShape;
  bigFive: BigFive;
  topFacets: { name: string; score: number }[];
  groundedGoal: string;
  groundedSecret: string;
  weeklyAnchor: {
    dayLabel: string;
    title: string;
    detail: string;
    placeName: string;
  };
  nightDuty: {
    cause: string;
    summary: string;
  } | null;
  episode: {
    code: string;
    title: string;
    subtitle: string;
    actLabel: string;
    isLiveServer: boolean;
  };
  primaryArc: StoryArcCard;
  subplotArc: StoryArcCard;
  dayChapters: DayStoryChapter[];
  coLocatedNow: CrossingPathPerson[];
  ambientJournal: AmbientJournalEntry[];
};

const RECYCLED_SEED_GOALS = new Set([
  'save up for a trip along the carolina coast',
  'keep a consistent morning walking routine',
  'read two books a month',
  'host a small dinner for neighbors',
  'learn to bake sourdough from scratch',
]);

function isRecycledGoal(goal: string | undefined): boolean {
  if (!goal || goal.trim().length < 6) return true;
  const g = goal.trim().toLowerCase();
  if (RECYCLED_SEED_GOALS.has(g)) return true;
  if (
    /^(keep a steady morning walking routine across |finish a personal project outside of |become a regular at |get to know more neighbors along )/i.test(
      g,
    )
  ) {
    return true;
  }
  return false;
}

function isLegacyFallbackEpisodeTitle(title: string | undefined): boolean {
  if (!title) return true;
  const t = title.trim();
  return /^(Late Night in .+|The Busy Hour|Last Call Stories|Deadline Day in .+|Paperwork & Small Talk|The Nine-to-Five Episode|First Light Over .+|The Morning Shift|Open Before Sunrise|Around .+ on Foot|Small Town, Big Day|Getting to Know .+|A Day in .+|Life Goes On in .+|Just Another Day in .+|The .+ Daily)$/i.test(
    t,
  );
}

function buildGroundedGoal(res: StoryResidentInput, shape: LifeShape): string {
  if (!isRecycledGoal(res.currentGoal)) {
    return res.currentGoal!.trim();
  }
  const roleShort = res.role.split(' at ')[0].trim();
  const wp = res.workplace || res.hubName;
  const fav = res.favoritePlaceName || wp;
  const street = res.homeName.split('·')[0].trim();

  const byShape: Record<LifeShape['id'], string[]> = {
    returned: [
      `Settle into the ${roleShort} rhythm at ${wp} without unpacking the last taped box on ${street}`,
      `Prove moving back to ${res.hubName} was a choice, starting with steady hours at ${wp}`,
    ],
    departing: [
      `Save enough from shifts at ${wp} by spring while still showing up at ${fav}`,
      `Finish the transfer paperwork on ${street} before another promotion at ${wp} complicates leaving`,
    ],
    lifer: [
      `Keep ${wp} running the right way without explaining ${res.hubName} to another newcomer`,
      `Get the back-room project on ${street} past forty percent before winter`,
    ],
    carrying_a_number: [
      `Clear the running balance in the kitchen envelope through steady ${roleShort} weeks at ${wp}`,
      `Stay ahead of the monthly column on ${street} while keeping Tuesday coffee at ${fav}`,
    ],
    mismatched_gift: [
      `Finish building the real version of the project on ${street} after hours at ${wp}`,
      `Carve out uninterrupted bench time after ${wp} shifts to build something that lasts`,
    ],
    caretaker: [
      `Keep every appointment around ${res.hubName} on schedule and claim one quiet hour at ${fav}`,
      `Stay on top of the calls from ${street} without falling behind on ${roleShort} work at ${wp}`,
    ],
    last_of_it: [
      `Keep the standards at ${wp} intact and find someone steady enough to learn the ropes`,
      `Square away the back-drawer ledger at ${wp} before the next season turns in ${res.hubName}`,
    ],
    newcomer: [
      `Turn casual hellos around ${fav} and ${wp} into real standing plans in ${res.hubName}`,
      `Hang the last frames on ${street} and feel like a regular at ${fav}`,
    ],
    cold_war: [
      `Return the borrowed gear across ${res.hubName} without being the first one to blink`,
      `Keep the peace around ${wp} and ${fav} without revisiting a four-year-old argument`,
    ],
    invisible_engine: [
      `Train a reliable backup at ${wp} so one day off in ${res.hubName} doesn't unravel the list`,
      `Hand off at least one clipboard duty around ${wp} and enjoy a quiet cup at ${fav}`,
    ],
    restart_at_fifty: [
      `Finish the last certification module on ${street} and stop feeling like the newest hand at ${wp}`,
      `Master the new workflow at ${wp} one written page of notes at a time`,
    ],
    actually_fine: [
      `Keep the ${roleShort} work steady at ${wp} and catch the good evening hour near ${fav}`,
      `Take the unhurried loop past ${fav} after ${wp} and tinker on ${street} with zero deadline`,
    ],
  };

  const opts = byShape[shape.id];
  return opts[res.idx % opts.length];
}

function buildGroundedSecret(res: StoryResidentInput, shape: LifeShape): string {
  const street = res.homeName.split('·')[0].trim();
  const wp = res.workplace || res.hubName;
  return `Never brings up ${shape.cantSay} around ${wp}, and still has ${shape.unfinished} back on ${street}.`;
}

function periodForMinute(m: number): DayStoryChapter['periodLabel'] {
  if (m < 270) return 'Overnight';
  if (m < 420) return 'Dawn';
  if (m < 690) return 'Morning';
  if (m < 840) return 'Midday';
  if (m < 1035) return 'Afternoon';
  if (m < 1290) return 'Evening';
  return 'Late Night';
}

function findOverlapsForStop(
  resident: StoryResidentInput,
  stop: DayStop,
  neighbors: StoryNeighborInput[],
  day: number,
): CrossingPathPerson[] {
  if (stop.kind === 'home') return [];
  const results: CrossingPathPerson[] = [];
  for (const n of neighbors) {
    if (n.idx === resident.idx || !n.day || !n.day.length) continue;
    const nSched = dayScheduleFor(n as never, day);
    let overlap = 0;
    for (const ns of nSched) {
      if (ns.kind === 'home' || ns.placeName !== stop.placeName) continue;
      const start = Math.max(stop.arrive, ns.arrive);
      const end = Math.min(stop.depart, ns.depart);
      if (end > start) overlap += end - start;
    }
    if (overlap >= 10) {
      const sameWorkplace =
        Boolean(resident.workplace) &&
        (n.workplace === resident.workplace || n.role.toLowerCase().includes(stop.placeName.toLowerCase()));
      const nWorksThere = isWorkingAtVenue(n, stop.placeName, stop.kind);
      const relationHint = sameWorkplace
        ? `on shift together at ${stop.placeName}`
        : nWorksThere
          ? `working behind the counter at ${stop.placeName}`
          : overlap >= 45
            ? `shares the same ${periodForMinute(stop.arrive).toLowerCase()} window at ${stop.placeName}`
            : `crosses paths at ${stop.placeName}`;
      results.push({
        idx: n.idx,
        channelNumber: n.channelNumber,
        name: n.name,
        role: n.role,
        color: n.color,
        overlapMinutes: overlap,
        relationHint,
      });
    }
  }
  return results
    .sort((a, b) => b.overlapMinutes - a.overlapMinutes || a.idx - b.idx)
    .slice(0, 3);
}

function buildWeeklyAnchor(
  res: StoryResidentInput,
  sched: DayStop[],
  day: number,
  shape: LifeShape,
): ResolvedCharacterStory['weeklyAnchor'] {
  const dowLabel = townDate(day).label;
  const nonHome = sched.filter((s) => s.kind !== 'home');
  const eveningStop = [...nonHome].reverse().find((s) => s.arrive >= 960) ?? nonHome[nonHome.length - 1];
  const anchorPlace = eveningStop?.placeName ?? res.favoritePlaceName ?? res.workplace ?? res.hubName;
  const firstPlace = nonHome[0]?.placeName ?? anchorPlace;

  const map: Record<string, { title: string; detail: string; placeName: string }> = {
    Monday: {
      title: `Monday Reset at ${firstPlace}`,
      detail: `Setting the week's pace around ${firstPlace} while keeping ${shape.unfinished} off the table until evening.`,
      placeName: firstPlace,
    },
    Tuesday: {
      title: `Tuesday Regulars at ${anchorPlace}`,
      detail: `Standing Tuesday overlap at ${anchorPlace} - same corner, same dry catch-ups after the workday.`,
      placeName: anchorPlace,
    },
    Wednesday: {
      title: `Midweek Check-In Around ${anchorPlace}`,
      detail: `Splitting the week in half between ${res.workplace} and ${anchorPlace} before heading back to ${res.homeName.split('·')[0].trim()}.`,
      placeName: anchorPlace,
    },
    Thursday: {
      title: `Thursday Errand & Late Cup at ${anchorPlace}`,
      detail: `Clearing the week's loose ends around ${anchorPlace} so Friday doesn't back up.`,
      placeName: anchorPlace,
    },
    Friday: {
      title: isPerformanceHallName(anchorPlace)
        ? `Friday Live Show Night at ${anchorPlace}`
        : `Friday Night Out at ${anchorPlace}`,
      detail: isPerformanceHallName(anchorPlace)
        ? `Soundcheck gives way to a packed Friday room under the stage wash at ${anchorPlace}.`
        : `Letting the week unwind longer than usual with the Friday crowd at ${anchorPlace}.`,
      placeName: anchorPlace,
    },
    Saturday: {
      title: `Saturday Rounds Past ${anchorPlace}`,
      detail: `Unhurried weekend circuit from ${firstPlace} to ${anchorPlace} with time to linger.`,
      placeName: anchorPlace,
    },
    Sunday: {
      title: `Slow Sunday Loop & Early Supper`,
      detail: `Sleeping in past the weekday alarm, drifting by ${firstPlace}, and heading home early to reset.`,
      placeName: firstPlace,
    },
  };

  const entry = map[dowLabel] ?? map.Monday;
  return { dayLabel: dowLabel, ...entry };
}

function chapterHeadlineAndNarrative(
  res: StoryResidentInput,
  stop: DayStop,
  shape: LifeShape,
  crossing: CrossingPathPerson[],
): { headline: string; narrative: string; isWork: boolean } {
  const street = res.homeName.split('·')[0].trim();
  if (stop.kind === 'home') {
    const nd = nightDutyFor(res.idx);
    if (stop.arrive === 0 && nd && nd.windows.some((w) => w.where === 'home' && w.to <= 480)) {
      return {
        headline: `Awake Overnight on ${street}`,
        narrative: `Up in the quiet house (${nd.cause}) before morning routines start along ${street}.`,
        isWork: false,
      };
    }
    if (stop.arrive === 0) {
      return {
        headline: `Overnight & Morning Prep on ${street}`,
        narrative: `Rest on ${street}, then coffee on the counter and keys from the dish before stepping out.`,
        isWork: false,
      };
    }
    if (stop.arrive >= 1020) {
      return {
        headline: `Home for the Night on ${street}`,
        narrative: `Shoes off on ${street}, supper in the kitchen, and twenty quiet minutes around ${shape.unfinished} before lights out.`,
        isWork: false,
      };
    }
    return {
      headline: `Midday Reset on ${street}`,
      narrative: `Ducking back to ${street} between stops to drop bags and catch twenty quiet minutes.`,
      isWork: false,
    };
  }

  const isWork = isWorkingAtVenue(res, stop.placeName, stop.kind, stop.activity);
  const coNames = crossing.map((c) => c.name.split(' ')[0]);
  const coClause =
    coNames.length >= 2
      ? ` while crossing paths with ${coNames[0]} and ${coNames[1]}`
      : coNames.length === 1
        ? ` alongside ${coNames[0]}`
        : '';

  if (isWork) {
    if (isPerformanceHallName(stop.placeName, stop.kind)) {
      return {
        headline: `Show Shift at ${stop.placeName}`,
        narrative: `Working stage doors, floor sightlines, and live set cues at ${stop.placeName}${coClause}.`,
        isWork: true,
      };
    }
    const roleTitle = res.role.split(' at ')[0];
    return {
      headline: `On Shift at ${stop.placeName}`,
      narrative: `Handling ${roleTitle} duties from opening prep through the main rush at ${stop.placeName}${coClause}.`,
      isWork: true,
    };
  }

  if (isPerformanceHallName(stop.placeName, stop.kind)) {
    return {
      headline: `Live Set at ${stop.placeName}`,
      narrative: `Catching the live performance from the main floor in front of the stage at ${stop.placeName}${coClause}.`,
      isWork: false,
    };
  }

  const byKindHeadline: Record<string, string> = {
    cafe: `Coffee & Table Time at ${stop.placeName}`,
    bakery: `Warm Loaf & Counter Stop at ${stop.placeName}`,
    restaurant: stop.arrive < 960 ? `Midday Table at ${stop.placeName}` : `Supper Table at ${stop.placeName}`,
    bar: `Evening Round at ${stop.placeName}`,
    park: `Fresh-Air Loop at ${stop.placeName}`,
    library: `Quiet Stacks at ${stop.placeName}`,
    bookstore: `Shelf Browsing at ${stop.placeName}`,
    museum: `Gallery Walk at ${stop.placeName}`,
    culture: `Cultural Stop at ${stop.placeName}`,
    gym: `Training Session at ${stop.placeName}`,
    market: `Market Stalls at ${stop.placeName}`,
    grocery: `Grocery Aisle Run at ${stop.placeName}`,
    shop: `Counter & Errand Stop at ${stop.placeName}`,
    health: `Counter Pickup at ${stop.placeName}`,
    church: `Sanctuary Hour at ${stop.placeName}`,
    school: `Session at ${stop.placeName}`,
    hotel: `Lobby Meetup at ${stop.placeName}`,
    community: `Town Board & Tables at ${stop.placeName}`,
    office: `Appointment at ${stop.placeName}`,
    attraction: `Overlook Stop at ${stop.placeName}`,
  };

  return {
    headline: byKindHeadline[stop.kind] ?? `Stop at ${stop.placeName}`,
    narrative: `Stopping into ${stop.placeName}${coClause} (${formatTownTime(stop.arrive)} - ${formatTownTime(stop.depart)}) with ${shape.want} in the back of the mind.`,
    isWork: false,
  };
}

function buildDeterministicArcs(
  res: StoryResidentInput,
  dayChapters: DayStoryChapter[],
  neighbors: StoryNeighborInput[],
  day: number,
  liveArc?: LiveServerArc,
): { primaryArc: StoryArcCard; subplotArc: StoryArcCard } {
  const firstName = res.name.split(' ')[0];
  const firstVenueStop = dayChapters.find((c) => c.kind !== 'home')?.placeName;
  const wp =
    res.workplace && res.workplace !== res.hubName
      ? res.workplace
      : res.favoritePlaceName || firstVenueStop || res.hubName;
  const fav = res.favoritePlaceName || firstVenueStop || wp;

  // Gather real co-scheduled neighbors ranked by total daily overlap minutes
  type RankedPartner = { person: CrossingPathPerson; bestPlace: string; total: number };
  const partnerTotals = new Map<number, RankedPartner>();
  for (const ch of dayChapters) {
    for (const cp of ch.crossingPaths) {
      const prev = partnerTotals.get(cp.idx);
      if (prev) {
        prev.total += cp.overlapMinutes;
      } else {
        partnerTotals.set(cp.idx, { person: cp, bestPlace: ch.placeName, total: cp.overlapMinutes });
      }
    }
  }
  let rankedPartners: RankedPartner[] = [...partnerTotals.values()].sort(
    (a, b) => b.total - a.total || a.person.idx - b.person.idx,
  );

  // Fallback to a real neighbor in the same hub if schedule stops didn't overlap (still 100% real neighbor!)
  if (!rankedPartners.length && neighbors.length > 1) {
    const others = neighbors.filter((n) => n.idx !== res.idx);
    if (others.length) {
      const pick = others[(res.idx * 7 + 3) % others.length];
      rankedPartners = [
        {
          person: {
            idx: pick.idx,
            channelNumber: pick.channelNumber,
            name: pick.name,
            role: pick.role,
            color: pick.color,
            overlapMinutes: 15,
            relationHint: `neighbor around ${fav}`,
          },
          bestPlace: fav,
          total: 15,
        },
      ];
    }
  }

  const topPartner: RankedPartner | null = rankedPartners[0] ?? null;
  const duoKinds: ArcKind[] = ['friendship', 'romance', 'rivalry', 'family'];
  const soloKinds: ArcKind[] = ['career', 'creative', 'community', 'wellness'];

  const chosenDuoKind = duoKinds[(res.idx * 5 + 1) % duoKinds.length];
  const chosenSoloKind = soloKinds[(res.idx * 3 + 2) % soloKinds.length];

  // Stage advances slowly every 3 town days and cycles cleanly without ever "ending" the character's life
  const duoStage = Math.floor((day + res.idx) / 3) % 4;
  const soloStage = Math.floor((day + res.idx * 2 + 1) / 3) % 4;

  const makeCard = (
    kind: ArcKind,
    stage: number,
    partnerEntry: RankedPartner | null,
    place: string,
    seedOffset: number,
  ): StoryArcCard => {
    const meta = KIND_META[kind];
    const bFirst = partnerEntry ? partnerEntry.person.name.split(' ')[0] : null;
    const seed = res.idx * 13 + seedOffset;
    const title = arcTitle(kind, firstName, bFirst, seed);
    const stages = ARC_STAGES[kind];
    const stageName = stageNameFor(kind, stage);
    const latestBeat = templateBeat(kind, stage, firstName, bFirst, place);
    return {
      kind,
      kindLabel: meta.label,
      emoji: meta.emoji,
      color: meta.color,
      title,
      stage,
      totalStages: stages.length,
      stageName,
      stages,
      progressPct: arcProgress(stage, stages.length),
      latestBeat,
      partner: partnerEntry
        ? {
            idx: partnerEntry.person.idx,
            name: partnerEntry.person.name,
            channelNumber: partnerEntry.person.channelNumber,
            role: partnerEntry.person.role,
            color: partnerEntry.person.color,
            overlapPlace: partnerEntry.bestPlace,
          }
        : null,
      isLiveServer: false,
    };
  };

  const soloPlace = chosenSoloKind === 'career' ? wp : fav;
  const soloCard = makeCard(chosenSoloKind, soloStage, null, soloPlace, 1);
  const duoCard = topPartner
    ? makeCard(chosenDuoKind, duoStage, topPartner, topPartner.bestPlace, 2)
    : makeCard(soloKinds[(res.idx + 1) % soloKinds.length], (soloStage + 1) % 4, null, fav, 3);

  // Honor live server `geoArcs` row when available and sanitize any stale banned tokens
  if (liveArc) {
    const k: ArcKind = isArcKind(liveArc.kind) ? liveArc.kind : chosenSoloKind;
    const meta = KIND_META[k];
    const stages = ARC_STAGES[k];
    const inferredStageIdx =
      liveArc.stage !== undefined
        ? liveArc.stage
        : Math.max(0, stages.indexOf(liveArc.stageName));
    const resolvedStage = Math.max(0, Math.min(3, inferredStageIdx));
    const partnerByRef = liveArc.partner
      ? neighbors.find((n) => n.channelNumber === liveArc.partner!.channelNumber)
      : liveArc.otherName
        ? neighbors.find((n) => n.name.toLowerCase() === liveArc.otherName!.toLowerCase())
        : undefined;
    const rawBeat = liveArc.latestBeat ?? liveArc.beat ?? '';
    const partnerFirst =
      liveArc.partner?.name.split(' ')[0] ??
      (liveArc.otherName ? liveArc.otherName.split(' ')[0] : null);
    const hasTownAsPlaceBug = new RegExp(`\\bat\\s+${res.hubName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(rawBeat);
    const cleanBeat =
      rawBeat &&
      !hasTownAsPlaceBug &&
      !/finally|happily ever after|for the last time|never again/i.test(rawBeat)
        ? rawBeat
        : templateBeat(k, resolvedStage, firstName, partnerFirst, wp);
    const defaultServerTitle = arcTitle(k, firstName, partnerFirst);
    const upgradedServerTitle =
      liveArc.title === defaultServerTitle
        ? arcTitle(k, firstName, partnerFirst, res.idx * 13 + 7)
        : liveArc.title;
    const resolvedPartner = liveArc.partner
      ? {
          idx: liveArc.partner.idx,
          name: liveArc.partner.name,
          channelNumber: liveArc.partner.channelNumber,
          role: partnerByRef?.role ?? 'neighbor',
          color: liveArc.partner.color,
          overlapPlace: wp,
        }
      : partnerByRef
        ? {
            idx: partnerByRef.idx,
            name: partnerByRef.name,
            channelNumber: partnerByRef.channelNumber,
            role: partnerByRef.role,
            color: partnerByRef.color,
            overlapPlace: wp,
          }
        : null;
    const primaryFromServer: StoryArcCard = {
      kind: k,
      kindLabel: meta.label,
      emoji: meta.emoji,
      color: meta.color,
      title: upgradedServerTitle,
      stage: resolvedStage,
      totalStages: liveArc.totalStages || 4,
      stageName: liveArc.stageName || stageNameFor(k, resolvedStage),
      stages,
      progressPct: liveArc.progressPct ?? liveArc.progress ?? arcProgress(resolvedStage, 4),
      latestBeat: cleanBeat,
      partner: resolvedPartner,
      isLiveServer: true,
    };
    const secondary = primaryFromServer.partner ? soloCard : duoCard;
    return { primaryArc: primaryFromServer, subplotArc: secondary };
  }

  // Alternate whether interpersonal or craft/life-shape leads per resident so surfing channels feels varied
  if (res.idx % 2 === 0 && topPartner) {
    return { primaryArc: duoCard, subplotArc: soloCard };
  }
  return { primaryArc: soloCard, subplotArc: duoCard };
}

function buildAmbientJournal(
  res: StoryResidentInput,
  shape: LifeShape,
  dayChapters: DayStoryChapter[],
  nowMin: number,
  day: number,
  weather?: { tempF: number; condition: string; isRaining: boolean } | null,
): AmbientJournalEntry[] {
  const entries: AmbientJournalEntry[] = [];
  const street = res.homeName.split('·')[0].trim();
  const completedVenueChapters = dayChapters.filter((c) => c.kind !== 'home' && c.startMin <= nowMin);
  const firstVenue = completedVenueChapters[0] ?? dayChapters.find((c) => c.kind !== 'home');
  const recentVenue = completedVenueChapters[completedVenueChapters.length - 1] ?? firstVenue;

  // 1. Morning / weather / house note
  const wxPrefix = weather
    ? weather.isRaining
      ? `${Math.round(weather.tempF)}°F and rain along ${street}.`
      : `${Math.round(weather.tempF)}°F outside ${street}.`
    : `Quiet start along ${street}.`;
  entries.push({
    id: `amb-home-${day}-${res.idx}`,
    kind: 'note',
    badgeLabel: 'FIELD NOTE',
    timeLabel: formatTownTime(Math.min(nowMin, Math.max(390, (dayChapters[0]?.endMin ?? 450) - 18))),
    placeName: street,
    text: `${wxPrefix} Left ${shape.unfinished} where it was and headed out with ${shape.cannedBeats[res.idx % shape.cannedBeats.length].replace(/\.$/, '').toLowerCase()} on my mind.`,
  });

  // 2. Co-located neighbor text or venue observation
  const withPerson = recentVenue?.crossingPaths[0] ?? firstVenue?.crossingPaths[0];
  if (recentVenue && withPerson) {
    const theirFirst = withPerson.name.split(' ')[0];
    entries.push({
      id: `amb-text-${day}-${res.idx}`,
      kind: 'text',
      badgeLabel: `TEXT · ${theirFirst.toUpperCase()}`,
      timeLabel: formatTownTime(Math.min(nowMin, recentVenue.startMin + 12)),
      placeName: recentVenue.placeName,
      withChannel: withPerson.channelNumber,
      withName: withPerson.name,
      text: isPerformanceHallName(recentVenue.placeName, recentVenue.kind)
        ? `At ${recentVenue.placeName} near the stage floor if you're heading in before the next song.`
        : `At ${recentVenue.placeName} for a bit - swing by the counter if you're already on this block.`,
    });
  } else if (recentVenue) {
    entries.push({
      id: `amb-stop-${day}-${res.idx}`,
      kind: 'thought',
      badgeLabel: 'DIARY',
      timeLabel: formatTownTime(Math.min(nowMin, recentVenue.startMin + 14)),
      placeName: recentVenue.placeName,
      text: `${recentVenue.placeName} had a steady crowd today. ${shape.cannedBeats[(res.idx + day) % shape.cannedBeats.length]}`,
    });
  }

  return entries;
}

export function resolveCharacterStory(opts: {
  resident: StoryResidentInput;
  neighbors: StoryNeighborInput[];
  hubPlaces?: { id: string; name: string; kind: string }[];
  day: number;
  nowMin: number;
  status: AgentStatus;
  weather?: { tempF: number; condition: string; isRaining: boolean } | null;
  liveArc?: LiveServerArc;
  liveEpisode?: LiveServerEpisode;
}): ResolvedCharacterStory {
  const { resident, neighbors, day, nowMin, status, weather, liveArc, liveEpisode } = opts;
  const facets = facetsFor(resident.idx);
  const shape = facets.shape;
  const aspects = [...deriveAspects(facets.bigFive, resident.idx)]
    .sort((a, b) => b.score - a.score)
    .slice(0, 4);

  const groundedGoal = buildGroundedGoal(resident, shape);
  const groundedSecret = buildGroundedSecret(resident, shape);
  const sched = dayScheduleFor(resident as never, day);
  const weeklyAnchor = buildWeeklyAnchor(resident, sched, day, shape);

  const nd = nightDutyFor(resident.idx);
  const nightDuty = nd
    ? {
        cause: nd.cause,
        summary: nd.windows[0]?.activity ?? nd.cause,
      }
    : null;

  // Build Dawn-to-Lights-Out chapters with real crossing-paths neighbors
  const dayChapters: DayStoryChapter[] = sched.map((stop, i) => {
    const crossingPaths = findOverlapsForStop(resident, stop, neighbors, day);
    const meta = chapterHeadlineAndNarrative(resident, stop, shape, crossingPaths);
    const isCurrent =
      (status.state === 'at' && status.placeName === stop.placeName && nowMin >= stop.arrive - 20 && nowMin <= stop.depart + 20) ||
      (status.state === 'home' && stop.kind === 'home' && nowMin >= stop.arrive && nowMin < stop.depart);
    const isPast = !isCurrent && stop.depart <= nowMin;
    const progressPct = isCurrent
      ? Math.max(4, Math.min(98, Math.round(((nowMin - stop.arrive) / Math.max(1, stop.depart - stop.arrive)) * 100)))
      : isPast
        ? 100
        : 0;
    return {
      id: `ch-${i}-${stop.placeId}-${stop.arrive}`,
      periodLabel: periodForMinute(stop.arrive),
      startMin: stop.arrive,
      endMin: stop.depart,
      timeRangeLabel: `${formatTownTime(stop.arrive)} – ${formatTownTime(stop.depart)}`,
      placeName: stop.kind === 'home' ? resident.homeName.split('·')[0].trim() : stop.placeName,
      kind: stop.kind,
      isWork: meta.isWork,
      isCurrent,
      isPast,
      progressPct,
      headline: meta.headline,
      narrative: meta.narrative,
      crossingPaths,
    };
  });

  // Ensure exactly one chapter is marked `isCurrent` even while walking between two stops!
  if (dayChapters.length > 0 && !dayChapters.some((c) => c.isCurrent)) {
    const nextIdx = dayChapters.findIndex((c) => c.startMin >= nowMin);
    const pickIdx = nextIdx >= 0 ? nextIdx : dayChapters.length - 1;
    dayChapters[pickIdx].isCurrent = true;
    dayChapters[pickIdx].progressPct = status.state === 'walking' ? Math.round(status.progress * 100) : 50;
  }

  const currentChapter = dayChapters.find((c) => c.isCurrent);
  const coLocatedNow = currentChapter?.crossingPaths ?? [];

  const { primaryArc, subplotArc } = buildDeterministicArcs(resident, dayChapters, neighbors, day, liveArc);

  const epNum = Math.max(1, day + 1);
  const epTitle =
    liveEpisode?.title &&
    !/spending time at/i.test(liveEpisode.title) &&
    !isLegacyFallbackEpisodeTitle(liveEpisode.title)
      ? liveEpisode.title
      : fallbackEpisodeTitle(resident.hubName, resident, day);
  const epSub =
    liveEpisode?.subtitle && liveEpisode.subtitle.trim().length > 10
      ? liveEpisode.subtitle
      : fallbackEpisodeSubtitle(resident.hubName, resident, day);
  const actLabel =
    nowMin < 660
      ? 'Act I · Morning Opening'
      : nowMin < 1020
        ? 'Act II · Midday Shift & Errands'
        : nowMin < 1320
          ? 'Act III · Evening Turn'
          : 'Act IV · After Hours';

  const ambientJournal = buildAmbientJournal(resident, shape, dayChapters, nowMin, day, weather);

  return {
    lifeShape: shape,
    bigFive: facets.bigFive,
    topFacets: aspects,
    groundedGoal,
    groundedSecret,
    weeklyAnchor,
    nightDuty,
    episode: {
      code: `S1·E${epNum}`,
      title: epTitle,
      subtitle: epSub,
      actLabel,
      isLiveServer: Boolean(liveEpisode?.title),
    },
    primaryArc,
    subplotArc,
    dayChapters,
    coLocatedNow,
    ambientJournal,
  };
}
