# aitown.tv — World Streaming Backlog

Story backlog for **AI Town · Carolinas** (`https://aitown.tv/`), scoped to the
*world itself as a continuous place*: the city loads and unloads in chunks as you
move, with **no loading screens**. This is the single hardest technical foundation in
the project, because the renderer today is a per-view diorama engine (`buildScene3D`
builds one room/street from scratch per scene change). Every story below moves the
renderer from "one scene at a time" toward "a persistent streamed city".

Written so an agent can pick up one story cold, without reading the whole repo.

**Sibling backlogs (do not duplicate — check them first):**
`CHARACTER_STORIES.md` (Epics F–I, people on screen) · `STORIES.md` (Epics A–E,
lives/showbiz) · `RENDERING_STORIES.md` (lighting/weather/material LOD/instancing/perf
budgeting) · `PHYSICS_STORIES.md` (vehicles/ragdolls/destruction) ·
`CONTENT_STORIES.md` + `ENVIRONMENT_STORIES.md` (map design, missions, narrative,
time-of-day world state). Streaming claims material LOD *of chunk content* and the
chunk-driven culling layer; the Rendering backlog owns lighting/material quality, the
Content backlog owns what the city contains, this backlog owns how it loads and
stays live.

Legend: 🟢 one session · 🟡 1–2 sessions · 🔴 plan sub-tasks first
Priority: **P0** first · **P1** · **P2**
Claim prefix for `PROGRESS.md`: **`W-<story>`** so streaming claims never collide
with the character slate's claims (they use bare story IDs like `I3`).

---

## 0. Ground truth (read before coding)

- **Renderer is WebGL2, single static scene.** `src/geo/SimsStage.tsx` mounts
  `Stage3DRenderer` (`src/geo/stage3d/renderer.ts`, ~2,000 lines). `renderFrame()`
  (~line 921) computes a `sceneKey`
  (`kind|hubSlug|residentIdx%3|dayBucket|rain|realKey`); on change it calls
  `physics.resetScene()`, `clearActorCache()`, `buildScene3D(...)`, and uploads the
  **entire** static mesh into exactly four `GpuMesh` slots: `staticGpu`, `volGpu`,
  `scrollGpu`, `scrollVolGpu`. There is no list of scene meshes — a multi-chunk world
  needs a chunk registry, which is story **S10**.
- **One diorama per channel.** Every view (TV channel, map) renders ONE venue
  interior (`venueCloner.ts` from a `VenueBlueprint`) or ONE street slice. Camera is
  an orbit rig with clamped azimuth/elevation/distance (`CameraMode =
  'cinema'|'diorama'|'close'`, `setCameraMode` ~line 880), critically damped toward
  `targetAz/El/Dist`. There is no free movement through the city yet; movement is a
  *camera parameter*, not a world position.
- **Street tiles are procedural and camera-locked, not world-persistent.** In
  `renderFrame` (~line 1266) street geometry snaps to
  `Math.round(target[0]/(sc.scrollTileWidth ?? 18.0))` cells — the tile content is
  derived from camera X each frame and never persists. A world where a viewer walks
  200 m and returns to the same corner must see the same corner; that invariant
  starts in story **S4**.
- **`buildScene3D(opts)`** (`scenes.ts` ~line 1119): `{ kind, hubSlug, residentIdx,
  daylight, isRaining, realLoc? }` → `BuiltScene3D` with `staticMesh`,
  `volumetricMesh`, `scrollMesh?`, `scrollTileWidth`, `stations: SceneStation[]`,
  `colliders: BoxCollider2D[]`, `surfaces` (G1 walkable rug/bed/counter tops),
  `roomBounds`, `mainPos/mainYaw`, `npcSlots`, lights, emitters, `defaultCam`.
  Interiors delegate to `venueCloner.buildClonedVenueInterior3D` when
  `realLoc.blueprint` exists; `resolveRealLocation()` (`realworld.ts` ~line 257)
  resolves hub + place + blueprint from the manifests.
- **World data already exists (frontend-only).** `data/geo/hubs.json` (15 Carolinas
  towns with street name lists), `data/geo/neighborhoods.json` (hoods with lat/lng),
  `data/geo/venues/*` (harvested places), `public/realview/blueprints.json` +
  `public/realview/manifest.json` (per-venue interior specs), `public/realview/img`
  and `/rgbd` (real photo + depth textures). Nothing else is fetched from Convex for
  the scene itself — a streamed city can stay **frontend-only** for its geometry.
- **Actors are per-scene.** `resolveSceneActors()` (`behavior.ts`) decides x/y/z/yaw/
  pose/seat for the 1–12 actors in the current scene only; `StagePhysicsWorld`
  (`physics.ts`, fixed 60 Hz step, capacity 420) steers against that scene's
  `colliders`/`roomBounds`/`surfaces`. Cross-chunk actors (story S15/S16) must not
  regress the existing G1 walkable-surface rules (highest surface under the feet) or
  the G2 capsule-vs-AABB rules.
- **Dynamic mesh is rebuilt every frame.** `dynBuilder` (`renderer.ts` ~line 288) is
  filled fresh each frame and uploaded with `uploadGpuMesh(..., true)` (~line 1263).
  US-002/I1 in the character slate introduces a per-actor mesh cache
  (`meshCache.ts`) + `window.__stagePerf` counters — streaming stories must build on
  that, not around it.
- **Real-world textures** (photos/RGBD, signboards) go through a GPU texture cache
  (`renderer.ts` ~line 332) with async fetch from same-origin `/realview/*`. Texture
  memory is the first thing that blows up when chunk count grows; eviction is
  story **S9**.
- **Units:** metres, Y up, origin at an actor's feet. Indoor floor y = 0; outdoor
  ground = `mainPos.y`.
- **Tests:** `npx tsc --noEmit` is mandatory on every story.
  `npm test -- src/geo/stage3d/stage3d.test.ts` (jest, ESM, ~1,156 lines of
  geometry invariants — do not break them). New streaming math must be pure and
  jest-tested (story S3).
- **No browser-automation suite exists.** Live checks are manual on the site, plus
  `?perf=1` (added by the character slate's I1/US-002). Story S1/S2 add the
  streaming-side QA harnesses; they are the acceptance instrument for every other
  story in this file.
- **Deploy:** frontend-only per `STORIES.md` runbook — `rsync src/geo/` → spark,
  `npm run build`, restart `aitown-web.service`. No Convex deploy needed for any
  story in this file unless it says so.
- **⚠️ Concurrent work:** the character slate (Epics F–I) is actively editing
  `renderer.ts`, `scenes.ts`, `humanMesh.ts`, `physics.ts`. Before any streaming
  edit, read the last 80 lines of `agent-stories/PROGRESS.md`, claim your story
  there with the `W-` prefix, and rebase your mental model on the current file —
  line numbers below are anchors as of 2026-11-26 and will drift.

---

## Epic W0 — Instrumentation & QA gate (do these FIRST)

No streaming story can be verified without a way to *see* the streaming happening.
W0 stories are small, low-risk, and unblock everything else.

### S1 🟢 P0 — Streaming HUD: chunk counter, memory, hitch meter
**Why:** every later story's acceptance criteria are numeric ("≤ 2 hitches/min,
≤ 180 MB GPU"); today there is no instrument to read them from.
**Files:** `src/geo/stage3d/renderer.ts` (extend the existing `perf` record +
`?perf=1` overlay path), `src/geo/SimsStage.tsx` (prop plumbing only if needed).
**Build:** alongside `window.__stagePerf` from I1, expose
`window.__stageStream = { chunks: { loaded, building, pending, evicted },
buildMs: { p50, p95, max }, uploadMs, gpuBytes: { static, vol, textures },
hitches: [{ t, ms }], sceneRebuilds }`. A hitch = any frame > 50 ms; ring-buffer
the last 120 s. Render a compact overlay with `?perf=1` (or `?stream=1`): chunk
count, GPU MB, worst frame in last 60 s, rebuild count. All pure aggregation, zero
render-loop changes beyond counters.
**Accept:**
- [ ] `?perf=1` shows chunk/GPU/hitch numbers while watching any channel.
- [ ] Counters stay correct across ≥ 20 scene changes (no leak, no NaN).
- [ ] `npx tsc --noEmit` passes; jest suite still green.
- [ ] Verify in browser on 3 channels with `?perf=1`.

### S2 🟡 P0 — Autopilot roam harness + deterministic hitch recorder
**Why:** streaming defects only appear while *moving* through the world; a human
can't reproduce a 3-frame stutter reliably, and nightly agents need a scriptable
run.
**Files:** `src/geo/stage3d/renderer.ts` or a new `src/geo/stage3d/streamTest.ts`;
URL parsing next to the existing `?minute=` override (character slate US-001).
**Build:** `?roam=1&path=<name>` drives the camera along a scripted path
(at least 3: `straight-block` 300 m of street, `cross-town` through 6 venues,
`revisit` out-and-back to the same storefront). At constant speed (e.g. 3 m/s),
record per-frame time and hitch events to `window.__stageStream.log`, plus a
console table summary on `?roamreport=1`. Deterministic: same path, same seed, same
`minute` override ⇒ same chunk sequence (assert ordering, not frame counts).
**Accept:**
- [ ] `?roam=1&path=cross-town` walks ≥ 6 distinct scene kinds without any loading
      screen or blank frame > 250 ms.
- [ ] Path is deterministic across two runs (identical chunk visit order).
- [ ] Report prints: total distance, chunk loads/unloads, hitch count + worst frame.
- [ ] `npx tsc --noEmit` passes.
- [ ] Verify in browser with `?perf=1&roam=1`.

### S3 🟢 P0 — Jest baselines for pure streaming math
**Why:** chunk indexing, eviction, and LOD-tier selection are the parts that must
never be debugged in a browser. Force them into pure functions now and they stay
testable forever.
**Files:** new `src/geo/stage3d/streaming/chunkKey.ts` (+ `chunkKey.test.ts`).
**Build:** implement, as pure functions with no GL/DOM access: `chunkKey(x, z,
tier)` (integer world-space, e.g. 48 m tiles), `ringOfChunks(camX, camZ, radii)`
(chebyshev ring sets: preload ahead / keep / evict), `evictionOrder(lruState,
keepSet)` (deterministic LRU that respects keep-chunks), `lodTierFor(distance,
tier)` returning `'full' | 'mid' | 'far' | 'impostor'`. Jest covers: ring shape at
chunk borders, LRU with hysteresis (a chunk that leaves the keep set is evicted
oldest-first, never while in keep set), determinism (same inputs, same output,
1,000 iterations).
**Accept:**
- [x] New test file passes: `npm test -- src/geo/stage3d/chunkKey.test.ts`. (11/11 green, W-S3 describe.)
- [ ] Full suite `npm test -- src/geo/stage3d/stage3d.test.ts` unbroken. — 58/63 at commit; 5 red are in-flight H4/F4 street-walking tests owned by peers (chunkKey imports nothing and is imported by nothing). Not ticked because the full file was never observed 63/63.
- [x] Functions are imported by nothing else yet (harmless to land first).
- [x] `npx tsc --noEmit` passes.

---

## Epic W1 — World model: persistent coordinates & chunk manifest

### S4 🔴 P0 — Persistent world space: every venue gets fixed world coordinates
**Why:** the deepest prerequisite. Today venue geometry is built at origin in
relative coordinates, so two visits to the same place are unrelated. A streamed
city needs one world where Ballantyne is always 1.4 km east of Charlotte and the
same café is always at the same tile.
**Files:** new `src/geo/stage3d/streaming/worldSpace.ts`; reads `data/geo/
neighborhoods.json` (hood lat/lng) and `data/geo/hubs.json`; consumed later by
S5/S10.
**Build:** define a single world grid: metres, Y up, one origin per hub placed via
equirectangular projection of hood lat/lng into local metres (fix, in code, the
meters-per-degree constants and the hub anchor). Every `ResolvedRealLocation`
(venue) and every hood gets `worldX, worldZ` deterministic from the data — no
random jitter at resolve time. Export `worldPosForPlace(hubSlug, placeId)`,
`worldPosForHood(...)`, and a per-hub boundary box. Keep existing per-scene local
coordinates untouched (S10 translates at draw time); this story only *creates the
persistent index* and a jest test proving idempotency and relative layout (e.g.
Charleston venues don't overlap Asheville's).
**Accept:**
- [ ] Jest: all venues resolve to stable coords across 2 calls + fresh module
      (determinism), no two venues within the same hub overlap tile centres.
- [ ] Jest: every hood in `neighborhoods.json` maps to a distinct integer tile.
- [ ] Documented unit: 1 world unit = 1 m; projection constants written in the file.
- [ ] `npx tsc --noEmit` passes.

### S5 🔴 P0 — Chunk manifest: city content assigned to tiles
**Why:** the loader needs to know *what is in* each chunk without building it.
**Files:** new `src/geo/stage3d/streaming/manifest.ts` (+ `manifest.test.ts`);
feeds from S4's world space + `public/realview/blueprints.json` via
`getVenueBlueprintsSync()`.
**Build:** `buildCityManifest(hubSlug): CityManifest` — for the chosen hub, emit
one `ChunkContent` per occupied tile: tile key, bounds, list of `VenuePlacement`
(place id, kind, blueprint key, footprint centre, yaw, seed), plus street spine
segments (interpolated from hub street names laid on a simple grid in tile order —
deterministic, documented layout: streets run N/S at every 24 m and E/W at every
24 m in alternating bands) and prop pools (trees, hydrants, signs) keyed by seed.
Interiors stay *interior-sized*: a venue occupies exactly one placement; its
`buildScene3D` layout maps to the tile's local frame. Manifest is immutable and
cacheable (`Map` per hub, computed once).
**Accept:**
- [ ] Jest: manifest for any hub is byte-identical on rebuild (deep-equal).
- [ ] Jest: every venue in the manifest has a unique tile; street segments are
      continuous across chunk borders (adjacent tiles share edge endpoints).
- [ ] Manifest covers ≥ 95% of realview blueprint venues for one real hub
      (Charleston), spot-listed in the test.
- [ ] `npx tsc --noEmit` passes.

### S6 🟡 P1 — Spatial query API: what's near the camera
**Why:** the lifecycle manager (S7) and actor populator (S15) need one cheap,
allocation-free query — not per-frame array scans.
**Files:** `src/geo/stage3d/streaming/spatial.ts` (+ test).
**Build:** `CityIndex` over the S5 manifest: `nearby(camX, camZ, radius)` →
`ChunkContent[]`, `venuesIn(tile)`, `firstVenueAhead(camX, camZ, dirX, dirZ, maxM)`.
Backed by a flat typed array + integer buckets; no per-call allocations in the hot
path (assert with a jest memory-shape check: no `Array.prototype.map/filter` inside
`nearby`). Must handle radius spanning hub boundary (returns empty past edge).
**Accept:**
- [ ] Jest: `nearby` results equal a brute-force scan on 5,000 random probes.
- [ ] Benchmark case: `nearby` < 5 µs (runs 10,000 queries under a time budget
      assertion with 20% slack so CI stays stable).
- [ ] `npx tsc --noEmit` passes.

---

## Epic W2 — Chunk lifecycle: the load/unload state machine

### S7 🔴 P0 — ChunkStream manager (load queue, hysteresis rings, eviction)
**Why:** this is the heart of "loads and unloads as you move". Nothing in the
renderer changes yet — this story is the brain, testable headlessly.
**Files:** new `src/geo/stage3d/streaming/chunkStream.ts` (+ `chunkStream.test.ts`);
consumes S3 pure fns + S5 manifest + S6 index.
**Build:** `ChunkStream` class with `update(camX, camZ, budgetMs)` per frame:
1. compute keep set = chunks within `keepRadius` (e.g. 2 tiles) of camera +
   chunks containing venues on the autopilot path ahead;
2. desired set = keep + `preloadRadius` (e.g. 3 tiles) of *content only*
   (blueprint/manifest reads), geometry building only for keep set;
3. priority queue by (camera distance, then on-path flag, then chunk key) —
   bounded work per `update` call: at most `budgetMs` of building, at most 1
   `buildScene3D`-equivalent start per frame;
4. eviction: chunks outside `preloadRadius` leave the queue; geometry chunks
   outside `keepRadius` are evicted oldest-first via S3's `evictionOrder`;
   hysteresis band of 1 tile so pacing on a chunk border doesn't thrash;
5. state per chunk: `empty → manifest → building → ready → evicting → empty`,
   with progress handed to S10 via callbacks (`onChunkReady(stream, key)`).
Expose `stats()` matching S1's HUD shape. No WebGL calls anywhere in this file.
**Accept:**
- [ ] Jest: simulated 300 m walk at 3 m/s with a 3 ms/frame budget — camera never
      enters a keep chunk that is not `ready` (or `building` with ETA ≤ 2 frames)
      after the first 3 s warm-up.
- [ ] Jest: thrash test — camera oscillating ±0.5 tile for 10 s evicts nothing
      after warm-up (hysteresis works).
- [ ] Jest: hard eviction — 60-s walk evicts exactly the chunks out of range,
      nothing else, and re-entering a previously evicted chunk rebuilds it.
- [ ] Zero allocation in `update()` steady state (jest allocation-shape check).
- [ ] `npx tsc --noEmit` passes.

### S8 🔴 P0 — Budgeted build & upload: no frame pays for a chunk alone
**Why:** the #1 way streaming dies is a 400 ms frame when a chunk enters view.
Build and upload must be sliced.
**Files:** `src/geo/stage3d/streaming/chunkBuilder.ts` (new) +
`src/geo/stage3d/renderer.ts` (S10's registry receives sliceable builds from here);
builds on `MeshBuilder` (`geometry.ts`) and `uploadGpuMesh`.
**Build:** for each chunk under construction, split work into sliceable units —
(a) static shell mesh, (b) volumetric mesh, (c) venue interior mesh — and execute
at most one unit per frame inside S7's budget; `uploadGpuMesh` for a chunk uses a
**pre-allocated growable VBO pool** (reuse freed buffers from evicted chunks; grow
never mid-frame). Measure per-slice `buildMs/uploadMs` into `__stageStream`. If a
slice would exceed budget, defer to next frame (priority: camera-facing chunk
first).
**Accept:**
- [ ] Jest (unit level, GL mocked or gated): slice scheduler never schedules > 1
      heavy unit per frame and respects budget in 1,000-step simulation.
- [ ] Live `?roam=1&path=straight-block`: p95 frame time stays < 16.7 ms except
      the known I1 dynamic-build cost; zero frames > 50 ms attributable to chunk
      upload (check `__stageStream.hitches` has no entry with `cause: 'upload'`).
- [ ] VBO pool reuses freed buffers: total pool allocation over a 3-minute roam
      ≤ 1.5× the peak single-chunk need (log to `__stageStream`).
- [ ] `npx tsc --noEmit` passes.
- [ ] Verify in browser with `?perf=1&roam=1`.

### S9 🟡 P0 — Memory budget & eviction: GPU bytes, textures, capped city
**Why:** streaming without eviction is a memory leak with a queue.
**Files:** `src/geo/stage3d/streaming/chunkStream.ts` (budget enforcement),
`src/geo/stage3d/renderer.ts` texture cache (~line 332).
**Build:** hard budgets: geometry GPU bytes ≤ 120 MB, realview/RGBD textures ≤ 64
MB (configurable constants in one place). Chunk evictor frees mesh buffers *and*
releases texture-cache references for that chunk; texture cache evicts LRU by
last-frame-use (photos first, RGBD only when its venue is `ready`). On budget
pressure, drop farthest-tier chunks before dropping keep-radius chunks. Log
`gpuBytes` breakdown into the HUD.
**Accept:**
- [ ] Live 5-minute `?roam=1&path=cross-town`: GPU process memory (Chrome task
      manager) growth < 40 MB after warm-up, no monotonic climb.
- [ ] Jest: eviction simulation with tiny budgets evicts textures/meshes in the
      documented order (far chunks → LRU textures → RGBD last).
- [ ] No chunk ever freed while an actor stands in it (asserted in sim).
- [ ] `npx tsc --noEmit` passes.

---

## Epic W3 — Renderer: from four static meshes to N chunks

### S10 🔴 P0 — Chunk registry & draw loop (the renderer refactor)
**Why:** the renderer literally cannot hold two scenes today — there is one
`staticGpu`. This is the biggest mechanical change in the file.
**Files:** `src/geo/stage3d/renderer.ts` (renderFrame ~921, draw passes
~1300–1450, shadow pass ~1255).
**Build:** introduce `ChunkSlot { key, gpu: {static, vol, scroll}, model: Mat4,
bounds, state }` and a `chunkRegistry: Map<key, ChunkSlot>`; `renderFrame` draws
every `ready` slot with its model matrix (world-space from S4), in both the
shadow pass and the main pass; per-chunk frustum cull against slot bounds before
draw. Keep the legacy single-scene path intact behind a flag (`?legacy=1` or the
absence of roam mode) until S17 flips the switch — TV channels keep using the
diorama path during the whole migration. Per-chunk uniforms (sign texture, fog
variation) come from the slot record. Scene-key rebuild logic only applies to the
legacy path.
**Accept:**
- [ ] With `?roam=1`, ≥ 3 chunks render simultaneously; each with correct world
      placement (venues don't overlap; tile seams look continuous per S14).
- [ ] `?legacy=1` (default TV channel) is pixel-identical to pre-change build
      (same scene, same framing — screenshot eyeball, two channels).
- [ ] Shadow pass covers all ready chunks within shadow-caster distance.
- [ ] `npx tsc --noEmit` passes; existing jest geometry invariants unbroken.
- [ ] Verify in browser (roam + 2 TV channels).

### S11 🟡 P1 — Culling & draw ordering at city scale
**Why:** 30 ready chunks × full-detail venues will exceed the frame budget even
cached; distance/angle-based culling and ordering keep it under.
**Files:** `src/geo/stage3d/renderer.ts` (draw loop from S10),
`src/geo/stage3d/streaming/spatial.ts` (bounds queries from S6).
**Build:** per-slot: frustum cull, then distance-tier visibility (full/mid/far —
far tier draws only shell+signage meshes), then near-to-far draw order for early-Z.
Camera-facing sign textures update only for slots within 60 m. Cache cull results
per slot and invalidate on camera translate > 2 m or rotate > 0.05 rad.
**Accept:**
- [ ] `?perf=1` shows `drawn/total` chunk ratio; on a 60-chunk manifest roam,
      typical frame draws ≤ 8 chunks.
- [ ] Turning 180° in place: no visible pop-in inside keep radius; pop-in beyond
      100 m reads as acceptable "distance haze" (eyeball, recorded in PROGRESS).
- [ ] Frame p95 < 16.7 ms with 30 ready chunks in view (HUD).
- [ ] `npx tsc --noEmit` passes.
- [ ] Verify in browser with `?perf=1&roam=1`.

### S12 🟡 P1 — Sky, fog, ground plane across chunks
**Why:** the current scene owns one sky dome and one fog density; a streamed city
needs them camera-global, with the outdoor ground plane continuous (no seams at
tile borders, no per-chunk ground colour jumps).
**Files:** `src/geo/stage3d/scenes.ts` (`computeSkyState`, fog constants),
`src/geo/stage3d/renderer.ts` (sky pass ~1321).
**Build:** hoist sky/fog to camera-frame uniforms computed once per frame (from
`computeSkyState(minOfDay, raining, true)` in roam mode); single world ground
plane mesh spanning the keep+preload area (or per-chunk ground slabs with
vertex-matched borders — choose one, document it); extend the existing street
ground-snap logic to per-chunk `groundSnapX` so tiles don't slide.
**Accept:**
- [ ] `?roam=1`: ground and sky continuous across every chunk border on the
      straight-block path (no visible seam, colour step, or sliding tiles).
- [ ] Dawn/noon/dusk (`?minute=360/720/1140` overrides) render correctly in roam
      mode with a PREVIEW chip, matching the character slate's I3 behaviour.
- [ ] `npx tsc --noEmit` passes.
- [ ] Verify in browser (3 times of day on the roam path).

---

## Epic W4 — Moving through the streamed city

### S13 🟡 P0 — Follow-cam walk mode over chunk colliders & surfaces
**Why:** "as you move" needs movement: a viewer-controlled walk (keyboard/arrows)
or auto-follow of the channel's star resident, traversing chunk boundaries.
**Files:** `src/geo/stage3d/renderer.ts` (camera control, new `roam` CameraMode),
`src/geo/stage3d/streaming/chunkStream.ts` (feeds active colliders/surfaces),
`src/geo/SimsStage.tsx` (input wiring, focus management).
**Build:** new camera mode `roam` (WASD/arrow move on the ground plane + optional
follow-target lock like cinema's star framing). Collision + stand-on-surface use
the union of ready chunks' `colliders` and G1 `surfaces` (highest surface under
the point wins, exactly as physics.ts does today indoors) via a per-frame gather
from the registry. Movement speed 3 m/s walk / 6 m/s run; camera critically damped
above the head like cinema, with azimuth free (no room-clamp in roam).
**Accept:**
- [ ] `?roam=1` + arrow keys: viewer walks 200 m across ≥ 5 chunks without falling
      through ground or clipping through a venue footprint.
- [ ] Standing on a venue step/porch behaves like the current G1 surface rules.
- [ ] Camera never enters keep-radius chunk walls further than 0.3 m.
- [ ] TV channels are unaffected (no roam mode without `?roam=1`).
- [ ] `npx tsc --noEmit` passes.
- [ ] Verify in browser (walk across 3 chunk borders; record in PROGRESS).

### S14 🔴 P0 — Chunk seams: streets, sidewalks, props align at tile borders
**Why:** the tell that a world is fake is a sidewalk that shifts 40 cm at a tile
line, or a tree duplicated on both sides of a seam. This is the polish story that
makes streaming invisible.
**Files:** `src/geo/stage3d/streaming/manifest.ts` (S5 street spines + prop
placement), `scenes.ts` (street-tile emission, today the `scrollMesh` producer),
`renderer.ts` (S10 draw).
**Build:** street centreline and sidewalk geometry emit from the **manifest**,
not from camera-relative scroll: each chunk emits only street segments whose
midpoint lies inside its tile, with vertex-exact shared border vertices (identical
y, identical width) for adjacent tiles; props snap to the same integer grid rules
the current `groundSnapX`/`tileW` logic uses, keyed by (tile, seed). Curb/kerb
joins get a shared corner piece selected deterministically.
**Accept:**
- [ ] Jest: for every pair of horizontally adjacent manifest tiles on a street
      spine, the border vertex arrays match exactly (same count, positions equal
      within 1 mm after transform).
- [ ] `?roam=1&path=straight-block`: no visible seam, gap, or duplicated prop at
      any of ≥ 6 tile crossings (screenshot eyeball at 2 crossings, live).
- [ ] Prop density stays even across seams (jest: per-tile prop count within
      ±1 of its neighbours on the same street band).
- [ ] `npx tsc --noEmit` passes.

---

## Epic W5 — Residents in the streamed world

### S15 🔴 P0 — World-space actors: NPC population budget per chunk
**Why:** characters currently exist only inside one diorama. In the streamed city,
incidental NPCs must appear near the camera and disappear beyond it, deterministically
— the *same* resident is at the same place when you return.
**Files:** `src/geo/stage3d/streaming/actors.ts` (new), `behavior.ts`
(`resolveSceneActors` stays for the legacy path; extract pure placement helpers it
already uses), `characters.ts` (mesh cache from I1).
**Build:** per keep-radius chunk, populate from the manifest + resident schedule
data (deterministic seed from chunk key + minuteOfDay): K NPCs per outdoor chunk
(e.g. 3–6) drawn from hub townsfolk registry, placed on sidewalk spines with the
existing street-walk behaviour; budget enforced by camera distance — full mesh +
physics only within 25 m, billboard-tier beyond (stub: skip drawing beyond 60 m
this story; impostor rendering is the Rendering backlog's territory for people too,
coordinate there). Actors cross chunk borders freely since placement is world-space.
**Accept:**
- [ ] `?roam=1`: streets feel populated (≥ 4 NPCs within 30 m of camera on a
      daytime street chunk) and the same NPC is at the same spot on a revisit
      (`?minute` + path fixed).
- [ ] Actor count on screen stays ≤ 12 (current `StageFrameInput` budget) —
      nearest-first selection; HUD shows the selection window.
- [ ] Revisit determinism: jest asserts placement for a fixed (chunk, minute,
      seed) triple is stable across two builds.
- [ ] `npx tsc --noEmit` passes; `stage3d.test.ts` unbroken.
- [ ] Verify in browser (daytime street, two channels as control).

### S16 🟡 P1 — Physics across chunks: one world, many colliders
**Why:** `StagePhysicsWorld` today receives exactly one scene's colliders and one
roomBounds. Cross-chunk movement (walking NPC pushed by another chunk's wall, or
S13's viewer) needs a world-space collider set with stable IDs.
**Files:** `src/geo/stage3d/physics.ts` (accept chunk-space collider sets),
`src/geo/stage3d/streaming/chunkStream.ts` (maintains the active set).
**Build:** replace the single `(colliders, roomBounds)` argument pair with a
`ColliderSet` = per-chunk sub-arrays + a lookup by chunk key; stepping queries only
the 4 chunks overlapping an actor's AABB (9 on borders), transformed world-space.
Indoor `roomBounds` applies only within its chunk. No behaviour change when only
one chunk is active (legacy path byte-identical).
**Accept:**
- [ ] Jest: capsule-vs-AABB results identical to legacy single-scene path for a
      fixture scene (regression harness over existing test colliders).
- [ ] Live: an NPC pushed against a venue wall does not tunnel through at the
      chunk border; walking viewer can't clip through walls of two adjacent
      buildings.
- [ ] Perf: physics step time unchanged (±10%) with 3 active chunks vs 1 (HUD).
- [ ] `npx tsc --noEmit` passes.

---

## Epic W6 — No-loading-screens UX: transitions & resilience

### S17 🟡 P0 — Channel → roam seamless switch (the Truman door)
**Why:** the flagship moment: viewer watches CH 110's café interior, presses
"step outside", and the diorama becomes a street corner of the same world — same
venue footprint, same time of day, zero loading screen.
**Files:** `src/geo/TvChannelView.tsx` (UI affordance), `SimsStage.tsx`,
`renderer.ts` (mode switch), `chunkStream.ts` (warm-up: preload the chunk
containing the current venue + neighbours on mode entry).
**Build:** on "step outside", the current venue's manifest placement (from S5,
reverse lookup place→tile) defines the roam start position and facing; chunk
stream warm-starts with that chunk + ring 1 marked `ready`-priority; renderer
switches to roam CameraMode with the legacy scene kept as the interior chunk's
content until its streamed twin is ready (identity by venue id), then crossfades
< 400 ms. Reverse: "enter" the venue you're standing at re-enters the diorama path.
**Accept:**
- [ ] From CH 110 interior to street and back: no loading screen, no blank frame
      > 250 ms, no world-position jump (HUD hitch log has no entry during the
      transition).
- [ ] Time of day, weather and lighting match across the transition.
- [ ] Works from 3 different venue kinds (café, bar, home).
- [ ] `npx tsc --noEmit` passes.
- [ ] Verify in browser (record the 3 transitions in PROGRESS).

### S18 🟢 P0 — Chunk failure & placeholder: the world never shows a hole
**Why:** a failed blueprint fetch or a WebGL context loss must degrade to a
plausible placeholder (papered windows, construction fence) — never an empty void
or a crash. A 24/7 stream cannot have a viewer watching a null pointer.
**Files:** `src/geo/stage3d/streaming/chunkStream.ts` (error state),
`scenes.ts` (add a `placeholder` emission path: simple shell + fence + sign),
`renderer.ts`.
**Build:** chunk build errors mark the slot `failed` with retry (1 retry, 5 s
backoff, then placeholder); placeholder uses the venue's kind and footprint only —
no fake branding (house rule: nothing invented). HUD shows `failed` count.
**Accept:**
- [ ] Jest: injecting a build error → slot reaches `placeholder` state within 2
      update ticks; retry then recovery path exercised in sim.
- [ ] Live: simulate by `?forceChunkError=1` — roam shows the fence placeholder
      where the broken chunk would be, stream keeps running, HUD counts it.
- [ ] No unhandled promise rejection reaches the console in the failure path.
- [ ] `npx tsc --noEmit` passes.
- [ ] Verify in browser with `?forceChunkError=1&roam=1`.

### S19 🟢 P1 — Roam bookmark & deep link (`?at=hub/x,z&dir=`)
**Why:** agents and viewers must be able to send each other a place in the world,
and a 24/7 stream restarts must resume where the channel left off.
**Files:** `src/geo/SimsStage.tsx` / `GeoApp.tsx` URL parsing (same pattern as
`?minute=`), `chunkStream.ts` (cold start from arbitrary position).
**Build:** read `?at=<hubSlug>/<worldX>,<worldZ>` + optional `?dir=` and
`?roam=1` to cold-start the stream at that position (chunks resolve, camera faces
`dir`); write the bookmark on unmount/visibility change to localStorage; restore
offer on next visit ("Resume where you left off — Ballantyne, 14:32").
**Accept:**
- [ ] `?at=charleston/24,48&roam=1` opens mid-city with the ring around the
      position loaded within 3 s, no loading screen.
- [ ] Reload keeps/uses the bookmark per the UI affordance; clearing it is
      one click.
- [ ] Invalid coordinates fall back to hub centre with a console warn, no crash.
- [ ] `npx tsc --noEmit` passes.
- [ ] Verify in browser (cold start + bookmark round trip).

---

## Suggested build order

1. **W0 first (S1, S2, S3)** — independent, small, and every other story's
   acceptance criteria are measured with them. Three agents can take them in
   parallel; S1 and S2 both touch `renderer.ts`, so sequence S1 → S2 if only one
   works at a time.
2. **W1 (S4 → S5 → S6)** — pure TS + jest, zero renderer risk. S4 and S5 can
   overlap once S4's types land.
3. **W2 (S7 → S8 → S9)** — headless lifecycle, still no visual change.
4. **W3 (S10 first, alone — biggest renderer change; then S11, S12).**
5. **W4 (S13, S14 after S10) → W5 (S15, S16) → W6 (S17, S18, S19).**
6. Coordinate with the character slate: S10/S13/S15 touch files the F–I epics are
   actively editing — read `PROGRESS.md`, claim with `W-` prefix, and keep legacy
   paths pixel-identical so character work never regresses.

Dependencies hard-required by later stories: S10 needs S7+S8; S13 needs S10+S16's
collider gather (S16 can land after S13 only if S13 gathers colliders the naive
way first); S17 needs S5's reverse venue→tile lookup (add it in S5, don't rediscover).

## Verification recipe (every story)

```bash
cd /Users/mikee/ai-town
npx tsc --noEmit
npm test -- src/geo/stage3d/stage3d.test.ts          # plus the story's own test file
npm run build
# deploy (frontend only):
rsync -av src/geo/ spark:~/ai-town/src/geo/
ssh spark "export PATH=\$HOME/.nvm/versions/node/v22.23.3/bin:\$PATH; \
  cd ~/ai-town && npm run build && \
  systemctl --user restart aitown-web.service && \
  systemctl --user is-active aitown-web.service"
curl -sI https://aitown.tv/ | head -3
# live check: https://aitown.tv/?perf=1&roam=1&path=straight-block (and per-story URLs)
```

Record every run in `agent-stories/PROGRESS.md` with the `W-` claim prefix, and
never flip any machine-ledger entry (`scripts/ralph/prd.json`) for streaming work
until the character slate completes and this backlog is converted to a ralph
slate (see below).

## Definition of done (all stories)

- [ ] `npx tsc --noEmit` green.
- [ ] Jest suites green (existing + the story's own).
- [ ] `?legacy=1` TV channels visually unchanged from before streaming work began.
- [ ] No loading screen, no blank frame > 250 ms, anywhere in roam.
- [ ] HUD (`?perf=1`) numbers recorded in the story's PROGRESS entry.
- [ ] Deployed to production and verified live on `https://aitown.tv/`.

## Ralph conversion note

`scripts/ralph/prd.json` currently carries the in-flight **character slate**
(Epics F–I) — do not overwrite it. When that slate's stories are done or the
operator clears the slate, convert this backlog mechanically: one entry per
S-story, `passes: false`, order W0 → W1 → W2 → S10 → S13 → S14 → S15 → S16 →
S17 → S18 → S19, keeping the acceptance criteria above as the story
descriptions' verbatim checklists. Until then, streaming agents work story-by-story
from this file with `PROGRESS.md` as the claim ledger.
