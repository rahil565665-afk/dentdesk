# CounselDesk architecture and release plan

## Product

> **Release snapshot — 24 December 2026:** PR #16 was merged as `d0f439883c85b9dff02a4e9485eb1da52cbf427c`. Its automatic Vercel Production deployment (`dpl_CxqSha1buQ7PW5JRgbSdj4tg34Tp`) was canceled because `PLATFORM_SUPABASE_URL` and `PLATFORM_SUPABASE_SECRET_KEY` are not configured. Active Production remains on the earlier Cloudflare D1 + per-firm Render architecture (commit `15ecef9bd2ad17b1ae8763f2adee98509bdbdfab`). The connected Cloudflare account returned zero D1 databases and zero Worker scripts, so the previous registry rows could not be exported. Existing tenant records and encrypted integration envelopes are **not migrated**; recreate each tenant and re-enter its own database/provider credentials after Platform Supabase is configured. Keep the old Production deployment available until the new deployment passes smoke tests.


CounselDesk is a passcode-protected multi-firm dashboard for law firms to configure and test an AI legal-intake assistant. It supports firm-approved intake guidance, voice selection, provider settings, consultation scheduling, call activity and explicit approval for calendar changes.

The system is hosted in **one Vercel project and one Production deployment**. Every firm's assistant runs through one shared FastAPI/Pipecat WebSocket function at /api/voice; a firm's record is configuration, not a deployment.

## Components

- src/client/ — React/Vite dashboard, firm settings, provider forms, voice tester, call activity.
- src/server/ — Express API, passcode/role checks, Platform Supabase registry, encrypted tenant/provider credentials and signed agent bridge.
- api/voice.py — Vercel Python Function entrypoint for the shared FastAPI application.
- agent/ — Pipecat pipeline, tenant-aware data bridge, scheduling policy, Gemini/Cartesia and Cal.com clients.
- supabase/migrations/ — central platform schema.
- supabase/tenant-migrations/ — operational schema installed separately in each firm's own Supabase project.

## Hosting and data

Vercel hosts the dashboard UI, Node API and shared Python voice runtime in the same deployment. Firm onboarding does not call any deployment API, create a separate hostname or start a per-tenant build.

Supabase remains the data layer:
- Platform Supabase stores firm/workspace metadata, memberships, integration status, encrypted database/provider credential envelopes and redacted audit events.
- Each firm's own Supabase project stores its call and consultation operational metadata.
- The shared voice function receives only the active firm's provider keys over a signed server-side bridge. It never receives the central or firm Supabase database key or credential-encryption key.

## Tenant isolation

The client connects to the same-origin /api/voice?tenant_id=<uuid> endpoint. The Node API issues a short-lived token with the tenant, purpose and selected voice mode. Both Node and Python derive the same tenant signing key from PLATFORM_JWT_SIGNING_SECRET using HKDF-SHA256. Python verifies the token and Origin before loading settings. Per-request bridge credentials are kept in task-local ContextVars so concurrent sessions do not share tenant identity or provider keys.

Provider keys are stored separately by tenant/provider in the private Platform Supabase tenant_integrations table, encrypted with AES-256-GCM and the stable TENANT_CREDENTIAL_ENCRYPTION_KEY.

## Voice pipeline

- Conversation reasoning uses Gemini.
- Native voice mode uses Gemini speech recognition and speech output.
- Cartesia mode uses Cartesia Ink speech recognition and Cartesia Sonic speech output.
- Optional Cal.com availability and booking flows use the firm timezone, working hours and explicit browser approval.
- The browser uses the Pipecat protobuf WebSocket transport over the same Vercel origin.

The current browser voice demo is not phone/PSTN transport and has not been load-tested for production call-center traffic.

## Vercel duration limit

The connected Vercel project uses Hobby, whose documented maximum function duration is 300 seconds. A single WebSocket session may therefore close at about five minutes. The function is configured with maxDuration: 300, and the UI warns before the limit. Vercel Pro documents up to 800 seconds. The app must not be described as supporting unlimited call duration.

## Release gates

1. Apply all central Platform Supabase migrations.
2. Configure required Production environment variables in the Vercel project.
3. Preserve and verify the exact existing credential encryption key.
4. Recreate firm workspaces and memberships manually; the connected Cloudflare account exposed no D1 database or Worker to export, so old registry records and encrypted integration envelopes were not migrated.
5. Re-enter provider API keys that were saved only in the old per-firm runtime.
6. Pass CI, including TypeScript, Vite build, Python imports, Python tests, signing parity and tenant isolation.
7. Test real Gemini/Cartesia audio, interruptions and Cal.com operations with test accounts.
8. Confirm the five-minute Hobby behavior and inspect Production logs.
9. Trigger one Production deployment only after the code and environment are ready. Preview deployments are disabled for this project.

A green CI build does not substitute for live provider tests, completed data migration or production smoke tests.
