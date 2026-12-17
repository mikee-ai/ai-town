# DAILY-LIFE CLAIMS

Append-only. Newest at the bottom. Claims expire after 60 minutes of no `DONE`/`BLOCKED`.
Never edit or delete a row.

Format:

```
CLAIM   | <BRIEF-ID> | <agent-name> | <ISO-8601 UTC> | <files>
DONE    | <BRIEF-ID> | <agent-name> | <ISO-8601 UTC> | <one-line result>
BLOCKED | <BRIEF-ID> | <agent-name> | <ISO-8601 UTC> | <missing capability>
```

Rules:

- One brief per agent at a time.
- Check both the brief ID and every file in the brief's `Owns` list before claiming.
- A `DONE` row must name the acceptance command that passed.
- A `BLOCKED` row must name the exact missing field, query, or capability so the next
  agent does not re-discover it.

| Kind | Brief | Agent | UTC | Files / result |
|---|---|---|---|---|
| DONE | DL-R06-stage0 | freebuff | 2026-12-11T14:20:31Z | role/kind fix; stripped diff empty (geo/verify:planAudit, geo/verify:residentDay, tsc) |
| CLAIM | DL-S3 | freebuff | 2026-12-11T14:35:03Z | convex/geo/living.test.ts |
| DONE | DL-S3 | freebuff | 2026-12-11T14:40:35Z | guard added; 2 Jest suites (16 tests) pass; planAudit five counters 0; tsc 0 |
| CLAIM | DL-S4 | freebuff | 2026-12-11T14:40:35Z | convex/geo/geometry.ts, convex/geo/living.test.ts |
| DONE | DL-S4 | freebuff | 2026-12-11T14:44:02Z | seam fix; idx2/3/4 midnight carry correct; 17 Jest tests pass; audit counters 0; tsc 0 |
| CLAIM | DL-S1 | freebuff | 2026-12-11T14:44:02Z | convex/geo/dayPlan.ts, convex/geo/living.test.ts |
| DONE | DL-S1 | freebuff | 2026-12-11T14:45:11Z | shape sleep text; seed 108; genericSleep 0; 18 Jest tests pass; audit counters 0; tsc 0 |
| CLAIM | DL-R06 | freebuff | 2026-12-11T14:45:11Z | NIGHT_DUTIES[6], SLEEP_AFTER_DUTY.last_of_it, convex/geo/living.test.ts |
| DONE | DL-R06 | freebuff | 2026-12-11T14:50:18Z | Stage 1 three night beats + last_of_it sleep; geo/verify:planAudit idx6 3 justified pairs 0 min; residentDay 4 beats, tail same; nightRoster 240 ledger; Jest 19; tsc 0 |
| CLAIM | DL-R02 | freebuff | 2026-12-11T15:16:24Z | NIGHT_DUTIES[2], SLEEP_AFTER_DUTY.lifer, convex/geo/living.test.ts |
| DONE | DL-R02 | freebuff | 2026-12-11T15:26:31Z | cafe-close cause; car/kitchen beats; lifer sleep; planAudit idx2 2 justified pairs 0 min; residentDay no hole; nightRoster 180 kitchen; Jest 21; tsc 0; verifyDay thought via qwen2.5:3b at 127.0.0.1:11435 |
