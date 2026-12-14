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
| 9 | `/api/ads/*` — signup, topup, campaign, creative, status, stats, serve, click | `tsc` + `curl` after `convex dev` | code done, **not run** (no deployment) |
| 10 | Ticker line, TV lower third, venue sign accent, product seed, `?mode=ads` manager | `tsc`, `bun test convex/ads` | code done, **UI not viewed** (HEAD cannot build) |

## Known gaps

- **The frontend cannot build at HEAD.** `src/geo/GeoApp.tsx` imports ten components
  (`WebApp`, `TownForum`, `ChannelGuide`, `MapCanvas`, `MultiCamView`, `RecapsPanel`,
  `StreamChat`, `TeaserCard`, `PollsPanel`, `GeoRadarMiniMap`) that exist only as untracked
  files in the other working tree. `tsc` reports 3,940 errors before and after this work.
  Nothing visual here has been seen; the branch must be rebased onto those files to run.
- **No production deploy.** `convex dev` needs `CONVEX_DEPLOYMENT`; none is set in this
  worktree, so no Convex function or HTTP route has executed. The pure logic is unit-tested.
- **`/api/ads/serve` is public and unauthenticated.** Rotating `viewerKey` values can bill a
  campaign's budget. The fix is a signed slot token or an internal-only serve path.
- **Click tracking is web-only.** A click in the 3D world is not billable.
- **`convex/_generated/api.d.ts` is hand-edited** to include the ads modules, because codegen
  needs a deployment. The next `convex dev` regenerates the same entries.

## Not built

Payments of any kind (the ledger is simulated), refunds, disputes, advertiser approval
workflow, per-impression reporting exports, a venue-sign headline (the sign takes the
sponsor's accent colour only).
