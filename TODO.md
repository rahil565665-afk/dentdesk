# CounselDesk engineering and production-validation checklist

> **Repository snapshot: 2 January 2027.** This file tracks the architecture present on `main` at commit `1faf8f81bb4a6242d0afbbd33788765729dcd37b`. It is not a statement that Production is currently running this commit. The live Vercel deployment and environment configuration were not independently verified during the repository sweep; confirm them in Vercel before making a release decision.

## Implemented in the repository

- [x] One Vercel project contains the Vite dashboard, Node/Express API, and shared Python/FastAPI/Pipecat voice runtime.
- [x] Each firm keeps its workspace configuration, encrypted provider credentials, call/conversation records, appointments, and firm-local audit data in its own Supabase project.
- [x] A separate central Supabase project stores the encrypted firm-connection registry and minimal encrypted directory snapshots in `counseldesk_directory`; it is not the source of truth for operational firm records.
- [x] The central project schema is defined in `supabase/central-directory.sql`; per-firm schemas are versioned in `supabase/tenant-migrations/0001` through `0003`.
- [x] Firm Supabase connection records and provider credentials are encrypted with AES-256-GCM using the stable `TENANT_CREDENTIAL_ENCRYPTION_KEY`. Legacy path-scoped connection cookies remain as a compatibility/migration path, not the current authoritative registry.
- [x] Voice tokens are short-lived, tenant-bound, and signed using the shared Node/Python HKDF-SHA256 derivation rooted in `PLATFORM_JWT_SIGNING_SECRET`.
- [x] Initial voice calls gate microphone capture until both the server greeting-completion signal and browser audio-playback completion have occurred. Failure to complete the greeting fails closed without opening the microphone.
- [x] The Python voice runtime uses Gemini Live by default; browser-native speech synthesis is not used for greeting, responses, or recovery prompts.
- [x] Initial consultation booking requires explicit spoken caller consent and server-side availability/duplicate checks. Reschedule and cancellation retain the browser approval flow.
- [x] The six legal-intake tools run on the server; handoff is logged as call activity and does not itself notify staff or transfer a phone call.
- [x] Text-only smoke testing uses the authenticated voice runtime without microphone/audio capture and is not a substitute for live audio testing.
- [x] CI is configured for Node tests/build and Python tests/import checks in `.github/workflows/ci.yml`.

## Validation still required before external/client-facing use

- [ ] Verify that the active Vercel Production deployment is built from the intended `main` commit and is healthy. A passing repository build is not proof of a current Production release.
- [ ] Confirm Production has the required server-only variables: `DASHBOARD_ADMIN_PASSCODE`, `DASHBOARD_SESSION_SECRET`, `PLATFORM_JWT_SIGNING_SECRET`, `TENANT_CREDENTIAL_ENCRYPTION_KEY`, `PLATFORM_SUPABASE_URL`, `PLATFORM_SUPABASE_SECRET_KEY`, and `APP_PUBLIC_URL`. Never paste or commit their values.
- [ ] Confirm the central Supabase project has `supabase/central-directory.sql` applied and that RLS/service-role access is correct.
- [ ] Confirm each firm's database has migrations 0001, 0002, and 0003 and a schema version supported by the voice runtime.
- [ ] Exercise two different firm Supabase projects in one browser and verify firm A cannot access firm B's settings, provider secrets, calls, appointments, or diagnostics.
- [ ] Exercise add/connect/reconnect/disconnect, encrypted-record recovery on a second device, expired/revoked credentials, browser reload, and tenant-key backup/rotation procedures.
- [ ] Run a real browser voice call with a test firm: greeting-first microphone gate, permissions denied, no audio device, first caller turn, interruption/barge-in, recovery, reconnect, and session rollover.
- [ ] Run provider-backed Gemini Live and Cal.com tests. Validate exact availability, initial consultation booking after spoken consent, a no-consent rejection, an availability change during preflight, duplicate submission prevention, reschedule approval, cancellation approval, and uncertain provider outcomes.
- [ ] Confirm that handoff wording and UI remain truthful: a handoff request is only saved metadata unless a separate notification/telephony integration is implemented.
- [ ] Run concurrency/load, privacy, security, and legal review before real client call traffic.

## Security and product work still outstanding

- [ ] Replace or supplement the in-memory login-attempt map in `src/server/auth/passcode.ts` with a shared/distributed rate limiter before treating brute-force protection as production-grade. Current protection is limited to a warm Node process and may reset on a serverless cold start or be independent across instances.
- [ ] Design and implement real user identities, invitations, per-firm membership, and tenant-scoped role enforcement before onboarding multiple independent law-firm users. The current login issues one global platform-admin identity.
- [ ] Review session expiry, cookie policy, origin checks, passcode reset/rotation, and audit trails as a complete authentication lifecycle.
- [ ] Confirm backup and recovery procedures for the central directory and all per-firm databases. Preserve `TENANT_CREDENTIAL_ENCRYPTION_KEY`; losing or changing it without a planned re-encryption migration can make saved encrypted connections/provider credentials unreadable.
- [ ] Revisit the Hobby 300-second function-duration limit and session rollover behavior before longer calls or production call-center use.

## Known scope boundaries

- Browser-based voice test/intake only. PSTN/phone calling, phone transfer, staff notification, and live human handoff are not implemented.
- The runtime is shared across firms; the central directory contains encrypted connection metadata, not operational firm records.
- The application uses one shared passcode administrator today. Per-user access control is not implemented.
- The voice session is subject to the configured Vercel function duration (currently 300 seconds in `vercel.json`); an application reconnect cannot remove the platform cap.
- Text-only tests cannot validate microphone capture, speech recognition, audio playback, barge-in, or device behavior.
- A successful CI run does not establish live Google quota/capacity, Cal.com account configuration, Supabase connectivity/isolation, or browser-device compatibility.

## Open pull requests reviewed

- [ ] PR [#15](https://github.com/rahil565665-afk/ConselDesk/pull/15) requires a deliberate reconciliation before any merge. At the time of this sweep it had diverged from `main` by 123 commits ahead and 234 behind, and changes core tenant storage, credentials, voice runtime, and scheduling. Do not merge it as a routine fast-forward.
- [ ] PRs [#10](https://github.com/rahil565665-afk/ConselDesk/pull/10), [#9](https://github.com/rahil565665-afk/ConselDesk/pull/9), and [#8](https://github.com/rahil565665-afk/ConselDesk/pull/8) also remain open. Their older architecture goals must be compared to current `main` before considering them.
- No existing PR was merged, closed, rebased, or force-updated during this sweep.

## Recommended verification commands

From the repository root:

```bash
pnpm install --frozen-lockfile
pnpm test
pnpm build
python -m compileall -q agent api/voice.py
python -m unittest discover -s agent -p 'test_*.py'
PYTHONPATH=agent python -c "from main import APP; from calcom import CalComClient; from scheduling import filter_slots_to_working_hours"
python -c "from api.voice import app; assert hasattr(app, 'routes')"
```

For setup and architecture details, see [the current runtime architecture](docs/shared-vercel-runtime-architecture.md) and [the developer handoff](docs/DEVELOPMENT_HANDOFF.md).
