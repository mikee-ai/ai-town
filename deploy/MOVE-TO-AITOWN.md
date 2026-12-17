# Move AI Town: matrix.mikee.ai → aitown.tv (runbook)

State as of 2026-11-23: tunnel `aitown` (uuid `bb56cf77-e704-4829-b3c6-88376c929607`)
is live on spark (4 connections). `aitown.tv` is a Cloudflare zone in the same
account (account id `8f6601044146b89997df52e1978538cb`).

## 1. DNS (Cloudflare, done from anywhere with a Zone.DNS:Edit token for aitown.tv)

Create **proxied CNAMEs** (NOT `cloudflared tunnel route dns` — the local cert.pem
is scoped to mikee.ai and creates wrong `*.mikee.ai` records):

- `aitown.tv` → `bb56cf77-e704-4829-b3c6-88376c929607.cfargotunnel.com`
- `www.aitown.tv` → `bb56cf77-e704-4829-b3c6-88376c929607.cfargotunnel.com`

Cleanup: delete the two accidental CNAMEs in the mikee.ai zone:
`aitown.tv.mikee.ai`, `www.aitown.tv.mikee.ai`.

## 2. Spark: tunnel ingress (add aitown.tv hostnames)

Find the aitown tunnel's cloudflared config (likely
`~/.cloudflared/config-aitown.yml` or a systemd user unit
`cloudflared-aitown.service`). Duplicate the matrix.mikee.ai / matrix-site.mikee.ai
ingress rules for the new hostnames:

```yaml
ingress:
  - hostname: aitown.tv
    service: http://localhost:<same port as matrix.mikee.ai rule>
  - hostname: www.aitown.tv
    service: http://localhost:<same port as matrix.mikee.ai rule>
  # + same for matrix-site equivalent port (convex site / frontend)
  - service: http_status:404
```

Restart: `XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user restart cloudflared-aitown`

## 3. Spark: Convex backend origins (docker-compose.aitown.yml)

- `CONVEX_CLOUD_ORIGIN`  → `https://aitown.tv` (or the api host we decide on)
- `CONVEX_SITE_ORIGIN`   → matching site origin
Then `docker compose -f docker-compose.aitown.yml up -d --force-recreate backend`.

Note: Convex storage/file URLs are generated from these origins — existing
uploaded files referenced from old URLs may need re-upload or the old hostnames
kept alive during transition.

## 4. Spark: rebuild frontend

`.env.production`:
```
VITE_CONVEX_URL=https://aitown.tv
VITE_CONVEX_SITE_URL=https://<convex site host>
```
`npm run build`, restart `aitown-serve` (deploy/aitown-serve.mjs, port 8808).

## 5. Verify

- `curl https://aitown.tv/` loads AI Town UI
- App can join/chat (Convex websocket + HTTP actions work)
- Decide whether matrix.mikee.ai keeps serving (transition period) or gets removed
  (delete its DNS records; leave or remove ingress rules).
