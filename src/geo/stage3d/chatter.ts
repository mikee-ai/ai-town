/**
 * Speech-bubble scheduler for the live 3D stage.
 *
 * Pure and deterministic, so the canvas HUD and the voice layer agree on which
 * line is on screen at any instant. Real `geoChats` transcripts play line by
 * line; visible chat pairs without a transcript get short, coherent exchanges
 * seeded from both channel numbers. Nothing here touches the DOM or Three.js.
 */

import { clamp, hash32 } from './math';

export type BubbleActor = {
  channelNumber: number;
  name: string;
  x: number;
  y: number;
  isMain: boolean;
  showBubble: boolean;
  sleeping?: boolean;
};

export type BubbleLine = {
  channelNumber: number;
  speaker: string;
  text: string;
  isMain: boolean;
  source: 'chat' | 'ambient' | 'solo';
  /** Milliseconds since this line appeared. Drives the fade-in. */
  sinceMs: number;
  /** Stable identity for the voice layer. */
  signature: string;
};

export type BubbleChat = {
  _id?: string;
  names: string[];
  transcript: { speaker: string; text: string }[];
  createdAt?: number;
};

export type BubbleScene = {
  kind: string;
  minuteOfDay: number;
  tempF?: number;
  isRaining: boolean;
};

export type BubbleFrame = {
  bubbles: Map<number, BubbleLine>;
  voiceLine: BubbleLine | null;
  /** Both sides of each conversation, so the stage can animate their mouths. */
  talking: Set<number>;
};

export type ChatLineTiming = {
  index: number;
  speaker: string;
  text: string;
  startMs: number;
  endMs: number;
};

const LINE_GAP_MS = 420;
const BUCKET_MS = 5200;
const PAIR_RADIUS_PX = 260;
const MAX_AMBIENT_PAIRS = 3;

/** Per-line durations: short replies stay short, long lines get a beat more. */
export function chatLineTimings(chat: BubbleChat): ChatLineTiming[] {
  let cursor = 0;
  const out: ChatLineTiming[] = [];
  for (let i = 0; i < chat.transcript.length; i++) {
    const raw = chat.transcript[i];
    const text = raw.text.trim();
    if (!text) continue;
    const duration = clamp(1750 + text.length * 42, 2400, 5600);
    out.push({ index: i, speaker: raw.speaker, text, startMs: cursor, endMs: cursor + duration });
    cursor += duration + LINE_GAP_MS;
  }
  return out;
}

export function chatPlayback(
  chat: BubbleChat,
  startedAtMs: number,
  nowMs: number,
): { index: number; speaker: string; text: string; sinceMs: number } | null {
  if (!Number.isFinite(startedAtMs) || !Number.isFinite(nowMs)) return null;
  const elapsed = nowMs - startedAtMs;
  if (elapsed < 0) return null;
  const timings = chatLineTimings(chat);
  for (const t of timings) {
    if (elapsed < t.endMs + LINE_GAP_MS) {
      return {
        index: t.index,
        speaker: t.speaker,
        text: t.text,
        sinceMs: Math.max(0, elapsed - t.startMs),
      };
    }
  }
  return null;
}

type Exchange = readonly [string, string];

const CAFE: readonly Exchange[] = [
  ['They finally fixed the espresso machine.', "About time. I've been on drip all week."],
  ["You want the window seat?", "Only if the sun's not in my eyes."],
  ["I'm getting the usual. You?", 'Same. I keep saying I will branch out.'],
  ["That table's been open ten minutes.", 'Then sit before someone else does.'],
  ['You try the cardamom bun?', "Once. I'd do it again."],
  ["I can't stay long.", 'Five minutes. You always say that.'],
];

const STREET: readonly Exchange[] = [
  ['They fixed that crosswalk light.', 'Took them long enough.'],
  ['You see the line at the bakery?', "Every Saturday. I'm not waiting in it."],
  ['Walking or driving?', "Walking. Parking downtown's a joke."],
  ["I'm late for the thing at the library.", "You're always late for the thing."],
  ['Was that the 3:10 bus?', 'Ran right past me.'],
  ['They repave the block Monday.', 'So the detour gets worse. Great.'],
];

const PARK: readonly Exchange[] = [
  ['The maples are turning early.', "My yard's already covered."],
  ["Your dog's got more energy than both of us.", 'He gets that from my wife.'],
  ['You take the trail loop?', 'Only when I have time to kill.'],
  ['New benches on the north side.', 'About time.'],
  ['Is that a hawk?', "No, a grackle. They're everywhere."],
  ['Two laps and I quit.', 'You said that after one.'],
];

const BAR: readonly Exchange[] = [
  ['You want to split the plate?', "Only if you're okay with the hot one."],
  ["What's on draft?", 'Same as last week. I checked.'],
  ['You see the game?', "Don't."],
  ['Are we waiting on anyone else?', 'They texted. Running late.'],
  ["The cobbler's still on the menu.", "Then I'm staying."],
];

const RESTAURANT: readonly Exchange[] = [
  ['Do we need a reservation?', 'On a Tuesday? No.'],
  ['You had this before?', "Once, in Charlotte. It's better here."],
  ['I cannot finish this.', 'They box it. Ask.'],
  ['She said the soup is the thing.', 'She says that every week.'],
];

const STORE: readonly Exchange[] = [
  ['You need anything from the back?', "More of the small bags. We're low."],
  ['They moved the aisle again.', 'Third time this year.'],
  ["That's not the brand you get.", 'They were out.'],
  ['Want me to grab a cart?', "Just a basket. I'm not staying."],
  ['Do we have the receipt?', 'In the bag. Probably.'],
];

const LIBRARY: readonly Exchange[] = [
  ['You finished that one already?', "I skipped the middle. Don't tell anyone."],
  ['The new issue came in.', "I'll take two. One's for my brother."],
  ["The meeting room's booked.", 'Take the chairs by the window.'],
  ['Looking for something for my niece.', 'Try the shelf by the door.'],
];

const GYM: readonly Exchange[] = [
  ['You using the bench?', "Two more sets and it's yours."],
  ['You want to push legs?', 'No. I want to survive tomorrow.'],
  ["The AC's down again.", 'I noticed.'],
  ['You see the guy with the speaker?', 'Every Tuesday.'],
];

const WORK: readonly Exchange[] = [
  ["The printer's down again.", "I'm not calling maintenance."],
  ['Did the order come in?', "It's on the loading dock."],
  ['Are you taking lunch?', 'After this call. If it ends.'],
  ['They moved the meeting to two.', 'Of course they did.'],
  ['You got the numbers?', "I'm sending them now."],
];

const HOME: readonly Exchange[] = [
  ['Did you leave the porch light on?', "It's been on all night."],
  ["The kettle's going.", "I'll be there."],
  ["We're out of the good coffee.", 'Add it to the list.'],
  ['Did the trash go out?', "It's Thursday. Yes."],
];

const RAIN: readonly Exchange[] = [
  ['I left the umbrella in the car.', 'Of course you did.'],
  ['Is it supposed to stop?', 'Not until Thursday.'],
  ['The whole shop crowded the door when it started.', 'I know. I was in it.'],
  ['That gutter is going to be a problem.', "It's been a problem."],
];

const HEAT: readonly Exchange[] = [
  ["It's not even noon and I'm done.", 'Drink some water.'],
  ["My car's going to be an oven.", 'Crack the windows this time.'],
  ['You want to walk?', 'In this? No.'],
];

const COLD: readonly Exchange[] = [
  ['My hands are already numb.', 'Keep them in your pockets.'],
  ['You think it will ice tonight?', 'They said above freezing.'],
  ["The heater's making that noise again.", 'Let it warm up first.'],
];

const MORNING: readonly Exchange[] = [
  ["You're up early.", "Couldn't sleep. Beat the traffic, at least."],
  ['Coffee first, then talking.', "That's fair."],
];

const NIGHT: readonly Exchange[] = [
  ['You heading out already?', 'Early shift tomorrow.'],
  ['Everything closes too early here.', "It's a Tuesday."],
];

const SOLO: readonly string[] = [
  "Yeah, I'm almost there.",
  'No, the other one. By the library.',
  "Tell them I'll call back after six.",
  "I'm walking in now.",
  "Can you hear me? I'm outside.",
  "Two minutes. The light's still red.",
  'Get the table by the window.',
  "I'll grab it on the way home.",
  "It's pouring. I'll wait it out.",
  'Parked on the far side. Give me a minute.',
];

function normalizeKind(kind: string): string {
  const k = kind.toLowerCase();
  if (/cafe|coffee|bakery|deli/.test(k)) return 'cafe';
  if (/bar|pub|tavern/.test(k)) return 'bar';
  if (/restaurant|diner|grill|food/.test(k)) return 'restaurant';
  if (/park|trail|garden|green/.test(k)) return 'park';
  if (/store|market|shop|grocery/.test(k)) return 'store';
  if (/library|book/.test(k)) return 'library';
  if (/gym|fitness|studio/.test(k)) return 'gym';
  if (/office|work|community|cowork/.test(k)) return 'work';
  if (/home|house|apartment/.test(k)) return 'home';
  return 'street';
}

function poolFor(kind: string): readonly Exchange[] {
  switch (normalizeKind(kind)) {
    case 'cafe':
      return CAFE;
    case 'bar':
      return BAR;
    case 'restaurant':
      return RESTAURANT;
    case 'park':
      return PARK;
    case 'store':
      return STORE;
    case 'library':
      return LIBRARY;
    case 'gym':
      return GYM;
    case 'work':
      return WORK;
    case 'home':
      return HOME;
    default:
      return STREET;
  }
}

function weatherPool(scene: BubbleScene): readonly Exchange[] | null {
  if (scene.isRaining) return RAIN;
  if (typeof scene.tempF === 'number' && scene.tempF >= 92) return HEAT;
  if (typeof scene.tempF === 'number' && scene.tempF <= 38) return COLD;
  if (scene.minuteOfDay >= 5 * 60 && scene.minuteOfDay < 11 * 60) return MORNING;
  if (scene.minuteOfDay >= 20 * 60 || scene.minuteOfDay < 5 * 60) return NIGHT;
  return null;
}

/** The exchange is stable for two buckets so the reply answers the right line. */
export function ambientExchange(
  scene: BubbleScene,
  pairSeed: number,
  slot: number,
): Exchange {
  const h = hash32(pairSeed + Math.imul(slot + 1, 0x9e3779b1));
  const special = weatherPool(scene);
  if (special && (h & 3) === 0) return special[h % special.length];
  const pool = poolFor(scene.kind);
  return pool[h % pool.length];
}

export function ambientSolo(scene: BubbleScene, seed: number, slot: number): string {
  const h = hash32(seed + Math.imul(slot + 1, 0x85ebca6b));
  const special = weatherPool(scene);
  if (special && scene.isRaining && (h & 1) === 0) {
    return special[h % special.length][0];
  }
  return SOLO[h % SOLO.length];
}

function normalizeName(name: string): string {
  return name.trim().toLowerCase();
}

function findActor(actors: BubbleActor[], name: string): BubbleActor | null {
  const target = normalizeName(name);
  const exact = actors.find((a) => normalizeName(a.name) === target);
  if (exact) return exact;
  const firstName = target.split(' ')[0];
  return actors.find((a) => normalizeName(a.name).split(' ')[0] === firstName) ?? null;
}

function distance(a: BubbleActor, b: BubbleActor): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export type BubbleFrameInput = {
  actors: BubbleActor[];
  chat: BubbleChat | null;
  chatStartedAtMs: number | null;
  nowMs: number;
  scene: BubbleScene;
  maxAmbientPairs?: number;
};

/**
 * Produce the bubbles visible at `nowMs` and the one line the audio layer
 * should speak. A live transcript wins over ambient talk; participants in it
 * are held out of ambient pairings for the duration of the conversation.
 */
export function buildBubbleFrame(input: BubbleFrameInput): BubbleFrame {
  const bubbles = new Map<number, BubbleLine>();
  const talking = new Set<number>();
  let voiceLine: BubbleLine | null = null;
  const actors = input.actors.filter((a) => Number.isFinite(a.channelNumber));
  const chat = input.chat;
  const startedAt = input.chatStartedAtMs;

  let play: ReturnType<typeof chatPlayback> = null;
  if (chat && startedAt !== null) {
    play = chatPlayback(chat, startedAt, input.nowMs);
  }

  const busy = new Set<number>();
  if (play && chat) {
    // Both people in a live conversation are unavailable for small talk, even
    // on the partner's listening turn.
    for (const a of actors) {
      if (chat.names.some((n) => normalizeName(n) === normalizeName(a.name))) {
        busy.add(a.channelNumber);
        talking.add(a.channelNumber);
      }
    }
  }

  if (play && chat) {
    const speaker = findActor(actors, play.speaker);
    if (speaker) {
      const chatKey = chat._id ?? `${chat.createdAt ?? 'na'}:${chat.names.join('|')}`;
      const line: BubbleLine = {
        channelNumber: speaker.channelNumber,
        speaker: speaker.name,
        text: play.text,
        isMain: speaker.isMain,
        source: 'chat',
        sinceMs: play.sinceMs,
        signature: `chat:${chatKey}:${play.index}`,
      };
      bubbles.set(speaker.channelNumber, line);
      voiceLine = line;
    }
  }

  const bucket = Math.floor(input.nowMs / BUCKET_MS);
  const turn = ((bucket % 2) + 2) % 2;
  const sinceMs = input.nowMs - bucket * BUCKET_MS;
  const slot = Math.floor(bucket / 2);

  const paired = new Set<number>();
  const maxPairs = input.maxAmbientPairs ?? MAX_AMBIENT_PAIRS;
  let pairCount = 0;

  const addPair = (a: BubbleActor, b: BubbleActor) => {
    paired.add(a.channelNumber);
    paired.add(b.channelNumber);
    talking.add(a.channelNumber);
    talking.add(b.channelNumber);
    const lo = Math.min(a.channelNumber, b.channelNumber);
    const hi = Math.max(a.channelNumber, b.channelNumber);
    const pairSeed = lo * 7919 + hi * 104729;
    const exchange = ambientExchange(input.scene, pairSeed, slot);
    const speaker = turn === 0 ? a : b;
    const line: BubbleLine = {
      channelNumber: speaker.channelNumber,
      speaker: speaker.name,
      text: exchange[turn],
      isMain: speaker.isMain,
      source: 'ambient',
      sinceMs,
      signature: `ambient:${lo}:${hi}:${bucket}`,
    };
    bubbles.set(speaker.channelNumber, line);
    if (!voiceLine && (a.isMain || b.isMain)) voiceLine = line;
    pairCount += 1;
  };

  // The star always has someone to talk to when a neighbour is on screen, even
  // if the schedule put both of them in a quiet pose.
  const main = actors.find((a) => a.isMain && !a.sleeping);
  if (main && !busy.has(main.channelNumber) && !bubbles.has(main.channelNumber)) {
    let best: BubbleActor | null = null;
    let bestDistance = PAIR_RADIUS_PX;
    for (const b of actors) {
      if (b === main || b.sleeping || busy.has(b.channelNumber) || bubbles.has(b.channelNumber)) continue;
      const d = distance(main, b);
      if (d < bestDistance) {
        best = b;
        bestDistance = d;
      }
    }
    if (best) addPair(main, best);
  }

  // Prefer people already in a chat pose, but let any two nearby neighbours
  // talk: the renderer opens their mouths from the `talking` set below.
  const candidates = actors
    .filter((a) => !a.sleeping && !busy.has(a.channelNumber) && !bubbles.has(a.channelNumber))
    .sort((a, b) => {
      if (a.showBubble !== b.showBubble) return a.showBubble ? -1 : 1;
      return a.isMain === b.isMain ? a.channelNumber - b.channelNumber : a.isMain ? -1 : 1;
    });

  for (const a of candidates) {
    if (pairCount >= maxPairs) break;
    if (paired.has(a.channelNumber)) continue;

    let best: BubbleActor | null = null;
    let bestDistance = PAIR_RADIUS_PX;
    for (const b of candidates) {
      if (b === a || paired.has(b.channelNumber)) continue;
      const d = distance(a, b);
      if (d < bestDistance) {
        best = b;
        bestDistance = d;
      }
    }
    if (!best) continue;
    addPair(a, best);
  }

  // A resident chatting alone reads as a phone call rather than a mute bubble.
  if (
    main &&
    !busy.has(main.channelNumber) &&
    !paired.has(main.channelNumber) &&
    !bubbles.has(main.channelNumber)
  ) {
    const soloBucket = Math.floor(bucket / 3);
    if (bucket % 3 === 0) {
      const text = ambientSolo(input.scene, main.channelNumber * 31 + 7, soloBucket);
      const line: BubbleLine = {
        channelNumber: main.channelNumber,
        speaker: main.name,
        text,
        isMain: true,
        source: 'solo',
        sinceMs,
        signature: `solo:${main.channelNumber}:${bucket}`,
      };
      bubbles.set(main.channelNumber, line);
      talking.add(main.channelNumber);
      voiceLine = voiceLine ?? line;
    }
  }

  return { bubbles, voiceLine, talking };
}

