# PRD — AI Town Ads Platform (in-world product placement)

Branch: `feat/ads-platform` (worktree `/Users/mikee/ai-town-ads`, cut from `5f37865`).
Plan: `.claude/plans/aitown-ads-platform.md`. Decision record: `docs/ADS-RESEARCH.md`.

## Problem

AI Town has 1,620 residents, a 3D world, a TV channel per resident with a ticker and a
bumper, and web panels. None of it is for sale: a business cannot buy a sign, a bumper, a
ticker line, a sponsored post, or a product a resident uses, and no money moves.

## Goal

A business signs up with an email, gets $5.00 of credit and an API key, builds a campaign
and a creative over `/api/ads/*`, and its ad appears inside the town via the auction. Every
placement is disclosed as SPONSORED. Spend is exact in micro-dollars and stops when a
budget, a daily cap, or a balance runs out.

## Stories (status on this branch)

| # | Story | Verify | Status |
|---|---|---|---|
| 1 | Money as integer micros; $0.0001 impressions are exact | `money.test.ts` | done |
| 2 | Placement catalogue, multipliers, eCPM, reserve price | `pricing.test.ts` | done |
| 3 | Auction: eligibility, ranking, tie-break, frequency cap, budget pacing, closed reasons | `auction.test.ts` | done |
| 4 | Ledger rows carry the balance after them; credits − spend always balances | `ledger.test.ts` | done |
| 5 | Signup, key mint/hash, campaign and creative validation | `manageLogic.test.ts` | done |
| 6 | Sticky venue sponsor, ticker buckets, one product seed per resident per day | `worldLogic.test.ts` | done |
| 7 | Eastern midnight budget bucket | `day.test.ts` | done |
| 8 | Six Convex tables, self-serve functions, one billing path | `tsc` (convex/ads clean) | done |
| 9 | `/api/ads/*` — signup, topup, campaign, creative, status, stats, serve, click | `tsc` + live `curl` on a local backend | done, run end to end |
| 10 | Ticker line, TV lower third, venue sign accent, product seed, `?mode=ads` manager | `tsc`, `bun test convex/ads`, browser | panel, ticker and lower third seen; venue sign not viewed |

## Known gaps

- **The frontend builds only with the other working tree's files.** The ads branch is rebased
  onto a snapshot of that tree; without it, `GeoApp.tsx` imports ten components that exist
  only there. With the snapshot, `tsc` is clean apart from one missing `postal-mime` type in
  `workers/email-inbound`, and `vite build` succeeds.
- **`/api/ads/serve` is public and unauthenticated.** Rotating `viewerKey` values can bill a
  campaign's budget. The fix is a signed slot token or an internal-only serve path.
- **Click tracking is web-only.** A click in the 3D world is not billable.
- **The venue-sign accent is not visually confirmed.** It needs a resident standing at a venue
  (the slot is enabled only when the stage has an active place). The sticky placement row and
  its billing were checked in the database.

## Verified

Run against the open-source Convex backend (`convex-local-backend`) on `127.0.0.1`, no cloud
deployment: `signup` → `campaign` → `creative` → `serve` → `click` → `stats` over `/api/ads/*`,
with the ledger chain balanced (5,000,000 → 4,999,800 → 4,999,320), a sticky venue-sign row for
6 hours, a frequency cap and hub targeting refusing correctly, and the panel, ticker line and TV
lower third seen in the browser.

Serve is auth-gated now: the preview signs the winning creative, cost and viewer into a
slot token (HMAC-SHA256, 10-minute expiry, `convex/ads/logic/slotToken.ts`), and `serveSlot`
refuses any serve without a token that matches the auction's own pick. A creative also bills
at most once per slot per 30 minutes server-side, so replaying a token or rotating the viewer
key cannot bill again. Verified live: serve with token billed once (1,000), token replay
refused, rotated viewerKey with a fresh valid token billed nothing, unsigned and tampered
serves refused as `invalid_slot_token`, and the TV lower third in the browser billed once per
session on the token path. Set `ADS_SLOT_TOKEN_SECRET` in any real deployment; the code falls
back to a dev-only constant for local runs.

## Not built

Payments of any kind (the ledger is simulated), refunds, disputes, advertiser approval
workflow, per-impression reporting exports, a venue-sign headline (the sign takes the
sponsor's accent colour only).
