# CounselDesk — Legal Intake Assistant Plan

## Product scope

CounselDesk provides a Vercel-hosted management dashboard and one isolated Render-hosted Python/Pipecat agent per law firm. The dashboard manages firm settings, practice areas, jurisdictions, approved intake guidance, FAQs, consultation hours, voice settings, provider connections, deployment status, usage metadata, call activity and a browser voice tester.

The assistant is strictly an administrative intake and scheduling tool. It is not an attorney and must never provide legal advice, interpret law, assess merits, predict outcomes, calculate deadlines, claim privilege, or imply representation has been accepted. It must collect conflict-check names before inviting any narrative, request only high-level non-confidential summaries, capture exact caller-stated deadlines without calculating them, and route urgent or legal questions to firm staff.

## Architecture

- `src/client/` — dashboard sign-in, firm inventory, firm creation/settings, provider connections, call activity and browser voice tester.
- `src/server/` — Express API, passcode authentication, Platform Supabase registry, encrypted firm integrations, Render provisioning and tenant-scoped signed agent bridge.
- `agent/` — independent Python/FastAPI Pipecat agent, Gemini reasoning, Gemini or Cartesia speech, Cal.com adapter and bridge client.
- `supabase/migrations/` — central Platform Supabase registry and encrypted integration schema.
- `supabase/tenant-migrations/` — operational schema installed independently in each firm's Supabase project.
- `docs/` — architecture, setup/cutover, provider and deployment notes.

The dashboard is hosted by Vercel. Platform Supabase stores administrative metadata and encrypted firm Supabase credential envelopes only. Each firm's separate Supabase project stores its own call and consultation records. Render runs one isolated agent per firm.

Each agent is pinned to one tenant UUID and one tenant-derived signing key. It receives no Supabase key, Platform Supabase key, credential-encryption key or Render API key. It can request only its own non-secret configuration and write allowed metadata through a short-lived signed bridge. The browser never receives database credentials.

## Legal intake flow

1. Identify new enquiry versus existing-client call.
2. For a new enquiry, collect contact details and broad matter type, then the prospective client's and opposing parties' names required for conflict screening.
3. Do not invite detailed matter facts or confidential information before the firm's conflict and engagement process.
4. Collect only a high-level summary, practice area, jurisdiction, urgency, consultation preference and exact caller-stated deadlines.
5. Escalate imminent deadlines, requests for legal advice, possible conflicts, existing-client case questions and anything outside firm-approved intake material to authorized staff.
6. Use only current Cal.com-returned slots that also fit the firm's working hours/timezone. Booking changes require exact browser approval and attendee-email verification.
7. State clearly that the assistant is not an attorney, intake does not establish representation, and a consultation booking does not mean the firm has accepted the matter.

## Data and privacy boundaries

- Platform Supabase holds firm metadata, membership mappings, Render deployment metadata, non-secret integration status and encrypted firm Supabase credential envelopes.
- Each firm's dedicated Supabase project holds that firm's call and consultation metadata.
- No raw audio or full voice transcript is persisted by the starter; the live transcript is session-only in the browser.
- The Python agent does not receive either platform or firm Supabase credentials.
- The starter is not a case-management system, document portal, legal conflict-check engine, legal research system or compliance certification.

## Voice and consultation integrations

- Gemini provides conversation reasoning in both voice modes.
- Gemini mode uses Gemini STT and TTS.
- Cartesia mode uses Cartesia Ink STT and Cartesia Sonic TTS.
- Cal.com is optional and supplies live consultation availability, booking, rescheduling and cancellation. The application filters slots against the firm's configured hours and re-checks the selected slot after browser approval.
- Twilio is not connected: its credential fields are storage-only and `TWILIO_ENABLED=false`. Browser human handoff is an event, not a phone transfer.

## Deployment and operational limits

Render provisions one Python Web Service per firm from the private repository's `agent/` directory. The dashboard server needs a protected `RENDER_API_KEY`, repository and owner settings, central Platform Supabase URL/key, dashboard passcode/session/signing secrets and the firm-credential encryption key. Each firm needs a Gemini key; Cartesia and Cal.com are optional based on features selected.

Render Free services may sleep. The dashboard wakes an agent only after a user starts a browser test; there is no scheduled keepalive. Only one active browser voice session is accepted per agent process. The current WebSocket demo is not production telephone infrastructure and has not been load-tested at scale.

## Validation gates

- Apply all central Platform Supabase migrations and verify the dashboard health endpoint.
- Configure firm Supabase and run two-firm isolation tests with separate projects.
- Run GitHub CI for dashboard typecheck/build/tests, Python unit tests and provider import smoke tests.
- Test firm create, credential connect/rotate/disconnect, Render provision/redeploy/delete and restart behavior.
- Test Gemini and Cartesia browser voice, interruption, WebSocket disconnect, provider errors and one-session lock.
- Test Cal.com availability, out-of-hours filters, stale slots, booking approval, reschedule, cancellation and timezone/DST boundaries.
- Verify that no raw audio, caller narratives or secrets are emitted to logs.
- Confirm migration/backups of any older platform-registry data before retiring it.
- Complete security, privacy, retention, consent and professional-conduct review before real customer traffic.
