# CounselDesk — Release Checklist

## Dashboard and firm management
- [x] Passcode-protected administrator dashboard with firm inventory, settings, integrations, call activity, usage and deployment status.
- [x] Vercel-hosted dashboard with one independently provisioned Render/Pipecat agent per firm.
- [x] Central Platform Supabase registry for firm metadata, memberships, Render deployment metadata and encrypted firm database credentials.
- [x] Firm-owned Supabase connection flow with server-side verification and AES-256-GCM envelope storage.
- [x] Responsive, scrollable firm creation dialog with accessible interactions and themed time inputs.
- [x] Firm setup for practice areas, jurisdictions, greeting, approved intake guidance, FAQs, timezone and consultation hours.
- [x] Explicit Vercel API rewrites and dispatch routing.

## Legal intake safety
- [x] Assistant prompt prohibits legal advice, legal opinions, deadline calculations, claims of privilege and promises of representation.
- [x] Collect opposing-party names for conflict screening before inviting a narrative.
- [x] Limit pre-screening matter descriptions to high-level, non-confidential summaries.
- [x] Capture caller-stated urgency and deadlines exactly and escalate imminent deadlines.
- [x] Require browser approval for consultation booking mutations and attendee-email match for rescheduling/cancellation.
- [ ] Confirm the final intake script, notice, retention, consent and conflict-screening workflow with each firm's authorized legal/privacy team.
- [ ] Add a secure firm-approved intake-record/CRM integration before treating this as a full matter-intake system.

## Voice and integrations
- [x] Gemini conversation reasoning in both voice modes.
- [x] Gemini voice mode with Gemini speech recognition and speech output.
- [x] Optional Cartesia Ink speech recognition and Cartesia Sonic speech output.
- [x] Cal.com availability, booking, rescheduling and cancellation adapter.
- [x] Filter live calendar availability to firm working hours and timezone.
- [x] Re-check the selected Cal.com slot after browser approval before booking or rescheduling.
- [x] Metadata-only call and consultation lifecycle events through the signed tenant bridge.
- [x] Keep central and firm Supabase secrets out of the browser and voice-agent environments.
- [x] Keep Twilio disabled and disclose that browser handoff does not make a phone call.
- [ ] Run end-to-end browser voice tests for new enquiry, conflict-screening handoff, deadline escalation, consultation booking, reschedule and cancellation.
- [ ] Verify one-firm-per-service isolation with at least two separately owned Supabase projects.

## Deployment and reliability
- [x] GitHub CI runs dashboard tests, TypeScript build, Python unit tests and a Pipecat application import smoke check.
- [x] Central platform Supabase schema/migration and Vercel environment requirements are documented.
- [ ] Configure Production-scoped Platform Supabase, Vercel, Render, Gemini and optional provider credentials.
- [ ] Export and import any legacy platform registry records before retiring older storage or environment variables.
- [ ] Test failures/retries for platform Supabase, firm Supabase, Render and Cal.com outages.
- [ ] Run load and recovery testing before multi-firm production traffic.
- [ ] Have each firm's counsel review jurisdiction-specific professional, privacy, retention and security obligations.

## Explicit limitations
- The browser demo allows one active voice session per agent process.
- No phone/PSTN transfer or Twilio Media Streams transport is implemented.
- Raw audio and complete transcripts are not persisted.
- Render Free can sleep and is not an always-on production guarantee.
- A successful CI run is not a live provider credential, deployment or voice-call test.
