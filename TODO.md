# CounselDesk delivery checklist

## Implemented in the shared Vercel architecture

- [x] Vite dashboard and Node API hosted in one Vercel project.
- [x] One shared Python/FastAPI/Pipecat Vercel Function at /api/voice serves all firms.
- [x] Firm onboarding creates tenant configuration only; it does not create a separate deployment or service.
- [x] Tenant-bound short-lived voice tokens and HKDF-SHA256 signing-key derivation shared by Node and Python.
- [x] Task-local Python tenant context for concurrent voice sessions.
- [x] Firm Supabase URL/secret encrypted in Platform Supabase; operational data remains in each firm's own database.
- [x] Gemini, Cartesia and Cal.com keys stored as tenant-specific encrypted provider envelopes.
- [x] Browser connects to the same-origin Vercel voice endpoint.
- [x] Vercel Hobby WebSocket duration is configured to 300 seconds and exposed in the UI.
- [x] Automatic Preview deployments disabled in the Vercel project.
- [x] CI covers Node build/tests, Python compile/tests and Vercel ASGI entrypoint import.

## Production cutover gates

- [ ] Apply all Platform Supabase migrations in the dedicated central project.
- [ ] Configure the required Production-only Vercel environment variables.
- [ ] Preserve the existing encryption key exactly; verify that existing credential envelopes can be decrypted.
- [ ] Recover/import existing firms and memberships from the previous registry backup before retiring it.
- [ ] Re-enter provider keys that are not recoverable from the old per-firm runtime.
- [ ] Run two-firm isolation tests with distinct Supabase projects.
- [ ] Run live Gemini voice tests and Cartesia tests if enabled.
- [ ] Validate microphone permissions, interruptions, disconnect behavior and the Hobby five-minute session limit.
- [ ] Validate Cal.com availability, booking, rescheduling and cancellation using test calendars.
- [ ] Confirm only one Production deployment is triggered after code/CI and configuration are ready.
- [ ] Complete privacy, security, legal and load reviews before enabling real client-facing call operations.

## Known limits

- Vercel Hobby's documented function duration maximum is 300 seconds; one voice WebSocket may end at the five-minute platform limit.
- The app is a browser voice-test and intake workflow; it does not implement PSTN/phone transport.
- Prior firm data and provider credentials are not automatically migrated without a verified export and the required existing encryption key.
