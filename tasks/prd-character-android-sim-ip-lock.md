# PRD: 1:1 Character Android Emulators, Real SIM Bridge, and Sticky-IP / Geo-Area Lock

## 1. Overview
Provision every one of the 1,620 AI Town characters (`https://aitown.tv`) with their own dedicated 1:1 open-source ARM64 Android phone profile (`Redroid` Android 14 container on `spark` with persistent `/data` storage, or interchangeable `physical_adb` handset), bridged to their real MNO/MVNO SIM (`Gammu` / USB LTE modem / eUICC slot), and protected by a fail-closed Sticky-IP + Carolinas Metro Geo-Fence guard so every account always logs in and operates from the exact same device identity, same IP/ASN, and same real-world Carolinas location area.

## 2. Constitutional & Security Invariants
- **One-Device Law (`L3`)**: Every character has one immutable `deviceId` (`and-chXXXX`), Luhn-valid OEM `IMEI`, `ANDROID_ID`, Wi-Fi `BSSID`/`MAC`, and persistent `/data` volume; cross-device logins fail closed.
- **Sticky-IP & Metro Geo Law (`L6` / `P8`)**: Every character's Android container and server-side Gmail SMTPS/IMAPS sessions must exit from their pinned sticky IP/CIDR inside their assigned Carolinas metro bounding box (`America/New_York`); private/loopback/datacenter/operator-office IPs, IP changes (`blocked_ip_mismatch`), and out-of-metro coordinates (`blocked_geo_drift`) fail closed before any packet reaches Google.
- **Handset-EXIF Consistency**: Android `ro.product.manufacturer` and `ro.product.model` match `calendarAndPhotosLogic.ts` camera-roll EXIF headers 1:1 per channel.
- **Public Isolation**: Public `townsfolk` documents expose only `androidDeviceAttached` and generic `handsetModel`; `IMEI`, `ANDROID_ID`, `MAC`, `pinnedExitIp`, and `proxyEndpoint` stay strictly inside admin-gated `characterDevices` (and masked until `includeSecrets: true`).
- **100% Open Source**: `Redroid` (`remote-android`, Apache-2.0 / AOSP), Linux `NET_ADMIN` netguard sidecar, `WireGuard` / `tun2socks`, `ADB`, and `Gammu`.

## 3. User Stories

### DEV-1: Pure 1:1 Android Fingerprint, SIM Telephony, Sticky-IP & Metro Geo-Lock Engine
**Acceptance Criteria:**
- [x] `convex/geo/androidDevicesLogic.ts` deterministically generates 1:1 handset specs per channel matching `selectHandsetProfile(ch)`, Luhn-valid 15-digit OEM TAC `IMEI`, 16-hex `androidId`, Wi-Fi `MAC`/`BSSID`, carrier `MCC/MNC` (`311480` Verizon/Warp, `310260` T-Mobile/Mint/Tello, `310410` AT&T/Cricket), and Carolinas hub bounding boxes.
- [x] `evaluateDeviceSessionGuard` enforces `L3` device match, rejects bogon/private/datacenter exit IPs, enforces sticky IP/CIDR continuity (`blocked_ip_mismatch`), and enforces Carolinas metro GPS + timezone lock (`blocked_geo_drift`).
- [x] `buildRedroidInstanceBundle` emits declarative `redroid.prop`, `egress-policy.json`, `netns-guard.py` (`/tmp/netguard.ready` healthcheck before Android boot), `docker-compose.redroid.yml` (`aarch64` + persistent `./data:/data`), and `sync-state.json`.

### DEV-2: Convex `characterDevices` Vault, 1,620 Provisioning, SOCKS5 Comms Tunnel, & `/admin-api/devices/*`
**Acceptance Criteria:**
- [x] `characterDevices` table added in `convex/geo/schema.ts` alongside `hubs.deviceCount`, `townsfolk.androidDeviceAttached`, and `townsfolk.handsetModel`.
- [x] `attachAllCharacterDevices` provisions all `1,620 / 1,620` characters idempotently across 15 hubs; `configureCharacterDevice`, `recordDeviceSessionHeartbeat`, `setDevicePowerState`, and `connectEsim`/`connectGmail` sync bindings with redacted audit logs.
- [x] `realCommsNode.ts` checks `characterDevices` lock compliance before Gmail SMTPS/IMAPS sessions (failing closed when unverified/unproxied) and tunnels TLS over RFC 1928 `socks5://` when configured.
- [x] `/admin-api/devices`, `/admin-api/devices/bundle`, `/admin-api/devices/configure`, `/admin-api/devices/heartbeat`, `/admin-api/devices/power`, and `/admin-api/devices/attach-all` routes registered.

### DEV-3: `spark` ARM64 Redroid + SIM + Netns Kill-Switch Orchestrator (`android_emulator_manager.py`)
**Acceptance Criteria:**
- [x] `scripts/android_emulator_manager.py` on `spark` supports `provision`, `verify-lock`, `boot`, `hibernate`, and `fleet-status` with RAM-safe active-slot concurrency cap, `0700` instance dirs, `0600` token check, zero CLI secret flags, and `P11`/`P8`/`L6` checks.
- [x] `pytest tests/test_android_emulator_manager.py` passes alongside existing `phone-farm` gates (`done-test.sh`, `install.py --check`, `secret_scan.py`).

### DEV-4: `/admin` Dedicated Android Phone + Sticky-IP/Geo-Lock UI & Public Handset Row
**Acceptance Criteria:**
- [x] `AdminConsole.tsx` adds `Android Phones (1:1)` (`1620 / 1620`) KPI, `Sync All 1,620 Phones` action, and `Dedicated Android Phone (1:1 Redroid ARM64), Real SIM Bridge & Sticky IP / Geo-Fence Lock` card with sticky-IP configuration, `Test Session Guard` trigger, and Redroid bundle download.
- [x] `ResidentPanel.tsx` renders a safe `handset` row showing handset marketing model + Carolinas geo-profile status with zero PII.

### DEV-5: Two-Axis Code Review, `spark` Deploy, 1,620 Provisioning, & Live Verification
**Acceptance Criteria:**
- [x] Parallel `Standards` and `Spec` reviews resolved cleanly.
- [x] `POST /admin-api/devices/attach-all` attaches `1,620 / 1,620` character phones live on `https://aitown.tv`; `ch0110` Redroid bundle materialized on `spark`; Chromium E2E passes with `0` console/page errors.
