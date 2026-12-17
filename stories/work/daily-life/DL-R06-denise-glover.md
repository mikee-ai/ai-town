# DL-R06 — Denise Glover (`last_of_it`), two jobs and a ledger

**Status:** DONE 2026-12-11 (Stage 0 + Stage 1) · **Blocked by:** —
**Order:** 4 (first resident brief)
**Owns:** `convex/geo/dayPlan.ts` — `NIGHT_DUTIES[6]` and the `last_of_it` key of
`SLEEP_AFTER_DUTY`; `convex/geo/seed.ts` (`roleFor` role/kind pools);
`convex/geo/living.test.ts`
**Reads first:** `stories/cast/life-shapes.md` §7 (`last_of_it`),
`convex/geo/dayPlan.ts` (`NIGHT_DUTIES`, `activityFor`),
`convex/geo/seed.ts` (`roleFor`, the `pools` table)

> **Sequence:** Stage 0 (the `roleFor` fix and re-seed) lands before `DL-R02`,
> `DL-R03`, and `DL-R04` take their baselines. Stage 1 (the night windows) waits for
> `DL-S1` and `DL-S4`.

## Who she is

- Asheville idx **6**, channel **7**.
- Shape **`last_of_it`** — "the last of the thing." Want: someone to take it over.
  Can't say: nobody is going to, and she has started pricing it.
- Role: **`shopkeeper at Lola Salon & Gallery`** (Stage 0 result; the old
  `produce manager` row was the role/kind table bug).
  Home: **238 Phifer Street · Wind Oaks Town Homes**.
- Big Five: openness 44, conscientiousness **94**, extraversion 42, agreeableness 67,
  neuroticism 52. Derived: punctuality **0.88**, `planChangesPerDay` 2,
  `novelStopChance` 0.42, `interruptChance` 0.333.

## Her canon day, as pushed (Asheville, day 36)

Night duty: **slot 6**, cause **`two jobs - the gap between them is not sleep`**.
Windows: 00:00–01:50 chair, 01:50–02:50 boots/lunch, 02:50–05:40 ledger, all home.

Persisted raw plan after Stage 0 + Stage 1 (`persistedStops: 6`):

```
00:00-01:50  home  238 Phifer St      awake in the chair, boots still on, the house dark except the kitchen
01:50-02:50  home  238 Phifer St      boots by the door, lunch packed, the second job starts at six
02:50-05:40  home  238 Phifer St      awake in the chair, the ledger open to the column that does not add up
05:40-10:31  home  238 Phifer St      asleep with her boots off, the ledger on the floor
10:31-11:05  cafe  High Five          at the window with a cup going cold
11:07-12:01  shop  Lola Salon & Gallery  at the counter, hands busy
12:01-12:52  restaurant Bomba         standing behind the counter, eating quickly
12:52-24:00  workplace Lola Salon & Gallery  on the ledger at the counter, door propped open
```

Viewer day (`dayShift(6, 36) = +2`, Monday offset +4), from `residentDay`:

```
00:00-00:02  work  Lola Salon & Gallery  on the ledger at the counter, door propped open
00:02-01:56  home  238 Phifer St         awake in the chair, boots still on...
01:56-02:56  home  238 Phifer St         boots by the door, lunch packed...
02:56-05:46  home  238 Phifer St         awake in the chair, the ledger open...
05:46-10:37  home  238 Phifer St         asleep with her boots off, the ledger on the floor
10:37-10:40  walk  High Five
10:40-11:14  cafe  High Five             at the window with a cup going cold
11:14-11:17  walk  Lola Salon & Gallery
11:17-12:11  shop  Lola Salon & Gallery  at the counter, hands busy
12:11-12:14  walk  Bomba
12:14-13:05  restaurant Bomba            staying for Tuesday trivia...
13:05-13:08  walk  Lola Salon & Gallery
13:08-24:00  work  Lola Salon & Gallery  on the ledger at the counter...
```

Audit pairs: **00:00 → 01:50**, **01:50 → 02:50**, **02:50 → 05:40**, each
contiguous and justified by slot 6; the last one ends in the `last_of_it` sleep.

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

Stage 0 fixed item 1. Stage 1 fixed items 3-5 and kept item 4's real shift tail. Item 2
stays off-page by design: the row names the second job's six o'clock beat but never
invents a venue for it.

## The change

### Stage 0 — seed fix first (before R02/R03/R04)

**Deterministic (engine owns):**

- Fix `roleFor` in `convex/geo/seed.ts` so the role fits the chosen kind, **without
  changing the number or order of pool rows**. Splitting the combined row into three
  rows changes `usable.length` and every later `pick(usable, ...)`, which re-rolls
  every non-office resident and invalidates the other three briefs. Keep the row and
  key the role list to the kind that was already chosen:

```ts
const ROLES_BY_KIND: Record<string, string[]> = {
  market: ['produce manager', 'shopkeeper'],
  grocery: ['produce manager', 'shopkeeper'],
  shop: ['shopkeeper'],
  bookstore: ['bookseller'],
};

// pool row stays exactly as it is today:
{ kinds: ['market', 'grocery', 'shop', 'bookstore'], roles: ['shopkeeper', 'produce manager', 'bookseller'] },

const pool = pick(usable, i * 2.3 + 1);
const kind = pick(pool.kinds.filter((k) => byKind(k).length), i * 4.1 + 2);
const place = pick(byKind(kind), i * 5.9 + 4);
const role = pick(ROLES_BY_KIND[kind] ?? pool.roles, i * 6.1 + 5);
```

  The `pick` count, the pool list, and every seed stay the same. A resident whose
  workplace kind is not market/grocery/shop/bookstore keeps the exact role and
  workplace it has now. Only the role vocabulary for those four kinds changes.

- Take the three other residents' baselines **before** this edit, re-seed, and diff
  them after removing `agentId`. The raw diff is not empty: a re-seed gives every
  resident a new `agentId`. Stage 0 acceptance below gives the exact commands. A
  non-empty **stripped** diff is a stop: narrow the role change; do not rewrite
  R02/R03/R04 around a moved baseline.

- Then re-seed Asheville. idx 6 should become either a produce manager at French Broad
  Food Co-op or a shopkeeper at Lola; both are valid, but the role and
  the place kind must match. Add a seed-level test or a `residentDay` assertion that
  `produce manager` only appears with a grocery/market workplace. (The `roleFor`
  function is not exported; the test can assert over the seeded rows via
  `residentDay` for idx 6 and via a direct `buildDayPlan` kind check.)

### Stage 1 — night windows (after DL-S1/DL-S4)

- Replace the single home window with three contiguous home windows:
  - `{ from: 0, to: 110, activity: 'awake in the chair, boots still on, the house dark except the kitchen' }`
  - `{ from: 110, to: 170, activity: 'boots by the door, lunch packed, the second job starts at six' }`
  - `{ from: 170, to: 340, activity: 'awake in the chair, the ledger open to the column that does not add up' }`
  All at home; `planAudit` should report three pairs for idx 6, ending in sleep.
- Engine note (implementation, 2026-12-11): `dayScheduleFor`'s first-home branch floors
  a midnight home stop at 03:00. That floor must not apply when the first raw stop is an
  awake beat (the chair at 00:00), or the 110-minute window becomes 180 and every later
  beat moves 70 minutes late. The guard is in `convex/geo/geometry.ts`; it only changes
  idx 6 (and the same slot in other hubs).
- Add `SLEEP_AFTER_DUTY.last_of_it = 'asleep with her boots off, the ledger on the floor'`.
- Keep the second job's venue out of the row. The line says "the second job"; that is
  true whether the re-seed gives her the co-op or the salon as her primary venue, and
  it avoids inventing a venue she does not have.
- The six o'clock line is the plan, not the outcome: the sleep block begins at 05:46
  and swallows it. That collapse is the point of `two jobs - the gap between them is
  not sleep`. Do not add a second workplace block to rescue it.

**Tiny LLM (model owns):**

- `pulseResidents` receives `stopActivity` and `householdNote`. It may write a
  first-person thought about the ledger or the second job, under 18 words. It must not
  choose the windows, the role, or the workplace.
- Optional VOICE when T1 lands: one line to a customer or her own reflection about
  someone taking over. Not required.

## Acceptance

Run **Stage 0 first**, before any other resident brief takes a baseline. Save the
pre-edit rows, then run the Stage 1 checks after DL-S1 and DL-S4 are `DONE`.

### Stage 0 — seed fix + baseline lock

```bash
cd /Users/mikee/ai-town
export PATH=/tmp/node22/bin:$PATH

# 1. before editing seed.ts, save the three other residents' persisted days
for i in 2 3 4; do
  node_modules/.bin/convex run geo/verify:residentDay \
    "{\"hubSlug\":\"asheville\",\"idx\":$i,\"atMinute\":51900}" \
    | jq 'del(.agentId)' > "/tmp/dl-r06-idx$i-before.json"
done

# 2. edit roleFor, then re-seed
node_modules/.bin/convex run geo/seed:seedTownsfolk '{"slug":"asheville"}'

# 3. the re-seed must not move the other three briefs.
#    The raw diff is not empty: agentId changes for every resident.
#    Strip it before diffing; this step is required, not cosmetic.
for i in 2 3 4; do
  node_modules/.bin/convex run geo/verify:residentDay \
    "{\"hubSlug\":\"asheville\",\"idx\":$i,\"atMinute\":51900}" \
    | jq 'del(.agentId)' > "/tmp/dl-r06-idx$i-after.json"
  diff "/tmp/dl-r06-idx$i-before.json" "/tmp/dl-r06-idx$i-after.json"
done

node_modules/.bin/convex run geo/verify:planAudit '{"hubSlug":"asheville","atMinute":51900}'
node_modules/.bin/convex run geo/verify:residentDay '{"hubSlug":"asheville","idx":6,"atMinute":51900}'
node_modules/.bin/tsc -p convex/tsconfig.json --noEmit
```

Verified 2026-12-11 with the `roleFor` edit in place: the re-seed returned `108`. The
raw `residentDay` diff for idx 2, 3 and 4 is **not** empty; it shows one changed line
per resident, the `agentId`. The `jq 'del(.agentId)'` step is required, not cosmetic;
after it, the diff is empty for all three. `planAudit` reports all five counts at `0`:
`weekdayMismatch`, `weekendMismatch`, `unexplainedHomePairs`, `adjacentHomeGaps`,
`adjacentHomeOverlaps`. idx 6 is `shopkeeper at Lola Salon & Gallery`, so the role and
the place kind agree. `tsc` exits `0`. The re-seed changed the live resident row IDs;
that is row identity, not a schedule field.

Required (Stage 0):

- Append `DONE | DL-R06-stage0 | <agent> | <ISO> | role/kind fix; stripped diff empty`
  to `CLAIMS.md`. That row, not the final brief row, unblocks R02/R03/R04.
- Seed returns `108`; `planAudit` reports all five counts at `0`: `weekdayMismatch`,
  `weekendMismatch`, `unexplainedHomePairs`, `adjacentHomeGaps`,
  `adjacentHomeOverlaps`.
- All three **stripped** `diff` commands exit 0. The raw diff is not empty: a re-seed
  deletes and re-inserts every townsfolk row, so `agentId` changes once per resident.
  The `jq 'del(.agentId)'` step is required; without it the gate always fails. Every
  schedule field is still compared. If a stripped diff is non-empty, stop and narrow
  the fix; the R02/R03/R04 baselines are locked and must not be edited to match a moved
  row.
- idx 6's role and workplace kind agree: `produce manager` only with
  `French Broad Food Co-op`; otherwise the role is `shopkeeper` at
  `Lola Salon & Gallery`.
- `tsc`: exit 0.

### Stage 1 — night change

```bash
node_modules/.bin/convex run geo/verify:planAudit '{"hubSlug":"asheville","atMinute":51900}'
node_modules/.bin/convex run geo/verify:residentDay '{"hubSlug":"asheville","idx":6,"atMinute":51900}'
node_modules/.bin/convex run geo/verify:nightRoster '{"hubSlug":"asheville","atMinute":51900,"minute":240}'

TMPDIR=/tmp NODE_OPTIONS=--experimental-vm-modules node_modules/.bin/jest \
  convex/geo/living.test.ts src/geo/__tests__/characterStoriesAndDayLife.test.ts \
  --runInBand --no-cache
node_modules/.bin/tsc -p convex/tsconfig.json --noEmit
```

Required (Stage 1):

- `planAudit` idx 6: three adjacent home pairs, all `justified: true`, `minutes: 0`;
  final `secondActivity` is the `last_of_it` sleep line; `unexplainedHomePairs: 0`.
- `residentDay` idx 6:
  - no role/venue contradiction: if the role contains `produce manager`, the work
    place is `French Broad Food Co-op`; otherwise the role names the salon;
  - 00:00–00:02 viewer is the previous shift tail; 00:02–05:46 viewer (raw
    00:00–05:40) carries the chair, boots/lunch, and ledger; sleep starts at 05:46
    with the `last_of_it` line. The +2 day shift and the +4 Monday offset explain the
    six-minute difference from the raw boundary;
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
