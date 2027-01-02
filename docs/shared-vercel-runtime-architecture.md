# Current shared Vercel runtime and tenant-data architecture

> **Repository source of truth:** `main` at the 2 January 2027 sweep snapshot. This document supersedes older architecture notes that state there is no central Supabase registry, that firm connections are browser-local only, or that the microphone starts before the opening greeting.

For the detailed audit snapshot, verification evidence, handoff notes, and outstanding risks, see [`DEVELOPMENT_HANDOFF.md`](DEVELOPMENT_HANDOFF.md). This document describes repository behavior; it does not assert that the live Production deployment has been updated to the same commit.

## Deployment boundary

One Vercel project contains:
- the Vite/React dashboard in `src/client/`;
- the Node/Express API in `src/server/`;
- the Python/FastAPI/Pipecat voice function at `/api/voice`, entered through `api/voice.py`.

The browser's microphone and assistant audio use the authenticated same-origin Vercel WebSocket. Firm onboarding does not create another hosting service, Vercel project, deployment, or hostname. The shared Python runtime handles multiple firms; request/session context is tenant-bound.

## Data boundary: central directory versus firm-owned database

**Central Supabase directory.** The Node API uses a dedicated central Supabase project with the `counseldesk_directory` table. It stores firm IDs, AES-GCM-encrypted firm-database connection records, encrypted minimal firm-directory snapshots, and connection-disconnect state. The directory is used for cross-device firm discovery and recovery. It is not the source of truth for a firm's call records, appointments, knowledge base, provider credentials, or other operational information.

Provision the central project by applying `supabase/central-directory.sql`. Configure the following as server-only Vercel variables:
- `PLATFORM_SUPABASE_URL`
- `PLATFORM_SUPABASE_SECRET_KEY`

The key must be a Supabase server secret/service-role key, never a publishable/anon key. `src/server/config.ts` validates the project URL and key shape before hosted startup.

**Each firm's own Supabase project.** This remains the source of truth for that firm's:
- `dentdesk_firm` workspace profile and receptionist configuration;
- `dentdesk_tenant_integrations` encrypted provider credentials;
- call logs, conversation metadata, consultation/appointment records, and firm-local audit events.

Apply the per-firm migrations in order:
1. `supabase/tenant-migrations/0001_dentdesk_operational_schema.sql`
2. `supabase/tenant-migrations/0002_dentdesk_workspace_and_integrations.sql`
3. `supabase/tenant-migrations/0003_dentdesk_tenant_foreign_key_compatibility.sql`

Schema version 3 is required by the voice path. New-firm provisioning can use the Supabase Management API with a scoped token where migrations are missing; existing projects should be reconnected/upgraded without replacing their operational data.

## Credential handling and isolation

- `TENANT_CREDENTIAL_ENCRYPTION_KEY` is a stable 32-byte key encoded as 64 hexadecimal characters. It is used to encrypt firm database connections stored in the central registry and provider credentials stored in each firm's database.
- AES-256-GCM records are tenant-bound. Do not change or discard this key unless a planned re-encryption/rotation process has been tested and backups are available.
- Node retrieves a firm's encrypted connection from the central registry and decrypts it in the selected tenant's request context before it accesses that firm's project.
- Legacy path-scoped HttpOnly cookies can be accepted as a one-time migration source for older clients when the central record is absent and the firm has not been explicitly disconnected. They are not the current authoritative store.
- The Python runtime does not decrypt firm database connections and must never receive plaintext Supabase URLs/keys.
- Voice tokens are short-lived and tenant-bound. Node and Python derive the matching signing key from `PLATFORM_JWT_SIGNING_SECRET` using HKDF-SHA256.
- Python uses task-local request/session context so concurrent voice sessions cannot overwrite one another's firm connection.
- Provider API keys remain encrypted and server-side; never expose them through `VITE_*` variables or client bundles.

## Authentication model and current limitations

The application currently uses a single shared administrator passcode. Successful authentication produces one global platform-admin identity; per-firm user identities, invitations, memberships, and tenant-scoped roles are not implemented. Do not describe this as multi-user law-firm access control.

The login path checks browser Origin and uses an in-memory limit of eight failed attempts per IP in a 15-minute window. Because that map is process-local, it is not a distributed/serverless brute-force control and may reset when an instance restarts or differ between instances. A shared rate limiter is a security follow-up before treating login throttling as production-grade.

Required hosted settings also include `DASHBOARD_ADMIN_PASSCODE`, `DASHBOARD_SESSION_SECRET`, `PLATFORM_JWT_SIGNING_SECRET`, `TENANT_CREDENTIAL_ENCRYPTION_KEY`, `PLATFORM_SUPABASE_URL`, `PLATFORM_SUPABASE_SECRET_KEY`, and `APP_PUBLIC_URL`. Keep session/encryption/signing keys protected and stable; never store real values in source control.

## Voice architecture and initial-call lifecycle

The normal voice path uses Pipecat's `GeminiLiveLLMService` with `models/gemini-4-live` by default. The firm Gemini API key stays server-side. `GEMINI_VOICE_ARCHITECTURE=cascade` (or `legacy`) selects the alternative cascade path where supported by the current runtime. Browser-native speech synthesis is not used for greetings, replies, or recovery prompts.

**Initial voice calls are greeting-first:**
1. The browser establishes the authenticated tenant voice session. A prewarmed session may be prepared before the user presses Start, but prewarming does not open the microphone or play the greeting.
2. The user's Start action initializes/unlocks browser audio output and sends `repair.session.start`.
3. The server generates the opening greeting. When the first completed assistant greeting response is observed, the server sends `repair.session.greeting.dispatched`.
4. The browser independently waits for the audio player's `onBotStoppedSpeaking` callback.
5. Only when both server dispatch/completion and browser playback completion have been observed does the browser start microphone capture and its bounded in-memory audio prebuffer.
6. The prebuffer sends ordered 16 kHz PCM16 chunks and hands off to the live WavMediaManager microphone track. Initial and handoff chunks share a 100-frame server limit.
7. A 30-second greeting guard fails closed if the greeting does not complete; microphone capture remains inactive.

Resume sessions do not replay the opening greeting. Text-only sessions do not request a microphone or use audio processors.

## Booking and legal-intake tool safeguards

The six server-side tools are:
- `open_consultation_slots`
- `book_initial_consultation`
- `reschedule_consultation`
- `cancel_consultation`
- `request_human_transfer`
- `finish_call`

Availability is read from the live Cal.com connection; firm working hours alone are never treated as proof that a slot is free. Initial consultation booking requires a clear spoken affirmative response to an assistant question explicitly about confirming/booking the appointment. A yes to a phone number, email, or other contact-detail read-back is not booking consent.

Before the initial booking write, the server validates required event-type fields, verifies the exact selected slot, guards duplicate/in-flight attempts, checks that caller consent is still current, and performs a final live availability recheck immediately before the Cal.com create call. Uncertain provider outcomes are not blindly resubmitted. The browser displays source-specific failure explanations and distinguishes a confirmed Cal.com booking from a failed dashboard record save.

Initial consultation booking does **not** require a dashboard approval modal. Rescheduling and cancellation still use the browser approval flow. Do not remove those approval checks or describe all calendar mutations as conversational-only.

A human-transfer request is currently saved as call activity metadata. It does not notify staff, call a phone number, or perform PSTN transfer. The finish-call tool requires the assistant to ask whether anything else is needed, receive clear caller confirmation that the conversation is finished, and deliver a goodbye.

## Diagnostics, recovery, and limits

Voice diagnostics are designed to be content-redacted: use session IDs, stage names, bounded counts/durations, and stable error codes. Do not log caller transcripts, legal details, raw PCM, provider payloads, API keys, bearer tokens, or connection cookies.

The browser uses heartbeat/recovery guards and bounded resume attempts; consult `src/client/voice-session.ts`, `src/client/VoiceTester.tsx`, `agent/voice_diagnostics.py`, and tests before changing timeouts. The current Vercel function limit is configured to 300 seconds in `vercel.json`; a WebSocket can be terminated by the hosting duration ceiling. Reconnection logic cannot remove this infrastructure limit.

The current product is a browser voice-test/intake workflow. PSTN calling, actual phone transfer, staff notification, production call-center load guarantees, and per-firm user management are not implemented. A text-only test cannot validate audio capture, transcription, playback, or barge-in.

## Local development and verification

The repository CI workflow runs the Node tests/build and Python tests/import checks. From the repository root:

```bash
pnpm install --frozen-lockfile
pnpm test
pnpm build
python -m compileall -q agent api/voice.py
python -m unittest discover -s agent -p 'test_*.py'
PYTHONPATH=agent python -c "from main import APP; from calcom import CalComClient; from scheduling import filter_slots_to_working_hours"
python -c "from api.voice import app; assert hasattr(app, 'routes')"
```

For local Python voice development, use `agent/.env.example` and `agent/requirements.txt`; the Python service listens on port 10000 by default and Vite proxies `/api/voice` to it. The Node dashboard/API uses the root configuration and port 3000/3001 as described in the root README.

A green CI result is necessary but not sufficient. Before client use, run real browser audio tests, firm-isolation tests against separate Supabase projects, and provider-backed Gemini/Cal.com booking scenarios.
