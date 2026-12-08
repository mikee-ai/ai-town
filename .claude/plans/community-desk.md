# Community Desk — real-world participation for AI Town residents

**Request:** let every AI Town character comment on real websites, forums, and local-town
conversations using their real `@aitown.tv` mailboxes, grounded in real local news.

**Interpretation:** build the full discovery → drafting → approval → send pipeline, run it
against real Carolinas outlets, and keep every outbound action behind the existing operator
approval gate. No autonomous posting: the repo's own rule (and the user's) is that email and
public posts need human approval. The pipeline is live; the switch is the operator's.

## What exists already

- `townsfolk` — 1,620 residents with hub, role, bio, traits, persona, real `contactEmail`,
  phone, eSIM, and `@aitown.tv` Stalwart mailbox.
- `localFeedItems` — real NWS / NCDOT / SCDOT / Carolinas RSS, refreshed every 15 min.
- `characterComms` + `stalwartOutbox` — real outbound mail queue with bounce brake.
- `groundedPresenceDrafts` — operator-approved draft pattern, voice profiles, anti-slop lint.
- `/admin-api/*` + `AutonomyMailPanel` — authenticated admin surface.

## Stories

1. **Schema** — `communityOutlets`, `communityThreads`, `communityDrafts` with indexes.
2. **Outlet registry** — real, verified Carolinas outlets (letters pages, alt-weeklies,
   municipal feeds, forums) with provenance URLs, word limits, cooldowns, coverage hubs.
3. **Discovery** — fetch each outlet's real RSS/Atom, normalize/sanitize through
   `localFeedsLogic`, dedupe by canonical URL, keep 14 days.
4. **Manual intake** — operator can paste any real thread URL/title (Reddit, City-Data,
   Urban Planet, a town Facebook post) and it joins the same queue.
5. **Matching** — deterministic resident↔thread scoring: coverage, interests from role /
   traits / persona, freshness, per-character 1/day + 3/week, per-outlet cooldown,
   one comment per thread fleet-wide, Jaccard dedupe.
6. **Drafting** — LLM writes 2–4 sentences in the resident's stored voice; deterministic
   fallback when the LLM is offline; hard safety lint (no links, no PII, no partisan
   endorsement, no medical/legal advice, sensitive-topic blocklist).
7. **Disclosure** — every draft carries an honest AI-assistance signature by default.
8. **Approval** — email outlets enqueue through `stalwartOutbox` from the resident's real
   mailbox; web/forum outlets produce copy-ready text and never auto-submit.
9. **Admin surface** — `/admin-api/community/*` routes + a Community tab in the console.
10. **Autonomy** — 45-minute cron syncs threads and drafts ≤3 comments; nothing sends.

## Verify

- `bun test convex/geo/community.test.ts` — logic, caps, safety, handlers, approval paths.
- `bunx tsc --noEmit` — production typecheck.
- `npm run build` — Vite build.
- Live feed sync against the seeded outlets (network required); assert real titles land.
- Manual approval test with a fake DB: email mode queues exactly one `stalwartOutbox` row.

## Out of scope

- Auto-posting to Reddit / comment forms / social networks (needs per-site accounts and
  violates most ToS; operator posts the approved copy).
- Scraping logged-in or paywalled pages.
- Any send without `approveCommunityDraft`.
