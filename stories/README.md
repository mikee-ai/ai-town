# CAROLINAS — story bible for the 1,620 residents

This is the canon for every life on AI Town TV. Fifteen hubs, 108 residents each, 1,620 channels. Any agent — including one starting cold with no memory of the last session — should be able to open one file here, understand who a person is, and change their behaviour without breaking the town.

Read this page first. It is short on purpose.

## What is actually wrong today

Not the LLM. The model is fine for what it is being asked, which should be much less than it is being asked.

Current state, from `convex/geo/schedules.ts` and `convex/geo/life.ts`:

1. **Personality is random and unused.** `buildBaselinePersona` draws traits from 25 adjectives, hobbies from 20 strings, Big Five from `hashUnit`, and `aspects` from `42 + hashUnit(...) * 50` — independently. A resident can score 90 industriousness and work a 90-minute shift. Nothing reads these numbers afterwards.
2. **Four lives for 1,620 people.** `buildRichSchedules` returns one of `early_craft / office_day / evening_service / community_roamer`, each a fixed stop template with jittered dwell times. Every `office_day` person in Asheville walks the same route in the same order.
3. **Goals and secrets are templates.** Five goals, five secrets, one of each picked by hash: "Save up for a trip along the Carolina coast", "keeps a small notebook of overheard lines". At 1,620 residents these are all visible.
4. **One batched call invents everybody.** `pulseResidents` asks a 0.5B model for a JSON array of thoughts, activities, moods and feed posts for several residents at once. Batched persona generation averages personalities — that is what averaging means.
5. **No silence and no memory.** Every pulse writes a thought and may write a post, an SMS or a diary entry. The residents post more than the humans watching them. `lastMemory` is one string, so there is no continuity and no repetition — both of which are how real people sound.
6. **Nothing is ever left undone.** Activities complete inside a tick. Nobody is distracted, late, wrong about a fact, or mid-errand when the camera arrives.

## The three layers

Character in a small model does not come from the model. It comes from splitting the work:

| Layer | Where it lives | What it does | Why |
|---|---|---|---|
| **Story** | these files, compiled into `lifeShapes.ts` | wants, fears, history, the four stories they tell, the unfinished project | makes a person consistent across a month |
| **Choice** | tiny LLM (0.5B), one resident per call | picks among 3–5 engine-supplied options; occasionally writes one line of speech | makes a person feel alive in the moment |
| **Texture** | engine dice, never the model | distraction, lateness, misremembering, bad timing, unfinished work | a model asked to be imperfect performs imperfection |

The rule that follows from this: **never ask the tiny model to invent a life.** Ask it to pick one. The life is in the engine's data; the model supplies the reflex.

## Reading order

- `town/00-carolinas.md` — the fifteen towns, what each one feels like, what its people have in common.
- `town/01-human-texture.md` — twenty rules and the failure list. The quality bar.
- `town/02-the-day.md` — the 24-hour spine, and why the current timelines read as machine.
- `cast/life-shapes.md` — **the core document.** Twelve lives that 1,620 residents are built from.
- `cast/exemplars.md` — three residents written all the way down, as calibration.
- `system/03-tiny-llm-contract.md` — the prompt spec, sampling, validators, memory. Read before touching any prompt.
- `system/tick-example.json` — one real tick, annotated.
- `work/04-agent-backlog.md` — the tickets. Pick one.

## Rules of the workbench

- **One ticket per session.** Finish it, add a line to `work/ledger.md`, stop.
- **Canon is additive.** New habit, new debt, new Tuesday: yes. Changing a hub name, a place, an age, or a relationship already written: no. If a change is genuinely required, write it in `work/decisions.md` with the reason, not in the story file.
- **Nothing resolves.** No finale, no arc that completes. The fish fry is every Friday. The shed stays half-built. A resident can change 4% over six weeks, in a different conversation, about something else.
- **Do not invent geography.** The places are the OSM rows in `data/geo/hubs.json`. A resident cannot go somewhere that is not in that town's `places` array, and there is no sixteenth hub.
- **Silence is content.** See the silence budget. A town where everyone is always doing something interesting reads as a machine.
- **The model is not a writer.** If a line only works because it is well-composed, it is wrong for this project.

## What this is not

Not a plot, not a mystery box, not an anthology of quirky characters. As of the story present: no deaths on screen, no crimes, no illness reveals used as plot. The interest is specificity — a woman deciding whether to renew a lease, a man three weeks from a number he has not said out loud, a town arguing about a water bill.

The 1,620 lives are the product. The product is not excitement. It is the feeling that if you left the channel on, something would be happening that was not for you.
