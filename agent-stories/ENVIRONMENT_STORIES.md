# aitown.tv — Environment Stories (Epics EN, EW, EH, EC)

**The real-time environment backlog.** The town lives on real Eastern wall-clock time
24/7. These stories make the *world* obey that clock the way the residents already do:
dark at night, dimmed lights, curtains closed when someone sleeps, closed shops going
dark, streetlights and lit windows making the town look inhabited after sunset.

Format and protocol match [`STORIES.md`](./STORIES.md) (epics A–E) and
[`CHARACTER_STORIES.md`](./CHARACTER_STORIES.md) (epics F–I). Pick story IDs as
`EN1`, `EW2`, … Claim rule: cite the file with the ID in the ledger — e.g.
`ENVIRONMENT EN2` — never a bare ID. Legend: 🟢 small · 🟡 medium · 🔴 large. Priority P0 → P2.

**Boundary with sibling backlogs:** world streaming, rendering tech (LOD, instancing,
perf budgets) and physics are owned by their own backlog files. This file owns
*environment behavior* — what the world does with the clock, not how fast it draws it.

---

## §0 Ground truth (verified in code 2026-11-26 — do not re-derive)

- **Sky/lighting model:** `computeSkyState(minOfDay, isRaining, isOutdoor)` in
  `src/geo/stage3d/scenes.ts` (~line 142). Returns `daylight`, `dusk`, sun/moon dirs,
  sky gradient, key/hemi colors, fog, exposure. **Dawn/dusk are hardcoded minutes
  (5:30–7:45, 17:00–19:30) — no seasonal variation.** Sun arc exists; night uses a
  moonlit key light; the sky shader already draws sun disc, moon, stars/milky way,
  clouds.
- **Renderer:** `src/geo/stage3d/renderer.ts` consumes it at ~line 856 and rebuilds
  static geometry on a `dayBucket` regime (dark <0.28, mixed <0.62, bright) +
  venue/resident/blueprint changes. Uploads up to 8 point lights and dims them by
  `roomLighting`.
- **Sleep lighting exists, partially:** `behavior.ts` derives
  `roomLighting: 'normal' | 'bedside' | 'lights_out'` from the main resident's home
  phase (`deep_sleep` → lights_out, `bedtime_prep`/`in_bed_reading` → bedside).
  `renderer.ts` ~1255–1280 dims ceiling lamps to **0.08** (bedside 0.25) and others to
  **0.28** on `lights_out` — not fully dark — and only when `sc.kind === 'home'`.
  A sleeper mesh (`appendSleeper3D`) and a bed-reader mesh already exist.
- **Curtains are static decor:** `scenes.ts` builds pleated fabric curtains from a
  `curtainHex` per venue (~line 703; `geometry.ts` ~1103 sinusoidal pleats). There is
  **no open/closed state** — they always frame an open window.
- **Windows:** the back-wall window shader (`shaders.ts` ~520–610) renders a parallax
  real-world view graded by `u_daylight`. No occlusion path for closed curtains.
- **2.5D stage:** `SimsStage.tsx` calls `computeSkyState` twice per frame (~206, ~392)
  and already suppresses ambient crowd when `daylight < 0.25`.
- **Ambient audio:** `src/geo/ambient.ts` (468 lines) is a WebAudio scene engine that
  already reacts to `daylightLevel`, `isAsleep`, `isRaining`, `windMph`, venue kind
  (crickets at night, rain layer, murmurs by day). Needs venue-closed gating.
- **Weather:** `convex/geo/weather.ts` syncs Open-Meteo every 30 min into `hubWeather`
  (`tempF`, `condition`, `windMph`, …). A storm path exists (`storm.test.ts`).
- **Schedules:** `convex/geo/geometry.ts` `statusAt()` returns `home | walking | at`
  with activity strings; everyone is home by default at night. Night *population*
  (third shift, insomniacs) is backlog ticket T4 in the repo `stories/` bible —
  environment stories must not assume everyone sleeps at 3am; key off the schedule,
  not the hour.
- **No venue operating-hours data exists** in `hubs.places` — EN4 adds it.
- **Frontend entry:** `src/App.tsx → src/geo/GeoApp.tsx`. Deploy target: self-hosted
  Convex on `spark` (`aitown-convex-backend`), static web via `aitown-web`. Never
  restart production containers to test — use `npx convex dev` locally + jest.

## §1 What humans actually respond to (research-grounded)

1. **Calm co-presence beats spectacle.** Companion-stream research (lofi Girl, IRL
   study channels) shows the appeal is a *low-pressure shared presence* and legible
   routine. Environmental change must be slow, smooth, and nameable: a viewer should
   be able to say "it's getting dark" and be right. No jump cuts in lighting.
2. **"The world looks inhabited" is a night problem.** Avalanche's world-building
   paper: distant lights (windows, streetlights, signs) are what make a world feel
   alive — most pronounced at night. A dark town with zero lights reads as dead; a
   dark town with a bakery lit at 4:30am, three porch lights, and one lit upstairs
   window reads as *lived in*.
3. **Warm/cool contrast sells time of day.** Game lighting research: warm interiors
   against cool moonlight is the canonical night read. We already tint interior keys
   warm at night — the missing half is *cool moonlight entering rooms* and warm
   *outward* glow from lit windows.
4. **Silence is content.** A closed shop must not murmur; a sleeping room must not
   hum. `ambient.ts` gets gated, not just faded.

## §2 Coordination warning

`renderer.ts`, `behavior.ts`, and `humanMesh.ts` are being actively edited by
character-story agents (F–I) and the rendering backlog. **Before touching
`renderer.ts`, read `agent-stories/PROGRESS.md` and coordinate in the peer channel.**
EN1, EN4–EN6, EW*, EH* avoid those files. EN2/EN3 touch the rebuild/lighting pipeline —
sequence them after the P0 character wave or pick EC1/EC2 first.

---

## Epic EN — The night is real (lighting, sleep, curtains)

### EN1 🟢 P0 — Seasonal solar clock (the year affects the sky)
**Why:** dawn/dusk are hardcoded minutes, so in December the town "sets the sun" at
7:30pm while real Beaufort is dark by 5:15. Carolinas sunrise/sunset swing ~2h across
the year. This is the single most-noticeable realism gap and everything else builds
on it.
**Files:** `src/geo/stage3d/scenes.ts` (`computeSkyState`), new `src/geo/environment.ts`
(see EC1), callers: `SimsStage.tsx`, `renderer.ts`, `ambient.ts` (via params).
**Build:** add optional `date`/`dayOfYear` + `latitude` (default hub lat) to
`computeSkyState`. Replace the fixed `smoothstep(330,465)` / `(1020,1170)` windows with
sunrise/sunset from a small NOAA approximation (`solar.ts`, ~40 lines, no deps:
declination + hour-angle → local sunrise/sunset in town minutes). Keep the smoothstep
*shape*, just slide its endpoints to the solar events (civil twilight ±25min). Rain
dimming and golden-hour bell curves stay, centered on the *computed* events. Cache per
(hub, day).
**Accept:** jest asserting sunrise ≈7:20am / sunset ≈5:10pm for lat 34.7 on Dec 21 and
≈6:10am / 8:30pm on Jun 21; `daylight` is 0 at 8pm on Dec 21 but >0.3 at 8pm on
Jun 21; SimsStage and stage3d agree at the same minute; 60fps unchanged.
**Don't:** hardcode 15 hub tables — compute from `lat` (already on `hubs`).

### EN2 🟡 P0 — Curtains that close (when sleeping, when closed, per human)
**Why:** the user-visible core ask. A bedroom with curtains fashionably framing a lit
night view while the owner is asleep reads as nobody lives there.
**Files:** `src/geo/stage3d/geometry.ts` (pleat builder ~1103), `src/geo/stage3d/scenes.ts`
(curtainHex call sites ~700–2320), `src/geo/stage3d/renderer.ts` (regime bucket), new
state in `environment.ts`.
**Build:** add `curtainState: 'open' | 'ajar' | 'closed'` to the scene build input.
Derive deterministically (hash on `idx`, no LLM, no per-tick dice):
- **Homes:** `closed` when the main resident is in `deep_sleep` or `bedtime_prep`
  (≈85% of homes, hash), `ajar` for ≈15% ("leaves them cracked"), `open` after wake.
- **Closed venues** (EN4): shopfront `closed` when the venue is closed; **bar** leaves
  one panel `ajar` after last call — a bar never closes its eyes completely.
- **Occupied venues during hours:** `open`.
Geometry: extend the pleated-curtain builder to emit a *drawn* panel covering the
window opening (same pleat params, panels slid to overlap the reveal + slight swag).
The window shader gains `u_curtain`: when closed, the parallax street view is occluded
by the fabric with only a faint outside glow bleeding through the hem at dusk; when
`ajar`, occlude ~85% and grade the visible slit. Extend the `dayBucket` regime with
curtain state so geometry rebuilds only on state change (see EC2).
**Accept:** a sleeping resident's channel at 1am shows drawn dark curtains, no street
view; the same channel at 10am shows an open window with daylight view; a closed bar
at 2am shows one lit slit; no geometry-rebuild spam (log rebuild count over 10min < 3).
**Don't:** animate curtain movement — snap with the existing bucket rebuild.

### EN3 🟡 P0 — Lights genuinely off when asleep (and stay off)
**Why:** today `lights_out` still leaves ceiling lamps at 0.08 and *everything else* at
0.28, and only applies to `kind === 'home'`. A sleeping room should read as dark
except for what a real dark bedroom has: window moonlight, a charging-phone LED,
maybe a nightlight.
**Files:** `src/geo/stage3d/renderer.ts` (light upload block ~1270–1292, volumetrics
~1368, home-dim gate ~1255), `src/geo/stage3d/behavior.ts` (roomLighting derivation —
coordinate, peer-edited).
**Build:** in `lights_out`: ceiling lamps → **0.0**, table/stand lamps → **0.0**, TV
emissive → 0, sign/neon → 0; add per-home deterministic exceptions via hash on `idx`:
~20% keep a **nightlight** (amber, 0.06 intensity, hall or bedside), ~10% "sleeps with
the TV on" (cool blue 0.05 flicker at 0.4Hz) — the human exceptions that make the 92%
dark rooms believable. Extend `roomLighting` beyond `kind === 'home'`: any venue whose
only actor is asleep, or whose venue is closed (EN4), gets a `dark` regime. Keep the
bedside regime as is (lamp on, ceiling down). Volumetrics stay hidden in lights_out.
**Accept:** sampled at 2am: sleeping channels show near-black rooms with only
moonlight shaft + exception glows; bedside channels show one warm pool; 20% ±5% of
sleeping homes have a nightlight, 10% ±5% TV-on; no emissive bleed on sleeping rooms;
no regression to bedside/dawn.
**Don't:** dim the *outdoor* moonlight key or the window-shader sky — moonlight
through an open/ajar curtain is required for a dark room to not read as a black box.

### EN4 🟡 P1 — Venue operating hours → the town's lights
**Why:** a grocery glowing with full interior light at 3am is the opposite of
inhabited. Real towns dim when they close and glow *before* they open.
**Files:** `convex/geo/schema.ts` (add `hours` to `places`: `{openMin, closeMin}` via a
kind table + per-place jitter seeded by place id), `convex/geo/seed.ts`,
`src/geo/environment.ts` (`venueOpen(place, minute)`), `scenes.ts` (sign/neon/lights),
`ambient.ts` (murmur/hiss gain → 0 when closed), `SimsStage.tsx` (2.5D parity).
**Build:** kind-default hours with per-place deterministic jitter (±45min): bakery
5:00–14:00, cafe 6:00–17:00, restaurant 11:00–21:30, bar 16:00–01:30, market 9:00–18:00,
grocery 7:00–22:00, library/bookstore/museum 9:30–17:30, gym 5:30–21:00, church dark
except services, office 8:30–17:30. Closed venue: interior lights off, neon sign off,
storefront dark (curtain per EN2); **pre-open prep**: bakery/cafe interior lit warm from
open−60min while the town is still dark — the "inhabited" money shot; **closing
fade**: last 30min = lights at 0.6 (never a snap-off at closeMin). Some neon signs
never turn off (hash). Feed `venueOpen` into `ambient.ts` (`isClosed`) and `crowd.ts`
(no NPC entering a closed venue).
**Accept:** jest on `venueOpen` boundaries incl. overnight wrap (bar closes 01:30);
channel sampling at 3am shows every non-night venue dark; the bakery channel at 4:30am
shows warm prep glow; ambient murmur silent on closed venues; seed migration writes
hours to all existing places (verify by query).
**Don't:** gate resident *schedules* on these hours (T4 owns timelines) — hours only
drive the environment; a resident finishing late in a bar after close is a feature,
but the lights go to closing-fade level.

### EN5 🟡 P1 — Street & neighborhood night layer ("distant lights")
**Why:** research point #2 — outdoor scenes at night currently rely on moonlight
alone. Real neighborhoods are constellations of porch lights, streetlights, and lit
windows.
**Files:** `src/geo/stage3d/scenes.ts` (outdoor/street scene build), `renderer.ts`
(light upload), `environment.ts` (neighbor lit-window model).
**Build:** for `isOutdoor` scenes after civil dusk: (1) **streetlight pools** — warm
sodium ellipse pools on the ground at deterministic intervals, head glow, faint
volumetric cone, on at civil dusk−10, off at civil dawn+15; (2) **porch lights** — on
at dusk, off between 22:30–00:30 (per-neighbor hash); (3) **lit windows on adjacent
buildings** — each window independently lit by a hash of (buildingId, hour, schedule):
most dark by 23:00, one or two burn late, ~all dark 2–5am except the night cohort
(read T4's cohort from the schedule if landed, else hash 6%); (4) **headlight sweep**
— every 40–90s (hash-timed), a cool-white sweep crossing the far edge of the street
scene with a matching ground pool; (5) fireflies for lowcountry summer nights (Jun–Aug,
gentle drifting points, subtle). Stay within the existing 8-light budget — prioritize
by camera distance.
**Accept:** a night street channel shows pools + ≥3 lit windows at 22:00, near-none at
3:30am; a headlight sweep occurs within 2min of watching; day street unchanged; no
light-count overflow warnings; 60fps.
**Don't:** add a new sky or rebuild terrain — lights only.

### EN6 🟢 P2 — Window light, both directions
**Why:** research point #3 — the warm/cool contrast is half-built: interiors warm at
night, but no daylight shafts *entering* rooms, and lit rooms don't glow *outward*.
**Files:** `src/geo/stage3d/shaders.ts` (window + floor), `scenes.ts` (volumetric
anchors), `renderer.ts`.
**Build:** (1) interior daylight shaft: a floor quad tilted by the sun's X position,
opacity ∝ `daylight` × window exposure, warm at low sun, cool-white at noon;
(2) moon shaft at night when the curtain is open/ajar, ∝ moon height, traveling
slowly with moon position across the night; (3) outward glow: for outdoor scenes,
adjacent lit windows (EN5) emit a warm corona on their facade — one additive sprite,
no volumetric cost.
**Accept:** a 30-min timelapse of one channel shows the daylight shaft shorten/cool
toward sunset; the moon shaft visibly shifts over a night; a closed curtain (EN2) kills
both shafts; an outdoor lit window shows a corona at night, none at day.

---

## Epic EW — Weather & sky depth

### EW1 🟡 P1 — Fog: coastal mornings, mountain valleys
**Why:** Charleston/Beaufort at 6am in humid air *is* fog; Asheville mornings are
valley mist. Fog is already a first-class uniform (`fogColor`, `fogDensity`) — it's
just never used as weather.
**Files:** `convex/geo/weather.ts` (derive a fog level from Open-Meteo humidity + dew
spread + hour — no new fetch), `scenes.ts` (`fogDensity` gain), `ambient.ts` (lowpass
on distant layers when foggy), `shaders.ts` (sky horizon wash).
**Build:** radiation fog model: `fog = f(humidity>90%, temp−dewpoint<1.5°C, hour in
[22:00–09:30], wind<6mph)`, stronger in coastal and mountain hubs, burn-off curve
peaking 1h after sunrise. Drive `fogDensity` ×(1+fog) and tint `fogColor` toward
sky-bottom gray; ambient.ts adds a gentle lowpass + −3dB on breeze/murmur gains.
**Accept:** a forced-fog fixture renders a milky street with short sightlines at 6am
coastal; burn-off completes by 9:30; a dry day is unaffected; ambient sounds audibly
muffled (A/B gain snapshot).
**Don't:** add fog meshes/particles — density + color only.

### EW2 🟡 P1 — Thunderstorm drama (light, sound, choreography)
**Why:** `storm.test.ts` proves storms exist server-side, but on screen a storm is
just rain. Real people love a thunderstorm on a comfort stream — flashes that relight
the room are the most-watchable environment event we can ship.
**Files:** `src/geo/environment.ts` (storm state + flash scheduler), `renderer.ts`
(one uniform), `ambient.ts` (thunder layer: filtered noise burst + rumble, delayed by
"distance"), `SimsStage.tsx` parity.
**Build:** when `condition` is thunderstorm: schedule flashes every 8–40s (seeded):
1–3 rapid frames of +0.8 exposure lift and a blue-white key shift, then 0.3–2.0s later
a thunder rumble in ambient (master gain bump, not a new audio file). Venue lights
flicker ±15% for the flash duration. Skip flashes in `lights_out` sleep rooms
**unless** the resident sleeps with the TV on — flash the window instead.
**Accept:** a watched storm channel flashes visibly and irregularly; thunder arrives
after the flash; sleeping dark rooms show only window flash; no audio autoplay without
the existing 🔊 gesture; jest on the flash scheduler's determinism.

### EW3 🟢 P2 — Snow in the mountains (Jan–Feb only)
**Why:** the "year" layer. Asheville/Greenville white mornings are a signature moment;
the coast just gets gray cold — that asymmetry is the Carolinas.
**Files:** `src/geo/environment.ts` (snow level from tempF + month + hub family),
`shaders.ts` (sky/ground tint), `scenes.ts` (ground tint + accumulation), `ambient.ts`
(snow quieting: −4dB outdoor, add wind whistle).
**Build:** when hub family is `mountain` AND month ∈ {Dec,Jan,Feb} AND tempF<32:
ground snow tint lerp (24h accumulation → melt over 2 days, seeded), flakes reuse the
rain particle path with slower fall + sway, cold daylight tint (bluer shadows).
Non-mountain hubs: no snow, just the gray-cold grade below 40°F.
**Accept:** forced fixture: Asheville in January shows snow ground + flakes,
Charleston on the same date does not; melt clears by temp>40; no new textures.

### EW4 🟢 P2 — Temperature behavior parity on stage3d
**Why:** story A6 added weather wardrobe to the 2.5D stage; stage3d humans ignore the
forecast.
**Files:** `src/geo/stage3d/characters.ts`, `humanMesh.ts` (coordinate — peer-edited),
`environment.ts`.
**Build:** breath vapor puffs (small fading sprites from the head) below 45°F
outdoors; sweat sheen tint above 88°F; garment color/sleeve shifts only (no new
meshes) — coat tint below 45°F. Mirror A6's thresholds exactly so both stages agree.
**Accept:** multi-cam in January vs July shows the difference on both stage types;
deterministic per resident; no mesh topology changes.

---

## Epic EH — Human texture (the details people actually like)

### EH1 🟢 P0 — The 3am truth pass (acceptance harness for this whole file)
**Why:** every story above claims "dark at night." This is the test that keeps the
claim honest, runnable by any agent in 5 minutes.
**Files:** new `scripts/env-audit.mjs` (node, samples the pure functions in
`environment.ts` with seeded schedules), jest for the pure parts.
**Build:** sample K channels × M minutes across one full night (21:00→06:00 town
time, every 45min, 40 channels incl. known sleepers, a bakery, a bar, a library,
outdoor street channels) and assert per sample: sleeping-room `roomLighting` =
lights_out with exception lights matching the hash rules; closed venues dark with
curtains closed; no outdoor crowd after civil dusk; ambient params (murmur 0,
crickets >0); streetlight/porch state consistent with the timer. Output JSON + a
markdown report with per-rule pass/fail. Add the pure-function assertions as
`environment.test.ts`.
**Accept:** `node scripts/env-audit.mjs` produces the report; all rules pass or the
report names exactly which story regressed; suite green.
**Don't:** hit production Convex — sample pure functions with seeded schedules.

### EH2 🟡 P1 — Night behavior garnish (the 3am details)
**Why:** the *exceptions* are what viewers remember. A dark room with a red LED clock
and phone-glow is more human than a perfectly dark room.
**Files:** `src/geo/stage3d/characters.ts` (props), `behavior.ts` (coordinate),
`environment.ts` (hash gates), `ambient.ts` (tiny sounds: fridge hum at 3am; mostly
silence).
**Build:** all gated by hash on `idx`, deterministic: (1) **alarm clock** red digit
glow (0.04) in dark bedrooms ~60% of homes; (2) **phone-in-bed glow** — cool white
soft glow during the `in_bed_reading→deep_sleep` window for ~15%; (3) **bathroom
light** at a hashed minute in [02:30–04:00] for the insomniac cohort when T4 lands,
else for 4% of sleepers: the hall path glows ~6 town minutes; (4) **fridge glow** at a
hashed 3am minute for ~8%: kitchen light pops on for 90 town seconds; (5) blue hour:
window edges lighten *before* `daylight` rises — applies to all homes.
**Accept:** an overnight timelapse of 20 sleeping channels shows: most fully dark,
~60% with a clock LED, occasional phone glow, one fridge pop; no event repeats within
a night; deterministic across reloads.
**Don't:** gate any of this on LLM output or add new LLM calls.

### EH3 🟢 P1 — Dawn rituals
**Why:** the inverse of the night ask — the town should *wake up* legibly. Legible
routine is the comfort (research §1).
**Files:** `src/geo/environment.ts`, `scenes.ts`, `ambient.ts`, `behavior.ts`
(coordinate).
**Build:** ordered dawn sequence anchored to computed sunrise (EN1): blue hour starts
sunrise−40min; birds ramp in `ambient.ts` from sunrise−20; bakery/cafe prep lights
(EN4) fire at open−60; residential curtains open within a hashed ±15min window after
each resident's wake time (EN2 state flip); coffee steam prop in kitchens for 20 town
minutes after wake; first porch lights go off as the sun clears the trees.
**Accept:** a 05:00–08:00 timelapse shows the full ordered sequence; each event occurs
within its window; nothing fires before blue hour; ambient birds fade in smoothly.

### EH4 🟢 P1 — Viewer-facing time of day
**Why:** the viewer needs the town's clock on the glass, and every shared image should
carry the scene's own light.
**Files:** the channel overlay component, `src/geo/socialMeta.ts`, `src/geo/ChannelGuide.tsx`.
**Build:** (1) a small mono caption near the channel name:
`8:42 PM · Beaufort · sunset 23 min ago` (or `· moonrise 1:10 am` at night) using the
EN1 solar cache — one line, no panel; (2) `socialMeta.ts` OG/card images tint with the
current town sky so a shared link at night shows a night scene; (3) ChannelGuide rows
get a subtle day/night dot so browsing at 2am shows which channels are lit.
**Accept:** the caption shows the correct computed sunset offset vs the solar table;
an OG image generated at 22:00 differs from one at noon; no mobile layout break.
**Don't:** add a settings toggle — informational, always on, tiny.

### EH5 🟢 P2 — Seasonal town dressing (2–3 props, not a theme park)
**Why:** the year is canon in the story bible ("what the year does"). A couple of
keyed props per month keeps the town moving through the calendar.
**Files:** `src/geo/environment.ts` (month → dressing table), `scenes.ts` props.
**Build:** deterministic month-keyed, max 2 props per scene: Dec–Jan string lights in
lowcountry oak canopies + a bakery counter wreath; Oct pumpkin on the bakery counter;
Jul 4 porch flags on a hashed 30% of homes (a week either side); Sep–Nov pumpkin
patch at the market; Mar azalea color band on outdoor ground (Charleston signature).
Nothing animates; only string lights glow after dusk.
**Accept:** fixture screenshots for Mar/Jun/Oct/Dec show the dressing; none present in
off-months; no perf change.

---

## Epic EC — Consistency & performance (do EC1/EC2 before deep EN-stories if contention)

### EC1 🟡 P0 — One environment truth module
**Why:** daylight is currently computed in at least four places (`SimsStage` twice,
renderer, scenes, ambient via params) and curtains/hours/shafts will multiply that.
Divergence is how a town ends up dark outside while its windows glow.
**Files:** new `src/geo/environment.ts` (single module), refactor callers; **no logic
changes beyond the move** in this story.
**Build:** export from one module: `computeSkyState` (re-export to keep old import
paths alive), `solarEvents(hub, date)`, `venueOpen(place, minute)`,
`curtainStateFor(resident, homePhase, minute)`, `roomLightingFor(...)`,
`streetLightState(minute)`, `neighborWindowLit(...)`, plus a memoized
`environmentSnapshot(hub, minute)` used by renderer, SimsStage, ambient wiring,
ChannelGuide, socialMeta. All pure, all seeded, all jest-covered.
**Accept:** grep shows no stage computes sky/darkness from local math anymore (all
import `environment.ts`); `SimsStage.tsx` calls the snapshot once per frame (fixes the
double call at ~206/~392); suite green; no visual diff at noon or midnight.

### EC2 🟢 P0 — Rebuild buckets that don't thrash
**Why:** EN2 (curtains), EN3 (lighting regime), EN4 (venue open/close) each change state
a few times per night. Naive wiring would rebuild static geometry on every boundary
crossing for every channel — 1,620 channels × several flips.
**Files:** `src/geo/stage3d/renderer.ts` (bucket at ~860), `environment.ts`.
**Build:** extend the rebuild regime key to
`(daylightBucket, curtainState, roomLighting, venueOpen, seasonBucket)` — with
hysteresis: light-state changes ride the existing dynamic point-light uniforms (no
rebuild); only curtain geometry and sign emissive rebuild. Cap rebuilds to ≤1 per
channel per town-minute; log a warning if the cap trips.
**Accept:** the EH1 audit reports rebuild counts; a 12h night produces ≤6 rebuilds per
sleeping channel; no frame-time regression at 60fps during the 17:30 dusk flip.

### EC3 🟢 P1 — Ambient audio gating & night mix
**Why:** ambient.ts reacts to day/night but not to *closed venues* or storms; a
closed grocery must not murmur, and thunder must arrive.
**Files:** `src/geo/ambient.ts` (+tests), wiring in `TvChannelView.tsx`.
**Build:** add params `isClosed`, `fogLevel 0..1`, `stormActive`, `lightningFlash`
(0..1 envelope set by EW2). Closed → murmur/hiss/clinks to 0 with a 2s fade; fog →
lowpass + −3dB distant layers; storm → thunder layer per EW2; night mix: crickets/breeze
audible but any venue-interior loop silent when `isAsleep`. Snapshot-test the
param→gain mapping.
**Accept:** jest on param mapping; manual A/B on a closed shop vs an open cafe; no
AudioContext before user gesture (existing rule).

---

## Suggested order

1. **EC1** (truth module) → **EN1** (seasonal sun) → **EC2** (buckets)
2. **EN2** (curtains) → **EN3** (lights off) — the user-visible core
3. **EH1** (audit harness) immediately after EN3, then **EN4**, **EN5**
4. **EW1/EW2** (fog, storms), then the EH-garnish stories in P order, then P2s

## Non-goals (out of scope)

- No new asset pipeline, no downloaded textures/audio — canvas/WebAudio/procedural only.
- No LLM calls for environment state — everything deterministic (hash/schedule/NOAA).
- No changes to resident *timelines* (T4 owns the night population) — environment
  reads schedules, never writes them.
- No LOD/instancing/perf-budget work (rendering backlog) beyond what a story states.
- No new camera work; character look/motion is F–I's territory.
