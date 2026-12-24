# Shared Vercel runtime and Supabase data architecture

> **Production status — checked 24 December 2026:** PR #16 was merged into `main` as commit `d0f439883c85b9dff02a4e9485eb1da52cbf427c`. Vercel automatically started Production deployment `dpl_CxqSha1buQ7PW5JRgbSdj4tg34Tp`, but that build was canceled before cutover because the new central Platform Supabase environment variables are not configured. The active Production release therefore remains deployment `dpl_CTHzvhfDNuqrDJco6v189q9aLpH7`, commit `15ecef9bd2ad17b1ae8763f2adee98509bdbdfab`, which still uses the Cloudflare D1 registry and per-firm Render voice services. The merged shared-Vercel architecture is in `main`, but **is not yet live in Production**.

> **Two separate Supabase roles:** Each client enters its own Supabase project URL and secret key inside that client’s workspace. That database stores only that client’s operational records. `PLATFORM_SUPABASE_URL` and `PLATFORM_SUPABASE_SECRET_KEY` connect once to the application-owned registry/credential vault. They store the multi-client workspace list, membership metadata and encrypted envelopes containing each client’s separate Supabase connection details and provider keys. They are **not** a shared database for client calls, contacts, conversations or consultations.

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

The prior Production application used Cloudflare D1 for its registry and Render for per-firm voice processes. On 24 December 2026, the connected Cloudflare account exposed zero D1 databases and zero Worker scripts; no alternate account or export/backup was available through the connected access. Existing tenant rows, memberships, firm Supabase credential envelopes and provider credential envelopes could not be exported. They are **not migrated**.

After the central Platform Supabase project is provisioned:
1. Apply the central migrations listed above.
2. Recreate each firm workspace in the new dashboard; do not expect old firms to appear automatically.
3. For every firm, re-enter that firm's own Supabase URL and secret key and verify its schema. This does not modify that firm's database or operational records.
4. Re-enter the firm's Gemini, Cartesia and Cal.com credentials, because the old encrypted integration envelopes were not recoverable.
5. Recreate required memberships/roles and test access.
6. Keep the old Production deployment and provider services intact until the new shared runtime passes two-firm isolation and voice smoke tests.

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
