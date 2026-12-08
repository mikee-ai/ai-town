# DL-R06 — Denise Glover (`last_of_it`), two jobs and a ledger

**Status:** open · **Blocked by:** DL-S1, DL-S4 · **Order:** 4
**Owns:** `convex/geo/dayPlan.ts` — `NIGHT_DUTIES[6]` and the `last_of_it` key of
`SLEEP_AFTER_DUTY`; `convex/geo/seed.ts` (`roleFor` role/kind pools);
`convex/geo/living.test.ts`
**Reads first:** `stories/cast/life-shapes.md` §7 (`last_of_it`),
`convex/geo/dayPlan.ts` (`NIGHT_DUTIES`, `activityFor`),
`convex/geo/seed.ts` (`roleFor`, the `pools` table)

## Who she is

- Asheville idx **6**, channel **7**.
- Shape **`last_of_it`** — "the last of the thing." Want: someone to take it over.
  Can't say: nobody is going to, and she has started pricing it.
- Role: **`produce manager at Lola Salon & Gallery`** — a produce manager at a salon.
  Home: **238 Phifer Street · Wind Oaks Town Homes**.
- Big Five: openness 44, conscientiousness **94**, extraversion 42, agreeableness 67,
  neuroticism 52. Derived: punctuality **0.88**, `planChangesPerDay` 2,
  `novelStopChance` 0.42, `interruptChance` 0.333.

## Her canon day, as pushed (Asheville, day 36)

Night duty: **slot 6**, cause **`two jobs - the gap between them is not sleep`**.
Window: 00:00–05:40, home, `awake in the chair, boots still on, next shift in three
hours`.

Persisted raw plan (`persistedStops: 6`):

```
00:00-05:40  home  238 Phifer St      awake in the chair, boots still on, next shift in three hours
05:40-10:31  home  238 Phifer St      asleep again, badly
10:31-11:05  cafe  High Five          at the window with a cup going cold
11:07-12:01  shop  Lola Salon & Gallery  at the counter, hands busy
12:01-12:52  restaurant Bomba         standing behind the counter, eating quickly
12:52-24:00  workplace Lola Salon & Gallery  on the ledger at the counter, door propped open
```

Viewer day (`dayShift(6, 36) = +2`), from `residentDay`:

```
00:00-00:02  work  Lola Salon & Gallery  on the ledger at the counter, door propped open
00:02-05:46  home  238 Phifer St         awake in the chair, boots still on...
05:46-10:37  home  238 Phifer St         asleep again, badly
10:37-10:40  walk  High Five
10:40-11:14  cafe  High Five             at the window with a cup going cold
11:14-11:17  walk  Lola Salon & Gallery
11:17-12:11  shop  Lola Salon & Gallery  at the counter, hands busy
12:11-12:14  walk  Bomba
12:14-13:05  restaurant Bomba            staying for Tuesday trivia...
13:05-13:08  walk  Lola Salon & Gallery
13:08-24:00  work  Lola Salon & Gallery  on the ledger at the counter...
```

Audit pair: **00:00 → 05:40**, `awake→asleep`, contiguous, justified by slot 6.

## Why it reads scripted

1. **The role and the venue disagree.** `roleFor` pools
   `['market', 'grocery', 'shop', 'bookstore']` with
   `['shopkeeper', 'produce manager', 'bookseller']` and picks the kind and the role
   independently. Asheville has one `shop` (Lola Salon) and one `grocery` (French
   Broad Food Co-op); idx 6 drew the shop and the produce role. A produce manager at a
   salon is not a story, it is a table bug.
2. **The second job has no name.** The cause says "two jobs"; the row says "next shift
   in three hours"; no activity ever names the second job, the hour, or the place.
3. **Five hours forty minutes in one chair with one sentence.** There is no second
   beat, no boots-off, no lunch packed, no ledger column that does not add up.
4. **A two-minute work block at 00:00.** The previous shift tail wraps through the day
   boundary; a viewer tuning at midnight sees a two-minute work block. DL-S4 allows
   the tail to remain because it is a real shift end, but its activity must read as a
   shift ending, not a full shift in two minutes.
5. **The sleep is generic** and says nothing about the boots, the ledger, or the
   second job.

## The change

**Deterministic (engine owns):**

- Fix `roleFor`'s pool in `convex/geo/seed.ts` so role and kind agree:

```ts
{ kinds: ['market', 'grocery'], roles: ['produce manager', 'shopkeeper'] },
{ kinds: ['shop'], roles: ['shopkeeper', 'salon manager'] },
{ kinds: ['bookstore'], roles: ['bookseller'] },
```

  Then re-seed Asheville. idx 6 should become either a produce manager at French Broad
  Food Co-op or a shopkeeper/salon manager at Lola; both are valid, but the role and
  the place kind must match. Add a seed-level test or a `residentDay` assertion that
  `produce manager` only appears with a grocery/market workplace. (The `roleFor`
  function is not exported; the test can assert over the seeded rows via
  `residentDay` for idx 6 and via a direct `buildDayPlan` kind check.)
- Replace the single home window with three contiguous home windows:
  - `{ from: 0, to: 110, activity: 'awake in the chair, boots still on, next shift in three hours' }`
  - `{ from: 110, to: 170, activity: 'boots by the door, lunch packed, the second job starts at six' }`
  - `{ from: 170, to: 340, activity: 'awake in the chair, the ledger open to the column that does not add up' }`
  All at home; `planAudit` should report three pairs for idx 6, ending in sleep.
- Add `SLEEP_AFTER_DUTY.last_of_it = 'asleep with her boots off, the ledger on the floor'`.
- Keep the second job's venue out of the row. The line says "the second job"; that is
  true whether the re-seed gives her the co-op or the salon as her primary venue, and
  it avoids inventing a venue she does not have.

**Tiny LLM (model owns):**

- `pulseResidents` receives `stopActivity` and `householdNote`. It may write a
  first-person thought about the ledger or the second job, under 18 words. It must not
  choose the windows, the role, or the workplace.
- Optional VOICE when T1 lands: one line to a customer or her own reflection about
  someone taking over. Not required.

## Acceptance

```bash
cd /Users/mikee/ai-town
export PATH=/tmp/node22/bin:$PATH

node_modules/.bin/convex run geo/seed:seedTownsfolk '{"slug":"asheville"}'
node_modules/.bin/convex run geo/verify:planAudit '{"hubSlug":"asheville","atMinute":51900}'
node_modules/.bin/convex run geo/verify:residentDay '{"hubSlug":"asheville","idx":6,"atMinute":51900}'
node_modules/.bin/convex run geo/verify:nightRoster '{"hubSlug":"asheville","atMinute":51900,"minute":180}'

TMPDIR=/tmp NODE_OPTIONS=--experimental-vm-modules node_modules/.bin/jest \
  convex/geo/living.test.ts src/geo/__tests__/characterStoriesAndDayLife.test.ts \
  --runInBand --no-cache
node_modules/.bin/tsc -p convex/tsconfig.json --noEmit
```

Required:

- Seed returns `108`; `planAudit.weekdayMismatch` and `weekendMismatch` are `0`.
- `planAudit` idx 6: three adjacent home pairs, all `justified: true`, `minutes: 0`;
  final `secondActivity` is the `last_of_it` sleep line; `unexplainedHomePairs: 0`.
- `residentDay` idx 6:
  - no role/venue contradiction: if the role contains `produce manager`, the work
    place is `French Broad Food Co-op`; otherwise the role names the salon;
  - 00:00–05:40 contains at least four distinct activities (chair, boots/lunch,
    ledger, sleep);
  - the 00:00–00:02 tail still exists, has the same activity as 23:59, and is not
    duplicated into a longer fake shift.
- `nightRoster` at minute 240: idx 6 is home with one of the chair/boots/ledger
  activities, and the boots beat names the second job.
- New Jest test: `buildDayPlan` idx 6 has three home windows before sleep and the
  exact sleep line. Role/venue consistency is a seed-level fact checked by
  `residentDay` above, not by `buildDayPlan`, which does not return the role.
- Jest suites and `tsc` pass.

## Do not

- Do not add a new venue or a new job title outside the existing `roleFor` pools.
- Do not move the second job into the daytime; the whole point is the gap.
- Do not delete the 00:00–00:02 tail; it is the real end of the previous shift.
- Do not let the model choose the role, the windows, or the sleep phrase.
