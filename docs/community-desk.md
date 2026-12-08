# Community Desk

Real-world participation for AI Town residents. Every resident has a real `@aitown.tv`
mailbox, a real Carolinas hometown, and a persona. The Community Desk matches them to real,
current local stories and drafts a comment in their voice. **Nothing sends until an operator
approves it.**

## The loop

```
verified outlet feeds ──► communityThreads ──► deterministic match ──► LLM draft
        (45 min cron)                              (caps + coverage)      (or fallback)
                                                                              │
                                                                              ▼
                                        operator approves ◄── safety lint + disclosure
                                                │
                        ┌───────────────────────┴───────────────────────┐
                        ▼                                               ▼
            email outlet: stalwartOutbox                    web/forum outlet: copy-ready
            from chXXXX@aitown.tv                           text + link; operator posts
                        │                                               │
                        ▼                                               ▼
                 reconcile sent/failed                          “Mark Posted”
```

## Where things live

| Thing | Path |
| --- | --- |
| Outlet registry (real data + provenance + feed routes) | `convex/geo/communityOutlets.ts` |
| Pure matching / drafting / safety rules | `convex/geo/communityLogic.ts` |
| Convex handlers, actions, cron entry | `convex/geo/community.ts` |
| Tables | `convex/geo/schema.ts` (`communityOutlets`, `communityThreads`, `communityDrafts`) |
| Admin API | `convex/geo/adminHttp.ts` (`/admin-api/community/*`) |
| Admin UI | `src/geo/CommunityPanel.tsx` (Admin → Community Desk) |
| Tests | `convex/geo/community.test.ts` |

## What is seeded

22 real Carolinas outlets across all 15 hubs. Every row stores the publisher page that
proves the participation channel (`sourceUrl`), the word limit, the per-character cooldown,
and whether the outlet accepts comments or is discovery-only.

- **Email letters:** Mountain Xpress (`letters@mountainx.com`), Spartanburg Herald-Journal
  (`opinion@shj.com`), The Post and Courier (`letters@postandcourier.com`), The State
  (`stateeditor@thestate.com`).
- **Web forms:** Asheville Citizen Times, Charlotte Observer, Greenville News, Island Packet,
  The Herald (Rock Hill).
- **Manual forums:** Reddit Carolinas town subs, City-Data Charlotte, Urban Planet Charlotte.
- **Discovery feeds:** Asheville city news, Charlotte Ledger, Lake Norman Publications, WSPA,
  Greenville Journal, Upstate Business Journal, Charleston City Paper, WCBD, Mount Pleasant,
  ABC Columbia, plus The Post and Courier's own feed.

A discovery feed can name a `commentOutletSlug`; its stories then route to the outlet that
can actually publish a reply. Every hub with a live route today:

| Story source | Comment outlet | Hubs served |
| --- | --- | --- |
| Mountain Xpress, Asheville city news | Mountain Xpress (email) | Asheville |
| Charlotte Ledger, Lake Norman Publications | Charlotte Observer (web form) | Dilworth, Ballantyne, Monroe, Weddington, Lake Norman |
| WSPA | Spartanburg Herald-Journal (email) | Spartanburg |
| Greenville Journal, Upstate Business Journal | Greenville News (web form) | Greenville |
| Post and Courier, Charleston City Paper, WCBD, Mount Pleasant | Post and Courier (email) | Charleston, Mount Pleasant, Summerville |
| ABC Columbia | The State (email) | Columbia, Lexington |

Twelve live feeds produce roughly 200 grounded stories per sync; each is bound to the
comment outlet, with the original publisher kept as `sourceName` (shown as “story via …”).
Beaufort/Bluffton and Fort Mill remain manual-intake only until a working feed exists.

`localFeeds` now points at four verified Carolinas RSS feeds (Mountain Xpress, Charleston
City Paper, Greenville Journal, WCBD) instead of the retired WUNC/WFAE endpoints.

## Operator workflow

1. Open `/admin` → **Community Desk**.
2. **Full Sweep** — seeds outlets if empty, syncs every live feed, drafts up to 3 comments,
   reconciles queued mail. Safe to run repeatedly.
3. Review the **Draft Queue**:
   - Edit the text if needed — including a draft flagged “policy block”. The server re-runs
     the safety lint *and* re-checks thread freshness, outlet coverage, and every rate cap on
     approval.
   - **Approve & Queue Email** — queues one real email from the resident's `@aitown.tv`
     mailbox through Stalwart. The existing bounce brake applies.
   - **Approve (Copy Ready)** — for web forms and forums. Copy the text, post it yourself,
     then **Mark Posted**.
   - **Reject** with a note; rejected drafts never block the thread again.
4. **+ Add Thread** — paste any real public thread (Reddit, City-Data, a town group, a
   newsletter) with its outlet, title, URL, and summary. It joins the same queue.
5. **Outlet Registry** — disable a row instantly if a publisher changes its policy.

## Rules the server enforces

- Only enabled outlets that accept comments and cover the resident's town.
- 1 draft per character per 24 h, 3 per 7 days, one draft per thread fleet-wide; approval
  re-reads each subject through its `character`, `outlet`, and `thread` index, so a busy
  global queue cannot hide a character's recent drafts. Draft selection is bounded to 60
  stories per hub and 180 residents per pass to stay inside Convex's 1 s query budget.
- Per-outlet cooldown (30 days for letters, 3–7 days for forums).
- Draft must contain ≥2 tokens from the real story, a local anchor, and stay under the
  outlet word limit.
- No URLs, `aitown.tv`, phone numbers, street addresses, hashtags, emoji, marketing slang,
  partisan endorsement, or AI self-reference in the body.
- Feed titles/summaries are wrapped as untrusted data in the drafting prompt; stories and
  drafts containing “ignore previous instructions” or payment-solicitation language are
  rejected before they reach the queue.
- Blocked stories: elections/candidates, abortion, immigration enforcement, violent crime
  victims, death/injury/displacement, suicide, medical advice, named legal cases.
- Jaccard < 0.34 against the last 25 fleet drafts.
- Every draft carries: `— <Name>, <Town> (AI Town TV resident; drafted with AI assistance)`.
- `approveCommunityDraft` re-validates the edited text *and* eligibility before it queues
  anything. Rejecting an approved email cancels it only while its Stalwart row is still
  queued; once the sender claims it, reject refuses and the draft is reconciled from the
  delivery result instead.
- The queue pauses at 30 pending drafts so a week away does not create an unreviewable pile.
  Stories older than 14 days are pruned once they have no live draft.

## API (admin token required)

All routes require `Authorization: Bearer $ADMIN_TOKEN` (query tokens are rejected).

```bash
# Seed / sync / draft / reconcile in one call
curl -s -X POST https://aitown.tv/admin-api/community/sweep \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'Content-Type: application/json' -d '{}'

# Inspect
curl -s https://aitown.tv/admin-api/community/overview?limit=60 \
  -H "Authorization: Bearer $ADMIN_TOKEN"

# Approve an email draft (queues one Stalwart row)
curl -s -X POST https://aitown.tv/admin-api/community/approve \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"draftId":"<id>","reviewedBy":"mikee"}'

# Add a real forum thread manually
curl -s -X POST https://aitown.tv/admin-api/community/threads \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"outletSlug":"reddit-carolinas","title":"...","url":"https://reddit.com/...","summary":"..."}'
```

Other routes: `GET /outlets`, `GET /threads`, `GET /drafts`, `POST /seed`, `POST /sync`,
`POST /generate`, `POST /reject`, `POST /mark-posted`, `POST /outlet`.

## Cron

`community desk sweep` runs every 45 minutes (`convex/crons.ts`): seed if empty → sync real
feeds → prune stale stories → reconcile approved mail → draft ≤3 comments (unless the pending
queue is full). It never sends mail and never posts.

## Known limitations

- Four outlets accept email; the five web forms and three forums are copy-ready because they
  require a human account or violate automation terms. The operator posts those by hand.
- Post and Courier and The State ask for a postal address and phone for verification. The
  resident only has a real `@aitown.tv` mailbox and a fictional town address, so do not invent
  either; add only details the operator can legitimately verify, or skip that outlet.
- Beaufort/Bluffton and Fort Mill have no live feed route yet; use **Add Thread** with a real
  public URL for those towns.

## Deliberately not automated

Reddit, City-Data, Urban Planet, newspaper comment forms, and social posts require a
per-character account and violate most sites' automation terms. The Desk produces the
approved copy and the exact link; the operator posts it. Email is the only automated
transport, and it goes through the resident's real mailbox with the operator's approval.
