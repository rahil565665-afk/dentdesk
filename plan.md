# CounselDesk — Legal Intake Assistant Plan

**Product:** A passcode-protected multi-firm dashboard for configuring and testing a dedicated AI phone-intake assistant for each law firm.

## Product scope

CounselDesk provides one management dashboard and one isolated Render-hosted Python/Pipecat agent per law firm. The dashboard manages firm settings, practice areas, jurisdictions, approved intake guidance, FAQs, consultation hours, voice settings, provider connections, deployment status, usage metadata, call activity and a browser voice tester.

The assistant is strictly an administrative intake and scheduling tool. It is not an attorney and must never provide legal advice, interpret law, assess merits, predict outcomes, calculate deadlines, claim privilege, or imply representation has been accepted. It must collect conflict-check names before inviting any narrative, request only high-level non-confidential summaries, capture exact caller-stated deadlines without calculating them, and immediately route imminent deadlines or legal questions to firm staff. A conflict check is performed by the firm's authorized people and systems, not automatically by the assistant.

## Architecture

- `src/client/` — passcode sign-in, firm inventory, firm creation and settings, integrations, consultation activity, deployment/usage panels and browser voice tester.
- `src/server/` — dashboard API, session protection, Render provisioning, private D1 control-plane client, encrypted firm integration handling and signed tenant-scoped agent bridge.
- `agent/` — independent Python/FastAPI Pipecat assistant, Deepgram Flux speech recognition, Gemini conversation reasoning/TTS, optional Cartesia output, Cal.com adapter and signed dashboard bridge.
- `control-plane/` — Cloudflare Worker with D1 platform metadata, firm membership lookup, encrypted integration envelopes and audit events.
- `supabase/tenant-migrations/` — dedicated operational schema to apply in each firm's own Supabase project.

Each agent is pinned to one tenant UUID and one tenant-derived signing key. It receives no Supabase key or platform service token. It can request only its own configuration and write allowed call/consultation metadata through a short-lived signed bridge. The browser never receives firm database credentials.

## Legal intake flow

1. Identify new enquiry versus existing-client call.
2. For a new enquiry, collect contact details and broad matter type, then the prospective client's and opposing parties' names needed for conflict screening.
3. Do not invite detailed matter facts, confidential information, admissions, evidence or sensitive identifiers before the firm's conflict and engagement process.
4. Collect only a high-level summary, practice area, jurisdiction, urgency, consultation preference and exact caller-stated deadlines.
5. Escalate imminent deadlines, requests for legal advice, possible conflicts, existing-client case questions and anything outside firm-approved intake material to an authorized human.
6. Use firm consultation hours and the configured calendar. Only offer returned slots. Booking changes require exact browser approval and attendee-email verification.
7. State clearly that the assistant is not an attorney, this intake does not establish representation, and a consultation booking does not mean the firm has accepted the matter.

## Data and privacy boundaries

- Dashboard firm metadata and encrypted provider-credential envelopes live in the private D1 control plane.
- Each firm's dedicated Supabase project holds tenant-scoped operational call and consultation metadata.
- No raw audio or full voice transcript is persisted by the starter; the live transcript is session-only in the browser.
- This is not a case-management system, document portal, legal conflict-check engine, legal research system or compliance certification.
- The firm's legal, privacy and security leads must approve the scripts, data notice, intake questions, retention, access controls and jurisdiction-specific professional requirements before real use.

## Voice and consultation integrations

- Deepgram Flux provides incoming speech recognition and turn detection.
- Gemini provides conversation reasoning and default native speech output.
- Cartesia is optional for streaming speech synthesis.
- Cal.com is optional for external consultation availability, booking, rescheduling and cancellation. Browser approval is mandatory for mutations.
- Twilio is not connected: its credential fields are storage-only and `TWILIO_ENABLED=false`. Human handoff in the browser demo is an event, not a telephone transfer.

## Deployment and operational limits

Render provisions one Python Web Service per firm from the private repository's `agent/` directory. The dashboard server requires protected `RENDER_API_KEY`, `RENDER_REPO_URL`, `DEEPGRAM_API_KEY`, control-plane URL/token, tenant credential encryption key, dashboard passcode and signing secrets. Gemini may be configured as a protected server default or supplied per firm. Never commit secrets.

Render Free services may sleep. The dashboard wakes an agent only after a user starts a browser test; there is no scheduled keepalive. Only one active browser voice session is accepted per agent process. The current WebSocket demo is not production telephone infrastructure and has not been load-tested at scale.

## Validation gates

- Verify collection and nested API routes through the Vercel dispatcher, including empty optional wildcard segments.
- Run GitHub CI for the dashboard build/typecheck and Python syntax checks.
- Test browser login/session, create firm, configure settings, connect a firm Supabase project and verify tenant isolation.
- Test a full browser intake conversation, conflict-screening handoff, consultation availability, booking approval, reschedule and cancel.
- Test invalid/revoked keys, missing schemas, control-plane/Supabase outages, Render provisioning failures and duplicate retry prevention.
- Confirm that no raw audio, transcripts, legal narratives or secrets are emitted to logs.
- Keep production environment, D1, Worker and signing/encryption secrets separate from preview.
