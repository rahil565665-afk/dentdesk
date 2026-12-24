# Platform Supabase setup and production cutover

> **Live Production status — checked 24 December 2026:** The latest Vercel Production deployment record is `dpl_CTHzvhfDNuqrDJco6v189q9aLpH7`, built from `main` commit `15ecef9bd2ad17b1ae8763f2adee98509bdbdfab` (the earlier law-firm dashboard release). That deployed version still uses the Cloudflare D1 control-plane API (`CONTROL_PLANE_API_URL` / `CONTROL_PLANE_SERVICE_TOKEN`) for the tenant registry and Render per-firm voice services (`RENDER_REPO_URL` / `RENDER_BRANCH`). Production does **not** currently have `PLATFORM_SUPABASE_URL` or `PLATFORM_SUPABASE_SECRET_KEY`. PR #16 (`979481ceba35bb599bab550ed5b4af3d208fe64a`) is open and has not been merged or deployed. Therefore, the shared Vercel voice-runtime architecture below is the **proposed cutover**, not the currently running Production architecture. Refresh this status block after the production release.

> **Do not confuse the two Supabase roles.** Each client enters its own Supabase project URL and secret key inside that client’s workspace; that database stores only that client’s operational records. The proposed `PLATFORM_SUPABASE_URL` and `PLATFORM_SUPABASE_SECRET_KEY` are a separate, once-per-application registry/credential-vault connection. They store the multi-client workspace list, admin/user membership metadata, and encrypted envelopes containing each client’s own Supabase connection details and provider keys. They are **not** a shared database for client calls, contacts, conversations or consultations. The new Vercel-only design removes the old Cloudflare D1 registry, so it still needs a durable central registry. If no central registry service is acceptable, this PR cannot safely be merged until another persistent registry is selected and implemented; a client’s private database cannot by itself tell the dashboard how to discover all other clients.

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

The prior application used an older registry and individually hosted voice processes. No export from the prior registry was available during the current repository review, so no existing tenant rows, memberships or encrypted credential envelopes are claimed as migrated.

Before production cutover:
1. Recover a complete export/backup of the previous registry from the correct account or backup.
2. Import firm rows into companies and membership rows into tenant_memberships, preserving valid UUID relationships.
3. Import firm Supabase credential envelopes only if they can be decrypted with the exact existing TENANT_CREDENTIAL_ENCRYPTION_KEY and verified after import.
4. Remove obsolete per-service metadata after confirming the firm records and database connections are present.
5. Verify each firm's existing operational database connection and access roles.
6. Re-enter provider credentials that were saved only in the previous per-firm runtime. Those values are not present in the current repository and are not automatically migrated.

Do not point the production dashboard at an empty registry and assume previous firms will appear. Keep backups until all firm and membership records have been checked.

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
