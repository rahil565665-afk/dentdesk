# Shared Vercel runtime and independent clinic Supabase architecture

> **Architecture rule:** There is no platform-wide Supabase project, central tenant registry, central membership database, or shared credential database. Each clinic connects its own Supabase project independently. All clinic workspace and operational data for that clinic lives in that clinic's project.

## Deployment boundary

CounselDesk is intended to run in one Vercel project and one Production deployment. The same deployment contains:
- the Vite dashboard;
- the Node/Express API;
- one shared Python/FastAPI/Pipecat tool-control WebSocket function at `/api/voice`.

Browser voice media does not pass through the Vercel function. The browser connects directly to Google's Gemini Live Interactions WebRTC endpoint using a short-lived token minted by the Vercel Python runtime.

Creating a clinic does not create a hosting service, Vercel project, deployment, hostname, or background build. It creates that clinic's workspace record in the Supabase project that the administrator supplies for that clinic.

## Supabase boundary: one project per clinic

Each clinic independently connects its own Supabase project in the clinic's Integrations page. That same project stores:
- `dentdesk_firm`: that clinic's workspace profile, greeting, knowledge base, practice areas, jurisdictions, working hours, timezone, active status, and integration-status metadata;
- `dentdesk_tenant_integrations`: that clinic's encrypted Gemini, Cartesia, Cal.com, and retained Twilio credential envelopes;
- `call_logs`, `conversation_messages`, and `receptionist_appointments`: that clinic's operational call and consultation metadata;
- `dentdesk_audit_events`: minimal, clinic-local integration events.

No table in one clinic's project is used as a registry for another clinic. The application does not create, require, or connect to a shared Platform Supabase project. There are no `PLATFORM_SUPABASE_URL` or `PLATFORM_SUPABASE_SECRET_KEY` variables.

## Per-clinic database setup

In each clinic's own Supabase project, apply these migrations in order:

1. `supabase/tenant-migrations/0001_dentdesk_operational_schema.sql`
2. `supabase/tenant-migrations/0002_dentdesk_workspace_and_integrations.sql`
3. `supabase/tenant-migrations/0003_dentdesk_tenant_foreign_key_compatibility.sql`

Migration 0002 adds workspace configuration and encrypted provider-integration tables and advances `dentdesk_schema_version` to 2. Migration 0003 removes obsolete single-column `tenant_id` foreign keys from the operational tables and advances the schema to 3. **Schema v3 is required for voice sessions** so that call-log writes cannot fail against legacy foreign keys. Existing schema-v2 firms must complete migration 0003 before voice-token issuance is allowed.

Use a different Supabase project for each clinic. The clinic's Supabase secret/service-role key is entered through the dashboard and is never put in source control or a browser-readable field.

## Browser-local directory and connection handling

The clinic switcher is backed by a local browser directory in `localStorage`. This directory contains only non-secret identifiers, labels, settings summaries and connection status. It does not contain Supabase URLs, Supabase keys, provider API keys, or encrypted connection credentials.

When a clinic connects its own Supabase project:
1. The Node API verifies the URL, server-side secret key, and schema version.
2. Node encrypts the URL and key using AES-256-GCM. Current `v2` cookies use a per-clinic key derived from `TENANT_CREDENTIAL_ENCRYPTION_KEY`; the old `v1` derivation from `DASHBOARD_SESSION_SECRET` remains available only for legacy-cookie decryption.
3. Node returns the encrypted connection in an HttpOnly cookie named for that clinic. The browser cannot read the cookie from JavaScript.
4. Every API request is handled in request-scoped context. The Node API decrypts only the active clinic's cookie and connects to that clinic's project.
5. For voice, Node embeds the selected clinic's opaque encrypted cookie in a short-lived, tenant-bound signed token. Python validates the token and accepts current `v2` or legacy `v1` cookie formats, then forwards the encrypted cookie to the Node API bridge. Python does not decrypt it and never receives the plaintext Supabase URL or key.

Provider secrets are separately encrypted with `TENANT_CREDENTIAL_ENCRYPTION_KEY` before they are written to the active clinic's `dentdesk_tenant_integrations` table. The voice bridge returns only the active clinic's provider credentials to the active voice session.

### Device and browser limitation

The directory and connection cookies are browser-local. A different browser, device, cleared profile, or separate user profile does not automatically know which clinics exist or possess their encrypted connection cookies. The administrator uses **Connect existing clinic** and enters the clinic's own Supabase URL/key. The API reads the single `dentdesk_firm` record from that project. If that row is missing, it attempts to recover one unique clinic UUID from the project's existing `call_logs`, `receptionist_appointments`, or `conversation_messages` rows and seeds a minimal profile placeholder with that same ID. It refuses projects containing multiple clinic IDs. If no workspace or historical clinic ID is present, it cannot infer one. This is an intentional consequence of not having a central registry.

## Tenant authorization and voice isolation

The current dashboard uses a single protected passcode operator. There is no platform-wide user or membership database. The signed-in operator can manage clinics that they have connected in that browser. Do not claim that per-clinic user memberships or multi-user identity provisioning are implemented.

The browser connects to the same-origin `/api/voice?tenant_id=<uuid>&text_only=1&tool_bridge=1` endpoint for the authenticated tool/control channel. The dashboard issues a short-lived HS256 voice token bound to the clinic ID and purpose. Node and Python derive matching tenant signing keys from `PLATFORM_JWT_SIGNING_SECRET` with HKDF-SHA256. The name is retained for token-signing compatibility; it is **not** a database or platform registry setting.

## Conversation and media reliability

Gemini Live Interactions handles live speech recognition, conversational reasoning, interruption handling, and generated speech over WebRTC. The browser creates a native RTCPeerConnection directly to Google's v1beta/interactions/{id}:webrtc endpoint. Its microphone RTP stream and remote assistant audio do not traverse Vercel. The authenticated Vercel WebSocket is control-only: it carries tool requests, approval cards/responses, status, diagnostics, and bounded conversation context for recovery.

The browser starts microphone capture from the Start gesture, before awaiting its tenant token or opening either network connection. A bounded in-memory PCM buffer retains detected speech, a short pre-roll, and short trailing silence for up to eight seconds. When the Google WebRTC data channel is ready, the browser sends an internal start-call text signal, replays the buffered caller audio in order, and then switches to live microphone frames. The internal signal is excluded from the visible caller transcript. This avoids silently losing the caller's first words during token, Vercel control, or WebRTC negotiation.

The initial Gemini Live Interaction is created with store=false, the firm's legal-intake system instruction, the configured opening greeting, and the six server-defined tool declarations. The server mints an interaction-scoped ephemeral auth token; only that token and the interaction ID are sent to the browser. The Gemini key saved for each firm must be a paid-tier key with Live Interactions access. Free-tier Gemini keys cannot start this WebRTC voice path.

The Vercel tool bridge continues to execute the existing availability, booking, rescheduling, cancellation, handoff, and call-ending handlers. Tool functions execute in background tasks so the control WebSocket remains able to receive approval or decline responses while a calendar mutation is waiting. Calendar changes are never executed directly in browser code. If the control connection drops, pending approvals are denied and the browser establishes a new authenticated bridge; the new Live Interaction receives bounded, unverified conversation context, and prior calendar operations or approvals are not treated as completed facts.

The server refuses a finish-call tool request unless conversation history contains a closure question, a clear caller confirmation, and an assistant goodbye; new caller speech cancels a pending browser close. The voice runtime stores the active clinic ID, signing key, origin, and opaque clinic connection cookie in a task-local Python ContextVar. Concurrent voice sessions do not share tenant connection context. The Node API checks the signed bridge token and uses the forwarded encrypted clinic cookie for all clinic database operations.

## Vercel runtime and duration

The Python ASGI app in `api/voice.py` imports the Pipecat FastAPI application from `agent/main.py`. The root `requirements.txt` supplies dependencies for Vercel's Python runtime. Keep the Vite framework and the current explicit API routing.

The connected Vercel Hobby project has a maximum function duration of 300 seconds. The authenticated Vercel tool-control WebSocket may close after about five minutes. The UI warns before that limit and restores the conversation through a new authenticated bridge and a new Gemini interaction. This is a hosting cap, not a setting the application can override. The Google-hosted WebRTC media leg is separate from the Vercel function.

The current product is a browser voice-test and intake workflow, not PSTN/phone transport or a production call-center guarantee. Provider-backed tests, concurrency/load tests, privacy review, and legal review are still required before real client-facing use.

## Previous registry and data migration

The previous Production application used Cloudflare D1 for the clinic directory and Render for per-clinic voice processes. The connected Cloudflare account exposed zero D1 databases and zero Worker scripts; no export was available through that connection. Old directory/configuration rows and provider credentials held only in that registry/runtime could not be recovered.

Each clinic's own Supabase project is separate from that old directory. Existing operational call/consultation records in those projects are not deleted by this correction. For each clinic:
1. Apply migration 0002 if needed.
2. Use **Connect existing clinic** in the browser with that clinic's existing Supabase project URL/key. It uses the existing workspace row or recovers the old tenant UUID from clinic-owned operational rows, then seeds a minimal profile with the same ID.
3. Complete the profile if a placeholder was created; the old D1 configuration could not be recovered.
4. Re-enter provider keys that cannot be recovered from the old runtime.
5. Verify call history and consultation data in that clinic's own database.

Do not create a central Supabase project to perform this migration. The app has no shared registry.

## Environment variables

Required server-side Vercel variables:
- `DASHBOARD_ADMIN_PASSCODE`
- `DASHBOARD_SESSION_SECRET` (at least 32 bytes; signs sessions and supports decryption of legacy `v1` clinic connection cookies)
- `PLATFORM_JWT_SIGNING_SECRET` (32-byte root for tenant voice/bridge token signing only)
- `TENANT_CREDENTIAL_ENCRYPTION_KEY` (32-byte AES-256-GCM key, 64 hexadecimal characters; encrypts provider credentials in each clinic DB)
- `APP_PUBLIC_URL` (exact HTTPS dashboard origin)

Optional provider defaults:
- `GEMINI_API_KEY`
- `CARTESIA_API_KEY`
- `CARTESIA_VOICE_ID`
- `CALCOM_API_KEY`

No Platform Supabase URL/key is required or supported. Prefer per-clinic provider credentials entered in the UI.

## Validation matrix

Before Production release, test:
- two or more clinics connected to different Supabase projects in the same browser;
- clinic A cannot read/write clinic B's workspace, provider secrets, call records, or consultations;
- disconnect, reconnect, browser reload, and database key rotation for one clinic;
- a new browser/device where clinics must be connected independently;
- missing migration, revoked key, wrong project URL, and unsupported publishable key;
- concurrent voice sessions with separate clinic cookies and task-local context;
- invalid/expired/wrong-clinic voice tokens and wrong-origin requests;
- Gemini, Cartesia, Cal.com scheduling changes, microphone permissions, interruption, disconnect, and the Vercel Hobby duration limit.
