# AI Town TV · Carolinas — Agent & Deployment Reference

> **Domain Notice (Updated 2026-11-24):** This project moved from `https://matrix.mikee.ai/` (and `https://matrix-site.mikee.ai/`) to **`https://aitown.tv/`** (and **`https://aitown.tv/`**). Always use `aitown.tv` / `aitown.tv` in all configs, links, metadata, and verification checks.

## Production URLs & Routing
- **Primary Site:** `https://aitown.tv/` (also `https://www.aitown.tv/`)
- **Convex Client API:** `https://aitown.tv` (`^/(api|version|ws)(/|$)` -> `http://127.0.0.1:3210`)
- **Convex HTTP Actions:** `https://aitown.tv` (`http://127.0.0.1:3211`)
- **Static Frontend Origin:** `http://127.0.0.1:8808`

## Services on `spark`
- **Cloudflare Tunnel:** `aitown` (`bb56cf77-e704-4829-b3c6-88376c929607`)
  - Config: `/home/mikeshattuck/.cloudflared/config-aitown.yml`
  - Systemd unit: `systemctl --user status aitown-tunnel.service`
- **Frontend Static Server:**
  - Systemd unit: `systemctl --user status aitown-web.service`
  - Build command: `npm run build` (reads `.env.production` with `VITE_CONVEX_URL=https://aitown.tv` and `VITE_CONVEX_SITE_URL=https://aitown.tv`)
- **Convex Backend:**
  - Compose file: `/home/mikeshattuck/ai-town/docker-compose.aitown.yml`
  - Containers: `aitown-convex-backend`, `aitown-convex-dashboard`
  - Origins: `CONVEX_CLOUD_ORIGIN=https://aitown.tv`, `CONVEX_SITE_ORIGIN=https://aitown.tv`

## Town voice (speech bubbles + TTS)
- The 3D stage draws each speaker's current line above their head. Live `geoChats` transcripts play line by line; nearby chatting pairs use short, coherent ambient exchanges, and a resident chatting alone reads as a phone call.
- Preferred audio is `api.mikee.ai/voice` through the Convex HTTP action `POST /voice/tts`. The action reads `MIKEE_VOICE_API_KEY`, or `LLM_API_KEY` when that is unset. Browser speech is the fallback, so a missing key still speaks, just plainer.
- Set a dedicated key with `npx convex env set MIKEE_VOICE_API_KEY <key>`. Never put the voice key in a `VITE_` variable.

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
