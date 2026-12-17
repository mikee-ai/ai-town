# PRD: AI Town (`aitown.tv`) Character Google Location History & Real GPS Engine

## 1. Overview
Attach real-GPS **Google Location History (Google Maps Timeline)** to every one of the **1,620 AI Town characters** (`CH 0001`..`CH 1620` across all 15 Carolinas hubs) so each character carries a continuous, multi-day GPS location history grounded in real WGS84 coordinates (`lat, lng` + Google `E7` integers), real OpenStreetMap addresses/POIs, and real OSRM street-routed walking polylines, synchronized with `phone-farm` Android handsets (`gps_fix` / AOSP test-provider / GPX 1.1) and Google Takeout `Timeline.json` / `Records.json`.

## 2. Goals
- **100% Character Coverage (`1,620 / 1,620`)**: Every resident has `locationHistoryAttached: true`, live GPS fix metadata (`lastGpsLat`, `lastGpsLng`, `lastGpsPlace`, `lastGpsAt`), multi-day Google Location History (`placeVisit` + `WALKING` `activitySegment` waypoints), and durable `characterLocationHistory` checkpoints.
- **Authentic Real-World GPS**: Every coordinate lies on the character's real Carolinas residential block, OpenStreetMap venue (`lat, lng, address, osm`), or OSRM street-routed leg polyline (`hub.legs[i].shape`) — never `(0, 0)` or synthetic grid coordinates.
- **Google Timeline & GPX Interoperability**: Export and import Google Maps Semantic Location History (`Timeline.json` `semanticSegments` + `rawSignals`), classic Google Takeout (`Records.json` `latitudeE7`/`longitudeE7`), and `GPX 1.1` (`<trkpt>`), plus `phone-farm` Android AOSP mock-location replay commands.
- **Zero Private Credential Leakage**: Public TV/Map views show real Carolinas GPS coordinates, street addresses, and Timeline stops/tracks while keeping `characterGmails` / `characterEsims` credentials strictly isolated behind `ADMIN_TOKEN`.

## 3. User Stories

### GLH-1: Pure WGS84 GPS & Google Timeline Engine (`convex/geo/locationHistoryLogic.ts`)
**Acceptance Criteria:**
- Computes exact WGS84 Haversine distance (`m`), compass bearing (`0..360°`), `latE7`/`lngE7`, OpenStreetMap URLs, and Android `geo:` URIs.
- Synthesizes chronological multi-day `placeVisit` (`TYPE_HOME`, `TYPE_WORK`, `TYPE_VISIT`) and road-snapped `WALKING` `activitySegment` GPS waypoints along `hub.legs` OSRM polylines with real Eastern ISO timestamps.
- Exports valid Google `Timeline.json` (`semanticSegments` + `rawSignals`) and `GPX 1.1` XML, and parses inbound `Timeline.json`, Takeout `Records.json` (`latitudeE7`/`longitudeE7`), and `GPX 1.1` tracks while rejecting invalid/Null-Island coordinates.
- Typecheck and Jest unit tests pass.

### GLH-2: Convex Schema, 1,620-Character Attachment, Live GPS Cron & REST API (`convex/geo/locationHistory.ts`)
**Acceptance Criteria:**
- Adds `characterLocationHistory` table and `townsfolk` GPS attachment/last-fix fields in `convex/geo/schema.ts`.
- Exposes public query `getPublicCharacterLocationHistory` (for TV/Map `Timeline.tsx`) and `ADMIN_TOKEN`-gated `getAdminCharacterLocationHistory`, `importLocationHistory`, `recordCharacterGpsFix`, and hub-batched `attachHubLocationHistory` / `attachAllLocationHistory`.
- Registers 5-minute `sync location history` cron in `convex/crons.ts` and `/admin-api/location-history*` routes in `convex/geo/adminHttp.ts`, plus `locationHistoryConnected` metrics in `admin.ts`.
- Typecheck and Jest handler tests pass.

### GLH-3: Operator `/admin` Console & Public Viewer GPS Timeline UI (`AdminConsole.tsx`, `Timeline.tsx`, `ResidentPanel.tsx`, `ProfileCard.tsx`)
**Acceptance Criteria:**
- `/admin` KPI bar and roster rows display `1,620 / 1,620` Google Location History attachment and live `(lat, lng)` coordinates.
- `/admin` character detail renders the **Google Location History (Real GPS Timeline)** card with live GPS fix readout, inline SVG GPS route map, 7-day selector, `Timeline.json` + `.gpx` export buttons, and Google Takeout / GPX import modal.
- Public `Timeline.tsx`, `ResidentPanel.tsx`, and `ProfileCard.tsx` display real GPS coordinates (`lat, lng`), street addresses, walked meters/bearing, and OpenStreetMap links.
- Verify in browser on `https://aitown.tv/admin` and `https://aitown.tv`.

### GLH-4: Phone-Farm GPS Track Sync & Android Replay Bridge (`scripts/phone-farm-sync.py` / `spark:aitown_sync.py`)
**Acceptance Criteria:**
- Adds `pull-gps-track` (fetches character `Timeline.json`, `GPX 1.1`, or AOSP `cmd location providers set-test-provider-location` shell script) and `push-gps-fixes` (uploads `phone-farm` `gps_fix` JSON/Postgres rows to `/admin-api/location-history/import`).
- Pytest suite (`test_aitown_sync.py`) and `secret_scan.py` pass on `spark`.

### GLH-5: Two-Axis Review, Spark Deploy, 1,620-Character Live Backfill & Browser Verification
**Acceptance Criteria:**
- Parallel `Standards` + `Spec` `code-review` findings resolved.
- Deployed to `spark`, all 15 hubs (`1,620 / 1,620` characters) backfilled with `locationHistoryAttached: true` and live GPS fixes, verified via HTTPS API + live browser tab with `0` console errors.
