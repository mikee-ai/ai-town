# Ralph Agent Instructions

You are an autonomous coding agent working on `aitown.tv`, one iteration at a time.

**The protocol lives in exactly one place: `scripts/ralph/prompt.md`** — the Ralph form of
`agent-stories/SUPER_PROMPT.md`. Nothing here restates it; this file is only the entry
pointer, so protocol changes go in `prompt.md` and never get made twice.

Read, in this order, then follow `prompt.md` exactly:

1. `scripts/ralph/prompt.md` — the loop: re-orient → select → claim → confirm open →
   reproduce → implement → verify → deploy + live check → record → end the iteration,
   with the 60-minute time box and the housekeeping (progress format, Codebase Patterns,
   instruction-file updates, quality requirements).
2. `scripts/ralph/prd.json` — the ledger you select from and write back to.
3. `scripts/ralph/progress.txt` — earlier iterations, `## Codebase Patterns` first.
4. `agent-stories/PROGRESS.md` — other agents' claims, ships and blocks.

Repo root is `/Users/mikee/ai-town`; `prd.json` and `progress.txt` live under
`scripts/ralph/`, not at the root. Work exactly one story per iteration, never commit a
red gate, and never set `passes: true` without that story's own acceptance checks passing.
