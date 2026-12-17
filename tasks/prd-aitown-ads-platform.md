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
| 10 | Ticker line, TV lower third, TV bumper, venue sign accent, product seed, `?mode=ads` manager | `tsc`, `bun test convex/ads`, browser | panel, ticker, lower third and TV bumper seen; venue sign not viewed |

## Known gaps

- **The frontend builds only with the other working tree's files.** The ads branch is rebased
  onto a snapshot of that tree; without it, `GeoApp.tsx` imports ten components that exist
  only there. With the snapshot, `tsc` is clean apart from one missing `postal-mime` type in
  `workers/email-inbound`, and `vite build` succeeds.
- **Click tracking is web-only.** A click in the 3D world is not billable.
- **The venue-sign accent is not visually confirmed.** It needs a resident standing at a venue
  (the slot is enabled only when the stage has an active place). The sticky placement row and
  its billing were checked in the database, including one billed live by the open app.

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
session on the token path. `ADS_SLOT_TOKEN_SECRET` must be set in the deployment itself
(`npx convex env set ADS_SLOT_TOKEN_SECRET ...`); `.env.local` only feeds the CLI and the
self-hosted backend reads nothing from it. With no secret the code fails closed: preview and
serve throw instead of signing or billing. There is no dev fallback, so a missing secret can
never silently turn billing back on. Proven live: with the secret removed from the deployment,
`slotPreview` threw `ADS_SLOT_TOKEN_SECRET is not set; refusing to serve ads`; with it set,
preview and serve worked again. Venue sign: the open app billed a venue_sign impression and
holds the sticky `adsPlacements` row for 6 hours (`billboard:asheville:health-20`); a direct
serve for the same creative in the window returned `billed:false`. TV bumper billed once
through the token path (4,500). Product seed: `residentProductSeed` returned
`sponsor="Proof Trail Pack — …" at "Pisgah Market"` with the SPONSORED label. The venue-sign
accent was not viewed in a browser; only its billing and data row were verified.

Both live-check gaps are fixed on this branch (not yet merged). TV bumper surface:
`TvChannelView` calls `useSponsorship('tv_bumper', hub, { enabled: Boolean(hub) && bumperKey > 0 })`
and paints the winner inside the channel-change bumper overlay with the `SPONSORED` tag and the
creative's accent bar; the network brand and channel lines stay `aria-hidden`. Viewed live in
the preview browser on `127.0.0.1:5199`: a channel change painted `SPONSORED · Pisgah Outfitters
· Trail layers built for the Blue Ridge.` over the bumper card (accent `#ff7a45`), and the
serve for that run recorded a `tv_bumper` impression at 4,500 micros. Product-seed cap:
`applyPulseBatch` (`convex/geo/life.ts`) now hands the delivered seed to
`recordProductSeedImpression` (`convex/ads/serve.ts`), which checks the daily cap, re-checks
eligibility, debits the advertiser, writes the `adsLedger` row and inserts the `product_seed`
`adsEvents` row. Proven live on `asheville:0`: `pulseContext` returned the seed and sponsor
line; after `applyPulseBatch` with that seed, a `product_seed` impression row for
`resident:asheville:0` (4,000 micros, day `2026-12-14`) and a matching spend row (balance
4,993,600) existed; `pulseContext` and `residentProductSeed` then returned no seed
(`daily_seed_used`), while `asheville:1` still got one.

Slot billing churn (fixed after the live check): `useSponsorship` now bills at most one
creative per slot per browser session. It marks the slot as billed in session storage on
the first serve and never bills that slot again in the session, so the preview query
re-running after the serve cannot bill a second creative. The flags clear only when the
serve fetch fails. Verified live on `127.0.0.1:5199`: a fresh viewer on channel change got
 exactly one `tv_bumper` impression (creative `jh7eppqjaw4ngfbhtwfqgcq7mh8m4fc9`, 6,000
micros), and a second channel change in the same session added no second bill.

Payments of any kind (the ledger is simulated), refunds, disputes, advertiser approval
workflow, per-impression reporting exports, a venue-sign headline (the sign takes the
sponsor's accent colour only).

## Demo inventory (all 7 placement kinds)

`convex/ads/seed.ts` (`npx convex run ads/seed:seedDemoAds`) ensures one active advertiser
and one active campaign plus creative for each of the 7 placement kinds: all hubs, $2.00
CPM bids, $1.00 total and $0.50 daily budgets over 30 days, funded with $10 of simulated
credit. It is idempotent: a second run adds what is missing, refreshes the demo copy,
re-arms demo campaigns whose budget or window ran out, and restores the demo credit to
$10. Every impression still goes through the auction, slot token and ledger.

Surfaces for all seven kinds: ticker (`NetworkTicker`), lower third and TV bumper
(`TvChannelView`), venue sign accent (`SimsStage`), product seed (`pulseContext` /
`applyPulseBatch`), billboard (`TownPanel` in the town map view) and sponsored feed post
(`Overview` at the top of the map view's network feed).
