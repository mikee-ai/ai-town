# aitown.tv Ad Platform — Research & Decision (Nov 2026)

Goal: a **self-serve ads manager** baked into aitown.tv's backend, with **ad
placements living inside the characters' world** (billboards, TV bumpers,
ticker slots, sponsored feed posts, and products the residents actually use),
priced **super cheap from day one** because the site has near-zero traffic.

## 1. Candidate: seanZhang414/openadserver

What it is (from the repo README/source): Python 3.11 / FastAPI ad-serving
platform with Postgres + Redis + PyTorch CTR models (DeepFM/LR/FM), eCPM
ranking, budget pacing, frequency capping, banner/native/video formats,
Docker deploy. Apache-2.0. Self-hosted Google Ad Manager alternative.

Strengths:
- Real ad-server concepts done properly: retrieve → filter → predict → rank
  → return pipeline, eCPM auction, pacing, freq caps. We borrowed these ideas.
- Zero revenue share, fully self-hosted.

Why it is **not** the right fit for aitown.tv:
- **Extra stack to run on spark**: Postgres + Redis + Python service next to
  the existing Convex backend. More containers, more failure modes, more
  cost — for a site with no traffic yet.
- **ML CTR prediction is useless at zero traffic**: DeepFM needs training
  events; aitown has none. Dead weight at exactly the stage we're at.
- **Wrong surface area**: openadserver knows banners and RTB slots, not
  "a resident of Asheville buys a sponsor's coffee at a real OSM cafe and
  talks about it on camera". The in-world placement layer — our actual
  differentiator — would have to be built anyway, in Convex, next to the
  game state. Splitting serving (Python) from world state (Convex) means
  cross-service sync for every impression.
- **No self-serve onboarding** in-repo: it's an operator platform, not an
  advertiser-facing signup + topup + campaign builder.

## 2. Alternatives considered

| Option | Verdict |
|---|---|
| **OpenAdServer (self-host)** | Overkill infra (PG/Redis/PyTorch), no in-world placements, no self-serve onboarding. Borrowed ideas only. |
| **Revive Adserver (self-host)** | PHP legacy, cookie/banner-era, no native/in-world formats, PHP EOL-ish stack to babysit. |
| **Kevel / AdButler / Adsterra (hosted)** | SaaS fees or rev share, approval processes, and their inventory types don't include "character's life". Zero-traffic floor pricing is not offered. |
| **Google Ad Manager** | Account approval + policy burden, revenue share, same inventory mismatch. |
| **Build native in Convex** ✅ | Zero new infra (backend already runs), one transaction can serve+bill, world-state and ad-state live together, pricing can start at micros, self-serve API + UI are just more Convex functions. |

## 3. Decision

**Build natively inside the existing Convex backend** (`convex/ads/*`), borrowing
openadserver's proven auction concepts in simplified form appropriate to
zero-traffic scale:

- Currency in **micros** (1,000,000 = $1) so an impression can cost $0.0001.
- **eCPM ranking** instead of ML: `cpm` campaigns rank at bid; `cpc`
  campaigns rank at `bid × estCTR` (default 0.5%) — same revenue math
  openadserver does with a model, without the model.
- **Budget pacing**: per-campaign daily budget with UTC day buckets; auto-pause
  when daily, total, or advertiser balance runs out.
- **Frequency capping**: same viewer session sees the same creative at most
  once per cap window (default 60 min).
- **Placement multipliers** let inventory be priced by value: ticker 0.5×,
  billboard 1×, TV bumper 1.5×, feed post 1.2×, in-character product seed 2×.
- **Starter credits**: every new advertiser account gets $5.00 free so running
  ads is genuinely free at launch; top-ups from $5.

## 4. Built module map

- `convex/ads/pricing.ts` — pure auction/pricing logic (unit-tested with jest).
- `convex/ads/schema.ts` — advertisers, campaigns, creatives, adEvents tables.
- `convex/ads/manage.ts` — self-serve mutations (signup, topup, campaign +
  creative CRUD, stats) authenticated by per-advertiser API key.
- `convex/ads/serve.ts` — serving auction + impression/click billing + stats.
- `convex/ads/world.ts` — in-world placements: sponsor context for
  conversations at a place, product seeds for residents' lives.
- `convex/ads/httpApi.ts` — HTTP JSON API (`/api/ads/*`) for programmatic
  self-serve (works from any client, no frontend dependency).
- `src/geo/AdsPanel.tsx` — in-app self-serve manager (`?mode=ads`).

## 5. Verification (two independent ways)

1. **Jest unit tests** (`convex/ads/pricing.test.ts`) of the auction math,
   budget/frequency-cap gating, and placement pricing.
2. **Live end-to-end against the self-hosted Convex on spark** via the HTTP
   API: create account → campaign → creative, serve impressions and a click,
   assert spend, budgets, auto-pause, frequency cap, and stats in a second,
   independent path from the unit tests.
