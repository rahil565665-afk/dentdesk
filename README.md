# CounselDesk

> **Architecture decision:** Each firm owns its own Supabase project. A central Supabase directory stores encrypted connection records and minimal encrypted display snapshots for cross-device discovery. Firm settings and operational records remain in the firm's own database.

CounselDesk is a passcode-protected dashboard for configuring and testing AI legal-intake assistants. The dashboard, Node API, and Python/Pipecat voice runtime run in **one Vercel project and one Production deployment**. Browser microphone and assistant audio travel through the authenticated Vercel/Pipecat WebSocket to Google's Gemini Live API. Creating a clinic creates a workspace record in that clinic's own Supabase project; it does not create another hosting service, Vercel project, deployment, or hostname.

## Supabase and clinic isolation

**Every firm connects its own independent Supabase project.** The shared registry contains only the global directory index, encrypted connection records, and minimal encrypted firm-directory snapshots needed for cross-device discovery and connection recovery.

Inside a clinic workspace, an administrator enters that clinic's Supabase project URL and secret/service-role key. The application verifies the connection and stores the clinic's workspace settings, encrypted integration credentials, call logs, and consultation metadata in that same clinic project. No other clinic's settings, credentials, calls, or consultations are stored there.

### First-time firm database provisioning

The Supabase **project itself must already exist** (create it in Supabase first). Adding a law firm in CounselDesk then creates the CounselDesk tables and workspace *inside that project*; it does not create a new Supabase project or use a pre-existing shared firm database.

When you create a new receptionist, the server checks the selected project's migration history and automatically applies the three bundled migrations in order:

1. `supabase/tenant-migrations/0001_dentdesk_operational_schema.sql` — call logs, conversation metadata, appointments, and schema-version tracking.
2. `supabase/tenant-migrations/0002_dentdesk_workspace_and_integrations.sql` — the firm's `dentdesk_firm` workspace, encrypted provider-integration table, and audit metadata.
3. `supabase/tenant-migrations/0003_dentdesk_tenant_foreign_key_compatibility.sql` — removes obsolete single-column `tenant_id` foreign keys from the operational tables. Schema v3 is required before the voice runtime issues a session token because call logs must be writable.

A project secret/service-role key is sufficient for normal server-side table access, but it cannot invoke Supabase's Management API to run DDL. For a project that has not been provisioned, provide a **Supabase Management API token** with `database_migrations_read` and `database_migrations_write` permissions for that project. The token is used only for the provisioning request; it is not stored in the browser directory, clinic database, cookie, or Python voice runtime. The token is supplied separately for each firm in the Add Law Firm form and is never stored or configured as a shared environment variable.

A project already at schema version 3 or later needs no migration token. A project at schema version 2 still needs a one-time Supabase Management API token with `database_migrations_read` and `database_migrations_write` permissions to apply migration 0003. If setup stops partway through, retrying checks migration history and applies only the missing migrations. Never run these migrations in a shared platform database. New-firm onboarding checks for an existing `dentdesk_firm` workspace, then assigns a fresh tenant ID; it does not attempt to adopt legacy call or appointment rows. Those historical rows are left untouched and are not visible to the new workspace. **Connect existing clinic** is a separate recovery path and requires the operational records in that project to identify exactly one legacy tenant ID.

### Where firm connections are kept

The shared directory is stored in the central Supabase project in `counseldesk_directory`. Run `supabase/central-directory.sql` in its SQL editor before deployment. Configure `PLATFORM_SUPABASE_URL` and `PLATFORM_SUPABASE_SECRET_KEY` as server-only Vercel variables. The migration enables RLS and restricts access to the service role.

Each firm's Supabase URL and secret key are encrypted by the Node server using AES-256-GCM with a tenant-bound key derived from `TENANT_CREDENTIAL_ENCRYPTION_KEY`. The encrypted connection is saved in the shared registry, so another device or a fresh Vercel function instance can open the same firm's own Supabase project without asking for the key again. Plaintext database credentials and the central Supabase secret are never sent to browser code. Registry snapshots are encrypted and deliberately omit the firm's knowledge base, provider credentials, call logs, appointments, and other operational data; the firm's own Supabase project remains the source of truth for all of that information.

For compatibility, existing path-scoped HttpOnly connection cookies are accepted as a one-time migration source. The browser sends each existing cookie only to that firm's matching API path; the server verifies the saved project, then writes the encrypted credential to the shared registry. Old local directory entries are imported automatically on the first authenticated visit from a browser that still has them. If a browser no longer has an old directory entry or its connection cookie has expired, the firm's data is still in its own Supabase project; use **Connect existing clinic** once to restore its shared connection.

Provider credentials (Gemini, Cartesia, Cal.com, and retained Twilio fields) remain encrypted with AES-256-GCM in the **same firm's own** `dentdesk_tenant_integrations` table. The Python runtime receives only the active firm's provider credentials over the short-lived authenticated bridge.

## Runtime architecture

- **Vercel:** one project hosts the Vite dashboard, Node/Express API, and shared FastAPI/Pipecat audio WebSocket at `/api/voice`. It carries microphone audio, Gemini-generated audio, authenticated tool calls, booking approvals, diagnostics, and session recovery.
- **Google Gemini Live:** the server-side Pipecat `GeminiLiveLLMService` uses the legacy `BidiGenerateContent` Live API with `models/gemini-4-live`. Google documents this model as available to eligible Free-tier Gemini API projects. The firm's saved Gemini key stays on the server and is never sent to browser code.
- **Microphone startup:** the Start action first unlocks/initializes browser audio output. On an initial voice call, microphone capture is deliberately held closed while the server generates the opening greeting. The browser releases the microphone only after it has received `repair.session.greeting.dispatched` from the server and its audio player reports `onBotStoppedSpeaking`; this prevents the caller from speaking over or interrupting the greeting. Only then does the browser start the bounded, in-memory speech prebuffer (up to eight seconds), send ordered 16 kHz PCM16 chunks, and hand off to the normal WavMediaManager microphone track. Initial and handoff chunks share a 100-frame server limit. A 30-second greeting guard fails closed without activating the microphone.
- **Legal-intake tools:** all six tools remain registered and executed on the server. Initial consultation booking requires a final, explicit spoken caller confirmation and a server-side exact-slot recheck immediately before the Cal.com write; it does not use a dashboard approval modal. Rescheduling and cancellation retain the browser approval flow. Handoff records a request in call activity only; this browser app does not notify staff or transfer a phone call.
- **Node API:** reads and writes the selected firm's own Supabase project using its encrypted connection retrieved from the shared registry.
- **Clinic database:** each clinic's own Supabase project holds that clinic's workspace settings, encrypted provider keys, call records, consultation records, and related operational metadata.
- **Shared registry:** Central Supabase stores firm IDs, encrypted Supabase connections, and encrypted profile snapshots for cross-device access. The per-firm Supabase project remains the source of truth for live firm configuration, provider keys, calls, and appointments.
- **Voice provider requirement:** voice uses the legacy Gemini Live `BidiGenerateContent` WebSocket API with `models/gemini-4-live`, which is available on eligible Free-tier Gemini API projects. Free-tier quotas and rate limits still apply; this does not use the paid-only Live Interactions/WebRTC endpoint. Browser-native speech synthesis is never used.

The app does not use a Cloudflare Worker, D1 registry, Render service provisioning, or per-clinic voice hosting in this target architecture.

For the detailed current architecture, runtime lifecycle, test commands, security boundaries, limitations, and next-developer checklist, see [`docs/DEVELOPMENT_HANDOFF.md`](docs/DEVELOPMENT_HANDOFF.md).

## Voice diagnostics

The shared voice runtime emits structured, content-redacted `VOICE_DIAGNOSTIC` events to Vercel runtime logs. Events correlate session setup, WebSocket/client readiness, typed input receipt and queueing, LLM-context dispatch, assistant response lifecycle, provider timeouts, pipeline errors, disconnects, and session completion. The diagnostic event schema records only stable error codes and bounded metadata; caller text, legal matter details, provider payloads, API keys, and connection cookies are excluded.

At the end of a session, the runtime stores a bounded batch of these events in `dentdesk_audit_events` in the active firm's own Supabase project. Authenticated firm administrators can read the latest events through `GET /api/tenants/:tenantId/voice-diagnostics?limit=100`. The runtime writes through the short-lived tenant-bound agent bridge at `POST /api/agent/voice-diagnostics`. This does not introduce a central telemetry database.

## Important Vercel WebSocket limit

The connected Vercel project is on the Hobby plan. Vercel documents a maximum function duration of **300 seconds** on Hobby, so a voice WebSocket may be terminated after approximately five minutes. The voice tester warns before that limit. Vercel Pro documents a higher maximum, subject to the plan and function configuration. This is a hosting limit, not an application retry setting.

The current product is a browser voice-test and intake workflow. It does not implement PSTN/phone calling and has not been provider-backed load-tested for production call-center traffic.

## Production environment variables

Configure these as protected server-side **Production** environment variables in Vercel:

Required:
- `DASHBOARD_ADMIN_PASSCODE` — 8–128 characters.
- `DASHBOARD_SESSION_SECRET` — at least 32 bytes. Signs dashboard sessions and is retained only to decrypt the oldest legacy `v1` connection-cookie format. Existing encrypted `v2` connection envelopes use the stable `TENANT_CREDENTIAL_ENCRYPTION_KEY` during one-time migration. New connections are stored centrally and are not issued as browser cookies.
- `PLATFORM_JWT_SIGNING_SECRET` — a 32-byte signing key used only to derive tenant-scoped voice/bridge token keys. The legacy variable name does **not** mean that a platform database exists.
- `TENANT_CREDENTIAL_ENCRYPTION_KEY` — stable 32-byte AES-256-GCM key encoded as 64 hexadecimal characters; encrypts provider credentials in each firm's database and the shared registry's database connection/profile records.
- `PLATFORM_SUPABASE_URL` — central project HTTPS URL.
- `PLATFORM_SUPABASE_SECRET_KEY` — central project server-only secret/service-role key.
- `APP_PUBLIC_URL` — exact HTTPS origin used by the dashboard and shared voice runtime.

Optional server-side provisioning credential:

Optional server-side defaults:
- `GEMINI_API_KEY`
- `CARTESIA_API_KEY`
- `CARTESIA_VOICE_ID`
- `CALCOM_API_KEY`

Prefer entering provider credentials separately in each clinic's Integrations page. They are encrypted and stored in that clinic's Supabase project. Never put secrets in `VITE_*` variables or client source.

**Required:** the central Supabase URL and secret are server-only bootstrap settings. Firm-specific credentials are entered in the dashboard. Do not use a public or anon key.

Keep `DASHBOARD_SESSION_SECRET` and `TENANT_CREDENTIAL_ENCRYPTION_KEY` stable. Changing the session secret invalidates dashboard sessions and the oldest legacy `v1` browser connection cookies; changing the tenant encryption key can make centrally stored firm connections, profile snapshots, or provider credentials unrecoverable. Do not paste secrets into chat or commit them to source control.

## Local development

Run the dashboard and Node API:

```bash
pnpm install
cp .env.example .env
pnpm dev
```

Run the shared Python voice app locally in a second terminal:

```bash
cd agent
python -m venv .venv
. .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
set -a
. ./.env
set +a
uvicorn main:APP --host 0.0.0.0 --port 10000 --no-access-log
```

Vite proxies `/api/voice` WebSocket requests to the local Python process. The local dashboard and voice processes must share the same `PLATFORM_JWT_SIGNING_SECRET` and `APP_PUBLIC_URL=http://localhost:3000`.

## Migration from the previous application

The prior Production version used Cloudflare D1 for a central clinic directory and per-clinic Render agents. That old registry could not be exported through the connected Cloudflare account (no D1 databases or Worker scripts were visible), so its profile/configuration rows and provider credentials are not directly migrated. However, the old clinic UUID is often also present in the clinic's own call, consultation, or conversation records.

The clinics' own Supabase projects and operational records are separate from that old directory. They are not deleted by this change. For each clinic:
1. Use **Connect existing clinic** to enter its existing Supabase project URL and secret key. Existing projects must have the two CounselDesk migrations installed. The automatic first-time provisioning flow is for **Add Law Firm**; it preserves the existing operational data and IDs when it creates a new workspace in a new project.
2. The dashboard first looks for its `dentdesk_firm` row. If it is missing, it tries to recover the original clinic UUID from that project's call, consultation, or conversation rows and creates a minimal profile placeholder with that same ID.
3. Complete the clinic profile in Firm Setup if the placeholder was created; profile information that existed only in the unavailable old registry cannot be recovered automatically.
4. Re-enter its Gemini, Cartesia, and Cal.com credentials if they are not already present in that clinic's database.
5. If no workspace row or operational tenant UUID exists in that project, the app cannot infer an old clinic ID. Use Add new clinic only when there are no existing records to preserve or you have separately recovered the original ID.
6. Test its calls and consultation records, and verify another clinic cannot access them.

Once the firm's encrypted connection has been imported into the shared registry, it is automatically available to every authorized device and survives Vercel redeployments. Existing firms are imported from the old browser directory and its per-firm cookies on first login. If those browser records are no longer present, connect the existing firm once from **Connect existing clinic**; do not create a new firm or overwrite the original Supabase project.

## Automated provider integration test lab

Open a firm workspace and use **Provider Connections → Integration test lab**.

The safe test suite uses the active firm's existing encrypted credentials server-side and performs:
1. A read/write/read-back/cleanup probe against that firm's own Supabase workspace and audit table.
2. A minimal Gemini text-generation request using the configured `GEMINI_TEXT_MODEL` (or the runtime default).
3. A short synthetic Cartesia Sonic TTS request, with the resulting PCM kept only in memory.
4. A Cartesia Ink-2 STT WebSocket test using that synthetic PCM, the same 16 kHz mono `pcm_s16le` format and the runtime's configured turn-end timeout.
5. A read-only Cal.com availability lookup for the next seven days, in the firm's timezone and using its configured event selector.

The safe suite does not create, cancel, or change calendar bookings. It records a single content-free `integration_test_run` audit event in the active firm's own Supabase project, containing only the run ID, check IDs, statuses, durations, and any cleanup-needed booking UIDs.

**Run booking round-trip** is a separate, explicit action. It uses one future slot returned by Cal.com and synthetic contact details on `example.com`, creates one booking, records its metadata in the firm's `receptionist_appointments` table, cancels it immediately at Cal.com, and marks the local record cancelled. Cal.com may still send provider notifications or trigger configured webhooks. If Cal.com does not confirm cancellation, the UI reports the booking UID and the firm audit record retains it for follow-up. Only run this against a dedicated test event type/calendar.

The test endpoint requires the authenticated dashboard session, same-origin request, and owner/manager role. It reads provider secrets from the active firm's encrypted integration rows; keys never go to the browser or appear in test results. Concurrent test runs for the same tenant are rejected. Provider calls use bounded timeouts, and the Cartesia audio sample and transcript are not persisted.

### Automated offline legal-intake call rehearsal

The repository now includes a deterministic text-call simulator that replays an end-to-end scripted consultation scenario against the production intake prompt, E.164 phone normalization, and Gemini retry-safety policy. It covers: direct booking intent; the caller volunteering their email with their name; a national phone number followed by the explicit country answer **America**; normalization to E.164 and one read-back confirmation; conflict-screening names; a read-only availability lookup; the exact-slot confirmation; and a separate explicit approval before the simulated booking is written.

The simulator uses a fake calendar and synthetic contact data. It makes **zero Gemini, Cartesia, Supabase, or Cal.com requests**, creates no real appointment, sends no email/webhook, and does not use a firm's saved credentials. Its booking count and approval state are asserted in CI, along with retry guards that prevent retrying after partial assistant output, while a tool is active, or while an approval/write is pending.

Run it locally with:

```bash
python agent/call_scenario_harness.py
```

CI runs the same scenario and its regression tests automatically through `python -m unittest discover -s agent -p 'test_*.py'`. This simulator verifies deterministic control flow and safety contracts; it does not claim to benchmark the actual Gemini model, browser microphone, network, or live provider response time. Production startup milestones are recorded separately (token, WebSocket, bot-ready, microphone, and first assistant speech) so cold-start delays can be isolated from provider latency.
A passing provider test checks the individual integration boundary; it does not replace a complete browser-call, microphone, tool-approval, webhook, or cross-tenant security test.

## Validation and release
CI runs TypeScript checks, Node integration tests, the Vite production build, Python dependency installation, Python compilation, Python unit tests, and an import check of the Vercel ASGI entrypoint.

Before replacing the existing Production release:
1. Confirm every clinic's own Supabase project has migrations 0001 and 0002 applied.
2. Configure `PLATFORM_SUPABASE_URL` and `PLATFORM_SUPABASE_SECRET_KEY` for Preview and Production, plus the existing dashboard and encryption secrets. The central Supabase credential must be a server-only `sb_secret_*` or legacy `service_role` key; never use a publishable or anon key.
3. Test connecting, disconnecting, reconnecting, and reloading at least two clinics with different Supabase projects in the same browser.
4. Test that clinic A cannot read clinic B's settings, provider credentials, call logs, or consultations.
5. Test a second browser/device and confirm that each clinic requires its own independent connection there.
6. Run real test sessions for Gemini, Cartesia if enabled, and Cal.com booking/rescheduling/cancellation.
7. Test microphone permissions, interruptions, disconnects, concurrent voice sessions, and the Hobby five-minute function limit.

A green CI build does not substitute for live Supabase, provider, voice, and tenant-isolation testing.

## Repository layout

- `src/client/` — dashboard, one-time legacy directory migration UI, settings, integrations, call activity, and voice tester.
- `src/server/` — Node API, passcode authentication, clinic-scoped encrypted connection handling, and Supabase access.
- `api/voice.py` — Vercel Python Function entrypoint for the shared voice runtime.
- `agent/` — Pipecat voice pipeline, task-local clinic bridge context, scheduling, and provider adapters.
- `supabase/tenant-migrations/` — schema migrations applied separately to each clinic's own Supabase project.

## Free plan limitations

Supabase Free permits two active free projects per owner/administrator across organizations. A central project plus one firm uses both slots. Additional independent firm projects require separate eligible ownership or a paid plan; do not assume unlimited free projects. Free projects can pause after a week of low activity, have 500 MB database quota per project and 5 GB monthly uncached egress per organization, and do not include automatic backups. A paused central project prevents directory access; a paused firm project prevents its operations. Plan backups, retention and recovery before using real client data. Free hosting is not an uptime guarantee. The central directory migration is additive and must be run before enabling this release.
