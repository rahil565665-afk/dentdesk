# CounselDesk Legal Intake Pipecat Agent

The Python/FastAPI service runs one firm's legal-intake assistant. Each Render service is pinned to one `TENANT_ID`, one tenant-derived voice signing secret, and the dashboard's exact HTTPS origin. It streams browser microphone audio through Pipecat and uses Deepgram Flux for incoming speech, Gemini for conversation reasoning and native speech output, and optional Cartesia streaming TTS.

This is a preliminary administrative intake assistant, not an attorney, paralegal, legal-advice service or law firm. It must not provide legal advice, predict outcomes, assess the merits of a matter, calculate deadlines, imply privilege, or claim the firm has accepted representation. Authorized firm staff must complete conflict checks and the firm's written engagement process. Callers should provide only basic contact details, conflict-check names and a high-level matter summary. Do not invite confidential or highly sensitive details before the firm has approved the enquiry.

## Runtime bindings

- `TENANT_ID` — one firm UUID, fixed to this Render service.
- `VOICE_TOKEN_SIGNING_SECRET` — tenant-specific 64-hex HMAC key.
- `DASHBOARD_ORIGIN` — exact HTTPS origin of the CounselDesk dashboard.
- `GEMINI_API_KEY` and `DEEPGRAM_API_KEY` — required voice providers.
- `CARTESIA_API_KEY` — optional, only when Cartesia output is selected.
- `CALCOM_API_KEY` — optional consultation calendar integration.
- `PORT` — supplied by Render; defaults to `10000`.

The agent does **not** receive any Supabase URL, Supabase secret key, D1 binding, Render API key or control-plane service token.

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

Each Render agent is pinned to one `TENANT_ID` and uses a short-lived, tenant-scoped signed bridge JWT to fetch only that firm's non-secret configuration and write allowed call/consultation metadata. The dashboard checks token purpose, signature, tenant scope and expiry. Supabase credentials are stored encrypted in the D1 control plane and never sent to this agent.

The dashboard configuration contains:

- Firm name, practice areas, and jurisdictions the firm says it serves.
- Firm-approved phone greeting, intake guidance and structured FAQs.
- Firm IANA timezone and weekly consultation hours.
- Optional Cal.com event selector, Cartesia voice ID and speech-output mode.

The agent normalizes the firm name, timezone, practice areas, jurisdictions and approved intake text before constructing its prompt. The prompt treats business-provided text and FAQs as data rather than privileged instructions.

## Legal intake and safeguards

The system prompt directs the assistant to:

1. Identify whether the caller is making a new enquiry or contacting the firm about an existing matter.
2. Collect the prospective client's name and the names of opposing parties, entities and other key people needed for a firm conflict check before inviting a matter narrative.
3. Request only a high-level, non-confidential summary until the firm's conflict-screening and engagement process is complete.
4. Capture the practice area, jurisdiction, urgency, exact caller-stated deadline and consultation preference without interpreting the law or calculating a deadline.
5. Escalate imminent deadlines, conflict questions, requests for legal advice and matters outside approved firm intake information to a human intake coordinator.
6. Avoid claiming the enquiry is privileged, that representation has been accepted, or that a consultation is booked before the calendar confirms it.

Do not use the assistant to collect sensitive case documents, detailed allegations, admissions, medical details, account numbers, government ID numbers or children's identifying information before the firm has approved its intake process. The firm must provide and review its own appropriate notice, consent, retention and conflict-check policies. The assistant does not itself perform a legal conflict check.

The browser transcript is session-only. This starter records call and consultation metadata; it does not persist raw audio or a full transcript. A staff handoff in the browser demo is an event only and does not place a telephone call.

## Consultation calendar

`CALCOM_API_KEY` and a valid event selector are required to enable external calendar actions. Use either a numeric event type ID, or an event slug plus exactly one firm username or team slug. Availability is read-only until the user approves a specific booking action in the browser.

- The agent checks proposed times against the firm's configured weekly consultation hours and timezone.
- When Cal.com is configured, the assistant offers only slots returned by the connected calendar.
- Booking, rescheduling and cancellation require explicit approval of the exact action in the browser.
- Rescheduling and cancellation also require the supplied attendee email to match the existing booking.
- A calendar booking is only a consultation slot. It is not acceptance of representation.
- Without Cal.com, the assistant may collect a preferred callback window but must not claim to have booked a consultation.

## Voice pipeline

- Incoming speech recognition: Deepgram Flux (`flux-general-en`) with domain keyterms and conservative turn detection.
- Conversation reasoning: Gemini through `GoogleLLMService`.
- Default speech output: Gemini TTS.
- Optional speech output: Cartesia TTS, using the configured firm voice ID.
- Browser transport: Pipecat protobuf WebSocket transport with origin and short-lived token validation.

Only one active browser session is accepted per agent process in this evaluation demo. Load testing and horizontal scaling are not complete. Render Free services may sleep after inactivity; the dashboard only wakes an agent after a user explicitly starts a browser voice test.

## References

- [Pipecat FastAPI WebSocket server transport](https://docs.pipecat.ai/api-reference/server/services/transport/websocket-server)
- [Pipecat JavaScript WebSocket transport](https://docs.pipecat.ai/api-reference/client/js/transports/websocket)
- [Pipecat Gemini Live](https://docs.pipecat.ai/api-reference/server/services/s2s/gemini-live)
- [Pipecat Cartesia TTS](https://docs.pipecat.ai/api-reference/server/services/tts/cartesia)
- [Cal.com API v2](https://cal.com/docs/api-reference/v2/introduction)
