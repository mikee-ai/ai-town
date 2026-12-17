# Plan — AI Town Ads Platform (in-world product placement)

Status: approved in chat 2026-12-14 (target = ai-town, Convex-native; money = simulated
ledger with $5 starter credits; all four placement surfaces in v1).

## Context

AI Town · Carolinas is a Convex-backed living simulation with 1,620 residents across 15 real
towns, rendered as a 3D world, a per-resident "TV channel" with a ticker and bumper, and web
panels. Nothing in the repo sells any of that attention: `docs/ADS-RESEARCH.md` decided to
build natively in Convex, and its module map (`convex/ads/*`, `src/geo/AdsPanel.tsx`) does not
exist. A business today cannot buy a billboard, a bumper, a ticker line, a sponsor product the
residents actually use, or a sponsored feed post.

This plan builds that: a self-serve ad platform whose inventory is the town itself, priced in
micros so a day of placement costs cents, with a simulated ledger (no payment provider — the
house rule is open-source/self-hosted only) and a $5 starter credit.

## Goals

Verifiable, binary:

1. `bun test convex/ads/` passes: auction ranking, budget pacing, frequency cap, targeting,
   ledger arithmetic, API-key auth, and creative validation each have a failing-then-passing test.
2. A new advertiser can sign up over HTTP (`/api/ads/signup`), receives a one-time API key and
   $5.00 credit, and can create a campaign + creative and read its stats with that key only.
3. Serving a slot returns the highest-eCPM eligible creative, records one impression, and debits
   exactly `costMicros` from the advertiser balance and campaign spend — all in one mutation.
4. A campaign that hits its daily budget, total budget, or zero balance stops serving with a
   closed reason code (`daily_budget_exhausted`, `total_budget_exhausted`, `balance_exhausted`),
   and a second impression of the same creative in the same 60-minute viewer window is refused
   with `frequency_cap`.
5. All four surfaces read real rows: venue sign/billboard accent + copy in the 3D stage, ticker
   line, TV bumper/lower-third, web panel/feed post, and a resident product seed injected into
   the life prompt.
6. `npx tsc --noEmit` reports no new errors against the baseline captured on this branch.

## Approach

Follow the repo's existing seam: **pure `*Logic.ts` modules (bun:test) + thin Convex wrappers**,
the same shape as `convex/geo/localFeedsLogic.ts` + `localFeeds.ts` and
`convex/geo/adminHttp.ts`.

New module `convex/ads/`:

| File | Job |
|---|---|
| `logic/money.ts` | micros ⇄ dollars, formatting, rounding. Integer cents never floats. |
| `logic/pricing.ts` | placement catalogue + multipliers, eCPM, reserve price, impression cost. |
| `logic/auction.ts` | eligibility filter → rank → pick; frequency cap; pacing; closed reason codes. |
| `logic/manageLogic.ts` | API-key mint/hash/verify, advertiser + campaign + creative validation. |
| `logic/worldLogic.ts` | which venue keeps which sticky sponsor; which resident gets which product seed. |
| `schema.ts` | `adsTables` (advertisers, campaigns, creatives, placements, adEvents, adLedger). |
| `manage.ts` | self-serve mutations/queries (signup, topup, campaign CRUD, stats). |
| `serve.ts` | `serveSlot` mutation (auction + impression + billing, one transaction), `tickerSlot`, `bumperSlot` queries. |
| `world.ts` | `venueSponsorFor(hubSlug, placeId)`, `assignBillboards`, `productSeedFor`. |
| `httpApi.ts` | `/api/ads/*` JSON API, API key in `Authorization: Bearer` only. |

Wiring:

- `convex/schema.ts` — spread `adsTables`.
- `convex/http.ts` — `registerAdsHttpRoutes(http)`.
- `src/geo/NetworkTicker.tsx` — sponsored ticker items, visually labelled `SPONSORED`.
- `src/geo/TvChannelView.tsx` — sponsored bumper/lower-third overlay.
- `src/geo/stage3d/scenes.ts` + the venue clone options — sponsored sign accent + copy.
- `convex/geo/life.ts` — `sponsor="..."` line in the pulse prompt, only for residents at a
  sponsored venue, capped at one per resident per town day.
- `src/geo/AdsPanel.tsx` — `?mode=ads` manager (signup, campaigns, creatives, stats), talking to
  `/api/ads/*` with the key held in `localStorage`.
- `src/geo/TownPanel.tsx` (or its router) — the `?mode=ads` entry.

Prices follow `docs/ADS-RESEARCH.md`: micros currency, eCPM ranking, cpm bids at bid, cpc bids
at `bid × 0.5% × 1000`, placement multipliers ticker 0.5, lower-third 0.8, billboard 1.0,
feed post 1.2, venue sign 1.2, TV bumper 1.5, product seed 2.0.

## Verification

```
bun test convex/ads/                 # pure logic: pricing, auction, caps, ledger, auth
npx tsc --noEmit                     # no new type errors vs the baseline
curl -s localhost:3210/api/ads/signup -d '{"name":"...","email":"..."}'
```

Convex functions are not deployed by this work (a deploy is an outward-facing action and needs
your go-ahead), so `serve.ts`/`manage.ts` are verified by typecheck plus the pure logic they
call, and the HTTP API is verified only once you run `convex dev`.

## Risks + mitigations

1. **`convex/schema.ts` is one line of spread** — low merge risk; the work happens on
   `feat/ads-platform` in a separate worktree so the other session's 127 dirty files are untouched.
2. **Billing bugs** — integer micros only, one mutation per impression, ledger row written with
   the balance after it, and a test that asserts `balance + spend === credits`.
3. **Fake-feeling placements** — the product seed is opt-in per campaign, capped at one per
   resident per day, and always disclosed on the ticker/bumper as `SPONSORED`.
4. **Zero traffic** — no ML ranker, no auction history assumptions; a constant 0.5% CTR estimate
   and a reserve price keep the maths honest and explainable.
5. **3D sign wiring** — `scenes.ts` already builds a signboard with `signAccent`; the sponsor only
   overrides accent + copy, so a failed lookup renders the venue exactly as it does today.

## Out of scope

- Real payments (BTCPay/Stripe), invoices, tax. Simulated ledger only.
- Advertiser-facing approval workflow, disputes, refunds.
- Click tracking from the 3D world (clicks are recorded on the web panel/feed only).
- A production Convex deploy.
