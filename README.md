# CounselDesk

> **Live Production status — checked 24 December 2026:** The latest Vercel Production deployment record is `dpl_CTHzvhfDNuqrDJco6v189q9aLpH7`, built from `main` commit `15ecef9bd2ad17b1ae8763f2adee98509bdbdfab` (the earlier law-firm dashboard release). That deployed version still uses the Cloudflare D1 control-plane API (`CONTROL_PLANE_API_URL` / `CONTROL_PLANE_SERVICE_TOKEN`) for the tenant registry and Render per-firm voice services (`RENDER_REPO_URL` / `RENDER_BRANCH`). Production does **not** currently have `PLATFORM_SUPABASE_URL` or `PLATFORM_SUPABASE_SECRET_KEY`. PR #16 (`979481ceba35bb599bab550ed5b4af3d208fe64a`) is open and has not been merged or deployed. Therefore, the shared Vercel voice-runtime architecture below is the **proposed cutover**, not the currently running Production architecture. Refresh this status block after the production release.

> **Do not confuse the two Supabase roles.** Each client enters its own Supabase project URL and secret key inside that client’s workspace; that database stores only that client’s operational records. The proposed `PLATFORM_SUPABASE_URL` and `PLATFORM_SUPABASE_SECRET_KEY` are a separate, once-per-application registry/credential-vault connection. They store the multi-client workspace list, admin/user membership metadata, and encrypted envelopes containing each client’s own Supabase connection details and provider keys. They are **not** a shared database for client calls, contacts, conversations or consultations. The new Vercel-only design removes the old Cloudflare D1 registry, so it still needs a durable central registry. If no central registry service is acceptable, this PR cannot safely be merged until another persistent registry is selected and implemented; a client’s private database cannot by itself tell the dashboard how to discover all other clients.

CounselDesk is a passcode-protected, multi-firm dashboard for configuring and testing AI legal-intake assistants. The dashboard, Node API and Python/Pipecat WebSocket voice runtime are all part of **one Vercel project and one production deployment**.

Creating a firm creates a tenant record and stores its configuration. It does **not** create a separate service, function deployment, project or Vercel deployment. Every firm's voice session is handled by the same Vercel Python function at /api/voice; the function selects the firm's settings and encrypted provider keys only after validating a short-lived tenant-scoped voice token.

## Runtime and data architecture

- **Vercel:** Hosts the Vite dashboard, Node/Express API and the shared FastAPI/Pipecat voice function. api/voice.py maps to /api/voice in the same project. The Python function uses the root requirements.txt.
- **Shared voice runtime:** One Python app serves all firms. A WebSocket request includes a tenant ID and a short-lived signed token. The server verifies the token against the tenant-derived key, loads only that firm's settings and provider credentials, and runs its Pipecat audio pipeline. Per-request bridge credentials use Python task-local context to prevent cross-tenant leakage.
- **Platform Supabase:** Stores firm/workspace metadata, memberships, integration status, encrypted firm-database credentials, encrypted provider keys and redacted audit events. Provider secrets are encrypted with AES-256-GCM before storage.
- **Firm Supabase:** Each firm still uses its own Supabase project for call logs and consultation records. These are data stores, not hosting or deployment services. The central platform key and each firm's database key remain server-side and are never sent to the browser or voice function.
- **AI/calendar providers:** Gemini is required for reasoning. Speech can use Gemini or Cartesia. Cal.com is optional. Provider keys are loaded per firm for each new voice session.

The same Vercel deployment serves all firms. No per-firm URL is stored, no deployment is created during firm onboarding, and no provider secret is injected into a new service's environment.

## Important Vercel WebSocket limit

The connected Vercel project is on the Hobby plan. Vercel documents a maximum function duration of **300 seconds** on Hobby, so a single WebSocket voice session can be terminated after approximately five minutes. The voice tester warns before that limit and explains why a session may disconnect. Vercel Pro documents a maximum duration of 800 seconds, subject to the plan and function configuration. Do not represent the Hobby configuration as suitable for unlimited-length calls.

The current product is a browser voice-test and intake workflow. It does not implement PSTN/phone calling, and it has not been provider-backed load-tested for production call-center traffic.

## Central platform database setup

Create a dedicated central Supabase project for CounselDesk administration. In its SQL Editor, apply these migrations in order:

1. supabase/migrations/202610260001_initial_schema.sql
2. supabase/migrations/202610270002_company_integrations.sql
3. supabase/migrations/202612240003_platform_integrations.sql
4. supabase/migrations/202612240004_remove_legacy_service_metadata.sql

The last migration safely removes obsolete per-service deployment columns from a database that may have received an older schema.

For every firm, create or select that firm's own Supabase project and run:

    supabase/tenant-migrations/0001_dentdesk_operational_schema.sql

See [Platform Supabase setup](docs/platform-supabase-setup.md) and the [shared Vercel runtime and data architecture](docs/shared-vercel-runtime-architecture.md) for environment variables, security requirements and migration notes.

## Production environment variables

Configure these as protected **Production** environment variables in Vercel. Preview deployments are disabled for this project.

Required:
- DASHBOARD_ADMIN_PASSCODE — 8–128 characters.
- DASHBOARD_SESSION_SECRET — at least 32 bytes.
- PLATFORM_JWT_SIGNING_SECRET — 32-byte secret used to derive tenant-scoped voice and bridge keys.
- PLATFORM_SUPABASE_URL — root HTTPS URL for the central platform project.
- PLATFORM_SUPABASE_SECRET_KEY — server-side sb_secret_* or legacy service-role key; never a publishable/anon key.
- TENANT_CREDENTIAL_ENCRYPTION_KEY — stable 32-byte AES-256-GCM key, encoded as 64 hexadecimal characters.
- APP_PUBLIC_URL — exact HTTPS origin used by the browser and the shared voice runtime.

Optional server-side defaults:
- GEMINI_API_KEY
- CARTESIA_API_KEY
- CARTESIA_VOICE_ID
- CALCOM_API_KEY

Prefer per-firm keys entered through Integrations; the application encrypts them in Platform Supabase and uses them for that tenant only. Never place secrets in VITE_* variables or client source.

The encryption key must remain unchanged across deployments. Replacing it without re-encrypting every stored credential envelope makes those credentials unrecoverable. Do not paste secrets into chat, commit them, or put them into a client-visible environment variable.

## Local development

Run the dashboard and Node API:

    pnpm install
    cp .env.example .env
    pnpm dev

Run the shared Python voice app locally in a second terminal:

    cd agent
    python -m venv .venv
    . .venv/bin/activate
    pip install -r requirements.txt
    cp .env.example .env
    set -a
    . ./.env
    set +a
    uvicorn main:APP --host 0.0.0.0 --port 10000 --no-access-log

Vite proxies /api/voice WebSocket requests to the local Python process. Local dashboard and voice processes must share the same PLATFORM_JWT_SIGNING_SECRET and APP_PUBLIC_URL=http://localhost:3000.

## Validation and release

CI runs TypeScript type checking, Node integration tests, the Vite production build, Python dependency installation, Python compilation, unit tests and an import check of the actual Vercel ASGI entrypoint.

Before the single production release:
1. Apply all four central Platform Supabase migrations.
2. Set and verify all required Production environment variables without changing the existing encryption key.
3. Recover/import any existing firm and membership data before retiring the old registry. The previous registry export was not available during this code review; do not assume existing firms have been migrated.
4. Re-enter any provider credentials that existed only in the previous per-firm runtime. Those keys are not automatically recoverable from this repository.
5. Test login, firm listing, a firm's Supabase connection, native Gemini voice, Cartesia voice if enabled, interruptions, the five-minute disconnect behavior, and Cal.com booking/rescheduling/cancellation with real test accounts.
6. Confirm the production function logs and tenant isolation with at least two test firms.

Do not merge or deploy while the required Platform Supabase project or Production environment variables are missing. A successful build alone does not prove that production data access or real provider sessions work.

## Repository layout

- src/client/ — dashboard, firm settings, integrations, call activity and browser voice tester.
- src/server/ — Node API, authentication, Platform Supabase and encrypted tenant/provider credentials.
- api/voice.py — Vercel Python Function entrypoint for the shared voice runtime.
- agent/ — Pipecat voice pipeline, task-local tenant bridge, scheduling and provider adapters.
- supabase/migrations/ — central platform database migrations.
- supabase/tenant-migrations/ — operational schema applied separately to each firm's Supabase project.
