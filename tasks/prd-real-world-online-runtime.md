# PRD: AI Town (`aitown.tv`) & Phone-Farm Real-World Online Runtime Completion

## 1. Overview
Complete the remaining software layers required for full real-world online operation across all 1,620 AI Town characters (`https://aitown.tv`) and the `phone-farm` physical-device runtime on `spark`:
1. Autonomous background IMAPS Gmail inbox polling + fail-closed (`US-007`) operator approval queue for inbound Gmail and SMS character replies (`Gate P0 Criterion 5`).
2. Standards-compliant RFC 5545 `.ics` iCalendar feeds (`https://aitown.tv/calendar/chXXXX.ics`) attached to all 1,620 characters + geotagged camera-roll JPEG/EXIF generation (`US-907`, `US-011`, `Gate P0 Criterion 8`).
3. Continuous `systemd` timer loops + `gammu-smsd` `RunOnReceive` hook for `aitown_sync.py`, `pull-camera-roll` EXIF JPEG export, and Carolinas metro city-pack coverage (`L6`) in `phone-farm`.
4. `/admin` operator UI for one-click reply editing/approval/rejection, `.ics` calendar sync, and camera-roll EXIF manifest preview, plus public `.ics` subscribe links.

## 2. Non-Goals & Security Invariants
- Zero secrets, tokens, passwords, phone numbers, or private email addresses exposed on public `aitown.tv` queries, `.ics` calendar feeds, CLI `argv`, logs, or commits.
- Outbound replies to inbound real-world emails/SMS are **fail-closed (`pending_approval`) by default** (`US-007`); nothing sends to a real person unless explicitly approved by an operator (or matching an explicit per-character allowlist with SPF/DKIM authentication on Gmail).
- 100% open-source, self-hosted protocols and formats (`RFC 5545 iCalendar`, `SMTPS/IMAPS`, `TIFF/EXIF 2.3`, `GPX 1.1`, `OpenStreetMap`, `Gammu`, `systemd`).

## 3. User Stories

### RWR-1: Background IMAPS Polling Cron & Fail-Closed Reply Approval Queue
**Description:** As an operator, I want connected character Gmail inboxes polled automatically in the background and inbound Gmail/SMS messages to generate character-voice draft replies held in a `pending_approval` queue so characters can safely reply to real humans (`Gate P0 Criterion 5`).

**Acceptance Criteria:**
- [x] `characterGmails` tracks `lastInboxPollAt` and `lastInboxPollStatus`; `pollConnectedGmailsTick` runs on a 5-minute Convex cron (`priority: 'batch'`) rotating up to 3 connected active/warming Gmails per tick (`{ polled: 0 }` when none connected).
- [x] `ingestInboundComm` schedules character-voice reply drafting (`draftInboundReplyInternal`, deterministic fallback when LLM unavailable) that inserts an outbound `characterComms` draft with `status: 'pending_approval'` (unless sender is on the character's explicit allowlist and authenticated).
- [x] `listPendingReplies`, `approveCharacterReply` / `approveAndSendCharacterReply` (queues SMS to outbox or dispatches Gmail via SMTPS), and `rejectCharacterReply` mutations/actions + `/admin-api/comms/{pending-replies,approve-reply,reject-reply,reply-allowlist}` routes work with audit logging.
- [x] Typecheck and `convex/geo/realComms.test.ts` pass.

### RWR-2: Live RFC 5545 `.ics` Calendar Feeds (1,620 Characters) & Geotagged Camera-Roll EXIF Pipeline
**Description:** As an operator or viewer, I want every character to publish a live RFC 5545 `.ics` calendar of their real Carolinas schedule and emit geotagged EXIF camera-roll JPEGs (`US-907`, `US-011`, `Criterion 8`) matching their lived GPS locations.

**Acceptance Criteria:**
- [x] Pure `calendarAndPhotosLogic.ts` builds valid RFC 5545 `.ics` feeds (`VCALENDAR` / `VEVENT` with `DTSTART`, `DTEND`, `SUMMARY`, `LOCATION`, `GEO:lat;lng`, `UID`, `<= 75` UTF-8 octets per folded line) with zero private PII, plus binary `APP1 Exif\0\0` EXIF 2.3 baseline JPEG camera-roll images carrying `GPSLatitude`/`GPSLongitude` DMS rationals, `DateTimeOriginal`, and deterministic handset `Make`/`Model`.
- [x] Public `GET /calendar/chXXXX.ics` (proxied in `deploy/aitown-serve.mjs` -> `127.0.0.1:3211`) and admin `POST /admin-api/calendar/attach-all`, `GET /admin-api/photos/manifest`, and `GET /admin-api/photos/jpeg` work end to end.
- [x] `attachAllCalendars` attaches `.ics` calendar URLs across all 1,620 characters and updates `overview.calendarConnected`.
- [x] Typecheck, `convex/geo/calendarAndPhotos.test.ts`, and `deploy/aitown-serve.test.mjs` pass.

### RWR-3: Phone-Farm Carolinas City Packs, Camera-Roll CLI, `gammu-smsd` Hook, & Systemd Timers
**Description:** As `phone-farm` ops on `spark`, I want Carolinas city packs registered for `L6` road/bbox checks, a `pull-camera-roll` CLI command writing EXIF-geotagged `.jpg` files + ADB media-scan script, a `gammu-smsd` receive hook, and validated `systemd` timer loops.

**Acceptance Criteria:**
- [x] `artifacts/squad-l/carolinas-packs/` includes Carolinas metro packs (`charleston`, `charlotte`, `raleigh`, `asheville`, `greenville`) + `city-pack-manifest.json` passing `city-pack.py` cross-check while preserving `artifacts/squad-l/done-test.sh`'s 3-pack Phase-0 manifest contract.
- [x] `aitown_sync.py` adds `pull-camera-roll`, `pull-calendar`, `sync-gps-fleet`, Carolinas `L6` hub bbox checks, and `--if-configured` / `--graceful-unconfigured` daemon mode; `scripts/gammu_smsd_receive_hook.sh` forwards inbound modem SMS via env without CLI secrets.
- [x] `deploy/systemd-aitown/aitown-sms-pump.{service,timer}` and `deploy/systemd-aitown/aitown-gps-sync.{service,timer}` preserve `US-940`'s 7-loop `deploy/systemd/pf-*` contract while passing structural unit checks, plus user-level `aitown-sync.timer` enabled on `spark`.
- [x] `pytest` and `scripts/secret_scan.py` pass with 0 secrets.

### RWR-4: `/admin` Pending Reply Queue, Calendar & Camera-Roll Card, and Public `.ics` Links
**Description:** As an operator on `https://aitown.tv/admin`, I want to review/edit/approve/reject pending character replies, inspect IMAPS poll timestamps, copy/download `.ics` calendars, and preview geotagged camera-roll EXIF metadata.

**Acceptance Criteria:**
- [x] `AdminConsole.tsx` top KPI bar shows `Calendars & Replies` (`1620 / 1620 .ics · 0 pending`); Character Comms card renders editable pending reply drafts with **Approve & Send** / **Reject** controls; Character detail renders `.ics` Calendar & Camera Roll EXIF preview.
- [x] `ResidentPanel.tsx` displays a clickable `.ics` calendar link alongside live GPS.
- [x] Typecheck and Vite production build pass; verified in Chromium against live `https://aitown.tv`.

### RWR-5: Two-Axis Code Review, `spark` Deploy, 1,620 Backfill, & Live Verification
**Description:** Verify all gates, run parallel `Standards` + `Spec` reviews, deploy to `spark`, attach calendars across all 1,620 characters, and verify live HTTP `.ics`, EXIF JPEG bytes, `systemd` timers, and browser UI.

**Acceptance Criteria:**
- [x] Parallel `Spec` and `Standards` reviews resolved cleanly.
- [x] Live `POST /admin-api/calendar/attach-all` attaches `1,620 / 1,620` characters; `GET https://aitown.tv/calendar/ch0110.ics` returns HTTP `200` `text/calendar` with `BEGIN:VCALENDAR`.
- [x] Live Chromium verification on `https://aitown.tv` and unlocked `https://aitown.tv/admin?ch=110` reports `0` console errors and `0` page errors.
