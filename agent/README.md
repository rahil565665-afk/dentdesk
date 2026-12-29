# CounselDesk shared Pipecat voice runtime

> **Voice transport:** Browser microphone and speaker media use the authenticated Pipecat WebSocket at `/api/voice`. The Vercel Python runtime connects to Google's legacy Gemini Live `BidiGenerateContent` WebSocket with `models/gemini-4-live`, which Google lists for Free-tier projects. `MINIMAL` thinking is set explicitly for Free-tier function calling. No Live Interactions ephemeral token or paid-tier key is required.

The Python/FastAPI service in `agent/main.py` is imported by `api/voice.py` and deployed as **one Vercel Python Function** alongside the Vite dashboard and Node API. Every clinic shares this runtime. Clinic onboarding saves configuration into that clinic's own Supabase project; it does not create a separate service or deployment.

The browser initializes `WavMediaManager` and starts microphone capture from the Start gesture, in parallel with token fetching and the Vercel WebSocket handshake. `BoundedWebSocketTransport` keeps up to eight seconds of PCM audio in memory until the Pipecat RTVI ready event, then flushes frames in order and continues live streaming. Audio and assistant playback travel through the existing Vercel WebSocket; Pipecat forwards audio to Gemini Live server-to-server. Browser-native speech synthesis is never used.

Pipecat remains the authenticated Vercel-side tool/control runtime. It loads the selected firm's own data and registers the six legal-intake tools on the server. The browser forwards Gemini function calls to the Vercel control socket; existing server-side handlers continue to perform Cal.com availability and changes, call logging, handoff events, and the explicit approval gate. Approval responses continue to arrive on that control socket while tool execution waits asynchronously. The control socket is text/control-only and does not initialize a microphone or speaker media manager.

## Conversation turn-taking and Gemini audio

Gemini Live caller turns are committed from local Silero VAD activity windows; server-side model VAD is disabled for this path. The LLM aggregator retains a 5-second safety timeout and does not submit empty turns. Live-mode greetings, normal responses, empty-turn prompts, and interrupted-question replays are all generated as Gemini audio.

The intake prompt treats an explicit consultation-booking request as the current intent, asks for one missing field per assistant turn, and keeps fragmented names, phone numbers and email addresses together until a committed caller turn. It avoids asking for details already supplied and uses the existing calendar approval path before making a booking.

The browser opens its AudioContext and starts microphone capture as soon as device initialization completes, while the voice token and Vercel WebSocket connect in parallel. The transport buffers microphone frames until Pipecat is ready. Pipecat uses its server-side Gemini Live connection for the configured opening greeting, caller transcription, tool calls and assistant audio. Call completion remains guarded by the server-side conversation history: the assistant must ask whether the caller needs anything else, the caller must clearly confirm they are finished, and the assistant must deliver a goodbye before the session closes.

This is an administrative legal-intake assistant, not an attorney, paralegal, legal-advice service, or law firm. It must not give legal advice, assess merits, calculate deadlines, imply privilege, or say the firm has accepted representation. Authorized firm staff must complete conflict checks and the firm's written engagement process.

## Hosted runtime and clinic data access

- Vercel entrypoint: `api/voice.py`, URL `/api/voice`. In browser voice mode, the authenticated WebSocket carries PCM microphone audio, assistant audio, and RTVI control messages. Text-only mode uses `text_only=1` and disables audio.
- Python ASGI app: `agent/main.py`.
- Shared runtime configuration: `PLATFORM_JWT_SIGNING_SECRET` and `APP_PUBLIC_URL`. The legacy `PLATFORM_` token variable is only for JWT signing; it does not refer to a database or registry.
- Each control WebSocket request includes an untrusted clinic UUID and short-lived signed voice token. The runtime checks the UUID, signature, expiry, purpose, tenant claim, and browser Origin.
- The Python runtime reads the active firm's saved Gemini key and connects to `models/gemini-4-live` through the legacy `BidiGenerateContent` WebSocket API. The key is never sent to browser code. The model is pinned to the Free-tier-compatible route and uses `MINIMAL` thinking for tool calls.
- The browser keeps a per-clinic opaque encrypted connection cookie path-scoped to that clinic's API path. Node includes the selected cookie value in the short-lived signed voice token; Python validates the token and forwards the opaque encrypted cookie to the authenticated Node bridge. Python never decrypts it and never receives the plaintext Supabase URL/key.
- The Node API decrypts the cookie in request-scoped context and connects to that clinic's own Supabase project.
- Gemini and Cal.com credentials are encrypted and stored in that clinic's `dentdesk_tenant_integrations` table. The current browser voice path uses Gemini Live only; it does not fall back to Cartesia, browser-native speech, or a local TTS engine.
- Per-request bridge context uses a task-local ContextVar; concurrent voice sessions cannot overwrite one another's clinic connection.

There is **no central Platform Supabase project, central registry, or shared clinic database**. Each clinic's own database stores its workspace settings, provider credentials, and operational records.

## Local execution

Run the dashboard/Node API from the repository root. Then start the local shared Python app:

    cd agent
    python3 -m venv .venv
    . .venv/bin/activate
    pip install -r requirements.txt
    cp .env.example .env
    set -a
    . ./.env
    set +a
    uvicorn main:APP --host 0.0.0.0 --port 10000 --no-access-log

The local Vite server proxies `/api/voice` WebSocket traffic to port 10000. The local dashboard API and Python process must share the same `PLATFORM_JWT_SIGNING_SECRET` and `APP_PUBLIC_URL=http://localhost:3000`.

## Clinic Supabase setup

For a new firm, create the empty Supabase project first, then enter its project URL and secret key in Add Law Firm. CounselDesk applies the three versioned migrations automatically through the Supabase Management API before creating the workspace. Migration 0003 removes obsolete `tenant_id` foreign keys from call-related tables and is required for schema v3 voice logging. The Management API owns migration transactions; submitted SQL intentionally contains no explicit `BEGIN`/`COMMIT` statements. A new project needs a Management API token with `database_migrations_read` and `database_migrations_write` permissions, supplied once in this firm’s Add Law Firm form. An existing schema-v2 firm must be upgraded in Provider Connections using its saved Supabase connection; enter the same scoped token in that upgrade form. The token is used only for migration setup; it is not saved in the clinic database, browser storage, or voice runtime. The project URL and secret/service-role key are used for subsequent table access.

For a clinic that already has operational records, use Connect existing clinic with its own project URL and secret key. Existing-project reconnection preserves the workspace ID and records; it does not create a second clinic or apply the first-time provisioning flow. A different browser or device must connect independently because the directory and encrypted connection cookies are local to each browser.

## Tests

Run:

    python -m unittest discover -s . -p 'test_*.py'

## Voice session and scheduling diagnostics

The browser sends an application heartbeat every **5 seconds**. A missing acknowledgement must persist for **30 seconds**, and the caller/assistant activity stream must also be quiet for **20 seconds**, before the client initiates bounded recovery. This prevents a delayed control-message acknowledgement from interrupting a call while real speech or assistant output is still flowing. A genuine WebSocket disconnect is still recovered immediately. Up to **three** automatic resume attempts are allowed. A **30-second** assistant-response watchdog displays a waiting warning; it does not close the socket or mark the call complete. Stale or out-of-order heartbeat acknowledgements cannot reset the watchdog.

Every accepted voice session receives a short random diagnostic session ID. Browser console events use these prefixes:

- `[CounselDesk voice diagnostics]`: session readiness, whether the firm's calendar is configured, registered tools, and calendar tool outcomes.
- `[CounselDesk voice transport]`: heartbeat send/ack, missed acknowledgements, actual disconnects, and recovery attempts.
- `[CounselDesk voice turns]`: caller speech lifecycle.
- `[CounselDesk voice startup]`, `[CounselDesk voice devices]`, and `[CounselDesk voice audio]`: startup stages and browser media lifecycle.

The server writes structured, privacy-safe events under `voice.session`, `voice.tools`, and `voice.calendar`. Use the session ID to correlate a browser diagnostic with server logs. The logs include stage, elapsed milliseconds, heartbeat/turn counters, WebSocket peer/server close direction and close code, tool name, tool-call ID, calendar HTTP status, error code, provider slot count, parsed slot count, and counts rejected by past-time, requested-range, or firm-hours filters. The availability metrics report schema shape only and never log caller details, exact appointment contents, or provider response bodies. They must not include caller transcripts, phone numbers, email addresses, tool arguments, provider response bodies, API keys, or connection cookies.

### Open consultation slots

The LLM tool is named `open_consultation_slots`. It is the only source of live availability; working hours alone are never treated as proof that a slot is free. When the caller asks to see open appointments without giving a date range, the tool checks the next **seven local calendar days** in the firm's configured IANA timezone. Caller-specified date-only end dates are inclusive. Explicit ranges are limited to 14 days. ISO datetimes without a UTC offset are interpreted in the firm's configured timezone; timezone-aware datetimes are normalized to UTC before calling Cal.com. This avoids rejecting a repeat lookup when the model echoes a firm-local time without an offset.

The Cal.com request is bounded by a **9-second** provider deadline and the Pipecat tool handler has a **12-second** deadline as a final guard. The tool returns structured outcomes:

- `ok=true` and `verified=true`: the connected provider returned no records for the requested range, or real slots were parsed and matched against firm working hours.
- `ok=false` and `verified=false`: availability could not be verified. This includes malformed slot records, invalid caller/model date bounds, provider errors, and cases where Cal.com reports openings but none can be reconciled with the firm's configured hours. A stable `errorCode` distinguishes invalid start/end type, date, or format, missing/past/reversed/overlong ranges, invalid firm timezone, provider authentication/network/timeout/rate-limit, invalid response, slot-schema mismatch, working-hours mismatch, stale/range mismatch, and internal failures.

The diagnostic event `calendar_request_rejected` records only the stable error code, provider label, and elapsed time. It never records the actual date bounds, caller text, tool arguments, or provider response. This makes a malformed repeat request diagnosable without exposing appointment or caller data.

For the explicit text-only smoke test's third step, the server retains only the last successful window's ISO date bounds. If the model supplies invalid bounds while requesting that exact repeat, the server retries those same bounds with a **new Cal.com request**. It never reuses cached slot results, and the fallback is disabled outside text-only smoke step 3. The runtime emits a warning event with code `repeat_bounds_reused` when this safeguard is used.

The latest tool result is authoritative. If any availability check returns `ok=false`, all previously returned slots are considered stale and the assistant must say that it could not verify the latest request. It must not reuse an earlier successful result or claim that the live calendar was confirmed until a subsequent tool call returns `ok=true` and `verified=true`. An empty `availability` array with a verified result is a normal provider-confirmed empty range, not a provider error. Booking, rescheduling, and cancellation still require explicit browser approval and are not replayed during reconnect.


## Authenticated browser text-only test mode

From the firm's Voice Test page, choose **Start text-only test**. This opens the same authenticated tenant-scoped Vercel WebSocket and Pipecat worker as voice mode, but injects a no-op media manager, disables audio input/output, and does not request microphone permission. The server text pipeline also omits STT and TTS processors, so Cartesia/Gemini speech services are not started for a session that has no audio. Type caller messages or run the built-in three-step smoke test (direct booking intent, next-week availability lookup, repeat availability lookup). The script explicitly forbids booking and only calls the read-only availability tool. It uses the firm's real configured Gemini model, prompt, tenant/Supabase bridge, registered tools, and Cal.com connection when available. It is not a synthetic LLM or fake tenant. Typed messages remain disabled until the server confirms the RTVI bot-ready handshake.
 
The text-mode smoke test only advances after the assistant's final response. Pipecat's `bot-llm-stopped` can also mark the end of a model response that is only requesting a tool call, so the client tracks `llm-function-call-started` and `llm-function-call-stopped` and will not send the next caller prompt while a tool call remains active. A fatal RTVI error immediately cancels the smoke-test timer instead of later showing a misleading timeout. The test only passes a calendar step when the read-only availability tool reports a successful, reconciled result and the assistant completes its follow-up within the test deadline. Provider errors, malformed slots, and firm-hours mismatches fail the smoke test rather than being counted as successful tool calls. Caller messages are rendered locally before sending so late server echoes cannot reorder the transcript. Each test step is tagged with its browser WebSocket session ID; the browser acknowledges each calendar-tool diagnostic so logs can distinguish tool execution, delivery, and session mismatches. Session initialization also logs the configured firm IANA time zone. It exercises the LLM and tool path without audio capture. It cannot validate audio transcription because no microphone/audio frames are sent.

Text-only caller messages use a dedicated authenticated `repair.text.input` RTVI event. The server validates the input ID and message length, then appends a real `LLMMessagesAppendFrame(run_llm=True)` to the Pipecat worker queue. It does not call the browser SDK's `sendText(run_immediately=true)` interruption/flush path, because a text-only session has no audio turn to interrupt. The selected firm's Gemini LLM, system prompt, tenant bridge and read-only availability tool remain the same. Text-only mode also disables Cartesia's external speech-turn strategy because no STT service is running to emit those turn frames.

### Automatic voice diagnostics

Each voice session emits structured `VOICE_DIAGNOSTIC` JSON log records to Vercel with a session ID and stage: session setup, pipeline readiness, client readiness, typed input receipt/queueing, LLM-context dispatch, assistant response start/stop, provider completion timeout, pipeline error, disconnect and session end. The runtime records only allow-listed metadata (error code, provider/processor class, counts, elapsed time, and character counts); it never writes caller text, prompt contents, raw provider error messages, PCM, API keys, or cookies into the diagnostic journal.

At session end, up to 80 events are batch-written to `dentdesk_audit_events` in that firm's own Supabase project. The tenant-authenticated endpoint `GET /api/tenants/:tenantId/voice-diagnostics?limit=100` reads the most recent 1–200 records. The signed, tenant-bound runtime bridge uses `POST /api/agent/voice-diagnostics` for persistence. The journal is bounded and does not create a platform-wide event store.

### Speech-recognition diagnostics and recovery

The browser/server logs include voice-token fetch duration, WebSocket connect time, server bot-ready time, microphone track start, and first assistant output/speech. This separates token/auth latency, runtime cold starts, receptionist pipeline readiness, and browser microphone initialization. A connected server with a pending microphone is displayed as **Connected · starting microphone**, not as if the receptionist itself were still connecting.

The server logs safe Cartesia/Gemini STT connection, disconnection, reconnect/error codes, Cartesia partial/final turn lengths, and input-audio frame/byte/sample-rate counts. They must not contain PCM, caller text, account secrets or raw provider error payloads. If a voice turn ends with no final transcript, the receptionist speaks a short fixed repeat request and keeps the session open; it does not replay the opening greeting or run an empty LLM turn.

## Offline text mock conversations

Run the same availability orchestration used by the live `open_consultation_slots` tool against a deterministic fake Cal.com calendar:

    cd agent
    python mock_conversations.py
    python mock_conversations.py --interactive

The first command prints a text conversation covering a direct appointment request, a next-week date range, and a repeated calendar check. The interactive mode lets a developer type caller messages. It uses no live provider credentials and does not call Gemini or modify a real calendar; caller/model decisions are deterministic, while natural-language date-range mapping, Cal.com response parsing, time-window validation, business-hours filtering, and the tool-result contract are shared production code. CI also runs `test_availability.py` and `test_mock_conversations.py` to validate valid openings, empty results, malformed slot payloads, schedule mismatches, provider timeouts, and repeated next-week checks.

## Vercel duration limit

The current Vercel Hobby project allows a maximum function duration of 300 seconds. The WebSocket may close after about five minutes. The UI warns at four minutes. Vercel Pro documents up to 800 seconds, subject to the project's plan and function configuration.

## Scope and production limitations

- Browser voice-test workflow only; PSTN/phone transport is not implemented.
- Live provider tests require real Gemini/Cartesia/Cal.com test credentials per clinic.
- Test cold starts, microphone permissions, barge-in, timeouts, function restart, clinic isolation, and concurrent sessions before real customer use.
- Do not log or expose bearer tokens, clinic connection cookies, provider secrets, caller transcripts, or legal matter details.
