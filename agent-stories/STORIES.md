# aitown.tv — Agent Story Backlog

The Truman-Show build backlog for **AI Town · Carolinas** (`https://aitown.tv/`).
Each story is written so an AI agent can pick it up cold: why it matters, the exact
files/tables to touch, how to build it against the real architecture, and how to
verify it live on production.

Legend: 🟢 small (one session) · 🟡 medium · 🔴 large (plan sub-tasks first)
Priority: **P0** = do first · **P1** · **P2**

> Character look, physics and movement work lives in
> [`CHARACTER_STORIES.md`](./CHARACTER_STORIES.md) (Epics F–I: mesh, faces, garments,
> collision, gait, camera framing, perf). Pick story IDs from there when the assignment
> is about the people on screen rather than the lives they live.
>
> Renderer work (lighting, weather, day/night, LODs, crowd & vehicle instancing,
> performance budgeting) lives in [`RENDERING_STORIES.md`](./RENDERING_STORIES.md)
> (Epics J–O, ground truth + defects D-R1..D-R6). Ralph slate:
> `scripts/ralph/rendering-prd.json`.
>
> **Real-time environment** (day/night obeyed by the world: seasonal sun, curtains
> that close, lights off when asleep, venue hours, streetlights, fog/storms/snow)
> lives in [`ENVIRONMENT_STORIES.md`](./ENVIRONMENT_STORIES.md) (Epics EN, EW, EH, EC).
>
> **Content & design** (map/level design, mission system, narrative canon, cinematics)
> lives in [`CONTENT_STORIES.md`](./CONTENT_STORIES.md) (Epics CL, CS, CN, CC).
>
> **Zero-knowledge cold start:** any agent with no project context should read
> [`GENERIC_PROMPT.md`](./GENERIC_PROMPT.md) first — it carries the project brief,
> the backlog map, the claim protocol, the 60-minute time box, and the house laws.
> The autonomous multi-story loop is [`SUPER_PROMPT.md`](./SUPER_PROMPT.md).
> The city-as-a-place work — chunk streaming, persistent world space, roam movement,
> seamless transitions — lives in
> [`WORLD_STREAMING_STORIES.md`](./WORLD_STREAMING_STORIES.md) (Epics W0–W6, stories
> S1–S19, claim prefix `W-`). Pick story IDs from there when the assignment is about
> the world itself loading, unloading, and being walkable.

---

## Epic A — POV Realism & Assets ("make all the POV views look more real")

The Sims-stage canvas (`src/geo/SimsStage.tsx`) already has a day/night sky
gradient (`skyColors`), stars, rain + umbrellas when `weather.isRaining`, lamp glow,
and pose-driven animation (`inferPose`: sleep/walk/work/coffee/eat/plants/read/workout/chat).
The stories below build on that — they do **not** re-do what exists.

### A1 🟢 P0 — Street-level scene props by place kind
**Why:** the 2.5D room interior is generic; a library and a seafood shack look the same.
**Files:** `src/geo/SimsStage.tsx` (room interior draw path ~line 516).
**Build:** extend the interior renderer with a `propsFor(kind)` map keyed by
`Place.kind` (`library`, `bar`, `cafe`, `restaurant`, `gym`, `church`, `museum`,
`bakery`, `market`, `office`, `park`…): bookshelves+reading lamp for library,
barstools+taps for bar, espresso machine for cafe, pews for church, exhibits for
museum, treadmills for gym. Draw 2–3 kind-specific props behind/around the
resident. Keep it canvas-drawn (no new assets/pipeline).
**Accept:** tune into ch 108 (Charleston Library Society), ch ~2xx cafe, a gym
channel and a bar channel — each scene is visually distinct; no console errors;
60fps not degraded.

### A2 🟡 P0 — Deterministic appearance variety
**Why:** 1,620 residents rendered from one body template look cloned.
**Files:** `src/geo/SimsStage.tsx` (character draw ~lines 126–260), `src/geo/types.ts`.
**Build:** derive stable visual traits from `resident.persona` + `idx` hash:
skin tone, hair color/style (3–4 canvas hairstyles), hair length, height scale
(0.92–1.08), glasses (bool from traits like "analytical"), outfit color pair
(hue-rotate the resident's `color`). Rain must swap in a coat/hoodie variant.
**Accept:** multi-cam grid shows visibly different residents; same resident
renders identically across reloads (deterministic, seeded by `idx`); no layout
break at small PiP sizes.

### A3 🟡 P0 — Ambient scene audio (WebAudio, not TTS)
**Why:** the 🔊 toggle currently only speaks the resident's thoughts. A town is heard.
**Files:** new `src/geo/ambient.ts`, wired in `src/geo/TvChannelView.tsx` next to
the existing `audioOn` state; extend `geo.queries.watchChannel` payload with
`hub.places` kind for the current stop (already returns `hub.places`).
**Build:** WebAudio synth ambience per place kind — birds+leaves (park), espresso
hiss+chatter murmur (cafe), rain layer (already have `weather.isRaining`), kitchen
clatter (restaurant), low crowd murmur (market), silence at night (`isDaylight`
false → crickets). Volume follows `sky.daylight`. No audio files — oscillators/noise
buffers only, so nothing to download. Only start on user toggle (autoplay policy).
**Accept:** toggling 🔊 plays ambience matching the resident's current place and
weather; switching channels swaps the ambience; no autoplay before user gesture.

### A4 🟡 P1 — Crowd & incidental NPCs
**Why:** towns feel empty with only the star resident on screen.
**Files:** `src/geo/SimsStage.tsx`.
**Build:** render 2–5 `NeighborLite` walkers (already passed in as `neighbors`)
moving along the existing path/trottoir logic when the star is at an outdoor
public place (`park`, `market`, `attraction`, `community`); deterministic respawn;
they walk, pause, and chat-bubble occasionally (reuse pose system). At night,
neighbors go home (respect `sky.daylight`).
**Accept:** outdoor scenes show ambient foot traffic; neighbors respect their own
day schedules enough not to appear at 3 AM; no per-frame allocations that leak.

### A5 🟡 P1 — Camera language (dissolves, push-ins, bumpers)
**Why:** hard cuts between cams feel like a security system, not TV.
**Files:** `src/geo/SimsStage.tsx`, `src/geo/MultiCamView.tsx`, `src/geo/geo.css`.
**Build:** (1) slow ken-burns push-in on the active POV (scale 1.0→1.06 over ~40s,
reset on channel change); (2) 350ms cross-dissolve in Multi-Cam when the focus
swaps (CSS opacity transition on canvas layers); (3) 1.2s "AI TOWN · CAROLINAS"
bumper overlay on channel change (CSS animation, skippable in settings).
**Accept:** channel changes dissolve instead of hard-cut; bumper shows once per
tune; Multi-Cam focus changes are softened; no jank in the main canvas loop.

### A6 🟢 P2 — Weather-weighted wardrobe & props
**Why:** umbrellas exist; the rest of the wardrobe ignores the forecast.
**Files:** `src/geo/SimsStage.tsx` (character draw + `propsFor`).
**Build:** when `weather.tempF < 45` add scarf/coat tint layer; > 88 add sweat
sheen + hand fan in idle pose; `weather.windMph > 18` add tree/grass sway amplitude
in the outdoor ground layer and a leaning walk cycle.
**Accept:** cold snap visibly changes scenes across towns; no visual regression
when weather is null (defensive path already exists).

---

## Epic B — Deeper Realism (minds that grow over days)

Grounding: the pulse cron is `geo.life.runLifePulse` (every 90s, prioritizes
watched channels), personas are already LLM-generated and stored on `townsfolk.persona`
(ElizaOS characterfile + Big Five), memories live in `geoMemories`
(kinds: chat/observation/reflection/event/human/diary), living artifacts in
`feedPosts` (post/sms/diary/news). LLM client: `geo.llm.chat` — **hero** tier
(DeepSeek V4.1 Flash, 180s) and **fast** tier (fallback); background work must
send `priority: 'batch'`.

### B1 🟡 P0 — "Reflections on yesterday"
**Why:** residents remember events but never process them — no character growth.
**Files:** new `convex/geo/reflect.ts`; cron entry in `convex/crons.ts`; new
`lastReflectDay` field on `residentState` (schema migration → bump and run
`geo/life:migrateAll`).
**Build:** a cron (every ~7 min, batch priority, fast tier if idle) picks a few
residents per tick, assembles their previous-day memories (by `simMinute` day
window), and asks the LLM for 1–2 first-person **reflection** memories
("Why did I snap at Marcus about the paint order? He was right — I hate being
behind schedule.") inserted via the existing memory-insert pattern with
importance ≥ 6. Never fabricate: reflection text must quote or paraphrase
existing memory rows; reject output that references events with no memory rows.
**Accept:** sampled residents have `kind: 'reflection'` memories referencing
real prior events; chat prompts at `geo/chat.ts` naturally pick them up
(`personaPrompt` + memory assembly); unit test in `convex/geo/living.test.ts`
covers the day-window query.

### B2 🟡 P0 — Evolving life goals
**Why:** `resident.currentGoal` is seeded once and never changes.
**Files:** `convex/geo/life.ts` (new internal action near `enrichNextPersona`),
`residentState.currentGoal` update path, `convex/crons.ts` (every ~10 min).
**Build:** per tick, evolve one resident's goal: read current goal + last
3 days of memories + weather → LLM (batch) returns either the same goal
reaffirmed or a next-step goal ("sign the lease for the annex studio"). Patch
`currentGoal` + set `currentGoalSince`. The pulse (`baselineVitals`) should
surface the goal in `currentThought` occasionally ("thinking about the lease").
**Accept:** `geo/queries:watchChannel` shows goals that differ across days for
active residents; goals never contradict the persona (validate in prompt);
churn-capped (≤ 1 goal change/resident/day).

### B3 🔴 P0 — Career & relationship arcs that progress
**Why:** relationships have static labels; life lacks storylines at the personal level.
**Files:** new table `geoArcs` in `convex/geo/schema.ts`
(`hubSlug, aIdx, bIdx|null, kind: 'romance'|'career'|'rivalry'|'family',
stage, beat, progress, lastAdvancedAt`), new `convex/geo/arc.ts`, cron in
`convex/crons.ts`, integration in `convex/geo/sim.ts` (`pickConversation`
prefers arc pairs with `beat` due) and `convex/geo/chat.ts` (inject the arc
beat into the conversation prompt), display in `src/geo/ResidentPanel.tsx`
("storyline" card).
**Build:** arcs are seeded deterministically from the existing social graph
(`relationships` affinity thresholds spawn romance/rivalry arcs). A cron
advances due arcs: the beat becomes part of the next conversation's prompt
(the actual "scene"), and on completion the beat text is written as a memory
(importance 7) and the `relationships.summary` is refreshed. Career arcs are
solo (work promotion, opening a shop — must match `role`).
**Accept:** over 24h, watched arc participants' conversations visibly reference
the staged beat; `relationships.summary` updates; a resident never has > 3
active arcs (cost cap); everything derives from existing rows (no invented names).

### B4 🟢 P1 — Richer inner monologue for watched channels
**Why:** `baselineVitals` thoughts are template-flavored; viewers staring at a
channel deserve novel lines.
**Files:** `convex/geo/life.ts` (`pulseResidents` target path).
**Build:** when a channel is actively watched (`watchedUntil > now`), upgrade
its thought generation: assemble last 5 memories + current place + weather +
goal and call the fast tier (batch) for a 1-line inner monologue instead of the
template thought. Keep the template path as fallback when the LLM is busy.
**Accept:** watching a channel for 3 min produces ≥ 2 non-template thoughts;
unwatched channels still use templates (cost discipline); no increase in
`chatHealth` error rate.

### B5 🟡 P1 — Nightly diary consolidation
**Why:** `feedPosts` diary entries are frequent but scattered; a nightly
long-form diary gives the TV something to quote.
**Files:** `convex/geo/life.ts` (new internal action), cron daily at ~03:30 town
time (offset per hub order to spread load), new `feedPosts` row of `kind: 'diary'`
with a `nightly: true` marker (add optional field).
**Build:** per resident (rotating subset per night — not all 1,620), LLM
(batch) composes a 3–5 sentence diary from that day's memories. Post via the
existing `feedPosts` insert path so the Network ticker and social tab pick it up.
**Accept:** diary entries reference only that day's memories (spot-check 5);
ticker renders them; LLM spend stays bounded (≤ 150 residents/night).

---

## Epic C — Showbiz Layer

### C1 🟡 P0 — Episode titles per channel-day
**Why:** "CH 442 · Day 3" is data; "S1·E3 — *The Bake Sale Standoff*" is television.
**Files:** new table `geoEpisodes` (`hubSlug, idx, day, title, subtitle,
createdAt`) in `convex/geo/schema.ts`; generator action in `convex/geo/life.ts`
or new `convex/geo/showbiz.ts`; cron hourly; render in `src/geo/TvChannelView.tsx`
chyron (`tv-chyron-sub`) and `src/geo/ChannelGuide.tsx` EPG rows.
**Build:** first time a channel is watched on a new town day (or lazily on first
EPG render), generate the title from that day's real events so far (chats,
posts, events; batch tier). Deterministic fallback title from template when LLM
is busy. Episode number = town `day` index.
**Accept:** chyron shows `S1·E{day} — “title”` within ~2s of tuning; titles
reference that day's actual happenings (spot-check 3 channels); stable per
channel-day (no regeneration churn).

### C2 🟡 P1 — Trending now + viewer counts
**Why:** the show has no ratings — viewers can't feel what's hot.
**Files:** new table `geoViewership` (`hubSlug, idx, viewers, peakViewers,
updatedAt`); increments via the existing `geo.life.tuneIn` observer mutation
(heartbeat every 40s already lands there); decay tick in the life pulse cron;
UI: "🔥 TRENDING NOW" strip in `src/geo/ChannelGuide.tsx` + viewer-count chip
on `src/geo/TvChannelView.tsx`.
**Build:** `tuneIn` upserts a session (watchedUntil already extended 90s on each
ping); viewership = count of live sessions per channel; decay when
`watchedUntil` expires. Trending = top 8 by viewers in the last hour.
**Accept:** open the same channel in two tabs → count 2; close one → decays
within 90s; trending strip matches manually counted sessions; query stays
cheap (bounded index scan on `watched`).

### C3 🟡 P1 — "Next week on…" teasers
**Why:** episodic TV lives on promos.
**Files:** `convex/geo/showbiz.ts` (teaser action), cron weekly per active hub,
`src/geo/TvChannelView.tsx` (small "Next Week On" card under the chyron or in
the Dossier tab).
**Build:** compose a 2-sentence teaser from the channel's arc beats (Epic B3)
+ upcoming schedule (`dayScheduleFor`) + unresolved events; batch tier; refresh
weekly, cached in `geoEpisodes.subtitle` or a small table.
**Accept:** teaser references the resident's actual storyline; regenerated at
most weekly per channel; renders without layout break on mobile widths.

### C4 🟢 P2 — Season recaps page
**Why:** new viewers need a catch-up device.
**Files:** `convex/geo/showbiz.ts` (season rollup query), new `src/geo/RecapsPanel.tsx`,
route/entry from `src/geo/GeoApp.tsx` (a 4th mode or a button in TownPanel).
**Build:** per hub, one LLM-composed "last 7 days in {town}" recap from the
week's top events/chats/posts (batch tier), cached for the week, displayed with
links into channels.
**Accept:** one recap per hub per week; every named resident in a recap is a
real resident (validate against `townsfolk` before display; strip invented names).

---

## Epic D — Viewer Social Layer

### D1 🟡 P0 — Comments & reactions on channels
**Why:** watching is passive; reacting makes it social.
**Files:** new table `geoViewerChat` (`channelNumber, hubSlug, handle, text,
reaction?, createdAt`) in `convex/geo/schema.ts`; mutations `postViewerChat`
(rate-limit: 1 post/10s per session cookie, 240 chars, profanity/spam word
filter, no auth required) + query `viewerChat` (last 30); UI in
`src/geo/TvChannelView.tsx` live tab (below chats, "💬 viewers" section) —
commenters appear as "Viewer (random adjective-noun alias)".
**Important:** reactions to a resident's actual words may influence the sim
(opt-in: mark as `kind: 'human'` memory for the resident, importance 4,
"This crowd laughed at my joke" — reuse the `recordHumanChat` pattern in
`convex/geo/chat.ts`). Gate density: only for actively watched channels.
**Accept:** post → appears in ~1s for a second tab; residents occasionally
acknowledge reactions in later thoughts; spam filter blocks > 5 rapid posts;
no admin token needed for read/low-rate write.

### D2 🔴 P1 — Watch parties
**Why:** the Truman Show is better with friends.
**Files:** new table `geoWatchParties` (`code, hostHandle, channelNumber,
members, createdAt, activeUntil`); mutations `createParty`, `joinParty`,
`partySync` (host channel changes propagate — members poll the party doc);
UI: "🍿 Watch Party" button in `TvChannelView` creating a shareable URL
`?mode=tv&ch=N&party=CODE`; party chat reuses `geoViewerChat` with `partyCode`.
**Build:** URL params already parsed in `src/geo/GeoApp.tsx` `readInitialUrl`
— extend it. Parties auto-expire after 4h idle.
**Accept:** two-browser test: host changes channel → guest follows within 2s;
party chat isolated from public comments; expired parties self-clean (vacuum in
`convex/crons.ts` `vacuumOldEntries` tables list).

### D3 🟢 P2 — Town polls
**Why:** let the audience steer the show.
**Files:** new table `geoPolls` (`hubSlug, question, options[], votes{idx:count},
activeUntil, winningIdx`); mutation `votePoll` (1 vote/poll/session); cron that
closes polls and, if the poll asks for it, applies the winning option as a
`producerNudge` (existing action in `convex/geo/life.ts:490`); UI card in
`src/geo/TownPanel.tsx`.
**Build:** admin can seed polls (reuse `ADMIN_TOKEN` pattern from
`convex/geo/admin.ts`); auto-seed 1 fun poll per hub per day ("Should Duke's
surprise party be a cookout or a boat trip?").
**Accept:** vote → tally updates; closing applies the nudge to the right
resident; non-winners get no nudge; polls expire.

---

## Epic E — Town-Wide Storylines (World Director)

Grounding: `townEvents` already exists (World Director events rendered in
`NetworkTicker` + `TownPanel`), and `convex/geo/chat.ts` already injects
`activeEvent` context into conversations. Weather sync is
`convex/geo/weather.ts` (`syncAll`, inserts events on weather shifts).

### E1 🔴 P0 — Storyline engine
**Why:** events are one-off; a *storyline* is beats over days across many residents.
**Files:** new table `geoStorylines` (`hubSlug|null (null=town-wide), title,
kind: 'festival'|'storm'|'election'|'mystery', phase, beats[{title, body,
places[], simMinuteDue}], participantKeys[], activeUntil`); new
`convex/geo/director.ts`; cron every ~30 min: advance due beats → insert
`townEvents` (reuse render path), write memories for participants (importance 6),
and set a `storylineContext` the conversation prompt in `geo/chat.ts` includes
for participants near storyline places.
**Build:** the director decides beats from templates + real data (weather,
schedules); never invents new residents — participants must be existing
`townsfolk`. Cap: ≤ 1 storyline per hub + ≤ 2 town-wide at once.
**Accept:** a storyline spans ≥ 2 days with ≥ 3 beats; participants' chats
reference the storyline; ticker + TownPanel show beats; cap enforced.

### E2 🟡 P0 — Festival template ("Harbor Fest", Charleston)
**Why:** prove the engine with a joyful, schedule-friendly arc.
**Files:** `convex/geo/director.ts` (template), `convex/geo/schedules.ts`
(temporary venue override for festival hours), `src/geo/TownPanel.tsx`
(festival banner).
**Build:** 3-day festival: Day 1 opening + market stalls event at real market
places; Day 2 cookout + live music event at a real park; Day 3 awards at the
office. Residents whose schedule places are festival venues get festival
memories; day schedules temporarily include the venue (respect
`dayScheduleFor` so the map/timeline stays truthful).
**Accept:** festival events appear in ticker/TownPanel/map during the days;
participants chat about it; post-festival, schedules revert automatically.

### E3 🟡 P1 — Storm director (weather-driven)
**Why:** real Open-Meteo data already flows in — use it for drama.
**Files:** `convex/geo/weather.ts` (hook on `isRaining` + wind thresholds),
`convex/geo/director.ts`, `convex/geo/schedules.ts` (indoor reroute helper).
**Build:** severe weather (thunderstorm code, gusts > 25 mph) → storm storyline:
outdoor stops reroute to the nearest indoor venue for that hub, a townEvent
warning posts, thoughts mention the storm, and a post-storm cleanup beat
("creek flooded by the greenway") spawns when skies clear.
**Accept:** during a real storm, no resident is scheduled outdoors in that hub;
post-storm memory created; nothing triggers during clear weather (test with
stubbed weather rows).

### E4 🟡 P1 — Mayoral election template
**Why:** elections force cross-town dialogue and arc payoffs.
**Files:** `convex/geo/director.ts`, `convex/geo/life.ts` (campaign posts via
`feedPosts` kind `news`), `src/geo/TownPanel.tsx` (race widget).
**Build:** 5-day arc: announce (2 candidates with highest local
familiarity/affinity contrast), campaign posts (batch LLM, ≤ 4/resident),
debate town-event at a real hall on Day 4, vote + results post on Day 5;
winner's `currentGoal` updated (B2 dependency).
**Accept:** both candidates are real residents; ≥ 6 campaign artifacts; results
post names the actual tally; no election in hubs with one running.

---

## Suggested build order

1. **P0 wave:** A1, A2, C1, C2, D1, B1, B2 (all independent; do 2 agents in
   parallel — one frontend/canvas epic, one backend epic)
2. **P0 engine:** B3 (arcs) → E1 (storyline engine) → E2 (festival proves it)
3. **P1 wave:** A3, A4, A5, B4, B5, C2→C3, E3, E4, D2
4. **P2 polish:** A6, C4, D3

Dependencies to respect: E1 needs B3's beat vocabulary; C3/C4 read arcs and
episodes; D3's nudge applies via existing `producerNudge`; D2 extends D1's chat
table.

## Deployment runbook (for every story)

```bash
# local edit workspace is /Users/mikee/ai-town (git fork of a16z-infra/ai-town)
cd /Users/mikee/ai-town
npx tsc --noEmit && npx jest convex/geo/living.test.ts && npm run build
ssh spark "mkdir -p ~/ai-town"
rsync -av convex/geo/ spark:~/ai-town/convex/geo/
rsync -av src/geo/ spark:~/ai-town/src/geo/
ssh spark "export PATH=\$HOME/.nvm/versions/node/v22.23.3/bin:\$PATH; \
  cd ~/ai-town && \
  script -qec 'npx convex deploy --env-file ~/.aitown-selfhost.env -y' /dev/null && \
  npx convex run --env-file ~/.aitown-selfhost.env geo/life:migrateAll '{}' && \
  npm run build && \
  systemctl --user restart aitown-web.service && \
  systemctl --user is-active aitown-web.service aitown-tunnel.service"
curl -sI https://aitown.tv/ | head -3
```

Notes: prod runs self-hosted Convex in Docker (`aitown-convex-backend`, deploy
URL `http://127.0.0.1:3210`), frontend via systemd `aitown-web.service`,
Cloudflare tunnel via `aitown-tunnel.service`. Admin key on spark:
`~/.aitown-admin-new`. LLM env: `LLM_API_URL`/`LLM_MODEL` (+ `FAST_LLM_*`) in
`~/.aitown-selfhost.env`.
