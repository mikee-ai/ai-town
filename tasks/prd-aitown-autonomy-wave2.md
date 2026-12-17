# PRD: AI Town Autonomy Wave 2 (Crash Recovery, DMARC/TLS-RPT Worker Parser, Headless Agent Zero Task + Proxy Env-File, Autonomous Dispatcher & /admin UI)

## 1. Overview
Closes the remaining operational and autonomy gaps inside AI Town (`aitown.tv` + `mikee-eq`): automatic crash recovery for stuck computer jobs and stale Stalwart outbox claims, live DMARC/TLS-RPT report ingestion in the Cloudflare Email Worker, secure `--env-file` per-character proxy injection & headless `mode="task"` execution in `computer_orchestrator.py`, a fail-closed autonomous trigger dispatcher, and an Autonomy & Mail tab in `src/geo/AdminConsole.tsx`.

## 2. User Stories

### US-001: Stuck-Job & Stale-Claim Reclaimer + Stalwart Brake Reset
- Add pure stale detection and `reclaimStaleComputerJobs` in `convex/geo/characterComputers.ts` (reclaims `claimed`/`running` jobs past `timeoutSec + 60s`, marks them `failed` with timeout reason, returns computer to `idle`).
- Add `reclaimStaleStalwartClaims` (`> 10 min` old `claimed` rows returned to `queued`) and `resetStalwartBounceBrake` (resolves open `stalwart_bounce_brake` operatorAlerts row and records reset timestamp in `stalwartOutbox` or settings so claims resume cleanly) in `convex/geo/stalwartOutbox.ts`.
- Wire `POST /admin-api/computer/reclaim-stale`, `POST /admin-api/comms/stalwart/reclaim-stale`, and `POST /admin-api/comms/stalwart/reset-brake` in `convex/geo/adminHttp.ts`, plus scheduled cron intervals in `convex/crons.ts`.
- Add unit tests in `convex/geo/characterComputers.test.ts` and `convex/geo/stalwartOutbox.test.ts`.

### US-002: Cloudflare Email Worker DMARC & TLS-RPT Auto-Ingest
- Create `workers/email-inbound/src/reports.ts` with pure parsers: `parseDmarcXml(xmlText)` (extracting `orgName`, `reportId`, `domain`, `totalMessages`, `spfPassCount`, `dkimPassCount`, `dmarcAlignedCount`) and `parseTlsRptJson(jsonText)` (extracting `orgName`, `reportId`, `domain`, `tlsSuccessCount`, `tlsFailureCount`), plus gzip decompression helper.
- Update `workers/email-inbound/src/index.ts` so mail addressed to `dmarc@aitown.tv` or `tlsrpt@aitown.tv` parses the attached report and POSTs to `https://aitown.tv/admin-api/email/deliverability/ingest` instead of rejecting as unknown resident.
- Add unit tests in `workers/email-inbound/src/reports.test.ts` (`bun test workers/email-inbound/src/reports.test.ts`).

### US-003: Per-Character Proxy Env-File & Headless Agent Zero Task Mode
- Extend `claimNextComputerJob` in `convex/geo/characterComputers.ts` to return `characterEmail` (`chXXXX@aitown.tv`) and any bound device proxy metadata (`proxyUrl` / `egressIp`) from `characterDevices` (if present, without logging secrets).
- Update `scripts/computer_orchestrator.py` so:
  - Per-job proxy env vars (`HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY`) and `AITOWN_LLM_API_KEY` are passed via a `0600` temporary `--env-file` (deleted immediately after `docker run`, never exposed in process `argv`!).
  - `mode="task"` executes a non-interactive Python/LLM task runner inside `agent0ai/agent-zero:latest` (`--entrypoint /usr/bin/python3`) calling `AITOWN_LLM_BASE_URL` (OpenAI-compatible) with the character's workspace + prompt and exiting cleanly with stdout output (never hanging on the web UI).
- Update `scripts/test_computer_orchestrator.py` to test `--env-file` secret isolation and headless `mode="task"` command assembly.

### US-004: Fail-Closed Autonomous Trigger Dispatcher (`scripts/autonomy_dispatcher.py`)
- Create `scripts/autonomy_dispatcher.py` supporting `--once`, `--dry-run`, and `--base-url` (default `http://127.0.0.1:8808`):
  - Inspects character voice profiles (`/admin-api/presence/profile?ch=<N>`) and recent inbound comms (`/admin-api/comms/history?ch=<N>`),
  - Enforces fail-closed guardrails (respects active chronotype window, skips if character already has an active computer job or posted in last 24h),
  - Enqueues a `mode="task"` computer job (`/admin-api/computer/run`) or evaluates a grounded draft via `/admin-api/presence/evaluate` (never auto-publishes externally).
- Create `scripts/test_autonomy_dispatcher.py` (`python3 -m unittest scripts/test_autonomy_dispatcher.py`).

### US-005: `/admin` Console Autonomy & Mail Operations Panel
- Add a clean **"Autonomy & Mail"** tab/panel in `src/geo/AdminConsole.tsx` displaying:
  - Per-Character Computers: recent jobs (`/admin-api/computer/jobs`), reclaim-stale button, and quick "Run Job" form (`ch`, `mode`, `prompt` -> `POST /admin-api/computer/run`).
  - Grounded Local Presence (`# A`): recent drafts & self-check verdicts (`/admin-api/presence/drafts`).
  - Stalwart Outbox & Bounce Brake: queue depth, bounce/complaint rates, tripped badge, and "Reset Brake" / "Reclaim Stale" buttons (`/admin-api/comms/stalwart/health`).
  - DMARC & TLS-RPT Deliverability: health grade, SPF/DKIM/DMARC alignment percentages (`/admin-api/email/deliverability/summary`).
- Verify `npx tsc --noEmit` and `npm run build` pass.
