# WORK LEDGER

One line per completed ticket. Newest at the bottom. Never edit or delete a line.

Format: `date · ticket · by · what changed · how it was checked`

| Date | Ticket | By | Change | Check |
|---|---|---|---|---|
| 2026-11-26 | — | Buffy | Story bible created: 8 docs, 12 life shapes, 3 exemplars, tiny-LLM contract, 12 tickets | `python3 -m json.tool` on `system/tick-example.json`; file/word counts; no placeholder tokens |
| 2026-11-26 | T3, T4 | Buffy | One derivation, decided: `shapeFor(idx) -> facetsFor(idx) -> bigFive -> deriveAspects`. `aspects` are always computed from Big Five and never drawn separately. `persona.ts`'s local ASPECTS table and `aspectFor` were deleted; `schedules.ts`'s independent random bigFive/aspects block was replaced with `facetsFor`. Shape, facets and aspects are derived at read time, not stored, so no Convex schema migration was needed. | `grep -rn deriveAspects` returns one definition and its callers; `tsc --noEmit -p convex/tsconfig.json` clean; `node /tmp/townVerify.mjs asheville 4` |
| 2026-11-26 | T5, T6 | Buffy | Live proof replaces the offline harness. `geo/verify:verifyDay` calls the exported `geo/life:pulseResidents` once per resident per hour with `dryRun`, so ticks come from the production action against seeded `townsfolk` rows; the timeline is `statusAt()` over the stored row. `statusAt` now applies night causes inside stored home blocks (legacy rows start at 00:00, so the old `shifted < day[0].arrive` branch never ran), treats pre-dawn home time as `asleep`, and resolves third-shift duties to the resident's own workplace. Model selection is `FAST_LLM_MODEL` with `qwen2.5-0.5b-instruct` as the code default. | `node scripts/townVerifyLive.mjs asheville 4` against http://127.0.0.1:3210; `tsc --noEmit -p convex/tsconfig.json`; 7-of-108 roster printed from the rows |

## Open questions for Mikee

1. ~~**`aspects` vs `bigFive`**~~ — **Resolved 2026-11-26, see the ledger row.** Big Five is canonical and comes from the life-shape facet ranges; `aspects` are derived from it in exactly one place (`lifeShapes.deriveAspects`). No path randomises aspects independently any more.
2. **Night causes on legacy rows** — `nightActivityFor` can only place a resident `at` a workplace when it has a `placeId`; `AgentStatus`'s `'at'` variant requires one. Rows written before the day-plan change therefore fall back to the five home night slots (2-6). New day plans write all seven slots, so this closes as residents are re-seeded.
3. **`FAST_LLM_MODEL` headroom** — the contract assumes a 4k context. If the tiny-llm-proxy caps lower, the CHOOSE prompt (~180 tokens) still fits but the six-item memory block should drop to four.
4. **Model serving mismatch (open)** — `FAST_LLM_MODEL` is set to `qwen2.5-0.5b-instruct` and `convex/geo/tinyLlm.ts` defaults to that name, but the server at `127.0.0.1:11435` lists only `qwen2.5-3b-instruct` and answers as 3b whatever name the request carries (`GET /v1/models` and a raw completion are printed by the runbook command). Every tick above therefore ran on 3b. Fix the server, not the code.
5. **Night population** — 7 of 108 is my estimate for a town of 4,000–20,000 people. It is adjustable per hub; the ratio matters more than the number.
