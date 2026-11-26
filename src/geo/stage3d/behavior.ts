/**
 * Autonomous Human Behavior & Multi-Station 3D Choreography Engine for AI Town · Carolinas.
 *
 * Ensures ZERO characters stand statically idle:
 *  - Workers at their own workplace perform multi-step job routines behind counters,
 *    bars, desks, ovens, chalkboards, pulpits, and shelves.
 *  - Patrons sit on real 3D barstools, dining chairs, benches, pews, and sofas,
 *    work out on the gym treadmill/mat/rack, browse shelves/crates, and admire art.
 *  - Residents at home live by the real clock & their backstory: waking up, brewing
 *    coffee, cooking dinner, unwinding with personalized hobbies, brushing teeth &
 *    changing into pajamas, reading propped up in bed, and sleeping with lights dimmed.
 *  - Smooth collision-aware walking transitions route cleanly around venue furniture.
 */

import { computeHomePhase, isWorkingAtVenue, type HomePhase } from '../../../convex/geo/geometry';
import { clamp, hash32, smoothstep, type Vec3 } from './math';
import type { Pose } from './characters';
import type { BuiltScene3D, SceneStation, StationTag } from './scenes';
import { resolveCharacterDna } from './faceDna';

export type StageActorInput = {
  idx: number;
  channelNumber: number;
  name: string;
  age?: number;
  color: string;
  pose: Pose;
  isMain: boolean;
  incidental: boolean;
  plumbob?: string;
  role?: string;
  workplace?: string;
  archetype?: string;
  traits?: string[];
  bio?: string;
  householdNote?: string;
  currentGoal?: string;
  stopActivity?: string;
  vitalsMood?: string;
  moodScore?: number;
  vitalsActivity?: string;
  homeSince?: number;
  homeUntil?: number;
  showBubble?: boolean;
  /** 0..1 progress along real street route toward destination + direction flag */
  walkProgress?: number;
  walkReverse?: boolean;
  walkEtaMinutes?: number;
};

export type ResolvedActor3D = {
  input: StageActorInput;
  x: number;
  y: number;
  z: number;
  yaw: number;
  pose: Pose;
  seatHeight?: number;
  isPajamas: boolean;
  isApron: boolean;
  apronColor?: string;
  energyPace: number;
  /** G2: capsule collision radius derived from the actor's build width (0.24–0.32 m). */
  capsuleRadius: number;
  showBubble: boolean;
  sleeping: boolean;
  readingInBed: boolean;
  roomLighting?: 'normal' | 'bedside' | 'lights_out';
};

export type BehaviorFrameContext = {
  scene: BuiltScene3D;
  placeTitle: string;
  minOfDay: number;
  t: number;
  reduceMotion: boolean;
  crowdAllowed: boolean;
  isRaining: boolean;
};

type ChoreographyStep = {
  station: SceneStation;
  pose: Pose;
  duration: number; // seconds at this station (including walk-in transition)
  bubble?: boolean;
  readingInBed?: boolean;
  sleeping?: boolean;
};

type BackstoryProfile = {
  hobby: 'plants' | 'creative' | 'bookish' | 'fitness' | 'culinary' | 'social';
  energyPace: number;
  isKitchen: boolean;
  isAthletic: boolean;
  isSocial: boolean;
};

function analyzeBackstory(actor: StageActorInput): BackstoryProfile {
  const blob = `${actor.role ?? ''} ${(actor.traits ?? []).join(' ')} ${actor.bio ?? ''} ${actor.householdNote ?? ''} ${actor.currentGoal ?? ''}`.toLowerCase();
  let hobby: BackstoryProfile['hobby'] = 'bookish';
  if (/herb|plant|garden|porch|florist|botan/.test(blob)) hobby = 'plants';
  else if (/music|guitar|paint|sketch|art|write|journal|poet|photo|craft|creative|gallery/.test(blob)) hobby = 'creative';
  else if (/trainer|yoga|run|hike|gym|cycl|swim|athletic|fitness|outdoor|dog/.test(blob)) hobby = 'fitness';
  else if (/chef|cook|bake|pastry|barista|recipe|sourdough|culinary|roast/.test(blob)) hobby = 'culinary';
  else if (/read|book|librar|history|analyt|curious|attorney|paralegal|teacher|professor|quiet|study/.test(blob)) hobby = 'bookish';
  else {
    const pool: BackstoryProfile['hobby'][] = ['bookish', 'social', 'creative', 'culinary', 'plants', 'fitness'];
    hobby = pool[hash32(actor.idx) % pool.length];
  }

  const isAthletic = /trainer|yoga|run|athletic|energetic|brisk|fitness|hiker/.test(blob);
  const isCalm = /calm|quiet|gentle|patient|contemplat|methodic|elder|retired/.test(blob);
  const isSocial = /warm|chat|gregarious|social|lively|friendly|outgoing|host|bartender/.test(blob);
  const isKitchen = /chef|line cook|sous chef|baker|pastry/.test(blob);
  const basePace = isAthletic ? 1.16 : isCalm ? 0.86 : 1.0;
  const jitter = ((hash32(actor.idx * 7 + 3) % 15) - 7) * 0.015;

  return {
    hobby,
    energyPace: clamp(basePace + jitter, 0.78, 1.24),
    isKitchen,
    isAthletic,
    isSocial,
  };
}

/**
 * H4: destination storefront doorway world X for the street star (the renderer keeps
 * buildings locked to an 18 m tile grid, so the doorway sits at a fixed world position
 * and the star walks TO it instead of treadmill-walking forever).
 */
const STREET_DOOR_X = 12.2;
/** H3: poses whose actors turn toward a chat partner (standing = body + head, seated = head/eyes only). */
const CHAT_FACE_POSES = new Set<Pose>(['chat', 'coffee', 'sit_chat', 'sit_coffee', 'sit_drink', 'sit_relax']);

type StreetSample = { prog: number; t: number };
const streetSamples = new Map<number, StreetSample>();

function angleLerp(a: number, b: number, u: number): number {
  let diff = ((b - a + Math.PI) % (Math.PI * 2)) - Math.PI;
  if (diff < -Math.PI) diff += Math.PI * 2;
  return a + diff * u;
}

/** G2: capsule radius from the character's deterministic build width (0.24–0.32 m). */
function capsuleRadiusFor(actor: StageActorInput): number {
  const dna = resolveCharacterDna({
    channelNumber: actor.channelNumber,
    idx: actor.idx,
    name: actor.name,
    traits: actor.traits,
  });
  const buildW =
    dna.somatotype === 'endomorph'
      ? 1.15
      : dna.somatotype === 'athletic'
        ? 1.06
        : dna.somatotype === 'ectomorph'
          ? 0.91
          : 1.0;
  return clamp(0.27 * buildW, 0.24, 0.32);
}

function stationByTags(
  stations: SceneStation[],
  preferredTags: StationTag[],
  claimedSeats: Set<string>,
  seed: number,
  allowSeatReuse = false,
): SceneStation | null {
  for (const tag of preferredTags) {
    const matches = stations.filter((s) => s.tag === tag);
    if (!matches.length) continue;
    // Prefer unclaimed seats / stations first
    const free = matches.filter((s) => !claimedSeats.has(s.id));
    if (free.length) {
      return free[seed % free.length];
    }
    if (allowSeatReuse || matches[0].seatHeight === undefined) {
      return matches[seed % matches.length];
    }
  }
  return null;
}

function claimIfSeat(st: SceneStation | null, claimedSeats: Set<string>): SceneStation | null {
  if (st && st.seatHeight !== undefined) claimedSeats.add(st.id);
  return st;
}

function addStep(
  list: ChoreographyStep[],
  st: SceneStation | null,
  pose: Pose,
  duration: number,
  opts?: { bubble?: boolean; readingInBed?: boolean; sleeping?: boolean },
): void {
  if (!st) return;
  // Avoid duplicating identical consecutive station + pose
  const prev = list[list.length - 1];
  if (prev && prev.station.id === st.id && prev.pose === pose) return;
  list.push({
    station: st,
    pose,
    duration,
    bubble: opts?.bubble,
    readingInBed: opts?.readingInBed,
    sleeping: opts?.sleeping,
  });
}

function buildHomeSteps(
  actor: StageActorInput,
  scene: BuiltScene3D,
  phase: HomePhase,
  profile: BackstoryProfile,
  claimedSeats: Set<string>,
  visitorIndex = 0,
): { steps: ChoreographyStep[]; isPajamas: boolean; roomLighting: 'normal' | 'bedside' | 'lights_out' } {
  const sts = scene.stations;
  const seed = hash32(actor.idx * 13 + 5);
  const steps: ChoreographyStep[] = [];

  const bedSleep = stationByTags(sts, ['home_bed_sleep'], claimedSeats, seed);
  const bedSit = stationByTags(sts, ['home_bed_sit'], claimedSeats, seed);
  const dresser = stationByTags(sts, ['home_dresser'], claimedSeats, seed);
  const kitchen = stationByTags(sts, ['home_kitchen'], claimedSeats, seed);
  const seat = claimIfSeat(stationByTags(sts, ['seat_sofa', 'seat_armchair'], claimedSeats, seed), claimedSeats);
  const shelf = stationByTags(sts, ['work_shelf'], claimedSeats, seed);
  const plant = stationByTags(sts, ['stand_plant'], claimedSeats, seed);
  const win = stationByTags(sts, ['stand_window'], claimedSeats, seed);
  const rug = stationByTags(sts, ['home_rug'], claimedSeats, seed);
  const door = stationByTags(sts, ['home_door'], claimedSeats, seed);

  // Visiting / housemate neighbor at home: give each visitor their own distinct conversation/browsing stations!
  if (!actor.isMain) {
    const chatSpotA: SceneStation = { id: `home_vis_a_${actor.idx}`, tag: 'home_rug', pos: [-1.05, 0, 0.52], yaw: 0.92, zone: 'floor' };
    const chatSpotB: SceneStation = { id: `home_vis_b_${actor.idx}`, tag: 'home_rug', pos: [0.68, 0, 0.58], yaw: -0.88, zone: 'floor' };
    const myChat = visitorIndex % 2 === 0 ? chatSpotA : chatSpotB;
    if (seat) {
      addStep(steps, seat, profile.hobby === 'social' ? 'sit_phone' : 'sit_read', 14, { bubble: profile.isSocial });
    }
    addStep(steps, myChat, 'chat', 12, { bubble: true });
    if (visitorIndex % 2 === 0) {
      addStep(steps, kitchen ?? win ?? shelf ?? plant ?? chatSpotA, kitchen ? 'coffee' : win ? 'window_gaze' : 'browse_shelf', 11);
    } else {
      addStep(steps, plant ?? shelf ?? dresser ?? win ?? chatSpotB, plant ? 'plants' : shelf ? 'browse_shelf' : 'admire_art', 11);
    }
    if (!steps.length) addStep(steps, myChat, 'chat', 12, { bubble: true });
    return { steps, isPajamas: false, roomLighting: 'normal' };
  }

  // Main resident at home — 8 real human circadian phases!
  if (phase === 'deep_sleep' || actor.vitalsMood?.toLowerCase() === 'asleep' || actor.pose === 'sleep') {
    addStep(steps, bedSleep ?? sts[0], 'sleep', 30, { sleeping: true });
    return { steps, isPajamas: true, roomLighting: 'lights_out' };
  }

  if (phase === 'in_bed_reading' || actor.pose === 'read_in_bed') {
    addStep(steps, bedSit ?? bedSleep ?? sts[0], 'read_in_bed', 30, { readingInBed: true });
    return { steps, isPajamas: true, roomLighting: 'bedside' };
  }

  if (phase === 'bedtime_prep' || actor.pose === 'get_ready_bed') {
    // Realistic bedtime routine: brush teeth/stretch at dresser mirror → lock up / glance out window → climb into bed to read!
    addStep(steps, dresser ?? kitchen ?? rug, 'get_ready_bed', 12);
    addStep(steps, win ?? door ?? kitchen, win ? 'window_gaze' : 'tidy_up', 9);
    addStep(steps, dresser ?? rug, 'tidy_up', 8);
    if (bedSit) addStep(steps, bedSit, 'read_in_bed', 14, { readingInBed: true });
    return { steps, isPajamas: true, roomLighting: 'bedside' };
  }

  if (phase === 'wake_up') {
    // Waking up: stretch on rug → brush teeth & get dressed at dresser → glance out window
    if (bedSit) addStep(steps, bedSit, 'read_in_bed', 9, { readingInBed: true });
    addStep(steps, rug ?? win, 'yoga_stretch', 10);
    addStep(steps, dresser ?? kitchen, 'get_ready_bed', 12);
    addStep(steps, win ?? door, 'window_gaze', 9);
    return { steps, isPajamas: true, roomLighting: 'normal' };
  }

  if (phase === 'morning_prep') {
    if (kitchen) addStep(steps, kitchen, 'cook', 12);
    if (profile.hobby === 'plants' && plant) addStep(steps, plant, 'plants', 11);
    else if (profile.hobby === 'fitness' && rug) addStep(steps, rug, 'yoga_stretch', 11);
    addStep(steps, seat ?? win, seat ? 'sit_coffee' : 'coffee', 12);
    addStep(steps, dresser ?? door ?? rug, 'tidy_up', 9);
    return { steps, isPajamas: false, roomLighting: 'normal' };
  }

  if (phase === 'evening_dinner') {
    if (kitchen) addStep(steps, kitchen, 'cook', 13);
    addStep(steps, seat ?? rug, seat ? 'sit_eat' : 'eat', 13);
    if (kitchen) addStep(steps, kitchen, 'wipe_counter', 10);
    addStep(steps, win ?? seat ?? rug, win ? 'coffee' : 'sit_relax', 10);
    return { steps, isPajamas: false, roomLighting: 'normal' };
  }

  // 'night_unwind' or 'day_home' — deeply driven by resident's backstory hobby!
  if (profile.hobby === 'plants') {
    addStep(steps, plant ?? win, plant ? 'plants' : 'window_gaze', 12);
    addStep(steps, kitchen ?? dresser, kitchen ? 'coffee' : 'tidy_up', 10);
    addStep(steps, seat ?? rug, seat ? 'sit_read' : 'read', 14);
    addStep(steps, win ?? rug, 'window_gaze', 9);
  } else if (profile.hobby === 'fitness') {
    addStep(steps, rug ?? win, 'yoga_stretch', 13);
    addStep(steps, win ?? kitchen, kitchen ? 'coffee' : 'window_gaze', 10);
    addStep(steps, seat ?? rug, seat ? 'sit_phone' : 'phone_scroll', 11);
  } else if (profile.hobby === 'culinary') {
    addStep(steps, kitchen ?? dresser, kitchen ? 'cook' : 'tidy_up', 13);
    addStep(steps, seat ?? rug, seat ? 'sit_coffee' : 'coffee', 12);
    addStep(steps, kitchen ?? win, kitchen ? 'wipe_counter' : 'window_gaze', 10);
  } else if (profile.hobby === 'social') {
    addStep(steps, seat ?? rug, seat ? 'sit_phone' : 'phone_scroll', 12);
    addStep(steps, rug ?? win, 'chat', 11, { bubble: true });
    addStep(steps, kitchen ?? win ?? dresser, kitchen ? 'coffee' : 'window_gaze', 10);
  } else if (profile.hobby === 'creative') {
    addStep(steps, seat ?? rug, seat ? 'sit_read' : 'read', 14);
    addStep(steps, shelf ?? dresser ?? win, shelf ? 'browse_shelf' : 'admire_art', 11);
    addStep(steps, rug ?? win, 'coffee', 10);
  } else {
    // bookish default
    addStep(steps, seat ?? rug, seat ? 'sit_read' : 'read', 14);
    addStep(steps, shelf ?? dresser, 'browse_shelf', 11);
    addStep(steps, win ?? kitchen, 'coffee', 10);
  }

  return { steps, isPajamas: false, roomLighting: 'normal' };
}

function buildWorkerSteps(
  actor: StageActorInput,
  scene: BuiltScene3D,
  profile: BackstoryProfile,
  claimedSeats: Set<string>,
): { steps: ChoreographyStep[]; isApron: boolean; apronColor?: string } {
  const kind = scene.kind;
  const sts = scene.stations;
  const seed = hash32(actor.idx * 19 + 11);
  const steps: ChoreographyStep[] = [];

  const pick = (tags: StationTag[]) => stationByTags(sts, tags, claimedSeats, seed);

  if (kind === 'bar') {
    addStep(steps, pick(['work_bottles']), 'bartend_pour', 12);
    addStep(steps, pick(['work_bar']), 'wipe_counter', 11);
    addStep(steps, pick(['work_taps']), 'bartend_pour', 11);
    addStep(steps, pick(['work_bar']), 'chat', 10, { bubble: true });
    return { steps, isApron: true, apronColor: '#1f2329' };
  }

  if (kind === 'cafe') {
    addStep(steps, pick(['work_espresso']), 'barista_pull', 12);
    addStep(steps, pick(['work_counter']), 'wipe_counter', 10);
    addStep(steps, pick(['work_espresso']), 'coffee', 9);
    addStep(steps, pick(['work_counter']), 'chat', 10, { bubble: true });
    return { steps, isApron: true, apronColor: '#3a2b20' };
  }

  if (kind === 'bakery') {
    addStep(steps, pick(['work_oven']), 'cook', 12);
    addStep(steps, pick(['work_counter']), 'tidy_up', 11);
    addStep(steps, pick(['work_shelf']), 'browse_shelf', 10);
    return { steps, isApron: true, apronColor: '#efe9dc' };
  }

  if (kind === 'restaurant') {
    if (profile.isKitchen) {
      addStep(steps, pick(['work_pass']), 'cook', 13);
      addStep(steps, pick(['work_pass']), 'wipe_counter', 9);
      addStep(steps, pick(['work_host']), 'browse_shelf', 10);
      return { steps, isApron: true, apronColor: '#ece8df' };
    }
    const serves = sts.filter((s) => s.tag === 'work_counter');
    addStep(steps, pick(['work_host']), 'work_counter', 10, { bubble: true });
    addStep(steps, pick(['work_pass']), 'cook', 9);
    if (serves[0]) addStep(steps, serves[0], 'chat', 10, { bubble: true });
    if (serves[1]) addStep(steps, serves[1], 'chat', 10, { bubble: true });
    return { steps, isApron: true, apronColor: '#23262c' };
  }

  if (kind === 'office') {
    const isReception = /front desk|reception|coordinator|clerk|assistant|lead/i.test(actor.role ?? '');
    if (isReception) {
      // Front desk / reception staff: work the counter, greet visitors, organize files
      addStep(steps, pick(['work_counter']), 'work_counter', 14, { bubble: true });
      addStep(steps, pick(['work_shelf']), 'browse_shelf', 10);
      addStep(steps, pick(['work_counter']), 'chat', 12, { bubble: true });
      addStep(steps, pick(['stand_table', 'stand_window']), 'coffee', 9);
    } else {
      const desk = claimIfSeat(pick(['work_desk']), claimedSeats);
      addStep(steps, desk, 'type_desk', 16);
      addStep(steps, pick(['work_board']), 'write_board', 12);
      addStep(steps, pick(['work_shelf']), 'browse_shelf', 10);
      addStep(steps, pick(['stand_table', 'stand_window']), 'coffee', 9);
    }
    return { steps, isApron: false };
  }

  if (kind === 'health') {
    const shelves = sts.filter((s) => s.tag === 'work_shelf');
    addStep(steps, pick(['work_counter']), 'work_counter', 12, { bubble: true });
    if (shelves[0]) addStep(steps, shelves[0], 'browse_shelf', 11);
    addStep(steps, pick(['work_counter']), 'wipe_counter', 9);
    if (shelves[1]) addStep(steps, shelves[1], 'browse_shelf', 11);
    return { steps, isApron: true, apronColor: '#eef4f6' };
  }

  if (kind === 'school') {
    addStep(steps, pick(['work_board']), 'write_board', 14);
    addStep(steps, pick(['work_patrol']), 'speak_pulpit', 12, { bubble: true });
    addStep(steps, pick(['work_desk']), 'work_counter', 11);
    return { steps, isApron: false };
  }

  if (kind === 'church') {
    addStep(steps, pick(['work_pulpit']), 'speak_pulpit', 15, { bubble: true });
    addStep(steps, pick(['work_patrol']), 'chat', 11, { bubble: true });
    return { steps, isApron: false };
  }

  if (kind === 'hotel') {
    addStep(steps, pick(['work_counter']), 'work_counter', 13, { bubble: true });
    addStep(steps, pick(['work_shelf']), 'browse_shelf', 10);
    addStep(steps, pick(['work_cart']), 'tidy_up', 11);
    return { steps, isApron: false };
  }

  if (kind === 'library' || kind === 'bookstore') {
    const shelves = sts.filter((s) => s.tag === 'work_shelf');
    if (shelves[0]) addStep(steps, shelves[0], 'browse_shelf', 12);
    addStep(steps, pick(['stand_browse']), 'tidy_up', 11);
    if (shelves[1]) addStep(steps, shelves[1], 'browse_shelf', 12);
    return { steps, isApron: false };
  }

  if (kind === 'museum' || kind === 'culture') {
    const arts = sts.filter((s) => s.tag === 'stand_art' || s.tag === 'work_patrol');
    for (let i = 0; i < Math.min(4, arts.length); i++) {
      addStep(steps, arts[(i + seed) % arts.length], 'admire_art', 11);
    }
    return { steps, isApron: false };
  }

  if (kind === 'gym') {
    addStep(steps, pick(['work_patrol']), 'chat', 11, { bubble: true });
    addStep(steps, pick(['gym_mat']), 'yoga_stretch', 12);
    addStep(steps, pick(['gym_rack']), 'workout', 11);
    return { steps, isApron: false };
  }

  if (kind === 'market' || kind === 'grocery' || kind === 'shop') {
    const workSts = sts.filter((s) => s.isWork || s.tag === 'stand_browse');
    for (let i = 0; i < Math.min(3, workSts.length); i++) {
      const st = workSts[(i + seed) % workSts.length];
      addStep(steps, st, st.tag === 'work_counter' ? 'work_counter' : 'tidy_up', 11, { bubble: st.tag === 'work_counter' });
    }
    return { steps, isApron: true, apronColor: kind === 'shop' ? '#4f3b2e' : '#2d5239' };
  }

  if (kind === 'community') {
    const isReception = /front desk|reception|coordinator|director|lead/i.test(actor.role ?? '');
    if (isReception) {
      addStep(steps, pick(['work_counter']), 'work_counter', 14, { bubble: true });
      addStep(steps, pick(['work_board']), 'write_board', 10);
      addStep(steps, pick(['stand_table']), 'chat', 12, { bubble: true });
    } else {
      addStep(steps, pick(['work_board']), 'write_board', 12);
      addStep(steps, pick(['work_counter']), 'barista_pull', 11);
      addStep(steps, pick(['stand_table']), 'chat', 11, { bubble: true });
    }
    return { steps, isApron: false };
  }

  // Generic workplace
  addStep(steps, pick(['work_counter', 'work_desk', 'work_shelf']), 'work_counter', 13);
  addStep(steps, pick(['stand_browse', 'stand_table']), 'tidy_up', 10);
  return { steps, isApron: false };
}

/**
 * Map a character's current vitalsActivity / stopActivity / bio text to an
 * ideal first station + pose so they START on the action their backstory says
 * they're doing, before falling through to the generic patron loop.
 */
function backstoryFirstStation(
  actor: StageActorInput,
  stations: SceneStation[],
  claimedSeats: Set<string>,
  seed: number,
): { station: SceneStation; pose: Pose; duration: number } | null {
  const blob = `${actor.vitalsActivity ?? ''} ${actor.stopActivity ?? ''} ${actor.bio ?? ''} ${actor.currentGoal ?? ''}`.toLowerCase();
  const pick = (tags: StationTag[]): SceneStation | null => stationByTags(stations, tags, claimedSeats, seed);

  // Painting / sketching / watercolors → sit at cafe table or stand at art station
  if (/watercolor|paint|sketch|drawing|journal/i.test(blob)) {
    const st = pick(['seat_cafe', 'seat_bench', 'stand_art']);
    if (st) return { station: claimIfSeat(st, claimedSeats) ?? st, pose: 'sit_read', duration: 18 };
  }
  // Reading / book / studying
  if (/reading|book|chapter|novel|study/i.test(blob)) {
    const st = pick(['seat_study', 'seat_cafe', 'seat_bench', 'seat_sofa']);
    if (st) return { station: claimIfSeat(st, claimedSeats) ?? st, pose: 'sit_read', duration: 18 };
  }
  // Working out / gym / treadmill / yoga
  if (/treadmill|dumbbell|squat|workout|weight/i.test(blob)) {
    const st = pick(['gym_rack', 'gym_treadmill']);
    if (st) return { station: st, pose: 'workout', duration: 16 };
  }
  if (/yoga|stretch|mobility/i.test(blob)) {
    const st = pick(['gym_mat']);
    if (st) return { station: st, pose: 'yoga_stretch', duration: 16 };
  }
  // Coffee / espresso / pastry → sit at cafe with coffee
  if (/espresso|cortado|coffee|pastry|latte/i.test(blob)) {
    const st = pick(['seat_cafe', 'stand_browse']);
    if (st) return { station: claimIfSeat(st, claimedSeats) ?? st, pose: 'sit_coffee', duration: 15 };
  }
  // Front desk / checking guests / reception
  if (/front desk|reception|checking.*in|greeting.*visitor/i.test(blob)) {
    const st = pick(['work_counter', 'work_host']);
    if (st) return { station: st, pose: 'work_counter', duration: 16 };
  }
  // Browsing shelves / shopping
  if (/browsing|shelf|shopping|produce|crate/i.test(blob)) {
    const st = pick(['stand_browse', 'work_shelf']);
    if (st) return { station: st, pose: 'browse_shelf', duration: 14 };
  }
  // Playing music / performing
  if (/guitar|music|perform|stage|singing/i.test(blob)) {
    const st = pick(['work_pulpit', 'stand_art']);
    if (st) return { station: st, pose: 'speak_pulpit', duration: 16 };
  }
  // Cooking / baking
  if (/cook|bak|pastry|sourdough|oven/i.test(blob)) {
    const st = pick(['work_oven', 'work_pass', 'home_kitchen']);
    if (st) return { station: st, pose: 'cook', duration: 14 };
  }
  // Plants / herbs / garden
  if (/herb|plant|garden|flower|water/i.test(blob)) {
    const st = pick(['stand_plant']);
    if (st) return { station: st, pose: 'plants', duration: 14 };
  }
  return null;
}

function buildPatronSteps(
  actor: StageActorInput,
  scene: BuiltScene3D,
  profile: BackstoryProfile,
  claimedSeats: Set<string>,
): ChoreographyStep[] {
  const kind = scene.kind;
  const sts = scene.stations;
  const seed = hash32(actor.idx * 29 + 7);
  const steps: ChoreographyStep[] = [];

  const pick = (tags: StationTag[], claimSeat = true) => {
    const st = stationByTags(sts, tags, claimedSeats, seed);
    return claimSeat ? claimIfSeat(st, claimedSeats) : st;
  };

  // ★ Backstory-first: if vitalsActivity / bio describes a specific action, START there!
  const bsFirst = backstoryFirstStation(actor, sts, claimedSeats, seed);
  if (bsFirst) {
    addStep(steps, bsFirst.station, bsFirst.pose, bsFirst.duration);
  }

  if (kind === 'bar') {
    const stool = pick(['seat_stool']);
    const ht = pick(['stand_table'], false);
    const win = pick(['stand_window'], false);
    if (stool) {
      addStep(steps, stool, 'sit_drink', 15);
      addStep(steps, stool, profile.isSocial ? 'sit_chat' : 'sit_phone', 11, { bubble: profile.isSocial });
    }
    if (ht) addStep(steps, ht, profile.isSocial ? 'chat' : 'eat', 13, { bubble: profile.isSocial });
    if (!stool && win) addStep(steps, win, 'window_gaze', 11);
  } else if (kind === 'restaurant') {
    const chair = pick(['seat_dining']);
    if (chair) {
      addStep(steps, chair, 'sit_eat', 16);
      addStep(steps, chair, profile.isSocial ? 'sit_chat' : 'sit_drink', 12, { bubble: profile.isSocial });
    } else {
      addStep(steps, pick(['stand_window', 'work_host'], false), 'chat', 12, { bubble: true });
      addStep(steps, pick(['work_counter'], false), 'phone_scroll', 10);
    }
  } else if (kind === 'cafe' || kind === 'bakery') {
    const chair = pick(['seat_cafe']);
    const ord = pick(['stand_browse'], false);
    if (ord) addStep(steps, ord, 'chat', 9, { bubble: true });
    if (chair) {
      addStep(steps, chair, 'sit_coffee', 14);
      addStep(steps, chair, profile.hobby === 'bookish' || profile.hobby === 'creative' ? 'sit_read' : 'sit_phone', 12);
    } else {
      addStep(steps, pick(['stand_table', 'stand_window'], false), 'coffee', 13);
    }
  } else if (kind === 'office') {
    const desk = pick(['work_desk']);
    if (desk) {
      addStep(steps, desk, 'type_desk', 15);
      addStep(steps, pick(['work_board'], false), 'write_board', 11);
      addStep(steps, pick(['stand_table'], false), 'coffee', 9);
    } else {
      addStep(steps, pick(['stand_table'], false), 'chat', 12, { bubble: true });
      addStep(steps, pick(['work_shelf', 'stand_window'], false), 'phone_scroll', 11);
    }
  } else if (kind === 'library' || kind === 'bookstore') {
    const study = pick(['seat_study']);
    const shelves = sts.filter((s) => s.tag === 'work_shelf' || s.tag === 'stand_browse');
    if (shelves.length) addStep(steps, shelves[seed % shelves.length], 'browse_shelf', 12);
    if (study) addStep(steps, study, 'sit_read', 16);
    if (shelves.length > 1) addStep(steps, shelves[(seed + 1) % shelves.length], 'read', 12);
  } else if (kind === 'museum' || kind === 'culture') {
    const arts = sts.filter((s) => s.tag === 'stand_art' || s.tag === 'work_patrol');
    const bench = pick(['seat_bench']);
    if (arts.length) addStep(steps, arts[seed % arts.length], 'admire_art', 12);
    if (arts.length > 1) addStep(steps, arts[(seed + 1) % arts.length], 'admire_art', 12);
    if (bench) addStep(steps, bench, profile.hobby === 'social' ? 'sit_phone' : 'sit_relax', 12);
  } else if (kind === 'gym') {
    // Rotate through actual 3D gym equipment!
    const equip = sts.filter((s) => s.tag === 'gym_treadmill' || s.tag === 'gym_mat' || s.tag === 'gym_rack');
    const order = equip.map((_, i) => equip[(i + seed) % equip.length]);
    for (const eq of order) {
      const p: Pose = eq.tag === 'gym_treadmill' ? 'treadmill_run' : eq.tag === 'gym_mat' ? 'yoga_stretch' : 'workout';
      addStep(steps, eq, p, 14);
    }
  } else if (kind === 'market' || kind === 'grocery' || kind === 'shop') {
    const spots = sts.filter((s) => s.tag === 'stand_browse' || s.tag === 'work_produce' || s.tag === 'stand_table');
    for (let i = 0; i < Math.min(3, spots.length); i++) {
      addStep(steps, spots[(i + seed) % spots.length], i === 1 ? 'phone_scroll' : 'browse_shelf', 11);
    }
  } else if (kind === 'church') {
    const pew = pick(['seat_pew']);
    if (pew) {
      addStep(steps, pew, 'sit_pew', 16);
      addStep(steps, pew, 'sit_read', 12);
    } else {
      addStep(steps, pick(['work_patrol'], false), 'admire_art', 13);
    }
  } else if (kind === 'school') {
    const desk = pick(['seat_student']);
    if (desk) {
      addStep(steps, desk, 'sit_read', 15);
      addStep(steps, desk, 'type_desk', 11);
    } else {
      addStep(steps, pick(['work_board'], false), 'admire_art', 12);
    }
  } else if (kind === 'hotel' || kind === 'health') {
    addStep(steps, pick(['stand_browse'], false), 'chat', 11, { bubble: true });
    addStep(steps, pick(['stand_table'], false), 'phone_scroll', 12);
  } else if (kind === 'community') {
    addStep(steps, pick(['work_board'], false), 'admire_art', 11);
    addStep(steps, pick(['work_counter'], false), 'coffee', 10);
    addStep(steps, pick(['stand_table'], false), 'chat', 12, { bubble: true });
  } else if (kind === 'park') {
    const bench = pick(['seat_bench']);
    const paths = sts.filter((s) => s.tag === 'outdoor_walk');
    if (profile.isAthletic) {
      for (let i = 0; i < paths.length; i++) addStep(steps, paths[(i + seed) % paths.length], 'jog', 9);
      addStep(steps, pick(['gym_mat'], false), 'yoga_stretch', 11);
    } else {
      if (paths[0]) addStep(steps, paths[seed % paths.length], 'window_gaze', 9);
      if (bench) addStep(steps, bench, profile.hobby === 'bookish' ? 'sit_read' : 'sit_bench', 14);
      if (paths.length > 1) addStep(steps, paths[(seed + 1) % paths.length], 'coffee', 10);
    }
  } else if (kind === 'attraction') {
    const bench = pick(['seat_bench']);
    const fount = sts.filter((s) => s.tag === 'stand_art');
    if (fount.length) addStep(steps, fount[seed % fount.length], 'admire_art', 12);
    addStep(steps, pick(['outdoor_walk'], false), 'phone_scroll', 10);
    if (bench) addStep(steps, bench, 'sit_bench', 13);
  } else {
    // Generic venue fallback
    const spots = sts.filter((s) => s.zone !== 'behind_counter');
    for (let i = 0; i < Math.min(3, spots.length); i++) {
      addStep(steps, spots[(i + seed) % spots.length], i === 0 ? 'chat' : i === 1 ? 'coffee' : 'phone_scroll', 11, { bubble: i === 0 });
    }
  }

  return steps;
}

/**
 * Evaluate smooth piecewise-linear + collision-safe curved waypoint interpolation
 * between `prev.station` and `cur.station` across a choreography cycle!
 */
function sampleChoreography(
  steps: ChoreographyStep[],
  t: number,
  seed: number,
  walkLaneZ: number,
  pace: number,
  reduceMotion: boolean,
): {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pose: Pose;
  seatHeight?: number;
  showBubble: boolean;
  sleeping: boolean;
  readingInBed: boolean;
} {
  if (!steps.length) {
    return { x: 0, y: 0, z: 0.45, yaw: 0.14, pose: 'idle', showBubble: false, sleeping: false, readingInBed: false };
  }
  if (steps.length === 1 || reduceMotion) {
    const st = steps[0];
    const ap = st.station.approach;
    // G2: single-step (no walk-in) standing rests take the approach slot directly;
    // seated/bed/sleep rests stay on the station itself.
    const useApproach = ap && st.station.zone !== 'bed' && !st.sleeping && !st.readingInBed && st.station.seatHeight === undefined;
    return {
      x: useApproach ? ap.x : st.station.pos[0],
      y: st.station.pos[1],
      z: useApproach ? ap.z : st.station.pos[2],
      yaw: useApproach ? ap.yaw : st.station.yaw,
      pose: st.pose,
      seatHeight: st.station.seatHeight,
      showBubble: Boolean(st.bubble),
      sleeping: Boolean(st.sleeping),
      readingInBed: Boolean(st.readingInBed),
    };
  }

  const totalDur = steps.reduce((acc, s) => acc + s.duration, 0);
  const phaseOffset = (seed % 1000) * 0.037 * totalDur;
  const localT = (((t + phaseOffset) % totalDur) + totalDur) % totalDur;

  let acc = 0;
  let curIdx = 0;
  for (let i = 0; i < steps.length; i++) {
    if (localT < acc + steps[i].duration) {
      curIdx = i;
      break;
    }
    acc += steps[i].duration;
  }

  const stepT = localT - acc;
  const cur = steps[curIdx];
  const prev = steps[(curIdx - 1 + steps.length) % steps.length];

  // G2: walk between approach slots (clear of furniture) instead of raw station points.
  const restXZ = (st: SceneStation): { x: number; z: number } =>
    st.approach && st.zone !== 'bed' ? { x: st.approach.x, z: st.approach.z } : { x: st.pos[0], z: st.pos[2] };

  // If moving to a different physical 3D station, walk smoothly there first!
  const prevXZ = restXZ(prev.station);
  const curXZ = restXZ(cur.station);
  const p0: Vec3 = [prevXZ.x, prev.station.pos[1], prevXZ.z];
  const p1: Vec3 = [curXZ.x, cur.station.pos[1], curXZ.z];
  const dx = p1[0] - p0[0];
  const dz = p1[2] - p0[2];
  const dist = Math.hypot(dx, dz);

  // Use collision-free intermediate waypoint along walkLaneZ when crossing far across a room
  const sameBehindZone =
    prev.station.zone && prev.station.zone === cur.station.zone && (prev.station.zone === 'behind_bar' || prev.station.zone === 'behind_counter');
  const needsWaypoint = !sameBehindZone && dist > 1.65 && Math.abs(dx) > 1.25 && (p0[2] < walkLaneZ - 0.35 || p1[2] < walkLaneZ - 0.35);

  const mid: Vec3 = [(p0[0] + p1[0]) * 0.5, 0, walkLaneZ];
  const totalDist = needsWaypoint ? Math.hypot(mid[0] - p0[0], mid[2] - p0[2]) + Math.hypot(p1[0] - mid[0], p1[2] - mid[2]) : dist;

  const speed = 1.28 * pace; // natural indoor walking speed (~1.3 m/s)
  const walkDur = totalDist > 0.25 ? clamp(totalDist / speed, 1.35, Math.min(4.6, cur.duration * 0.48)) : 0;

  if (walkDur > 0 && stepT < walkDur) {
    const rawU = clamp(stepT / walkDur, 0, 1);
    const u = smoothstep(0, 1, rawU);
    let wx: number;
    let wy: number;
    let wz: number;
    let vx: number;
    let vz: number;

    if (needsWaypoint) {
      // Quadratic Bézier smoothly curving through the open walkLaneZ corridor!
      const inv = 1 - u;
      wx = inv * inv * p0[0] + 2 * inv * u * mid[0] + u * u * p1[0];
      wz = inv * inv * p0[2] + 2 * inv * u * mid[2] + u * u * p1[2];
      wy = p0[1] * inv + p1[1] * u;
      // Tangent vector for natural facing direction
      vx = 2 * inv * (mid[0] - p0[0]) + 2 * u * (p1[0] - mid[0]);
      vz = 2 * inv * (mid[2] - p0[2]) + 2 * u * (p1[2] - mid[2]);
    } else {
      wx = p0[0] + dx * u;
      wy = p0[1] + (p1[1] - p0[1]) * u;
      wz = p0[2] + dz * u;
      vx = dx;
      vz = dz;
    }

    const walkYaw = Math.hypot(vx, vz) > 0.01 ? Math.atan2(vx, vz) : cur.station.yaw;
    // Smoothly turn from previous yaw into walk direction, and into target yaw near arrival
    let effYaw = walkYaw;
    if (rawU < 0.18) effYaw = angleLerp(prev.station.yaw, walkYaw, rawU / 0.18);
    else if (rawU > 0.82) effYaw = angleLerp(walkYaw, cur.station.yaw, (rawU - 0.82) / 0.18);

    const movePose: Pose = cur.pose === 'jog' ? 'jog' : 'walk';
    return {
      x: wx,
      y: wy,
      z: wz,
      yaw: effYaw,
      pose: movePose,
      seatHeight: undefined,
      showBubble: false,
      sleeping: false,
      readingInBed: false,
    };
  }

  // G2 rest: seated stations settle from the approach slot onto the seat itself so the
  // sit-down reads as one motion (no 0.4 m teleport); standing rests hold the approach slot.
  const ap = cur.station.approach;
  const restT = stepT - walkDur;
  if (cur.station.zone !== 'bed' && !cur.sleeping && !cur.readingInBed && ap) {
    if (cur.station.seatHeight !== undefined) {
      const settleU = smoothstep(0, 1, clamp(restT / 0.55, 0, 1));
      return {
        x: ap.x + (cur.station.pos[0] - ap.x) * settleU,
        y: cur.station.pos[1],
        z: ap.z + (cur.station.pos[2] - ap.z) * settleU,
        yaw: cur.station.yaw,
        pose: cur.pose,
        seatHeight: cur.station.seatHeight,
        showBubble: Boolean(cur.bubble),
        sleeping: false,
        readingInBed: false,
      };
    }
    return {
      x: ap.x,
      y: cur.station.pos[1],
      z: ap.z,
      yaw: ap.yaw,
      pose: cur.pose,
      seatHeight: cur.station.seatHeight,
      showBubble: Boolean(cur.bubble),
      sleeping: false,
      readingInBed: false,
    };
  }

  return {
    x: p1[0],
    y: p1[1],
    z: p1[2],
    yaw: cur.station.yaw,
    pose: cur.pose,
    seatHeight: cur.station.seatHeight,
    showBubble: Boolean(cur.bubble),
    sleeping: Boolean(cur.sleeping),
    readingInBed: Boolean(cur.readingInBed),
  };
}

/**
 * Resolve every character's exact animated 3D world transform, pose, wardrobe flags,
 * and dynamic room lighting for the current frame.
 */
export function resolveSceneActors(ctx: BehaviorFrameContext, characters: StageActorInput[]): ResolvedActor3D[] {
  const { scene, placeTitle, minOfDay, t, reduceMotion, crowdAllowed } = ctx;
  const claimedSeats = new Set<string>();
  const resolved: ResolvedActor3D[] = [];

  // Process main resident first, then workplace staff, then patrons so priority stations stay claimed cleanly!
  const annotated = characters.map((c, origIdx) => {
    const isWorker =
      scene.kind !== 'home' &&
      scene.kind !== 'street' &&
      scene.kind !== 'park' &&
      scene.kind !== 'attraction' &&
      isWorkingAtVenue(c, placeTitle, scene.kind, c.stopActivity ?? c.vitalsActivity);
    const priority = c.isMain ? 0 : isWorker ? 1 : 2;
    return { c, origIdx, isWorker, priority };
  });
  annotated.sort((a, b) => a.priority - b.priority || a.origIdx - b.origIdx);

  // Track home phase of main resident so sleeping bedroom stays private
  let mainHomePhase: HomePhase | null = null;
  let homeVisitorCursor = 0;
  let npcScrollCursor = 0;

  for (const item of annotated) {
    const actor = item.c;
    const profile = analyzeBackstory(actor);
    const capsuleR = capsuleRadiusFor(actor);
    const seed = hash32(actor.idx * 31 + 17);

    // ===== 1. PURPOSEFUL ONE-WAY CITY TRANSIT (NEVER PACING BACK & FORTH!) =====
    // Every building stays 100% stationary in world space while the character walks
    // continuously in ONE direction toward their actual scheduled destination (`toName`),
    // pausing briefly at a shop doorway as they arrive right before entering!
    if (scene.kind === 'street') {
      const mainDir = actor.walkReverse ? -1 : 1;
      if (actor.isMain) {
        // ===== H4: ROUTE-DRIVEN STREET WALKING — the star walks the real leg and ARRIVES =====
        // World position maps backend `walkProgress` (0..1 of the real leg) onto the world leg
        // from the spawn point to the destination doorway. The backend reports progress in
        // discrete payload ticks, so we interpolate between the last two samples with the
        // local clock, clamping the implied world speed to a human 0.7-1.6 m/s (0.35 m/s while
        // decelerating into the door). No treadmill, no U-turn, arrival inside 0.5 m.
        const isJogger =
          (profile.isAthletic && (seed % 3 === 0)) ||
          /walking routine|jog|run|steps/i.test(`${actor.currentGoal ?? ''} ${actor.vitalsActivity ?? ''}`);
        const startX = ((seed % 7) - 3) * 1.8;
        const doorX = mainDir === 1 ? STREET_DOOR_X : -STREET_DOOR_X;
        const legLen = Math.max(4, Math.abs(doorX - startX));
        const progRaw = clamp(actor.walkProgress ?? 0.35, 0, 1);

        // Walk the world leg at a fixed human pace (0.7-1.6 m/s; 0.35 m/s into the door),
        // advancing frame-by-frame from the last tracked position so payload ticks and
        // rate switches never read as a hop (bounded <=0.25 m catch-up per payload leap).
        const walkSpeed = clamp((isJogger ? 1.48 : 1.04) * profile.energyPace, 0.7, 1.6);
        const hopCap = 0.25 / legLen; // max progress a single payload catch-up may consume
        let sample = streetSamples.get(actor.idx);
        if (
          !sample ||
          progRaw < sample.prog - 1e-4 || // new leg: progress reset
          t - sample.t > 240 || // stale anchor (tab hidden > 4 min): re-anchor at truth
          progRaw > sample.prog + hopCap // payload leap beyond the bounded catch-up
        ) {
          const anchoredProg = sample && progRaw >= sample.prog ? Math.min(progRaw, sample.prog + hopCap) : progRaw;
          sample = { prog: anchoredProg, t };
        }
        const nearDoor = progRaw > 0.94 || sample.prog > 0.94;
        const rate = (nearDoor ? 0.35 : walkSpeed) / legLen; // progress per second
        const progEff = Math.min(1, sample.prog + rate * Math.max(0, t - sample.t));
        streetSamples.set(actor.idx, { prog: progEff, t }); // persist for the next frame
        const arrived = progEff >= 0.995;
        const decelerating = nearDoor && !arrived;

        const wx = reduceMotion
          ? startX + mainDir * progRaw * legLen
          : arrived
            ? doorX
            : startX + mainDir * progEff * legLen;
        const laneSway = reduceMotion || arrived ? 0 : Math.sin(t * 0.38 + actor.idx) * 0.08 * (decelerating ? 0.4 : 1);
        // Turn toward the destination storefront door while approaching and on arrival.
        const targetYaw = arrived || decelerating
          ? Math.PI
          : mainDir === 1
            ? Math.PI * 0.48
            : -Math.PI * 0.48;
        const mainPose: Pose = arrived ? 'admire_art' : isJogger && !decelerating ? 'jog' : 'walk';
        resolved.push({
          input: actor,
          x: wx,
          y: scene.mainPos[1],
          z: arrived ? -2.35 : scene.mainPos[2] + laneSway,
          yaw: targetYaw + (reduceMotion || arrived || decelerating ? 0 : Math.cos(t * 0.38 + actor.idx) * 0.03),
          pose: mainPose,
          isPajamas: false,
          isApron: false,
          // Physics max speed = 1.65 * energyPace: 0.21 paces the 0.35 m/s door approach.
          energyPace: decelerating ? 0.21 : profile.energyPace,
          capsuleRadius: capsuleR,
          showBubble: false,
          sleeping: false,
          readingInBed: false,
        });
      } else {
        // Passersby travel steadily in one direction along their own sidewalk lane relative to the camera window
        const mainAnchor = resolved.find((r) => r.input.isMain)?.x ?? 0;
        const dir = actor.idx % 2 === 0 ? 1 : -1;
        const speed = (0.86 + (actor.idx % 4) * 0.14) * profile.energyPace;
        const phaseOffset = (actor.idx * 37 + npcScrollCursor * 19) % 100;
        const windowSpan = 28.0; // Wraps off-screen (+/-14m beyond camera view) so nobody ever U-turns on camera!
        const relRaw = ((((t * speed * dir - mainAnchor * 0.15) + phaseOffset * 0.41) % windowSpan) + windowSpan) % windowSpan;
        const nx = mainAnchor + (relRaw - windowSpan * 0.5);
        const laneChoices = [-1.52, 0.54, -0.92, -1.82];
        let nz = laneChoices[npcScrollCursor % laneChoices.length];
        for (const other of resolved) {
          const d = Math.hypot(nx - other.x, nz - other.z);
          if (d < 0.88) {
            nz = clamp(nz + (nz <= other.z ? -0.46 : 0.46), -2.18, 0.70);
          }
        }
        const walkYaw = dir === 1 ? Math.PI * 0.48 : -Math.PI * 0.48;
        resolved.push({
          input: actor,
          x: nx,
          y: 0.10,
          z: nz,
          yaw: walkYaw,
          pose: profile.isAthletic && seed % 4 === 0 ? 'jog' : 'walk',
          isPajamas: false,
          isApron: false,
          energyPace: profile.energyPace,
          capsuleRadius: capsuleR,
          showBubble: false,
          sleeping: false,
          readingInBed: false,
        });
        npcScrollCursor++;
      }
      continue;
    }

    // ===== 2. INCIDENTAL DAYTIME PASSERSBY AT OUTDOOR / PUBLIC VENUES =====
    if (!actor.isMain && actor.incidental && crowdAllowed && scene.isOutdoor) {
      const dir = actor.idx % 2 === 0 ? 1 : -1;
      const speed = (0.72 + (actor.idx % 4) * 0.15) * profile.energyPace;
      const phaseOffset = (actor.idx * 37 + npcScrollCursor * 19) % 100;
      const cycle = (t + phaseOffset * 0.3) % 16;
      const paused = cycle >= 11.5 && cycle < 14.5;
      const walkTime =
        t -
        Math.floor((t + phaseOffset * 0.3) / 16) * 3.0 -
        (paused ? cycle - 11.5 : cycle >= 14.5 ? 3.0 : 0);
      const span = 11.6;
      const rawPos = (((walkTime * speed + phaseOffset * 0.25) % span) + span) % span;
      let nx = dir === 1 ? rawPos - span * 0.5 : span * 0.5 - rawPos;
      let nz = -0.45 + (npcScrollCursor % 3) * 0.56;
      // 2-pass personal-space separation so incidental outdoor walkers never clip through each other or the star
      for (let pass = 0; pass < 2; pass++) {
        for (const other of resolved) {
          const dx = nx - other.x;
          const dz = nz - other.z;
          const dist = Math.hypot(dx, dz);
          if (dist < 0.88) {
            const ang = dist > 0.04 ? Math.atan2(dz, dx) : ((actor.idx * 2.39996 + pass) % (Math.PI * 2));
            const push = 0.88 - dist + 0.08;
            nx = clamp(nx + Math.cos(ang) * push, -5.2, 5.2);
            nz = clamp(nz + Math.sin(ang) * push * 0.6, -1.45, 1.45);
          }
        }
      }
      resolved.push({
        input: actor,
        x: nx,
        y: scene.kind === 'park' ? 0.05 : 0,
        z: nz,
        yaw: dir === 1 ? Math.PI * 0.48 : -Math.PI * 0.48,
        pose: paused ? (npcScrollCursor % 2 === 0 ? 'chat' : 'phone_scroll') : profile.isAthletic && seed % 3 === 0 ? 'jog' : 'walk',
        isPajamas: false,
        isApron: false,
        energyPace: profile.energyPace,
        capsuleRadius: capsuleR,
        showBubble: paused && npcScrollCursor % 2 === 0,
        sleeping: false,
        readingInBed: false,
      });
      npcScrollCursor++;
      continue;
    }

    // ===== 3. HOME ROUTINES (TIME-OF-DAY + BACKSTORY + BEDTIME + SLEEP) =====
    if (scene.kind === 'home') {
      const phase = computeHomePhase(
        { idx: actor.idx, role: actor.role ?? '', archetype: actor.archetype, traits: actor.traits },
        minOfDay,
        { since: actor.homeSince, until: actor.homeUntil },
      );
      if (actor.isMain) mainHomePhase = phase;
      // Keep the resident's private bedroom peaceful during bedtime prep, reading in bed, or deep sleep
      if (
        !actor.isMain &&
        (mainHomePhase === 'deep_sleep' || mainHomePhase === 'in_bed_reading' || mainHomePhase === 'bedtime_prep')
      ) {
        continue;
      }

      const visitorIdx = actor.isMain ? 0 : homeVisitorCursor++;
      const homePlan = buildHomeSteps(actor, scene, phase, profile, claimedSeats, visitorIdx);
      const sample = sampleChoreography(homePlan.steps, t, seed, scene.walkLaneZ, profile.energyPace, reduceMotion);
      let hx = sample.x;
      let hz = sample.z;
      if (!sample.sleeping && !sample.readingInBed && sample.seatHeight === undefined) {
        for (const other of resolved) {
          if (other.sleeping || other.readingInBed) continue;
          const dist = Math.hypot(hx - other.x, hz - other.z);
          if (dist < 0.82) {
            const pushDir = hx >= other.x ? 1 : -1;
            hx = other.x + pushDir * 0.92;
            hz = other.z + ((actor.idx % 2 === 0 ? 1 : -1) * 0.18);
          }
        }
      }
      // H3: conversational facing — standing chat actors turn toward the nearest chatting
      // partner within 2.6 m (same rule as the venue branch); seated keeps the seat yaw.
      let homeChatYaw = sample.yaw;
      if (CHAT_FACE_POSES.has(sample.pose) && sample.seatHeight === undefined) {
        let bestD = 2.6;
        for (const other of resolved) {
          if (other.sleeping || other.readingInBed) continue;
          if (!CHAT_FACE_POSES.has(other.pose)) continue;
          const d = Math.hypot(hx - other.x, hz - other.z);
          if (d > 0.35 && d < bestD) {
            bestD = d;
            homeChatYaw = Math.atan2(other.x - hx, other.z - hz);
          }
        }
      }
      resolved.push({
        input: actor,
        x: hx,
        y: sample.y,
        z: hz,
        yaw: homeChatYaw,
        pose: sample.pose,
        seatHeight: sample.seatHeight,
        isPajamas: homePlan.isPajamas,
        isApron: false,
        energyPace: profile.energyPace,
        capsuleRadius: capsuleR,
        showBubble: sample.showBubble,
        sleeping: sample.sleeping,
        readingInBed: sample.readingInBed,
        roomLighting: actor.isMain ? homePlan.roomLighting : undefined,
      });
      continue;
    }

    // ===== 4. WORKPLACE STAFF vs. PATRONS AT ALL 20+ TOWN VENUES =====
    let steps: ChoreographyStep[];
    let isApron = false;
    let apronColor: string | undefined;

    if (item.isWorker) {
      const workPlan = buildWorkerSteps(actor, scene, profile, claimedSeats);
      steps = workPlan.steps;
      isApron = workPlan.isApron;
      apronColor = workPlan.apronColor;
    } else {
      steps = buildPatronSteps(actor, scene, profile, claimedSeats);
    }

    const sample = sampleChoreography(steps, t, seed, scene.walkLaneZ, profile.energyPace, reduceMotion);

    // Clean 2-pass personal-space separation so non-seated patrons never clip or overlap
    let fx = sample.x;
    let fz = sample.z;
    if (sample.seatHeight === undefined) {
      for (let pass = 0; pass < 2; pass++) {
        for (const other of resolved) {
          const dx = fx - other.x;
          const dz = fz - other.z;
          const dist = Math.hypot(dx, dz);
          const minSep = 0.80;
          if (dist < minSep) {
            const ang = dist > 0.04 ? Math.atan2(dz, dx) : ((actor.idx * 2.39996 + pass * 1.1) % (Math.PI * 2));
            const push = minSep - dist + 0.08;
            fx += Math.cos(ang) * push;
            fz += Math.sin(ang) * push * 0.55;
            // Keep nicely inside walkable stage bounds
            fx = clamp(fx, -4.4, 4.4);
            fz = clamp(fz, -2.15, 1.55);
          }
        }
      }
    }

    // H3: conversational facing — a standing chat actor turns their body toward the nearest
    // chatting partner within 2.6 m so the pair makes eye contact (≤ 8° head-to-head once
    // the head turn lands); seated chat keeps the seat yaw and turns head/eyes only.
    let chatYaw = sample.yaw;
    if (CHAT_FACE_POSES.has(sample.pose) && sample.seatHeight === undefined) {
      let bestD = 2.6;
      for (const other of resolved) {
        if (other.sleeping || other.readingInBed) continue;
        if (!CHAT_FACE_POSES.has(other.pose)) continue;
        const d = Math.hypot(fx - other.x, fz - other.z);
        if (d > 0.35 && d < bestD) {
          bestD = d;
          chatYaw = Math.atan2(other.x - fx, other.z - fz);
        }
      }
    }

    resolved.push({
      input: actor,
      x: fx,
      y: sample.y,
      z: fz,
      yaw: chatYaw,
      pose: sample.pose,
      seatHeight: sample.seatHeight,
      isPajamas: false,
      isApron,
      apronColor,
      energyPace: profile.energyPace,
      capsuleRadius: capsuleR,
      showBubble: sample.showBubble || Boolean(actor.showBubble && sample.pose === 'chat'),
      sleeping: false,
      readingInBed: false,
    });
  }

  return resolved;
}
