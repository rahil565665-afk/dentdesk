# LeakDesk Water Leak Repair Pipecat agent

An open-source Python/Pipecat FastAPI service. It serves `/health` and a bearer-token-authorized `/ws` endpoint using Pipecat's protobuf WebSocket transport and the maintained `@pipecat-ai/websocket-transport` browser client. It does not use Pipecat Cloud.

## Local setup

Use Python 3.11 or newer. From this directory, install pinned dependencies and provide local-only service configuration in the shell or an untracked `.env` file:

```bash
python -m venv .venv
. .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
set -a; . ./.env; set +a
python main.py
```

`PORT` defaults to `10000`. Uvicorn access logging is disabled because the WebSocket URL carries a short-lived bearer token. `/health` returns `{"status":"ok"}` without provider checks or user data. Never commit `.env` or real keys.

## Tenant isolation and data bridge

Every Cloudflare clinic container is pinned to one UUID `TENANT_ID`, one per-tenant `VOICE_TOKEN_SIGNING_SECRET`, and the configured `DASHBOARD_ORIGIN`. The browser receives a short-lived HS256 JWT from the dashboard and connects using `client.connect({ wsUrl, token })`. The service verifies expiry, purpose, tenant ID, output mode, and the exact browser `Origin` before accepting audio. The signing key is not exposed to the browser.

Clinic containers do **not** receive the central Supabase secret key. For clinic settings and call/appointment metadata they make outbound HTTPS requests to the dashboard using a tenant-specific, 60-second bridge JWT. The dashboard verifies that the token belongs to the fixed tenant assigned to that service, then queries or updates only that tenant's records. Audio, transcripts, caller identity, and conversation history are not written to Supabase. The agent records metadata-only call lifecycle events and appointment lifecycle records on a best-effort basis.

The dashboard stores business text, opening greeting, structured FAQs, Cal.com selector, Cartesia voice ID, time zone, and selected output mode in `companies.receptionist_config`. The repair receptionist uses the tenant's configured IANA timezone and dashboard working hours as the primary availability source. Cal.com is an optional external booking integration, not the source of available time slots. FAQ and knowledge text is treated as data in the system context; this starter does not ingest files or create embeddings.

## Voice modes

- Incoming caller speech is transcribed by **Deepgram Flux** (`flux-general-en`), with domain keyterms, a conservative end-of-turn confidence threshold (`0.8`), and a 5-second hard turn timeout. Flux provides speech recognition and model-native turn detection; Gemini is no longer used to transcribe incoming audio. Flux's direct pipeline interruption is disabled so a start-of-turn event (including speaker echo) cannot cancel an in-flight Gemini/TTS response; Flux still supplies start/end-of-turn signals to the user-turn aggregator. Safe connection/turn diagnostics log event types and transcript length only, never transcript contents or caller data.
- The conversation model remains Gemini through `GoogleLLMService` (`GEMINI_TEXT_MODEL`, default `gemini-2.5-flash`). The default `native` output mode uses Gemini TTS (`GEMINI_TTS_MODEL`, default `gemini-3.8-flash-lite-tts`; voice defaults to `Kore`). Cartesia output mode continues to use Cartesia TTS. In both modes, Deepgram is the sole incoming speech recognizer.
- A clinic may select `cartesia` mode in the dashboard. The signed per-session token carries that choice; the service uses the same Gemini text LLM followed by Cartesia streaming TTS with the clinic's configured voice ID.
- Only one active browser session is accepted per agent process in this evaluation demo. Load testing and horizontal scaling have not been completed.

## Cal.com actions

`CALCOM_API_KEY` and a valid event selector are required for scheduling tools. Use a numeric event type ID, or an event slug plus exactly one username or team slug. Availability is read-only. Booking, rescheduling, and cancellation pause until the browser user approves the exact action. Rescheduling/cancellation also require the supplied attendee email to match the existing booking; this is a basic check, not a substitute for a clinic-approved identity-verification policy. If the event selector is incomplete or verification fails, the assistant must not claim or perform an appointment change.

The `request_human_transfer` tool sends a visible browser escalation event and writes a metadata flag to the call log. There is no Twilio SDK, webhook, media stream, or telephone call in this demo. The dashboard only provides fields to store Twilio credentials for future work and keeps `TWILIO_ENABLED=false`.

## Cloudflare Containers

Cloudflare Containers services may sleep after inactivity. The dashboard only probes an agent's health after a user explicitly presses **Start voice test**, then performs a bounded wake-up wait before connecting. There is no idle-pinger or scheduled uptime job. An active WebSocket can still disconnect during a service restart or cold start; the browser must show a disconnected state and allow the user to retry.

## Required environment

Required for the deployed agent: `TENANT_ID`, `VOICE_TOKEN_SIGNING_SECRET`, `DASHBOARD_ORIGIN`, `GEMINI_API_KEY`, and `DEEPGRAM_API_KEY`. `GEMINI_TEXT_MODEL`, `GEMINI_TTS_MODEL`, and `GEMINI_TTS_VOICE` are optional overrides. `CALCOM_API_KEY` is needed when appointment actions are enabled. `CARTESIA_API_KEY` is needed only when Cartesia output is selected. `PORT` is supplied by Cloudflare and honored. No Supabase URL or Supabase secret key is required in an agent service.

## References

- [Pipecat FastAPI WebSocket server transport](https://docs.pipecat.ai/api-reference/server/services/transport/websocket-server)
- [Pipecat JavaScript WebSocket transport](https://docs.pipecat.ai/api-reference/client/js/transports/websocket)
- [Pipecat Gemini Live](https://docs.pipecat.ai/api-reference/server/services/s2s/gemini-live)
- [Pipecat Cartesia TTS](https://docs.pipecat.ai/api-reference/server/services/tts/cartesia)
- [Pipecat RTVI custom messaging](https://docs.pipecat.ai/client/guides/custom-messaging)
- [Cal.com API v2](https://cal.com/docs/api-reference/v2/introduction)
