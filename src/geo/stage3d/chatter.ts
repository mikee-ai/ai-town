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
  /** Screen position of the head, in canvas pixels. The bubble draws here. */
  x: number;
  y: number;
  isMain: boolean;
  showBubble: boolean;
  sleeping?: boolean;
  /**
   * World position in metres. Pairing uses it when both people carry it, so
   * zooming the camera does not change who is close enough to talk.
   */
  wx?: number;
  wz?: number;
  /** Persona hints. They only flavour ambient lines, never the pairing. */
  role?: string;
  archetype?: string;
  traits?: string[];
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
/** A cafe table plus a step: close enough to talk without raising a voice. */
const PAIR_RADIUS_M = 4.5;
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
  ["They're repaving the block Monday.", 'So the detour gets worse. Great.'],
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

type PersonaTag = 'care' | 'teach' | 'food' | 'fix' | 'office' | 'creative' | 'retail' | 'outdoors';

const PERSONA_RULES: readonly [PersonaTag, RegExp][] = [
  ['care', /nurse|doctor|medic|therap|care|vet\b|pharmac|dental|health/i],
  ['teach', /teach|tutor|librar|coach|professor|student|school|principal|aide/i],
  ['food', /chef|cook|baker|barista|server|wait|bartend|kitchen|butcher/i],
  ['fix', /mechanic|repair|plumb|electric|contractor|carpenter|handyman|technician|maint/i],
  ['office', /account|clerk|admin|attorney|lawyer|realtor|bank|insurance|manager|analyst|engineer/i],
  ['creative', /artist|musician|writer|design|photo|actor|dancer|potter|woodwork/i],
  ['retail', /retail|store|cashier|sales|\bshop\b|florist|stylist|barber/i],
  ['outdoors', /farmer|landscap|garden|park|forest|deliver|driver|mail|postal/i],
];

/** Lines that only make sense between two people who share a kind of work. */
const PERSONA: Record<PersonaTag, readonly Exchange[]> = {
  care: [
    ['You pick up the shift Thursday?', 'Only if you take the morning.'],
    ['Room four is still waiting on labs.', 'I know. I already called.'],
    ['Did you eat anything?', "At ten. I'll eat after this."],
    ['Mrs. Hargrove asked for you again.', 'She always does.'],
    ['You want me to cover the desk?', 'Ten minutes. Then I need it back.'],
    ['He asked for the good pen again.', 'Hide it.'],
  ],
  teach: [
    ['You got the copies made?', 'Two minutes before the bell.'],
    ['Third period was quiet today.', 'That never happens.'],
    ['They moved the assembly to Friday.', 'Of course they did.'],
    ['You still have my marker?', 'On your desk, under the stack.'],
    ['You have the room key?', 'Front office. Same drawer.'],
    ['They cut the copy budget again.', 'Then we share.'],
  ],
  food: [
    ['Two more plates on the rail.', 'I see them.'],
    ["We're low on the good bread.", "I'll call it in."],
    ["That's the last of the soup.", 'Then take it off the board.'],
    ['You take the early prep?', 'If you close.'],
    ['The walk-in is running warm.', 'I will call the guy.'],
    ['Table six sent it back.', 'What did they order?'],
  ],
  fix: [
    ['That pump is going to fail.', "It already failed. I'm waiting on a part."],
    ['You got the torque spec?', 'On the bench, third page.'],
    ['The breaker tripped again.', "Something's drawing too much."],
    ["One more hour on this and I'm done.", 'You said that at noon.'],
    ['You want me to hold the light?', 'Point it at the coupling.'],
    ['That noise is not normal.', 'It has been normal for a year.'],
  ],
  office: [
    ["The order's still not in the system.", "I'll re-send it."],
    ['Did the contract come back?', "Signed. It's in the folder."],
    ['They want it by end of day.', 'Then they should have asked Monday.'],
    ['You taking the call?', "You take it. I'm on the other one."],
    ['Did you send the revised sheet?', 'Ten minutes ago.'],
    ['The meeting moved again.', 'To when?'],
  ],
  creative: [
    ["The light's better after four.", 'Then we shoot after four.'],
    ["I can't get this line right.", 'Read it back to me.'],
    ["That's the take.", 'Watch the last ten seconds again.'],
    ['You finish the print?', "Three pulls. The second one's the keeper."],
    ['The client wants it warmer.', 'Everything warmer.'],
    ['You save the outtakes?', 'All of them.'],
  ],
  retail: [
    ['The sale tags end tonight.', "I'll start pulling them."],
    ['Do we have this in a medium?', 'Two in the back.'],
    ['Register four is down.', 'Use three and tell the line.'],
    ['You see the count sheet?', "On the counter. I'm almost done."],
    ['Someone left a cart in the aisle.', 'I will get it.'],
    ['The delivery is short again.', 'Count it twice.'],
  ],
  outdoors: [
    ['The back fence needs a new post.', "It's on the list."],
    ["The truck's running late.", 'Then everything is running late.'],
    ['You want the last cut?', 'No, leave the shade.'],
    ["It'll rain before we finish.", 'We finish anyway.'],
    ['The gate was open again.', 'I will fix the latch.'],
    ['We are losing the light.', 'Ten more minutes.'],
  ],
};

/** `{name}` becomes the listener's first name when the line is drawn. */
const NAME_CALLS: readonly Exchange[] = [
  ['{name}, you want the last one?', 'Take it. I had one earlier.'],
  ['{name}, you got a minute?', 'After this. Give me two.'],
  ['{name}, you going to the thing?', "I'll be there. Late."],
  ['{name}, the usual?', 'You know it.'],
  ['{name}, you hear that?', 'I heard it.'],
  ['{name}, you parked on the street?', "Where else? There's no lot."],
  ['{name}, did you get the text?', 'This morning. I forgot to answer.'],
  ['{name}, how was the drive?', 'Long. Same as always.'],
  ['{name}, did you lock the door?', 'On my way out.'],
  ['{name}, you want a coffee?', 'Only if you are going.'],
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

/** First matching persona tag for a resident, or null for a plain townsperson. */
export function personaTagFor(actor: {
  role?: string;
  archetype?: string;
  traits?: string[];
}): PersonaTag | null {
  const haystack = `${actor.role ?? ''} ${actor.archetype ?? ''} ${(actor.traits ?? []).join(' ')}`;
  if (!haystack.trim()) return null;
  for (const [tag, re] of PERSONA_RULES) {
    if (re.test(haystack)) return tag;
  }
  return null;
}

/**
 * Pick one exchange for a pair. It is stable for two buckets so the reply
 * answers the right line. One turn in four uses the listener's name; with a
 * shared job tag, half the turns use shop talk.
 */
export function ambientExchange(
  scene: BubbleScene,
  pairSeed: number,
  slot: number,
  people?: readonly Pick<BubbleActor, 'name' | 'role' | 'archetype' | 'traits'>[],
): Exchange {
  const h = hash32(pairSeed + Math.imul(slot + 1, 0x9e3779b1));
  if (people && people.length) {
    // Shop talk needs a shared job, or a nurse asks a stranger about her shift.
    const tagA = personaTagFor(people[0] ?? {});
    const tagB = personaTagFor(people[1] ?? {});
    const tag = tagA && tagA === tagB ? tagA : null;
    const roll = h % 4;
    if (roll === 0) return NAME_CALLS[(h >>> 5) % NAME_CALLS.length];
    if (tag && roll <= 2) return PERSONA[tag][(h >>> 9) % PERSONA[tag].length];
  }
  const special = weatherPool(scene);
  if (special && (h & 3) === 0) return special[h % special.length];
  const pool = poolFor(scene.kind);
  return pool[h % pool.length];
}

function firstName(name: string): string {
  const first = name.trim().split(/\s+/)[0] ?? '';
  return first || name.trim();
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

function hasWorld(a: BubbleActor): boolean {
  return typeof a.wx === 'number' && typeof a.wz === 'number' && Number.isFinite(a.wx) && Number.isFinite(a.wz);
}

function distance(a: BubbleActor, b: BubbleActor): number {
  if (hasWorld(a) && hasWorld(b)) return Math.hypot((a.wx as number) - (b.wx as number), (a.wz as number) - (b.wz as number));
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** Allowed distance for this pair, in the same unit `distance` returned. */
function pairRadius(a: BubbleActor, b: BubbleActor): number {
  return hasWorld(a) && hasWorld(b) ? PAIR_RADIUS_M : PAIR_RADIUS_PX;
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
    const exchange = ambientExchange(input.scene, pairSeed, slot, [a, b]);
    const speaker = turn === 0 ? a : b;
    const listener = turn === 0 ? b : a;
    const text = exchange[turn].replace(/\{name\}/g, firstName(listener.name));
    const line: BubbleLine = {
      channelNumber: speaker.channelNumber,
      speaker: speaker.name,
      text,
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
    let bestScore = 1;
    for (const b of actors) {
      if (b === main || b.sleeping || busy.has(b.channelNumber) || bubbles.has(b.channelNumber)) continue;
      const score = distance(main, b) / pairRadius(main, b);
      if (score < bestScore) {
        best = b;
        bestScore = score;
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
    let bestScore = 1;
    for (const b of candidates) {
      if (b === a || paired.has(b.channelNumber)) continue;
      const score = distance(a, b) / pairRadius(a, b);
      if (score < bestScore) {
        best = b;
        bestScore = score;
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

