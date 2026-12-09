# DL-S1 — Awake-to-asleep must be motivated, not one sentence

**Status:** open · **Blocked by:** DL-S3, DL-S4 · **Order:** 3
**Owns:** `convex/geo/dayPlan.ts` (`buildDayPlan` home block, new
`SLEEP_AFTER_DUTY` helper), `convex/geo/living.test.ts`
**Reads first:** `stories/town/02-the-day.md`,
`stories/cast/life-shapes.md` (bias/drift for the seven night shapes),
`convex/geo/dayPlan.ts` (`NIGHT_DUTIES`, `nightDutyFor`, `buildDayPlan`)

## The live tell

Every night resident's post-duty sleep block says the same thing. The string is
hardcoded in `buildDayPlan`:

```ts
activity: headTail > 0 ? 'asleep again, badly' : 'asleep',
```

Live audit, Asheville day 36 — each resident's **final** home pair (four of the six
pairs) ends in that exact phrase. Etta's first two pairs end in `rocking` and the
kitchen, which is why only the final pair is listed here:

| Idx | Resident | Shape | Final raw pair | Second activity |
|---|---|---|---|---|
| 2 | Ivy Curry | `lifer` | 01:40 → 03:20 | `asleep again, badly` |
| 3 | Etta Leigh | `carrying_a_number` | 05:00 → 05:58 | `asleep again, badly` |
| 4 | Sawyer Zimmerman | `mismatched_gift` | 00:40 → 04:28 | `asleep again, badly` |
| 6 | Denise Glover | `last_of_it` | 00:00 → 05:40 | `asleep again, badly` |

The night *cause* is specific (a new baby, two jobs, insomnia), but the consequence is
one shared sentence. That is the loudest remaining tell that a table wrote the night.

## What to change

Add one shape-keyed vocabulary and use it for the duty sleep block. This is text, not
timing: the duty windows and the pair boundaries stay exactly as the resident briefs
leave them.

1. In `convex/geo/dayPlan.ts`, add:

```ts
/**
 * The first thing the body does when the duty ends. Must start with "asleep"
 * so `planAudit`'s SLEEPING regex still classifies it as sleep.
 * Resident briefs own the four keys they name; this helper owns the rest.
 */
const SLEEP_AFTER_DUTY: Partial<Record<LifeShape['id'], string>> = {
  returned: 'asleep with the laptop still open on the quilt',
  departing: 'asleep in the clothes she means to travel in',
  newcomer: 'asleep in a room that still smells like the last tenant',
  cold_war: 'asleep on the far side of the bed, the light still on',
  invisible_engine: 'asleep with the clipboard on the floor beside her',
  restart_at_fifty: 'asleep in the clothes from the interview',
  caretaker: 'asleep with the phone in her hand, ringer on',
  actually_fine: 'asleep with the window open, the dog on the floor',
};

function sleepAfterDuty(idx: number, shape: LifeShape, fallback: string): string {
  if (!nightDutyFor(idx)) return fallback;
  return SLEEP_AFTER_DUTY[shape.id] ?? `asleep after ${nightDutyFor(idx)!.cause}`;
}
```

2. Replace the home-block activity with:

```ts
activity: sleepAfterDuty(idx, shape, headTail > 0 ? 'asleep again, badly' : 'asleep'),
```

The fallback only applies to residents with no night duty; it preserves the existing
non-duty behavior.

3. Add a Jest test to `convex/geo/living.test.ts` named
   `night duty sleep is shape-specific, never generic`:
   - build `buildRichSchedules` for `idx 0..6` exactly as the existing night tests do;
   - find the last home stop before the first non-home stop (or the stop with
     `activity` starting `asleep` after the duty);
   - assert the activity is not `'asleep again, badly'`;
   - assert all seven strings are distinct.

The four resident briefs (`DL-R02`, `DL-R03`, `DL-R04`, `DL-R06`) own the `lifer`,
`carrying_a_number`, `mismatched_gift` and `last_of_it` keys. Do **not** add those
keys here; the fallback (`asleep after <cause>`) keeps the build green until they land.

## Where the tiny LLM carries the moment

The model does not write the sleep phrase. It may write the **last private thought
before sleep** and the **first thought after waking**, through the wired
`pulseResidents` path in `convex/geo/life.ts` (`pulseContext` already passes
`stopActivity`, `householdNote`, `bio`, `lastMemory`). The engine's phrase is the
`doing=` value; the model's thought must be consistent with it.

- Live check: with `FAST_LLM_API_URL` configured, run
  `convex run geo/verify:verifyDay '{"hubSlug":"asheville","idx":3,"atMinute":51900,"fromHour":22,"toHour":7}'`
  and inspect the returned `ticks` for a thought that references the baby/kitchen.
  Today this is **blocked**: port 11435 is closed and no LLM URL is configured.
- Deterministic check: `pulseContext` at 03:00 must return the new sleep/duty activity
  for the resident's current stop; that is what the model sees.

Do not wire `tinyLlm.chooseUser`/`voiceUser` here. That is backlog ticket T1.

## Acceptance

```bash
cd /Users/mikee/ai-town
export PATH=/tmp/node22/bin:$PATH

node_modules/.bin/convex run geo/seed:seedTownsfolk '{"slug":"asheville"}'
node_modules/.bin/convex run geo/verify:planAudit '{"hubSlug":"asheville","atMinute":51900}'
TMPDIR=/tmp NODE_OPTIONS=--experimental-vm-modules node_modules/.bin/jest \
  convex/geo/living.test.ts src/geo/__tests__/characterStoriesAndDayLife.test.ts \
  --runInBand --no-cache
node_modules/.bin/tsc -p convex/tsconfig.json --noEmit
```

Verified 2026-12-09 on the current code, with the sleep-text change **not** applied:
the re-seed returned `108`. A raw `residentDay` diff for idx 2, 3 and 4 is **not**
empty; it shows one changed line per resident, the `agentId`. The
`jq 'del(.agentId)'` step is required, not cosmetic; after it, the diff is empty for
all three. `planAudit` reports all five counts at `0`: `weekdayMismatch`,
`weekendMismatch`, `unexplainedHomePairs`, `adjacentHomeGaps`,
`adjacentHomeOverlaps`. The re-seed changed the live resident row IDs. Rerun this
check after the `buildDayPlan` edit.

Required:

- Seed returns `108`; a re-seed **is** required. `buildDayPlan` output is persisted in
  the `day`/`weekendDay` rows, so without the re-seed the live audit still shows
  `asleep again, badly`. After the re-seed, all five `planAudit` counts above must stay
  `0`.
- A re-seed changes every resident's `agentId`. Strip it before comparing rows; it is
  row identity, not a schedule field.
- `planAudit.homePairs`: zero entries with `secondActivity === 'asleep again, badly'`;
  `unexplainedHomePairs: 0`; `adjacentHomeGaps: 0`; `adjacentHomeOverlaps: 0`.
- New Jest test: seven distinct, non-generic sleep strings for `idx 0..6`.
- Jest suites: both pass; self-walk and duplicate-row guards stay green.
- `tsc`: exit 0.

## Do not

- Do not change any duty window start/end here; that belongs to the resident briefs.
- Do not make the sleep phrase depend on the LLM. It is persisted row text and must be
  reproducible from `idx` + shape alone.
- Do not start the string with anything but `asleep`; `planAudit` and
  `nightRoster` detect sleep with `/^(asleep|sleeping|resting)/i`.
