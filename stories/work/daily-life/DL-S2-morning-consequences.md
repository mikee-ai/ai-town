# DL-S2 — The night cause must reach the following morning

**Status:** open · **Blocked by:** DL-S4; recommended after DL-S1 · **Order:** 5
**Owns:** `convex/geo/geometry.ts` (`baselineVitals`), `convex/geo/living.test.ts`
**Reads first:** `convex/geo/geometry.ts` (`computeHomePhase`, `baselineVitals`,
`effectiveVitals`), `convex/geo/life.ts` (`applyPulseBatch`),
`convex/geo/dayPlan.ts` (`NIGHT_DUTIES`, `nightDutyFor`)

## The live tell

At 03:00 the night is specific. `baselineVitals` enters `night_awake`, sets
`energy = 38`, and quotes the cause in the thought. By 09:00 the cause has vanished:
the morning resident is back to a generic energy score and a generic mood.

Live `baselineVitals` at viewer minute 540 (09:00), day 36, from the persisted rows:

| Idx | Resident | Night duty | 03:00 state | 09:00 state | 09:00 energy |
|---|---|---|---|---|---|
| 2 | Ivy Curry | slot 2, `closed the bar and has not gone home yet` | home, car | at Over Easy Cafe | 69 |
| 3 | Etta Leigh | slot 3, `new baby - awake in forty-minute pieces` | home, rocking | at Asheville | 65 |
| 4 | Sawyer Zimmerman | slot 4, `cannot sleep - third night this week` | home, kitchen | at Pack Square | 77 |
| 6 | Denise Glover | slot 6, `two jobs - the gap between them is not sleep` | home, chair | home, asleep | 80 |

Etta slept 05:54–07:39 and then works a full office day at 65 energy with a `Focused`
mood. Sawyer was awake 00:00–04:21, slept three hours, and is at **77** — higher than
Etta, despite less sleep. Nothing in the morning knows what happened at 03:00.

## What to change

Deterministic sleep debt in `baselineVitals`, keyed only to the resident's real duty
windows. No model, no new table, no new field.

1. Add a private helper in `convex/geo/geometry.ts`. The file currently imports only
   `nightActivityFor` from `./dayPlan`; extend that import with `nightDutyFor`:

```ts
import { nightActivityFor, nightDutyFor } from './dayPlan';

/** Minutes of a night duty actually spent awake between 00:00 and 07:00. */
function nightSleepDebt(idx: number): number {
  const duty = nightDutyFor(idx);
  if (!duty) return 0;
  let awake = 0;
  for (const w of duty.windows) {
    const from = Math.max(0, w.from);
    const to = Math.min(420, w.to);
    if (to > from) awake += to - from;
  }
  return Math.max(8, Math.min(24, Math.round(awake / 15)));
}
```

2. At the end of `baselineVitals`, after the existing state branches have set
   `energy`, apply the debt for the first part of the day:

```ts
if (m >= 300 && m < 660) energy = Math.max(20, energy - nightSleepDebt(agent.idx));
```

3. Add a Jest test to `convex/geo/living.test.ts` named
   `night duty lowers next-morning energy`:
   - build the idx 3 and idx 4 agents from `buildRichSchedules` (same helper the
     existing night tests use);
   - `const st = statusAt(agent, 540, 36)`;
   - `expect(baselineVitals(agent, st, 540).energy).toBeLessThanOrEqual(56)` for
     idx 3, and `... <= 65` for idx 4;
   - also assert the same agents at 03:00 still return `mood` `Quiet` or the
     `night_awake` energy (38 ± jitter), so the night behaviour is not flattened.

Expected after the helper: idx 3 drops from 65 to about 53; idx 4 from 77 to about 62.
The exact jitter is deterministic per `idx` + minute, so the thresholds are stable.

## Where the tiny LLM carries the moment

Only the **voice** of the consequence. The model's first post-wake thought should
sound like someone who slept badly: it already receives `stopActivity`,
`householdNote`, `bio`, and `lastMemory` from `pulseContext`. No prompt change is
required for this brief; if the thought still reads rested, add one line to the
`pulseResidents` system prompt in `convex/geo/life.ts`:

> If the resident's `doing` or `home` note mentions a night duty, the first thought
> after waking should show the cost (slow, foggy, already behind), never announce it.

The engine still owns the number. Do not let the model set `energy`, `moodScore`, or
the activity. `applyPulseBatch` writes `energy: base.energy` from `baselineVitals`,
so the debt reaches `residentState` automatically once this lands.

Live check is blocked today: `FAST_LLM_API_URL` is unset and port 11435 is closed, so
`verifyDay` returns `LLM not configured`. Deterministic acceptance must pass without
it.

## Acceptance

```bash
cd /Users/mikee/ai-town
export PATH=/tmp/node22/bin:$PATH

TMPDIR=/tmp NODE_OPTIONS=--experimental-vm-modules node_modules/.bin/jest \
  convex/geo/living.test.ts src/geo/__tests__/characterStoriesAndDayLife.test.ts \
  --runInBand --no-cache
node_modules/.bin/tsc -p convex/tsconfig.json --noEmit
node_modules/.bin/convex run geo/verify:nightRoster '{"hubSlug":"asheville","atMinute":51900,"minute":180}'
```

Required:

- New Jest test passes: idx 3 ≤ 56, idx 4 ≤ 65 at 09:00; both still night-awake at
  03:00 with the existing cause-driven activity.
- Existing Jest suites pass unchanged; `nightRoster.awake` still has 7 entries and the
  same names at 03:00.
- `tsc -p convex/tsconfig.json --noEmit` exits 0.
- No schema change and no re-seed is required for this brief; `baselineVitals` is a
  read-time function.

## Do not

- Do not reduce energy for residents with no `nightDutyFor(idx)`.
- Do not apply debt after 11:00 (660); a nap or a second wind is allowed to happen.
- Do not use the LLM to compute debt, and do not write debt into a new persisted field.
