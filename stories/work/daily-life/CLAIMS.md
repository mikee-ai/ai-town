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
