# Shared Vercel runtime and Supabase data architecture

> **Live Production status — checked 24 December 2026:** The latest Vercel Production deployment record is `dpl_CTHzvhfDNuqrDJco6v189q9aLpH7`, built from `main` commit `15ecef9bd2ad17b1ae8763f2adee98509bdbdfab` (the earlier law-firm dashboard release). That deployed version still uses the Cloudflare D1 control-plane API (`CONTROL_PLANE_API_URL` / `CONTROL_PLANE_SERVICE_TOKEN`) for the tenant registry and Render per-firm voice services (`RENDER_REPO_URL` / `RENDER_BRANCH`). Production does **not** currently have `PLATFORM_SUPABASE_URL` or `PLATFORM_SUPABASE_SECRET_KEY`. PR #16 (`979481ceba35bb599bab550ed5b4af3d208fe64a`) is open and has not been merged or deployed. Therefore, the shared Vercel voice-runtime architecture below is the **proposed cutover**, not the currently running Production architecture. Refresh this status block after the production release.

> **Do not confuse the two Supabase roles.** Each client enters its own Supabase project URL and secret key inside that client’s workspace; that database stores only that client’s operational records. The proposed `PLATFORM_SUPABASE_URL` and `PLATFORM_SUPABASE_SECRET_KEY` are a separate, once-per-application registry/credential-vault connection. They store the multi-client workspace list, admin/user membership metadata, and encrypted envelopes containing each client’s own Supabase connection details and provider keys. They are **not** a shared database for client calls, contacts, conversations or consultations. The new Vercel-only design removes the old Cloudflare D1 registry, so it still needs a durable central registry. If no central registry service is acceptable, this PR cannot safely be merged until another persistent registry is selected and implemented; a client’s private database cannot by itself tell the dashboard how to discover all other clients.

## Deployment boundary

CounselDesk runs as one Vercel project and one production deployment. The same deployment includes the dashboard, Node API and one Python/FastAPI/Pipecat WebSocket function at /api/voice.

A law firm is a tenant configuration, not an independently deployed application or voice service. Creating a firm inserts its workspace and encrypted integration credentials. It does not call a hosting API, create a new deployment, assign a separate hostname or start a separate build. Every browser voice session uses the shared api/voice.py function and is bound to a firm by a short-lived signed token.

Vercel is the compute/deployment host. Supabase remains the application's database layer; it is not a separate agent runtime.

## Data boundary

1. The **Platform Supabase project** contains firm metadata, memberships, configured integration status, encrypted firm database/provider credential envelopes and redacted audit events.
2. Each law firm has its **own Supabase project** for that firm's call lifecycle, handoff metadata and consultation records.

Do not store raw audio, full transcripts, confidential matter narratives, caller contact details or consultation attendee details in the central Platform Supabase project.

## Platform schema

Apply central project migrations in this order:

1. supabase/migrations/202610260001_initial_schema.sql
2. supabase/migrations/202610270002_company_integrations.sql
3. supabase/migrations/202612240003_platform_integrations.sql
4. supabase/migrations/202612240004_remove_legacy_service_metadata.sql

They create:
- app_users, companies and tenant_memberships for workspace identity and role assignment;
- tenant_integrations for firm Supabase and provider secrets encrypted at application level;
- platform_audit_events for redacted administrative events.

Platform tables have RLS enabled and revoke direct access from anon and authenticated. The Node API uses a protected server-side Supabase secret/service-role key. The Python voice runtime never receives the Platform Supabase key, firm database key or credential-encryption key.

## Vercel environment variables

Configure these in the **Production** environment of the single Vercel project:

- PLATFORM_SUPABASE_URL: root HTTPS URL of the central Platform Supabase project.
- PLATFORM_SUPABASE_SECRET_KEY: server-side sb_secret_* or legacy service-role key, never publishable/anon.
- TENANT_CREDENTIAL_ENCRYPTION_KEY: stable 32-byte AES-256-GCM key, 64 hexadecimal characters.
- PLATFORM_JWT_SIGNING_SECRET: 32-byte root key for tenant voice/bridge signing.
- DASHBOARD_SESSION_SECRET: at least 32 random bytes.
- DASHBOARD_ADMIN_PASSCODE: dashboard administrator credential.
- APP_PUBLIC_URL: exact HTTPS production origin.

Do not expose these values through client-prefixed variables. Provider defaults can be configured on the server, but per-firm credentials should be entered via Integrations and stored encrypted.

## Firm database connection

Each firm owner applies supabase/tenant-migrations/0001_dentdesk_operational_schema.sql in that firm's own Supabase project. In the dashboard:

1. Enter the firm's HTTPS Supabase project URL and server-side secret/service-role key.
2. The dashboard verifies the project host, key and schema-version endpoint.
3. The dashboard encrypts { url, secretKey } using AES-256-GCM with a fresh random nonce and stores ciphertext, nonce, authentication tag, key version, schema version and masked project reference in the Platform Supabase tenant_integrations table.
4. The database key is never returned to the browser or sent to the Python voice runtime.
5. On firm operations, the Node API decrypts the key in server memory and creates a client for the selected firm's database. The client cache is scoped by tenant and credential version.
6. Disconnect/rotation invalidates that firm's cached client.

Gemini, Cartesia and Cal.com provider keys are encrypted separately in tenant_integrations, keyed by tenant and provider. Only the shared voice function's authenticated request for that tenant receives its active provider credentials through the dashboard bridge.

Keep TENANT_CREDENTIAL_ENCRYPTION_KEY unchanged until a complete, verified re-encryption rotation is performed.

## Tenant authentication and isolation

The browser connects to /api/voice?tenant_id=<uuid> on the same origin as the dashboard. The dashboard issues a short-lived HS256 voice token that includes the tenant ID, purpose and selected voice mode. Node derives the tenant key from PLATFORM_JWT_SIGNING_SECRET using HKDF-SHA256. Python independently derives the same key and verifies the signature, expiry, purpose, tenant claim and request Origin.

After verification, the Python request establishes a task-local ContextVar containing only that tenant's bridge credentials. Child tasks inherit their request context; concurrently running sessions do not share tenant values. Every bridge request is signed with a short-lived tenant-scoped token. The Node API uses the verified token tenant ID—not a caller-supplied body field—to load the company and perform allowed call/consultation writes.

Regression tests cover Node/Python HKDF parity, wrong-tenant token rejection, concurrent task-local context, encrypted provider credentials and the ASGI WebSocket route paths.

## Voice runtime and duration

The Python ASGI app in api/voice.py imports the Pipecat FastAPI application from agent/main.py. The Vercel project remains a Vite project; do not add a Python framework preset or a root-level Python application that would take over frontend routing. Root requirements.txt supplies dependencies for the Python function.

Vercel Hobby's documented maximum function duration is 300 seconds. A WebSocket session can therefore close after about five minutes. The UI warns at four minutes and informs the user on an unexpected disconnect. The current code sets maxDuration: 300 for api/voice.py. Vercel Pro documents up to 800 seconds. Neither value means unlimited sessions.

The current browser demo is not phone/PSTN transport or a production call-center guarantee. The project needs provider-backed tests, reliability monitoring, load/security tests and legal/privacy reviews before commercial live-call use.

## Existing data cutover

The source repository does not contain a verified export of the old registry or old per-firm provider environments. No previous firm/member records or old provider keys are claimed as migrated.

Before cutover:
1. Recover the old registry export/backup from the correct source.
2. Import firms to companies and memberships to tenant_memberships, keeping UUID foreign keys consistent.
3. Preserve and verify existing encrypted database envelopes with the exact current encryption key before importing.
4. Re-enter provider keys that were saved only in the old voice runtime; this source does not have those secrets.
5. Verify each firm has the correct separate Supabase database and integration configuration.
6. Keep backups until all firm access and data queries have been validated.

The last platform migration drops obsolete service/deployment metadata. It does not migrate tenant rows or recover provider keys.

## Validation matrix

Before production use, test:
- Missing/invalid platform database URL/key, revoked credentials, and migration drift;
- Firm Supabase wrong key, publishable key, incorrect URL, missing migration, rotation and disconnect;
- Two tenants with distinct firm databases and negative cross-tenant access tests;
- Expired, invalid-purpose, wrong-origin and wrong-tenant voice tokens;
- Concurrent sessions with separate ContextVars;
- Gemini and Cartesia streaming, barge-in/interruption, browser microphone permissions and disconnect;
- Vercel Hobby WebSocket duration limit;
- Cal.com missing slots, out-of-hours slots, stale slots, approved booking, attendee verification, rescheduling, cancellation and timezone/DST boundaries.
