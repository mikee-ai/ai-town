# DL-R03 — Etta Leigh (`carrying_a_number`), the 3 a.m. arithmetic

**Status:** open · **Blocked by:** DL-S1, DL-S4; `DL-R06-stage0` `DONE` · **Decision
needed first** (office place label, below) · **Order:** 5
**Owns:** `convex/geo/dayPlan.ts` — `NIGHT_DUTIES[3]`, the `carrying_a_number` key of
`SLEEP_AFTER_DUTY`, and the new `nightWindowOffset` helper;
`convex/geo/geometry.ts` (`dayScheduleFor` only, for the offset);
`convex/geo/living.test.ts`
**Reads first:** `stories/cast/life-shapes.md` §4 (`carrying_a_number`),
`convex/geo/dayPlan.ts` (`NIGHT_DUTIES`, `buildDayPlan`),
`convex/geo/seed.ts` (`roleFor`, `PROFESSIONAL_ROLES`)

## Who she is

- Asheville idx **3**, channel **4**.
- Shape **`carrying_a_number`** — "the one doing arithmetic." Want: to get to the
  other side of a number. Can't say: what the number is, or that it has a date.
- Role: **legal assistant**. Home: **173 Church Street · Wind Oaks Town Homes**.
- Big Five: openness 39, conscientiousness **90**, extraversion 38, agreeableness 65,
  neuroticism **70**. Derived: punctuality **0.80**, `planChangesPerDay` 3,
  `novelStopChance` 0.395, `interruptChance` 0.344.

## Her canon day, as pushed (Asheville, day 36)

Night duty: **slot 3**, cause **`new baby - awake in forty-minute pieces`**.
Windows: 01:00–02:10, 02:50–03:38, 05:00–05:58, all at home. There is no partner, no
baby name, and no failed attempt to settle in any row.

Persisted raw plan (`persistedStops: 9`):

```
01:00-02:50  home  173 Church St   a bottle warming, the hallway light on
02:50-05:00  home  173 Church St   rocking, both of them half asleep
05:00-05:58  home  173 Church St   the kitchen, eating standing up with one hand
05:58-07:43  home  173 Church St   asleep again, badly
07:43-08:06  cafe  Over Easy Cafe  the small size, and she notices the price
08:07-12:18  office Asheville      in the corridor, held up by someone
12:19-13:00  cafe  Over Easy Cafe  half a sandwich, the rest wrapped for later
13:01-16:20  office Asheville      at the desk with a second screen on
16:32-24:00  home  173 Church St   in the chair, not quite watching the television
```

Viewer day (`dayShift(3, 36) = -14`), from `residentDay`:

```
00:00-02:46  home  173 Church St   a bottle warming...        <- borrowed pre-dawn
02:46-04:56  home  173 Church St   rocking...
04:56-05:54  home  173 Church St   the kitchen, eating standing up
05:54-07:39  home  173 Church St   asleep again, badly
07:39-08:03  cafe  Over Easy Cafe  the small size...
08:06-12:19  office Asheville      in the corridor...
12:19-13:04  cafe  Over Easy Cafe  half a sandwich...
13:04-16:25  office Asheville      at the desk...
16:25-23:46  home  173 Church St   in the chair...
23:46-24:00  home  173 Church St   a bottle warming...        <- returns with no event
```

Audit pairs: **01:00 → 02:50**, **02:50 → 05:00**, **05:00 → 05:58**; all contiguous,
all justified by slot 3.

## Why it reads scripted

1. **Three windows stitched into one five-hour awake run.** `bridgeSamePlace` fills
   the gaps before the next window (40 minutes, then 82), so the "forty-minute pieces"
   cause is not visible: she is simply awake from 01:00 to 05:58 with three different
   sentences.
2. **The same three sentences every night.** The windows are static in
   `NIGHT_DUTIES`; no day seed changes the order, the length, or the outcome.
3. **No second person.** A new baby at 3 a.m. is a two-person problem. Her rows contain
   no partner, no "gave up", no "finally down", and no failed attempt.
4. **The bottle starts at midnight.** The pre-dawn fallback borrows the first window's
   activity, so viewers see `a bottle warming` from 00:00 although the window starts
   01:00 raw. DL-S4 fixes the seam; this brief must not reintroduce it.
5. **The bottle returns at 23:46 with no event.** The last viewer block is the same
   phrase, seven minutes before the cycle restarts. It reads like the table looping.
6. **The workplace is the town's name.** The single `office` place in
   `data/geo/hubs.json` is named `Asheville`; `roleFor` sends every professional role
   there, so her blocks read `office / Asheville`, not an office.
7. **The sleep is generic.** `asleep again, badly` says nothing about the arithmetic
   or the baby.

## The change

**Deterministic (engine owns):**

- Replace the three static windows with four contiguous home windows that tell one
  night:
  - `{ from: 60, to: 130, activity: 'a bottle warming, the hallway light on' }`
  - `{ from: 130, to: 190, activity: 'sitting on the hallway floor, the bottle half empty, neither of them asleep' }`
  - `{ from: 190, to: 300, activity: 'rocking, both of them half asleep' }`
  - `{ from: 300, to: 358, activity: 'the kitchen, eating standing up with one hand, the monitor on the counter' }`
  All at home, contiguous; `planAudit` should report four pairs for idx 3.
- **Day jitter (first implementation task).** `nightDutyFor(idx)` and `NIGHT_DUTIES`
  are day-agnostic, and `dayScheduleFor` returns the raw plan unchanged on day 0.
  Add a `nightWindowOffset(idx, day)` helper using the existing exported `hashUnit`
  from `convex/geo/lifeShapes.ts`, returning an integer in `[-8, 8]`. Apply it inside
  `dayScheduleFor` to the **leading contiguous run of home stops whose activities
  match this resident's home duty windows**, shifting each `arrive` and `depart` by
  the same offset so the run stays contiguous. Apply it after DL-S4's first-home
  branch, and shift DL-S4's carry boundary to the jittered first start. Do not change
  the persisted raw plan, which is a template. The first window's start must vary by
  at least three distinct values across days 1–7. Day 0 stays byte-identical.
- Add `SLEEP_AFTER_DUTY.carrying_a_number = 'asleep sitting up, the envelope still in her hand'`.
- **Office label decision (Mikee's call, before code).** The `office` place is a real
  row named `Asheville`. Options: (a) rename the display name of that row to
  `Asheville office` in `data/geo/hubs.json` and re-seed — no new coordinates, no new
  venue; (b) leave it and accept `office / Asheville` in the data. If (a) is approved,
  implement it by changing the row's `name`, not by inventing a new place. Acceptance
  below assumes (a); if (b), strike the place-name assertion and leave a note in
  `CLAIMS.md`.

**Tiny LLM (model owns):**

- `pulseResidents` gets `stopActivity` for the current window and the resident's
  `householdNote`/bio. The model writes one first-person thought per awake window
  ("I already did the math twice"), never the window boundaries or the baby's name
  unless it is in her bio.
- Optional VOICE when T1 lands: one line to the baby or the partner. Not required for
  acceptance.

## Acceptance

```bash
cd /Users/mikee/ai-town
export PATH=/tmp/node22/bin:$PATH

# after editing, re-seed and then audit
node_modules/.bin/convex run geo/seed:seedTownsfolk '{"slug":"asheville"}'
node_modules/.bin/convex run geo/verify:planAudit '{"hubSlug":"asheville","atMinute":51900}'
node_modules/.bin/convex run geo/verify:residentDay '{"hubSlug":"asheville","idx":3,"atMinute":51900}'

TMPDIR=/tmp NODE_OPTIONS=--experimental-vm-modules node_modules/.bin/jest \
  convex/geo/living.test.ts src/geo/__tests__/characterStoriesAndDayLife.test.ts \
  --runInBand --no-cache
node_modules/.bin/tsc -p convex/tsconfig.json --noEmit
```

Required:

- Seed returns `108`; `planAudit.weekdayMismatch` and `weekendMismatch` are `0`.
- `planAudit` idx 3: **four** adjacent home pairs, all `justified: true`,
  `minutes: 0`; the final `secondActivity` is the `carrying_a_number` sleep line,
  not `asleep again, badly`; `unexplainedHomePairs: 0`.
- `residentDay` idx 3: minute 0 continues the previous day's chair activity, not
  `a bottle warming`; the bottle first appears at the duty-window boundary (about
  00:46); there are four distinct awake activities before sleep; the 23:46 block is
  the chair, not a second bottle.
- If the office rename is approved: no block has `place === "Asheville"`; the office
  block reads `Asheville office`.
- New Jest test: across day 1–7, `dayScheduleFor` for idx 3 has at least three
  distinct first-window start times; all home runs remain contiguous; the four
  activity strings are exact and distinct.
- Jest suites and `tsc` pass.

## Do not

- Do not add a partner or baby name not present in her bio/household data; the second
  person can stay off-screen, the way the canon says the cared-for person stays off
  screen.
- Do not move the baby windows into the daytime; the cause is a night duty.
- Do not apply the jitter to the persisted raw row; `planAudit` must still compare
  row-to-builder exactly.
