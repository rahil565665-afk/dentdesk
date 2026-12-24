# CounselDesk — Legal Intake Assistant

CounselDesk is a passcode-protected, multi-firm dashboard for configuring and testing a dedicated AI voice-intake assistant for each law firm. The dashboard is hosted on Vercel. Each firm's Python/FastAPI Pipecat voice agent runs as its own Render Web Service. A central Supabase project stores the firm registry, memberships, deployment metadata and encrypted firm-database credentials; each firm also connects its own separate Supabase project for call and consultation records.

The browser tester streams microphone audio over an authenticated WebSocket. Gemini handles conversation reasoning in both speech modes. Gemini voice mode uses Gemini speech recognition and speech output. Cartesia voice mode uses Cartesia Ink for speech recognition and Cartesia Sonic for speech output. Cal.com is optional for consultation scheduling.

**Important legal boundary:** CounselDesk is an administrative intake and scheduling assistant, not an attorney, paralegal, legal-advice service or law firm. It must not provide legal advice, assess legal claims, promise representation, or imply that an attorney-client relationship exists. A firm's authorized staff must complete conflict screening and the firm's written engagement process before accepting representation. Callers should provide only basic contact details, conflict-check names and a high-level matter description. They must not be encouraged to share confidential or highly sensitive information before the firm's screening and engagement process. This demo is not legal-practice compliance certification and must be reviewed by the law firm before use with real enquiries.

## System architecture

- **Vercel:** Hosts the dashboard UI and Express API. It holds central platform Supabase and Render credentials as protected server-side environment variables.
- **Platform Supabase:** One separate central project stores law-firm metadata, membership/role assignments, Render service metadata, integration status, encrypted tenant Supabase credentials and redacted audit events.
- **Firm Supabase:** Each law firm connects its own Supabase project. Its database stores only that firm's call and consultation records. Apply `supabase/tenant-migrations/0001_dentdesk_operational_schema.sql` in each firm project.
- **Render:** The dashboard provisions one independent Python/Pipecat Web Service per firm from the private GitHub repository. Each agent gets its own tenant ID, Gemini/optional Cartesia and Cal.com provider secrets, and a tenant-derived signing key.
- **Voice providers:** Gemini is used for reasoning and, in native mode, speech recognition and speech generation. Cartesia can replace both speech recognition and output when selected. Cal.com is optional.

No Cloudflare Worker, D1 database, Pages project, or Cloudflare deployment configuration is part of this application.

## What the application does

The dashboard manages a separate Render agent for each law firm. It creates, inspects, redeploys and removes the firm's Render service. Each agent runs the shared repository's `agent/` directory with that firm's tenant ID, provider variables, signing key and firm settings.

Platform metadata is stored in the central Platform Supabase project. Each firm's own Supabase project stores its operational call and consultation metadata. A firm's Supabase URL and secret key are verified by the dashboard API and encrypted using AES-256-GCM before they are stored in the platform database. The browser and Python agent never receive that database secret. The agent obtains only its own firm's non-secret configuration and writes approved metadata through a short-lived, tenant-scoped signed dashboard bridge.

The assistant's configurable context includes the firm's greeting, practice areas, jurisdictions served, approved intake guidance, structured FAQs, IANA timezone, consultation hours, Cal.com selector, Cartesia voice ID and speech-output mode. It can collect preliminary contact details, opposing-party names for conflict screening, urgency and exact caller-stated deadlines, then route the enquiry to the firm. It does not calculate legal deadlines, advise callers how to respond to legal matters, or confirm that a firm has accepted a matter.

Call audio is streamed live to the configured speech/AI providers. Raw audio and the full conversation transcript are not stored persistently by this starter. The live transcript is displayed in the browser session only. The dashboard records metadata-only call events and consultation lifecycle data. Review retention, notice, consent, data residency, access controls and professional-conduct requirements with the firm's counsel before use.

## First-time database setup

Create a dedicated Supabase project for the platform registry. In that project's SQL Editor, run these migrations in order:

1. `supabase/migrations/202610260001_initial_schema.sql`
2. `supabase/migrations/202610270002_render_agents.sql`
3. `supabase/migrations/202612240003_platform_integrations.sql`

The platform database stores administrative metadata and encrypted integration envelopes only. Do not use it to store caller transcripts, matter narratives, caller contact details or consultation records.

For every firm, create a separate Supabase project. In that firm's SQL Editor, run:

```text
supabase/tenant-migrations/0001_dentdesk_operational_schema.sql
```

The create-firm flow verifies this schema before saving the firm's secret key. The GUI displays only a masked project reference and verification state; it never returns the secret key.

See [Platform Supabase setup and cutover](docs/platform-supabase-setup.md) for the environment variables, security requirements and migration notes for any older platform-registry data.

## Environment variables

Configure these protected server-side values in Vercel for **Preview** and **Production** as applicable:

- `DASHBOARD_ADMIN_PASSCODE` — dashboard administrator passcode, 8–128 characters.
- `DASHBOARD_SESSION_SECRET` — at least 32 random bytes; 64 hexadecimal characters recommended.
- `PLATFORM_JWT_SIGNING_SECRET` — separate 32-byte signing key for tenant and agent tokens.
- `APP_PUBLIC_URL` — exact HTTPS dashboard origin used by the deployment.
- `PLATFORM_SUPABASE_URL` — root HTTPS URL for the central platform Supabase project.
- `PLATFORM_SUPABASE_SECRET_KEY` — central Supabase server-side secret key or legacy service-role key; never a publishable/anon key.
- `TENANT_CREDENTIAL_ENCRYPTION_KEY` — stable 32-byte AES-256-GCM key, encoded as 64 hexadecimal characters. Losing or changing this key without re-encrypting the stored envelopes makes firm database credentials unrecoverable.
- `RENDER_API_KEY`, `RENDER_REPO_URL`, `RENDER_BRANCH`, `RENDER_REGION` — Render provisioning. `RENDER_OWNER_ID` is optional when the API key sees exactly one workspace.

Gemini, Cartesia and Cal.com credentials may be entered per firm. You may configure protected server-side defaults for local testing. Never put secrets in `VITE_*` or other browser-exposed variables. Never commit a real `.env`.

## Render provisioning

The dashboard needs a Render API key to create, inspect, redeploy, update or delete per-firm agent services. It also needs `RENDER_REPO_URL` and the Render service settings above. Render must be authorized to clone the private GitHub repository through its Git provider integration; a Render API key alone does not grant GitHub access.

Each new firm requires a Gemini API key for conversation reasoning. Cartesia mode additionally requires a Cartesia API key and voice ID. Gemini voice mode uses the Gemini API key for both speech recognition and speech generation. Cal.com is optional; it requires an API key plus either a numeric event type ID or a slug and exactly one username or team slug.

Render Free services may sleep after inactivity and cold-start. The dashboard wakes an agent only when a user explicitly starts a browser voice test. There is no hidden idle keepalive. A Render restart can interrupt an active WebSocket session. Do not treat the Free plan as an always-on production service guarantee.

## Voice pipeline and scheduling

- Conversation reasoning: Gemini in both speech modes.
- Gemini mode: Pipecat `GeminiSTTService` and `GeminiTTSService`.
- Cartesia mode: Pipecat `CartesiaTurnsSTTService` (Ink) and `CartesiaTTSService` (Sonic).
- Cal.com availability is read live from the selected event type. The assistant offers only provider-returned slots that also fit the firm's local weekly working hours and timezone.
- Booking and rescheduling re-check the exact requested slot after browser approval. Cal.com still arbitrates the final mutation; a conflicting or expired slot is not reported as booked.
- Booking, rescheduling and cancellation require explicit browser approval of the exact action. Existing booking changes additionally check attendee email identity.
- Without Cal.com, the assistant may collect a preferred callback window but must not claim a consultation was booked.
- The voice demo permits one active browser session per agent process. This is not a production-grade phone, WebRTC, NAT-traversal, or load-tested multi-client implementation.

## Legal intake safeguards

- The assistant remains an administrative intake assistant; it must not give legal advice, strategy, predictions, or interpretations of law.
- Before inviting a matter narrative, it asks for the prospective client's name and names of opposing parties, related entities and key people for conflict screening.
- It requests only a high-level, non-confidential summary before conflict screening.
- It does not claim the call is privileged or confidential and does not claim an attorney-client relationship exists.
- It captures exact caller-stated deadlines and urgency, but does not calculate or validate deadlines or promise that the firm can meet them.
- Human escalation in this browser demo is a visible handoff event only; it does not place a telephone call.

## Local development

1. Copy `.env.example` to an untracked `.env`.
2. Set the dashboard passcode/session/token secrets, `PLATFORM_SUPABASE_URL`, `PLATFORM_SUPABASE_SECRET_KEY` and `TENANT_CREDENTIAL_ENCRYPTION_KEY`.
3. Set `APP_PUBLIC_URL=http://localhost:3000`.
4. Install Node.js 22+, pnpm 11.25.0 and run:

   ```bash
   pnpm install --frozen-lockfile
   pnpm dev
   ```

The Vite client listens on `http://localhost:3000`; the Express API listens on port `3001`. Run `pnpm test` for the Node integration tests and `pnpm build` for TypeScript checks plus the production client build.

To test the agent locally, use Python 3.11+, create a virtual environment, install `agent/requirements.txt`, then configure `agent/.env`. Run `python -m unittest discover -s agent -p 'test_*.py'` for voice/calendar helper tests. The CI pipeline also installs the pinned provider dependencies and imports the FastAPI application, catching missing Pipecat/Google/Cartesia dependencies that syntax-only compilation cannot detect.

## Integrations that are not enabled

- **Twilio:** The dashboard currently has credential fields for future work only. `TWILIO_ENABLED` is forced to `false`; there is no Twilio API integration, phone webhook, Media Streams transport, phone-number provisioning or telephone transfer.
- **Phone transfer:** A request for staff records a browser handoff event and call-log flag. It does not place a call.
- **Persistent transcript/audio storage:** Not implemented. The app records call metadata and consultation lifecycle records only.

## Project structure

- `src/client/` — dashboard, firm setup, integrations, call activity and browser voice tester.
- `src/server/` — Express API, passcode authentication, central platform Supabase, encrypted tenant connections, Render provisioning and tenant-scoped agent bridge.
- `agent/` — Python/FastAPI Pipecat voice agent, scheduling policy, Gemini, Cartesia and Cal.com adapters.
- `supabase/migrations/` — central platform registry schema.
- `supabase/tenant-migrations/` — per-firm operational database schema.
- `docs/` — architecture, setup, provider and deployment notes.

## Production checklist and limits

This repository is an evaluation starter, not a law-practice management system, case-management platform, secure document portal, conflict-check engine, legal research tool or compliance certification. It does not automatically validate a firm's authority to practise in a jurisdiction. It does not persist full voice transcripts or raw audio. Phone transfer/telephony is not implemented. Only one active browser voice session per agent process is supported.

Before real use, configure the central Platform Supabase project and all three platform migrations, create and test one dedicated firm Supabase project, add a valid Render key and verify Render repository access, supply real Gemini/optional Cartesia/Cal.com credentials, and complete provider-backed browser voice testing. Also run a tenant-isolation review and privacy/legal review. Successful builds do not substitute for live provider credentials, a real calendar, a real microphone test, or production deployment verification.
