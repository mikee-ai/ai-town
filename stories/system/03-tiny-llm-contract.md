# THE TINY-LLM CONTRACT

Target: `FAST_LLM_MODEL=qwen2.5-0.5b-instruct` at `FAST_LLM_API_URL` (port 11435), 22s timeout, `X-Spark-Priority: batch`, reached through `chat()` in `convex/geo/llm.ts`. Hero model (`deepseek-v4.1-flash`) is for reflection, recaps and producer-facing prose — **not** for per-tick life.

This document is the spec for how a 0.5B model makes 1,620 people feel human. It is not a suggestion. Six of these rules exist because the opposite is currently in the code.

## The premise

A 0.5B model has roughly one good sentence in it per call, and no memory. Asking it to *invent* a person's inner life produces the same person 1,620 times: warm, generic, mildly grateful. Asking it to *pick* from options the engine generated produces something that reads as a reflex, which is what a person looks like from across a street.

So:

- **The engine owns the biography, the options, the dice, the memory, and the vocabulary.**
- **The model owns one choice, and sometimes one line.**

## Rule 1 — one resident per call. Never batch.

`pulseResidents` currently asks for a JSON array covering several residents in a single call. Batched persona generation averages toward the mean: the model writes one voice and scatters it. It also breaks JSON at N > 2 and silently drops residents.

`pickPulseTargets` already returns `limit: 2–5` per sweep, so per-resident calls cost **2–5 requests per 45s**, which a 0.5B on a local socket handles comfortably. Replace the array with a loop; keep the batch priority header.

## Rule 2 — two call types, never mixed

| | `CHOOSE` | `VOICE` |
|---|---|---|
| When | every tick | ~25% of ticks, or when `watchedUntil > now` |
| Input | ≤ 180 tokens | ≤ 150 tokens |
| Output | ≤ 24 tokens, JSON | ≤ 18 words, plain text |
| Temp | 0.35 | 0.95 |
| Job | pick an index | say one thing |

Never ask one call for both. Never ask `VOICE` to also produce JSON. A 0.5B model given two jobs does the second one badly and the first one wrong.

## Rule 3 — the CHOOSE prompt

Engine builds 3–5 candidates. Each candidate is already legal: the place exists in this hub, the hour allows it, the resident is not already doing it. The model's only job is to pick.

```
SYSTEM (fixed, 61 tokens):
You choose one action for one person. Output only JSON.
Never invent an option. Never explain.

USER:
Ruth Abernathy, 44, paralegal. Ballantyne. 12:41, 84F, humid.
Wants: to get to the other side of a number.
Cannot say: what the number is.
At: the cafe on Commons Pkwy. Been there 22 min.
Last: read the same line of the invoice twice.
On her mind: the 340 for the truck.
Options:
0 order nothing and keep working
1 order a second coffee she does not want
2 leave and walk the long way back
3 text her sister back, briefly
Pick: 0-3. If two are equal, pick the higher one.
{"p": 2}
```

Three things make this work: the **want/can't-say pair** (forces subtext into the choice), the **"on her mind"** line (one concrete memory, not a summary), and the **"if two are equal, pick the higher one"** tie-break (people default to the last option they considered — a small, real bias, and it makes output deterministic instead of random).

The engine, not the model, decides what "walk the long way back" means mechanically.

## Rule 4 — the VOICE prompt

```
SYSTEM (fixed, 44 tokens):
Write one line a person says out loud. Under 14 words.
No stage directions. No narration. No feelings named.
No greeting. No question unless it is a real one.

USER:
Ruth. At the cafe. Tuesday, 12:41.
Talking to: a barista she has seen 100 times, not a friend.
She wants: to not think about it for ten minutes.
She would never say: the number.
Last thing said: "Still the usual?"
Her line:
```

Deliver `Her line:` with nothing after it, and stop at the newline. At 0.95 temperature a 0.5B model will produce approximately one usable line in two, which is why the validator and the fallback in Rule 7 exist and are mandatory.

**"She would never say" is the highest-leverage field in the whole system.** Negative constraints steer a tiny model harder than positive ones. Every `VOICE` call needs one.

## Rule 5 — sampling

```ts
// CHOOSE
{ temperature: 0.35, top_p: 0.9,  top_k: 40, repeat_penalty: 1.0,  max_tokens: 24 }
// VOICE
{ temperature: 0.95, top_p: 0.92, min_p: 0.05, repeat_penalty: 1.12, max_tokens: 40 }
```

Seed every call from stable state so a channel is reproducible for debugging and stable within a day:

```ts
seed = murmur(`${hubSlug}:${idx}:${dayNumber}`)        // CHOOSE
seed = murmur(`${hubSlug}:${idx}:${dayNumber}:${turn}`) // VOICE
```

`llm.ts` does not currently pass a seed. Add `seed` to the request body; llama.cpp-compatible servers honour it, and where they don't, the validators still hold.

## Rule 6 — memory, with human bias

Retrieve six items, not one. Current code passes `lastMemory` only, which is why nothing recurs and nothing is repetitive.

```
score = 0.55 * recency + 0.35 * importance + 0.10 * random
recency    = exp(-hoursAgo / 30)
importance = 0..1, assigned at write time (table below)
```

| Kind | importance | decay |
|---|---|---|
| embarrassment | 0.95 | never below 0.4 |
| kindness received | 0.7 | 5 days |
| money / a number | 0.65 | 3 days |
| an argument | 0.8 | 10 days |
| weather | 0.15 | 1 day |
| routine tick | 0.05 | 4 hours |

**Reconstruction drift.** On recall, with `p = 0.08`, alter exactly one specific — a number, a weekday, who said it. Store the truth in `geoMemories.text` and the altered version in a `claim`. This single line of code is worth more than any prompt tuning: it produces people who are *confidently slightly wrong* about their own lives, which is the most human thing a simulation can do.

**Claims ledger.** When resident A tells resident B something, B stores `{subject, predicate, value, sourceChar, confidence: 0.9}`. Each retelling multiplies confidence by 0.85; below 0.5 the value may drift. Two residents can then disagree out loud about a fact that actually happened, forever, and the engine never has to script it. Schema sketch in `tick-example.json`.

## Rule 7 — validators (deterministic, in order, non-negotiable)

A 0.5B model will fail in exactly these ways. Each check runs in the engine after generation, cheapest first.

| # | Check | On fail |
|---|---|---|
| 1 | Output parses as JSON with `p` in range (`CHOOSE`) | resample once at temp −0.1, then take option 0 |
| 2 | `VOICE` contains no third person (`he/she/they is/was`) | resample once, then canned beat |
| 3 | ≤ 14 words (truncate at the last sentence boundary, then at word 14) | truncate silently |
| 4 | No banned token: `as an AI`, `I understand`, `I'm here for you`, `journey`, `space`, `boundaries`, `honestly,`, `not gonna lie`, `if I'm being real`, `vibes`, `energy` | resample, then fallback |
| 5 | Proper nouns ⊆ allowlist (hub places + resident names in this hub + common brands) | resample, then fallback |
| 6 | Trigram Jaccard vs the resident's last 8 lines < 0.6 | resample at temp +0.15, then fallback |
| 7 | ≤ 1 question per 3 consecutive lines | replace `?` with `.`, or drop the line |
| 8 | Not a duplicate of the last line *by anyone in the hub* | drop; silence is legal |

**Fallback is not failure.** Every resident carries 6 canned beats in their shape data ("She says the price and nothing else"). A fallback beat at the right moment is indistinguishable from a good generation, and it is better than a bad one. Target: fallbacks under 30% of `VOICE` calls.

## Rule 8 — the drift die lives in the engine

Do not ask the model to be imperfect. It will perform imperfection ("Oops, I'm a mess today").

Instead, after `CHOOSE` returns, roll:

```ts
p_drift = { departing: 0.08, lifer: 0.04, newcomer: 0.14, mismatched_gift: 0.18,
            caretaker: 0.22, returned: 0.11, carrying_a_number: 0.09,
            last_of_it: 0.05, cold_war: 0.07, invisible_engine: 0.19,
            restart_at_fifty: 0.13, actually_fine: 0.06 }[shape]
```

On a hit, ignore the model's choice and run a **distraction** from that resident's shape data: the abandoned errand, the phone they shouldn't check, the conversation that runs long, the thing they stopped for. Log `drift: true` on the tick so the eval can count it.

Target: 8–14% of ticks drift. Above 20% the town looks scattered; below 4% it looks scripted.

## Rule 9 — silence budget

Currently every pulse writes a thought and may write a post, an SMS or a diary entry. The residents out-post their audience. Enforce:

| Output | Rate |
|---|---|
| thought | every tick (it is the channel's subtitle, not content) |
| `post` | ~1 per resident per 48h |
| `sms` | ~1 per resident per 36h, **only** if a `friendIdx` exists and social < 40 |
| `diary` | 1 per 24h, **only** between 21:00 and 02:00 |
| nothing at all | ≥ 40% of ticks |

A diary entry at 11am is the loudest tell that a machine wrote it. Diaries happen at night, alone, and usually badly.

## Rule 10 — what the model is never told

- **Never** the words "AI", "simulation", "character", "roleplay", "you are a resident of a town".
- **Never** the other residents' secrets, or anything the resident could not plausibly know.
- **Never** a summary of the scene. Summaries produce commentary.
- **Never** an instruction to be "realistic" or "human". Both are instructions to perform.
- **Never** more than one adjective describing the resident's personality. Traits belong in the candidate list, not the prose.

## Why this works on a 0.5B

Every call is a closed question. The search space is 4 options and 14 words. The model is not required to be knowledgeable, consistent, or original — only decisive, which small models are good at. Continuity comes from `lifeShapes.ts` and the memory store; variety comes from the dice; and the only thing that can go wrong visibly is a single line, which a validator catches.

The failure mode is the opposite of what people expect: it stops sounding like a language model and starts sounding like the same person, every day, for years. That is the goal.
