# DL-R04 — Sawyer Zimmerman (`mismatched_gift`), awake with the good version

**Status:** open · **Blocked by:** DL-S1, DL-S4; `DL-R06-stage0` `DONE` · **Order:** 5
**Owns:** `convex/geo/dayPlan.ts` — `NIGHT_DUTIES[4]`, the `mismatched_gift` key of
`SLEEP_AFTER_DUTY`, and a new `WORK_ALTERNATES` entry for `mismatched_gift`;
`convex/geo/living.test.ts`
**Reads first:** `stories/cast/life-shapes.md` §5 (`mismatched_gift`),
`convex/geo/dayPlan.ts` (`NIGHT_DUTIES`, `activityFor`, `buildDayPlan`)

## Who he is

- Asheville idx **4**, channel **5**.
- Shape **`mismatched_gift`** — "excellent at the wrong thing." Want: to be good at
  the thing that counts. Can't say: he is the best in town at something nobody values,
  and he knows exactly how good he is.
- Role: **park naturalist at Pack Square**. Home: **138 North Market Street, Apt 5B ·
  Wind Oaks Town Homes**.
- Big Five: openness 66, conscientiousness 88, extraversion 48, agreeableness 63,
  neuroticism 51. Derived: punctuality 0.76, `planChangesPerDay` 2,
  `novelStopChance` 0.53, `interruptChance` 0.356.

## His canon day, as pushed (Asheville, day 36)

Night duty: **slot 4**, cause **`cannot sleep - third night this week`**.
Window: 00:40–04:28, home, `the kitchen light on, phone face-down on the table`.

Persisted raw plan (`persistedStops: 7`):

```
00:40-04:28  home  138 North Market   the kitchen light on, phone face-down on the table
04:28-07:41  home  138 North Market   asleep again, badly
07:41-08:10  cafe  The Rhu            at the window with a cup going cold
08:10-13:00  park  Pack Square        with both hands in the job nobody else will take
13:01-13:49  cafe  High Five          at the window with a cup going cold
13:50-18:39  park  Pack Square        with both hands in the job nobody else will take
18:49-24:00  home  138 North Market   in the chair, not quite watching the television
```

Viewer day (`dayShift(4, 36) = -11`), from `residentDay`:

```
00:00-04:21  home  138 North Market   the kitchen light on, phone face-down
04:21-07:34  home  138 North Market   asleep again, badly
07:34-07:37  walk  The Rhu
07:37-08:06  cafe  The Rhu            at the window with a cup going cold
08:06-08:09  walk  Pack Square
08:09-12:59  park  Pack Square        with both hands in the job nobody else will take
12:59-13:02  walk  High Five
13:02-13:50  cafe  High Five          at the window with a cup going cold
13:50-13:53  walk  Pack Square
13:53-18:42  park  Pack Square        with both hands in the job nobody else will take
18:42-18:52  walk  home
18:52-23:49  home  138 North Market   in the chair...
23:49-24:00  home  138 North Market   the kitchen light on, phone face-down
```

Audit pair: **00:40 → 04:28**, `awake→asleep`, contiguous, justified by slot 4.

## Why it reads scripted

1. **Three hours forty-eight minutes of one static phrase.** The insomnia window has
   one activity: a kitchen light and a face-down phone. There is no attempt to sleep,
   no second attempt, no object he is actually working on, and no third-night
   specificity.
2. **The gift never appears.** `mismatched_gift`'s canon is the good version of the
   thing, half-built at home, not for sale. None of his rows mention a thing he is
   excellent at. His job title is the only clue, and it is the wrong clue.
3. **Two work stints are word-for-word identical.** `activityFor` returns
   `SHAPE_ACTIVITY.mismatched_gift.work` every time, so Pack Square at 08:10 and
   13:50 says the same sentence.
4. **The sleep is generic.** `asleep again, badly`, shared with every other night
   resident.
5. **The phone is face-down but never matters.** A phone face-down at 3 a.m. is a
   specific human choice; the row never says what he is not looking at.

## The change

**Deterministic (engine owns):**

- Replace the single home window with three contiguous home windows:
  - `{ from: 40, to: 140, activity: 'the kitchen light on, phone face-down on the table' }`
  - `{ from: 140, to: 175, activity: 'lying on the kitchen floor with the light off, eyes open' }`
  - `{ from: 175, to: 268, activity: 'the sketchbook open to the good version of the thing, not for sale' }`
  All at home; `planAudit` should report three pairs for idx 4, ending in sleep.
- Add `SLEEP_AFTER_DUTY.mismatched_gift = 'asleep with the good sketch face-down on the floor'`.
- Add a small work-variation table in `dayPlan.ts`:

```ts
const WORK_ALTERNATES: Partial<Record<LifeShape['id'], string[]>> = {
  mismatched_gift: [
    'with both hands in the job nobody else will take',
    'measuring the same edge twice, then a third time',
    'fixing the hinge nobody reported',
  ],
};
```

  In `activityFor`, when `isWork` and the shape has alternates, pick from them with the
  existing `seed`; otherwise keep the current single string. This is a new table, not
  a schema change.
- Do not touch the Pack Square hours or the two coffee stops.

**Tiny LLM (model owns):**

- `pulseResidents` receives the current `stopActivity` (phone, floor, sketchbook) and
  may write a first-person thought that names the good thing without naming a new
  profession or a new venue. It must not choose when he lies down or gets up.
- Optional VOICE when T1 lands: one line about the hinge/cabinet to a neighbor who did
  not ask. Not required for acceptance.

## Acceptance

```bash
cd /Users/mikee/ai-town
export PATH=/tmp/node22/bin:$PATH

node_modules/.bin/convex run geo/seed:seedTownsfolk '{"slug":"asheville"}'
node_modules/.bin/convex run geo/verify:planAudit '{"hubSlug":"asheville","atMinute":51900}'
node_modules/.bin/convex run geo/verify:residentDay '{"hubSlug":"asheville","idx":4,"atMinute":51900}'

TMPDIR=/tmp NODE_OPTIONS=--experimental-vm-modules node_modules/.bin/jest \
  convex/geo/living.test.ts src/geo/__tests__/characterStoriesAndDayLife.test.ts \
  --runInBand --no-cache
node_modules/.bin/tsc -p convex/tsconfig.json --noEmit
```

Required:

- Re-seed returns `108`; `planAudit.weekdayMismatch` and `weekendMismatch` are `0`.
- `planAudit` idx 4: three adjacent home pairs, all `justified: true`, `minutes: 0`;
  final `secondActivity` is the `mismatched_gift` sleep line; `unexplainedHomePairs: 0`.
- `residentDay` idx 4: 00:00–04:28 contains at least four distinct activities
  (kitchen, floor, sketchbook, sleep); the sleep line contains `sketch`; the two
  Pack Square work blocks have **different** activities.
- New Jest test: `buildDayPlan` idx 4 produces two Pack Square stops with different
  activity strings, three home windows before sleep, and the exact sleep line;
  all same-place pairs remain contiguous.
- Jest suites and `tsc` pass.

## Do not

- Do not make the good thing a new venue or a new job. It is an object at home.
- Do not remove the phone; it is the best existing detail. Make it mean something.
- Do not let the model write the sleep phrase or the work alternates.
