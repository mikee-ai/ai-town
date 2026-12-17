# DL-R02 — Ivy Curry (`lifer`), the closer who does not go in

**Status:** DONE 2026-12-11 · **Blocked by:** — · **Order:** 5
**Owns:** `convex/geo/dayPlan.ts` — `NIGHT_DUTIES[2]` and the `lifer` key of
`SLEEP_AFTER_DUTY`; `convex/geo/living.test.ts`
**Reads first:** `stories/cast/life-shapes.md` §3 (`lifer`),
`convex/geo/dayPlan.ts` (`NIGHT_DUTIES`, `buildDayPlan`),
this index's raw-vs-viewer clock note

## Who she is

- Asheville idx **2**, channel **3**.
- Shape **`lifer`** — "never left, and has a reason." Want: to be taken seriously
  without explaining herself. Can't say: she is tired of being asked whether she ever
  thought about leaving.
- Role: **café manager at Over Easy Cafe**. Home: **210 Buxton Avenue · Wind Oaks
  Town Homes**.
- Big Five: openness 42, conscientiousness 62, extraversion 62, agreeableness 73,
  neuroticism 30. Derived: punctuality 0.24, `planChangesPerDay` 1,
  `novelStopChance` 0.41, `interruptChance` 0.30.

## Her canon day, as pushed (Asheville, day 36)

Night duty: **slot 2**, cause **`closed up and has not gone home yet`**.
Windows: work 00:00–01:40, home 01:40–02:30 (car), home 02:30–03:20 (kitchen),
work 17:00–24:00.

Persisted raw plan after the change (`persistedStops: 11`):

```
00:00-01:40  workplace  Over Easy Cafe   stacking stools, counting the till for the second time
01:40-02:30  home       210 Buxton Ave    in the car outside the house, radio on, not going in
02:30-03:20  home       210 Buxton Ave    at the kitchen table with her coat on, listening to the fridge
03:20-06:12  home       210 Buxton Ave    asleep in the chair with the radio still on
06:12-06:51  cafe       High Five          in the corner seat with the newspaper nobody else wants
06:52-11:40  cafe       Over Easy Cafe     wiping the bar down between customers
11:41-12:26  restaurant Bomba              at the counter, menu face-down
12:27-13:30  park       Pack Square        walking the loop with hands in pockets
13:30-14:38  park       Pack Square        on the bench facing the water
14:49-17:00  home       210 Buxton Ave     in the chair, not quite watching the television
17:00-24:00  workplace  Over Easy Cafe     working the floor, wiping the same three feet of counter
```

Viewer day (`dayShift(2, 36) = +15`), from `residentDay`:

```
00:00-00:15  work   Over Easy Cafe   working the floor, wiping the same three feet of counter
00:15-01:55  work   Over Easy Cafe   stacking stools, counting the till for the second time
01:55-01:59  walk   home
01:59-02:49  home   210 Buxton Ave    in the car outside the house, radio on, not going in
02:49-03:39  home   210 Buxton Ave    at the kitchen table with her coat on, listening to the fridge
03:39-06:31  home   210 Buxton Ave    asleep in the chair with the radio still on
06:31-06:34  walk   High Five
06:34-07:13  cafe   High Five         in the corner seat with the newspaper nobody else wants
07:13-07:16  walk   Over Easy Cafe
07:16-12:04  cafe   Over Easy Cafe    wiping the bar down between customers
12:04-12:07  walk   Bomba
12:07-12:52  cafe   Bomba             at the counter, menu face-down
12:52-12:55  walk   Pack Square
12:55-13:58  park   Pack Square       walking the loop with hands in pockets
13:58-15:06  park   Pack Square       on the bench facing the water
15:06-15:17  walk   home
15:17-17:28  home   210 Buxton Ave    in the chair, not quite watching the television
17:28-17:31  walk   Over Easy Cafe
17:31-24:00  work   Over Easy Cafe    working the floor, wiping the same three feet of counter
```

Audit pairs: **01:40 → 02:30** (car → kitchen) and **02:30 → 03:20**
(kitchen → sleep), both contiguous and justified by slot 2.

## Why it reads scripted

1. **The cause names the wrong room.** Ivy manages a café; the slot says she "closed
   the bar." The cause is keyed to the slot, not the venue, so the line contradicts
   her own role every night.
2. **The six-minute home hole.** The transformed plan's first stop arrives at 00:06,
   and `dayShift +15` places a `home / sleeping` block at 00:15–00:21 between two
   stints at the same café. No human goes home to sleep for six minutes mid-shift.
   DL-S4 removes it; this brief must verify it stays gone.
3. **One hundred minutes in a car with no object and no decision.** The car is a good
   lifer beat, but it is one static phrase for the whole window. There is no second
   beat, no radio station, no reason she finally goes in.
4. **The consequence is generic.** `asleep again, badly` could belong to anyone.
5. **The day after is unaffected.** She sleeps 2h52m and opens the café at 07:16 with
   no cost. DL-S2 addresses this at the system level.

Stage 0 fixed the role/venue mismatch. Stage 1 fixed items 2-5: the cause names the
café close, the six-minute hole stays gone, the car has a second beat and a decision,
and the sleep is hers.

## The change

**Deterministic (engine owns):**

- Change `NIGHT_DUTIES[2].cause` to `closed up and has not gone home yet`. It names
  the café close without naming a room she does not have.
- Split the home window into two contiguous home windows:
  - `{ from: 100, to: 150, where: 'home', activity: 'in the car outside the house, radio on, not going in' }`
  - `{ from: 150, to: 200, where: 'home', activity: 'at the kitchen table with her coat on, listening to the fridge' }`
  Both are inside the slot's home duty, so `planAudit` justifies them. The pair count
  for idx 2 becomes two: car → kitchen (`awake→awake`), kitchen → sleep
  (`awake→asleep`).
- Add `SLEEP_AFTER_DUTY.lifer = 'asleep in the chair with the radio still on'`.
  It starts with `asleep`, so the audit's sleep regex still classifies it.
- Change the late shift's activity from `wiping the same three feet of bar` to
  `wiping the same three feet of counter`. This is text only; the 17:00–24:00 window
  is unchanged.
- Do not change the daytime café shift (06:52–11:40), the High Five stop, or the
  Pack Square loop. The point is the night, not a new day.

**Tiny LLM (model owns):**

- `pulseResidents` (`convex/geo/life.ts`) already receives `stopActivity` from
  `pulseContext`. At 03:00 that value becomes the car or kitchen phrase. The model may
  write one first-person thought consistent with it ("I'll go in when the light's
  off"), and one optional feed post. It must not choose the window, the time, or
  whether she goes in.
- Optional VOICE line when T1 lands: one line to nobody in the driveway. Not required
  for acceptance; `tinyLlm.voiceUser` has no production caller today.
- Live check 2026-12-11: Ollama serves `qwen2.5:3b` at
  `http://127.0.0.1:11435/v1`. Set `FAST_LLM_API_URL` and `LLM_API_URL` to that URL,
  and `FAST_LLM_MODEL` and `LLM_MODEL` to `qwen2.5:3b`. Then run
  `convex run geo/verify:verifyDay '{"hubSlug":"asheville","idx":2,"atMinute":51900,"fromHour":3,"toHour":4}'`.
  The returned tick is a real model thought:
  `"I need to catch another coffee fix before I head out. Mmm, that fridge seems more insistent than usual."`
  with doing `"at the kitchen table with her coat on, listening to the fridge"` and mood
  `Nervous`. If the first reply is not a JSON array, the pulse path retries once at
  temperature 0.2 before it reports a parse miss. The contract's 0.5B model returned
  unparseable JSON on this batched pulse; the repo's legacy 3B fast lane produced the
  thought. The placeholder scrubbers in `life.ts` strip the prompt's `<...>` text from
  a thought or activity before state is written.

## Acceptance

```bash
cd /Users/mikee/ai-town
export PATH=/tmp/node22/bin:$PATH

node_modules/.bin/convex run geo/verify:planAudit '{"hubSlug":"asheville","atMinute":51900}'
node_modules/.bin/convex run geo/verify:residentDay '{"hubSlug":"asheville","idx":2,"atMinute":51900}'
node_modules/.bin/convex run geo/verify:nightRoster '{"hubSlug":"asheville","atMinute":51900,"minute":180}'

TMPDIR=/tmp NODE_OPTIONS=--experimental-vm-modules node_modules/.bin/jest \
  convex/geo/living.test.ts src/geo/__tests__/characterStoriesAndDayLife.test.ts \
  --runInBand --no-cache
node_modules/.bin/tsc -p convex/tsconfig.json --noEmit
```

Required:

- `planAudit`: the idx-2 pair(s) carry `cause: "closed up and has not gone home yet"`
  (no `bar`); at least two pairs; every pair `justified: true`, `minutes: 0`;
  `unexplainedHomePairs: 0`, `adjacentHomeGaps: 0`, `adjacentHomeOverlaps: 0`.
  The final pair's `secondActivity` is the lifer sleep line, not
  `asleep again, badly`.
- `residentDay` idx 2: no `home` / `sleeping` block between 00:00 and 02:10; the
  viewer sees work until about 02:00, then the car, then the kitchen table, then the
  chair; the sleep block contains `radio still on`.
- `nightRoster` at minute 180: idx 2 is `home` with the car or kitchen activity.
- Jest: new test in `living.test.ts` asserts `nightDutyFor(2).cause` has no `bar`,
  `buildDayPlan` for idx 2 has two home windows before sleep with the two exact
  phrases, and the sleep line is the lifer string. Existing suites pass.
- `tsc`: exit 0. A re-seed **is** required: `day`/`weekendDay` are persisted rows,
  so editing `NIGHT_DUTIES` without re-seeding changes nothing live. Run
  `convex run geo/seed:seedTownsfolk '{"slug":"asheville"}'` (returns 108), then the
  audit. `weekdayMismatch` must stay 0 after the re-seed.

Verified 2026-12-11 with the change in place: seed `108`; `planAudit` five counters
`0`, `adjacentHomeBlocks: 9`; idx 2 has two justified pairs, `minutes: 0`, cause
`closed up and has not gone home yet`, final sleep `asleep in the chair with the radio
still on`. `residentDay`: work to `01:55`, car `01:59–02:49`, kitchen `02:49–03:39`,
sleep `03:39–06:31`; no `home / sleeping` block before `02:10`; `persistedStops: 11`.
`nightRoster` at minute `180` shows Ivy home at the kitchen table. Jest 21 tests
(including the townsfolk mirror check); `tsc` exit `0`.

## Do not

- Do not change slot 2 for other residents without checking their role; the cause text
  is slot-wide, the activities are what personalize it.
- Do not add a third home window; two beats plus the sleep line are enough.
- Do not let the model choose the car/kitchen boundary or the sleep phrase.
