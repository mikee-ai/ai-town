# aitown.tv — Rendering Story Backlog (stage3d)

Lighting, weather, day/night, LODs, crowd & vehicle instancing, and performance
budgeting for the pure-WebGL2 3D stage (`src/geo/stage3d/`). Each story is
written so an AI agent can pick it up cold: verified ground truth, the exact
files/functions to touch, and how to verify (unit test + `?minute=` visual
override + `?perf=1` HUD).

Legend: 🟢 small (one session) · 🟡 medium · 🔴 large (plan sub-tasks first)
Priority: **P0** = do first · **P1** · **P2**

> Sibling backlogs:
> [`STORIES.md`](./STORIES.md) (Epics A–E: POV, minds, showbiz, social, director) ·
> [`CHARACTER_STORIES.md`](./CHARACTER_STORIES.md) (Epics F–I: mesh, physics, gait,
> quality gate — **I1 mesh cache and I3 `?minute=` override already shipped, stories
> here build on both**). Claim protocol and 60-minute timebox rules live in
> [`SUPER_PROMPT.md`](./SUPER_PROMPT.md); record completions in
> [`PROGRESS.md`](./PROGRESS.md). Ralph slate: `scripts/ralph/rendering-prd.json`.

**Reading order:** read §0 ground truth, then §1 defects, then Epic J
(performance budget) — it is the foundation every other story verifies against.
Epics K–O are independent of each other except where a story says otherwise.

---

## §0 Ground truth (verified on this checkout — do not re-derive)

- **Repo:** `/Users/mikee/ai-town`. Live site `https://aitown.tv/`. Deploy target:
  spark (`~/ai-town`), frontend bundle rsync + `npx convex deploy --env-file
  ~/.aitown-selfhost.env -y` on spark (spark's local tsc build env is broken —
  deploy `dist/` from the Mac). Do **not** restart production containers.
- **Renderer** (`src/geo/stage3d/renderer.ts`, `Stage3DRenderer.renderFrame`):
  pure WebGL2, zero 3D libraries. Pipeline per frame: (1) 1024² shadow depth map
  (PCF, ortho span 12.5 outdoor / 7.8 indoor), (2) HDR scene pass — sky dome
  (Rayleigh/Mie + FBM clouds + stars/sun/moon in `SKY_FS`), static venue mesh,
  dynamic scrolling street mesh, dynamic character mesh (PBR + PCF shadows),
  volumetric god rays, (3) SSAO + separable bloom, (4) ACES composite with
  vignette + dither. Meshes: `staticGpu`, `volGpu`, `scrollGpu`, `scrollVolGpu`
  (rebuilt only on `sceneKey` change) and `dynGpu` (characters, every frame via
  `uploadGpuMesh(..., true)` at ~L1166).
- **Sky & lighting model** (`scenes.ts`): `computeSkyState(minOfDay, isRaining,
  isOutdoor)` returns `{daylight, dusk, sunDir, skyTop/Bot, horizonTint, keyDir,
  keyColor, hemiSky, hemiGround, fogColor, exposure}`. Dawn band 330–465, dusk
  band 1020–1170, golden-hour gaussians at 405/1080, night key = moonlit
  directional, interior key = ceiling/window. `renderer` buckets daylight into
  `dayBucket = daylight<0.28?0 : daylight<0.62?1 : 2` and folds it into
  `sceneKey` (~L929) — **a bucket crossing rebuilds and re-uploads the whole
  static scene**.
- **Point lights:** `PointLight3D[]` built by scene builders (`addPendantLamp`,
  `addVolumetricCone` in scenes.ts); `u_lightCount` loops in `shaders.ts`
  (SCENE_FS ~L325 + two volumetric/SSAO loops). **No nearest-N selection** —
  every scene light is evaluated per fragment.
- **Characters** (`characters.ts`): `appendCharacter3D` / `appendSleeper3D` /
  `appendBedReader3D` emit an articulated human into the shared dynamic
  `MeshBuilder` (dynGpu = one `drawElements` for all actors). Face LOD
  near/far exists (`humanMesh.ts` `FACE_LOD_NEAR_M = 4.0`, story F2). **No
  whole-actor LOD, no per-actor frustum culling, no instancing.** Mesh cache
  (story I1, `meshCache.ts` + `meshCache.test.ts`) already keys per-character
  rebuilds — keep using it.
- **Physics & particles** (`physics.ts`, `StagePhysicsWorld`): PBD actor
  stepping (collisions, gait, Verlet secondary springs) + stateful particle
  integrator with `kind: 0 = dust/firefly, 1 = rain (gravity + wind drag +
  ground splashes), 2 = steam`. Particles drawn as gl.POINTS in `PARTICLE_FS`.
  **No snow, no lightning, no wetness, no vehicle physics.**
- **Weather inputs:** `StageFrameInput` carries `isRaining`, `tempF`,
  `windMph` (real `hubWeather` rows via Convex); wardrobe reacts to temp/rain
  (coats, rain hood, umbrellas). Story E3's storm director
  (`convex/geo/storm.ts`) triggers on WMO code ≥ 95 — rendering currently
  ignores it.
- **Crowd** (`behavior.ts`): `resolveSceneActors` returns star + incidental
  NPCs gated by `crowdAllowed` (outdoor scenes); crowd walks/pauses/chats.
  Crowds render at full character detail — same as the star.
- **Vehicles: none exist.** `grep` for car/traffic/vehicle over stage3d returns
  only the `work_cart` prop. Street scenes have no parked or moving cars.
- **Perf today:** fixed dpr up to 2.5 (`SimsStage.tsx` `Math.min(dpr, 2.5)`),
  fixed 1024 shadow map, all passes always on, no per-pass timing. `I1`'s
  `window.__stagePerf = {buildMs, uploadMs, drawMs, actors, rebuilds}` via
  `?perf=1` exists — extend it, don't replace it.
- **QA tooling you must use:** `?minute=<0-1439>` (+ optional `?day=`) renders
  any hour visually without touching the sim (I3); `?perf=1` shows perf HUD;
  jest suites `stage3d.test.ts` (sky rows at L719, scene/region tests) and
  `meshCache.test.ts` must stay green; `npx tsc --noEmit` gate.
- Line numbers drift as peers edit — **functions and names are the anchors**,
  verify each before editing.

## §1 Current defects (what the stories fix)

- **D-R1** — daylight bucket crossings (0.28 / 0.62) hitch the frame and pop
  the scene visually: static rebuild + reupload on a continuous quantity.
- **D-R2** — no actor LOD: every incidental crowd member renders with hands,
  face, hair ribbons and props at full vertex cost, even at 40 m.
- **D-R3** — no vehicles: Carolinas streets are empty of cars, day and night.
- **D-R4** — weather is rain-only: no snow, lightning, wind-angled rain, or
  wet ground, though `hubWeather` carries snow codes and the storm director
  already fires on severe weather.
- **D-R5** — night streets rely on the moon key light: no streetlight network,
  no window glow in neighbor buildings.
- **D-R6** — no frame budget: nobody knows how many ms each pass costs, and
  the renderer never adapts resolution or disables expensive passes.

---

## Epic J — Performance budgeting (do first; everything verifies against this)

### J1 🟢 P0 — Per-pass timing + budget HUD
**Why:** D-R6. Every later story changes GPU cost; without per-pass numbers
nobody can prove a story didn't cost frame rate.
**Files:** `src/geo/stage3d/renderer.ts` (`renderFrame` — wrap each pass), new
`src/geo/stage3d/budgets.ts`.
**Build:** time each pass (shadow, sky, scene, volumetric, particles, SSAO,
bloom, composite) with CPU `performance.now()` deltas around the GL calls; use
`EXT_disjoint_timer_query_webgl2` when available for GPU ms, fall back to CPU.
Merge into the existing `window.__stagePerf` (keep I1's keys, add
`passMs: {...}, drawCalls, verts, dpr, tier`). Add `budgets.ts` exporting one
`BUDGET` table (frame 16.7 ms; shadow ≤ 1.5; scene ≤ 6; volumetric ≤ 1.5;
particles ≤ 1; bloom ≤ 2; composite ≤ 1.5; drawCalls ≤ 24; crowd verts cap) —
the single file later stories tune against. Extend the `?perf=1` HUD to show
the per-pass table with the budget next to each number, red when exceeded.
**Accept:**
- [ ] `?perf=1` shows per-pass ms + budget + tier; numbers move with `?minute=`
      day/night and rain toggles.
- [ ] I1's existing `__stagePerf` consumers unaffected; jest still green.
- [ ] Typecheck passes; no allocations in the per-frame timing path (reuse a
      scratch object).

### J2 🟡 P0 — Adaptive resolution + quality tiers
**Why:** 2.5× dpr on a 4K panel renders 6.25M px × 4 HDR passes; a slow client
should scale resolution and drop passes instead of stuttering.
**Files:** `renderer.ts` (render loop + `resize`), `SimsStage.tsx` (pass
`dpr` through, don't cap), `budgets.ts`.
**Build:** three tiers, driven by a rolling p95 of J1's frame ms with
hysteresis (2 s over → downgrade, 8 s under with 20% headroom → upgrade, never
within 5 s of a downgrade): **T0 full** (dpr ≤ 2, SSAO on, volumetrics on,
shadow 1024, full particles), **T1 medium** (dpr ≤ 1.25, SSAO off, shadow
1024, particle cap ×0.5), **T2 low** (dpr ≤ 0.85 of CSS size, SSAO + SSAO blur
off, volumetrics off, shadow 512, particle cap ×0.25). Implement tier as a
`renderFrame` flag set checked at each pass; skip passes cleanly (no dangling
framebuffers). Overlay shows current tier in `?perf=1`.
**Accept:**
- [ ] Forcing `?perf=tier2` (dev override) visibly disables SSAO/volumetrics
      and still renders a correct scene (no black frame, no FB leaks).
- [ ] Sustained >17 ms frames auto-downgrade; upgrade recovers without
      oscillation (log tier changes to console).
- [ ] Jest: tier → pass-set mapping unit tested.
- [ ] Typecheck passes.

### J3 🟡 P0 — Kill the daylight-bucket rebuild pop (D-R1)
**Why:** `sceneKey` includes `dayBucket`, so crossing 0.28/0.62 daylight
rebuilds and re-uploads the entire static mesh mid-video — a hitch and a
visible pop on a continuous quantity.
**Files:** `renderer.ts` (`sceneKey` composition ~L929), `scenes.ts`
(`buildScene3D`, `computeSkyState`).
**Build:** remove `dayBucket` from `sceneKey`. Audit `buildScene3D` for any
geometry/emissive that actually depends on `daylight` and replace it with
night-invariant geometry + a `u_nightLamps` uniform ramp (lamps always built,
their light intensity scales with `1 - daylight`, clamped by a lamp-on curve).
Sky/hemi/key/exposure already come from `computeSkyState` per frame — make sure
nothing else in the static build reads `daylight`.
**Accept:**
- [ ] `?minute=400..430` (dawn ramp) and `?minute=1010..1040`: no rebuild
      (rebuilds counter from I1 stays 0), no visible pop; lamps ramp on.
- [ ] Night and day scenes unchanged in look vs. before (screenshot diff on
      one hub at 13:00 and 02:00).
- [ ] Jest green; typecheck passes.

### J4 🟢 P2 — Amortize the venue-change rebuild
**Why:** a channel change builds the new scene synchronously (`buildScene3D` +
`uploadGpuMesh` ×4) — one dropped frame at the worst moment (the tune-in).
**Files:** `renderer.ts` (`renderFrame` sceneKey branch), `budgets.ts`.
**Build:** when `sceneKey` changes, build into scratch `MeshBuilder`s and
upload into a second set of GPU meshes; swap pointers at the end of the same
frame (no mid-frame re-upload of the live meshes). Cap build work: if
`buildMs` would exceed J1's budget this frame, defer the swap one frame
(current scene stays). Scroll-mesh variants reuse the same path.
**Accept:**
- [ ] Tune-in frame budget never exceeded in `?perf=1` across 10 channel hops.
- [ ] No GPU memory growth over 20 hops (Chrome task manager).
- [ ] Typecheck passes.

---

## Epic K — Lighting

### K1 🟡 P0 — Streetlight network at night (D-R5)
**Why:** night street scenes are moon-lit only; Carolinas main streets have
lamp posts. Highest-visual-payoff lighting story.
**Files:** `scenes.ts` (street branch of `buildScene3D`, reuse
`addPendantLamp`/`addVolumetricCone`), `renderer.ts` (lamp uniform ramp — see
J3).
**Build:** in the street scene builder, add lamp posts every ~8 m along
`walkLaneZ` opposite side: pole (cylinder), head housing, warm 2200K light
(`PointLight3D`), and a downward volumetric cone. Lamp intensity =
`lampOn(daylight) * flicker(hash(idx))` where `lampOn` rises through dusk band
1020–1170 and dawn 330–465 (invert of J3's ramp). Cap added lights at 4 —
nearest to the camera win (pairs with K2). Storefront neon sign
(`signIsNeon`, `signAccent`) stays on all night; check it doesn't exceed the
light budget with lamps.
**Accept:**
- [ ] `?mode=tv&ch=<street>&minute=1230`: lit lamp cones on the street,
      warm pools on the sidewalk; `?minute=780`: lamps fully off, no stray
      point lights.
- [ ] `u_lightCount` never exceeds the budget (assert in test by building a
      street scene and counting).
- [ ] Jest green; typecheck passes.

### K2 🟢 P0 — Nearest-N point light selection
**Why:** the shaders loop `for (i; i < u_lightCount; i++)` over *all* scene
lights per fragment; interior venues with pendant rows waste most of the loop.
**Files:** `renderer.ts` (where `lCount`/lights are uploaded ~L1401),
`shaders.ts` no change.
**Build:** per frame, sort the scene's `PointLight3D[]` by squared distance to
the camera target (star resident position when in `close` mode), take the
first `MAX_LIGHTS` (add the constant to `budgets.ts`, start at 8), upload only
those. Tie-break: lights within 2 m of the main resident always win. Skip the
sort when `lights.length <= MAX_LIGHTS`.
**Accept:**
- [ ] Unit test: 12 lights, camera near light #11 → uploaded array contains
      #11 and excludes the 4 farthest.
- [ ] `?perf=1` scene pass ms drops measurably on a lamp-dense interior;
      visually indistinguishable (side-by-side `?minute` screenshots).
- [ ] Typecheck passes.

### K3 🟡 P1 — Neighbor-building window glow at night
**Why:** neighbor buildings (`realLoc.neighborBuildings` in street/park
scenes) are dark slabs at night — the town looks abandoned.
**Files:** `scenes.ts` (neighbor-building emit path), `renderer.ts` (window
uniform), `shaders.ts` (optional per-window mask).
**Build:** emit neighbor facades with a per-window emissive band driven by a
deterministic schedule: `lit = hash(windowIdx, hour) < p(hour)` where `p`
peaks ~0.5 at 20:00–23:00, drops to ~0.1 by 01:00 (a few night owls), small
dawn bump ~0.15 at 05:30 (early risers). Warm interior color variance per
window. No extra point lights — emissive only (bloom does the glow).
**Accept:**
- [ ] `?minute=1400` (≈23:20): mixed lit/dark windows, deterministic across
      reloads (same seed → same windows).
- [ ] `?minute=180` (03:00): ≤ 15% windows lit; `?minute=480`: day appearance
      unchanged.
- [ ] Unit test for the `p(hour)` schedule shape; typecheck passes.

### K4 🟡 P1 — Shadow quality tiers (ties into J2)
**Why:** one fixed 1024² map with ortho span 12.5 outdoors spreads resolution
thin; `close` camera doesn't need the wide span, tier drops shouldn't hard-
disable shadows.
**Files:** `renderer.ts` (shadow light-view setup ~L1013, shadow FB allocation),
`budgets.ts`.
**Build:** tier map: T0 1024, T1 1024, T2 512 (existing FBs re-created on tier
change, not every frame). Outdoor `orthoSpan` = fit to the bounding box of
active actors + 2 m padding (clamped 8–16), recomputed only when it changes by
> 20% to avoid shimmer. PCF radius: 1.5 texels T0/T1, 2.5 T2. `close` camera
mode may shrink the span for extra res.
**Accept:**
- [ ] `?perf=tier2` shows 512² shadows without artifacts; tier toggling in
      `?perf=1` doesn't leak FBs (GPU memory flat over 10 toggles).
- [ ] Street scene at `?minute=830` (high sun) has visibly crisper shadows
      with the fit-to-actors span vs. the fixed 12.5.
- [ ] Typecheck passes.

---

## Epic L — Day/night cycle

### L1 🟢 P0 — Moon phase + star density
**Why:** `computeSkyState` has no moon phase; the moon key light and sky moon
are the same every night, and stars don't dim with clouds/rain.
**Files:** `scenes.ts` (`computeSkyState`, add `moonPhase`, `moonBrightness`,
`starAlpha` to `SkyState`), `renderer.ts` (pass to `SKY_FS`), `shaders.ts`
(SKY moon draw + star term).
**Build:** `moonPhase` from the real town day: `((dayOf(now) + phaseEpoch) % 29.5)/29.5`
→ 8-phase cycle; moon brightness 0.25–1.0 and moon disc scale vary with phase
(new ≈ absent). `starAlpha = (1 - clouds) * (1 - isRaining*0.8)` where clouds
come from the existing FBM uniform. Night `keyColor` scales with
`moonBrightness` so a new-moon night is genuinely darker.
**Accept:**
- [ ] Jest: extend the L719 sky rows — new moon night keyColor < full moon
      night keyColor; `starAlpha` ≤ 0.2 when `isRaining`.
- [ ] Visual: `?day=` across several days at `minute=180` shows a cycling
      moon and varying star field; no NaN/div-by-zero at phase boundaries.
- [ ] Typecheck passes.

### L2 🟡 P1 — Interior night regime polish (bedside / lights_out)
**Why:** `roomLighting` already switches to `bedside`/`lights_out` late, but
verify-and-finish: the 01:00–05:00 interior should read as "one lamp on", not
"room fully lit with a small cone".
**Files:** `renderer.ts` (roomLighting → uniform path), `scenes.ts`
(bedside lamp cone intensity), `characters.ts` if emissive props (phone glow)
need a hook.
**Build:** in `lights_out`: drop hemi to ~0.35×, key to bedside lamp only
(warm point light at `sleepSpot`), add a faint cool window-moon spill, keep
exposure raised slightly (J budget: no new passes). TV-style flicker: subtle
blue emissive plane from the living-room TV direction at 22:00–01:00 with
hash-driven flicker.
**Accept:**
- [ ] `?minute=180` interior: bedside lamp pool + dark room corners; hemi/key
      multipliers asserted in a unit test.
- [ ] `?minute=1230` interior unchanged in look.
- [ ] Typecheck passes.

### L3 🟢 P1 — Sky continuity regression test (guards D-R1 forever)
**Why:** J3 removes the bucket pop; a test must keep it out.
**Files:** `src/geo/stage3d/stage3d.test.ts` (new describe block).
**Build:** sweep `computeSkyState` minute-by-minute across 0–1440 and assert:
(1) `exposure` changes ≤ 2% between adjacent minutes; (2) `keyColor`/`skyTop`
L2 distance between adjacent minutes ≤ 0.012 (no discontinuity at the old
0.28/0.62 boundaries — assert specifically at those minutes); (3) `sunDir`
continuous through sunrise/sunset (no teleport at the 350/1140 clamps).
**Accept:**
- [ ] Test fails if anyone reintroduces a bucket discontinuity (prove by
      temporarily reverting J3's key change — then restore).
- [ ] `npm test -- src/geo/stage3d/stage3d.test.ts` green.

### L4 🟢 P2 — Seasonal sun (latitude-correct days)
**Why:** the sun arc is a fixed bell; Asheville (35.6°N) and Charleston
(32.8°N) should have different day lengths and sun altitudes, and summer vs.
winter noon should differ.
**Files:** `scenes.ts` (`computeSkyState` — extend signature with optional
`{month, latDeg}`; hub lat comes from `realworld.ts` hub meta / existing
`RealHubMeta.lat`), call sites in `renderer.ts` + any tests.
**Build:** solar elevation/azimuth from a simple declination formula (no
library): `decl = 23.44° * sin(2π(dayOfYear-81)/365)`, day length via
`cos(hourAngle) = -tan(lat)·tan(decl)` driving the dawn/dusk band edges; keep
the existing bands as the fallback when month is unknown.
**Accept:**
- [ ] Jest: Asheville June noon sun elevation > December noon by the expected
      ~22°; Charleston June dawn band starts earlier than Asheville's.
- [ ] Without month data, behaviour identical to today (default args).
- [ ] Typecheck passes.

---

## Epic M — Weather

### M1 🟡 P0 — Snow (particles + ground accumulation)
**Why:** D-R4. Mountain hubs (Asheville, Greenville, Spartanburg — already
`MOUNTAIN_HUBS` in scenes.ts) get real snow in Carolinas winters.
**Files:** `physics.ts` (particle `kind: 3 = snow`), `renderer.ts`
(`StageFrameInput.isSnowing`, particle spawn + uniform), `shaders.ts`
(`u_snowAccum` ground tint), `characters.ts` (reuse `isRaining` plumbing for
`isSnowing` wardrobe branch — hood/scarf).
**Build:** snow spawn rate ×0.6 of rain; fall speed 0.9–1.6 m/s with
per-flake sway (`sin(t·ω + seed)`), ground splash replaced by accumulation:
`u_snowAccum` ramps toward 0.5 during snow at ~0.01/min, decays ~0.02/min
otherwise. In `SCENE_FS`, mix ground color toward white by `u_snowAccum ×
horizontalMask` (plazas/road edges whiten; avoid whitening moving crowd).
Roofs whiten at ×1.5 accum.
**Accept:**
- [ ] `isSnowing` derived: `tempF <= 1 && code in {71,73,75,77,85,86}` — unit
      test the predicate.
- [ ] Visual at a mountain hub with forced snow: drifting flakes, whitening
      ground over minutes, no snow indoors.
- [ ] Particle budget respected by J2 tier caps; jest green; typecheck passes.

### M2 🟡 P1 — Lightning (storm flash, deterministic)
**Why:** the storm director (E3) already fires townEvents on code ≥ 95, but
the sky never flashes — TV shows weather, weather should be visible.
**Files:** `renderer.ts` (flash scheduler + `u_flash` uniform), `shaders.ts`
(`COMPOSITE_FS` exposure add + `SKY_FS` bolt glow optional), `budgets.ts`.
**Build:** when `isRaining && weatherCode >= 95` (thread the code through
`StageFrameInput`), schedule flashes from a seeded PRNG per storm: 1 flash
every 18–45 s, each = 2-frame double-strike (bright, brief decay) + one
directional key-intensity spike (shadow direction visibly flips for ~100 ms).
`u_flash` added to composite exposure (clamped ≤ +0.9) so tone mapping stays
sane. Deterministic: `?minute` override pins the schedule (seed = storm
segment) so verification is repeatable.
**Accept:**
- [ ] Unit test: seeded scheduler produces flashes at deterministic minutes;
      no flash when code < 95.
- [ ] Visual: `?minute` into a storm segment shows ≥ 1 flash in 45 s on
      screen-record; exposure never blows out (ACES clamp holds).
- [ ] Typecheck passes.

### M3 🟢 P1 — Wind-angled rain streaks
**Why:** rain falls straight down regardless of `windMph` which is already in
the input; a 30 mph gust should shear the shower.
**Files:** `physics.ts` (rain velocity from wind), `shaders.ts` (`PARTICLE_FS`
streak stretch along velocity), `renderer.ts` (pass wind vector).
**Build:** rain horizontal velocity = `windVec × (0.35 + gustNoise)` with
`gustNoise = 0.25·sin(t/3.1 + seed) + 0.15·sin(t/7.7)`; particles render as
screen-space streaks stretched along their projected velocity (point sprites
→ quad via gl.POINTS size + existing FS path). Splashes land downwind.
**Accept:**
- [ ] `windMph=5` vs `windMph=30` side-by-side screenshots show visibly
      steeper vs slanted rain; splash offsets follow wind.
- [ ] Jest: gust function bounds asserted (0.35–0.75 multiplier); typecheck
      passes.

### M4 🟡 P2 — Wet ground after rain
**Why:** rain ends and the street is instantly dry; pavement should stay wet
for minutes and reflect the sky.
**Files:** `renderer.ts` (`u_wetness` ramp/decay), `shaders.ts` (`SCENE_FS`
ground branch), `scenes.ts` (expose a `wetMask` region per scene — road/sidewalk
bands near `walkLaneZ`).
**Build:** `u_wetness → 1` at 0.08/min while raining, decays 0.04/min after;
effect = darker albedo (×0.55), specular boost (roughness → 0.12), and a
fresnel-weighted sky-color sheen inside `wetMask` (cheap mirror: sample
`skyBot/horizonTint`, not a reflection pass). Puddle discs: 2–4 deterministic
ellipses per street scene, sheen weighted strongest there.
**Accept:**
- [ ] Rain on → street darkens and shines within ~1 min of screen time; 5 min
      after rain stops it's dry again.
- [ ] Dry-scene appearance byte-identical at `u_wetness=0` (no branch cost);
      jest for the ramp/decay rates; typecheck passes.

---

## Epic N — LODs & culling

### N1 🟡 P0 — Actor LOD tiers (D-R2)
**Why:** every incidental crowd member costs the same vertices as the star
resident — hands, face, ribbon hair, props — even 40 m from camera.
**Files:** `characters.ts` (`appendCharacter3D` gets `lod: 0|1|2`), `renderer.ts`
(compute + pass), `humanMesh.ts` (respect LOD in face/hair emission).
**Build:** per actor per frame, `d = |actorPos - camPos|` and projected screen
height (reuse `projectPoint3D`): **LOD0** (main, or any actor with screen
height ≥ 220 px) — full current detail. **LOD1** (≥ 60 px) — drop hands, face
features, props/cup, reduce hair to cap silhouette, segment counts ×0.6.
**LOD2** (< 60 px or incidental beyond 8) — torso+head+legs silhouette only,
no Verlet springs, no faceSlot. Mesh cache key (I1) gains `lod` — cache size
stays bounded (3 lods × existing keys). Never LOD the star.
**Accept:**
- [ ] Jest: emitted vertex count LOD0 > LOD1 > LOD2 for the same DNA row;
      LOD2 emits zero hand/face groups.
- [ ] `?minute` walk-in test: no visible pop on the star; distant crowd
      visibly simpler in wireframe (`?perf=1` verts counter drops ≥ 60% with
      6 incidental actors).
- [ ] Typecheck passes; meshCache.test.ts extended for lod keys, green.

### N2 🟢 P0 — Dynamic actor frustum + micro culling
**Why:** all actors are appended and drawn every frame even behind the camera
or 2 px tall.
**Files:** `renderer.ts` (actor loop in `renderFrame`), reuses
`projectPoint3D`.
**Build:** compute each actor's camera-space position + projected screen
height before `appendCharacter3D`; skip (append nothing, no pick box) when
outside the frustum (with 12 m margin) or screen height < 6 px — unless the
actor `isMain`. Physics stepping stays (positions must not desync when they
re-enter view).
**Accept:**
- [ ] Orbit the camera so 3 NPCs are behind: `?perf=1` actor/rebuild counters
      drop; turning back re-renders them at the right positions (no snap).
- [ ] Unit test with a synthetic viewProj; jest green; typecheck passes.

### N3 🟢 P1 — Static mesh chunk culling
**Why:** the static venue is one `drawElements` over the whole scene; street
scenes draw buildings 90 m away that contribute < 1% of pixels.
**Files:** `geometry.ts` (`MeshBuilder` gains chunked emission with per-chunk
AABB), `renderer.ts` (per-chunk draw + frustum test), `shaders.ts` unchanged.
**Build:** split static emission into chunks of ~2k tris with AABBs computed
at build; store `[(aabb, indexOffset, count)]`; per frame, frustum-test each
chunk and draw visible ones (batch contiguous visible chunks into one call
when adjacent). Same for `scrollMesh`. Fallback: single-draw path when chunks
== 1 (interiors).
**Accept:**
- [ ] `?perf=1` drawCalls/verts drop on street scenes; interiors unchanged
      (single draw).
- [ ] No visual regression: screenshot diff of a full street orbit before/
      after identical to tolerance; AABB unit tests (chunk fully outside
      frustum → not drawn).
- [ ] Typecheck passes.

### N4 🟢 P2 — Smooth LOD transitions
**Why:** N1 introduces tier switches; hard swaps read as pops on camera moves.
**Files:** `shaders.ts` (`SCENE_VS/FS` distance dither), `renderer.ts` (band
uniforms).
**Build:** 3 m crossfade band around each LOD threshold using screen-door
dither (alpha discard by hash) between LOD1/LOD2 silhouette passes; LOD0→LOD1
switches happen at detail-level granularity (features fade by screen height,
not binary).
**Accept:**
- [ ] Camera dolly through a crowd at `?minute=830`: no single-frame pop
      (screen-record review); no z-fighting artifacts in the dither band.
- [ ] Typecheck passes.

---

## Epic O — Crowd & vehicle instancing

### O1 🟡 P0 — Crowd budget + tiered crowd
**Why:** crowd size is binary (`crowdAllowed`), and every crowd member renders
at full detail; there's no ceiling tied to the perf budget.
**Files:** `behavior.ts` (`resolveSceneActors` — accept `crowdBudget`),
`renderer.ts` (tier → budget), `budgets.ts`, `crowd.test.ts` /
`stage3d.test.ts`.
**Build:** `crowdBudget = {T0: 6, T1: 4, T2: 2}` (from J2 tier). Crowd members
spawn with `lod ≥ 1` always (N1), incidental actors beyond the budget simply
don't spawn (deterministic pick by `hash(idx)` so the same NPCs return).
Main star never counts against the budget.
**Accept:**
- [ ] Unit test: tier 2 scene resolves ≤ 2 incidental actors, deterministic
      across calls with the same seed.
- [ ] `?perf=1` shows crowd verts within `BUDGET` on all tiers; typecheck
      passes.

### O2 🔴 P1 — GPU instancing for the LOD2 crowd
**Why:** even silhouettes are per-member vertex data in `dynGpu`; with
instancing, N crowd members cost one prototype + N instance matrices.
**Files:** new `src/geo/stage3d/instancer.ts`, `renderer.ts` (second draw path
in scene pass + shadow pass), `shaders.ts` (`SCENE_VS` gains
`a_iModel`/`a_iColor` via `gl.vertexAttribDivisor`), `geometry.ts` (build the
LOD2 prototype once).
**Build:** build one LOD2 silhouette prototype per body-type bucket (reuse
N1's LOD2 emission, 3 variants); per frame, write a small instance buffer
(mat4 TRS + color seed + walk-phase) for crowd members at LOD2; draw with
`drawElementsInstanced`. Crowd members animated only by yaw/position/walk
lean — acceptable at LOD2 distance. Merge with the dyn pass draw order (same
program, one extra bind).
**Accept:**
- [ ] With 8 LOD2 crowd members, `?perf=1` dyn verts drop to prototype-only
      and `drawCalls` +2 max; instance buffer ≤ 64 instances cap.
- [ ] Shadow pass renders instanced crowd correctly (no missing shadows /
      no double shadows).
- [ ] Unit test for instance buffer packing; jest green; typecheck passes.

### O3 🔴 P1 — Vehicles & traffic on street scenes (D-R3)
**Why:** Carolinas main streets have zero cars — the single biggest scene
credibility gap. Plan sub-tasks before starting.
**Files:** `geometry.ts` (`appendCar3D` — body, cabin glass, 4 wheels, tail/
head lights), `scenes.ts` (street branch: parked cars along the curb,
deterministic from `sceneKey` seed; moving-vehicle lane definition), new
`src/geo/stage3d/traffic.ts` (loop paths + speed), `physics.ts`
(`BoxCollider2D` per car body — walkers must yield), `renderer.ts` (draw +
night headlights), `behavior.ts` (crowd avoids the road lane).
**Build:** parked cars: 2–4 per street scene at curb positions off the walk
lane, hash-picked color/variant. Moving cars: 1–2 per scene on the road lane,
straight loop with wrap, ~4–7 m/s, ease in/out at loop ends (no teleport).
Headlights: 2 emissive quads + (night only) 2 `PointLight3D` + a forward
volumetric cone reusing `addVolumetricCone`; taillight emissive always.
Brake-light brighten on deceleration. Cars count against the K2 light budget.
Rain: headlight beams visible (god-ray path already handles cones).
**Accept:**
- [ ] Street scene at `?minute=830`: parked cars visible, one car completes a
      loop without clipping a walker (physics test: no actor inside a car
      AABB after 60 simulated seconds).
- [ ] `?minute=1230`: headlights + cones on, light budget respected; moving
      car casts shadows.
- [ ] Jest: traffic loop math (wrap, speed, ease) unit tested; typecheck
      passes; `?perf=1` frame stays in budget with 4 cars + 6 crowd.

### O4 🟢 P2 — Vehicle variety & weather behaviour
**Why:** one car shape repeated reads as a PS1 asset; weather should change
how cars look, not just people.
**Files:** `traffic.ts`, `geometry.ts` (`appendCar3D` variants), `realworld.ts`
(brand palette hook), renderer uniforms.
**Build:** variants by hash: sedan / pickup / van / delivery box truck
(taller, wider). Delivery vans take `bp.brand` palette when a real blueprint
is present (`venueCloner` data) — branded vans parked near their venue.
Rain: headlights always on, wiper arc suggestion on windshield glass (skip —
emissive sweep too complex; just wet sheen from M4 on car paint), slower
moving-car speed ×0.8. Snow (M1): cars get a `u_snowAccum` roof whitening
like ground.
**Accept:**
- [ ] One scene with all four variants distinguishable at `close` camera;
      delivery van near a real venue carries that venue's brand hex.
- [ ] Rain/snow modes change car appearance; typecheck passes.

---

## Claim protocol (same rules as the character backlog)

1. Read this file fully + `SUPER_PROMPT.md`. Claim by adding a `CLAIMED
   agent-<id> <date>` note to the story's entry in `scripts/ralph/rendering-prd.json`
   (matching `id` like `RS-101`) and a line in `PROGRESS.md` — 60-minute
   timebox, revert-and-TIMEOUT beats a false pass, never set `passes: true` on
   a red gate.
2. Verify visually with `?minute=` (any hour, no sim impact), `?perf=1`, and
   jest; deploy per §0 only after gates are green. Record in `PROGRESS.md`.
3. Conflicts: J2 tier constants and `budgets.ts` are shared — one owner at a
   time. K–O stories read `budgets.ts` but own it only when their story adds
   a constant.
