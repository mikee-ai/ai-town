# WORK LEDGER

One line per completed ticket. Newest at the bottom. Never edit or delete a line.

Format: `date · ticket · by · what changed · how it was checked`

| Date | Ticket | By | Change | Check |
|---|---|---|---|---|
| 2026-11-26 | — | Buffy | Story bible created: 8 docs, 12 life shapes, 3 exemplars, tiny-LLM contract, 12 tickets | `python3 -m json.tool` on `system/tick-example.json`; file/word counts; no placeholder tokens |
| 2026-11-26 | T3, T4 | Buffy | One derivation, decided: `shapeFor(idx) -> facetsFor(idx) -> bigFive -> deriveAspects`. `aspects` are always computed from Big Five and never drawn separately. `persona.ts`'s local ASPECTS table and `aspectFor` were deleted; `schedules.ts`'s independent random bigFive/aspects block was replaced with `facetsFor`. Shape, facets and aspects are derived at read time, not stored, so no Convex schema migration was needed. | `grep -rn deriveAspects` returns one definition and its callers; `tsc --noEmit -p convex/tsconfig.json` clean; `node /tmp/townVerify.mjs asheville 4` |
| 2026-11-26 | T5, T6 | Buffy | Live proof replaces the offline harness. `geo/verify:verifyDay` calls the exported `geo/life:pulseResidents` once per resident per hour with `dryRun`, so ticks come from the production action against seeded `townsfolk` rows; the timeline is `statusAt()` over the stored row. `statusAt` now applies night causes inside stored home blocks (legacy rows start at 00:00, so the old `shifted < day[0].arrive` branch never ran), treats pre-dawn home time as `asleep`, and resolves third-shift duties to the resident's own workplace. Model selection is `FAST_LLM_MODEL` with `qwen2.5-0.5b-instruct` as the code default. | `node scripts/townVerifyLive.mjs asheville 4` against http://127.0.0.1:3210; `tsc --noEmit -p convex/tsconfig.json`; 7-of-108 roster printed from the rows |
| 2026-12-11 | DL-S3 | freebuff | Guard: contiguous home blocks never duplicate or drift; new tests in `convex/geo/living.test.ts` | Jest 2 suites 16 tests; planAudit counters 0; tsc 0 |
| 2026-12-11 | DL-S4 | freebuff | Midnight carry, first-stop arrival 0, pre-dawn last-block fallback in `convex/geo/geometry.ts`; new midnight test | idx2 no six-minute hole; idx3 bottle 00:46; idx4 kitchen 00:29; Jest 17; tsc 0 |
| 2026-12-11 | DL-S1 | freebuff | Shape-keyed `SLEEP_AFTER_DUTY` (8 keys) with cause fallback in `convex/geo/dayPlan.ts` | seed 108; genericSleep 0; Jest 18; audit counters 0; tsc 0 |
| 2026-12-11 | DL-R06 | freebuff | Denise Stage 1: three home beats, `last_of_it` sleep line; shopkeeper at Lola; 03:00 floor carve-out for a midnight duty beat | planAudit idx6 3 justified pairs 0 min; residentDay tail 00:00-00:02 same as 23:59; sleep 05:46 viewer; nightRoster 240 ledger; Jest 19; tsc 0 |
| 2026-12-11 | DL-R02 | freebuff | Ivy Stage 1: cafe-close cause, car + kitchen beats, lifer sleep; counter text; pulse placeholder scrubbers | seed 108; planAudit idx2 2 justified pairs 0 min; residentDay work to 01:55, car 01:59-02:49, kitchen 02:49-03:39, sleep 03:39-06:31; nightRoster 180 kitchen; Jest 21; tsc 0; verifyDay thought via qwen2.5:3b |

## Open questions for Mikee

1. ~~**`aspects` vs `bigFive`**~~ — **Resolved 2026-11-26, see the ledger row.** Big Five is canonical and comes from the life-shape facet ranges; `aspects` are derived from it in exactly one place (`lifeShapes.deriveAspects`). No path randomises aspects independently any more.
2. **Night causes on legacy rows** — `nightActivityFor` can only place a resident `at` a workplace when it has a `placeId`; `AgentStatus`'s `'at'` variant requires one. Rows written before the day-plan change therefore fall back to the five home night slots (2-6). New day plans write all seven slots, so this closes as residents are re-seeded.
3. **`FAST_LLM_MODEL` headroom** — the contract assumes a 4k context. If the tiny-llm-proxy caps lower, the CHOOSE prompt (~180 tokens) still fits but the six-item memory block should drop to four.
4. ~~**Model serving mismatch**~~ — **Resolved 2026-12-11.** `qwen2.5:0.5b-instruct` is now installed and served at `127.0.0.1:11435`, but it returned unparseable JSON on the batched pulse. `qwen2.5:3b` (the repo's legacy fast lane) produced real thoughts; `FAST_LLM_MODEL` and `LLM_MODEL` are set to it. The `life.ts` pulse path now strips a copied `<...>` prompt placeholder from a thought or activity before writing state.
5. **Night population** — 7 of 108 is my estimate for a town of 4,000–20,000 people. It is adjustable per hub; the ratio matters more than the number.
