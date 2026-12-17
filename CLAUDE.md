# AI Town TV · Carolinas — Agent & Deployment Reference

> **Domain Notice (Updated 2026-11-24):** This project moved from `https://matrix.mikee.ai/` (and `https://matrix-site.mikee.ai/`) to **`https://aitown.tv/`** (and **`https://aitown.tv/`**). Always use `aitown.tv` / `aitown.tv` in all configs, links, metadata, and verification checks.

## Production URLs & Routing
- **Primary Site:** `https://aitown.tv/` (also `https://www.aitown.tv/`)
- **Convex Client API:** `https://aitown.tv` (`^/(api|version|ws)(/|$)` -> spark `192.168.0.111:3210`)
- **Convex HTTP Actions:** `https://aitown.tv` (spark `192.168.0.111:3211`)
- **Ads API:** `https://aitown.tv/api/ads/*` -> spark `192.168.0.111:3211` (the tunnel rule `path: ^/api/ads(/|$)` must come before the `/api` client rule)
- **Static Frontend Origin:** `http://127.0.0.1:8808` on mikee-eq

## Services on `mikee-eq` (public origin)
- **Cloudflare Tunnel:** `aitown` (`bb56cf77-e704-4829-b3c6-88376c929607`)
  - Config: `~/.cloudflared-migrated/config-aitown.yml` (host mikee-eq)
  - Systemd unit: `systemctl --user status aitown-tunnel.service`
  - A second connector runs on spark (`~/.cloudflared/config-aitown.yml`, unit `aitown-tunnel.service` on spark). Both configs must carry the `^/api/ads(/|$)` rule before the `/api` rule; an old rule on either connector makes `/api/ads/*` return intermittent 404s.
- **Frontend Static Server:**
  - Root: `~/ai-town`, served from `dist/` on port 8808
  - Systemd unit: `systemctl --user status aitown-web.service`
  - Deploy source is the `main` branch. Build from a `main` checkout: run `npm ci`, then `npm run build`, then rsync `dist/` to `mikee-eq:~/ai-town/dist/` and restart `aitown-web.service`. The source trees on `mikee-eq:~/ai-town` and `spark:~/ai-town` are synced from `main`; do not build from an old worktree without the ads code. The build reads `.env.production` with `VITE_CONVEX_URL=https://aitown.tv` and `VITE_CONVEX_SITE_URL=https://aitown.tv`.

## Convex backend on `spark`
- Compose file: `~/aitown-convex/docker-compose.yml` (host network; port 3210 client API, 3211 HTTP actions)
- Container: `aitown-convex-backend`; self-hosted env file `~/.aitown-selfhost.env`
- Origins: `CONVEX_CLOUD_ORIGIN=https://aitown.tv`, `CONVEX_SITE_ORIGIN=https://aitown.tv`

## Ads platform
- **Secret:** `ADS_SLOT_TOKEN_SECRET` must be in the Convex deployment env and in `spark:~/.aitown-selfhost.env` so `npx convex deploy --env-file` keeps it. Set it by piping a value through stdin to `npx convex env set ADS_SLOT_TOKEN_SECRET`.
- **Demo inventory:** `npx convex run ads/seed:seedDemoAds '{}'` fills all 7 placement kinds (`billboard`, `venue_sign`, `tv_bumper`, `lower_third`, `ticker`, `feed_post`, `product_seed`). It is idempotent and re-arms exhausted campaigns.
- **HTTP routes:** `/api/ads/*` is served by Convex HTTP actions on spark port 3211. Without the tunnel rule above it returns 404.

## Town voice (speech bubbles + TTS)
- The 3D stage draws each speaker's current line above their head. Live `geoChats` transcripts play line by line; nearby chatting pairs use short, coherent ambient exchanges, and a resident chatting alone reads as a phone call.
- Preferred audio is `api.mikee.ai/voice` through the Convex HTTP action `POST /voice/tts`. The action reads `MIKEE_VOICE_API_KEY`, or `LLM_API_KEY` when that is unset. Browser speech is the fallback, so a missing key still speaks, just plainer.
- Pairs are chosen by scene metres (`wx`/`wz`), not screen pixels, so zoom never changes who talks. Ambient lines prefer the pair's shared work (nurse, cook, teacher…) and often address each other by first name.
- Voice playback lives in `src/geo/voice/useTownVoice.ts`; the handler that tests call lives in `convex/geo/voiceHandler.ts` (route wiring stays in `voiceHttp.ts`).
- Set a dedicated key with `npx convex env set MIKEE_VOICE_API_KEY <key>`. Never put the voice key in a `VITE_` variable.
- Optional hard gate: set the same random `MIKEE_VOICE_PROXY_SECRET` in the Convex env and the static server's env. `/voice/tts` then refuses direct calls to the public Convex URL; the static proxy adds the header. Set both or neither, or voice falls back to browser speech.

## Viewer URL params (QA)
- `?mode=tv|multicam|guide|map`, `?ch=<1-1620>`, `?town=<slug>` — shareable navigation state (rewritten on every nav).
- `?minute=<0-1439>` + optional `?day=<n>` — QA **visual** clock override only. Every view renders that town hour (`minuteOfDay`/`statusAt`/`computeSkyState`), but `tuneIn` heartbeats and all mutations keep real time, and a `PREVIEW HH:MM` chip is shown so it cannot be mistaken for live. Example: `/?mode=tv&ch=110&minute=560` = 09:20 daytime on CH 110.

## Story backlogs (implementation tickets)

All open implementation stories live in `agent-stories/`. Any agent picking up work —
assigned a story or picking one autonomously — starts at
`agent-stories/SUPER_PROMPT.md` § "Where the stories live" (the dispatch table), then
reads its backlog file: `STORIES.md` (A–E), `CHARACTER_STORIES.md` (F–I),
`RENDERING_STORIES.md` (J–O), `ENVIRONMENT_STORIES.md` (J–M),
`WORLD_STREAMING_STORIES.md` (W), `PHYSICS_STORIES.md` (P–T — vehicles, ragdolls,
destruction, collisions, ballistics). Claim in `agent-stories/PROGRESS.md`, one story per
session, record the outcome there. Story IDs are unique per backlog file, not globally —
always cite `<FILE> <ID>`.
