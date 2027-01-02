# CounselDesk developer handoff and repository sweep

**Audit date:** 2 January 2027  
**Repository:** `rahil565665-afk/ConselDesk`  
**Default branch reviewed:** `main`  
**Main snapshot:** `1faf8f81bb4a6242d0afbbd33788765729dcd37b`  
**Latest functional PR observed:** [#89 — Play greeting before microphone input and fix booking confirmation](https://github.com/rahil565665-afk/ConselDesk/pull/89), merged into `main`.

This document is intended to let another developer or AI continue work without having to reconstruct the recent history from commit messages. Treat source code and the latest `main` branch as authoritative when a document conflicts with implementation.

## 1. Executive summary

CounselDesk is a law-firm legal-intake assistant dashboard with a browser-based voice test/intake flow. The dashboard, Node API, and Python/Pipecat voice runtime are designed to run in one Vercel project. Each firm owns a separate Supabase project for its operational data. A separate central Supabase project stores only the encrypted directory/connection registry needed to discover and reconnect those firm databases across devices.

The most recent functional change is a greeting-first microphone gate and safer initial consultation booking:
- The browser does not open the microphone until the server has completed the opening greeting and the browser audio player reports that playback has stopped.
- Initial consultation booking requires a caller's affirmative spoken confirmation about the appointment itself. The server validates fields, checks the exact slot, prevents duplicate attempts, and rechecks availability and consent immediately before the Cal.com write.
- Rescheduling and cancellation continue to use browser approval. Do not generalize the new initial-booking flow to all calendar mutations.

No runtime source code was changed by the 2 January repository sweep. The changes in the associated documentation update are to correct stale, contradictory architecture and behavior descriptions and to provide a stable handover. This is deliberate: the main runtime PR has passing CI evidence, and speculative changes to live voice/booking code without a reproducible failure or real provider test would create avoidable regression risk.

## 2. What was reviewed and verification evidence

The review inspected:
- the repository tree and default branch;
- recent commits through `1faf8f8`;
- PR #89 metadata and its five changed paths;
- the main voice runtime, browser voice startup gate, booking preflight logic, authentication/configuration, tenant registry and per-firm connection code;
- root README, agent README, TODO, plan, shared-runtime architecture, package metadata, Vercel config, Python requirements, and CI workflow;
- open pull requests and the latest available CI result for PR #89.

**CI evidence:** GitHub Actions run [#52513988863](https://github.com/rahil565665-afk/ConselDesk/actions/runs/52513988863), associated with the PR #89 head, completed successfully on 29 December 2026. Both jobs were green:
- `web-build`: frozen pnpm install, `pnpm test`, and `pnpm build`;
- `agent-tests`: Python dependency installation, compileall, Python unittest discovery, and runtime import checks.

The merged main commit `1faf8f8` also reported a successful Vercel commit status in GitHub. These results establish that the code passed the repository's automated checks at merge time. They do **not** prove that the currently active Production deployment matches this commit or that the live browser microphone, Gemini, Supabase, and Cal.com integrations work end to end.

A local clone/test run was not performed in this environment because GitHub repository cloning was unavailable from the execution environment. The CI run above is the actual test evidence; do not represent it as a fresh local test run. The Production alias, Vercel environment variables, live Supabase state, and provider credentials were not changed or independently validated during this sweep.

## 3. Current architecture and data ownership

### Deployment

- `src/client/`: React/Vite dashboard and browser voice client.
- `src/server/`: Node/Express APIs, passcode authentication, tenant database lookup, encryption, and firm-scoped data access.
- `api/dispatch.ts` and `api/[...path].ts`: Vercel Node API entry points.
- `api/voice.py`: Vercel Python entry point.
- `agent/main.py`: shared FastAPI/Pipecat runtime and server-side legal-intake tools.
- `vercel.json`: explicit routing and 300-second function duration settings.

### Two Supabase layers — do not conflate them

**Central platform directory**
- Table: `counseldesk_directory`.
- Schema: `supabase/central-directory.sql`.
- Node implementation: `src/server/integrations/tenant-registry.ts`.
- Stores firm IDs, encrypted firm Supabase connection records, encrypted minimal directory snapshots, and disconnected state.
- Enables a registered firm connection to be discovered from another authenticated browser/device.
- It must not become the store for per-firm call logs, consultations, knowledge bases, or provider API credentials.

**Each firm's own Supabase project**
- Migrations: `supabase/tenant-migrations/0001_dentdesk_operational_schema.sql`, `0002_dentdesk_workspace_and_integrations.sql`, and `0003_dentdesk_tenant_foreign_key_compatibility.sql`.
- Stores the firm's `dentdesk_firm` workspace, encrypted provider integrations in `dentdesk_tenant_integrations`, call/conversation/appointment records, and firm-local audit events.
- Each firm's project remains the source of truth for that firm's operating configuration and records.
- Schema version 3 is required by the current voice path.

Older path-scoped HttpOnly connection cookies are retained as a compatibility/migration path. The current authoritative lookup is the encrypted record in the central directory. Do not reintroduce the browser cookie as the primary source of truth or remove compatibility without a deliberate migration plan.

### Encryption and required environment

Hosted server configuration requires:
- `DASHBOARD_ADMIN_PASSCODE`
- `DASHBOARD_SESSION_SECRET`
- `PLATFORM_JWT_SIGNING_SECRET`
- `TENANT_CREDENTIAL_ENCRYPTION_KEY`
- `PLATFORM_SUPABASE_URL`
- `PLATFORM_SUPABASE_SECRET_KEY`
- `APP_PUBLIC_URL`

Optional provider defaults exist, but per-firm credentials in the UI/database are preferred. Secret values must remain server-side; never put credentials in `VITE_*` variables or commit them.

`TENANT_CREDENTIAL_ENCRYPTION_KEY` is a stable 32-byte AES-256-GCM key encoded as 64 hex characters. It protects central firm-connection records and per-firm provider credentials. Preserve it and maintain secure backups. An unplanned key change can strand encrypted connections and credentials. `PLATFORM_JWT_SIGNING_SECRET` is the root for tenant-bound voice/bridge signing keys, not a database URL.

## 4. Current voice lifecycle

The normal voice runtime uses Pipecat's Gemini Live service with `models/gemini-4-live` by default. The firm's Gemini API key stays server-side. The `GEMINI_VOICE_ARCHITECTURE` override can select the alternative cascade/legacy path; inspect runtime config before changing this behavior.

### Initial call (greeting-first)

1. The browser obtains an authenticated, tenant-bound voice session. Prewarming can prepare the session without starting the caller-facing greeting or microphone.
2. On Start, the browser initializes/unlocks audio output and sends `repair.session.start`.
3. The server generates the opening greeting through the configured Gemini audio path.
4. After the first completed assistant greeting response, `agent/main.py` emits `repair.session.greeting.dispatched`.
5. The browser also waits for the audio player's `onBotStoppedSpeaking` callback.
6. `src/client/VoiceTester.tsx` releases microphone capture only after both the server signal and browser playback completion are observed.
7. The browser starts an in-memory speech prebuffer (up to eight seconds), sends ordered 16 kHz PCM16 chunks, and hands off to the normal WavMediaManager track. The initial and handoff batches share a 100-frame server limit.
8. If the opening greeting does not complete within 30 seconds, the browser fails closed and does not activate the microphone.

This ordering is intentional. Do not reintroduce microphone capture at Start or move capture ahead of the two-part gate unless a new design and regression tests preserve the greeting-first guarantee. Resume sessions skip the opening greeting; text-only sessions do not ask for microphone permission.

### Audio, recovery, diagnostics

- Normal voice audio traverses the authenticated Vercel/Pipecat WebSocket; no browser-native speech synthesis is used.
- Read `src/client/voice-session.ts` and `src/client/VoiceTester.tsx` before modifying heartbeat, reconnect, rollover, microphone reacquisition, or audio prebuffer behavior.
- Read `agent/voice_diagnostics.py` and the tests before changing event names, metrics, or privacy boundaries.
- Diagnostics should remain content-redacted. Never log raw audio, caller transcript/matter details, API keys, bearer tokens, encrypted connection cookies, or provider response bodies.
- Text-only smoke tests use the real LLM/tool/tenant paths where configured but do not exercise microphone capture, STT, audio playback, barge-in, or browser device behavior.

## 5. Current booking and handoff rules

The server registers six tools:
1. `open_consultation_slots`
2. `book_initial_consultation`
3. `reschedule_consultation`
4. `cancel_consultation`
5. `request_human_transfer`
6. `finish_call`

Initial booking safeguards in `agent/main.py`:
- read the current live Cal.com availability; do not infer free time from business hours;
- ensure the exact appointment slot still matches a live slot;
- obtain event-type required fields and reject hidden required fields the caller cannot provide;
- require an affirmative caller response to an explicit appointment/consultation confirmation prompt;
- do not treat a yes to a phone/email/contact read-back as consent to create an appointment;
- prevent duplicate/in-flight booking attempts;
- recheck availability and caller consent immediately before the external booking write;
- distinguish confirmed Cal.com success from dashboard persistence failure;
- do not blindly retry a provider result whose outcome is uncertain.

Initial booking does **not** open the dashboard approval modal. Rescheduling and cancellation still use the browser approval path and must not be changed to an automatic conversational write without a separately tested safety design. Approval requests must expire/clean up safely and must not be replayed on reconnect.

`request_human_transfer` currently records call-activity metadata only. There is no staff notification, outbound call, phone bridge, or actual transfer. UI/prompt language must not promise that staff were notified or will automatically call back.

`finish_call` is protected by conversation-state checks: the assistant asks whether anything else is needed, the caller confirms the conversation is finished, and the assistant delivers a goodbye.

## 6. Commands and automated checks

The root `.github/workflows/ci.yml` is the CI source of truth. The repository's intended local-equivalent checks from the repository root are:

```bash
pnpm install --frozen-lockfile
pnpm test
pnpm build
python -m compileall -q agent api/voice.py
python -m unittest discover -s agent -p 'test_*.py'
PYTHONPATH=agent python -c "from main import APP; from calcom import CalComClient; from scheduling import filter_slots_to_working_hours"
python -c "from api.voice import app; assert hasattr(app, 'routes')"
```

`pnpm build` runs TypeScript checking before Vite production build. `pnpm test` runs the Node integration/client tests. CI installs root `requirements.txt` before Python checks. `agent/requirements.txt` is available for standalone agent development; keep the two manifests aligned when adding/removing runtime dependencies.

The latest observed PR #89 CI run passed all Node and Python jobs. Do not assume a later commit passed without checking the GitHub run associated with that exact SHA.

## 7. Known risks and unverified behavior

1. **Production deployment unknown:** this sweep did not verify the active Vercel Production alias or compare it with `main`. Confirm the live deployment before changing variables, database references, or release aliases.
2. **No live audio/provider test:** CI cannot validate a real browser microphone, Gemini quota/capacity, Cal.com account configuration, or actual end-to-end appointment creation.
3. **Tenant isolation still needs live verification:** execute cross-firm access tests against two separate Supabase projects, including provider credentials, call logs, appointments, disconnect and reconnect.
4. **Authentication is single-operator:** the shared passcode currently produces one global admin identity. Per-firm users, memberships, invitations and role enforcement are not implemented.
5. **Login throttling is not distributed:** `src/server/auth/passcode.ts` stores eight failed attempts per IP for 15 minutes in a process-local `Map`. A serverless restart or another instance can reset/bypass the per-instance counter. Implement a shared atomic rate limiter before calling this production-grade brute-force protection.
6. **Vercel function limit:** `vercel.json` currently configures 300 seconds. Reconnect logic cannot exceed the platform execution ceiling.
7. **No telephony/staff handoff:** this is browser voice only; PSTN, transfer and staff notification are not implemented.
8. **No production load/legal/privacy sign-off:** complete security, privacy, legal and concurrency/load reviews before real client-facing traffic.

## 8. Open PR status at audit time

- [PR #15](https://github.com/rahil565665-afk/ConselDesk/pull/15) had diverged from main by 123 commits ahead and 234 behind, with a merge base at `4e9a1093b66269cb08692851297f4c3ddb75dc69`. It changes central directory/tenant credential handling, voice runtime, scheduling, tests and deployment configuration. It requires a complete diff/rebase audit; do not merge it as-is or treat its description as the current architecture.
- PR #10, #9 and #8 were also open at audit time and describe earlier architecture directions. Review their current diffs against `main` before taking any action.
- This sweep did not merge, close, rebase or force-update any existing PR.

## 9. Documentation and code map

- Current high-level setup and product architecture: `README.md`.
- Detailed tenant/deployment architecture: `docs/shared-vercel-runtime-architecture.md`.
- Voice runtime and local setup: `agent/README.md`.
- Current follow-up checklist: `TODO.md`.
- Historical transition notes only: `plan.md` (explicitly superseded).
- Main browser voice client and startup gate: `src/client/VoiceTester.tsx`.
- Pure browser voice policies and tests: `src/client/voice-session.ts`, `src/client/voice-session.test.ts`.
- Server voice, tool, consent, availability and booking logic: `agent/main.py`.
- Runtime regression tests: `agent/test_vercel_runtime.py`, plus the other `agent/test_*.py` files.
- Browser audio capture/prebuffer: `src/client/voice-audio.ts`, `src/client/voice-audio-prebuffer.ts` and their tests.
- Central encrypted directory: `src/server/integrations/tenant-registry.ts`.
- Firm database connections/encryption: `src/server/integrations/tenant-supabase.ts`.
- Hosted configuration validation: `src/server/config.ts`.
- Passcode/origin checks and login throttling: `src/server/auth/passcode.ts`.
- Per-firm database migrations: `supabase/tenant-migrations/`; central directory schema: `supabase/central-directory.sql`.

## 10. Suggested next development sequence

1. Confirm active Production deployment, environment variable presence (never reveal values), and central/per-firm migration state.
2. Run two-firm isolation and connect/disconnect recovery tests with non-production Supabase projects.
3. Run a scripted browser voice regression: greeting gate, microphone denial, first turn, interruption, reconnect, and rollover.
4. Run a test-calendar booking matrix: explicit yes/no, yes to contact read-back, hidden required field, slot race, duplicate submission, uncertain provider response, reschedule approval and cancellation approval.
5. Prioritize distributed login rate limiting and proper per-firm user identity/authorization before onboarding independent external law firms.
6. Only after these checks, consider a separate, narrowly scoped production-readiness PR. Do not bundle dependency upgrades, database redesigns, and voice state-machine changes into one change.
