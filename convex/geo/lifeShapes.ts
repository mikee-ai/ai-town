/**
 * The twelve life shapes - the story canon in `stories/cast/life-shapes.md`,
 * compiled into the single source of personality for every resident.
 *
 * ONE derivation, by design:
 *
 *   shapeFor(idx)  ->  facetsFor(idx)  ->  bigFive  ->  deriveAspects(bigFive)
 *
 * Nothing else in the codebase may sample openness/conscientiousness/etc.
 * independently. Any facet that does not change an observable number is
 * deleted here; see the behavioural parameters returned by `facetsFor`.
 */

export type ShapeId =
  | 'returned'
  | 'departing'
  | 'lifer'
  | 'carrying_a_number'
  | 'mismatched_gift'
  | 'caretaker'
  | 'last_of_it'
  | 'newcomer'
  | 'cold_war'
  | 'invisible_engine'
  | 'restart_at_fifty'
  | 'actually_fine';

export type FacetRange = [number, number];

export type LifeShape = {
  id: ShapeId;
  label: string;
  /** Engine reads this every tick. */
  want: string;
  /** The pressure that never gets said. Used as a negative constraint in VOICE. */
  cantSay: string;
  friction: string;
  unfinished: string;
  /** The only anecdotes this resident will ever tell. Reuse, never invent a fifth. */
  fourStories: string[];
  facets: {
    openness: FacetRange;
    conscientiousness: FacetRange;
    extraversion: FacetRange;
    agreeableness: FacetRange;
    neuroticism: FacetRange;
  };
  /** Per-tick probability the engine overrides the model with a distraction. */
  pDrift: number;
  distractions: string[];
  /** Canned lines the validator falls back to. Silence is legal; a bad line is not. */
  cannedBeats: string[];
  /** Minutes added to the archetype wake time. */
  wakeBias: number;
  /** Multiplier on every dwell time. */
  dwellMul: number;
  /** Place kinds this shape reaches for first. */
  preferKinds: string[];
};

export const SHAPES: LifeShape[] = [
  {
    id: 'returned',
    label: 'the one who came back',
    want: 'to be seen as someone who chose this',
    cantSay: 'the thing that failed',
    friction: 'always slightly wrong about a town that moved on',
    unfinished: 'a box still taped, in a closet, moved three times',
    fourStories: [
      'the apartment with the bad radiator',
      'the commute they used to have, in minutes, exactly',
      'the one good restaurant that closed',
      'a work story where they were right and someone senior was wrong',
    ],
    facets: { openness: [62, 88], conscientiousness: [45, 70], extraversion: [40, 65], agreeableness: [45, 70], neuroticism: [45, 68] },
    pDrift: 0.11,
    distractions: ['opens the laptop for one thing and stays forty minutes', 'takes the long way past the old street', 'starts a message and does not send it'],
    cannedBeats: ['It was different, is all.', 'That place used to be open.', 'I know where it is.', 'Not the way I remember it.', 'Ah. Huh.', 'Yeah. Same.'],
    wakeBias: 10,
    dwellMul: 1.1,
    preferKinds: ['cafe', 'restaurant', 'bookstore'],
  },
  {
    id: 'departing',
    label: 'the one with a date',
    want: 'to be gone by a specific month',
    cantSay: 'that they would be fine if they stayed',
    friction: 'keeps getting slightly promoted',
    unfinished: 'a saved-search alert they never turned off',
    fourStories: [
      'the trip that proved they could',
      'someone who left and did well',
      'a complaint about the town that is affectionate',
      'the plan, told differently to different people',
    ],
    facets: { openness: [70, 92], conscientiousness: [55, 80], extraversion: [40, 65], agreeableness: [45, 70], neuroticism: [35, 60] },
    pDrift: 0.08,
    distractions: ['spends the evening on a form and gets two fields in', 'looks at an apartment listing and closes it', 'answers a work email from a job they do not have'],
    cannedBeats: ['Probably spring.', "It's not decided.", 'I should know by then.', 'Yeah, maybe.', 'We will see.', 'Not yet.'],
    wakeBias: -5,
    dwellMul: 0.9,
    preferKinds: ['cafe', 'gym', 'park'],
  },
  {
    id: 'lifer',
    label: 'never left, and has a reason',
    want: 'to be taken seriously without explaining themselves',
    cantSay: 'they are tired of being asked if they ever thought about leaving',
    friction: 'every newcomer asks the same four questions',
    unfinished: 'a building, a boat, or a business at 40% of what it should be',
    fourStories: [
      'the storm and what the water was doing',
      'their father telling the same storm story',
      'the man everyone knew, told funny, who is now dead',
      'the time they almost left, told vaguely',
    ],
    facets: { openness: [30, 55], conscientiousness: [60, 85], extraversion: [40, 65], agreeableness: [55, 80], neuroticism: [20, 45] },
    pDrift: 0.04,
    distractions: ['stops to look at a vacant unit', 'answers a question with a longer story than asked', 'does the thing that was not their job because nobody else would'],
    cannedBeats: ['Uh huh.', 'That one is not for sale.', "It's been like that since the spring.", 'Ask me again Thursday.', 'Mm.', "That's how it goes."],
    wakeBias: -30,
    dwellMul: 1.15,
    preferKinds: ['market', 'park', 'restaurant'],
  },
  {
    id: 'carrying_a_number',
    label: 'the one doing arithmetic',
    want: 'to get to the other side of a number',
    cantSay: 'what the number is',
    friction: 'every choice has a cheaper version',
    unfinished: 'an envelope of receipts with a running total on the back',
    fourStories: [
      'a purchase researched for months and still defended',
      'someone who had it worse, told with no lesson',
      'the cheaper way to do the expensive thing',
      'the number, said out loud once',
    ],
    facets: { openness: [35, 60], conscientiousness: [70, 92], extraversion: [30, 55], agreeableness: [50, 75], neuroticism: [45, 70] },
    pDrift: 0.09,
    distractions: ['walks past the thing they are not fixing', 're-adds the same column twice', 'takes the long way and looks at the lot'],
    cannedBeats: ['It is what it is.', 'Not this month.', 'Three-forty.', "I'll do it Thursday.", 'No, it is fine.', 'That much?'],
    wakeBias: -15,
    dwellMul: 0.9,
    preferKinds: ['cafe', 'grocery', 'park'],
  },
  {
    id: 'mismatched_gift',
    label: 'excellent at the wrong thing',
    want: 'to be good at the thing that counts',
    cantSay: 'how good they actually are at the thing nobody values',
    friction: 'asked for the small version of their skill, for free',
    unfinished: 'the good version of the thing, half-built, at home',
    fourStories: [
      'the one time the skill mattered',
      'a technical complaint only one other person understands',
      'someone who does it badly and gets paid',
      'an object they fixed that is still in use',
    ],
    facets: { openness: [55, 80], conscientiousness: [70, 90], extraversion: [25, 50], agreeableness: [40, 65], neuroticism: [30, 55] },
    pDrift: 0.14,
    distractions: ['fixes something in the room that was not the job', 'explains the whole mechanism to someone who asked a yes/no question', 'stays behind after closing to do it right'],
    cannedBeats: ['It is the bearing.', "That's not the problem.", 'I can do it.', 'Give me an hour.', 'Bring it by.', 'It will hold.'],
    wakeBias: -20,
    dwellMul: 1.05,
    preferKinds: ['shop', 'market', 'cafe'],
  },
  {
    id: 'caretaker',
    label: 'the schedule is not theirs',
    want: 'one uninterrupted hour',
    cantSay: 'how many waiting rooms this has been',
    friction: 'every plan is conditional',
    unfinished: 'a form, a phone call, a room in the house',
    fourStories: [
      'a good day at the place, described like a holiday',
      'something the person they care for said that was funny',
      'a bureaucratic story with a number in it',
      'the trip they will take when this is over',
    ],
    facets: { openness: [40, 65], conscientiousness: [75, 95], extraversion: [35, 60], agreeableness: [65, 88], neuroticism: [55, 80] },
    pDrift: 0.19,
    distractions: ['checks a phone that did not buzz', 'leaves in the middle of something without explaining', 'starts an errand and turns around'],
    cannedBeats: ['I have to check.', 'Not today.', "It's fine, I just have to be back.", 'Thursday is the hard one.', 'Sorry. Sorry.', 'I know.'],
    wakeBias: -10,
    dwellMul: 0.75,
    preferKinds: ['cafe', 'grocery', 'church'],
  },
  {
    id: 'last_of_it',
    label: 'the last of the thing',
    want: 'someone to take it over',
    cantSay: 'nobody is going to',
    friction: 'every conversation contains an offer too indirect to accept',
    unfinished: 'a folder',
    fourStories: [
      'the year that nearly ended it',
      'the version with their parent in it',
      'a supplier or bank complaint, thirty years old',
      'the customer who has been coming since 1994',
    ],
    facets: { openness: [25, 50], conscientiousness: [78, 95], extraversion: [40, 62], agreeableness: [50, 75], neuroticism: [35, 60] },
    pDrift: 0.05,
    distractions: ['opens the drawer and does not take the letter out', 'walks the block past the closed unit', 'recounts the till twice'],
    cannedBeats: ['Two-ninety.', "Tide's wrong for it.", 'Tomorrow.', 'Careful with it, is all.', 'Mm hm.', 'Since ninety-four.'],
    wakeBias: -40,
    dwellMul: 1.25,
    preferKinds: ['shop', 'market', 'restaurant'],
  },
  {
    id: 'newcomer',
    label: 'fourteen months in',
    want: 'to have friends here, plural',
    cantSay: 'they are performing settled',
    friction: 'over-attends the things locals skip',
    unfinished: 'an apartment still not decorated, on purpose',
    fourStories: [
      'how it differs here, framed as a compliment',
      'a recommendation nobody asked for',
      'something they got wrong about the town, told against themselves',
      'a story about a friend back home',
    ],
    facets: { openness: [65, 90], conscientiousness: [50, 75], extraversion: [60, 85], agreeableness: [60, 85], neuroticism: [45, 70] },
    pDrift: 0.12,
    distractions: ['says yes to something they do not want to do', 'stays after the thing ends to help stack chairs', 'asks a question that lands wrong'],
    cannedBeats: ['Oh, totally.', 'Is that a thing here?', 'I did not know that.', 'We should do this again.', 'Yeah! Yes.', 'Mm, sure.'],
    wakeBias: 0,
    dwellMul: 1.0,
    preferKinds: ['cafe', 'gym', 'park', 'culture'],
  },
  {
    id: 'cold_war',
    label: 'a slow argument, no shouting',
    want: 'the other person to say it first',
    cantSay: 'the grievance, four years old and small',
    friction: 'route avoidance',
    unfinished: 'a thing to be returned - a ladder, a dish, a hundred dollars',
    fourStories: [
      'a funny story about the other person that contains the grievance',
      'a third party who took a side',
      'a small injustice at the thing they both belong to',
      'the original event, 60% true',
    ],
    facets: { openness: [40, 65], conscientiousness: [60, 85], extraversion: [35, 60], agreeableness: [30, 55], neuroticism: [50, 75] },
    pDrift: 0.07,
    distractions: ['leaves early when the other one walks in', 'takes the long way around the block', 'says something with an edge and then smiles'],
    cannedBeats: ['Fine.', 'If that is what he said.', 'Sure.', 'It is not mine to bring up.', "I'll drop it by.", 'Right.'],
    wakeBias: -5,
    dwellMul: 0.95,
    preferKinds: ['cafe', 'market', 'restaurant'],
  },
  {
    id: 'invisible_engine',
    label: 'runs the thing nobody credits',
    want: 'to be asked',
    cantSay: 'they are not sure anyone would ask why',
    friction: 'interrupted constantly by people who do not notice they are busy',
    unfinished: 'a replacement they have been trying to hand off for two years',
    fourStories: [
      'the time it fell apart when someone else ran it',
      'a volunteer who did not show',
      'a logistics story with an absurd number of steps',
      'an old story from before they were this person',
    ],
    facets: { openness: [45, 70], conscientiousness: [82, 96], extraversion: [45, 70], agreeableness: [70, 92], neuroticism: [35, 60] },
    pDrift: 0.16,
    distractions: ['answers three questions on the way to the door', 'stops to fix the sign nobody else noticed', 'takes the call and keeps walking'],
    cannedBeats: ['I have the list.', 'It is handled.', 'Two of them did not show.', "I'll do it.", 'Did you get the thing?', 'Mm. Right.'],
    wakeBias: -25,
    dwellMul: 0.7,
    preferKinds: ['cafe', 'park', 'church', 'office'],
  },
  {
    id: 'restart_at_fifty',
    label: 'starting over',
    want: 'to not be a beginner',
    cantSay: 'how much they do not know',
    friction: 'the tooling - wrong app, wrong form, wrong word',
    unfinished: 'a certification one module from done',
    fourStories: [
      'the previous career, with a title and no bitterness',
      'a failure from the learning curve, told against themselves',
      'the person who helped them',
      'a story from before with no relevance',
    ],
    facets: { openness: [68, 90], conscientiousness: [55, 78], extraversion: [40, 65], agreeableness: [55, 80], neuroticism: [42, 65] },
    pDrift: 0.13,
    distractions: ['sits in the car twelve minutes before going in', 'asks the same question a different way', 'writes the steps down on paper'],
    cannedBeats: ['Say that again.', 'Which button.', 'I wrote it down.', 'It is a lot.', 'I used to know this.', 'Okay. Okay.'],
    wakeBias: -10,
    dwellMul: 1.0,
    preferKinds: ['library', 'cafe', 'gym'],
  },
  {
    id: 'actually_fine',
    label: 'genuinely content',
    want: 'nothing that is not already happening',
    cantSay: 'nothing',
    friction: 'weather, a queue, a bill',
    unfinished: 'a shelf, a lawn, a bike',
    fourStories: [
      'a small good thing that happened',
      'a structural complaint they do not take personally',
      'something a family member did',
      'a memory with no sadness in it',
    ],
    facets: { openness: [40, 65], conscientiousness: [60, 80], extraversion: [45, 70], agreeableness: [65, 85], neuroticism: [15, 35] },
    pDrift: 0.06,
    distractions: ['stops to talk to the dog', 'takes the longer loop because it is nicer', 'stays for one more cup'],
    cannedBeats: ['Yeah.', "It's the good hour.", 'That one is fine.', 'Same as always.', 'Mm hm.', "It'll keep."],
    wakeBias: -20,
    dwellMul: 1.2,
    preferKinds: ['park', 'cafe', 'grocery'],
  },
];

/** Deterministic 0..1 from an integer seed. Same generator the town already uses. */
export function hashUnit(n: number) {
  const x = Math.sin(n * 12.9898 + 0.1234) * 43758.5453;
  return x - Math.floor(x);
}

export function shapeFor(idx: number): LifeShape {
  return SHAPES[((idx % SHAPES.length) + SHAPES.length) % SHAPES.length];
}

export type BigFive = {
  openness: number;
  conscientiousness: number;
  extraversion: number;
  agreeableness: number;
  neuroticism: number;
};

export type Facets = {
  shape: LifeShape;
  bigFive: BigFive;
  /** (c - 50) / 50 → arrival offset in minutes, -6..+11 after scaling. */
  punctuality: number;
  /** 0..4 - how many printed stops get dropped or moved today. */
  planChangesPerDay: number;
  /** 1..5 - how often they initiate while watched. */
  socialTicksPerHour: number;
  /** 0.2..0.7 - chance of choosing the non-favourite candidate. */
  novelStopChance: number;
  interruptChance: number;
  yieldChance: number;
};

function inRange(idx: number, dim: number, [lo, hi]: FacetRange) {
  return Math.round(lo + hashUnit(idx * 3.13 + dim * 7.71) * (hi - lo));
}

/**
 * The only place Big Five is computed. Shape ranges decide the band, hashUnit
 * decides the position inside it - so two residents of the same shape differ,
 * but neither can escape the shape's interior.
 */
export function facetsFor(idx: number): Facets {
  const shape = shapeFor(idx);
  const bigFive: BigFive = {
    openness: inRange(idx, 1, shape.facets.openness),
    conscientiousness: inRange(idx, 2, shape.facets.conscientiousness),
    extraversion: inRange(idx, 3, shape.facets.extraversion),
    agreeableness: inRange(idx, 4, shape.facets.agreeableness),
    neuroticism: inRange(idx, 5, shape.facets.neuroticism),
  };
  const interruptChance = Math.min(0.6, 0.15 + (100 - bigFive.agreeableness) / 180);
  return {
    shape,
    bigFive,
    punctuality: (bigFive.conscientiousness - 50) / 50,
    planChangesPerDay: Math.round(bigFive.neuroticism / 25),
    socialTicksPerHour: 1 + Math.round(bigFive.extraversion / 25),
    novelStopChance: 0.2 + (bigFive.openness / 100) * 0.5,
    interruptChance,
    yieldChance: 1 - interruptChance,
  };
}

/** BFAS aspects, derived from Big Five - the single aspects derivation. */
const ASPECTS: { name: string; dim: keyof BigFive }[] = [
  { name: 'artistic interest', dim: 'openness' },
  { name: 'intellectual curiosity', dim: 'openness' },
  { name: 'orderliness', dim: 'conscientiousness' },
  { name: 'industriousness', dim: 'conscientiousness' },
  { name: 'responsibility', dim: 'conscientiousness' },
  { name: 'social warmth', dim: 'agreeableness' },
  { name: 'gregariousness', dim: 'extraversion' },
  { name: 'assertiveness', dim: 'extraversion' },
  { name: 'enthusiasm', dim: 'extraversion' },
  { name: 'trust', dim: 'agreeableness' },
  { name: 'compassion', dim: 'agreeableness' },
  { name: 'politeness', dim: 'agreeableness' },
  { name: 'anxiety', dim: 'neuroticism' },
  { name: 'emotional volatility', dim: 'neuroticism' },
];

/**
 * Aspects are a projection of Big Five with a ±6 spread so they are not a
 * constant multiple of it. This is the only function that produces aspects.
 */
export function deriveAspects(bigFive: BigFive, idx = 0) {
  return ASPECTS.map((a, i) => ({
    name: a.name,
    score: Math.max(
      5,
      Math.min(97, Math.round(bigFive[a.dim] + (hashUnit(idx * 1.7 + i * 4.3) - 0.5) * 12)),
    ),
  }));
}

/** The three per-resident specifics: a person, a number, a place. */
const STORY_NUMBERS = [1, 2, 4, 7, 11, 19, 40, 94, 187];

export function specificsFor(hubSlug: string, idx: number, places: { id: string; name: string; kind: string }[]) {
  const shape = shapeFor(idx);
  const neighbourIdx = (idx + 1 + Math.floor(hashUnit(idx * 5.31 + hubSlug.length) * 17)) % 108;
  const storyNumber = STORY_NUMBERS[Math.floor(hashUnit(idx * 2.77 + hubSlug.length * 3) * STORY_NUMBERS.length)];
  const preferred = places.filter((p) => shape.preferKinds.includes(p.kind));
  const pool = preferred.length ? preferred : places;
  const favorite = pool[Math.floor(hashUnit(idx * 4.19 + hubSlug.length * 7) * pool.length) % Math.max(1, pool.length)];
  return {
    neighbourIdx,
    storyNumber,
    favoritePlaceId: favorite?.id ?? 'home',
    favoritePlaceName: favorite?.name ?? 'the corner',
  };
}
