# CounselDesk Legal Intake Pipecat Agent

The Python/FastAPI service runs one firm's legal-intake assistant. Each Render service is pinned to one `TENANT_ID`, one tenant-derived voice signing secret and the dashboard's exact origin. It streams browser microphone audio over Pipecat and uses Gemini for conversation reasoning in both speech modes. Gemini mode uses Gemini speech recognition/output; Cartesia mode uses Cartesia Ink speech recognition and Cartesia Sonic speech output.

This is a preliminary administrative intake assistant, not an attorney, paralegal, legal-advice service or law firm. It must not give legal advice, interpret law, assess merits, predict outcomes, calculate deadlines, imply privilege or state the firm has accepted representation. Authorized firm staff must complete conflict checks and the firm's written engagement process. Callers should provide only basic contact details, conflict-check names and a high-level matter summary.

## Runtime configuration

- `TENANT_ID` — one firm UUID, fixed to this Render service.
- `VOICE_TOKEN_SIGNING_SECRET` — tenant-specific 64-hex HMAC key.
- `DASHBOARD_ORIGIN` — exact HTTPS origin of the CounselDesk dashboard.
- `GEMINI_API_KEY` — required for conversation reasoning and Gemini voice mode.
- `GEMINI_TEXT_MODEL` — defaults to `gemini-2.5-flash`.
- `GEMINI_STT_MODEL` — defaults to `gemini-transcribe-live-1`.
- `GEMINI_TTS_MODEL` — defaults to `gemini-3.8-flash-lite-tts`.
- `CARTESIA_API_KEY` and the firm's Cartesia voice ID — required only when Cartesia mode is selected.
- `CALCOM_API_KEY` — optional consultation-calendar integration.
- `PORT` — supplied by Render; defaults to `10000`.

The agent does **not** receive any Platform Supabase URL/key, firm Supabase URL/key, credential-encryption key or Render API key.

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

Run the deterministic scheduling/Cal.com tests with:

```sh
python -m unittest discover -s . -p 'test_*.py'
```

`/health` is an unauthenticated liveness endpoint. The `/ws` WebSocket requires a short-lived signed voice token and exact configured dashboard `Origin`. Access logging is disabled because authentication material is present in the WebSocket query. Never log bearer tokens, provider secrets, caller transcripts or matter details.

## Firm configuration and tenant isolation

The dashboard stores platform firm metadata centrally and stores each firm's encrypted Supabase credential envelope separately from its operational database. Each Render agent is pinned to a single tenant UUID and uses a short-lived tenant-scoped signed bridge token to fetch only that firm's non-secret configuration and write allowed call/consultation metadata. The agent never obtains the central platform key or the firm's database key.

## Consultation calendar

Cal.com requires an API key plus either a numeric event type ID or a slug with exactly one username or team slug. Availability is always read live from Cal.com. The app consumes the date-keyed slot map returned by the v2 `/slots` endpoint, requests range-format start/end values, and filters results against the firm's local weekly hours and timezone.

Before a booking or reschedule, the agent confirms the exact slot is currently returned by Cal.com and allowed by the firm's configured working hours. The browser user approves the exact slot. The agent checks availability again after approval, re-checks attendee identity for existing bookings, and only then sends the mutation. Cal.com still validates the final calendar operation; a slot conflict or stale slot must never be reported as booked.

## Voice pipeline

- Conversation reasoning: Gemini through Pipecat `GoogleLLMService` in both modes.
- Gemini mode: Pipecat `GeminiSTTService` and `GeminiTTSService`.
- Cartesia mode: Pipecat `CartesiaTurnsSTTService` (Ink) and `CartesiaTTSService` (Sonic).
- Browser transport: Pipecat protobuf WebSocket transport with origin and short-lived token validation.
- Only one active browser session is accepted per agent process.

The current service is a controlled browser-voice demo, not phone/PSTN transport, a production WebRTC system or a load-tested multi-instance service. Render Free instances may sleep and cold-start. The dashboard only wakes a service after a user explicitly starts a browser test.
