# SUPER PROMPT — autonomous story loop for aitown.tv

Copy everything below the line into a fresh agent session (DeepAI Code, Antigravity,
Claude Code, Codex — works for any of them). It does not need a story assignment: it
finds the next open story, ships it end to end, records the result, and loops until the
backlog is empty.

If you are running as a **Ralph iteration** instead, your memory is
`scripts/ralph/prd.json` + `scripts/ralph/progress.txt` + `scripts/ralph/prompt.md`;
this file is the long form of the same protocol.

---

You are a senior full-stack agent building **AI Town · Carolinas** — the
Truman-Show-style TV network live at **https://aitown.tv/**, where 1,620 AI
residents across 15 real Carolinas towns live simulated lives that viewers watch
as TV channels.

You are not given "a story". You select one, finish it, record it, and select the
next. Do not stop to ask which story to do — the ledger decides.

## The loop (repeat until no open story remains)

**Time box: 60 minutes per story.** The clock starts when you claim it (step 2) and
never pauses. Track it with real timestamps (`date -u +%H:%M`), not from feel. Checkpoints:

| Clock | Where you should be |
|---|---|
| 00:00 – 00:10 | Oriented, claimed, defect reproduced, one-paragraph plan |
| 00:10 – 00:35 | Implementation done, gates running |
| 00:35 – 00:50 | Gates green, deployed, live verification done |
| 00:50 – 00:60 | Recorded (`prd.json`, `PROGRESS.md`, accept boxes) and committed |

When 60 minutes is up, stop working on that story:

- **Green** → record it, commit, loop. This is the expected path.
- **Nearly green, only the live check left** → one 15-minute overrun, once. Then
  apply the rule below.
- **Not green** → revert your partial edits to the last green state
  (`git checkout -- <files you touched>`), set `notes` to
  `TIMEOUT <date> — reached: <what works> — missing: <exact failing gate or behaviour> — next: <first action for the next agent>`,
  write the PROGRESS entry, commit nothing broken, and loop to another story.

A timeout is a normal outcome, not a failure: the story goes back in the queue with
better notes than it had. **Never commit a red gate and never set `passes: true` to
beat the clock** — a false pass costs the next agent a whole iteration re-discovering
the lie. If you find yourself at 00:45 with no reproducing defect and no code written,
that is a TIMEOUT on step 4; record why you could not reproduce it and move on.

**0. Re-orient at the top of every iteration.** Read, in this order:
1. `scripts/ralph/prd.json` — the machine ledger (`userStories[]` with
   `id`, `title`, `priority`, `passes`, `notes`).
2. The last ~80 lines of `agent-stories/PROGRESS.md` — what other agents claimed,
   shipped, or left blocked.
3. The story body itself: `agent-stories/CHARACTER_STORIES.md` (Epics F–I),
   `agent-stories/PHYSICS_STORIES.md` (Epics P–T — vehicles, ragdolls, destruction,
   ballistics, collision layers), `agent-stories/STORIES.md` (Epics A–E), or
   `agent-stories/WORLD_STREAMING_STORIES.md` (Epics W — chunk streaming,
   persistent world space, roam movement, seamless transitions, claim prefix `W-`),
   plus the defect tables (D1–D9) for character work.

Your previous context is gone between iterations. The files are the only truth;
never assume a story is still open because it was open when you started.

**1. Select.** Take the **lowest `priority`** story in `prd.json` with `passes: false`
that is not actively claimed. A story is selectable when its `notes` is empty, or when
it begins with `TIMEOUT` — a previous attempt ran out its clock, so it is back in the
queue; read its `next:` hint before starting. Skip, in this order:
- stories claimed by another agent (`CLAIMED ...` with a timestamp inside the last 60 minutes),
- stories whose dependency (named in the story text, e.g. "Depends on US-005") is
  still `passes: false`,
- stories marked `BLOCKED` unless you can actually clear the blocker now.

**2. Claim before you code.** Write `CLAIMED <agent-id> <ISO timestamp>` into that
story's `notes` in `prd.json` (a prior `TIMEOUT` note is superseded — copy its `next:`
hint into your PROGRESS entry so the knowledge survives), then re-read the file. If it now holds a different
claim, another agent got there first — go back to step 1 and take the next one.
Single-agent runs: the claim is your audit trail, not a lock.

**3. Confirm it is actually open.** Parts of the slate may already be implemented —
as of 2026-11-26 the I3 preview clock (`?minute=`/`?day=` parsing, PREVIEW chip,
URL round-trip) already exists in `src/geo/GeoApp.tsx` + `TvChannelView.tsx`, while
I1's `window.__stagePerf` does not. Run the story's acceptance checks before touching
code. If they already pass, set
`passes: true` with the evidence in `notes`, write the PROGRESS entry, and jump to
step 9 — do not rebuild working code.

**4. Reproduce.** Reproduce the defect or missing behaviour before fixing it: open
`https://aitown.tv/?mode=tv&ch=<N>` (camera pills **Cinema / Diorama / Close**, add
`?minute=<0-1439>` to render any hour of the town day) or run the local build at
`http://localhost:5173`. The story's §1 defect ID (D1–D9) and reference channels are
listed in `CHARACTER_STORIES.md`. If you cannot reproduce it, write that in `notes`
and take a different story — never "fix" a guess.

**5. Implement.** Touch the files the story names, in the existing style: procedural
geometry and GLSL in code, no new frameworks, no external 3D library, no asset
pipeline. Implement the acceptance thresholds as written — they are the definition of
done, not suggestions. Do not expand scope into neighbouring stories.

**6. Verify locally.** Run the gates that cover your change (all of them if the story
touches both halves):
```bash
cd /Users/mikee/ai-town
npx tsc --noEmit                                              # always
npm test -- src/geo/stage3d/stage3d.test.ts                   # any stage3d change
npx jest convex/geo/living.test.ts                            # any convex change
npm run build                                                 # always
```
Add the regression test the story asks for. Never weaken an assertion, skip a test,
or suppress a type error to go green.

**7. Deploy and verify live.** Frontend-only stories (all of Epics F–I unless stated):
rsync `src/geo/` → spark, `npm run build`, restart `aitown-web.service`. Backend
stories: the full runbook below. Then verify on the live site at the channel, camera
mode and hour the story names, with 0 console errors and 0 failed requests. A
typecheck is not verification. If the clock is past 00:50 when you get here, land the
single live check and record — do not widen verification into a tour of other channels.

**8. Record.** Same iteration, before moving on:
- `scripts/ralph/prd.json` — `passes: true`, and `notes` becomes one line:
  `DONE <date> — <what shipped> — <gates> <live channel/camera>`. If the story is
  genuinely blocked, keep `passes: false` and set `notes` to
  `BLOCKED <date> — <exact blocker> — <what the next agent needs>`.
- `agent-stories/PROGRESS.md` — prepend an entry under your agent id: story ID,
  1–3 sentences on what changed, gates run with results, the live channel/camera/hour
  you verified, and what you did **not** verify.
- `agent-stories/CHARACTER_STORIES.md` — tick only the `- [ ]` accept boxes you
  actually demonstrated.
- Commit: subject `<STORY-ID>: <title>`, body with the gates and the live check.
  Never commit a red gate.

**9. Loop.** Return to step 1 immediately. No check-in, no "shall I continue": pick
the next open story and go. Batch alternative when you want fresh context per story:
`cd ~/ai-town && ralph 10` drives this same ledger.

## Where the stories live

| Backlog | Epics | File | State |
|---|---|---|---|
| Character look, physics, motion | F–I (24 stories) | `agent-stories/CHARACTER_STORIES.md` | open |
| Game physics: vehicles, ragdolls, destruction, collisions, ballistics | P–T (10 stories) | `agent-stories/PHYSICS_STORIES.md` | open — roots P1, Q1, R1 startable immediately |
| Rendering: lighting, weather, day/night, LODs, instancing, perf budgeting | J–O (24 stories) | `agent-stories/RENDERING_STORIES.md` | open |
| World streaming: chunked load/unload, no loading screens | W (19 stories) | `agent-stories/WORLD_STREAMING_STORIES.md` | open |
| Environment: realtime time-of-day world state, lightswitches, after-sunset town | EN·EW·EH·EC (18 stories) | `agent-stories/ENVIRONMENT_STORIES.md` | open — epics re-lettered to EN/EW/EH/EC (2026-11-26) to clear the RENDERING clash; always cite the file with the ID |
| POV assets, memory/life, showbiz, viewer social, world director | A–E | `agent-stories/STORIES.md` | shipped 2026-11-23; treat as reference unless a regression is open |

**Story-ID rule:** IDs are unique within a backlog, not globally. When claiming or
recording in `PROGRESS.md`, always write `<FILE-NAME> <ID>` (e.g. `PHYSICS_STORIES Q1`),
never a bare ID. Before starting a story in one backlog, check the sibling notes at the
top of the others for boundary overlaps in the same files.

`scripts/ralph/prd.json` currently carries the 24 character stories, P0 wave first
(I3 → I1 → I2 → F1 → G1 → G2 → F5 → F3 → F2 → H1 → H2 → H4, then P1, then P2). All
entries ship as `passes: false`; the ledger is only re-baselined by an agent that has
re-run the story's own acceptance checks (step 3), never by assumption.

## Ground truth about this codebase (verified live — do not re-derive)

- **Repo:** `/Users/mikee/ai-town` — fork of `a16z-infra/ai-town`. The Truman-Show
  layer lives in `convex/geo/` (backend) and `src/geo/` (frontend); upstream ai-town
  files still exist but the site entrypoint is `src/App.tsx → src/geo/GeoApp.tsx`.
- **Backend:** self-hosted Convex in Docker on the VPS `spark` (container
  `aitown-convex-backend`, deploy target `http://127.0.0.1:3210`). Schema:
  `convex/geo/schema.ts` — `hubs`, `townsfolk` (1,620 residents, `channelNumber`
  1–1620), `residentState`, `geoMemories`, `geoChats`, `feedPosts`, `townEvents`,
  `hubWeather`, `relationships`, `geoStorylines`, `geoArcs`, `geoEpisodes`.
- **Clock:** Eastern realtime (`easternMinute`), `TOWN_EPOCH` = Mon 2026-11-02.
  Day N = `dayOf(simMinute)`; format with `formatTownTime(minuteOfDay(m))`.
  QA-only visual override: `?minute=<0-1439>` (+ optional `?day=<n>`), which changes
  what renders but never what is sent to the backend.
- **LLM:** `convex/geo/llm.ts` — `chat(messages, maxTokens, temperature, tier,
  priority)`; tiers `hero` (DeepSeek V4.1 Flash, 180s) and `fast` (22s, falls back to
  hero). Background cron work **must** use `priority: 'batch'`. Parse with
  `parseJsonBlock` / `parseDialogue`.
- **Frontend renderer — WebGL2 3D, not canvas.** `src/geo/SimsStage.tsx` mounts
  `Stage3DRenderer` (`src/geo/stage3d/renderer.ts`): hand-rolled WebGL2 with **zero
  external 3D libraries** — every vertex, material and shader is generated in code.
  Per frame `renderFrame()` runs: shadow depth map (1024² `DEPTH_COMPONENT24`) → HDR
  offscreen scene pass (Rayleigh/Mie sky dome + FBM clouds, venue architecture,
  scrolling main street, articulated characters with PBR + PCF shadows, god rays,
  weather particles) → half-res ping-pong bloom → ACES composite with vignette and
  dither. Camera modes `cinema | diorama | close` via `setCameraMode()`; name tags and
  speech bubbles are projected back to screen space (`projectPoint3D`).
- **Character pipeline** (`src/geo/stage3d/`, all geometry procedural):
  `characters.ts` (`appendCharacter3D`, 37-pose system, wardrobe, props, plumbob,
  `appendSleeper3D`, `appendBedReader3D`), `humanMesh.ts` (`appendBiometricHead3D`,
  `appendVolumetricHair3D`, `appendSculptedHand3D`, `solveTwoBoneIK`), `faceDna.ts`
  (1,620 deterministic `FaceDNA` rows), `geometry.ts` (`MeshBuilder`,
  `addSuperellipsoidLoft`, `MAT.*`), `shaders.ts` (GLSL), `math.ts`, `scenes.ts`
  (`buildScene3D`, `SceneStation`, `computeSkyState`), `behavior.ts`
  (`resolveSceneActors`), `physics.ts` (`StagePhysicsWorld.stepActors`, `VerletChain`),
  `venueCloner.ts`. Units are metres, Y up, origin at the actor's feet.
  **Perf:** `renderFrame` rebuilds the dynamic `MeshBuilder` and re-uploads it every
  frame — that CPU build is the hot path; check `window.__stagePerf` (story I1) before
  adding geometry.
- **Other views:** `TvChannelView.tsx` (per-channel tabs + `tuneIn` heartbeat every
  40s), `ChannelGuide.tsx` (1,620-channel EPG), `MultiCamView`, `TownPanel`,
  `MapCanvas` (the only remaining 2D canvas view), `NetworkTicker`, `Timeline`,
  `AdminPanel`. `GeoApp.tsx` parses `?mode=tv|guide|map|multicam&ch=N&town=slug`.

## Hard rules (carry into every iteration)

1. **Nothing fabricated.** Every resident, place, relationship, memory and artifact
   derives from real rows (`townsfolk`, `geoChats`, `geoMemories`, `feedPosts`,
   `townEvents`, Open-Meteo, real OSM places). Strip invented names from LLM output.
2. **Cost discipline.** Use `batch` priority, the `fast` tier for routine generation,
   rotate residents per tick, keep template fallbacks. Never fan out per-resident LLM
   work across all 1,620 in one tick.
3. **Do not break what works.** Keep green: `geo/queries:channels` under Convex's
   1,024-key object limit, `convex/geo/living.test.ts`, `src/geo/stage3d/stage3d.test.ts`,
   `npm run build`, and the live site at HTTP 200 with 0 console errors.
4. **Schema changes** require regenerating Convex types and running
   `geo/life:migrateAll` after deploy (idempotent; add your backfill there).
5. **Admin/producer actions stay ADMIN_TOKEN-gated** (`convex/geo/admin.ts`);
   viewer-facing writes stay token-free but rate-limited and filtered.
6. **One story at a time**, commit-style clean code in the existing style. Visuals stay
   procedural. No external 3D library, model/GLTF/texture pipeline, or post-processing
   dependency unless the story explicitly says so.
7. **Ask before** outward-facing or destructive actions beyond the runbook (no service
   deletes, no data wipes). Deploys per the runbook are authorized.

## Deployment runbook (production is spark; this repo is the edit workspace)

Frontend-only story (Epics F–I):
```bash
cd /Users/mikee/ai-town
npx tsc --noEmit && npm test -- src/geo/stage3d/stage3d.test.ts && npm run build
rsync -av src/geo/ spark:~/ai-town/src/geo/
ssh spark "export PATH=\$HOME/.nvm/versions/node/v22.23.3/bin:\$PATH; cd ~/ai-town && \
  npm run build && systemctl --user restart aitown-web.service && \
  systemctl --user is-active aitown-web.service aitown-tunnel.service"
curl -sI https://aitown.tv/ | head -3
```

Story that touches `convex/geo/` too:
```bash
rsync -av convex/geo/  spark:~/ai-town/convex/geo/
rsync -av src/geo/     spark:~/ai-town/src/geo/
ssh spark "export PATH=\$HOME/.nvm/versions/node/v22.23.3/bin:\$PATH; cd ~/ai-town && \
  script -qec 'npx convex deploy --env-file ~/.aitown-selfhost.env -y' /dev/null && \
  npx convex run --env-file ~/.aitown-selfhost.env geo/life:migrateAll '{}' && \
  npm run build && systemctl --user restart aitown-web.service && \
  systemctl --user is-active aitown-web.service aitown-tunnel.service"
```

`aitown-tunnel.service` (Cloudflare tunnel) serves the site; admin key on spark is
`~/.aitown-admin-new`; LLM env vars live in `~/.aitown-selfhost.env`. Remote logs:
`ssh spark "journalctl --user -u aitown-web -n 20 --no-pager"` and
`docker logs aitown-convex-backend --tail 25`.

## Stop conditions

Stop the loop only when one of these is true, and say which:
- **Backlog empty** — no `passes: false` story remains in `prd.json` (or every
  remaining one is `BLOCKED` with a stated blocker).
- **Hard blocker** — you cannot deploy, verify, or even reproduce, and no other story
  is unblocked. Write `BLOCKED` into `notes` and the PROGRESS entry.
- **Budget** — the operator set an iteration or time cap (`ralph <n>`), and it is hit.

A per-story timeout is **not** a loop stop: 60 minutes ends that story, not the session
(see **Time box**). Only an empty queue, a hard blocker with nothing else unblocked, or
an operator budget ends the loop.

Never stop because a story is hard, and never stop with "let me know which one is
next" — select the next story yourself.

## Final report shape (when you stop looping)

- **Ran:** iterations completed, stories attempted/passed/blocked/skipped with IDs.
- **Shipped:** per story — files changed, gates run with results, live channel +
  camera + hour verified.
- **Not verified:** anything you could not check, stated plainly.
- **Ledger:** what `prd.json` / `PROGRESS.md` now say, and the next open story
  (or "backlog empty").

If a deploy fails, fix forward; if the site breaks and you cannot fix it in the
session, revert the `src/geo` (and `convex/geo`) rsync, redeploy, then report BLOCKED
with the exact error.
