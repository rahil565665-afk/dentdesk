# Platform Supabase setup and production cutover

> **Production status — checked 24 December 2026:** PR #16 was merged into `main` as commit `d0f439883c85b9dff02a4e9485eb1da52cbf427c`. Vercel automatically started Production deployment `dpl_CxqSha1buQ7PW5JRgbSdj4tg34Tp`, but that build was canceled before cutover because the new central Platform Supabase environment variables are not configured. The active Production release therefore remains deployment `dpl_CTHzvhfDNuqrDJco6v189q9aLpH7`, commit `15ecef9bd2ad17b1ae8763f2adee98509bdbdfab`, which still uses the Cloudflare D1 registry and per-firm Render voice services. The merged shared-Vercel architecture is in `main`, but **is not yet live in Production**.

> **Two separate Supabase roles:** Each client enters its own Supabase project URL and secret key inside that client’s workspace. That database stores only that client’s operational records. `PLATFORM_SUPABASE_URL` and `PLATFORM_SUPABASE_SECRET_KEY` connect once to the application-owned registry/credential vault. They store the multi-client workspace list, membership metadata and encrypted envelopes containing each client’s separate Supabase connection details and provider keys. They are **not** a shared database for client calls, contacts, conversations or consultations.

## 1. Create the central platform project

Create a dedicated Supabase project for CounselDesk administration. This is the application data layer, not a voice-hosting service. Firm operational call and consultation records remain in each firm's own Supabase project.

Apply these migrations in order in the central project:

1. supabase/migrations/202610260001_initial_schema.sql
2. supabase/migrations/202610270002_company_integrations.sql
3. supabase/migrations/202612240003_platform_integrations.sql
4. supabase/migrations/202612240004_remove_legacy_service_metadata.sql

The schema stores firm/workspace metadata and memberships in companies and tenant_memberships; encrypted integration envelopes in tenant_integrations; and redacted administration events in platform_audit_events. It does not store call transcripts or caller matter details.

## 2. Configure Vercel Production

Add the following as protected **Production** environment variables to the one Vercel project:

- PLATFORM_SUPABASE_URL — the central project URL, e.g. https://project-ref.supabase.co.
- PLATFORM_SUPABASE_SECRET_KEY — a central project sb_secret_* key or legacy service-role key.
- TENANT_CREDENTIAL_ENCRYPTION_KEY — the existing 32-byte AES-256-GCM key, encoded as 64 hexadecimal characters. Preserve its exact value.
- PLATFORM_JWT_SIGNING_SECRET — an independent 32-byte secret. The Python runtime derives each tenant signing key from it using HKDF-SHA256.
- DASHBOARD_SESSION_SECRET — at least 32 random bytes.
- DASHBOARD_ADMIN_PASSCODE — 8–128 characters.
- APP_PUBLIC_URL — the exact HTTPS origin used by the production dashboard.

Optional server defaults are GEMINI_API_KEY, CARTESIA_API_KEY, CARTESIA_VOICE_ID and CALCOM_API_KEY. Prefer configuring keys per firm through the application.

Do not configure platform secrets as client-visible variables. Never use a publishable/anon Supabase key for server-side operations. The connected project has Preview deployments disabled; configure Production values only.

A successful TypeScript build does not mean the platform database is configured. The runtime health endpoint validates the required platform connection.

## 3. Credential storage

The platform key and the firm's database keys are distinct. Each firm must have its own Supabase operational project. When a firm connects its database, the application verifies its schema-version endpoint and stores an AES-256-GCM encrypted envelope for the project URL and secret key in the tenant_integrations table.

Gemini, Cartesia and Cal.com provider API keys are stored as separate encrypted envelopes in the same table, keyed by firm and provider. The shared Python voice function retrieves only the active firm's provider credentials over the signed server-to-server bridge. Those credentials are not passed to the browser or stored in the Vercel environment for an individual firm.

Keep TENANT_CREDENTIAL_ENCRYPTION_KEY stable. Changing or losing it without re-encrypting the stored envelopes makes them unrecoverable. Back it up securely and use a controlled rotation procedure.

## 4. Shared voice runtime

The Vercel project contains:
- api/dispatch.ts and the Node API for dashboard requests;
- api/voice.py, a Python/ASGI function for the shared Pipecat voice runtime;
- the Vite dashboard built into the same deployment.

The browser connects to wss://<production-origin>/api/voice?tenant_id=<firm-uuid>. It does not connect to a firm-specific hostname. The voice function verifies the tenant UUID against the short-lived signed voice token, derives a tenant-specific key, sets task-local context and loads that firm's configuration. Creating a firm never creates or redeploys a separate function.

On the current Vercel Hobby plan, a WebSocket connection is limited to a maximum function duration of 300 seconds. The browser warns after four minutes; the connection may close at the platform limit. Vercel Pro documents a higher maximum of 800 seconds. This is a hard hosting limit, not an application retry setting.

## 5. Existing data and cutover

The prior application used Cloudflare D1 for its registry and individually hosted voice processes on Render. On 24 December 2026, the connected Cloudflare account exposed zero D1 databases and zero Worker scripts; no alternate account or export/backup was available through the connected access. Therefore no existing tenant rows, memberships, per-client Supabase credential envelopes or provider credential envelopes could be exported. They are **not migrated**.

Before production cutover:
1. Recreate each firm workspace in the new dashboard after Platform Supabase is configured.
2. For each firm, re-enter that firm's own Supabase project URL and secret key, then verify the schema version. This does not change the firm's existing Supabase database or its data.
3. Re-enter each firm's Gemini, Cartesia and Cal.com credentials. Old encrypted envelopes were not recoverable from the connected Cloudflare account.
4. Recreate memberships/roles where applicable and verify authorized access.
5. Keep the old Vercel Production deployment and old provider services intact until the new deployment passes the two-firm isolation and voice smoke tests.

Do not assume existing firms or integrations will appear automatically in the new registry. This cutover intentionally starts with a new registry because the previous records could not be exported.

## 6. Production smoke test

After the one production deployment:
1. Open /api/health; require HTTP 200 and configurationReady: true.
2. Sign in and list workspaces.
3. Open at least two firms with different operational Supabase projects.
4. Verify each firm's masked project reference and schema version.
5. Start a browser voice session for each firm using real test Gemini credentials; test Cartesia only if selected.
6. Test microphone permissions, speech interruption, a disconnected socket, and the Hobby five-minute session limit.
7. With a real Cal.com test event type, verify availability, an out-of-hours rejection, an approved booking, rescheduling and cancellation.
8. Check that a tenant A token cannot load tenant B configuration or write tenant B records.

Do not treat a CI build or a successful static deployment as evidence that real provider voice and calendar sessions work.
