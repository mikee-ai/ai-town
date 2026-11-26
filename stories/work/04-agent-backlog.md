# AGENT BACKLOG

Twelve tickets, ordered by dependency. Each one is sized for a single context window and a single session. Read `stories/README.md` first, and the doc named in **Reads** before touching code.

**Do not restart the production containers** (`aitown-convex-backend`, `aitown-web`) to test. Use `npx convex dev` against a local deployment, or the existing jest suites. The live stream is running.

---

## T1 — One resident per pulse call
**Why:** batched generation averages personalities and breaks JSON at N > 2. This is the single highest-leverage change in the project.
**Reads:** `system/03-tiny-llm-contract.md` rules 1–5
**Where:** `convex/geo/life.ts` (`pulseResidents`), `convex/geo/llm.ts`
**Do:**
1. Split `pulseResidents` into a `pulseOne(target)` action and a thin loop over targets.
2. Replace the array-shaped prompt with the `CHOOSE` prompt from the contract, then the `VOICE` prompt when it fires.
3. Add `seed`, `min_p`, `repeat_penalty` to the request body in `postChat`.
4. Keep `X-Spark-Priority: batch` and the existing fast→hero fallback.
**Done when:** one model call per resident per tick; `applyPulseBatch` still receives the same shape, with `choice`, `drift`, `voice` added.
**Verify:** the jest suite passes and a manual `npx convex run geo/life:runLifePulse` writes 2–5 resident updates with distinct voices.
**Don't:** raise `pickPulseTargets`' limit to compensate. Calls are cheap; averages are not.

## T2 — `lifeShapes.ts`
**Why:** four archetypes cannot carry 1,620 people; twelve interiors plus per-resident draws can.
**Reads:** `cast/life-shapes.md` (all of it), `cast/exemplars.md`
**Where:** new `convex/geo/lifeShapes.ts`; `convex/geo/seed.ts`
**Do:**
1. Export `SHAPES` (12 entries) with `want`, `cantSay`, `friction`, `fourStories[4]`, `unfinished`, facet ranges, `pDrift`, `cannedBeats[6]`, `distractions[3]`.
2. `shapeFor(idx) = SHAPES[idx % 12]`.
3. Draw three specifics per resident from their own hub: `neighborIdx` (another idx in the same hub), `storyNumber` (one of 1,2,4,7,11,19,40,94,187), `favoritePlace` (from the hub's `places`, biased per shape).
4. Persist `shape`, `neighborIdx`, `storyNumber`, `favoritePlaceId` on `townsfolk` in `schema.ts`.
**Done when:** all 1,620 seeded rows have a shape, and 9 of each shape exist per hub.
**Verify:** a query grouping `townsfolk` by `shape` returns 108 per hub and 9 per shape per hub.
**Don't:** add a thirteenth shape. Twelve is the point.

## T3 — Facets derived from shape, not dice
**Why:** `aspects` are currently `42 + hashUnit(...) * 50` — random, duplicated from Big Five, and read by nothing. Personality that cannot be observed does not exist.
**Where:** `convex/geo/schedules.ts` (`buildBaselinePersona`), `convex/geo/persona.ts`
**Do:**
1. For each of the five facets, sample inside the shape's range using `hashUnit`, not 0–100.
2. Derive `aspects` from Big Five via `aspectFor()` (already exists in `persona.ts`) instead of independently.
3. Add the derived behavioural parameters (`punctuality`, `planChangesPerDay`, `socialTicksPerHour`, `novelStopChance`, `interruptChance`) to the resident record.
**Done when:** no facet is sampled outside its shape range, and a query shows each behavioural parameter correlating with its facet.
**Verify:** unit test asserting `conscientiousness` range per shape and that `punctuality` is monotonic in it.
**Don't:** keep the old random path behind a flag. Delete it.

## T4 — Timeline from shape, and a night population
**Why:** every `office_day` resident walks the same route in the same order, and all 1,620 are asleep and canned by midnight.
**Reads:** `town/02-the-day.md`
**Where:** `convex/geo/schedules.ts` (`buildRichSchedules`), `convex/geo/geometry.ts` (`statusAt`, `baselineVitals`)
**Do:**
1. Keep the four archetypes as *wake-time and dwell envelopes*, but let the shape choose stops and order (see each shape's **Bias**).
2. Add a per-weekday anchor (`monday`…`sunday`) so Monday ≠ Wednesday: one fixed obligation on one day, in the shape's preferred place class.
3. Implement the night population: `idx % 108` in 0–6 get a real night segment (third shift, closing, new parent, insomniac, early one, two jobs).
4. Apply `punctuality` as an arrival offset and `planChangesPerDay` as the number of dropped/modified stops.
**Done when:** two `office_day` residents in one hub have different stop orders, and 6–8% of channels have a non-sleep activity between 01:00 and 05:00.
**Verify:** a timeline diff test across `idx` 0–20 asserting ≥ 5 distinct stop sequences; and a `statusAt(…, 03:00)` test asserting the night cohort is not `'sleeping'`.
**Don't:** remove the canned `deep_sleep` strings — the other 92% still need them.

## T5 — Memory retrieval with human bias
**Why:** `lastMemory` is one string. Nothing recurs, nothing repeats, nothing is misremembered.
**Reads:** `system/03-tiny-llm-contract.md` rule 6
**Where:** `convex/geo/life.ts` (`pulseContext`), `convex/geo/schema.ts` (`geoMemories`)
**Do:**
1. Retrieve six: `0.55*recency + 0.35*importance + 0.10*random`.
2. Assign `importance` at write time using the table in the contract.
3. Reconstruction drift: `p = 0.08`, alter exactly one specific on recall, keep the truth in `text` and the altered value in `recalledAs`.
4. Decay per kind (routine → 4h, weather → 1d, never below 0.4 for embarrassment).
**Done when:** two residents recall the same event differently and neither is corrected.
**Verify:** a unit test that forces `p = 1` for drift and asserts exactly one specific changes; plus a test that retrieval returns 6 and is stable given a seed.
**Don't:** drift names. Names are allowlisted; drift numbers, weekdays and attributions.

## T6 — Claims ledger
**Why:** this is how a town gets a memory. Cheap, deterministic, and it produces disagreement without scripting.
**Reads:** `system/03-tiny-llm-contract.md` rule 6; `system/tick-example.json` (`claims`)
**Where:** `convex/geo/schema.ts` (new `geoClaims`), `convex/geo/life.ts` (write on `sms`/shared scene), `convex/geo/reflect.ts`
**Do:**
1. Table `geoClaims`: `{hubSlug, subject, predicate, value, heardValue, sourceIdx, confidence, retold, updatedAt}`.
2. On a retelling, `confidence *= 0.85`; below 0.5, `heardValue` may drift once.
3. Feed the resident's own claims into `CHOOSE`'s "on her mind" line, so a wrong belief can drive a choice.
**Done when:** a claim told three times reaches confidence < 0.6 and at least one resident states a wrong value out loud.
**Verify:** unit test over a 3-hop retell chain; assert confidence sequence `[.9, .765, .65, .5528]` and one drift.
**Don't:** expose `geoClaims` in the UI. The audience should never see the machinery.

## T7 — Voice lint
**Why:** a 0.5B model fails in exactly the ways listed in the contract, and every one of them is fixable with string comparison.
**Reads:** `system/03-tiny-llm-contract.md` rule 7
**Where:** new `convex/geo/voice.ts`; called from `life.ts`
**Do:** implement checks 2–8 as pure functions returning `{ok, line, reason}`. Include the trigram Jaccard, the per-hub name/place allowlist built from `hubs.json`, and the per-shape banned tokens from `lifeShapes.ts`.
**Done when:** every `VOICE` string that reaches `applyPulseBatch` has passed all checks or is a canned beat.
**Verify:** a table-driven test with ~20 real bad outputs captured from the current model, each asserted to fail with the expected reason.
**Don't:** use an LLM to judge another LLM's output. Ever.

## T8 — Silence budget
**Why:** residents currently post more than the audience. Every tick producing a post is the loudest tell that a machine wrote it.
**Reads:** `system/03-tiny-llm-contract.md` rule 9
**Where:** `convex/geo/life.ts` (`applyPulseBatch`, feed insertion)
**Do:** gate `feedKind` by the rate table, including `diary` only 21:00–02:00 and `sms` only with a `friendIdx` and `social < 40`. Default to `none`.
**Done when:** over 24h, feed items per resident ≤ 1.6 and ≥ 40% of ticks carry none.
**Verify:** a query counting `feedPosts` per `idx` over 24h; assert the distribution and the 40% floor against a written fixture.
**Don't:** lower the threshold to make the UI look busy. Empty channels are correct.

## T9 — Drift die
**Why:** the engine must supply imperfection. Asking the model for it produces performed imperfection.
**Reads:** `system/03-tiny-llm-contract.md` rule 8
**Where:** `convex/geo/life.ts` (after `CHOOSE`), `lifeShapes.ts` (`pDrift`, `distractions`)
**Do:** roll `pDrift[shape]`; on hit, override the chosen option with a shape distraction and set `drift: true`.
**Done when:** 8–14% of ticks across all shapes are drift, and each shape's observed rate is within ±3 points of its configured `pDrift`.
**Verify:** a 10,000-iteration pure-function test, no LLM, asserting the distribution.
**Don't:** apply drift to `lifer` or `last_of_it` above 0.05. Those two are defined by consistency.

## T10 — Hub texture pack
**Why:** all fifteen towns currently read the same because only the place names differ.
**Reads:** `town/00-carolinas.md`
**Where:** new `data/geo/texture.json`; consumed by `seed.ts` and by `CHOOSE`'s weather/place line
**Do:** encode, per hub: the sound, the smell, the social fact, the 7am and 9pm descriptors, and the one visible unfinished municipal repair. Use them as the `place` clause in prompts and as the `thought` flavour.
**Done when:** reading 10 random thoughts across 5 hubs, you can name the hub from the thought alone.
**Verify:** a blind test in `living.test.ts` that asserts a hub-classifier trained on the texture tokens beats 80% on a fixture of 50 generated thoughts.
**Don't:** add places. Texture describes existing OSM rows only.

## T11 — Eval harness
**Why:** none of the above can be tuned without measurement, and "it feels better" is not a check.
**Where:** new `scripts/eval-town.mjs`; `convex/geo/living.test.ts`
**Do:** generate 200 ticks across 15 hubs × 4 shapes with a fixed seed, then score each on: third-person output (must be 0), banned tokens (0), mean words per line (< 14), fallback rate (< 30%), drift rate (8–14%), feed rate (≤ 1.6/day), cross-resident trigram similarity (< 0.35), and a 5-point human rubric (legible in one glance / has a body fact / something unfinished / line shorter than thought / no theme statement).
**Done when:** the script prints a scorecard and a single pass/fail.
**Verify:** run it twice with the same seed and get identical numbers.
**Don't:** score with the hero model. Deterministic checks plus a human rubric.

## T12 — Fix the 20 residents that show up on the mosaic
**Why:** the faces wall and the channel numbers mean some residents are seen 100× more than others. Those 20 should be the exemplars, not the random draws.
**Reads:** `cast/exemplars.md`
**Where:** `data/geo/hubs.json` (assignment only), `seed.ts`
**Do:** pin `idx` for the 20 highest-traffic channels to residents whose shape × hub pairing is one of the three exemplar patterns, and hand-write their three draws.
**Done when:** the 20 pinned residents pass the T11 rubric at ≥ 4/5.
**Verify:** manual read of 20 channels, scored on the rubric, recorded in `work/ledger.md`.
**Don't:** hand-write their dialogue. Only their draws. The shape does the rest.
