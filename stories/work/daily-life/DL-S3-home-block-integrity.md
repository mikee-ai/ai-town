# DL-S3 — Contiguous home blocks must never duplicate or drift

**Status:** open · **Blocked by:** none · **Order:** 1
**Owns:** `convex/geo/living.test.ts`; `convex/geo/dayPlan.ts` only if the new guard fails
**Reads first:** `stories/README.md`, `stories/town/02-the-day.md`,
`convex/geo/dayPlan.ts` (`bridgeSamePlace`, `mergeAdjacent`),
`convex/geo/geometry.ts` (`dayScheduleFor`, `statusAt`)

## The invariant

Two consecutive stops at the same place are one stay. They must be contiguous
(`next.arrive === prev.depart`), and they must not be two rows that say the same thing
at the same place. If either breaks, `statusAt` narrates a walk from a place to itself
or a duplicated block that makes a resident look looped.

Live proof that the invariant currently holds for Asheville day 36:

- `planAudit` — `adjacentHomeBlocks: 8` after DL-R06 Stage 1 (`6` when this guard
  landed), `adjacentHomeGaps: 0`, `adjacentHomeOverlaps: 0`, `homeGapPairs: 0`,
  `selfWalks: 0`.
- The existing test `no resident is ever shown walking from a place to itself`
  in `convex/geo/living.test.ts` sweeps `idx 0..107 × day 0..6`.

This brief exists because every other brief in this library edits night windows and
sleep text. Those edits can create exactly the two failures this invariant forbids.
Land the guard before touching the data.

## What to change

1. Extend `convex/geo/living.test.ts` with a test named
   `contiguous home blocks never duplicate a row`:
   - iterate `idx 0..107` and `day 0..6` exactly as the existing self-walk test does;
   - build the agent with `buildRichSchedules(asheville, idx, archetype, 'attorney', 'The Rhu', home.homeName)`;
   - call `dayScheduleFor(agent, day)`;
   - assert for every consecutive pair:
     - `cur.arrive >= prev.depart` (no overlap);
     - if `prev.placeId === cur.placeId`, then `cur.arrive === prev.depart`;
     - if `prev.placeId === cur.placeId`, then **not**
       (`prev.activity === cur.activity`) — identical adjacent rows must have been
       merged by `mergeAdjacent`.
2. Add one assertion over the persisted rows via the audit's existing field:
   for every entry in `planAudit.homePairs`, `firstActivity !== secondActivity`.
   This can be a unit-level check on `buildDayPlan` for the seven night `idx`
   (`0..6`), not a live query in the test.
3. If the new test fails, fix only `mergeAdjacent`/`bridgeSamePlace` in
   `convex/geo/dayPlan.ts`. Do not weaken the assertion and do not exclude a day.

Expected result: no production behavior change. This is a guard.

## Deterministic vs tiny LLM

**Deterministic:** everything. This brief adds no model call. The invariant is a pure
function of the persisted plan and `dayScheduleFor`.

**Tiny LLM:** nothing. `pulseResidents` may later write a thought while a resident is
in a contiguous home stay, but it must never insert, split, or relabel a stop.

## Acceptance

```bash
cd /Users/mikee/ai-town
export PATH=/tmp/node22/bin:$PATH

TMPDIR=/tmp NODE_OPTIONS=--experimental-vm-modules node_modules/.bin/jest \
  convex/geo/living.test.ts src/geo/__tests__/characterStoriesAndDayLife.test.ts \
  --runInBand --no-cache

node_modules/.bin/convex run geo/verify:planAudit '{"hubSlug":"asheville","atMinute":51900}'
```

Required:

- Jest: both suites pass, including the two named tests (the existing self-walk test
  and the new duplicate-row test).
- Audit: `adjacentHomeGaps: 0`, `adjacentHomeOverlaps: 0`, `homeGapPairs: 0`,
  `selfWalks: 0`, `unexplainedHomePairs: 0`. `adjacentHomeBlocks` was `6` when this
  guard landed; DL-R06 Stage 1 raises it to `8` (three pairs for idx 6). The zero
  counters are the invariant.
- `tsc -p convex/tsconfig.json --noEmit` exits 0.

## Do not

- Do not add a tolerance (`<= 1`, `< 3`) to the contiguity assertion. It must be exact.
- Do not remove or rename the existing self-walk test.
- Do not touch the four resident briefs' `NIGHT_DUTIES` entries in this brief.
