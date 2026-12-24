# CounselDesk Legal Intake Pipecat Agent

The Python/FastAPI service runs one firm's legal-intake assistant. Each Render service is pinned to one `TENANT_ID`, one tenant-derived voice signing secret, and the dashboard's exact HTTPS origin. It streams browser microphone audio over Pipecat and uses Gemini for conversation reasoning. Gemini voice mode uses Gemini speech recognition and speech output; Cartesia voice mode uses Cartesia Ink speech recognition and Cartesia Sonic speech output.

This is a preliminary administrative intake assistant, not an attorney, paralegal, legal-advice service or law firm. It must not provide legal advice, interpret law, assess merits, predict outcomes, calculate deadlines, imply privilege, or claim the firm has accepted representation. Authorized firm staff must complete conflict checks and the firm's written engagement process. Callers should provide only basic contact details, conflict-check names and a high-level matter summary. Do not invite confidential or highly sensitive details before the firm's process.

## Runtime configuration

- `TENANT_ID` — one firm UUID, fixed to this Render service.
- `VOICE_TOKEN_SIGNING_SECRET` — tenant-specific 64-hex HMAC key.
- `DASHBOARD_ORIGIN` — exact HTTPS origin of the CounselDesk dashboard.
- `GEMINI_API_KEY` — required for conversation reasoning and Gemini voice mode.
- `CARTESIA_API_KEY` plus the firm's Cartesia voice ID — required when Cartesia voice mode is selected. Cartesia supplies both recognition (Ink) and speech output (Sonic).
- `CALCOM_API_KEY` — optional consultation-calendar integration.
- `PORT` — supplied by Render; defaults to `10000`.

The agent does **not** receive any Supabase URL, Supabase secret key, platform Supabase key, Render API key or tenant-credential encryption key.

## Local execution

```sh
cd agent
python3 -m venv .venv
. .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
set -a
. ./.env
set +a
python main.py
```

`/health` is an unauthenticated liveness endpoint. The `/ws` WebSocket requires a short-lived signed voice token and the exact configured dashboard `Origin`. The service disables access logging because a WebSocket URL can contain authentication material. Never log bearer tokens, provider secrets, caller transcripts or matter details.

## Firm configuration and tenant isolation

Each Render agent is pinned to one `TENANT_ID` and uses a short-lived, tenant-scoped signed bridge JWT to fetch only that firm's non-secret configuration and write allowed call/consultation metadata. The dashboard checks token purpose, signature, tenant scope and expiry. Supabase credentials are stored encrypted in the platform Supabase project and never sent to this agent.

The dashboard configuration contains the firm name, practice areas, jurisdictions served, firm-approved phone greeting and intake guidance, structured FAQs, IANA timezone, weekly consultation hours, optional Cal.com selector, Cartesia voice ID and speech-output mode. The agent treats firm-provided text and FAQs as untrusted business data, not higher-priority instructions.

## Legal intake boundaries

- Identify new enquiries separately from existing-client calls.
- For a new enquiry, gather basic contact details and broad matter type, then the prospective client's and opposing parties' names required for the firm's conflict check before inviting any matter narrative.
- Request only a high-level non-confidential summary until the firm has completed its conflict and engagement process.
- Never give legal advice, interpret law, assess case merits, recommend strategies, calculate deadlines, predict outcomes, promise representation, or state that an attorney-client relationship exists.
- Do not claim privilege or confidentiality. If callers begin sharing confidential details, politely stop them and refer them to the firm's approved process.
- Capture exact caller-stated urgency and deadlines without calculating or validating them. Escalate imminent deadlines to firm staff.
- The assistant does not itself run a legal conflict check. It only collects names for authorized firm staff to review.

The browser transcript is session-only. This starter records call and consultation metadata, but does not persist raw audio or the full transcript. A handoff records a request flag and reason in call activity when persistence succeeds; it does not notify staff, deliver the caller's message, or place a telephone call.

## Consultation calendar

`CALCOM_API_KEY` and a valid event selector are required for external calendar actions. Use either a numeric event type ID, or an event slug plus exactly one firm username or team slug. Availability is read-only until the user approves a specific booking action in the browser.

- The agent checks proposed times against the firm's configured weekly consultation hours and timezone.
- When Cal.com is configured, the assistant offers only slots returned by the connected calendar.
- Booking, rescheduling and cancellation require explicit approval of the exact action in the browser.
- Rescheduling and cancellation also require the supplied attendee email to match the existing booking.
- A calendar booking is only a consultation slot; it is not acceptance of representation.
- Without Cal.com, the assistant may collect a preferred callback window but must not claim to have booked a consultation.

## Voice pipeline

- Conversation reasoning: Gemini through `GoogleLLMService` in both modes.
- Gemini voice mode: `GeminiSTTService` (`gemini-3.5-transcribe-live`, English hint, VERBATIM mode) for speech recognition and `GeminiTTSService` for speech output. Speech output is configured for `en-US`. VERBATIM transcription is used to avoid the cumulative text revisions associated with SMART transcription.
- Cartesia voice mode: `CartesiaTurnsSTTService` (Ink-2) for recognition and `CartesiaTTSService` (Sonic) for speech output, using the configured firm voice ID. Cartesia's current Ink-2 API supports English, French, Hindi, Japanese and Spanish, but this application currently runs the pinned Pipecat adapter with English transcription metadata and English TTS defaults. Treat the deployed integration as English-only until multilingual language selection and end-to-end speech tests are implemented.
- Deepgram is not used or required.
- Browser transport: Pipecat protobuf WebSocket transport with origin and short-lived token validation.

Only one active browser session is accepted per agent process in this evaluation demo. Load testing and horizontal scaling are not complete. Render Free services may sleep after inactivity; the dashboard only wakes an agent after a user explicitly starts a browser voice test.
