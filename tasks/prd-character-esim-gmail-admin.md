# PRD: AI Town (`aitown.tv`) Character Real eSIM & Gmail Admin Backend

## Goal
Build an authenticated admin backend and operator console on `https://aitown.tv` allowing the operator (and automation such as `phone-farm`) to connect each of the 1,620 AI Town characters (`townsfolk`, channels `1..1620` across 15 hubs) to a **real eSIM** and a **real Gmail account**, manage unassigned eSIM/Gmail inventory pools, generate live 2FA TOTP codes and `LPA:1$...` QR provisioning strings, and audit every change without exposing any credentials or PII to public `aitown.tv` viewers.

## Non-Goals & Security Invariants
- **Zero public credential or PII leakage**: Public viewer queries (`watchChannel`, `hub`, `channelsChunk`, `multiCam`) must NEVER read or return `characterEsims`, `characterGmails`, or `adminAuditLog`.
- **No fabricated accounts or VOIP numbers**: Every eSIM and Gmail record is supplied by the operator or imported from real inventory; VOIP carriers, toll-free numbers, invalid NANP numbers, and fictional `555-01xx` numbers are rejected.
- **Constant-time token verification & secret redaction**: Every admin Convex query/mutation/action and `/admin-api/*` HTTP route requires `ADMIN_TOKEN` (`Authorization: Bearer <token>` or `X-Admin-Token`); URL query-string tokens are refused; list views mask secrets by default; `adminAuditLog` strips all secret values.

## Stories
1. **ADM-1 (`identityVault.ts` + `schema.ts`)**: Pure domain validators, NANP E.164 normalization, VOIP carrier rejection, ITU-T `89...` ICCID validation, `LPA:1$<smdp>$<matchingId>` parser/builder, Gmail normalization, pure RFC 6238 TOTP generator, constant-time token check, secret masking/redaction, and Convex schema tables (`characterEsims`, `characterGmails`, `adminAuditLog`).
2. **ADM-2 (`convex/geo/admin.ts`)**: Admin-gated Convex queries, mutations, and actions (`overview`, `listCharacters`, `getCharacterConnection`, `generateTotp`, `connectEsim`, `disconnectEsim`, `connectGmail`, `disconnectGmail`, `importPool`, `listPool`, `assignFromPool`, `verifyGmailConnection`, `exportBindings`) with 1:1 character uniqueness and phone/ICCID/email uniqueness enforcement.
3. **ADM-3 (`convex/geo/adminHttp.ts` + `convex/http.ts` + `deploy/aitown-serve.mjs`)**: Authenticated `/admin-api/*` REST HTTP endpoints on Convex HTTP router plus reverse-proxy pass-through in `deploy/aitown-serve.mjs` so `https://aitown.tv/admin-api/*` works directly through the Cloudflare tunnel.
4. **ADM-4 (`src/geo/AdminConsole.tsx` + `src/geo/AdminPanel.tsx` + `src/geo/GeoApp.tsx`)**: Full-screen dark editorial + lime `#d8ff3e` Operator Admin Console at `https://aitown.tv/admin` (`?mode=admin`) plus upgraded per-resident `AdminPanel` drawer with eSIM/Gmail forms, pool assignment, bulk CSV/JSON import, live 6-digit TOTP readout, and JSON export.
5. **ADM-5 (Verification & Live Deploy)**: Full TypeScript (`tsc --noEmit`), Jest unit/handler tests, `deploy/aitown-serve.test.mjs`, Vite production build, selective deploy to `spark`, and end-to-end live verification against `https://aitown.tv/admin` and `https://aitown.tv/admin-api/*`.
