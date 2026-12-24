# Platform and per-firm Supabase architecture

## Database boundary

CounselDesk uses two separate Supabase layers:

1. A **Platform Supabase project** contains only administrative metadata for the CounselDesk installation: law firms, memberships, deployment identifiers/status, provider configured flags, encrypted firm-Supabase credential envelopes, and redacted audit events.
2. Each law firm owns or controls its **own separate Supabase project**. Its project contains that firm's operational call logs, consultation records, and related metadata.

Do not store transcripts, raw audio, caller matter narratives, caller contact details, consultation attendee details, or other firm operational records in the Platform Supabase project.

## Platform schema

Apply these central-project migrations in order:

1. `supabase/migrations/202610260001_initial_schema.sql`
2. `supabase/migrations/202610270002_render_agents.sql`
3. `supabase/migrations/202612240003_platform_integrations.sql`

The migrations create:

- `app_users`, `companies`, and `tenant_memberships` for identities, firms and access mapping;
- Render service IDs, service URLs, deployment state, last deploy metadata and non-secret provider configuration status on `companies`;
- `tenant_integrations` for per-firm external database credentials, encrypted at application level;
- `platform_audit_events` for redacted administrative lifecycle events.

All platform tables have RLS enabled and revoke direct access from `anon` and `authenticated`. The server uses only a protected server-side Supabase secret/service-role key. Never place this key in browser code, client build variables, source control, or a Render voice-agent environment.

## Platform environment variables

Configure on Vercel Preview and Production as applicable:

- `PLATFORM_SUPABASE_URL`: root HTTPS URL of the central Supabase project.
- `PLATFORM_SUPABASE_SECRET_KEY`: server-side Supabase `sb_secret_*` key or legacy `service_role` JWT key; never use a publishable/anon key.
- `TENANT_CREDENTIAL_ENCRYPTION_KEY`: 32-byte AES-256-GCM key, 64 hexadecimal characters.
- `PLATFORM_JWT_SIGNING_SECRET`: independent 32-byte token-signing key.
- `DASHBOARD_SESSION_SECRET`: at least 32 random bytes for the dashboard session.
- `DASHBOARD_ADMIN_PASSCODE`: dashboard administrator credential.
- `APP_PUBLIC_URL`: exact HTTPS dashboard origin.

The platform Supabase key is not the same as any firm's Supabase key. Never reuse a firm's operational database key as the platform key.

## Firm database connection

Each firm owner applies `supabase/tenant-migrations/0001_dentdesk_operational_schema.sql` in that firm's own Supabase project. In the dashboard:

1. Enter the firm's HTTPS Supabase project URL and server-side secret/service-role key.
2. The dashboard validates the URL against the Supabase project host format and verifies the firm's schema-version endpoint using the key.
3. The dashboard encrypts `{ url, secretKey }` using AES-256-GCM with a fresh random 96-bit nonce and stores only the ciphertext, nonce, authentication tag, key version, schema version and masked project reference in the platform `tenant_integrations` row.
4. The key is never returned to the browser. The UI displays connected/disconnected state, masked project reference, schema version and last verification time.
5. On firm operations, the dashboard decrypts the firm's secret in server memory and creates a firm-specific Supabase client. Client cache keys include the integration version.
6. Disconnect or credential replacement invalidates that firm's cached client and updates the platform connection row.

The credential-encryption key must remain stable across deployments. Changing it without decrypting/re-encrypting every stored envelope makes the saved firm database connections unrecoverable. Back up it separately and document a controlled rotation process.

## Agent bridge and tenant isolation

The Render agent service for a firm receives:

- that firm's tenant UUID;
- a tenant-specific voice signing secret derived from `PLATFORM_JWT_SIGNING_SECRET`;
- that firm's Gemini key and optional Cartesia/Cal.com credentials;
- the exact dashboard origin.

It does not receive the Platform Supabase key, the firm's Supabase key, the credential-encryption key, or a central database service token.

For every bridge operation, the agent signs a short-lived HS256 token with the tenant ID and purpose. The dashboard verifies signature, token purpose, expiry and fixed tenant scope. The tenant ID used for data access comes from the verified token, not from an untrusted request body. Every firm data query filters by the verified tenant ID.

## Firm operational schema

Apply `supabase/tenant-migrations/0001_dentdesk_operational_schema.sql` separately in each firm's project. It creates:

- `dentdesk_schema_version`: migration version marker;
- `call_logs`: call lifecycle and redacted handoff metadata;
- `conversation_messages`: schema support for messages; current voice runtime does not persist full transcripts;
- `receptionist_appointments`: Cal.com booking and consultation lifecycle metadata.

The firm database secret key is used only by the server after role and tenant checks. The browser and the Render process do not receive it.

## Migration from the previous registry

The current source no longer calls a Worker/D1 service. Before removing any old environment values or storage:

1. Take an export/backup of the previous registry if it exists and is reachable.
2. Preserve the exact existing `TENANT_CREDENTIAL_ENCRYPTION_KEY`. It is needed to decrypt already-stored credential envelopes.
3. Import each firm row into central `companies`, mapping:
   - `id`, `slug`, `name`, `business_type`, `timezone`, `is_active`, `receptionist_config`, and `integration_status` directly;
   - `voice_service_id` to `render_service_id`;
   - `voice_service_url` to `render_service_url`;
   - `voice_deployment_status` to `render_deployment_status`;
   - `voice_last_deploy_id` to `render_last_deploy_id`;
   - `voice_last_deploy_at` to `render_last_deploy_at`.
4. Import membership rows to `tenant_memberships`, preserving firm/user IDs only if valid UUIDs and the related `app_users` rows have been migrated.
5. Import the Supabase integration row for each firm into `tenant_integrations`, preserving ciphertext, nonce, auth tag, key version, masked project reference, schema version, last verification and update timestamps. Do not re-encrypt an existing envelope unless you have decrypted it with the exact old key and verified the new envelope.
6. Copy redacted audit events only where IDs and actor references can be mapped safely.
7. Verify all firm IDs, slugs, Render service IDs and integration statuses in the dashboard before retiring the previous store.

If the old registry cannot be exported, do not pretend it has been migrated. Recover its backup or source account first. Do not point the new application at an empty platform database and assume firms will reappear. Do not delete old environment values, backups or the old store before cutover validation.

## Validation matrix

Before commercial production, test at least:

- platform URL/key missing, invalid host, revoked key and permission failure;
- firm Supabase wrong key, publishable key, wrong URL, missing migration, revoked key, rotation and disconnect;
- two firms with different Supabase projects: firm A must never read/write firm B data, even with modified paths or IDs;
- expired, invalid-purpose and wrong-tenant agent bridge tokens;
- Render create failure, timeout after service creation, service deploy failure, suspended/waking state and deletion;
- Gemini native voice, Cartesia Ink/Sonic voice, interruption, microphone permissions, websocket disconnect/reconnect and provider quota/outage;
- Cal.com no availability, out-of-hours availability, stale slot after browser approval, conflicting booking, rescheduling, cancellation and timezone/DST boundaries.

The browser demo currently allows one active session per agent process. It is not phone/telephony, multi-instance or high-availability infrastructure. Complete security, retention, consent, professional-conduct and load reviews before real customer use.
