# Per-agent Supabase architecture

## Decision

DentDesk uses a small platform control plane plus one independently owned Supabase project per clinic agent. No clinic's Supabase URL or secret key is stored in Vercel environment variables, source control, browser storage, or the voice-agent process environment.

### Control plane

Use Cloudflare D1 as the platform metadata store, accessed only through a private Cloudflare Worker API. D1 stores:
- platform users and login identities;
- tenant/clinic metadata, memberships and role assignments;
- encrypted per-tenant integration credentials and connection status;
- voice-agent deployment identifiers, URLs and lifecycle state;
- non-clinical audit events and migration/version metadata.

D1 must not store clinical call transcripts, appointments, patient names, emails, phone numbers, or other patient records. Those belong in the clinic's own Supabase project.

The Worker API must authenticate every request from the Vercel backend using a high-entropy shared service credential stored as a Worker secret and an encrypted Vercel environment variable. Never expose this credential to browser code. Restrict Worker routes to the required operations and validate tenant IDs, request schemas, and caller identity. Do not expose D1 directly to browsers.

### Tenant data plane

Each clinic owner connects a dedicated Supabase project in the DentDesk dashboard:
1. Enter the project URL and a server-side Supabase secret/service-role key in the authenticated integration form.
2. Send credentials only to the Vercel backend over HTTPS.
3. Backend validates URL origin/format, rejects non-HTTPS and non-Supabase hosts, validates the key against the project's DentDesk schema/version table, and confirms required tables/RPCs.
4. Encrypt the key using AES-256-GCM with a 256-bit application encryption key held only in Vercel encrypted environment variables. Use a fresh random 96-bit nonce per encryption; store ciphertext, nonce, authentication tag, key version, and a masked project reference in D1.
5. Never return the credential after saving. The GUI only displays connected/disconnected, last verified time, schema version and a masked project reference.
6. On each tenant operation, backend loads that tenant's encrypted credential, decrypts it in memory, creates/reuses a Supabase client keyed by tenant + credential version, and executes queries only against that clinic's project.
7. On disconnect/rotation, invalidate the client cache, delete or replace ciphertext, and write a redacted audit event.

Do not send Supabase keys to Render/Python voice agents. The voice agent calls the authenticated DentDesk bridge with a short-lived, tenant-scoped JWT; the Vercel backend resolves the clinic's Supabase connection and performs data writes. JWTs must have tenant ID, audience, purpose, issue/expiry times and be signed with a separate platform signing key. Do not accept a tenant ID from request body as authority; derive it from verified claims and enforce it in every query.

## Supabase tenant schema

Ship a versioned SQL migration that creates the DentDesk operational schema in every clinic project:
- `dentdesk_schema_version`: installed migration/version marker;
- `call_logs`: call lifecycle, duration, transport and redacted handoff metadata;
- `conversation_messages`: call transcript/messages, access-controlled;
- `receptionist_appointments`: Cal.com booking UID, status, appointment details and caller data;
- supporting indexes, updated-at triggers, constraints and tenant-local RLS policies.

Because each project belongs to exactly one clinic, rows do not need a cross-clinic tenant selector; still include stable clinic metadata where needed for audit and voice bridge validation. Enable RLS on patient/call tables. The server uses the secret key and must enforce authorization before queries; the browser never uses the secret key.

## Dashboard UX

Add a clinic-level Integrations > Supabase panel with:
- project URL and secret-key fields (secret input, never prefilled);
- Connect / Verify / Disconnect / Rotate actions;
- schema migration instructions and a copyable SQL migration;
- explicit warning that the secret key grants elevated database access;
- clear validation errors without echoing credentials;
- connection state, masked project reference, schema version and last-verified timestamp.

The create-agent flow must not create a clinic until its Supabase connection is verified, unless a clearly marked draft state is supported. Each agent is bound to one Supabase project; prevent accidental sharing of the same project across agents unless the owner explicitly confirms shared-database mode. Default behavior is one project per agent.

## Migration and rollout

1. Create D1 database and private control-plane Worker; apply schema and test access controls.
2. Add Vercel encrypted environment variables for Worker URL, Worker authentication credential, credential-encryption key and platform JWT signing key. These are platform secrets, not clinic Supabase credentials.
3. Implement D1 repository and replace central Supabase-backed platform metadata functions.
4. Implement credential encryption, verification, rotation and tenant-specific Supabase client factory.
5. Route all call logs, transcripts, appointments and operational queries to the tenant-specific Supabase client.
6. Add and test the clinic Supabase schema migration and GUI.
7. Update Python agent bridge to keep only short-lived tenant-scoped credentials; it must not receive Supabase secrets.
8. Run automated isolation tests with two test Supabase projects: clinic A must never read/write clinic B's records, even with manipulated path/body IDs.
9. Test disconnect, bad key, revoked key, key rotation, schema mismatch, D1 outage, Supabase outage and expired bridge token.
10. Deploy to a non-commercial Preview first; only promote to commercial Production after the hosting plan permits commercial use and all required integrations/secrets are configured.

## Required platform secrets

- `CONTROL_PLANE_API_URL`: private Worker URL.
- `CONTROL_PLANE_SERVICE_TOKEN`: encrypted/sensitive Vercel variable; matching Worker secret.
- `TENANT_CREDENTIAL_ENCRYPTION_KEY`: 32-byte key, encrypted Vercel variable.
- `PLATFORM_JWT_SIGNING_SECRET`: independent random signing secret.
- `DASHBOARD_ADMIN_PASSCODE`: dashboard login passcode, if passcode login remains the selected auth model.
- `APP_PUBLIC_URL`: canonical dashboard HTTPS origin.

No `SUPABASE_URL` or `SUPABASE_SECRET_KEY` global variables should be required once the migration is complete.

## Security and operational requirements

- Use AES-256-GCM authenticated encryption; never homemade encryption or reversible obfuscation.
- Validate Supabase URL against HTTPS and allowed Supabase host patterns; defend against SSRF by rejecting private IPs, localhost, redirects to non-allowlisted hosts and arbitrary ports.
- Never log request bodies for credential routes, decrypted secrets, authorization headers, JWTs or patient data.
- Apply request rate limits to connection verification and authentication.
- Use short-lived client caches and invalidate on rotation/disconnect.
- Avoid leaking whether another tenant's project URL/key is valid.
- Provide tenant-scoped audit events without storing secret material or PHI.
- Back up control-plane metadata and document key rotation/recovery; losing the encryption key makes stored tenant credentials unrecoverable.
- Ensure data export/deletion and retention workflows operate against the tenant's own Supabase project.

## Implementation status (2026-12-02)

Implemented in the current draft branch:
- Cloudflare D1 database `dentdesk-control-plane` provisioned in APAC, with tenant, membership, integration-envelope, and audit tables.
- Private-token-protected Worker deployed as `dentdesk-control-plane`; it stores platform metadata and encrypted integration envelopes only.
- Vercel preview branch has the control-plane URL, service token, AES-256-GCM encryption key, independent platform JWT signing key, dashboard session secret, passcode, and canonical preview origin configured as encrypted/sensitive environment variables where appropriate.
- Clinic create flow now requires the clinic's own Supabase URL and secret key, verifies the DentDesk schema, encrypts the connection, and only then proceeds to voice-agent provisioning.
- Integrations UI supports per-clinic connect/verify/rotate/disconnect and displays only masked project reference, schema version, and verification time.
- Platform tenant metadata reads/writes use D1. Call logs, conversation messages, appointments, usage, and recent-call queries use the tenant-specific Supabase client.
- Versioned clinic database migration is in `supabase/tenant-migrations/0001_dentdesk_operational_schema.sql`.
- Python voice agent continues to call the authenticated dashboard bridge and never receives a Supabase secret.

Still required before production:
- CI and preview deployment must both be green on the latest commit; verify Worker-to-D1 and Vercel-to-Worker runtime requests end to end.
- Run integration tests using two separately owned Supabase projects and prove clinic A cannot read/write clinic B data; test revoked keys, rotation, disconnect, schema mismatch, and provider outages.
- The current passcode login still represents a single platform administrator. Full user invitation, tenant membership management, and role administration are not yet exposed in the UI.
- Each clinic owner must apply the SQL migration in their own Supabase project before connecting it.
- Configure the shared Deepgram provider key and Render provisioning credentials before creating voice agents; the Python voice runtime remains a separate service.
- Do not promote this SaaS to commercial production on Vercel Hobby. Use a commercial-eligible hosting plan before offering paid customer access.

The previous global Supabase client has been removed from the platform metadata and clinic operational data paths. No central clinic-data Supabase project is required by the current flow.
