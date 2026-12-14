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
import { venueOpenAt } from '../environment';
import { clamp, hash32, smoothstep, type Vec3 } from './math';
import { SEATED_POSES, type Pose, type PoseBlend } from './characters';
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
  stopSince?: number;
  stopUntil?: number;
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
  /** True when watching a live concert / comedy show so the actor sways & nods to the beat. */
  stageGroove?: boolean;
  /** H2: smooth cubic-Hermite joint-target transition when pose changes continuously over t. */
  poseBlend?: PoseBlend;
};

export type BehaviorFrameContext = {
  scene: BuiltScene3D;
  placeTitle: string;
  minOfDay: number;
  t: number;
  reduceMotion: boolean;
  crowdAllowed: boolean;
  isRaining: boolean;
  /** RS-108 / O1: optional deterministic cap on incidental crowd actors (star never counts). */
  crowdBudget?: number;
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
  dwellScale: number;
  expressiveness: number;
  isKitchen: boolean;
  isAthletic: boolean;
  isSocial: boolean;
  isStudious: boolean;
  isPlantLover: boolean;
};

function analyzeBackstory(actor: StageActorInput): BackstoryProfile {
  const blob = `${actor.role ?? ''} ${(actor.traits ?? []).join(' ')} ${actor.bio ?? ''} ${actor.householdNote ?? ''} ${actor.currentGoal ?? ''} ${actor.stopActivity ?? ''}`.toLowerCase();
  let hobby: BackstoryProfile['hobby'] = 'bookish';
  if (/herb|plant|garden|porch|florist|botan|fern|succulent/.test(blob)) hobby = 'plants';
  else if (/music|guitar|paint|sketch|watercolor|art|write|journal|poet|photo|craft|creative|gallery|potter|sculpt/.test(blob)) hobby = 'creative';
  else if (/trainer|yoga|run|hike|gym|cycl|swim|athletic|fitness|outdoor|dog|marathon/.test(blob)) hobby = 'fitness';
  else if (/chef|cook|bake|pastry|barista|recipe|sourdough|culinary|roast|supper|espresso/.test(blob)) hobby = 'culinary';
  else if (/read|book|librar|history|analyt|curious|attorney|paralegal|teacher|professor|quiet|study|archivist|editor/.test(blob)) hobby = 'bookish';
  else if (/warm|host|gregarious|social|lively|outgoing|community|realtor|bartend/.test(blob)) hobby = 'social';
  else {
    const pool: BackstoryProfile['hobby'][] = ['bookish', 'social', 'creative', 'culinary', 'plants', 'fitness'];
    hobby = pool[hash32(actor.idx) % pool.length];
  }

  const isAthletic = /trainer|yoga|run|athletic|energetic|brisk|fitness|hiker|cycl/.test(blob);
  const isCalm = /calm|quiet|gentle|patient|contemplat|methodic|elder|retired|unhurried/.test(blob);
  const isSocial = /warm|chat|gregarious|social|lively|friendly|outgoing|host|bartender|welcoming/.test(blob);
  const isKitchen = /chef|line cook|sous chef|baker|pastry/.test(blob);
  const isStudious = /professor|librar|archivist|editor|writer|attorney|lawyer|accountant|analyst|research|book/.test(blob);
  const isPlantLover = hobby === 'plants' || /herb|plant|garden|porch|window box/.test(blob);

  let basePace = isAthletic ? 1.15 : isCalm ? 0.87 : isSocial ? 1.04 : 1.0;

  // Modulate cadence from live moodScore, vitalsMood, and resident age
  const moodStr = (actor.vitalsMood ?? '').toLowerCase();
  if (actor.moodScore !== undefined) {
    basePace += clamp((actor.moodScore - 58) * 0.0024, -0.09, 0.09);
  }
  if (/energized|inspired|lively|upbeat|cheerful|excited|focused/.test(moodStr)) basePace += 0.05;
  else if (/tired|sleepy|drowsy|exhausted|drained|weary|unhurried|melancholy/.test(moodStr)) basePace -= 0.08;

  if (actor.age !== undefined) {
    if (actor.age >= 68) basePace -= 0.06;
    else if (actor.age >= 56) basePace -= 0.025;
    else if (actor.age <= 27) basePace += 0.035;
  }

  const jitter = ((hash32(actor.idx * 7 + 3) % 15) - 7) * 0.014;
  const energyPace = clamp(basePace + jitter, 0.76, 1.26);

  const dwellRaw =
    (isCalm || isStudious ? 1.14 : isAthletic ? 0.90 : 1.0) +
    (((hash32(actor.idx * 11 + 9) % 13) - 6) * 0.018);
  const dwellScale = clamp(dwellRaw, 0.82, 1.24);
  const expressiveness = clamp(
    (isSocial ? 1.22 : isCalm ? 0.82 : 1.0) + ((actor.moodScore ?? 62) - 60) * 0.004,
    0.7,
    1.35,
  );

  return {
    hobby,
    energyPace,
    dwellScale,
    expressiveness,
    isKitchen,
    isAthletic,
    isSocial,
    isStudious,
    isPlantLover,
  };
}

/** H2: Sit-down / stand-up transition duration vs standing-to-standing pose transition duration. */
export const SIT_STAND_BLEND_S = 0.65;
export const POSE_SWITCH_BLEND_S = 0.24;

type PoseTrackState = {
  pose: Pose;
  prevPose: Pose;
  changedAt: number;
  lastT: number;
  dur: number;
  base?: { from: Pose; w: number };
};
const poseTransitionMap = new Map<string, PoseTrackState>();

function resolveActorPoseBlend(
  key: string,
  nextPose: Pose,
  t: number,
  reduceMotion: boolean,
): PoseBlend | undefined {
  if (reduceMotion) {
    poseTransitionMap.delete(key);
    return undefined;
  }
  if (poseTransitionMap.size > 512) {
    poseTransitionMap.clear();
  }
  const prev = poseTransitionMap.get(key);
  // Reset cleanly on initial sighting, non-advancing / rewound t, stale >120s window, or coarse >1.5s test seeks
  if (
    !prev ||
    t <= prev.lastT ||
    t < prev.changedAt - 0.01 ||
    t - prev.changedAt > 120 ||
    t - prev.lastT > 1.5
  ) {
    poseTransitionMap.set(key, {
      pose: nextPose,
      prevPose: nextPose,
      changedAt: t,
      lastT: t,
      dur: POSE_SWITCH_BLEND_S,
    });
    return undefined;
  }

  const dt = t - prev.lastT;
  const prevElapsed = Math.max(0, t - prev.changedAt);
  const prevW = prev.pose !== prev.prevPose ? smoothstep(0, 1, clamp(prevElapsed / prev.dur, 0, 1)) : 1;

  if (nextPose !== prev.pose) {
    const isSitStand = SEATED_POSES.has(prev.pose) !== SEATED_POSES.has(nextPose);
    const dur = isSitStand ? SIT_STAND_BLEND_S : POSE_SWITCH_BLEND_S;
    const changedAt = t - Math.min(dt * 0.5, 1 / 60);
    const base = prevW < 0.999 ? { from: prev.prevPose, w: prevW } : undefined;
    poseTransitionMap.set(key, {
      pose: nextPose,
      prevPose: prev.pose,
      changedAt,
      lastT: t,
      dur,
      base,
    });
    const w = smoothstep(0, 1, clamp((t - changedAt) / dur, 0, 1));
    if (w >= 0.999) return undefined;
    return base ? { from: prev.pose, w, base } : { from: prev.pose, w };
  }

  prev.lastT = t;
  if (prev.pose === prev.prevPose || prevW >= 0.999) {
    prev.prevPose = prev.pose;
    prev.base = undefined;
    return undefined;
  }
  return prev.base ? { from: prev.prevPose, w: prevW, base: prev.base } : { from: prev.prevPose, w: prevW };
}

/**
 * H4: destination storefront doorway world X for the street star (the renderer keeps
 * buildings locked to an 18 m tile grid, so the doorway sits at a fixed world position
 * and the star walks TO it instead of treadmill-walking forever).
 */
const STREET_DOOR_X = 12.2;
/** H3: poses whose actors turn toward a chat partner (standing = body + head, seated = head/eyes only). */
const CHAT_FACE_POSES = new Set<Pose>(['chat', 'coffee', 'sit_chat', 'sit_coffee', 'sit_drink', 'sit_relax']);

type StreetSample = { lastProgRaw: number; prog: number; t: number; dir: 1 | -1 };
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

  // Main resident at home — 9 real human circadian phases (including 3 AM night_awake population)!
  if (phase === 'night_awake') {
    if (kitchen) addStep(steps, kitchen, 'coffee', 13);
    addStep(steps, seat ?? rug, seat ? 'sit_relax' : 'phone_scroll', 15);
    if (win) addStep(steps, win, 'window_gaze', 11);
    return { steps, isPajamas: true, roomLighting: 'bedside' };
  }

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
    const dw = profile.dwellScale;
    if (kitchen) addStep(steps, kitchen, 'cook', Math.round(11 * dw));
    if (profile.isPlantLover && plant) addStep(steps, plant, 'plants', Math.round(10 * dw));
    else if (profile.hobby === 'fitness' && rug) addStep(steps, rug, 'yoga_stretch', Math.round(11 * dw));
    else if (win) addStep(steps, win, 'coffee', Math.round(9 * dw));
    addStep(steps, seat ?? win, seat ? 'sit_coffee' : 'coffee', Math.round(12 * dw));
    addStep(steps, dresser ?? door ?? rug, 'tidy_up', Math.round(9 * dw));
    return { steps, isPajamas: false, roomLighting: 'normal' };
  }

  if (phase === 'evening_dinner') {
    const dw = profile.dwellScale;
    if (kitchen) addStep(steps, kitchen, 'cook', Math.round(13 * dw));
    addStep(steps, seat ?? rug, seat ? 'sit_eat' : 'eat', Math.round(13 * dw));
    if (kitchen) addStep(steps, kitchen, 'wipe_counter', Math.round(10 * dw));
    if (profile.isPlantLover && plant) addStep(steps, plant, 'plants', Math.round(9 * dw));
    addStep(steps, win ?? seat ?? rug, win ? 'coffee' : 'sit_relax', Math.round(10 * dw));
    return { steps, isPajamas: false, roomLighting: 'normal' };
  }

  // 'night_unwind' or 'day_home' — deeply driven by resident's backstory hobby, goals & time of day!
  const dw = profile.dwellScale;
  const isDaytimeHome = phase === 'day_home';
  if (profile.hobby === 'plants') {
    if (kitchen && isDaytimeHome) addStep(steps, kitchen, 'coffee', Math.round(9 * dw));
    addStep(steps, plant ?? win, plant ? 'plants' : 'window_gaze', Math.round(12 * dw));
    addStep(steps, shelf ?? dresser, shelf ? 'browse_shelf' : 'tidy_up', Math.round(10 * dw));
    addStep(steps, seat ?? rug, seat ? 'sit_read' : 'read', Math.round(14 * dw));
    addStep(steps, win ?? rug, 'window_gaze', Math.round(9 * dw));
  } else if (profile.hobby === 'fitness') {
    addStep(steps, rug ?? win, 'yoga_stretch', Math.round(13 * dw));
    addStep(steps, kitchen ?? win, kitchen ? 'coffee' : 'window_gaze', Math.round(10 * dw));
    if (plant && profile.isPlantLover) addStep(steps, plant, 'plants', Math.round(9 * dw));
    addStep(steps, seat ?? rug, seat ? (isDaytimeHome ? 'sit_coffee' : 'sit_phone') : 'phone_scroll', Math.round(11 * dw));
  } else if (profile.hobby === 'culinary') {
    addStep(steps, kitchen ?? dresser, kitchen ? 'cook' : 'tidy_up', Math.round(13 * dw));
    addStep(steps, seat ?? rug, seat ? 'sit_coffee' : 'coffee', Math.round(12 * dw));
    if (shelf) addStep(steps, shelf, 'browse_shelf', Math.round(9 * dw));
    addStep(steps, kitchen ?? win, kitchen ? 'wipe_counter' : 'window_gaze', Math.round(10 * dw));
  } else if (profile.hobby === 'social') {
    addStep(steps, seat ?? rug, seat ? 'sit_phone' : 'phone_scroll', Math.round(11 * dw));
    addStep(steps, rug ?? win, 'chat', Math.round(11 * dw), { bubble: true });
    addStep(steps, kitchen ?? win ?? dresser, kitchen ? 'coffee' : 'window_gaze', Math.round(10 * dw));
    if (seat) addStep(steps, seat, 'sit_relax', Math.round(10 * dw));
  } else if (profile.hobby === 'creative') {
    addStep(steps, seat ?? rug, seat ? (isDaytimeHome && profile.isStudious ? 'type_desk' : 'sit_read') : 'read', Math.round(14 * dw));
    addStep(steps, shelf ?? dresser ?? win, shelf ? 'browse_shelf' : 'admire_art', Math.round(11 * dw));
    if (rug && isDaytimeHome) addStep(steps, rug, 'yoga_stretch', Math.round(8 * dw));
    addStep(steps, win ?? kitchen ?? rug, win ? 'window_gaze' : 'coffee', Math.round(10 * dw));
  } else {
    // bookish / studious default: pour-over -> window plants -> deep work/reading -> stretch -> evening chapter
    if (isDaytimeHome && kitchen) addStep(steps, kitchen, 'coffee', Math.round(9 * dw));
    if (profile.isPlantLover && plant) addStep(steps, plant, 'plants', Math.round(9 * dw));
    addStep(steps, seat ?? rug, seat ? (isDaytimeHome && profile.isStudious ? 'type_desk' : 'sit_read') : 'read', Math.round(14 * dw));
    addStep(steps, shelf ?? dresser, 'browse_shelf', Math.round(10 * dw));
    if (rug && isDaytimeHome) addStep(steps, rug, 'yoga_stretch', Math.round(8 * dw));
    addStep(steps, win ?? kitchen, isDaytimeHome ? 'coffee' : 'window_gaze', Math.round(10 * dw));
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
    const stageSts = sts.filter((s) => s.zone === 'stage');
    if (stageSts.length > 0) {
      const roleBlob = `${actor.role ?? ''} ${actor.vitalsActivity ?? ''} ${actor.stopActivity ?? ''}`.toLowerCase();
      const isPerformer =
        /musician|band|singer|vocal|guitar|drum|perform|comedian|comic|actor|playwright|conductor/i.test(roleBlob) &&
        !/attendant|usher|bartend|security|clerk|docent|curator|manager/i.test(roleBlob);
      if (isPerformer) {
        const freeStage = stageSts.filter((s) => !claimedSeats.has(s.id));
        const chosen = freeStage[seed % Math.max(1, freeStage.length)] ?? stageSts[0];
        claimedSeats.add(chosen.id);
        const perfPose: Pose =
          chosen.id === 'stg_drums'
            ? 'perform_drums'
            : chosen.id === 'stg_guitar'
              ? 'perform_guitar'
              : stageSts.length === 1
                ? 'speak_pulpit'
                : 'perform_vocal';
        addStep(steps, chosen, perfPose, 24);
        return { steps, isApron: false };
      }
      // Venue floor / bar staff: only dedicated bartenders tend stg_bar (max 1); attendants & co-workers watch/supervise the main floor in front of the stage!
      const barSt = sts.find((s) => s.id === 'stg_bar') ?? null;
      const isBartender = /bartend|barista|mixolog/i.test(roleBlob);
      if (barSt && isBartender && !claimedSeats.has(barSt.id)) {
        claimedSeats.add(barSt.id);
        addStep(steps, barSt, 'bartend_pour', 15);
        addStep(steps, barSt, 'wipe_counter', 11);
        return { steps, isApron: true, apronColor: '#1f2329' };
      }
      const floorPool = sts.filter((s) => (s.tag === 'stand_art' || s.tag === 'work_patrol') && s.zone !== 'stage');
      const freeFloor = floorPool.filter((s) => !claimedSeats.has(s.id));
      const primaryFloor = freeFloor.length
        ? freeFloor[seed % freeFloor.length]
        : floorPool[seed % Math.max(1, floorPool.length)];
      if (primaryFloor) {
        claimedSeats.add(primaryFloor.id);
        addStep(steps, primaryFloor, 'admire_art', 18);
      }
      if (floorPool.length > 1) {
        const secondFloor = floorPool[(seed + 3) % floorPool.length];
        addStep(steps, secondFloor, actor.isMain ? 'work_counter' : 'admire_art', 13);
      }
      return { steps, isApron: false };
    }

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
  // Playing music / performing (never send concertgoers who are "listening to music" onto the pulpit/stage!)
  if (/playing guitar|performing|singing on|at the mic|giving a talk/i.test(blob)) {
    const st = pick(['work_pulpit', 'stand_art']);
    if (st && st.zone !== 'stage') return { station: st, pose: 'speak_pulpit', duration: 16 };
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
  // Laptop / remote desk work / drafting briefs
  if (/laptop|spreadsheet|drafting|brief|manuscript|remote work|typing/i.test(blob)) {
    const st = pick(['work_desk', 'seat_study', 'seat_cafe']);
    if (st) return { station: claimIfSeat(st, claimedSeats) ?? st, pose: 'type_desk', duration: 16 };
  }
  // Catching up / meeting a friend / lively conversation
  if (/catching up|meeting|gossip|chatting|toast|laughing|regulars/i.test(blob)) {
    const st = pick(['seat_cafe', 'seat_stool', 'seat_dining', 'stand_table']);
    if (st) {
      const claimed = claimIfSeat(st, claimedSeats) ?? st;
      return { station: claimed, pose: claimed.seatHeight !== undefined ? 'sit_chat' : 'chat', duration: 15 };
    }
  }
  // Pharmacy / clinic / prescriptions
  if (/prescription|pharmacy|vial|refill|dosage|magazine in the waiting/i.test(blob)) {
    const st = pick(['work_counter', 'stand_browse', 'seat_bench']);
    if (st) {
      const claimed = claimIfSeat(st, claimedSeats) ?? st;
      return { station: claimed, pose: claimed.seatHeight !== undefined ? 'sit_read' : 'browse_shelf', duration: 15 };
    }
  }
  // Church sanctuary / pew reflection
  if (/pew|sanctuary|hymnal|stained glass|bulletin/i.test(blob)) {
    const st = pick(['seat_pew', 'work_patrol']);
    if (st) {
      const claimed = claimIfSeat(st, claimedSeats) ?? st;
      return { station: claimed, pose: claimed.seatHeight !== undefined ? 'sit_pew' : 'admire_art', duration: 16 };
    }
  }
  // Grocery / farmers market / price comparison
  if (/unit label|aisle|basket|tomato|tote|checkout belt/i.test(blob)) {
    const st = pick(['stand_browse', 'work_produce', 'work_counter']);
    if (st) return { station: st, pose: 'browse_shelf', duration: 14 };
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
  const dw = profile.dwellScale;
  const chatty = profile.isSocial || profile.expressiveness > 1.08;
  const d = (sec: number) => Math.max(7, Math.round(sec * dw));
  const steps: ChoreographyStep[] = [];

  const pick = (tags: StationTag[], claimSeat = true) => {
    const st = stationByTags(sts, tags, claimedSeats, seed);
    return claimSeat ? claimIfSeat(st, claimedSeats) : st;
  };

  const hasStage = sts.some((s) => s.zone === 'stage');

  // ★ Backstory-first: if vitalsActivity / bio describes a specific action, START there
  // (except in live concert/comedy stage halls, where audience patrons belong in front of the stage!).
  const bsFirst = hasStage ? null : backstoryFirstStation(actor, sts, claimedSeats, seed);
  if (bsFirst) {
    addStep(steps, bsFirst.station, bsFirst.pose, d(bsFirst.duration), {
      bubble: bsFirst.pose === 'chat' || bsFirst.pose === 'sit_chat',
    });
  }

  if (kind === 'bar') {
    const stool = pick(['seat_stool']);
    const ht = pick(['stand_table'], false);
    const win = pick(['stand_window'], false);
    if (stool) {
      addStep(steps, stool, 'sit_drink', d(15));
      addStep(steps, stool, chatty ? 'sit_chat' : profile.isStudious ? 'sit_read' : 'sit_phone', d(11), { bubble: chatty });
    }
    if (ht) addStep(steps, ht, chatty ? 'chat' : 'eat', d(12), { bubble: chatty });
    if (win && (!stool || seed % 3 === 0)) addStep(steps, win, 'window_gaze', d(10));
  } else if (kind === 'restaurant') {
    const host = pick(['work_host'], false);
    const chair = pick(['seat_dining']);
    if (!bsFirst && host && seed % 2 === 0) addStep(steps, host, 'chat', d(8), { bubble: true });
    if (chair) {
      addStep(steps, chair, 'sit_eat', d(16));
      addStep(steps, chair, chatty ? 'sit_chat' : 'sit_drink', d(12), { bubble: chatty });
    } else {
      addStep(steps, pick(['stand_window', 'work_host'], false), 'chat', d(12), { bubble: true });
      addStep(steps, pick(['work_counter'], false), 'phone_scroll', d(10));
    }
  } else if (kind === 'cafe' || kind === 'bakery') {
    // Purposeful multi-stop cafe life: check menu board -> order at counter -> carry coffee to table -> read/work/chat!
    const chair = pick(['seat_cafe']);
    const menuSpot = pick(['stand_browse'], false);
    const counterSpot = pick(['work_counter'], false);
    const winSpot = pick(['stand_window', 'stand_table'], false);
    if (!bsFirst && menuSpot) {
      addStep(steps, menuSpot, seed % 2 === 0 ? 'admire_art' : 'browse_shelf', d(7));
    }
    if (!bsFirst && (counterSpot ?? menuSpot)) {
      addStep(steps, counterSpot ?? menuSpot, 'chat', d(8), { bubble: true });
    }
    if (chair) {
      addStep(steps, chair, 'sit_coffee', d(14));
      const tableFollowUp: Pose =
        profile.isStudious && seed % 3 === 0
          ? 'type_desk'
          : profile.hobby === 'bookish' || profile.hobby === 'creative'
            ? 'sit_read'
            : chatty
              ? 'sit_chat'
              : 'sit_phone';
      addStep(steps, chair, tableFollowUp, d(13), { bubble: tableFollowUp === 'sit_chat' });
    } else {
      addStep(steps, winSpot, 'coffee', d(13));
      if (menuSpot) addStep(steps, menuSpot, chatty ? 'chat' : 'phone_scroll', d(10), { bubble: chatty });
    }
  } else if (kind === 'office') {
    const desk = pick(['work_desk']);
    if (desk) {
      addStep(steps, desk, 'type_desk', d(15));
      addStep(steps, pick(['work_board'], false), 'write_board', d(11));
      addStep(steps, pick(['stand_table', 'stand_window'], false), 'coffee', d(9));
    } else {
      addStep(steps, pick(['stand_table'], false), 'chat', d(12), { bubble: true });
      addStep(steps, pick(['work_shelf', 'stand_window'], false), profile.isStudious ? 'browse_shelf' : 'phone_scroll', d(11));
    }
  } else if (kind === 'library' || kind === 'bookstore') {
    const study = pick(['seat_study']);
    const shelves = sts.filter((s) => s.tag === 'work_shelf' || s.tag === 'stand_browse');
    if (shelves.length) addStep(steps, shelves[seed % shelves.length], 'browse_shelf', d(11));
    if (study) {
      addStep(steps, study, 'sit_read', d(16));
      if (profile.isStudious && seed % 2 === 0) addStep(steps, study, 'type_desk', d(12));
    }
    if (shelves.length > 1) addStep(steps, shelves[(seed + 1) % shelves.length], 'read', d(11));
  } else if (kind === 'museum' || kind === 'culture') {
    if (hasStage) {
      // Live Concert / Comedy Audience: claim distinct front-and-center floor viewing spots facing the stage!
      const crowdSpots = sts.filter((s) => s.tag === 'stand_art' && s.zone !== 'stage');
      const freeSpots = crowdSpots.filter((s) => !claimedSeats.has(s.id));
      const primarySpot = freeSpots.length
        ? freeSpots[seed % freeSpots.length]
        : crowdSpots[seed % Math.max(1, crowdSpots.length)];
      if (primarySpot) {
        claimedSeats.add(primarySpot.id);
        addStep(steps, primarySpot, seed % 4 === 0 ? 'coffee' : 'admire_art', d(22));
        if (chatty && seed % 2 === 0) {
          addStep(steps, primarySpot, 'chat', d(9), { bubble: true });
        }
      }
      if (crowdSpots.length > 1) {
        const altSpot = crowdSpots[(seed + 3) % crowdSpots.length];
        addStep(steps, altSpot, 'admire_art', d(16));
      }
    } else {
      const arts = sts.filter((s) => s.tag === 'stand_art' || s.tag === 'work_patrol');
      const bench = pick(['seat_bench']);
      if (arts.length) addStep(steps, arts[seed % arts.length], 'admire_art', d(12));
      if (arts.length > 1) addStep(steps, arts[(seed + 1) % arts.length], chatty && seed % 3 === 0 ? 'chat' : 'admire_art', d(11), { bubble: chatty && seed % 3 === 0 });
      if (bench) addStep(steps, bench, profile.hobby === 'bookish' || profile.hobby === 'creative' ? 'sit_read' : chatty ? 'sit_chat' : 'sit_relax', d(12), { bubble: chatty });
    }
  } else if (kind === 'gym') {
    // Rotate through actual 3D gym equipment!
    const equip = sts.filter((s) => s.tag === 'gym_treadmill' || s.tag === 'gym_mat' || s.tag === 'gym_rack');
    const order = equip.map((_, i) => equip[(i + seed) % equip.length]);
    for (const eq of order) {
      const p: Pose = eq.tag === 'gym_treadmill' ? 'treadmill_run' : eq.tag === 'gym_mat' ? 'yoga_stretch' : 'workout';
      addStep(steps, eq, p, d(14));
    }
  } else if (kind === 'market' || kind === 'grocery' || kind === 'shop') {
    const spots = sts.filter((s) => s.tag === 'stand_browse' || s.tag === 'work_produce' || s.tag === 'stand_table');
    for (let i = 0; i < Math.min(3, spots.length); i++) {
      addStep(steps, spots[(i + seed) % spots.length], i === 1 ? 'phone_scroll' : 'browse_shelf', d(10));
    }
    const checkout = pick(['work_counter'], false);
    if (checkout) addStep(steps, checkout, 'chat', d(8), { bubble: chatty });
  } else if (kind === 'church') {
    const pew = pick(['seat_pew']);
    if (pew) {
      addStep(steps, pew, 'sit_pew', d(16));
      addStep(steps, pew, 'sit_read', d(12));
    } else {
      addStep(steps, pick(['work_patrol'], false), 'admire_art', d(13));
    }
  } else if (kind === 'school') {
    const desk = pick(['seat_student']);
    if (desk) {
      addStep(steps, desk, 'sit_read', d(15));
      addStep(steps, desk, 'type_desk', d(11));
    } else {
      addStep(steps, pick(['work_board'], false), 'admire_art', d(12));
    }
  } else if (kind === 'hotel' || kind === 'health') {
    const counter = pick(['work_counter'], false);
    if (counter) addStep(steps, counter, 'chat', d(9), { bubble: true });
    addStep(steps, pick(['stand_browse'], false), profile.isStudious ? 'read' : 'chat', d(11), { bubble: !profile.isStudious });
    addStep(steps, pick(['stand_table'], false), 'phone_scroll', d(11));
  } else if (kind === 'community') {
    addStep(steps, pick(['work_board'], false), 'admire_art', d(11));
    addStep(steps, pick(['work_counter'], false), 'coffee', d(10));
    addStep(steps, pick(['stand_table'], false), 'chat', d(12), { bubble: true });
  } else if (kind === 'park') {
    const bench = pick(['seat_bench']);
    const plantSt = pick(['stand_plant'], false);
    const paths = sts.filter((s) => s.tag === 'outdoor_walk');
    if (profile.isAthletic) {
      for (let i = 0; i < paths.length; i++) addStep(steps, paths[(i + seed) % paths.length], 'jog', d(9));
      addStep(steps, pick(['gym_mat'], false), 'yoga_stretch', d(11));
    } else {
      if (paths[0]) addStep(steps, paths[seed % paths.length], 'window_gaze', d(9));
      if (profile.isPlantLover && plantSt) addStep(steps, plantSt, 'plants', d(10));
      if (bench) {
        const benchPose: Pose = profile.hobby === 'bookish' || profile.hobby === 'creative' ? 'sit_read' : chatty ? 'sit_chat' : 'sit_bench';
        addStep(steps, bench, benchPose, d(14), { bubble: benchPose === 'sit_chat' });
      }
      if (paths.length > 1) addStep(steps, paths[(seed + 1) % paths.length], 'coffee', d(10));
    }
  } else if (kind === 'attraction') {
    const bench = pick(['seat_bench']);
    const fount = sts.filter((s) => s.tag === 'stand_art');
    if (fount.length) addStep(steps, fount[seed % fount.length], 'admire_art', d(12));
    addStep(steps, pick(['outdoor_walk'], false), 'phone_scroll', d(10));
    if (bench) addStep(steps, bench, chatty ? 'sit_chat' : 'sit_bench', d(13), { bubble: chatty });
  } else {
    // Generic venue fallback
    const spots = sts.filter((s) => s.zone !== 'behind_counter');
    for (let i = 0; i < Math.min(3, spots.length); i++) {
      addStep(steps, spots[(i + seed) % spots.length], i === 0 ? 'chat' : i === 1 ? 'coffee' : 'phone_scroll', d(11), { bubble: i === 0 });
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
  const { scene, placeTitle, minOfDay, t, reduceMotion, crowdAllowed, crowdBudget } = ctx;
  const claimedSeats = new Set<string>();
  const resolved: ResolvedActor3D[] = [];

  // RS-108 / O1: deterministically cap incidental crowd actors when crowdBudget is supplied;
  // the star (isMain) and named non-incidental residents never count against the budget.
  let allowedIncidentalOrigIdxs: Set<number> | null = null;
  if (crowdBudget !== undefined) {
    const cap = Math.max(0, Math.floor(crowdBudget));
    const incidentals = characters
      .map((c, origIdx) => ({ c, origIdx }))
      .filter((x) => !x.c.isMain && x.c.incidental)
      .sort((a, b) => a.c.idx - b.c.idx || a.origIdx - b.origIdx);
    allowedIncidentalOrigIdxs = new Set(incidentals.slice(0, cap).map((x) => x.origIdx));
  }

  // Process main resident first, then workplace staff, then patrons so priority stations stay claimed cleanly!
  const annotated: {
    c: StageActorInput;
    origIdx: number;
    isWorker: boolean;
    priority: number;
    fixedSteps?: ChoreographyStep[];
  }[] = characters.map((c, origIdx) => {
    const hasExplicitWorkMatch =
      Boolean(c.workplace) ||
      /working shift|on shift|tending bar|pulling shots|behind the counter/i.test(
        `${c.stopActivity ?? ''} ${c.vitalsActivity ?? ''}`,
      );
    const isWorker =
      scene.kind !== 'home' &&
      scene.kind !== 'street' &&
      scene.kind !== 'park' &&
      scene.kind !== 'attraction' &&
      (c.isMain || c.incidental || hasExplicitWorkMatch) &&
      isWorkingAtVenue(c, placeTitle, scene.kind, c.stopActivity ?? c.vitalsActivity);
    const priority = c.isMain ? 0 : isWorker ? 1 : 2;
    return { c, origIdx, isWorker, priority };
  });

  // Guarantee active live performers on concert/comedy stages (10:00–01:30 show hours) & focal speakers/staff when crowdAllowed
  const stageStations = scene.stations.filter((s) => s.zone === 'stage');
  const isStageVenue = stageStations.length > 0;
  const wrappedMin = ((Math.round(minOfDay) % 1440) + 1440) % 1440;
  const inStageShowHours = venueOpenAt(scene.kind, wrappedMin) || wrappedMin >= 20 * 60 || wrappedMin < 90;
  const stageShowActive =
    isStageVenue && characters.length > 0 && (crowdAllowed || inStageShowHours);
  const focalStaffActive =
    !isStageVenue &&
    characters.length > 0 &&
    scene.kind !== 'home' &&
    !scene.isOutdoor &&
    crowdAllowed;

  if (stageShowActive || focalStaffActive) {
    const placeSeed = hash32(
      (placeTitle || scene.kind)
        .split('')
        .reduce((acc, ch) => ((acc * 31 + ch.charCodeAt(0)) | 0), 7),
    );
    const bandPalette = ['#ff5964', '#5bc0eb', '#d8ff3e', '#f2c166', '#b98cff'] as const;

    if (stageShowActive) {
      const targetIds = stageStations.length >= 3 ? ['stg_mic', 'stg_guitar', 'stg_drums'] : ['stg_mic'];
      targetIds.forEach((stId, slotIdx) => {
        const st = stageStations.find((s) => s.id === stId);
        if (!st) return;
        const pose: Pose =
          stId === 'stg_drums'
            ? 'perform_drums'
            : stId === 'stg_guitar'
              ? 'perform_guitar'
              : stageStations.length === 1
                ? 'speak_pulpit'
                : 'perform_vocal';
        const roleLabel =
          stId === 'stg_drums'
            ? 'drummer'
            : stId === 'stg_guitar'
              ? 'lead guitarist'
              : stageStations.length === 1
                ? 'stand-up comedian'
                : 'lead vocalist';
        const synthIdx = 9100 + (placeSeed % 60) * 4 + slotIdx;
        annotated.push({
          c: {
            idx: synthIdx,
            channelNumber: 0,
            name: `Stage Performer ${slotIdx + 1}`,
            color: bandPalette[(placeSeed + slotIdx) % bandPalette.length],
            pose,
            isMain: false,
            incidental: true,
            role: roleLabel,
            workplace: placeTitle,
          },
          origIdx: 9000 + slotIdx,
          isWorker: true,
          priority: 1,
          fixedSteps: [{ station: st, pose, duration: 30 }],
        });
      });
    } else if (focalStaffActive && !annotated.some((a) => a.isWorker)) {
      const isFocalHall =
        scene.kind === 'church' ||
        scene.kind === 'school' ||
        scene.stations.some((s) => s.id === 'cv_pod' || s.tag === 'work_pulpit');
      const isServiceCounter =
        scene.kind === 'bar' ||
        scene.kind === 'cafe' ||
        scene.kind === 'bakery' ||
        scene.kind === 'restaurant' ||
        scene.kind === 'hotel' ||
        scene.kind === 'health' ||
        scene.kind === 'shop';
      if (isFocalHall || isServiceCounter) {
        const synthIdx = 9400 + (placeSeed % 120);
        const fixedPulpit = isFocalHall
          ? scene.stations.find((s) => s.tag === 'work_pulpit' || s.tag === 'work_board')
          : undefined;
        annotated.push({
          c: {
            idx: synthIdx,
            channelNumber: 0,
            name: isFocalHall ? 'Speaker' : 'House Staff',
            color: bandPalette[placeSeed % bandPalette.length],
            pose: isFocalHall ? 'speak_pulpit' : 'work_counter',
            isMain: false,
            incidental: true,
            role:
              scene.kind === 'church'
                ? 'pastor'
                : scene.kind === 'school'
                  ? 'teacher'
                  : isFocalHall
                    ? 'speaker'
                    : scene.kind === 'bar'
                      ? 'bartender'
                      : scene.kind === 'cafe'
                        ? 'barista'
                        : scene.kind === 'restaurant' || scene.kind === 'bakery'
                          ? 'chef'
                          : 'receptionist',
            workplace: placeTitle,
          },
          origIdx: 9400,
          isWorker: true,
          priority: 1,
          fixedSteps: fixedPulpit
            ? [{ station: fixedPulpit, pose: fixedPulpit.tag === 'work_board' ? 'write_board' : 'speak_pulpit', duration: 24, bubble: true }]
            : undefined,
        });
      }
    }
  }

  // Re-evaluate RS-108 / O1 crowdBudget across ALL incidental actors (including synthetic focal staff)
  if (crowdBudget !== undefined) {
    const cap = Math.max(0, Math.floor(crowdBudget));
    const incidentals = annotated
      .filter((x) => !x.c.isMain && x.c.incidental)
      .sort((a, b) => a.c.idx - b.c.idx || a.origIdx - b.origIdx);
    allowedIncidentalOrigIdxs = new Set(incidentals.slice(0, cap).map((x) => x.origIdx));
  }

  annotated.sort((a, b) => a.priority - b.priority || (a.c.incidental && b.c.incidental ? a.c.idx - b.c.idx : 0) || a.origIdx - b.origIdx);

  // Track home phase of main resident so sleeping bedroom stays private
  let mainHomePhase: HomePhase | null = null;
  let homeVisitorCursor = 0;
  let npcScrollCursor = 0;

  for (const item of annotated) {
    const actor = item.c;
    if (
      allowedIncidentalOrigIdxs !== null &&
      !actor.isMain &&
      actor.incidental &&
      !allowedIncidentalOrigIdxs.has(item.origIdx)
    ) {
      continue;
    }
    const profile = analyzeBackstory(actor);
    const capsuleR = capsuleRadiusFor(actor);
    const seed = hash32(actor.idx * 31 + 17);
    const blendKey = `${scene.kind}:${actor.channelNumber || actor.idx}`;

    // ===== 1. PURPOSEFUL ONE-WAY CITY TRANSIT (NEVER PACING BACK & FORTH!) =====
    // Every building stays 100% stationary in world space while the character walks
    // continuously in ONE direction toward their actual scheduled destination (`toName`),
    // pausing briefly at a shop doorway as they arrive right before entering!
    if (scene.kind === 'street') {
      const mainDir: 1 | -1 = actor.walkReverse ? -1 : 1;
      if (actor.isMain) {
        // ===== H4: ROUTE-DRIVEN STREET WALKING — the star walks the real leg and ARRIVES =====
        // World position maps backend `walkProgress` (0..1 of the real leg) onto the world leg
        // from the entry side of the block to the destination doorway (`±12.2 m`).
        const isJogger =
          (profile.isAthletic && (seed % 3 === 0)) ||
          /walking routine|jog|run|steps/i.test(`${actor.currentGoal ?? ''} ${actor.vitalsActivity ?? ''}`);
        const startX = -mainDir * (4.2 + (seed % 4) * 0.6);
        const doorX = mainDir === 1 ? STREET_DOOR_X : -STREET_DOOR_X;
        const legLen = Math.max(4, Math.abs(doorX - startX));
        const progRaw = clamp(actor.walkProgress ?? 0.35, 0, 1);

        const walkSpeed = clamp((isJogger ? 1.48 : 1.04) * profile.energyPace, 0.7, 1.6);
        const prev = streetSamples.get(actor.idx);
        const isNewLeg =
          !prev ||
          prev.dir !== mainDir ||
          t < prev.t - 1e-4 || // time went backwards (fresh test run / seek reset)
          t - prev.t > 240 || // stale anchor (tab hidden > 4 min)
          progRaw < prev.lastProgRaw - 0.02; // backend started a new scheduled leg

        let progEff: number;
        if (isNewLeg) {
          progEff = progRaw;
        } else {
          const dt = Math.max(0, t - prev.t);
          const nearDoorNow = progRaw > 0.94 || prev.prog > 0.94;
          const baseSpeed = nearDoorNow ? 0.35 : walkSpeed;
          let stepProg = (baseSpeed * dt) / legLen;
          // If backend progRaw jumped ahead of our visual progress, catch up smoothly
          // without ever hopping > 0.24 m in a single render frame or exceeding 0.35 m/s near the door.
          if (progRaw > prev.prog && !nearDoorNow) {
            const catchUp = Math.min(progRaw - prev.prog, (0.55 * dt) / legLen, 0.22 / legLen);
            stepProg = Math.max(stepProg, Math.min((baseSpeed * dt) / legLen + catchUp * 0.5, 0.24 / legLen));
          }
          progEff = Math.min(1, prev.prog + stepProg);
          // Multi-second coarse seek to a completed leg (`star(1)` at `t + 4`) stands at the doorway.
          if (progRaw >= 1 && dt >= 2.0) {
            progEff = 1;
          }
        }
        streetSamples.set(actor.idx, { lastProgRaw: progRaw, prog: progEff, t, dir: mainDir });

        const nearDoor = progRaw > 0.94 || progEff > 0.94;
        const arrived = progEff >= 0.999;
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
          poseBlend: resolveActorPoseBlend(blendKey, mainPose, t, reduceMotion),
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
        const passerPose: Pose = profile.isAthletic && seed % 4 === 0 ? 'jog' : 'walk';
        resolved.push({
          input: actor,
          x: nx,
          y: 0.10,
          z: nz,
          yaw: walkYaw,
          pose: passerPose,
          isPajamas: false,
          isApron: false,
          energyPace: profile.energyPace,
          capsuleRadius: capsuleR,
          showBubble: false,
          sleeping: false,
          readingInBed: false,
          poseBlend: resolveActorPoseBlend(blendKey, passerPose, t, reduceMotion),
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
      const incPose: Pose = paused
        ? npcScrollCursor % 2 === 0
          ? 'chat'
          : 'phone_scroll'
        : profile.isAthletic && seed % 3 === 0
          ? 'jog'
          : 'walk';
      resolved.push({
        input: actor,
        x: nx,
        y: scene.kind === 'park' ? 0.05 : 0,
        z: nz,
        yaw: dir === 1 ? Math.PI * 0.48 : -Math.PI * 0.48,
        pose: incPose,
        isPajamas: false,
        isApron: false,
        energyPace: profile.energyPace,
        capsuleRadius: capsuleR,
        showBubble: paused && npcScrollCursor % 2 === 0,
        sleeping: false,
        readingInBed: false,
        poseBlend: resolveActorPoseBlend(blendKey, incPose, t, reduceMotion),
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
        (mainHomePhase === 'deep_sleep' ||
          mainHomePhase === 'night_awake' ||
          mainHomePhase === 'in_bed_reading' ||
          mainHomePhase === 'bedtime_prep')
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
      const homePoseBlend =
        sample.sleeping || sample.readingInBed
          ? undefined
          : resolveActorPoseBlend(blendKey, sample.pose, t, reduceMotion);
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
        showBubble: sample.showBubble || Boolean(actor.showBubble),
        sleeping: sample.sleeping,
        readingInBed: sample.readingInBed,
        roomLighting: actor.isMain ? homePlan.roomLighting : undefined,
        poseBlend: homePoseBlend,
      });
      continue;
    }

    // ===== 4. WORKPLACE STAFF vs. PATRONS AT ALL 20+ TOWN VENUES =====
    let steps: ChoreographyStep[];
    let isApron = false;
    let apronColor: string | undefined;

    if (item.fixedSteps) {
      steps = item.fixedSteps;
      for (const fs of steps) claimedSeats.add(fs.station.id);
    } else if (item.isWorker) {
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
    const onRaisedStage = sample.y >= 0.5;
    if (sample.seatHeight === undefined && !onRaisedStage) {
      for (let pass = 0; pass < 2; pass++) {
        for (const other of resolved) {
          if (other.y >= 0.5) continue;
          const dx = fx - other.x;
          const dz = fz - other.z;
          const dist = Math.hypot(dx, dz);
          const minSep = 0.84;
          if (dist < minSep) {
            const ang = dist > 0.04 ? Math.atan2(dz, dx) : ((actor.idx * 2.39996 + pass * 1.1) % (Math.PI * 2));
            const push = minSep - dist + 0.08;
            fx += Math.cos(ang) * push;
            fz += Math.sin(ang) * push * 0.55;
            // Keep nicely inside walkable bounds — and in stage halls, strictly clear of the z = -0.57 stage front!
            fx = clamp(fx, -4.4, 4.4);
            fz = clamp(fz, isStageVenue ? 0.16 : -2.15, 1.55);
          }
        }
      }
    }

    // H3: conversational facing — a standing chat actor turns their body toward the nearest
    // chatting partner within 2.6 m so the pair makes eye contact (≤ 8° head-to-head once
    // the head turn lands); seated chat keeps the seat yaw and turns head/eyes only.
    let chatYaw = sample.yaw;
    if (isStageVenue && !onRaisedStage && sample.z > -0.45 && Math.abs(fx) < 3.4) {
      // Everyone on the concert floor faces the live stage [0, -1.35] so they are actively watching the performance!
      chatYaw = Math.atan2(0 - fx, -1.35 - fz);
      if (CHAT_FACE_POSES.has(sample.pose)) {
        chatYaw += (actor.idx % 2 === 0 ? 1 : -1) * 0.25;
      }
    } else if (CHAT_FACE_POSES.has(sample.pose) && sample.seatHeight === undefined && !onRaisedStage) {
      let bestD = 2.6;
      for (const other of resolved) {
        if (other.sleeping || other.readingInBed || other.y >= 0.5) continue;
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
      showBubble: sample.showBubble || Boolean(actor.showBubble),
      sleeping: false,
      readingInBed: false,
      stageGroove: isStageVenue && !onRaisedStage && Math.abs(fx) < 3.4,
      poseBlend: resolveActorPoseBlend(blendKey, sample.pose, t, reduceMotion),
    });
  }

  return resolved;
}
