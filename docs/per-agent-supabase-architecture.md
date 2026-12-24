# Platform and firm Supabase architecture

## Decision

CounselDesk uses a dedicated platform-owned Supabase project for firm/workspace metadata and encrypted integration envelopes, plus one independently owned Supabase project per firm for operational records. The platform database is not a shared clinical/call database. No Cloudflare Worker, Cloudflare D1 database, or Worker service token is used by the application.

## Authentication limitation

The current application authentication is a single shared administrator passcode. The session middleware maps every successful login to a hard-coded platform-admin identity, so every signed-in session can manage every firm. Although the platform schema includes `app_users` and `tenant_memberships`, the current passcode login does not resolve individual users or enforce per-firm roles. Do not expose this login to firm clients or treat this build as a multi-user SaaS. Before onboarding external firms, implement individual identities, invitation/account recovery, tenant membership assignment, and authorization tests proving that users can access only the firms and actions allowed by their role.

## Platform data plane

The platform Supabase project stores:
- firm metadata and receptionist configuration;
- Render service identifiers, public URLs and deployment status;
- membership/role lookup records;
- encrypted per-firm Supabase credential envelopes and masked project references;
- redacted platform audit events.

It must not store firm call logs, transcripts, caller contact details, appointment details, confidential matter summaries or other operational records. Those belong in the relevant firm's own Supabase project.

The dashboard accesses this project only from the server using `PLATFORM_SUPABASE_URL` and a backend-only `PLATFORM_SUPABASE_SECRET_KEY`. The browser must never receive this key. The platform project must be a dedicated project, not one firm's database. RLS is enabled and direct access is revoked for `anon` and `authenticated`; only the service-role/secret key may access platform tables.

Apply these SQL migrations in order:
1. `supabase/migrations/202610260001_initial_schema.sql`
2. `supabase/migrations/202610270002_render_agents.sql`
3. `supabase/migrations/202612230003_platform_integrations.sql`
4. `supabase/migrations/202612240004_platform_metadata_only.sql`

If the fourth migration reports non-empty legacy operational tables, do not bypass the guard. Export and move the rows into the separate firm projects first:
- Copy each firm's `call_logs` rows to that firm's `public.call_logs`, preserving UUIDs and timestamps.
- Copy that firm's `conversation_messages` rows only after the referenced call rows exist, preserving `id`, `call_id`, role, content and created timestamp.
- Copy `receptionist_appointments` rows to that firm's `public.receptionist_appointments`, preserving booking UID, status, start/end times, attendee fields and call linkage. If the target firm project has no matching call row for `last_call_id`, set that optional reference to null.
- If any old `tenant_id` is remapped to a new company UUID, apply the same mapping to all three operational tables. Validate counts and referential integrity per firm before re-running migration 0004.

The fourth migration removes the legacy operational tables from the platform project only if they are empty. It aborts if central `call_logs`, `conversation_messages`, or `receptionist_appointments` contain rows; export and migrate any such data to the appropriate firm database before retrying. This guard prevents a metadata-only cutover from silently deleting operational records.

## Firm data plane

Each firm connects a dedicated Supabase project in the authenticated dashboard:
1. The firm owner supplies the project URL and a backend-only project secret key (or legacy `service_role` key).
2. The dashboard validates the HTTPS Supabase project origin and verifies the `dentdesk_schema_version` endpoint using the `apikey` header.
3. The dashboard encrypts the URL and key with AES-256-GCM, a fresh random 96-bit nonce and the 256-bit `TENANT_CREDENTIAL_ENCRYPTION_KEY`.
4. Only ciphertext, nonce, authentication tag, key version, schema version and a masked project reference are written to `tenant_integrations` in the platform database.
5. The browser and Python voice agent never receive the firm's database key.
6. For each firm operation, the dashboard loads the encrypted envelope, decrypts it in memory, creates/reuses a client keyed by credential version, and queries only that firm's project.
7. On rotate or disconnect, the per-firm client cache is invalidated and a redacted audit event is written.

The firm project migration is `supabase/tenant-migrations/0001_dentdesk_operational_schema.sql`. It creates the schema-version marker and firm-owned call, transcript-schema and appointment tables. RLS is enabled; no browser-facing `anon` or `authenticated` policies are added. The dashboard server uses the backend-only key only after checking session and tenant permissions.

## Agent bridge

A Render-hosted voice agent receives only:
- its fixed `TENANT_ID`;
- its tenant-derived `VOICE_TOKEN_SIGNING_SECRET`;
- the exact `DASHBOARD_ORIGIN`;
- its selected Gemini/Cartesia and optional Cal.com provider credentials.

The voice agent calls the dashboard's authenticated `/api/agent/*` bridge using short-lived HS256 tokens. The dashboard verifies the signature, tenant ID, purpose and expiry, then resolves the firm database connection server-side. Never pass a firm Supabase key, platform Supabase key, Render API key, or encryption key to the agent.

## Environment configuration

Required platform variables:
- `PLATFORM_SUPABASE_URL`
- `PLATFORM_SUPABASE_SECRET_KEY`
- `TENANT_CREDENTIAL_ENCRYPTION_KEY` (32-byte key encoded as 64 hexadecimal characters)
- `PLATFORM_JWT_SIGNING_SECRET`
- `DASHBOARD_SESSION_SECRET`
- `DASHBOARD_ADMIN_PASSCODE`
- `APP_PUBLIC_URL`

Render provisioning uses `RENDER_API_KEY`, `RENDER_REPO_URL`, `RENDER_BRANCH`, and `RENDER_REGION`. Those variables have no role in authentication or workspace listing.

No `CONTROL_PLANE_API_URL`, `CONTROL_PLANE_SERVICE_TOKEN`, Cloudflare Worker, D1 binding, or Wrangler configuration is required.

## Migration and production rollout

If the previous Cloudflare D1 deployment contains firm metadata, export the rows before retiring it and import them into the new platform Supabase project in this order. **First create two explicit mapping tables in your migration script:** `old_platform_user_id → new_app_user_uuid` and `old_tenant_id → new_company_uuid`. D1 stored IDs as TEXT, while the new PostgreSQL schema uses UUIDs. If an old value is already a valid UUID, reuse it; otherwise generate a UUID and keep the mapping. Use these mappings consistently in every dependent table rather than dropping rows with non-UUID IDs.

1. D1 `platform_users` → PostgreSQL `public.app_users`. Map the old ID to `app_users.id`; preserve email, display name, admin/active flags and timestamps. The new schema requires `manus_open_id`; assign a stable migration-only value such as `legacy-d1:<old-user-id>` for rows that do not have one.
2. D1 `tenants` → PostgreSQL `public.companies`. Map the old tenant ID to `companies.id`; convert `is_active` from 0/1 to boolean, parse `receptionist_config` and `integration_status` as JSON/JSONB, and map `voice_service_id`, `voice_service_url`, `voice_deployment_status`, `voice_last_deploy_id`, and `voice_last_deploy_at` to the corresponding `render_*` columns. As this application is now the law-firm product, normalize the old dental/other business-type values to `law_firm` unless a tenant is intentionally retained as another supported business type. Preserve each original tenant ID in a migration audit table until validation is complete.
3. D1 `tenant_memberships` → PostgreSQL `public.tenant_memberships`. Replace both IDs using the mapping tables; preserve role values and timestamps.
   - If a tenant ID changes, update that firm's existing Render service environment before cutover: set `TENANT_ID` to the new company UUID and recalculate `VOICE_TOKEN_SIGNING_SECRET` using the same `PLATFORM_JWT_SIGNING_SECRET` and the new tenant ID. Then redeploy that Render service. Otherwise its signed bridge calls will be rejected.
   - Preserve the existing `PLATFORM_JWT_SIGNING_SECRET` if you want existing Render services to continue working without rotating/redeploying every service. If you intentionally rotate it, recalculate and deploy the tenant-derived signing secret to every agent.
4. D1 `tenant_integrations` → PostgreSQL `public.tenant_integrations`. Replace `tenant_id` using the tenant map; preserve provider, status, ciphertext, nonce, auth tag, key version, masked project reference, schema version and timestamps byte-for-byte. **Do not decrypt/re-encrypt or rotate the old key during the data copy.** Version-1 envelopes created by the old Worker used AES-256-GCM without additional authenticated data. This release can decrypt those legacy v1 envelopes and upgrades them to tenant-bound v2 envelopes automatically on first use. Keep the original `TENANT_CREDENTIAL_ENCRYPTION_KEY` configured until every migrated v1 row has been used/upgraded or intentionally reconnected. Preserve `PLATFORM_JWT_SIGNING_SECRET` as well unless you are prepared to update and redeploy every existing Render agent.
5. D1 `platform_audit_events` → PostgreSQL `public.platform_audit_events`. Parse `details` as JSONB; preserve valid event UUIDs and actor IDs where possible, and remap old `tenant_id` values using the tenant map. If an event ID or actor ID is not a UUID, generate a new event UUID or leave the optional actor ID null while retaining the original identifier in the migration audit table.

Validate row counts and representative firm/service records before switching the production Vercel environment. Keep an export backup of D1 and the original encryption key until the production data and encrypted credential connections have been verified. The old Worker/D1 database should only be retired after that verification. Do not create a new empty platform database and silently point production at it if existing firm records may be present.

Before production:
- Verify platform database migrations and `/api/health` using the actual deployed Vercel runtime.
- Connect two separate test firm projects and prove firm A cannot access firm B data.
- Test wrong/revoked keys, encryption-key rotation, disconnect/reconnect, schema mismatch and provider outages.
- Verify Render agent creation and a real browser voice call using configured Gemini/Cartesia credentials.
- Run the legal intake and Cal.com booking/reschedule/cancel scenarios with test calendars.
- Confirm the platform and each tenant database have backups and a documented restore process.
