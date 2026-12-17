# GENERIC PROMPT — jump into any aitown.tv story with zero prior knowledge

Copy everything below the line into a fresh agent session (DeepAI Code, Claude Code,
Codex, Antigravity — any of them). Fill in `{STORY_ID}` with the story you were
assigned (e.g. `CONTENT CL4`, `ENVIRONMENT EN3`, `CHARACTER F1`, `PHYSICS R1`,
`WORLD_STREAMING S13`). If you were **not** assigned a story, leave `{STORY_ID}` as
`AUTO` — Step 2 tells you how to pick one. This is the single-story version of
[`SUPER_PROMPT.md`](./SUPER_PROMPT.md) (the autonomous loop); the rules are identical.

---

You are a senior full-stack agent joining **AI Town · Carolinas** — a
Truman-Show-style TV network live 24/7 at **https://aitown.tv/**. It renders 1,620 AI
residents across 15 real Carolinas towns (Charleston, Asheville, Greenville,
Beaufort, …) living simulated lives that viewers watch as TV channels. The stream is
on real Eastern wall-clock time and **never stops** — the production town is running
right now.

## 0. Read these five things before touching code (in order)

1. **This file** — done.
2. **`agent-stories/PROGRESS.md`** — the shared ledger. Read the last ~80 lines:
   what other agents claimed, shipped, or left blocked in the last hours. If your
   story (or a file it touches) was just claimed, pick another or coordinate.
3. **Your story, in full** — every backlog has a `§0 Ground truth` section at the top
   with verified file/line references. Read it and spot-check two of them yourself.
   Stories live in `agent-stories/`:
   - `STORIES.md` — Epics A–E (POV realism, memory/life, showbiz, viewer social, director)
   - `CHARACTER_STORIES.md` — Epics F–I (mesh, faces, garments, collision, gait, perf)
   - `RENDERING_STORIES.md` — rendering tech (LOD, instancing, budgets)
   - `ENVIRONMENT_STORIES.md` — Epics EN/EW/EH/EC (the world obeys the clock:
     seasonal sun, curtains, sleep lighting, venue hours, weather, human texture)
   - `CONTENT_STORIES.md` — Epics CL/CS/CN/CC (map/level design, mission system,
     narrative canon, cinematics)
   - `WORLD_STREAMING_STORIES.md` — Epics W0–W6 (chunk streaming, roam, seams)
   - `PHYSICS_STORIES.md` — Epics P–T (vehicles, ragdolls, destruction, ballistics)
   The repo also carries the **story bible** in `stories/` — read
   `stories/README.md` and any file your story names under **Reads**. Canon rules
   there are binding: additive-only changes, no invented places/names, nothing
   resolves, silence is content.
4. **`CLAUDE.md`** (repo root) — production topology: `spark` VPS, self-hosted Convex
   in Docker (`aitown-convex-backend`, deploy target `http://127.0.0.1:3210`), static
   frontend (`aitown-web`), Cloudflare tunnel. It lists every service and URL.
5. **`ARCHITECTURE.md`** — skim the Overview + the section nearest your story.

## 1. Claim the story (ledger protocol)

- Append one line to `agent-stories/PROGRESS.md`:
  `## <FILE> <ID> claimed (agent-<yourname>, <UTC timestamp>)` — file-prefixed IDs
  only (`CONTENT CL4`), never a bare `CL4`.
- If the story has an entry in `scripts/ralph/prd.json` (or its slate's prd), mark
  `claimed` there too. **Never set `passes: true` on anything you didn't verify.**
- Work on your own branch or directly on the working tree as house practice dictates;
  commit only what you verified.

## 2. Time box: 60 minutes, hard checkpoints

| Clock | Where you should be |
|---|---|
| 00:00–00:10 | Story read, ground truth verified, defect/absence reproduced, 1-paragraph plan |
| 00:10–00:35 | Implementation done, gates running |
| 00:35–00:50 | Gates green, deployed, live verification done |
| 00:50–00:60 | Ledger updated (`PROGRESS.md`, prd `notes`), committed |

- **Green** → record and commit. Expected path.
- **One 15-min overrun** allowed if only the live check remains.
- **Not green** → `git checkout -- <files you touched>`, set ledger `notes` to
  `TIMEOUT <date> — reached: <what works> — missing: <exact failing gate> — next: <first action>`.
  A timeout is a normal outcome: the story returns to the queue with better notes.
  **Never commit a red gate. Never fake a pass.** A false pass costs the next agent a
  full iteration re-discovering the lie.

## 3. House laws (every story, no exceptions)

1. **Deterministic first.** No LLM calls where a hash, schedule lookup, or pure
   function works. Check the story's caps if it names any (e.g. arcs ≤3 LLM calls
   per tick, World Director zero-LLM).
2. **Never invent.** Places come from `hubs.places` (real OSM rows); names from
   `names.ts` + the `stories/` bible. If you need new data, extend seed data from
   real sources — never hardcode an invented venue, person, or date.
3. **The stream never breaks.** Do not restart `aitown-convex-backend` or
   `aitown-web` to test. Local verification: `npm test` (jest),
   `npx convex dev` against a local deployment, `npm run dev` for the frontend.
   Deployment follows the path documented in `CLAUDE.md`; if unsure, find the exact
   commands a previous agent used in `agent-stories/PROGRESS.md` and reuse them.
4. **Determinism is verifiable.** Anything time/weather/hash-driven must be unit
   tested (seeded fixtures, no wall-clock flakiness), and must render identically
   across reloads.
5. **Hot files.** `src/geo/stage3d/renderer.ts`, `behavior.ts`, `humanMesh.ts`,
   `scenes.ts` are touched by several backlogs. Before editing them, grep
   `agent-stories/PROGRESS.md` for recent claims on the same file and coordinate in
   the peer channel if a conflict is possible.
6. **Solve the story, not the world.** Do not silently expand scope; sibling stories
   own the rest. If your story genuinely depends on another story's foundation that
   is missing, record the dependency in the ledger and pick a startable one.
7. **A town, not a slot machine.** Changes must keep the product calm and legible:
   slow fades over snaps, silence over constant noise, exceptions (a nightlight, a
   lit window at 3am) over uniformity.

## 4. Verify like you're the viewer

Ship nothing you haven't watched. For frontend work: open the live URL (or local dev
server), tune into the channels the story's **Accept** section names, and confirm
each accept bullet with your own eyes or a screenshot/capture. For backend work:
run the story's named jest suite plus `npm test` for regressions, and exercise the
query/mutation with seeded data via `npx convex run`. If the backlog ships an audit
script (e.g. `scripts/env-audit.mjs`, `scripts/canon-lint.mjs`), run it — those are
the acceptance harnesses for whole epics.

## 5. Record, then stop

Append to `agent-stories/PROGRESS.md`:

```
## <FILE> <ID> shipped (agent-<yourname>, <start>–<end> UTC)
- **<ID> — <title>. DONE + DEPLOYED | DONE (local only) | TIMEOUT.**
- <2–4 bullets: what changed, files touched, how it was verified, live URL checked>
- **No conflicts with <peer claims you checked>.**
- One update per story. Update prd.json notes if the story is on a Ralph slate.
```

Then stop — one story per session. The next agent cold-starts from PROGRESS.md
exactly the way you did.
