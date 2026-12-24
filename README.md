# CounselDesk — Legal Intake Assistant

CounselDesk is an administrator-only, passcode-protected multi-firm evaluation dashboard for configuring and testing a dedicated AI voice-intake assistant for each law firm. It currently uses one shared platform-admin passcode; individual firm-user accounts, invitations and tenant-scoped role enforcement are not implemented. It is built with React, Express, Python/FastAPI, and Pipecat. The browser tester streams microphone audio over an authenticated WebSocket. Gemini handles conversation reasoning. Gemini voice mode uses Gemini speech recognition and speech output; Cartesia voice mode uses Cartesia Ink for speech recognition and Cartesia Sonic for speech output.

The application supports preliminary enquiry intake, firm-approved information and FAQs, practice-area and jurisdiction context, consultation scheduling, call activity, integration configuration, and a browser voice-test lab. Each firm receives an independent Render-hosted agent and its own Supabase project. Cal.com is an optional external consultation-calendar integration. Every firm has its own IANA timezone and weekly consultation hours.

**Important legal boundary:** CounselDesk is an intake and scheduling assistant, not a legal adviser or a law firm. It must not provide legal advice, assess legal claims, promise representation, or imply that an attorney-client relationship exists. A firm's authorized staff must complete conflict screening and the firm's written engagement process before accepting representation. Callers should provide only basic contact details, the names required for conflict checks, and a high-level matter description. They must not be encouraged to share confidential or highly sensitive information before the firm's screening and engagement process. This demo is not legal-practice compliance certification and must be reviewed by the law firm before use with real enquiries.

## What the application does

The CounselDesk dashboard manages one independent Python/Pipecat voice assistant service per law firm. The dashboard uses the Render API to create, inspect, redeploy, and remove each firm's Render service. Each service runs the shared agent source with a firm-specific tenant ID, provider environment, signing key and firm settings. Provider secrets are submitted to the dashboard server and stored only in the appropriate protected provider environment or encrypted firm integration store.

The dashboard stores firm metadata and encrypted integration envelopes in a dedicated platform-owned Supabase project. Each firm's separate Supabase project stores its own call and consultation records. Firm database keys are encrypted with AES-256-GCM before being stored in the platform database. The browser and Python voice agent never receive a firm's Supabase secret key. The agent requests only its own firm's non-secret configuration and writes allowed metadata through a short-lived tenant-scoped signed bridge.

The assistant's configurable context includes the firm's greeting, practice areas, jurisdictions served, approved intake guidance, structured FAQs, IANA timezone, consultation hours, Cal.com selector, Cartesia voice ID and speech-output mode. It can collect preliminary contact details, opposing-party names for a conflict check, urgency and exact caller-stated deadlines, then route the enquiry to the firm. It does not calculate legal deadlines, advise callers how to respond to legal matters, or confirm that a firm has accepted a matter.

Call audio is streamed live to the configured speech/AI providers. Raw audio and the full conversation transcript are not stored persistently by this starter. The live transcript is displayed in the browser session only. The dashboard records metadata-only call events and consultation lifecycle data. Review retention, notice, consent, data residency, access controls and professional-conduct requirements with the firm's counsel before use.

## Legal intake safeguards

- The assistant must clearly remain an administrative intake assistant and must not provide legal advice, legal opinions, strategy, predictions or interpretations of law.
- Before asking for a matter narrative, it asks for the prospective client's name and the names of opposing parties, related entities and other key people required for conflict screening.
- It requests only a high-level, non-confidential summary before conflict screening. It should pause callers who begin sharing sensitive details and explain that the firm's staff must complete its screening and engagement process.
- It does not claim the call is privileged, confidential, or sufficient to create an attorney-client relationship.
- It captures exact dates and urgency as stated by callers, but does not calculate deadlines or promise the firm can meet them. Imminent deadlines are escalated to human staff.
- Consultation bookings, reschedules and cancellations require the browser user to approve the exact calendar action. A successful booking does not mean the firm has accepted representation.
- Human escalation records a handoff-request flag and reason in call activity only when the database update succeeds. It does not notify firm staff, deliver the caller's message, place a telephone call or transfer the session.

Do not test this application with live confidential matter details until the law firm has approved the intake script, privacy notice, conflict-check workflow, data handling and required professional safeguards.

## Voice and consultation behavior

- Gemini handles conversation reasoning in both voice modes.
- Gemini voice mode uses `GeminiSTTService` and `GeminiTTSService` with the firm's Gemini API key.
- Cartesia voice mode uses Cartesia Ink speech recognition and Cartesia Sonic speech output; it requires a Cartesia API key and voice ID.
- Deepgram is not required or used.
- The firm's weekly hours and IANA timezone are used as scheduling constraints. When Cal.com is configured, availability comes from the connected event type/calendar; only returned slots may be offered. Without a calendar connection, the assistant may collect a preferred callback window but must not claim a consultation is booked.
- Cal.com needs a numeric event type ID, or an event slug plus exactly one firm username or team slug.
- Existing consultation changes require an attendee-email match and browser approval of the exact change.
- The browser voice tester permits one active session per agent process in this evaluation demo. It is not production-grade telephone, WebRTC, call recording or load-tested infrastructure.

## Integrations

- **Gemini:** conversation reasoning and, in Gemini voice mode, speech recognition and speech output.
- **Cartesia:** Ink speech recognition and Sonic speech output in Cartesia voice mode.
- **Cal.com:** optional external consultation calendar. Booking mutations require browser approval.
- **Supabase:** one dedicated project per firm. Apply the firm schema migration in that firm's project.
- **Platform Supabase:** dedicated platform-owned database for firm metadata, encrypted integration envelopes and redacted audit events. It is separate from each firm's operational database.
- **Authentication limitation:** one shared platform-admin passcode currently grants access to all firms. Do not give it to firm clients or treat the app as a multi-user production SaaS until individual identity and tenant-scoped authorization are implemented.
- **Render:** one Python/Pipecat web service per firm.
- **Twilio:** credential fields may be retained for future work, but `TWILIO_ENABLED=false`. The app does not call Twilio, configure webhooks, provision phone numbers or transfer telephone calls.

## Prerequisites

- Node.js 22+ and pnpm 11.25.0 for the dashboard.
- Python 3.11+ for the voice agent.
- A dedicated platform Supabase project for firm metadata and encrypted integration envelopes.
- A separate Supabase project for each firm and permission to apply the operational schema migration.
- A Render account/API key and permission for Render to clone the private GitHub repository.
- A Gemini API key for conversation reasoning. Cartesia mode additionally requires a Cartesia API key and voice ID; Gemini mode uses Gemini for speech recognition and speech output. Cal.com is optional.

Keep `DASHBOARD_ADMIN_PASSCODE`, signing secrets, Render API keys, platform Supabase secret keys, encryption keys, Gemini/Cartesia keys, and firm Supabase keys out of source control. The shared passcode is for a trusted platform operator only; it currently grants platform-wide access. Never put a secret in a browser-exposed `NEXT_PUBLIC_*` or `VITE_*` variable.

## Local dashboard setup

1. Copy `.env.example` to an untracked `.env`.
2. Set `DASHBOARD_ADMIN_PASSCODE`, `DASHBOARD_SESSION_SECRET`, `PLATFORM_JWT_SIGNING_SECRET`, `PLATFORM_SUPABASE_URL`, `PLATFORM_SUPABASE_SECRET_KEY`, and `TENANT_CREDENTIAL_ENCRYPTION_KEY`. Use a dedicated platform Supabase project; do not point this setting at a firm's operational database. Use separate high-entropy 32-byte keys encoded as 64 hexadecimal characters for signing and encryption.
3. Set `APP_PUBLIC_URL=http://localhost:3000`. Configure Render and provider credentials only when testing provisioning.
4. Install and run:

   ```bash
   pnpm install --frozen-lockfile
   pnpm dev
   ```

The Vite client listens on `http://localhost:3000`; the Express API listens on port `3001`. Use `pnpm build` for the production client build.

## Vercel hosted dashboard configuration

For each hosted deployment, configure these project environment variables in Vercel. Set them for both **Production** and **Preview** when those environments are used:

- `DASHBOARD_ADMIN_PASSCODE` — 8–128 characters; the dashboard administrator passcode.
- `DASHBOARD_SESSION_SECRET` — at least 32 random bytes (64 hexadecimal characters recommended); signs dashboard sessions.
- `PLATFORM_JWT_SIGNING_SECRET` — a separate 32-byte signing secret (64 hexadecimal characters recommended); signs tenant-scoped platform/agent tokens.
- `APP_PUBLIC_URL` — the exact HTTPS dashboard origin used by the deployment.
- `PLATFORM_SUPABASE_URL` and `PLATFORM_SUPABASE_SECRET_KEY` — the dedicated platform metadata database and its backend-only secret key.
- `TENANT_CREDENTIAL_ENCRYPTION_KEY` — 32-byte AES-256-GCM key (64 hex characters) used to encrypt each firm's Supabase credential.

Keep all passcodes, tokens, signing keys and encryption keys as Vercel Secret environment variables. Use a dedicated production platform Supabase project, separate from Preview and every firm's operational database. Do not expose secrets through `VITE_*` variables or commit them to source control.

**After changing an environment variable, create a new deployment in the affected environment.** Existing deployments retain the environment values they were created with. Prefer a new Git-triggered deployment from the production branch when refreshing Production configuration, and confirm that the new deployment is assigned to the production domain.

## Platform Supabase setup

The dashboard requires one dedicated platform Supabase project. It stores only firm metadata, Render service identifiers, role membership, encrypted firm database credentials and redacted audit events. It must not store call transcripts, caller records, appointment details or other firm operational data.

Apply the platform migrations in order using the platform project's SQL Editor:

1. `supabase/migrations/202610260001_initial_schema.sql`
2. `supabase/migrations/202610270002_render_agents.sql`
3. `supabase/migrations/202612230003_platform_integrations.sql`
4. `supabase/migrations/202612240004_platform_metadata_only.sql`

The fourth migration refuses to drop any non-empty legacy call, transcript or appointment tables. If it aborts, export and move those records to each corresponding firm-owned Supabase project before retrying; see the platform migration guide for the row order and tenant mapping. Then configure `PLATFORM_SUPABASE_URL` and `PLATFORM_SUPABASE_SECRET_KEY` as protected Vercel environment variables. The platform key must be a backend-only Supabase secret key (or legacy `service_role` key). The dashboard verifies the platform database on `/api/health`; a green health response includes a successful database query.

The old Cloudflare Worker/D1 control plane is no longer used by the application. Do not configure a Worker URL, D1 binding or Worker service token. The old D1 account was not accessible through the connected Cloudflare account, so its data could not be transferred automatically. See [the platform migration guide](docs/per-agent-supabase-architecture.md#migration-and-production-rollout) for the exact row mapping and legacy encrypted-credential handling before switching production.

## Firm Supabase setup

For each firm, create or select a dedicated Supabase project. In that project's SQL Editor, run:

```text
supabase/tenant-migrations/0001_dentdesk_operational_schema.sql
```

Then enter the HTTPS Supabase project URL and a service-role/secret key in the firm's onboarding form. The dashboard verifies the schema and encrypts the connection credentials before storing their envelope in the platform database. The key is never sent to the browser bundle or the Python voice agent.

The migration creates firm-scoped operational tables for call logs, conversation-message schema support, consultation metadata and schema versioning. The current voice agent writes metadata-only call and consultation lifecycle records; it does not persist the full transcript. Apply the migration to a fresh, dedicated firm project, and review existing data and policies before applying it to a project that already contains records.

## Render provisioning

The dashboard needs these protected server-side variables to create firm agents:

- `RENDER_API_KEY`
- `RENDER_REPO_URL` pointing to the private CounselDesk repository
- `RENDER_BRANCH` (normally `main`)
- `RENDER_REGION`

You may also configure `RENDER_OWNER_ID` when the Render API key can access more than one workspace. Gemini may be provided in the firm's onboarding form or as a protected server default. Cartesia and Cal.com keys may be supplied per firm. Render must be authorized to clone the private repository through its Git provider integration; a Render API key alone does not grant GitHub repository access.

Render Free services may sleep after inactivity. The dashboard wakes an agent only when a user explicitly starts a browser voice test. There is no background keepalive. A Render restart can disconnect an active WebSocket session.

## Run the Pipecat agent locally

From `agent/`:

```bash
python3 -m venv .venv
. .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
```

Set `TENANT_ID`, `GEMINI_API_KEY`, `DASHBOARD_ORIGIN`, and `VOICE_TOKEN_SIGNING_SECRET`. For Cartesia voice mode, also set `CARTESIA_API_KEY` and include the firm's Cartesia voice ID in firm configuration. The agent does not need a Supabase URL or Supabase secret key. The dashboard gives it a short-lived, tenant-scoped signed bridge token.

## Project structure

- `src/client/` — CounselDesk dashboard, passcode sign-in, firm setup, integrations, call activity and browser voice tester.
- `src/server/` — API, authentication, Render provisioning, platform Supabase database access, encrypted firm integrations and tenant-scoped agent bridge.
- `agent/` — Python/FastAPI Pipecat legal-intake agent, Gemini, Cartesia and Cal.com adapter.
- `src/server/integrations/platform-supabase.ts` — central platform Supabase repository.
- `supabase/tenant-migrations/` — firm-owned Supabase operational schema.

## Current limitations

CounselDesk is an evaluation starter, not a law-practice management system, case-management platform, secure document portal, conflict-check engine, legal research tool or compliance certification. It does not automatically validate a firm's authority to practise in a jurisdiction. It does not persist full voice transcripts or raw audio. Phone transfer/telephony is not implemented. Only one active browser voice session per agent process is supported. Test end-to-end access, isolation, retention and recovery before any real-world use.
