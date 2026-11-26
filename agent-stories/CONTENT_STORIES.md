# aitown.tv — Content & Design Stories (Epics CL, CS, CN, CC)

**The world, the missions, the story, and the camera.** Sibling backlogs:
[`STORIES.md`](./STORIES.md) (epics A–E), [`CHARACTER_STORIES.md`](./CHARACTER_STORIES.md)
(epics F–I), [`ENVIRONMENT_STORIES.md`](./ENVIRONMENT_STORIES.md) (epics J–M). This file
owns **content and design**: map/level design, the mission (event/storyline) system,
narrative canon, and cinematics. Pick story IDs as `CL1`, `CS2`, …

`CN1`, `CS4`, … Claim rule: cite the file with the ID in the ledger — e.g.
`CONTENT CL4` — never a bare ID. Legend: 🟢 small · 🟡 medium · 🔴 large. Priority P0 → P2.

**Critical framing:** aitown.tv is *not* a linear game. There is no campaign, no player
quest chain. "Missions" = World Director storylines and town events. "Narrative" = the
story bible canon playing out across 1,620 residents. "Cinematics" = camera language
that makes a 24/7 simulation read as television. Every story below must preserve the
product's two laws: **it never stops** (24/7, viewer-optional) and **it never resolves**
(canonical "nothing settles" rule — no finales).

---

## §0 Ground truth (verified in code 2026-11-26 — do not re-derive)

- **Places are real:** `hubs` rows (15 Carolinas towns) carry `places:
  geoPlace[{id, name, kind, label, address, lat, lng, osm, distanceFromOffice}]` —
  real OpenStreetMap venues. **Nothing may invent a place** (story-bible rule; the
  director already enforces "venues come from hubs.places, never invented").
- **Navigation exists as data:** a resident's day is `geoDayStop[{placeId, placeName,
  kind, arrive, depart, leg, activity}]`; walking legs are `geoLeg[{from, to,
  distanceM, durationS, shape: [latlng,…]}]` — real OSM route polylines. The 2.5D
  stage renders walks; stage3d renders indoor stations (`work_bar`, `stand_window`,
  `home_bed_sleep`, …).
- **World Director (`convex/geo/director.ts`, 793 lines):** multi-day storylines with
  beats that land as real `townEvents` rows at real OSM places; chat prompt, network
  ticker, and town panel consume active events for free. Deterministic templates, zero
  LLM, caps: ≤1 new storyline/tick, ≤1/hub, ≤2 town-wide, cast ≤8, beat live 6h.
- **Personal arcs (`convex/geo/arc.ts`):** romance/rivalry/family/career seeded from
  the `relationships` graph and `townsfolk.role`; LLM beats grounded in real rows,
  name-validated via `names.ts`, deterministic template fallback; ≤3 LLM calls/tick,
  ≤5 arcs/tick, ≤3 active arcs/resident, one beat ~every 2h.
- **Viewer levers already exist:** town polls (`polls.ts` — winning option becomes a
  producer nudge), watch parties (`parties.ts`), recaps (`RecapsPanel`),
  episode fallback (`episodeFallback.ts`), showbiz episode sweep (`showbiz.ts`).
- **Camera:** stage3d `CameraPreset{target, azimuth, elevation, distance, min/max
  clamps}` with a per-venue `defaultCam` (indoor vs outdoor). Multi-cam has a 350ms
  cross-dissolve and focus states. No shot grammar, no event-driven camera.
- **Choreography:** `behavior.ts` builds per-resident step lists (poses/stations) —
  hand-coded, deterministic; this is the "mocap" layer.
- **Canon lives in `stories/`** (repo root): `town/00-kernwood.md` (place rules),
  `town/01-human-texture.md` (20 rules incl. silence budget), `system/03-tiny-llm-contract.md`
  (prompt spec), `cast/*.md`, `work/04-agent-backlog.md` (T-tickets), `work/ledger.md`.
  Canon is **additive**: no name/age/date/relationship may be changed.
- **Map:** `src/geo/MapCanvas.tsx` (403 lines) draws the hub; `TownPanel.tsx`,
  `Timeline.tsx`, `ChannelGuide.tsx` exist.

---

## Epic CL — Map & level design (the city, districts, interiors, landmarks, navigation)

### CL1 🟡 P0 — Hub identity: districts & regional dressing
**Why:** 15 hubs currently share one visual grammar; a viewer channel-surfing from
Beaufort to Asheville should *know* where they are without reading a label.
**Files:** `src/geo/stage3d/scenes.ts` (outdoor/venue builds), `src/geo/stage3d/shaders.ts`
(region uniforms), `src/geo/environment.ts` (new: `regionKit(hub)`).
**Build:** extend the existing `regionForHub` (mountain/coastal/piedmont) into a full
**region kit**: (1) street furniture set — palmetto trees + wrought-iron railings +
gas lamps (coast); spruce + log railings + lantern poles (mountain); brick sidewalks +
utility poles + hydrants (piedmont); (2) facade palette bands keyed on region
(existing `scenery.ts` FAMILY colors are the source of truth — consume, don't
duplicate); (3) ground/sidewalk material tint per region; (4) sky haze values already
per-region — wire into the kit. One kit object, deterministic per hub slug.
**Accept:** screenshot fixtures for one hub per region show visibly distinct streets;
a blind-test caption (no labels) is guessable by a human; no new textures — tints and
procedural props only.

### CL2 🟡 P0 — Landmarks: every hub gets a "you know where you are" shot
**Why:** real towns are remembered by landmarks. Channels need a signature silhouette:
a church steeple, a harbor crane, a water tower, a courthouse dome.
**Files:** `convex/geo/seed.ts` (mark 2–3 `places` per hub as `landmark: true` by
name match against a curated per-hub list), `src/geo/stage3d/scenes.ts`
(outdoor landmark geometry: procedural steeple/tower/crane variants), `MapCanvas.tsx`
(star marker), channel overlay caption.
**Build:** per hub, a `landmarks` table or a seeded flag on places (from real OSM
names — e.g. St. Michael's Church Charleston, Battery Park water front). Outdoor
scenes get the landmark rendered at its real bearing/distance when the scene faces
it (bearing from `lat/lng` math, seeded). Interiors of landmark venues get one
signature element (pews + rose window already exist for church; harbor pilings for
waterfront; courthouse steps). The channel overlay caption names the landmark when
present.
**Accept:** fixture per hub shows its landmark from at least one camera angle; overlay
caption matches; landmarks appear on the town map; no invented names (verify against
`hubs.places`).
**Don't:** invent landmarks that aren't in `places` — extend seed data only from real
OSM rows.

### CL3 🟡 P1 — Interior level design: two cafes are never the same cafe
**Why:** scenes.ts builds interiors by `kind` with a small layout set; a town of 15
hubs × ~10 kinds needs per-*place* variation.
**Files:** `src/geo/stage3d/scenes.ts` (layout selection), `src/geo/stage3d/realworld.ts`
(blueprint — already carries `brand`, `signatureItems`, `adjacentShops` per real
place), `stage3d/venueCloner.ts`.
**Build:** derive a per-place layout seed from `place.id` hash: (1) table/booth count
and arrangement from 4 archetypes per kind; (2) counter/altar/desk position from 3
options; (3) which stations exist (one of {stand_window, work_bar, cook_area} subsets)
weighted by kind; (4) one `signatureItems` prop placed deterministically (blueprint
data already fetched); (5) wall art/penant count from hash. Keep the venue kind's
palette from `scenery.ts` untouched.
**Accept:** fixture: three different cafe places render three different interiors;
same place renders identically across reloads (deterministic); stations never overlap
colliders (physics tests stay green).

### CL4 🟢 P0 — The town map as a level map (browse by place)
**Why:** `MapCanvas.tsx` draws dots; a viewer can't *go* anywhere. Navigation flow for
viewers is the missing half of level design.
**Files:** `src/geo/MapCanvas.tsx`, `src/geo/TownPanel.tsx`, `src/geo/ChannelGuide.tsx`.
**Build:** make the map interactive: (1) places render as kind-icon pins colored by
open/closed (EN4 `venueOpen`); (2) click a pin → list of channels currently at that
place → jump to one; (3) the hub's landmark pins (CL2) larger; (4) active storyline
beats (CS4) render as pulsing rings at their venue; (5) day/night tint of the map
paper from `environment.ts`; (6) "live now" count per place. URL-shareable
(`?hub=charleston&place=…`).
**Accept:** clicking a pin lands on a live channel at that place; map shows storyline
rings; map tint changes at night; deep link restores hub+place; no regression to the
existing static render.

### CL5 🟢 P1 — Navigation flow: walks that read like walks
**Why:** `geoLeg.shape` polylines are real routes, but on screen the resident can
appear to cut through walls or teleport around corners; crosswalks don't exist.
**Files:** `src/geo/SimsStage.tsx` (walk render), `src/geo/stage3d/physics.ts`/
`behavior.ts` (outdoor walk pathing — coordinate), `environment.ts` (crosswalk props).
**Build:** (1) snap walk rendering to the polyline `shape` at street level (sample by
`durationS`), not straight lines; (2) deterministic crosswalk props at street
intersections along the leg (striped quad + pause beat of 1–2s while "crossing");
(3) walk speed varies ±10% per resident (hash) so nobody marches in lockstep;
(4) crowd walkers (story A4) share the same lane rules, opposite direction flow.
**Accept:** a walking leg visibly follows a street path; crossing pauses occur at
crosswalks; no clip-through building states in fixtures; unit test on shape-sampling
(math-only).

---

## Epic CS — Mission system (World Director: triggers, objectives, checkpoints, cutscene hooks)

### CS1 🟡 P0 — Objectives & completion for storyline beats
**Why:** director beats *happen* but nothing can *succeed or fail* — a festival beat
can't be rained out. Objectives give the town stakes without breaking the
never-resolves law (an objective completes; the storyline continues).
**Files:** `convex/geo/director.ts`, `convex/geo/schema.ts` (`geoStorylines.beats`
gains `objective` + `status`), `convex/geo/crons.ts` (tick already 30min).
**Build:** add an `objective` object to beats: `{type: 'attendance'|'votes'|
'weather_gate'|'none', target: number, current: number}`. Completion evaluated on the
existing director tick from rows that already exist: attendance = resident
`statusAt` hits at the beat's venue during its window; votes = a linked poll;
weather_gate = `hubWeather` at beat time (rain cancels the fishing derby → beat falls
through to a scripted alternate venue). Beat `status`: `scheduled → live → completed |
rained_out | expired`. Never delete a beat — record the outcome; the storyline's
later beats read the prior outcome (that IS branching, deterministically).
**Accept:** jest: attendance objective completes from seeded `statusAt` fixtures; rain
cancels the derby and the alternate fires; expired beats never block the next one; no
LLM calls added; caps unchanged.
**Don't:** let objectives fail the whole storyline — a rained-out derby is a *better*
story than a missing one.

### CS2 🟡 P0 — Trigger system: weather, weekday, and viewer triggers
**Why:** storylines seed only on time windows today. Real towns have trigger-shaped
events: first warm Friday → everything at the waterfront; poll decides → producer
nudge is one lever of several.
**Files:** `convex/geo/director.ts` (seeding), `convex/geo/polls.ts` (hook),
`convex/geo/parties.ts` (hook), `convex/geo/weather.ts` (read).
**Build:** a trigger table evaluated on the director tick, deterministic, capped
(≤1 seeded/tick total, unchanged): (1) **weekday triggers** — canon-anchored: fish fry
Friday (canon rule), Sunday church service, Monday market restock; (2) **weather
triggers** — tempF>85 & weekend → beach/waterfront pool trigger; EW3 snowfall → snow-day
trigger; (3) **viewer triggers** — poll winner becomes a storyline seed (already a
"producer nudge"; promote it to seed a real storyline with cast); watch-party
attendance ≥ threshold → "impromptu gathering" beat at that venue; (4) **cooldowns**
per hub so a hub can't get two storyline seeds in one week (matching MAX_HUB_STORYLINES).
**Accept:** jest per trigger type with seeded fixtures; Friday fixture fires fish fry
only on Friday; two same-week seeds blocked; no trigger fires without its real row
(no weather row → no weather trigger).

### CS3 🟢 P1 — Checkpoints & beat scheduling integrity
**Why:** beats land at fixed offsets; a beat can fire while its cast is asleep (T4
night cohort) or at a closed venue (EN4). Checkpoints = validation before a beat goes
live.
**Files:** `convex/geo/director.ts`, `environment.ts` (`venueOpen`), `geometry.ts`
(`statusAt`).
**Build:** before a beat goes live: (1) venue must be `venueOpen` (or the beat *is*
the reason it's open — flag `venueOverride: true` for private events like a church
service); (2) cast must be awake per `statusAt` at beat time — else shift the beat
within its ±90min window (deterministic re-check); (3) weather gate from CS1; (4) if
unresolvable, beat records `deferred` and the storyline timeline stretches — never
skips. Write a `beats.checkedAt` audit field.
**Accept:** fixture: a beat at a closed venue defers until open; a sleeping cast
member shifts the beat; storyline still completes within its 2–3 day envelope; audit
field populated.

### CS4 🟢 P0 — "What's happening today" — the viewer-facing mission ledger
**Why:** objectives/triggers are invisible to viewers. TV needs a schedule card:
what's happening, where, when, live status.
**Files:** new `src/geo/EventsPanel.tsx` (or extend `TownPanel.tsx`), convex query on
`geoStorylines` + `townEvents` + `hubWeather`, `MapCanvas.tsx` (rings, per CL4).
**Build:** a compact panel: today's storyline beats for the current hub in town time
(`6:30 PM · Fish Fry at Waterfront Park · LIVE · 12 residents`), each row clickable →
channel at that venue; storyline title with a small progress marker (day 2 of 3);
rained-out beats shown struck-through with a one-line outcome. Poll rows show vote
count and "producer decision" tag when applied.
**Accept:** live beats show LIVE with live attendance counts; clicking a row jumps to
the venue's channel; day-2-of-3 marker correct; empty state for a quiet hub is a
calm "nothing scheduled — the fish fry is Friday" line (canon tone).
- [x] Typecheck passes; build green (`index-49d918ae.js`); DEPLOYED to prod + LIVE-verified 2026-11-27 (agent 6158661d).
- [x] Live beats show `● LIVE · 2 residents` (real residentState attendance at the venue).
- [x] Row click tunes to the venue's channel (LIVE row → `?mode=tv&ch=447`, resident at the venue).
- [x] Day marker correct (`day 1 of 4`, `day 2 of 4`, `day 1 of 6` across Harbor Fest / mayor's race).
- [x] Poll rows show real vote counts + `decided:` outcome. Struck-through skipped beats + empty state implemented; no hub is currently quiet/skipped so those states are untriggerable in prod today (code path exists).

### CS5 🟡 P1 — Storyline template library per region
**Why:** director templates are finite; the same 5 stories cycle. Constraints make
new templates cheap and safe: venue kinds + region families + cast rules, all
deterministic.
**Files:** `convex/geo/director.ts` (template list), `stories/` (bible note for each
template's canon tone — read `town/00-kernwood.md` first).
**Build:** add 12 templates (4 per region family), each: `{id, titlePattern, beatPlan
[3–5 beats], venueKindsInPriority, castShape (from T2's shapes), objectiveType}`.
Examples: coastal hurricane-prep weekend (harbor boards, shutter props, weather gate),
mountain trail race (ridge venue, attendance objective, rained-out variant), piedmont
county-fair build-out over 3 days at the fairgrounds place. Every template validates
against `placeInPriority` (already exists) and falls back cleanly when a town lacks
the kind.
**Accept:** each template resolves on every hub without inventing a venue (fallback
proven by test over all 15 hubs × all templates); titles vary; zero LLM.

---

## Epic CN — Narrative (canon, dialogue, branching, pacing)

### CN1 🟢 P0 — Canon linter: the bible enforced by CI
**Why:** the bible's rules (no invented places, name allowlist, silence budget,
nothing resolves) are prose. Prose loses to code drift. Make them a script.
**Files:** new `scripts/canon-lint.mjs` + jest; reads `stories/` + scans `feedPosts`,
`geoChats`, `geoStorylines`, `geoArcs` (fixtures, not prod).
**Build:** rules: (1) every place name in generated text ∈ `hubs.places` names ∪
bible-allowlist (`town/00-kernwood.md` institutions); (2) every speaker name ∈
`townsfolk` names (reuse `names.ts` KnownNames); (3) no finale phrases — flag
"finally", "for the last time", "never again", "happily ever after", epilogue words
in beat/diary text; (4) silence budget: per hub per hour, ≤N% of sampled residents
with speech (from the contract's budget); (5) relationship changes must come from
`relationships` rows, not prose (flag first-person declarations of new spouses/kids
without an arc row). Report violations with ids and texts; exit code for CI.
**Accept:** lint over current fixtures passes or names exact offenders; deliberately
bad fixture fails with a readable report; runs < 10s.
**Don't:** fix the content in the linter — report only; humans/agents fix upstream.

### CN2 🟡 P1 — Dialogue texture: callbacks, drift, and the voice tiers
**Why:** contract rule 6 (memory with human bias) and the VOICE tier exist but pair
chats still read fresh-off-a-reset. Continuity is the difference between a town and a
chatroom.
**Files:** `convex/geo/chat.ts`, `convex/geo/life.ts` (pulse context), depends on
backlog T5 (memory retrieval) — implement against current shape if T5 not landed.
**Build:** (1) inject 2 retrieved memories into the pair-chat prompt (one shared-past,
one recent-personal) with the drift rule from T5; (2) enforce voice tiers from
`system/03-tiny-llm-contract.md` (CHOOSE→VOICE escalation) — audit current prompts
against the contract and fix deviations; (3) add the contract's `repeat_penalty` and
`min_p` sampling params to the pair-chat client call (T1 adds them to pulse — match);
(4) one canned-beat per shape (T2) may surface as a chat opener.
**Accept:** A/B fixture transcripts show a callback referencing a prior event ≥1 in 3
conversations; contract checklist from the bible passes line-by-line; no name
violations (names.ts).
**Don't:** raise LLM call budgets — texture comes from prompt quality, not calls.

### CN3 🟡 P1 — Branching that sticks: viewer decisions become canon
**Why:** polls pick a winner and… the nudge evaporates. The bible's `work/decisions.md`
pattern (write the decision with the reason) is how canon grows. Give polls a spine.
**Files:** `convex/geo/polls.ts`, `convex/geo/director.ts`, new table
`geoDecisions{hubSlug, question, winningOption, decidedAt, appliedStorylineId,
decayAt}`.
**Build:** (1) decision-worthy polls (flagged at seed time, ≤1/hub/week) record the
winner in `geoDecisions`; (2) on decision, seed a 2-beat storyline whose beat 1 is the
decision landing (e.g. "the store stays open another year" → a small celebration beat,
a worry beat) and beat 2 is the consequence 3 days later; (3) resident behavior bias:
for 7 days, participating residents' CHOOSE prompts include one decision-aware line;
(4) `decayAt` — decisions fade back to baseline after 7–14 days (the town moves on;
nothing resolves permanently).
**Accept:** fixture: winning "keep the store" poll produces a decision row, two beats,
and a CHOOSE bias line within 24h; decay clears the bias; ≤1 decision/hub/week
enforced.
**Don't:** make decisions binary win/lose outcomes — both options get a story; the
town absorbs everything.

### CN4 🟢 P1 — Pacing dashboard & the quiet-town alarm
**Why:** pacing across a 24/7 campaign is invisible. A hub can go silent for 9 hours
(or chat-spam) and nobody notices until viewers complain.
**Files:** new `convex/geo/pacing.ts` + `scripts/pacing-report.mjs`, read-only.
**Build:** hourly rollups from rows that exist: words spoken/hub/hour (geoChats),
posts/hub/day (feedPosts), events/day (townEvents), arcs active/hub, viewers/hub.
Emit a markdown dashboard + rules from `town/01-human-texture.md`: (1) quiet alarm —
hub <X words for 4h daytime; (2) cacophony alarm — >budget from the silence rule;
(3) event drought — hub with no townEvent in 3 days; (4) arc starvation — hub with 0
active arcs. No auto-remediation in v1; the report is the tool.
**Accept:** report over a 7-day seeded window flags each rule at least once with the
offending hub; runs in one query sweep; read-only (no mutations).

### CN5 🟢 P2 — "Previously on": continuity hooks at tune-in
**Why:** a viewer joining a channel mid-story gets no context. One line of continuity
makes 1,620 channels feel written.
**Files:** `src/geo/episodeFallback.ts` (exists for this exact hole), `convex/geo/showbiz.ts`.
**Build:** on channel tune (or episode card), show one 1-line "previously" from that
resident's most recent event/importance memory (≤15 words, from `geoMemories` /
nightdiary / last storyline beat touching them), deterministic pick, updated at most
1×/hour. Reuse the existing episode-fallback path so there's one source of truth.
**Accept:** tuning into a channel after that resident had a storyline beat shows the
callback line; residents without history show nothing (no fake past); ≤1 query per
tune-in; line regenerates at most hourly.

### CN6 🟢 P2 — Minor-resident texture pass (named, not generic)
**Why:** pair conversations between two unknowns read generic. The bible
(`cast/minor-residents.md`) already has named minor residents with one-liners — the
engine doesn't use them.
**Files:** `convex/geo/seed.ts` (match `townsfolk` rows to bible minor names where
canon allows — additive only), `convex/geo/chat.ts` (prompt line).
**Build:** for the ~20 bible-named minors that exist in the live 1,620, inject their
one-line trait into chat/CHOOSE prompts ("Walt Krejci — measures everything twice").
For everyone else, derive a one-liner from their T2 shape + favoritePlace (already
seeded) — no new LLM calls.
**Accept:** named minors' transcripts show trait-consistent behavior in fixtures;
non-named residents still vary via shape; no canon contradictions (names validated
against `cast/*.md`).
**Don't:** invent new canon details for named residents — quote the bible.

---

## Epic CC — Cinematics (camera work, choreography, title cards, the director)

### CC1 🟡 P0 — Shot grammar: the 3-shot tune-in sequence
**Why:** tuning in currently dumps you at the default cam. TV opens with a shot
sequence. This is the highest-leverage "feels like television" change.
**Files:** `src/geo/stage3d/renderer.ts` (camera controller — coordinate with peers),
`scenes.ts` (`CameraPreset` sources), `MultiCamView.tsx`.
**Build:** on tune-in, play a non-interactive 3-shot opening over ~8s, interpolating
between `CameraPreset`s with ease-in-out: (1) wide establishing (max distance, venue
in frame, ~2.5s), (2) medium (default cam), (3) close (min distance, biased toward
the resident's station). **Any user drag/scroll immediately cancels the sequence** and
hands over full control (respect clamps). Skippable setting. Outdoor scenes: wide =
landmark-inclusive angle when available (CL2).
**Accept:** tuning in shows wide→medium→close without jitter; grabbing the camera
mid-sequence cancels cleanly with no snap-back; disabled users land on default cam;
60fps during interpolation.

### CC2 🟡 P0 — Station-aware framing profiles
**Why:** one default cam per venue means the cook is framed like the sleeper. Each
station deserves a frame.
**Files:** `src/geo/stage3d/scenes.ts` (per-station cam hints), `renderer.ts`
(framing resolver), `behavior.ts` (station tags — coordinate).
**Build:** add a `cam: {azimuth, elevation, distance}` hint per station tag family:
`cook_area` → 3/4 over-shoulder counter; `stand_window` → profile silhouette toward
the window (backlit by EN6 shafts); `home_bed_sleep` → high angle down (respecting
EN3 darkness — never a bright bedroom); `work_bar` → front-on across the counter;
`pew` → aisle angle; outdoor walking → tracking lead. Default cam remains the
fallback. When the resident's current station changes, ease to that station's frame
over 2s (cancellable per CC1).
**Accept:** fixtures per station family show intended framing; sleeping rooms stay
dark in frame; station changes re-frame smoothly; clamps always respected.
**Don't:** add cut-on-action or whip pans — this is comfort TV, not MTV.

### CC3 🟢 P1 — Event cutscene: the 20-second news package
**Why:** CS1 objectives and CS2 triggers produce moments, but on screen they're ticker
rows. When a beat goes live on the channel you're watching, the show should *tell* you.
**Files:** `src/geo/GeoApp.tsx` or channel view (sequence controller), `TownPanel`
(ticker — exists), camera controller (CC1/CC2 paths).
**Build:** when a `townEvents` beat goes live at the viewed channel's venue (or cast
includes the viewed resident): run a 20s non-blocking sequence — (1) 2s lower-third
+ ticker banner (already exists); (2) camera: wide establishing of the venue
(landmark angle if CL2), slow push to the cast cluster (use storyline participants as
focus); (3) 1.2s bumper (A5's asset); (4) return to normal framing. Fully
cancellable by input; fires at most once per beat per session.
**Accept:** fixture: a forced beat triggers the sequence once; user input cancels
instantly; no repeat on re-render; sleeping viewer channels never get a camera push
(darkness rule) — banner only.
**Don't:** block the render loop or lock the camera — always cancellable.

### CC4 🟡 P1 — Choreography library: 10 new "mocap" animations + fidgets
**Why:** behavior.ts's step vocabulary is hand-coded and small; residents pose more
than they act. Ten new steps + idle fidgets is the cheapest humanity upgrade.
**Files:** `src/geo/stage3d/behavior.ts` (step builders — coordinate, peer-edited),
`characters.ts`/`humanMesh.ts` (pose support — coordinate).
**Build:** new choreography steps with the existing rig API: pour coffee (kitchen),
water plants (exists as pose — upgrade to a step), load boxes (market), kneel/pray
(pew), raise a glass (bar), clap (event beats — pairs with CS1 objectives), sweep
storefront (shop, pre-open — pairs with EN4), lean-on-counter idle, walk-and-talk
(two residents sharing a leg), pet-a-dog (street prop). Plus idle fidgets: weight
shift every ~20s, head turn toward conversation partner, check-phone during waits.
All deterministic, seeded, loop-safe.
**Accept:** each step renders in a fixture channel; transitions from walk→step and
step→walk don't pop; fidgets never fire during sleep; physics/collision tests green;
no new meshes beyond simple props.

### CC5 🟢 P0 — Title cards & persistent lower thirds
**Why:** the show has no packaging. A3/A5 defined a bumper; the resident channel needs
a title card and storylines need a persistent marquee.
**Files:** new `src/geo/TitleCard.tsx`, channel view wiring, `geo.css`.
**Build:** (1) **title card** on tune-in, 3s fade in/out, lower-left: resident name +
mono eyebrow (`CH 204 · BEAUFORT, SC · 8:42 PM` — reuse EH4 caption); (2) **persistent
lower third** while a storyline beat is live at this venue: beat title + venue + day
marker ("FISH FRY FRIDAY · DAY 2 OF 3"), dismissible, auto-hides when the beat ends;
(3) dusk/dawn transition wipes: 400ms soft fade on the overlay when the sky regime
changes (EC2 bucket flip) — the TV acknowledges time passing.
**Accept:** title card shows on every tune-in and never overlaps the message input;
lower third appears/disappears with beat status; regime wipe fires on dusk flip;
mobile widths don't clip.
**Don't:** animate the title card with motion-graphics flair — 3s calm fade, house
style.

### CC6 🟡 P2 — The automatic director (multi-cam shot selection)
**Why:** multi-cam shows a fixed grid; a real TV director cuts to the action.
**Files:** `src/geo/MultiCamView.tsx` (focus logic), convex query for a cheap
"action score" per watched channel, `environment.ts` (sunset/rain scores client-side).
**Build:** a read-only "action score" per channel updated ≤1/min: active pair
conversation (+3), live storyline beat at venue (+4), outdoor dusk/sunset (+2),
rain scene (+1), sleeping (−2). The multi-cam focus auto-swaps to the top-scoring
channel every 90–150s (hash-jittered), with the existing 350ms dissolve; any manual
focus click pauses auto-direction for 5 minutes.
**Accept:** a seeded conversation scores above an idle channel; auto-swap occurs on
cadence with dissolves; manual click pauses; score query is O(watched) and cheap.
**Don't:** make the director pause on darkness-only channels for long — the night
quiet is intentional (silence is content); cap night auto-swaps to half rate.

---

## Suggested order

1. **CL4 + CC5 + CC1** — navigation, packaging, shot grammar: the viewer-facing spine.
2. **CS1 + CS2 + CS3** — the mission framework (directly builds on director.ts).
3. **CS4** (ledger UI) → **CL1/CL2** (identity + landmarks) → **CL3/CL5**.
4. **CN1** (canon linter) any time; **P2/CN3** after T5 lands if possible.
5. **CC2/CC3/CC4**, then the P2s and CC6.

## Non-goals (out of scope)

- No player character, no quest chains for the viewer — viewers watch; residents act.
- No invented places, names, dates, or relationships — `hubs.places`, `names.ts`, and
  the `stories/` bible are the only sources (additive changes via
  `work/decisions.md`, never silent edits).
- Nothing resolves: no finales, no win-states that end a storyline universe; decisions
  decay (CN3).
- No new LLM budget: narrative stories must stay within existing call caps (T1's
  per-resident rule; arc.ts ≤3/tick; director zero-LLM).
- Rendering tech (LOD, streaming, physics) belongs to sibling backlogs — reference,
  don't duplicate.
