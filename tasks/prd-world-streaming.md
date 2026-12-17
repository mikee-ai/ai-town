# PRD — World Streaming (chunked city, no loading screens)

**Project:** AI Town · Carolinas (`https://aitown.tv/`)
**Canonical story backlog:** `agent-stories/WORLD_STREAMING_STORIES.md` (Epics
W0–W6, stories S1–S19). This PRD is the plan-of-record; the backlog file owns the
per-story build details and acceptance criteria. Claim prefix for
`agent-stories/PROGRESS.md`: `W-`.

---

## 1. Introduction / Overview

Today every view of the world on aitown.tv is a diorama: `buildScene3D()`
(`src/geo/stage3d/scenes.ts`) builds one room or street slice from scratch, keyed
by a `sceneKey`, into four static GPU mesh slots, and the camera is an orbit rig
clamped inside that one scene. The viewer never travels; they only change channels.

The single hardest technical foundation for everything else in the product —
walkable viewers, continuous resident lives you can follow, events you can attend,
vehicles (see the sibling Physics backlog) — is a **persistent streamed city**: the
world exists in world space, is divided into chunks, and those chunks load and
unload around the camera as you move, with **no loading screens** at any point.

## 2. Goals

- A persistent world grid where every venue and street has fixed, deterministic
  world coordinates (revisits show the same place).
- Chunked load/unload driven by camera position with hysteresis, priority, and
  per-frame budgets — build and upload work never produces a frame > 50 ms.
- Hard memory budgets with real eviction (mesh VBOs and realview/RGBD textures),
  verified over 5+ minute sessions.
- Renderer holds N chunks simultaneously while keeping the legacy TV-channel
  diorama path pixel-identical during migration.
- Residents (NPCs) populate the streamed world deterministically near the camera.
- Seamless channel↔roam transitions; failure states degrade to placeholders, never
  holes or crashes; deep links/bookmarks work (`?at=hub/x,z&roam=1`).
- All of it frontend-only: geometry comes from existing local data
  (`data/geo/*`, `public/realview/*`). No Convex schema changes.

## 3. User Stories

Condensed — full build/accept detail lives in `agent-stories/WORLD_STREAMING_STORIES.md`.

### US-001 — S1/S2/S3: Streaming instrumentation & QA gate
**As a** build agent, **I want** a streaming HUD, a scripted autopilot roam with a
hitch recorder, and jest-tested pure streaming math, **so that** every later story
is verified with numbers, not vibes.
**Acceptance (short):** `?perf=1` shows chunk/GPU/hitch counters; `?roam=1&path=…`
walks a deterministic path with a report; chunk ring/LRU/LOD functions jest-tested.
**Backlog:** S1 🟢, S2 🟡, S3 🟢 — all P0, do first.

### US-002 — S4/S5/S6: World model & chunk manifest
**As a** runtime, **I want** every venue/street assigned to stable world tiles and
a queryable manifest, **so that** the loader knows what is in each chunk without
building it.
**Acceptance (short):** deterministic world coords (jest), city manifest
byte-stable with continuous street spines across borders, allocation-free spatial
query ≤ 5 µs.
**Backlog:** S4 🔴, S5 🔴, S6 🟡 — P0.

### US-003 — S7/S8/S9: Chunk lifecycle (load queue, budgeted builds, eviction)
**As a** viewer moving through the city, **I want** chunks to load ahead and
unload behind me within a per-frame budget, **so that** the frame rate never drops
and memory never climbs.
**Acceptance (short):** headless ChunkStream passes thrash/eviction/budget sims;
zero frames > 50 ms attributable to chunk upload; GPU memory flat over 5 min.
**Backlog:** S7 🔴, S8 🔴, S9 🟡 — P0.

### US-004 — S10/S11/S12: Renderer refactor to N chunks (+ culling, sky/ground)
**As a** viewer, **I want** several city chunks visible at once, culled and
ordered, with continuous sky/ground, **so that** the streamed world reads as one
place.
**Acceptance (short):** ≥ 3 simultaneous chunks with correct world placement;
legacy `?legacy=1` path pixel-identical; typical frame draws ≤ 8 chunks; ground
and sky continuous at every tile border.
**Backlog:** S10 🔴 (biggest change), S11 🟡, S12 🟡 — P0/P1.

### US-005 — S13/S14: Movement & seams
**As a** viewer, **I want** to walk (or follow) across chunk borders with collision
and stand-on-surface rules intact, **so that** movement feels like one continuous
city.
**Acceptance (short):** roam walk mode over union colliders; street/sidewalk/prop
geometry vertex-exact at tile borders (jest + live eyeball).
**Backlog:** S13 🟡, S14 🔴 — P0.

### US-006 — S15/S16: Residents in the streamed world
**As a** viewer, **I want** NPCs populating streets near the camera, at the same
place on revisit, with physics working across chunks, **so that** the town feels
continuously alive.
**Acceptance (short):** ≤ 12 on-screen actors, deterministic placement, physics
step identical to legacy for fixture scenes, perf unchanged ±10%.
**Backlog:** S15 🔴, S16 🟡 — P0/P1.

### US-007 — S17/S18/S19: Transitions, resilience, deep links
**As a** viewer, **I want** "step outside" to turn my channel's café into a street
corner of the same world with no loading screen, chunk failures to show
placeholders instead of holes, and resumable deep links, **so that** the 24/7
stream never breaks the illusion.
**Acceptance (short):** seamless channel↔roam from 3 venue kinds; placeholder on
failure with retry; `?at=` cold start + localStorage bookmark.
**Backlog:** S17 🟡, S18 🟢, S19 🟢 — P0/P1.

## 4. Functional Requirements

- FR-1: The system must maintain one persistent world coordinate grid (metres,
  Y up) shared by venues, streets, props, NPCs, and the camera.
- FR-2: The world must be partitioned into deterministic chunks (integer tiles);
  chunk content must be derivable without network calls.
- FR-3: Chunk load priority must be distance-based with an on-path boost, bounded
  per-frame build/upload work, and a hysteresis band to prevent thrash.
- FR-4: No frame may exceed 50 ms due to chunk build/upload; per-frame budget is
  enforced and measured.
- FR-5: Evicted chunks must free GPU buffers and texture references; textures evict
  LRU; geometry ≤ 120 MB and textures ≤ 64 MB by default (constants in one place).
- FR-6: The legacy single-scene TV-channel path must remain pixel-identical until
  the migration completes (S17), behind an explicit flag.
- FR-7: Movement (roam camera) must respect union colliders and highest-walkable-
  surface rules (existing G1/G2 invariants) across chunk boundaries.
- FR-8: NPC placement must be deterministic from (chunk key, minuteOfDay, seed);
  the same spot is the same resident on revisit.
- FR-9: Any chunk build failure must degrade to a kind-consistent placeholder with
  retry, and must never produce an unhandled rejection or an empty void.
- FR-10: Every acceptance metric must be observable via `?perf=1` HUD +
  `window.__stageStream`, and reproducible via `?roam=1&path=…`.

## 5. Non-Goals (Out of Scope)

- No Convex/backend changes, no schema migration, no new LLM features (lives
  belong to `STORIES.md`).
- No vehicle physics, ragdolls, or destruction — sibling `PHYSICS_STORIES.md`.
- No material/lighting/weather *quality* work — sibling `RENDERING_STORIES.md`
  (streaming owns only chunk-driven LOD tiers and culling of that content).
- No level-design/narrative/mission/cinematic content — sibling
  `CONTENT_STORIES.md`; no time-of-day world-state system — sibling
  `ENVIRONMENT_STORIES.md` (streaming consumes its outputs but does not build them).
- No multiplayer viewer avatars in the world.
- Not replacing the TV-channel diorama UX; roam is an additive mode until S17
  wires the seamless switch.

## 6. Technical Considerations

- Renderer: WebGL2, single-threaded JS main thread; dynamic mesh rebuilt per frame
  (character slate I1 adds a per-actor mesh cache — build on it).
- Files touched heavily: `src/geo/stage3d/renderer.ts`, `scenes.ts`,
  `behavior.ts`, `physics.ts`; new module dir `src/geo/stage3d/streaming/`.
- **Concurrent work risk:** character slate (Epics F–I) actively edits the same
  files. Read `agent-stories/PROGRESS.md`, claim with `W-` prefix, keep legacy
  paths pixel-identical.
- Tests: `npx tsc --noEmit` + `npm test -- src/geo/stage3d/stage3d.test.ts` on
  every story; new pure streaming math must carry its own jest file.
- Deploy: frontend-only runbook in `STORIES.md` (rsync `src/geo/` → spark, build,
  restart `aitown-web.service`), verified on `https://aitown.tv/`.

## 7. Success Metrics

- Zero loading screens across all scripted roam paths (`?roam=1`).
- Frame p95 < 16.7 ms on the straight-block path at 1440×900; zero frames > 50 ms
  attributable to streaming.
- GPU memory growth < 40 MB after warm-up over a 5-minute cross-town roam.
- Same-position revisit shows identical geometry and NPCs (determinism test).
- Channel↔roam transition with no hitch event in the HUD log.
- Legacy TV channels pixel-identical to the pre-streaming build.

## 8. Open Questions

- Chunk tile size (48 m proposed in S3) — confirm against venue footprint spread
  once S4 lands; may need per-hub override.
- Interior chunking (one venue = one chunk today): should very large venues
  (stadium/gym) sub-chunk later? Deferred; manifest design (S5) keeps placement
  per-tile so sub-chunking can slot in.
- Whether roam mode should drive `worldTick` backend state for the star resident's
  position (currently a frontend-only simulation). Deferred — keeps streaming
  frontend-only for now.
- Impostor rendering for far people/buildings: owned jointly with the Rendering
  backlog; S15 stops at "no draw beyond 60 m" and hands off.
