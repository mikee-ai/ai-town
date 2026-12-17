/**
 * The tiny-LLM contract, implemented - see `stories/system/03-tiny-llm-contract.md`.
 *
 * One resident per call. Two call types, never mixed:
 *   CHOOSE - pick one of 3..5 engine-supplied options. JSON. temp 0.35.
 *   VOICE  - one line of speech, <=14 words. Plain text. temp 0.95.
 *
 * Everything the model is *not* asked to do (biography, options, mood, memory,
 * whether anyone speaks at all) is decided here, in the engine.
 */

import { LifeShape, hashUnit } from './lifeShapes';
import { emitLlmTelemetry, type LlmTelemetryOptions } from './llm';
import { classifyLlmError } from './llmTelemetryLogic';

export type ChatMessage = { role: 'system' | 'user' | 'assistant' };

/* ------------------------------------------------------------------ */
/* Transport                                                           */
/* ------------------------------------------------------------------ */

export type LlmTier = 'fast' | 'hero';

/** The contract's model. Overridable by FAST_LLM_MODEL / LLM_MODEL; defaults to the live Qwen3.8 model. */
export const TINY_MODEL_DEFAULT = 'RadixArk/Qwen3.8-Flash-Next-NVFP4';

function targetFor(tier: LlmTier) {
  const useFast = tier === 'fast' && Boolean(process.env.FAST_LLM_API_URL);
  return {
    base: (useFast ? process.env.FAST_LLM_API_URL! : process.env.LLM_API_URL ?? '').replace(/\/+$/, ''),
    model: useFast
      ? (process.env.FAST_LLM_MODEL || TINY_MODEL_DEFAULT)
      : (process.env.LLM_MODEL || TINY_MODEL_DEFAULT),
    key: (useFast ? process.env.FAST_LLM_API_KEY : process.env.LLM_API_KEY) ?? '',
    timeoutMs: useFast ? 22_000 : 180_000,
  };
}

export type CallOpts = {
  maxTokens: number;
  temperature: number;
  seed?: number;
  topP?: number;
  minP?: number;
  repeatPenalty?: number;
  tier?: LlmTier;
  priority?: 'normal' | 'batch';
  telemetry?: LlmTelemetryOptions;
};

export type CallResult = {
  text: string;
  model: string;
  ms: number;
  tokensIn?: number;
  tokensOut?: number;
  tier: LlmTier;
};

/** Fast lane first, hero as fallback - same policy as llm.ts, but one resident per call. */
export async function callLlm(
  messages: { role: string; content: string }[],
  opts: CallOpts,
): Promise<CallResult> {
  const priority = opts.priority ?? 'batch';
  const tier = opts.tier ?? 'fast';
  const totalStarted = Date.now();
  const attempt = async (which: LlmTier): Promise<CallResult> => {
    const t = targetFor(which);
    if (!t.base || !t.model) throw new Error(`LLM ${which} tier not configured`);
    const started = Date.now();
    const res = await fetch(`${t.base}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Spark-Priority': priority,
        ...(t.key ? { Authorization: `Bearer ${t.key}` } : {}),
      },
      body: JSON.stringify({
        model: t.model,
        messages,
        max_tokens: opts.maxTokens,
        temperature: opts.temperature,
        top_p: opts.topP ?? 0.9,
        min_p: opts.minP ?? 0.05,
        repeat_penalty: opts.repeatPenalty ?? 1.05,
        seed: opts.seed,
        stop: ['\n\n\n'],
      }),
      signal: AbortSignal.timeout(t.timeoutMs),
    });
    if (!res.ok) throw new Error(`LLM HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const json = (await res.json()) as {
      choices?: { message?: { content?: string } }[];
      model?: string;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const text = json.choices?.[0]?.message?.content ?? '';
    if (!text.trim()) throw new Error('LLM returned an empty reply');
    return {
      text: text.trim(),
      model: json.model ?? t.model,
      ms: Date.now() - started,
      tokensIn: json.usage?.prompt_tokens,
      tokensOut: json.usage?.completion_tokens,
      tier: which,
    };
  };
  let fallbackUsed = false;
  if (tier === 'fast') {
    try {
      const res = await attempt('fast');
      await emitLlmTelemetry(opts.telemetry, {
        source: 'convex',
        tier: 'fast',
        model: res.model,
        latencyMs: Date.now() - totalStarted,
        fallbackUsed: false,
        ok: true,
      });
      return res;
    } catch {
      fallbackUsed = true;
    }
  }
  try {
    const res = await attempt('hero');
    await emitLlmTelemetry(opts.telemetry, {
      source: 'convex',
      tier: 'hero',
      model: res.model,
      latencyMs: Date.now() - totalStarted,
      fallbackUsed,
      ok: true,
    });
    return res;
  } catch (err) {
    await emitLlmTelemetry(opts.telemetry, {
      source: 'convex',
      tier: 'hero',
      model: targetFor('hero').model,
      latencyMs: Date.now() - totalStarted,
      fallbackUsed,
      ok: false,
      errorKind: classifyLlmError(err),
    });
    throw err;
  }
}

/* ------------------------------------------------------------------ */
/* Stable seeds                                                        */
/* ------------------------------------------------------------------ */

export function seedFor(...parts: (string | number)[]) {
  let h = 2166136261;
  for (const p of parts) {
    const s = String(p);
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
  }
  return Math.abs(h) % 2_000_000_000;
}

/* ------------------------------------------------------------------ */
/* CHOOSE                                                              */
/* ------------------------------------------------------------------ */

export type TickContext = {
  name: string;
  age: number;
  role: string;
  hubName: string;
  placeName: string;
  kind: string;
  state: string;
  clock: string;
  weather: string;
  shape: LifeShape;
  doing: string;
  lastLine: string;
  memory: string;
  options: string[];
  object?: string;
  /** minutes already spent at this place */
  dwell: number;
};

/** A physical object in front of the resident. Gives a small model something to be about. */
export function objectFor(kind: string, state: string): string {
  if (state === 'home') return 'a phone face-down on the table';
  const map: Record<string, string> = {
    cafe: 'a paper cup and a saucer',
    bakery: 'a box of pastry on the counter',
    restaurant: 'a menu face-down on the table',
    bar: 'a glass on a coaster',
    park: 'a bench slat and a dog lead',
    library: 'a stack of books',
    gym: 'a towel over a machine handle',
    market: 'a basket handle',
    grocery: 'a receipt in one hand',
    bookstore: 'a paperback with a bent corner',
    shop: 'the edge of the counter',
    museum: 'a small printed label',
    culture: 'a ticket',
    church: 'a paper cup',
    office: 'a keyboard and a coffee gone cold',
    workplace: 'the tool in their hand',
  };
  return map[kind] ?? 'the thing they are carrying';
}

export const CHOOSE_SYSTEM =
  'You choose one action for one person. Output only JSON.\n' +
  'Never invent an option. Never explain.';

export function chooseUser(c: TickContext): string {
  const lines = [
    `${c.name}, ${c.age}, ${c.role}. ${c.hubName}. ${c.clock}, ${c.weather}.`,
    `Wants: ${c.shape.want}.`,
    `Cannot say: ${c.shape.cantSay}.`,
    `At: ${c.placeName}. Been there ${c.dwell} min.`,
    c.doing ? `Doing: ${c.doing}.` : '',
    c.object ? `In front of them: ${c.object}.` : '',
    c.memory ? `On their mind: ${c.memory}.` : '',
    'Options:',
    ...c.options.map((o, i) => `${i} ${o}`),
    `Pick one: 0-${c.options.length - 1}. If two are equal, pick the higher one.`,
    'Do not default to 0.',
    'Answer only as {"p": N}.',
  ];
  return lines.filter(Boolean).join('\n');
}

/**
 * 0.5B-class models answer `{"p": 2}`, `{"action": 0}`, or just `2`.
 * Take the first integer that is a legal option index; anything else is a miss.
 */
export function parsePick(text: string, optionCount: number): number | null {
  const body = text.replace(/```(?:json)?/gi, '').trim();
  const jsonish = body.match(/\{[^}]*\}/)?.[0] ?? body;
  const m = jsonish.match(/-?\d+/g);
  if (!m) return null;
  for (const raw of m) {
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 0 && n < optionCount) return n;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* VOICE                                                               */
/* ------------------------------------------------------------------ */

export const VOICE_SYSTEM =
  'Write one line a person says out loud. Under 14 words.\n' +
  'Say something concrete about the thing in front of them.\n' +
  'No advice. No encouragement. No stage directions.\n' +
  'No narration. No feelings named. No greeting.';

/**
 * Register anchoring. A 3B model with no example writes greeting cards; one
 * example of how *this* person talks keeps it in their mouth.
 */
export function voiceSystemFor(shape: LifeShape): string {
  return (
    VOICE_SYSTEM +
    '\nShort flat sentences. Nobody is being interviewed.' +
    '\nWrite only their line, never the other person\'s.' +
    '\nNever repeat a line you have already said.'
  );
}

export function voiceUser(c: TickContext, otherName: string, relation: string): string {
  return [
    `Speaking: ${c.name}. Standing at ${c.placeName}. Time ${c.clock}.`,
    `Talking to: ${otherName}, ${relation}.`,
    `She or he wants: ${c.shape.want}.`,
    `Would never say: ${c.shape.cantSay}.`,
    c.doing ? `Hands: ${c.doing}.` : '',
    c.object ? `In front of them: ${c.object}.` : '',
    c.lastLine ? `Last thing said: "${c.lastLine}"` : '',
    'Their line:',
  ]
    .filter(Boolean)
    .join('\n');
}

export const BANNED = [
  'as an ai',
  'i understand',
  "i'm here for you",
  'journey',
  'boundaries',
  'honestly,',
  'not gonna lie',
  "if i'm being real",
  'vibes',
  'big energy',
  'narrative',
  'chapter',
  "it's about",
  "it's all for",
  "it's worth",
  'purpose',
  'bigger than',
  'no one sees',
  'gotta run',
  'hitting the next',
  'carrying yourself',
  'worth it',
];

const THIRD_PERSON = /\b(he|she|they)\s+(is|was|are|were|has|had|does|did|looks|seems|feels)\b/i;
/** Dialogue tags and stage directions: `"Bring it by," as they hand over a document.` */
const NARRATION = /\bas (they|he|she|the\s+\w+)\b|[""][,]?\s*as\s|\b(said|says) (quietly|softly|with)\b/i;
/** Abstract-noun tells: advice, theme, encouragement. */
const ABSTRACT = /\b(purpose|worth|stance|posture|energy|vibes?|growth|journey|perspective|mindset|balance|potential|connection|community|healing|meaning|peace|everything|anything|yourself|myself)\b/i;

export function trigrams(s: string): Set<string> {
  const w = s
    .toLowerCase()
    .replace(/[^a-z0-9' ]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  const out = new Set<string>();
  for (let i = 0; i + 2 < w.length; i++) out.add(`${w[i]} ${w[i + 1]} ${w[i + 2]}`);
  return out;
}

export function jaccard(a: string, b: string): number {
  const A = trigrams(a);
  const B = trigrams(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return inter / (A.size + B.size - inter);
}

export type VoiceVerdict = { ok: boolean; line: string; reasons: string[]; silent?: boolean };

/**
 * Ordered validators from the contract. Deterministic, no LLM judging LLM.
 * Order matters: cheap structural checks first, then vocabulary, then novelty.
 */
export function validateVoice(
  raw: string,
  ctx: {
    allowProper: string[];
    recentLines: string[];
    questionBudgetLeft: number;
    name: string;
    clock: string;
    /** Contract check 5 extra: tokens this resident's shape must never say (from cantSay). */
    bannedShape?: string[];
    /** Contract check 8: the most recent line spoken by anyone else in the hub. */
    hubLastLine?: string;
  },
): VoiceVerdict {
  const reasons: string[] = [];
  let line = raw
    .replace(/```[^`]*```/g, ' ')
    .replace(/^\s*(?:[A-Z][a-z]+)\s*:\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
  // `"Bring it by," she murmured, eyes on the bench.` -> `Bring it by,`
  const quoted = line.match(/["\u201c]([^"\u201d]{2,})["\u201d]/);
  if (quoted) line = quoted[1];
  line = line.replace(/^["'`\u201c]+|["'`\u201d]+$/g, '').trim();

  if (!line) return { ok: false, line: '', reasons: ['empty'] };

  // 2. no third person narration, no dialogue tags, no stage directions.
  //    A line about the speaker by name ("Denise adjusts her watch") is narration,
  //    and a small model produces it constantly when the prompt names them.
  const nameTokens = ctx.name
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 2);
  const saysOwnName = nameTokens.some((t) => line.toLowerCase().includes(t));
  if (THIRD_PERSON.test(line) || NARRATION.test(line) || saysOwnName) reasons.push('third-person');

  // 3. <= 14 words, truncated at a sentence boundary first
  const words = line.split(/\s+/);
  if (words.length > 14) {
    const cut = line.split(/(?<=[.!?])\s/)[0];
    line = (cut.split(/\s+/).length <= 14 ? cut : words.slice(0, 14).join(' ')).replace(/[,;:]$/, '');
    reasons.push('truncated');
  }

  // 4. banned vocabulary
  const lower = line.toLowerCase();
  for (const b of BANNED) {
    if (lower.includes(b)) {
      reasons.push(`banned:${b}`);
      break;
    }
  }

  // 5. proper nouns must be known - entries and their parts ("The Rhu" allows "rhu")
  const allow = new Set<string>();
  for (const entry of ctx.allowProper) {
    allow.add(entry.toLowerCase());
    for (const part of entry.toLowerCase().split(/[^a-z0-9']+/)) if (part) allow.add(part);
  }
  // Calendar words are speech, not invented places - a canned beat like
  // "I'll do it Thursday." must not be rejected by the hub allowlist.
  for (const w of ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'january', 'february', 'march', 'april', 'june', 'july', 'august', 'september', 'october', 'november', 'december']) allow.add(w);
  // Interjections the same way - "Ah. Huh." and "Yeah. Same." are a person, not a place name.
  for (const w of ['ah', 'huh', 'hmm', 'hm', 'yeah', 'yep', 'nope', 'eh', 'um', 'uh', 'okay', 'wow', 'hey', 'well', 'same', 'sure', 'right', 'yes', 'fine', 'wrong', 'good']) allow.add(w);
  const proper = line.match(/\b[A-Z][a-z]{2,}\b/g) ?? [];
  for (const p of proper) {
    const idxFirst = line.indexOf(p);
    if (idxFirst === 0) continue; // sentence-initial capitalisation
    if (!allow.has(p.toLowerCase())) {
      reasons.push(`unknown-name:${p}`);
      break;
    }
  }

  // 6. novelty vs this resident's recent lines
  for (const prev of ctx.recentLines) {
    if (jaccard(line, prev) >= 0.6) {
      reasons.push('repeat');
      break;
    }
  }

  // 6a. echo - a line that repeats the prompt is not something a person says
  if (line.includes(ctx.name) || line.includes(ctx.clock)) reasons.push('echo');

  // 6b. abstraction - the signature of a greeting card, not of brevity
  if (ABSTRACT.test(line)) reasons.push('abstract');

  // 6c. shape leak - parroting back what the resident "would never say".
  for (const b of ctx.bannedShape ?? []) {
    if (lower.includes(b)) {
      reasons.push(`banned-shape:${b}`);
      break;
    }
  }

  // 7. question budget
  if (line.includes('?') && ctx.questionBudgetLeft <= 0) {
    line = line.replace(/\?/g, '.');
    reasons.push('question-budget');
  }

  // 8. duplicate of the last line by anyone in the hub → drop the line.
  //    Silence is legal; a repeated line is not. No canned fallback on this one.
  if (ctx.hubLastLine && normalizeForDup(line) && normalizeForDup(line) === normalizeForDup(ctx.hubLastLine)) {
    reasons.push('dup-hub');
    line = '';
  }

  const fatal = reasons.filter(
    (r) =>
      r === 'third-person' ||
      r === 'abstract' ||
      r === 'echo' ||
      r.startsWith('banned:') ||
      r.startsWith('banned-shape:') ||
      r.startsWith('unknown-name:') ||
      r === 'repeat' ||
      r === 'empty' ||
      r === 'dup-hub',
  );
  return { ok: fatal.length === 0, line, reasons, silent: fatal.includes('dup-hub') };
}

/** Check 8 comparison: case, punctuation and quotes do not make a repeat new. */
function normalizeForDup(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/* ------------------------------------------------------------------ */
/* Engine-side dice                                                    */
/* ------------------------------------------------------------------ */

/** The drift die. Never the model's job. */
export function driftRoll(shape: LifeShape, seed: number) {
  return hashUnit(seed * 1.37 + 0.11) < shape.pDrift;
}

export function pickCanned(shape: LifeShape, seed: number) {
  return shape.cannedBeats[Math.floor(hashUnit(seed) * shape.cannedBeats.length) % shape.cannedBeats.length];
}

/** ~11% of ticks drift, and a resident's shape decides the rate. */
export function driftBeat(shape: LifeShape, seed: number) {
  return shape.distractions[Math.floor(hashUnit(seed * 2.11) * shape.distractions.length) % shape.distractions.length];
}

/* ------------------------------------------------------------------ */
/* Candidate construction - engine-side, never the model               */
/* ------------------------------------------------------------------ */

const COFFEE = ['order nothing and keep working', 'order a second cup they do not want', 'leave and walk the long way back', 'text someone back, briefly'];
const WORKING = ['keep at it without looking up', 'take the call and keep walking', 'stand up and stretch, lose two minutes', 'get pulled into a conversation with someone passing'];
const HOME = ['leave the light on and do nothing for a while', 'start a small job and not finish it', 'sit in the car a minute before going in', 'open the laptop for one thing'];
const OUT = ['stay fifteen minutes longer than planned', 'head home early and say nothing about it', 'take the long way round the block', 'stop and talk to whoever is outside'];
const PARKED = ['sit on the bench and stay longer than planned', 'walk the loop one more time', 'leave and come back for something forgotten', 'stay where they are'];

export function candidatesFor(c: { kind: string; state: string; shape: LifeShape; hour: number; dwell: number }): string[] {
  if (c.state === 'home') return HOME;
  if (c.kind === 'cafe' || c.kind === 'bakery') return COFFEE;
  if (c.kind === 'park') return PARKED;
  if (c.kind === 'office' || c.kind === 'workplace') return WORKING;
  if (c.kind === 'shop' && c.shape.id === 'mismatched_gift') return ['keep working on the thing nobody asked for', 'answer the question that was not the question', 'stop and fix what is actually wrong', 'stand in the doorway for a minute'];
  return OUT;
}

/* ------------------------------------------------------------------ */
/* Mood + feed budget - deterministic, not generated                   */
/* ------------------------------------------------------------------ */

const MOODS = ['flat', 'tired', 'steady', 'irritated', 'amused', 'preoccupied', 'content'];

export function moodFor(shape: LifeShape, hour: number, seed: number) {
  const base = ['tired', 'flat', 'steady'];
  if (hour < 6) return 'tired';
  if (hour >= 22) return 'tired';
  if (shape.id === 'actually_fine') return 'content';
  if (shape.id === 'cold_war' || shape.id === 'carrying_a_number') return 'preoccupied';
  return base[Math.floor(hashUnit(seed) * base.length) % base.length];
}

/** Silence budget: most ticks emit nothing. */
export function feedFor(opts: {
  shape: LifeShape;
  hour: number;
  seed: number;
  hasFriend: boolean;
  social: number;
}): { kind: 'none' | 'post' | 'sms' | 'diary'; text: string } {
  const r = hashUnit(opts.seed * 3.77);
  if (r < 0.4) return { kind: 'none', text: '' };
  if (opts.hour >= 21 || opts.hour < 2) {
    if (r < 0.48) return { kind: 'diary', text: '' };
  }
  if (opts.hasFriend && opts.social < 40 && r > 0.93) return { kind: 'sms', text: '' };
  if (r > 0.96) return { kind: 'post', text: '' };
  return { kind: 'none', text: '' };
}
