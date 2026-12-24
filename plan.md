# CounselDesk architecture and release plan

> **Production status — checked 24 December 2026:** PR #17 has been merged into `main` as commit `b7deddb162c333f865c889608fd1a80c4e25a3dc`, removing the central Platform Supabase registry and making each clinic's own Supabase project the source of truth. Vercel automatically started Production deployment `dpl_7tBATKtz94SP5F1bckigfpRUWDxo` from that commit, but the deployment was canceled before it replaced the active release. The live Production deployment therefore remains `dpl_CTHzvhfDNuqrDJco6v189q9aLpH7`, commit `15ecef9bd2ad17b1ae8763f2adee98509bdbdfab`, which still uses the older Cloudflare D1 clinic directory and per-clinic Render voice services. The merged independent-Supabase/shared-Vercel architecture is in `main` but is **not live in Production yet**.

## Product

CounselDesk is a passcode-protected dashboard for law firms to configure and test an AI legal-intake assistant. It supports firm-approved intake guidance, voice selection, provider settings, consultation scheduling, call activity, and explicit approval for calendar changes.

The target is one Vercel project and one Production deployment. Every firm's assistant runs through one shared FastAPI/Pipecat WebSocket function at `/api/voice`; a firm's record is configuration inside its own Supabase project, not a separate deployment.

## Components

- `src/client/` — React/Vite dashboard and browser-local, non-secret clinic directory.
- `src/server/` — Express API, passcode auth, request-scoped clinic connection handling, and clinic-scoped Supabase access.
- `api/voice.py` — Vercel Python Function entrypoint for the shared FastAPI app.
- `agent/` — Pipecat pipeline, task-local clinic bridge context, scheduling policy, Gemini/Cartesia, and Cal.com clients.
- `supabase/tenant-migrations/` — schema applied separately to each clinic's own Supabase project.

## Supabase and data

There is **no platform-wide Supabase project and no central tenant registry**.

Each clinic independently connects its own Supabase project. That database stores:
- the clinic's `dentdesk_firm` workspace configuration;
- that clinic's encrypted provider credential envelopes;
- that clinic's call, conversation, consultation, and integration audit metadata.

The browser stores only a non-secret clinic directory in localStorage. Each clinic's Supabase URL/key is encrypted by the Node server into a per-clinic HttpOnly cookie, local to the current browser. A second browser/device must connect that clinic independently. The Python voice runtime never receives the plaintext Supabase URL/key; it forwards the active clinic's opaque encrypted connection cookie to the Node API bridge.

Apply the two files in `supabase/tenant-migrations/` separately to every clinic's own project. Never create a shared Platform Supabase project for CounselDesk.

## Hosting and voice isolation

Vercel hosts the dashboard, Node API, and shared Python voice runtime in the same deployment. Clinic onboarding does not call a deployment API or create a service/hostname. The Node/Python voice token is short-lived and tenant-scoped. Python stores the selected clinic's bridge context in a task-local ContextVar so concurrent sessions cannot reuse another clinic's connection.

## Required server configuration

- `DASHBOARD_ADMIN_PASSCODE`
- `DASHBOARD_SESSION_SECRET` — session signing and derivation of per-clinic encrypted connection-cookie keys.
- `PLATFORM_JWT_SIGNING_SECRET` — voice/bridge token signing only; not a database or registry.
- `TENANT_CREDENTIAL_ENCRYPTION_KEY` — AES-256-GCM encryption for provider credentials stored in each clinic database.
- `APP_PUBLIC_URL`

Optional server defaults: `GEMINI_API_KEY`, `CARTESIA_API_KEY`, `CARTESIA_VOICE_ID`, and `CALCOM_API_KEY`. Per-clinic values entered in the UI are preferred.

## Production release status

As of 24 December 2026, Production still runs the older Cloudflare D1 + per-clinic Render release at commit `15ecef9bd2ad17b1ae8763f2adee98509bdbdfab`. PR #16 merged an unwanted central Platform Supabase design, and that code was not deployed. This corrective branch removes the central registry and uses each clinic's own Supabase database instead. Do not replace Production until the corrective branch passes CI and per-clinic smoke tests.

The connected Cloudflare account exposed zero D1 databases and zero Worker scripts, so old clinic-directory/configuration rows held only in that registry could not be exported. The reconnect flow first looks for the workspace row in the clinic DB; if absent, it recovers the old tenant UUID from existing call/consultation/conversation rows and seeds a minimal profile with that same ID. Each clinic's own Supabase data is separate and is not deleted by this change. Complete placeholder profiles and re-enter provider keys when they are not already present in that clinic database.

## Release checklist

1. Apply `0002_dentdesk_workspace_and_integrations.sql` in each clinic's own Supabase project.
2. Preserve existing session/encryption key environment variables.
3. Use Connect existing clinic for each clinic in every browser/device that needs access; it reconnects from that clinic's own existing workspace row.
4. Run CI, tenant isolation tests, provider voice tests, Cal.com tests, and Hobby duration checks.
5. Verify existing call/consultation records in each clinic's own database.
6. Only then replace the old Production deployment.

A green build does not substitute for tenant-isolation, live provider, and operational smoke tests.
