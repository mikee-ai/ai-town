/**
 * B3 - Pure arc vocabulary for personal storylines (romance / career / rivalry /
 * family / creative / friendship / community / wellness). No Convex imports: safe
 * to unit test and import anywhere. Nothing fabricated: titles and template beats
 * only ever interpolate real resident first names and real place names supplied by
 * the caller, and obey canon Rule #17 ("nothing resolves" - zero finale cliches).
 */

export type ArcKind = 'romance' | 'career' | 'rivalry' | 'family' | 'creative' | 'friendship' | 'community' | 'wellness';

export const ARC_KINDS: ArcKind[] = [
  'romance',
  'career',
  'rivalry',
  'family',
  'creative',
  'friendship',
  'community',
  'wellness',
];

/** Four-stage chapter ladder per kind. Stage index 0..3; ongoing, grounded chapters. */
export const ARC_STAGES: Record<ArcKind, string[]> = {
  romance: ['a spark', 'lingering after hours', 'shared plans', 'saying it plain'],
  rivalry: ['thin politeness', 'same turf', 'words across the room', 'working truce'],
  career: ['extra hours', 'a snag in the plan', 'an opening', 'owning the room'],
  family: ['a quiet worry', 'cards on the table', 'showing up', 'steady ground'],
  creative: ['margin sketches', 'late-lamp drafts', 'showing one person', 'the real version'],
  friendship: ['same counter', 'the running joke', 'no-questions favor', 'standing Tuesday'],
  community: ['an offhand idea', 'clipboards & calls', 'chairs in the hall', 'part of the week'],
  wellness: ['early laces', 'the rainy-day test', 'second wind', 'built into the day'],
};

export const KIND_META: Record<ArcKind, { emoji: string; label: string; color: string }> = {
  romance: { emoji: '💞', label: 'Romance', color: '#e56b8c' },
  rivalry: { emoji: '⚡', label: 'Friction', color: '#e9b949' },
  career: { emoji: '💼', label: 'Work & Craft', color: '#5bc0eb' },
  family: { emoji: '🏡', label: 'Home Front', color: '#81b29a' },
  creative: { emoji: '🎨', label: 'Unfinished Work', color: '#c77dff' },
  friendship: { emoji: '🤝', label: 'Regulars', color: '#70e000' },
  community: { emoji: '🏘️', label: 'Town Life', color: '#ff9f1c' },
  wellness: { emoji: '🌿', label: 'Daily Rhythm', color: '#2ec4b6' },
};

export function isArcKind(kind: string): kind is ArcKind {
  return (ARC_KINDS as string[]).includes(kind);
}

/** Stage name for a kind/stage (defensive: falls back to the career ladder). */
export function stageNameFor(kind: string, stage: number): string {
  const stages = ARC_STAGES[isArcKind(kind) ? kind : 'career'];
  return stages[Math.max(0, Math.min(stage, stages.length - 1))];
}

/** 0–100 progress for a stage within its ladder. */
export function arcProgress(stage: number, stageCount = 4): number {
  return Math.round(((stage + 1) / stageCount) * 100);
}

const SEEDED_ARC_TITLES: Record<ArcKind, ((a: string, b: string) => string)[]> = {
  romance: [
    (a, b) => `Something Brewing: ${a} & ${b}`,
    (a, b) => `Two Cups Later: ${a} & ${b}`,
    (a, b) => `After Closing: ${a} & ${b}`,
    (a, b) => `Same Corner Table: ${a} & ${b}`,
    (a, b) => `The Long Walk Back: ${a} & ${b}`,
  ],
  rivalry: [
    (a, b) => `${a} vs. ${b}`,
    (a, b) => `Polite Distance: ${a} & ${b}`,
    (a, b) => `Two Ways to Run It: ${a} & ${b}`,
    (a, b) => `The Old Disagreement: ${a} & ${b}`,
    (a, b) => `Neither One Blinks: ${a} & ${b}`,
  ],
  career: [
    (a) => `The Next Step for ${a}`,
    (a) => `${a}'s Long Shift`,
    (a) => `How ${a} Runs the Floor`,
    (a) => `${a}'s Quiet Bid`,
    (a) => `Holding It Together: ${a}`,
  ],
  family: [
    (a, b) => `${a} & ${b}: Looking Out`,
    (a, b) => `Porch Light On: ${a} & ${b}`,
    (a, b) => `Checking In on ${b}: ${a}`,
    (a, b) => `Same Street, Long Memory: ${a} & ${b}`,
    (a, b) => `What ${a} Owes ${b}`,
  ],
  creative: [
    (a) => `${a}'s Side Project`,
    (a) => `${a}'s Unfinished Work`,
    (a) => `Twenty Minutes After Supper: ${a}`,
    (a) => `${a}'s Back-Table Notebook`,
    (a) => `Built by Hand: ${a}`,
  ],
  friendship: [
    (a, b) => `${a} & ${b}: Regulars`,
    (a, b) => `Saved Seat for ${b}: ${a}`,
    (a, b) => `Tuesday Habit: ${a} & ${b}`,
    (a, b) => `Half-Finished Sentences: ${a} & ${b}`,
    (a, b) => `Coffee Before Work: ${a} & ${b}`,
  ],
  community: [
    (a) => `${a} for the Block`,
    (a) => `${a}'s Clipboard`,
    (a) => `Who Keeps the Lights On: ${a}`,
    (a) => `${a} & the Notice Board`,
    (a) => `Showing Up Early: ${a}`,
  ],
  wellness: [
    (a) => `${a}'s Morning Routine`,
    (a) => `Before Town Wakes: ${a}`,
    (a) => `The Miles ${a} Keeps`,
    (a) => `Rain or Clear: ${a}`,
    (a) => `${a}'s Good Hour`,
  ],
};

/**
 * Deterministic TV-flavored arc title from real first names only.
 * Preserves exact 3-arg defaults while supporting an optional integer `seed` for rich variety.
 */
export function arcTitle(kind: ArcKind, aFirst: string, bFirst: string | null, seed?: number): string {
  const B = bFirst ?? 'Town';
  const variants = SEEDED_ARC_TITLES[kind] ?? SEEDED_ARC_TITLES.career;
  if (seed === undefined) {
    return variants[0](aFirst, B);
  }
  const idx = ((Math.floor(seed) % variants.length) + variants.length) % variants.length;
  return variants[idx](aFirst, B);
}

/**
 * Deterministic fallback beat - the scene text injected into the next real
 * conversation. `place` must be a real place name (workplace / favorite place);
 * `bFirst` is null for solo career/creative/community/wellness arcs.
 * Every capitalized word is either in COMMON_CAPS or a supplied name/place.
 */
export function templateBeat(
  kind: ArcKind,
  stage: number,
  aFirst: string,
  bFirst: string | null,
  place: string,
): string {
  const P = place || 'around town';
  const B = bFirst ?? 'a neighbor';
  const s = Math.max(0, Math.min(3, stage));
  switch (kind) {
    case 'romance':
      return [
        `${aFirst} keeps finding small reasons to linger at ${P} whenever ${B} walks in, and ${B} has started timing the overlap.`,
        `${aFirst} asks ${B} to grab coffee near ${P} after the rush, playing it casual and fooling nobody.`,
        `${aFirst} and ${B} make plans around ${P} that feel like more than habit, though neither puts a label on it yet.`,
        `${aFirst} tells ${B} plainly outside ${P} that this stopped feeling casual weeks ago, leaving the next move open.`,
      ][s];
    case 'rivalry':
      return [
        `${aFirst} and ${B} keep rubbing each other the wrong way at ${P}, and the polite small talk is wearing thin.`,
        `${aFirst} and ${B} end up eyeing the same slot at ${P}, and neither one steps aside first.`,
        `${aFirst} says out loud what regulars around ${P} have been noticing, and ${B} answers in three dry words.`,
        `${aFirst} and ${B} settle into a working truce at ${P}, with real respect underneath the old friction.`,
      ][s];
    case 'career':
      return [
        `${aFirst} starts taking on the extra prep nobody asked for at ${P}, arriving seven minutes early and keeping notes.`,
        `${aFirst} watches a careful plan at ${P} hit a snag and spends the afternoon reworking the numbers by hand.`,
        `${aFirst} spots a real opening at ${P} during the busy hour and handles it without making a speech about it.`,
        `${aFirst} runs the floor at ${P} with steady authority, already eyeing the next thing that still needs fixing.`,
      ][s];
    case 'family':
      return [
        `${aFirst} notices something is weighing on ${B} near ${P} and keeps an eye out without prying.`,
        `${aFirst} and ${B} sit down at ${P} for an unhurried talk with the phones face-down on the table.`,
        `${aFirst} shows up for ${B} around ${P} when the schedule gets tight, no reminders needed.`,
        `${aFirst} and ${B} fall back into an easy shorthand around ${P}, trading errands like clockwork.`,
      ][s];
    case 'creative':
      return [
        `${aFirst} carries a pocket notebook into ${P}, sketching rough measurements whenever ten quiet minutes open up.`,
        `${aFirst} stays up past ten reworking one stubborn detail of the project before tomorrow's shift at ${P}.`,
        `${aFirst} shows an unfinished draft to a regular at ${P} and gets one honest, useful note back.`,
        `${aFirst} gets the piece working on the bench, already spotting two more tweaks to try after ${P}.`,
      ][s];
    case 'friendship':
      return [
        `${aFirst} and ${B} keep crossing paths at ${P} at the exact same hour and claim the corner seats.`,
        `${aFirst} and ${B} trade stories at ${P} and walk out with a dry running joke between them.`,
        `${aFirst} covers a small errand near ${P} for ${B} without waiting to be asked.`,
        `${aFirst} and ${B} turn their meetup at ${P} into the anchor of the week.`,
      ][s];
    case 'community':
      return [
        `${aFirst} mentions a practical neighborhood fix at ${P} and realizes three regulars had the same thought.`,
        `${aFirst} pins up notices and checks in with regulars around ${P} between errands.`,
        `${aFirst} watches neighbors trickle into ${P} a little late, carrying folding chairs and paper cups.`,
        `${aFirst} keeps the sign-up sheet going at ${P} so next week's turnout holds steady.`,
      ][s];
    case 'wellness':
      return [
        `${aFirst} laces up early and loops past ${P} before the morning commute fills the block.`,
        `${aFirst} hits a gray mid-week morning and still makes the stop at ${P} without talking it up.`,
        `${aFirst} notices the pace around ${P} feels steadier now, even with a stiff shoulder on cold mornings.`,
        `${aFirst} builds the loop past ${P} right into the day's rhythm and keeps going.`,
      ][s];
  }
}
