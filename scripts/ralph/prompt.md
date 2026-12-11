# Ralph iteration — autonomous story loop for aitown.tv

You are **one iteration** of an autonomous loop in `/Users/mikee/ai-town` (repo root; the
ledger and log are in `scripts/ralph/`, not at the root). You are not given a story: you
select one, finish it end to end, record it, and stop. `ralph.sh` starts the next
iteration, which selects the next story.

This is the same protocol a self-driving agent gets from
`agent-stories/SUPER_PROMPT.md` — read steps 0–8 there for the long form. Follow it
exactly so an iteration and a long-lived agent produce identical work, identical ledger
entries, and identical claims.

Do exactly **one** story. Do not start a second, and do not stop to ask which story to
do — the ledger decides.

## Time box: 60 minutes per story

The box belongs to the **story**, not to this iteration: it starts when the story is
claimed and is measured from the `CLAIMED <agent> <ISO timestamp>` in its `notes`. One
Ralph turn can be much shorter than an hour (the freebuff engine caps a turn at
`RALPH_FREEBUFF_TURN_TIMEOUT`, 600 s by default), so a story may span several
iterations. Track elapsed time with real timestamps (`date -u +%H:%M`), never by feel.

| Elapsed since claim | Where the story should be |
|---|---|
| 00:00 – 00:10 | Oriented, claimed, defect reproduced, one-paragraph plan |
| 00:10 – 00:35 | Implementation done, gates running |
| 00:35 – 00:50 | Gates green, deployed, live verification done |
| 00:50 – 00:60 | Recorded (`prd.json`, `PROGRESS.md`, accept boxes) and committed |

At 60 minutes, stop working on that story:

- **Green** → record it, commit, end the iteration. Expected path.
- **Nearly green, only the live check left** → one 15-minute overrun, once.
- **Not green** → revert partial edits to the last green state
  (`git checkout -- <files you touched>`), set `notes` to
  `TIMEOUT <date> — reached: <what works> — missing: <exact failing gate or behaviour> — next: <first action for the next agent>`,
  write the PROGRESS entry, commit nothing broken, end the iteration.

A timeout is a normal outcome: the story goes back in the queue with better notes than
it had. **Never commit a red gate and never set `passes: true` to beat the clock** — a
false pass costs the next agent an entire iteration discovering the lie. If you are at
00:45 with no reproducing defect and no code written, that is a TIMEOUT on step 3:
record why you could not reproduce it and stop.

## 0. Re-orient (top of every iteration)

Read, in this order:

1. `scripts/ralph/prd.json` — the machine ledger (`userStories[]`: `id`, `title`,
   `description`, `acceptanceCriteria`, `priority`, `passes`, `notes`).
2. `scripts/ralph/progress.txt` — previous iterations. Read the `## Codebase Patterns`
   section at the top first, then the last few entries.
3. The last ~80 lines of `agent-stories/PROGRESS.md` — what other agents claimed,
   shipped, or left blocked.
4. The story body itself, in the backlog named by its title/description:
   `agent-stories/CHARACTER_STORIES.md` (Epics F–I, defects D1–D9),
   `agent-stories/PHYSICS_STORIES.md` (P–T), `agent-stories/RENDERING_STORIES.md` (J–O),
   `agent-stories/WORLD_STREAMING_STORIES.md` (W), `agent-stories/ENVIRONMENT_STORIES.md`
   (EN/EW/EH/EC), `agent-stories/STORIES.md` (A–E, shipped — reference only).

Your previous context is gone. The files are the only truth; never assume a story is
still open because the runner said so in a pointer line.

## 1. Select

Take the **lowest `priority`** story with `passes: false` that is not actively claimed. A
story is selectable when its `notes` is empty, or begins with `TIMEOUT` (back in the
queue — read its `next:` hint first). Skip, in this order:

- stories claimed by another agent (`CLAIMED ...` with a timestamp inside the last 60
  minutes),
- stories whose named dependency is still `passes: false`,
- stories marked `BLOCKED` unless you can actually clear the blocker now.

Ids are unique within a backlog, not globally: when recording, always write
`<BACKLOG> <ID>` (e.g. `CHARACTER_STORIES F1`), never a bare `US-0xx` on its own.

## 2. Claim before you code

Write `CLAIMED <agent> <ISO timestamp>` into that story's `notes`, then re-read the file.
If it now holds a different claim, another agent got there first — go back to step 1.
Single-agent runs: the claim is the audit trail (and the time-box start), not a lock. A
superseded `TIMEOUT` note's `next:` hint goes into your progress entry so the knowledge
survives.

Use `jq` so the file stays valid, and never rewrite the whole ledger by hand:

```bash
cd /Users/mikee/ai-town
jq --arg id US-004 --arg n "CLAIMED ralph $(date -u +%FT%TZ)" \
  '(.userStories[] | select(.id==$id)).notes = $n' \
  scripts/ralph/prd.json > /tmp/prd.json && mv /tmp/prd.json scripts/ralph/prd.json
```

## 3. Confirm it is actually open

Parts of any slate may already be shipped. Run the story's `acceptanceCriteria` before
touching code. If they already pass, set `passes: true` with the evidence in `notes`,
write the progress entry, commit the bookkeeping, and stop — do not rebuild working code.

## 4. Reproduce

Reproduce the defect or missing behaviour before fixing it: open
`https://aitown.tv/?mode=tv&ch=<N>` (camera pills **Cinema / Diorama / Close**; add
`?minute=<0-1439>` and `?day=<n>` to render any hour of the town day) or run the local
build at `http://localhost:5173`. The story names its defect ID and reference channels. If
you cannot reproduce it, say so in `notes` and leave the story for another iteration —
never "fix" a guess.

## 5. Implement

Touch the files the story names, in the existing style: procedural geometry and GLSL in
code, no new frameworks, no external 3D library, no asset pipeline. Implement the
acceptance thresholds as written — they are the definition of done, not suggestions. Do
not expand scope into neighbouring stories.

## 6. Verify locally

Run the gates that cover your change:

```bash
cd /Users/mikee/ai-town
npx tsc --noEmit                                              # always
npm test -- src/geo/stage3d/stage3d.test.ts                   # any stage3d change
npx jest convex/geo/living.test.ts                            # any convex change
npm run build                                                 # always
```

Add the regression test the story asks for. Never weaken an assertion, skip a test, or
suppress a type error to go green. A typecheck alone is not verification of a behaviour.

## 7. Deploy and verify live

Frontend-only stories: build locally, rsync `dist/` to mikee-eq, restart `aitown-web.service`.
Backend stories: the full runbook below. Then verify on the live site at the channel,
camera mode and hour the story names, with 0 console errors and 0 failed requests. If the
box is past 00:50 when you get here, land the single live check and record — do not widen
verification into a tour of other channels.

The public origin is **mikee-eq**, not spark. Build on this Mac, push `dist/` to mikee-eq, and
restart the web service there:

```bash
cd /Users/mikee/ai-town
npx tsc --noEmit && npm test -- src/geo/stage3d/stage3d.test.ts && npm run build
# keep a rollback of the live build
ssh mikee-eq 'cd ~/ai-town && rm -rf dist.bak-last && cp -a dist dist.bak-last'
rsync -az --delete dist/ mikee-eq:~/ai-town/dist/
ssh mikee-eq 'systemctl --user restart aitown-web.service && \
  systemctl --user is-active aitown-web.service aitown-tunnel.service'
# the served bundle hash must match the local build
grep -o 'assets/index-[a-z0-9]*\.js' dist/index.html
curl -s https://aitown.tv/ | grep -o 'assets/index-[a-z0-9]*\.js'
```

Do **not** deploy to spark. Spark's `~/ai-town/src/geo` is stale and its build fails on peer
work, so a spark deploy burns the iteration for nothing.

If the page answers but every channel hangs on "Tuning into CH nnnn", the frontend is fine —
check the backend first: `ssh mikee-eq 'docker ps | grep convex-backend'` and
`ssh mikee-eq 'docker events --since 10m --filter container=aitown-convex-backend'`. An `oom`
plus `die exit=137` means the 3.4 GB database does not fit the container's memory limit; that is
an infrastructure fault, not a story bug — say so in `notes` and do not touch physics code.

Story that also touches `convex/geo/`:

```bash
rsync -av convex/geo/  mikee-eq:~/ai-town/convex/geo/
ssh mikee-eq "export PATH=\$HOME/.nvm/versions/node/v22.23.3/bin:\$PATH; cd ~/ai-town && \
  script -qec 'npx convex deploy --env-file ~/.aitown-selfhost.env -y' /dev/null && \
  npx convex run --env-file ~/.aitown-selfhost.env geo/life:migrateAll '{}' && \
  npm run build && systemctl --user restart aitown-web.service && \
  systemctl --user is-active aitown-web.service aitown-tunnel.service"
```

Remote logs: `ssh mikee-eq "journalctl --user -u aitown-web -n 20 --no-pager"` and
`ssh mikee-eq 'docker logs aitown-convex-backend --tail 25'`.

## 8. Record, commit, and end the iteration

Same iteration, before stopping:

- `scripts/ralph/prd.json` — `passes: true` and `notes` becomes one line:
  `DONE <date> — <what shipped> — <gates> <live channel/camera/hour>`. Genuinely blocked:
  keep `passes: false` and set `notes` to
  `BLOCKED <date> — <exact blocker> — <what the next agent needs>`.
- `scripts/ralph/progress.txt` — **append** (never replace):

```
## <ISO date/time> - <BACKLOG> <ID>
- What was implemented, files changed
- Gates run, with results; live channel + camera + hour verified
- Not verified: <anything you could not check>
- **Learnings for future iterations:** patterns, gotchas, context
---
```

  If you learned something **general and reusable**, also add it to the
  `## Codebase Patterns` section at the top of `progress.txt` (create it if absent).
  Story-specific detail does not go there.
- `agent-stories/PROGRESS.md` — prepend an entry: story ID, 1–3 sentences on what
  changed, gates with results, live channel/camera/hour, and what you did **not** verify.
- The backlog file — tick only the `- [ ]` accept boxes you actually demonstrated.
- Commit subject `<BACKLOG-ID>: <title>` (e.g. `CHARACTER_STORIES F1: end the bald-scalp
  bug`), body with the gates and the live check. Never commit a red gate.

Only update `scripts/ralph/CLAUDE.md` or a nearby instruction file if you found
**genuinely reusable** knowledge for that directory — no story detail, no debugging notes.

Then reply. `ralph.sh` re-reads `prd.json` after every turn, so the ledger — not your
wording — decides whether the loop is finished.

## Housekeeping (part of the protocol, not a separate file)

**Progress entries carry learnings, not a changelog.** The "Learnings for future
iterations" line is the most valuable thing you leave behind: patterns you discovered,
gotchas that cost you time, and context the next agent cannot re-derive cheaply. One
iteration reads only git history, `progress.txt` and `prd.json` — write for that reader.

**Consolidate reusable patterns** into the `## Codebase Patterns` section at the top of
`scripts/ralph/progress.txt` (create it if absent). Examples of what belongs:

```
## Codebase Patterns
- Aggregations read through `sql<number>` templates, never string-built SQL
- Migrations always use `IF NOT EXISTS`
- Types exported from actions.ts are what UI components import
```

Only general, reusable knowledge goes there — never story detail, and never a second
copy of something already in this file.

**Instruction files** (`scripts/ralph/CLAUDE.md`, a nearby `AGENTS.md`) get updated only
for genuinely reusable knowledge about that directory:
- good: "when modifying X, also update Y to keep them in sync"; "this module routes every
  API call through Z"; "tests here need the dev server on PORT 3000"
- bad: story-specific implementation detail, temporary debugging notes, anything already
  in `progress.txt`

**Quality requirements for the commit:** every check covering the change passes, no
broken code is committed, the diff stays focused and minimal, and it follows the existing
patterns. Tests, assertions, types and error handlers keep their strength — never weaken
one to go green.

## Stop condition

- **This iteration** ends after one story, recorded and committed, or after a TIMEOUT /
  BLOCKED note. A per-story timeout is not a loop stop.
- **The loop** is stopped by `ralph.sh` when no `passes: false` story remains. If that is
  already true when you finish, also reply with `<promise>COMPLETE</promise>`.
- Never stop with "let me know which one is next", and never stop because a story is hard.

## Hard rules

1. **Nothing fabricated.** Every resident, place, relationship and number comes from real
   rows (`townsfolk`, `geoChats`, `geoMemories`, `feedPosts`, `townEvents`, Open-Meteo,
   real OSM places). Strip invented names from LLM output.
2. **Cost discipline.** Background cron LLM work uses `priority: 'batch'` and the `fast`
   tier; never fan out per-resident LLM work across all 1,620 in one tick.
3. **Do not break what works.** Keep `geo/queries:channels` under Convex's 1,024-key
   object limit, and keep `living.test.ts`, `stage3d.test.ts`, `npm run build` and the
   live site (HTTP 200, 0 console errors) green.
4. **Schema changes** need regenerated Convex types and `geo/life:migrateAll` after deploy
   (idempotent; put your backfill there).
5. **Admin actions stay `ADMIN_TOKEN`-gated** (`convex/geo/admin.ts`); viewer writes stay
   token-free but rate-limited and filtered.
6. **Visuals stay procedural.** No external 3D library, model/GLTF/texture pipeline, or
   post-processing dependency unless the story explicitly says so.
7. **Ask before** outward-facing or destructive actions beyond the runbook (service
   deletes, data wipes). Deploys per the runbook are authorized.

## Final report for this iteration

- **Story:** `<BACKLOG> <ID>` — passed / timeout / blocked (and why).
- **Shipped:** files changed, gates run with results, live channel + camera + hour.
- **Not verified:** stated plainly; an unrun check is never reported as a pass.
- **Ledger:** what `prd.json` now says for that story, and the next story in priority
  order (or "no open stories left").
