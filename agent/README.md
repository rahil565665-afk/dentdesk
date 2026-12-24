# CounselDesk shared Pipecat voice runtime

> **Production status — checked 24 December 2026:** PR #16 was merged as `d0f439883c85b9dff02a4e9485eb1da52cbf427c`, but its automatic Vercel Production deployment was canceled because the Platform Supabase registry variables are not yet configured. Active Production remains on the earlier per-firm Render architecture (commit `15ecef9bd2ad17b1ae8763f2adee98509bdbdfab`). This README describes the merged target runtime, not the current live runtime.

The Python/FastAPI service in agent/main.py is imported by api/voice.py and deployed as **one Vercel Python Function** alongside the Vite dashboard and Node API. Every firm shares this runtime. Firm onboarding stores configuration and encrypted credentials; it does not create a separate service or deployment.

The pipeline streams browser microphone audio over Pipecat's protobuf WebSocket transport. Gemini handles conversation reasoning in both speech modes. Gemini mode uses Gemini speech recognition/output; Cartesia mode uses Cartesia Ink speech recognition and Cartesia Sonic speech output.

This is an administrative legal-intake assistant, not an attorney, paralegal, legal-advice service or law firm. It must not give legal advice, assess merits, calculate deadlines, imply privilege or say the firm has accepted representation. Authorized firm staff must complete conflict checks and the firm's written engagement process.

## Hosted runtime

- Vercel entrypoint: api/voice.py, URL /api/voice.
- Python ASGI app: agent/main.py, route accepts both the Vercel function root and its mapped route.
- Shared runtime configuration: PLATFORM_JWT_SIGNING_SECRET and APP_PUBLIC_URL.
- Each WebSocket request supplies an untrusted tenant UUID and a short-lived signed voice token. The runtime checks the UUID, token signature, expiry, purpose, tenant claim and browser Origin before any firm data is loaded.
- Per-request bridge credentials are stored in a task-local ContextVar; concurrent sessions cannot overwrite each other's tenant settings.
- Gemini, Cartesia and Cal.com API keys are loaded for that firm from its encrypted Platform Supabase integration records.
- The runtime never receives the Platform Supabase key, firm Supabase key or credential-encryption key.

Optional local defaults are GEMINI_API_KEY, CARTESIA_API_KEY, CALCOM_API_KEY and model settings. Hosted per-firm keys are preferred.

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

The local Vite server proxies /api/voice WebSocket traffic to port 10000. The local dashboard API and Python process must share the same PLATFORM_JWT_SIGNING_SECRET and APP_PUBLIC_URL=http://localhost:3000.

Run tests with:

    python -m unittest discover -s . -p 'test_*.py'

## Vercel duration limit

The current Vercel Hobby project allows a maximum function duration of 300 seconds. The WebSocket may close after about five minutes. The UI warns at four minutes and explains an unexpected disconnect. Vercel Pro documents up to 800 seconds, subject to the project's plan and function configuration. This is a platform cap; the app cannot extend it by changing an application timer.

## Consultation calendar

Cal.com requires an API key plus either a numeric event type ID or an event slug with exactly one username or team slug. Availability is read live from Cal.com and filtered against the firm's weekly hours and IANA timezone. Before booking or rescheduling, the agent verifies the exact available slot, requests explicit browser approval, checks availability again after approval, confirms attendee identity for existing bookings, and only then sends the provider mutation.

## Scope and production limitations

- This is a browser voice-test workflow, not PSTN/phone transport.
- Provider-backed tests require real Gemini/Cartesia/Cal.com test credentials.
- The current runtime must be tested for cold start, microphone permissions, barge-in, session timeout, function restart and concurrent firm isolation before real customer use.
- Do not log or expose bearer tokens, provider secrets, caller transcripts or legal matter details.
