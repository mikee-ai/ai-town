# PRD: Per-Character Hibernating Computers (Agent Zero), Bidirectional Stalwart Outbox, Bounce Brake & DMARC Deliverability

## 1. Introduction / Overview

Every AI Town resident (`CH 0001` through `CH 1620`) already has a persistent Carolinas map identity, GPS/location history, daily `.ics` schedule, home-origin lock, `@aitown.tv` mailbox, and `# A` Grounded Local Presence gate. To make each resident a true autonomous digital citizen without requiring 500+ GiB RAM, we give every character their own persistent **Agent Zero-style Linux computer** ("Hibernating PC": persistent NVMe workspace per character + on-demand ephemeral container compute pool) and close the remaining high-priority reliability loops: bidirectional Convex <-> Stalwart `@aitown.tv` outbound mail, an automated 3% bounce / 0.1% spam brake, self-hosted DMARC/TLS-RPT aggregate report tracking, and off-machine encrypted backup replication.

## 2. Goals

- Give all 1,620 characters a deterministic, persistent per-character workspace (`/home/mikee/aitown-computers/chXXXX/`) with strict concurrency (`<= 15`), memory (`512 MiB`), idle-timeout, and home-origin/quarantine preflight guards.
- Expose clean Convex schema, mutations, queries, and `/admin-api/computer/*` endpoints to queue, claim, run, inspect, and complete character computer jobs.
- Close the Convex <-> Stalwart `@aitown.tv` outbound loop with an automated bounce/complaint brake that pauses external sends and raises an `operatorAlerts` entry if hard bounces exceed 3% or spam exceeds 0.1%.
- Ingest DMARC / TLS-RPT aggregate reports into Convex so `/admin-api/email/deliverability/summary` surfaces real SPF/DKIM/DMARC pass rates.
- Provide tested Python orchestrator/daemon scripts (`scripts/computer_orchestrator.py`, `scripts/stalwart_outbox_daemon.py`, `scripts/relay_bounce_monitor.py`) ready to run on `mikee-eq`.

## 3. User Stories

### US-001: Per-Character Computer Schema & Pure Policy Engine
**Description:** As an operator, I want deterministic per-character computer workspace specs, concurrency/memory budgets, and home-origin/quarantine launch guards so no character can boot a container without safe isolation and location compliance.

**Acceptance Criteria:**
- [ ] Add `characterComputers` and `characterComputerJobs` tables to `convex/geo/schema.ts` with indexes on `channelNumber`, `status`, and `createdAt`.
- [ ] Create `convex/geo/characterComputersLogic.ts` exporting pure functions: `characterWorkspacePaths(channelNumber)`, `canLaunchCharacterComputer({ activeRunningCount, maxConcurrent, isQuarantined, ipClass, requireResidentialForNetwork, networkEnabled })`, `validateComputerJobRequest({ prompt, mode, timeoutSec, memoryMb })`, and `nextJobStatus(currentStatus, event)`.
- [ ] Create `convex/geo/characterComputers.test.ts` testing workspace path formatting (`ch0001`, `ch0110`, `ch1620`), concurrency limit rejection (`>= 15`), quarantine block, datacenter IP block when network enabled, and valid job state transitions.
- [ ] `bun test convex/geo/characterComputers.test.ts` passes.
- [ ] Typecheck passes.

### US-002: Per-Character Computer Convex Handlers & `/admin-api/computer/*` Endpoints
**Description:** As an operator or orchestrator daemon, I want authenticated Convex queries, mutations, and HTTP endpoints to inspect a character's computer, enqueue a task, claim the next queued job, and record completion output/artifacts.

**Acceptance Criteria:**
- [ ] Create `convex/geo/characterComputers.ts` with `getCharacterComputerStatus`, `enqueueComputerJob`, `claimNextComputerJob`, `completeComputerJob`, and `listComputerJobs` (all protected by `requireAdminToken`).
- [ ] Enqueueing a job checks `canLaunchCharacterComputer` and fails closed with a clear error if the character is quarantined or the prompt/timeout is invalid; claiming enforces `maxConcurrent` (default `15`).
- [ ] Wire `GET /admin-api/computer/status`, `GET /admin-api/computer/jobs`, `POST /admin-api/computer/run`, `POST /admin-api/computer/claim`, and `POST /admin-api/computer/complete` in `convex/geo/adminHttp.ts`.
- [ ] Add handler-level tests in `convex/geo/characterComputers.test.ts` verifying enqueue -> claim -> complete lifecycle.
- [ ] `bun test convex/geo/characterComputers.test.ts` passes.
- [ ] Typecheck passes.

### US-003: Stalwart `@aitown.tv` Outbound Queue & Automated Bounce Brake
**Description:** As an operator, I want Convex to manage an outbound `@aitown.tv` queue (queue/claim/ack) with an automated 3% hard-bounce / 0.1% complaint brake so characters can send approved `@aitown.tv` replies without burning the `herz-vps` IP reputation.

**Acceptance Criteria:**
- [ ] Create `convex/geo/stalwartOutboxLogic.ts` with pure `evaluateBounceBrake({ sentCount, hardBounceCount, complaintCount, minSampleSize })` (trips when `sentCount >= 10` and `hardBounceRate > 0.03` or `complaintRate > 0.001`) and `normalizeStalwartRecipient(email)` validation.
- [ ] Add `stalwartOutbox` table to `convex/geo/schema.ts` (indexed by `status`, `channelNumber`, `createdAt`).
- [ ] Create `convex/geo/stalwartOutbox.ts` with `enqueueStalwartMail`, `claimStalwartOutbox`, `ackStalwartDelivery`, and `getStalwartHealth` (tripping the brake creates an `operatorAlerts` entry and pauses claims until reset/resolved).
- [ ] Wire `POST /admin-api/comms/stalwart/enqueue`, `POST /admin-api/comms/stalwart/claim`, `POST /admin-api/comms/stalwart/ack`, and `GET /admin-api/comms/stalwart/health` in `convex/geo/adminHttp.ts`.
- [ ] Create `convex/geo/stalwartOutbox.test.ts` testing queue/claim/ack, bounce brake tripping at >3% hard bounces, and claim blocking while paused.
- [ ] `bun test convex/geo/stalwartOutbox.test.ts` passes.
- [ ] Typecheck passes.

### US-004: Self-Hosted DMARC & TLS-RPT Deliverability Report Ingestion
**Description:** As an operator, I want to ingest incoming DMARC aggregate XML/JSON and TLS-RPT summaries into Convex so I can track real SPF/DKIM/DMARC alignment rates across Gmail, Yahoo, and Outlook.

**Acceptance Criteria:**
- [ ] Add `emailDeliverabilityReports` table to `convex/geo/schema.ts` (indexed by `reportType`, `receivedAt`).
- [ ] Create `convex/geo/deliverabilityLogic.ts` with pure `summarizeDeliverabilityReports(reports)` computing total messages, SPF pass rate, DKIM pass rate, DMARC aligned rate, and health grade (`healthy` | `warning` | `critical`).
- [ ] Create `convex/geo/deliverability.ts` with `ingestDeliverabilityReport` and `getDeliverabilitySummary` (protected by `requireAdminToken`).
- [ ] Wire `POST /admin-api/email/deliverability/ingest` and `GET /admin-api/email/deliverability/summary` in `convex/geo/adminHttp.ts`.
- [ ] Create `convex/geo/deliverability.test.ts` testing pass-rate math, warning/critical thresholds, and empty-state summary.
- [ ] `bun test convex/geo/deliverability.test.ts` passes.
- [ ] Typecheck passes.

### US-005: Per-Character Agent Zero Computer Orchestrator Script & Unit Tests
**Description:** As an operator running `mikee-eq`, I want a hardened Python orchestrator (`scripts/computer_orchestrator.py`) that provisions persistent per-character directories (`/home/mikee/aitown-computers/chXXXX/`), enforces resource/security flags, runs jobs in ephemeral `agent0ai/agent-zero` (or slim sandbox) containers, and reports results back to Convex.

**Acceptance Criteria:**
- [ ] Create `scripts/computer_orchestrator.py` supporting `--once`, `--ch <N> --prompt <text> --dry-run`, persistent bind mounts (`work_dir`, `memory`, `browser-profile`, `knowledge`), `--memory=512m`, `--cpus=0.5`, `--security-opt=no-new-privileges`, `--cap-drop=ALL`, `--rm`, and optional `HTTP_PROXY`/`HTTPS_PROXY` injection (never printing secrets).
- [ ] Create `scripts/test_computer_orchestrator.py` (using Python `unittest`) verifying workspace provisioning, Docker command assembly (security flags, bind mounts, memory/CPU caps, proxy env injection without leaking secrets), and dry-run execution.
- [ ] `python3 -m unittest scripts/test_computer_orchestrator.py` passes.
- [ ] Typecheck passes.

### US-006: Stalwart Outbox Daemon & Relay Bounce Monitor Scripts + Tests
**Description:** As an operator, I want lightweight Python daemons (`scripts/stalwart_outbox_daemon.py` and `scripts/relay_bounce_monitor.py`) that bridge Convex `stalwartOutbox` to `stalwart_send.py`, parse `herz-vps` Postfix bounce/421 logs, and replicate backups off-machine.

**Acceptance Criteria:**
- [ ] Create `scripts/stalwart_outbox_daemon.py` that claims queued jobs from `/admin-api/comms/stalwart/claim`, invokes `stalwart_send.py`, and posts `sent` or `bounced`/`failed` back to `/admin-api/comms/stalwart/ack` (supports `--once` and `--dry-run`).
- [ ] Create `scripts/relay_bounce_monitor.py` with pure `parse_postfix_log_lines(lines)` extracting `sent`, `bounced` (`5xx`), and `deferred` (`421`/rate-limit) counts, alerting `dealradar-ntfy` if bounce rate > 3% or Gmail `421` throttling occurs.
- [ ] Create `scripts/test_mail_daemons.py` (Python `unittest`) testing Postfix log parsing for `250 2.0.0 OK`, `550 5.1.1` hard bounces, and `421` rate limits, plus dry-run outbox claim/ack payload shaping.
- [ ] `python3 -m unittest scripts/test_mail_daemons.py` passes.
- [ ] Typecheck passes.

## 4. Functional Requirements

- FR-1: Every character (`1..1620`) maps deterministically to `/home/mikee/aitown-computers/chXXXX/{work_dir,memory,browser-profile,knowledge}`.
- FR-2: Ephemeral computer containers MUST enforce `--memory=512m`, `--cpus=0.5`, `--security-opt=no-new-privileges`, `--cap-drop=ALL`, and `--rm`.
- FR-3: No character computer with network access enabled may launch from a datacenter/VPN IP class or while quarantined.
- FR-4: Outbound `@aitown.tv` claims MUST automatically pause when hard bounces exceed 3% or complaints exceed 0.1% (with `minSampleSize = 10`).
- FR-5: Zero secrets in logs, source files, or CLI output.

## 5. Non-Goals

- No always-on containers per character (strictly hibernating/on-demand).
- No automated posting of fake third-party reviews.
- No closed-source/proprietary SaaS dependencies.
