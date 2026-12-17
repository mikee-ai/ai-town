# DAILY-LIFE BRIEFS — Asheville, 108 residents

Self-contained work packets for one resident or one cross-cutting daily-life system.
Each brief carries the live canon, the scripted tell, the change, the LLM/engine split,
and acceptance checks that run against this repo. Written 2026-12-08 against
`anonymous:anonymous-ai-town` (local backend, `127.0.0.1:3210`), town day **36**,
audit minute **51900** (`36 * 1440 + 180`, i.e. 03:00 EST).

Read `stories/README.md`, `stories/town/02-the-day.md`, and
`stories/system/03-tiny-llm-contract.md` before any brief. The canon for each
resident's shape is in `stories/cast/life-shapes.md`.

## What this library covers

The adjacent-home-block audit (`geo/verify:planAudit`) reported six contiguous
home pairs across four residents before DL-R06 Stage 1; Denise's three-beat night
raises the count to eight, and Ivy's car/kitchen split raises it to nine. All are
contiguous (`adjacentHomeGaps: 0`, `adjacentHomeOverlaps: 0`,
`unexplainedHomePairs: 0`), and all are explained by a night-duty window. That audit proves the old home-to-home walking artifact is gone.
It does not prove the night is *lived*. These briefs cover the next layer:

| Resident | Idx | Shape | Audit pair(s), raw plan | Viewer blocks, day 36 |
|---|---|---|---|---|
| Ivy Curry | 2 | `lifer` | 01:40 → 02:30, 02:30 → 03:20 | 00:00–01:55 work, 01:59–02:49 car, 02:49–03:39 kitchen, 03:39–06:31 sleep |
| Etta Leigh | 3 | `carrying_a_number` | 01:00 → 02:50, 02:50 → 05:00, 05:00 → 05:58 | 00:00–05:54 home (bottle/rocking/kitchen), asleep |
| Sawyer Zimmerman | 4 | `mismatched_gift` | 00:40 → 04:28 | 00:00–04:21 kitchen, asleep, then awake |
| Denise Glover | 6 | `last_of_it` | 00:00 → 01:50, 01:50 → 02:50, 02:50 → 05:40 | 00:00–00:02 work tail, 00:02–05:46 chair/boots/ledger, 05:46–10:37 sleep |

System-level briefs cover the four behaviors that audit exposes:

- `DL-S1` — awake-to-asleep transitions are motivated, not the same sentence for everyone.
- `DL-S2` — a night-duty cause changes the following morning, not only 03:00.
- `DL-S3` — contiguous home blocks stay contiguous and never become duplicated rows.
- `DL-S4` — the midnight/pre-dawn seam stops inventing slices and borrowed activities.

DL-S3, DL-S4, DL-S1, DL-R06 (Stage 0 + Stage 1), and DL-R02 are `DONE` as of
2026-12-11; see `CLAIMS.md` and `stories/work/ledger.md`.

## Dependency order

Do not start a brief until everything in its **Blocked by** column says `DONE` in
`CLAIMS.md`. Order is chosen to serialize the shared test file and the shared
`dayPlan.ts`/`geometry.ts` surfaces.

| Order | Brief | Scope | Owns (write) | Blocked by |
|---|---|---|---|---|
| 1 | [DL-S3](DL-S3-home-block-integrity.md) | Home-block integrity guard | `convex/geo/living.test.ts`; `convex/geo/dayPlan.ts` only if the guard goes red | — |
| 2 | [DL-S4](DL-S4-midnight-predawn-seam.md) | Midnight wrap + pre-dawn fallback | `convex/geo/geometry.ts` (`statusAt`, `dayScheduleFor`), `convex/geo/living.test.ts` | DL-S3 |
| 3 | [DL-S1](DL-S1-motivated-sleep.md) | Motivated awake→asleep | `convex/geo/dayPlan.ts` (`buildDayPlan` home block, new sleep-text helper), `convex/geo/living.test.ts` | DL-S3, DL-S4 |
| 4 | [DL-R06](DL-R06-denise-glover.md) | Denise Glover, slot 6, `last_of_it`; Stage 0 seed fix runs first | `NIGHT_DUTIES[6]`, `SLEEP_AFTER_DUTY.last_of_it`, role/kind pools in `convex/geo/seed.ts`; `living.test.ts` | DL-S1, DL-S4 |
| 5 | [DL-R02](DL-R02-ivy-curry.md) | Ivy Curry, slot 2, `lifer` | `NIGHT_DUTIES[2]`, `SLEEP_AFTER_DUTY.lifer` in `convex/geo/dayPlan.ts`; `living.test.ts` | DL-S1, DL-S4; `DL-R06-stage0` `DONE` |
| 5 | [DL-R03](DL-R03-etta-leigh.md) | Etta Leigh, slot 3, `carrying_a_number` | `NIGHT_DUTIES[3]`, `SLEEP_AFTER_DUTY.carrying_a_number`, `nightWindowOffset` in `dayPlan.ts`/`geometry.ts`; `living.test.ts` | DL-S1, DL-S4; `DL-R06-stage0` `DONE`; **decision:** office place label |
| 5 | [DL-R04](DL-R04-sawyer-zimmerman.md) | Sawyer Zimmerman, slot 4, `mismatched_gift` | `NIGHT_DUTIES[4]`, `SLEEP_AFTER_DUTY.mismatched_gift`, new `WORK_ALTERNATES` key; `living.test.ts` | DL-S1, DL-S4; `DL-R06-stage0` `DONE` |
| 6 | [DL-S2](DL-S2-morning-consequences.md) | Night cause → next-morning vitals | `convex/geo/geometry.ts` (`baselineVitals`), `convex/geo/living.test.ts` | DL-S4; recommended after DL-S1 |

`DL-R02`–`DL-R06` may run concurrently **only** under the file-lock rule below.
Default order is R06 → R02 → R03 → R04 so two agents never edit `NIGHT_DUTIES`
at once. R06 goes first because its Stage 0 re-seed can re-roll role and venue
assignments. Its before/after diff of idx 2, 3 and 4 must be empty **after
`agentId` is removed**; the raw diff is not empty, and the `jq` step is required.
Its `DL-R06-stage0` row must be in `CLAIMS.md` before those three briefs take their
days as canon.

## How to claim a brief

1. Pick the lowest-order brief whose blockers are `DONE` and whose owned files are not
   held by a live claim.
2. Append one row to [`CLAIMS.md`](CLAIMS.md):
   `CLAIM | <BRIEF-ID> | <agent-name> | <ISO-8601 UTC> | <comma-separated files>`.
3. Re-read `CLAIMS.md`. If another agent claimed the same brief, or any file in your
   `Owns` list, within the last 60 minutes, take a different brief. Do not negotiate
   in the file.
4. Read the brief, then the files it cites. Do not re-derive the canon from this index.
5. Edit only the files in `Owns`. One resident brief may edit only its own
   `NIGHT_DUTIES[slot]` entry, its own `SLEEP_AFTER_DUTY[shape]` key, and — where the
   brief names it — its own `SHAPE_ACTIVITY[shape]`/`WORK_ALTERNATES[shape]` key.
   Never edit another resident's slot or shape entry, even in the same file.
6. Run the brief's acceptance commands. Do not mark it done on a partial run.
7. Append `DONE | <BRIEF-ID> | <agent> | <ISO> | <one-line result>` to `CLAIMS.md`,
   then add a row to `stories/work/ledger.md` (same format as existing rows). A
   staged brief closes its gate separately: `DL-R06` appends
   `DONE | DL-R06-stage0 | ...` when Stage 0 passes; that row unblocks R02/R03/R04,
   and the final `DL-R06` row covers Stage 1.
8. If blocked, append `BLOCKED | <BRIEF-ID> | <agent> | <ISO> | <missing capability>`.
   Do not leave a half-applied edit: revert your files to the last green state first.

Shared files are single-writer. `convex/geo/living.test.ts` is claimed by S3, S4, S1,
and every resident brief, so those briefs are serialized by the dependency chain and
the 60-minute claim window. `convex/geo/dayPlan.ts` is claimed by S1 and all four
resident briefs; S1 must release it before a resident brief starts.

## Reality notes that apply to every brief

**Raw clock vs viewer clock.** `planAudit.homePairs` reads the persisted `day` rows
(the plan as built). `residentDay` and `nightRoster` read `statusAt`, which applies
`dayShift(idx, dayNumber)` (range ±17 minutes). On day 36 the shifts are:
idx 2 `+15`, idx 3 `-14`, idx 4 `-11`, idx 6 `+2`. Quote both clocks when debugging;
acceptance below names which one it means.

**The tiny LLM is configured locally.** Ollama serves `qwen2.5:3b` at
`http://127.0.0.1:11435/v1`; `FAST_LLM_API_URL` and `LLM_API_URL` point there, and
`FAST_LLM_MODEL`/`LLM_MODEL` are `qwen2.5:3b`. `geo/verify:verifyDay` produces live
ticks; the DL-R02 check at 03:00 returned a real Ivy thought. The contract's 0.5B
model is installed but returned unparseable JSON on the batched pulse, so the legacy
3B fast lane is in use. Every brief's required acceptance is deterministic and must
pass without the model. Where a brief uses the LLM, it says so.

**Which LLM path exists.** The wired path is `pulseResidents` in `convex/geo/life.ts`:
one batched `chat()` call (from `convex/geo/llm.ts`), with one low-temperature retry
when the reply is not JSON, produces `thought`, `activity`,
`mood`, and optional feed text, then `applyPulseBatch` writes `residentState`.
The per-resident `CHOOSE`/`VOICE` functions in `convex/geo/tinyLlm.ts`
(`chooseUser`, `voiceUser`, `validateVoice`) exist but have **no production caller**.
Wiring them is ticket `T1` in `stories/work/04-agent-backlog.md`. No brief in this
library requires that wiring; if a brief needs it, its first task says so.

**Never make a schedule change depend on the model.** The engine owns windows,
durations, contiguity, vitals and text vocabulary. The model owns at most one thought
or one spoken line at a moment the engine has already made legal.

## Global verification commands

```bash
cd /Users/mikee/ai-town
export PATH=/tmp/node22/bin:$PATH

# live row + audit (day 36, 03:00)
node_modules/.bin/convex run geo/verify:planAudit '{"hubSlug":"asheville","atMinute":51900}'
node_modules/.bin/convex run geo/verify:residentDay '{"hubSlug":"asheville","idx":2,"atMinute":51900}'
node_modules/.bin/convex run geo/verify:nightRoster '{"hubSlug":"asheville","atMinute":51900,"minute":180}'

# project health (tests are included in this tsconfig)
node_modules/.bin/tsc -p convex/tsconfig.json --noEmit

# Jest suites covering day plans, status, stories
TMPDIR=/tmp NODE_OPTIONS=--experimental-vm-modules node_modules/.bin/jest \
  convex/geo/living.test.ts src/geo/__tests__/characterStoriesAndDayLife.test.ts \
  --runInBand --no-cache

# Bun suite (community handlers, typed FakeDb)
bun test convex/geo/community.test.ts
```

If a brief adds a test to `convex/geo/living.test.ts`, run the whole Jest command
above; do not run a single `-t` filter and call the suite green.
