# CounselDesk delivery checklist

> **Production status — checked 24 December 2026:** PR #17 has been merged into `main` as commit `b7deddb162c333f865c889608fd1a80c4e25a3dc`, removing the central Platform Supabase registry and making each clinic's own Supabase project the source of truth. Vercel automatically started Production deployment `dpl_7tBATKtz94SP5F1bckigfpRUWDxo` from that commit, but the deployment was canceled before it replaced the active release. The live Production deployment therefore remains `dpl_CTHzvhfDNuqrDJco6v189q9aLpH7`, commit `15ecef9bd2ad17b1ae8763f2adee98509bdbdfab`, which still uses the older Cloudflare D1 clinic directory and per-clinic Render voice services. The merged independent-Supabase/shared-Vercel architecture is in `main` but is **not live in Production yet**.


## Implemented in the corrective per-clinic architecture

- [x] One Vercel project hosts the dashboard, Node API, and shared Python/Pipecat voice function.
- [x] Clinic onboarding creates a workspace only in the clinic's own Supabase project; it does not create a separate hosting service or deployment.
- [x] No platform-wide Supabase project, central tenant registry, central membership database, or shared credential database.
- [x] Each clinic project holds its own workspace configuration, encrypted provider credentials, call records, and consultation records.
- [x] Browser-local clinic directory stores non-secret workspace labels and minimal setup summaries only.
- [x] Connect existing clinic flow reads its workspace row from the clinic's own Supabase project; if absent, it attempts to recover the original clinic ID from that project's existing operational rows and seeds a minimal profile with the same ID.
- [x] Clinic URL/key is stored in an encrypted HttpOnly per-clinic cookie; it is not put in localStorage or delivered as plaintext to Python.
- [x] Python forwards only the selected clinic's opaque encrypted cookie to the signed Node bridge using task-local context.
- [x] Tenant-bound short-lived voice tokens and HKDF-SHA256 signing-key derivation shared by Node and Python.
- [x] Gemini, Cartesia, Cal.com, and retained Twilio credentials are encrypted and stored in that clinic's own Supabase project.
- [x] Two additive per-clinic migrations establish the operational schema and workspace/integration tables.
- [x] Voice tester uses the shared same-origin Vercel endpoint.
- [x] Vercel Hobby WebSocket duration is configured to 300 seconds and explained in the UI.

## Cutover and validation

- [x] Automatically provision both per-clinic schema migrations during Add Law Firm, using the Supabase Management API only when the project has not already been provisioned.
- [x] Make migration provisioning resumable by checking Supabase migration history before applying any missing migration.
- [ ] Configure `SUPABASE_ACCESS_TOKEN` as an optional server-only Vercel variable (or provide a scoped token in Add Law Firm) with `database_migrations_read` and `database_migrations_write` for new clinic projects.
- [ ] Preserve the existing DASHBOARD_SESSION_SECRET and TENANT_CREDENTIAL_ENCRYPTION_KEY values.
- [ ] Configure only the required server-side Vercel variables. Do not add PLATFORM_SUPABASE_URL or PLATFORM_SUPABASE_SECRET_KEY.
- [ ] Use Connect existing clinic to reconnect every clinic in each browser/device that needs access; it can recover an old clinic ID from operational rows, but a profile must be completed if it seeds a placeholder.
- [ ] Re-enter clinic configuration and provider keys that existed only in the old Cloudflare D1 registry or per-firm Render environments.
- [ ] Verify existing call/consultation records remain visible in each clinic's existing Supabase project.
- [ ] Run two-clinic isolation tests with separate Supabase projects.
- [ ] Test connection expiry, disconnect/reconnect, key rotation, browser reload, and a second device.
- [ ] Run live Gemini voice tests and Cartesia tests if enabled.
- [ ] Validate microphone permissions, interruptions, disconnect behavior, and the Hobby five-minute session limit.
- [ ] Validate Cal.com availability, booking, rescheduling, and cancellation using test calendars.
- [ ] Complete privacy, security, legal, and load reviews before real client-facing call operations.
- [ ] Keep the existing Production deployment intact until this correction passes CI and all cutover smoke tests.

## Known limits

- No central registry means a new browser/device must reconnect each clinic independently.
- The current dashboard is a single passcode-admin workflow; per-clinic user membership management is not implemented.
- Vercel Hobby's maximum function duration is 300 seconds; a voice WebSocket may end at the five-minute limit.
- The app is a browser voice-test/intake workflow; it does not implement PSTN/phone transport.
- Historical clinic directory rows/provider keys stored only in the old registry/runtime could not be exported from the connected Cloudflare account. Clinic operational records in each clinic's own Supabase project are not deleted by this change.
