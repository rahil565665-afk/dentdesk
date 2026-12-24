# CounselDesk — Release Checklist

## Dashboard and firm management
- [x] Shared-passcode platform-admin evaluation dashboard with firm inventory, settings, integrations, call activity, usage and deployment status.
- [ ] Replace shared administrator-passcode sign-in with individual identities, firm invitations, tenant-scoped memberships and enforced owner/manager/viewer permissions before onboarding external firms.
- [x] Separate Render/Pipecat agent per firm, using a shared source tree and tenant-specific configuration.
- [x] Encrypted firm Supabase connection flow and platform Supabase storage for firm metadata and encrypted integration envelopes.
- [x] Responsive, scrollable firm creation dialog with accessible interactions and themed time inputs.
- [x] Firm setup for practice areas, jurisdictions, phone greeting, approved intake guidance, FAQs, timezone and consultation hours.
- [x] Explicit Vercel rewrites and a fixed API dispatcher, including the collection route for `/api/tenants`.
- [x] Login progress and background firm-list loading so slow workspace queries no longer hold the passcode page open.

## Legal intake safety
- [x] Assistant prompt prohibits legal advice, legal opinions, deadline calculations, claims of privilege and promises of representation.
- [x] Collect opposing-party names for conflict screening before inviting a narrative.
- [x] Limit pre-screening matter descriptions to high-level, non-confidential summaries.
- [x] Capture caller-stated urgency and deadlines exactly and escalate imminent deadlines to firm staff.
- [x] Distinguish existing-client enquiries from new prospective-client enquiries.
- [x] Require browser approval for consultation booking mutations and attendee-email match for rescheduling/cancellation.
- [ ] Confirm the final intake script, notice, retention, consent and conflict-screening workflow with each firm's authorized legal/privacy team.
- [ ] Add a secure firm-approved intake-record/CRM integration before treating this as a full matter-intake system; the current live transcript is session-only and is not persisted.

## Voice and integrations
- [x] Gemini or Cartesia speech recognition/output with Gemini conversation reasoning.
- [x] Optional Cal.com consultation-calendar integration.
- [x] Metadata-only call and consultation lifecycle events through the signed tenant bridge.
- [x] Keep Supabase secrets out of browser and voice-agent environments.
- [x] Keep Twilio disabled and disclose that browser handoff does not make a phone call.
- [ ] Run end-to-end browser voice tests for new enquiry, existing-client handoff, imminent deadline escalation, consultation booking, reschedule and cancellation.
- [ ] Verify one-firm-per-service isolation with at least two separate Supabase projects.

## Deployment and reliability
- [x] GitHub CI build/typecheck and Python syntax workflow.
- [x] Vercel deployment and explicit API routing configuration.
- [ ] Configure Production-scoped Vercel secrets, separate production platform Supabase project, and independent production encryption/JWT/service-token secrets before production use.
- [ ] Configure protected Render/Gemini/Cartesia credentials and test actual firm provisioning.
- [ ] Test failure/retry handling for Render, platform Supabase, firm Supabase and Cal.com outages.
- [ ] Run load and recovery testing before multi-firm production traffic.
- [ ] Have the firm's counsel review jurisdiction-specific professional, privacy, retention and security obligations. CounselDesk is not a compliance certification.
