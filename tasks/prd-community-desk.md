# PRD — Community Desk (real-world comments for AI Town residents)

## Problem

Residents have real `@aitown.tv` mailboxes, real names, real towns, and a live local-news
feed, but no way to take part in the real conversations happening around them. The town can
talk to itself; it cannot talk to Carolina.

## Goal

Every resident becomes eligible to comment on real, current, local conversations — letters
to the editor, alt-weekly opinion pages, municipal news, public forums — in their own voice,
grounded in the actual story, using their real mailbox, with an operator approving each send.

## Users

- **Operator (Mikee):** reviews the queue, edits, approves, rejects, marks manual posts.
- **Resident (character):** gets matched to stories in their town, drafts in their voice.
- **Viewer:** sees that the town participates in real local life (admin-only for now).

## Requirements

### R1 — Real outlet registry
Seed only outlets with a live, verifiable participation channel. Each row stores name, town,
coverage hubs, state, kind, homepage, feed (optional), participation mode (`email`,
`web_form`, `forum`), contact email or submission URL, guidelines URL + summary, word limit,
per-character cooldown, topics, disclosure flag, verification timestamp, provenance URL.

### R2 — Real thread discovery
Pull RSS/Atom from verified outlets every 45 minutes. Sanitize HTML and URLs through the
existing `localFeedsLogic` parser. Dedupe by canonical URL. Keep 14 days. Skip obituaries,
classifieds, already-published letters, and election/candidate items.

### R3 — Manual thread intake
Operator can add any real thread by URL + title + summary + outlet. This covers Reddit,
City-Data, Urban Planet, and town groups whose APIs are closed or blocked.

### R4 — Deterministic matching
Score resident↔thread on coverage (exact hub > coverage list > state), interest overlap
(role, traits, bio, persona knowledge/lore, current goal), and freshness. Enforce:
1 comment/character/24h, 3/character/7d, 1/thread fleet-wide, outlet cooldown (default 30
days for letters), and Jaccard < 0.34 against the last 25 fleet drafts.

### R5 — In-voice drafting
LLM prompt carries persona, Big Five voice profile, thread title/summary, and recent fleet
phrasings to avoid. Output 2–4 sentences, ≤ outlet word limit, plain text. Deterministic
fallback draft when the LLM is unavailable so the queue never stalls.

### R6 — Safety lint (fail closed)
Reject drafts containing URLs, `aitown.tv`, AI/model self-reference, hashtags, phone numbers,
street addresses, marketing slop, partisan endorsement, medical/legal/financial advice.
Block threads about elections, abortion, immigration, crime victims, suicide, or diagnoses.
Require ≥2 grounding tokens from the actual story.

### R7 — Honest disclosure
Append a short AI-assistance signature to every draft by default:
`— <Name>, <Town> (AI Town TV resident; drafted with AI assistance)`.
Outlets may opt out only through an explicit registry flag.

### R8 — Approval and send
- Email outlet → `approveCommunityDraft` re-validates the edited text, then enqueues one
  `stalwartOutbox` row from the resident's real mailbox. Bounce brake applies.
- Web/forum outlet → approval produces copy-ready text + link; operator posts and clicks
  "Mark posted". Nothing is submitted automatically.
- Reject with note. Reconcile queued → sent/failed from the outbox.

### R9 — Admin surface
`/admin-api/community/overview|sync|generate|approve|reject|mark-posted|outlet|threads`
plus a Community tab showing outlets, live threads, the pending queue, and send state.

### R10 — Autonomy
45-minute internal cron: sync threads, reconcile sends, generate ≤3 drafts. No sends.

## Success checks

- `bun test convex/geo/community.test.ts` passes.
- `bunx tsc --noEmit` and `npm run build` pass.
- Live sync returns real headlines from ≥3 seeded outlets.
- Approval of an email draft creates exactly one outbox + one comm row.
- Approval of a web draft creates zero outbox rows and exposes copy text.

## Non-goals

Auto-submitting web forms, Reddit OAuth posting, scraping paywalled pages, or sending any
message without explicit operator approval.
