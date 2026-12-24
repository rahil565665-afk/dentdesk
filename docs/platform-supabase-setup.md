# Platform Supabase setup and safe cutover

## Create the central platform project

Create a dedicated Supabase project for CounselDesk administration. Do not use a firm's operational database as the platform registry.

Run these SQL migrations in this order in the central project:

1. `supabase/migrations/202610260001_initial_schema.sql`
2. `supabase/migrations/202610270002_render_agents.sql`
3. `supabase/migrations/202612240003_platform_integrations.sql`

The migrations create the firm registry and deployment metadata, then the encrypted integration store and audit log. The central database contains no call transcripts or caller operational records.

## Configure the Vercel project

Add the following as encrypted/server-side environment variables for Preview and Production:

- `PLATFORM_SUPABASE_URL` — the central project URL, e.g. `https://project-ref.supabase.co`.
- `PLATFORM_SUPABASE_SECRET_KEY` — a central project `sb_secret_*` key or legacy `service_role` key.
- `TENANT_CREDENTIAL_ENCRYPTION_KEY` — the current 32-byte AES-256-GCM key in 64 hexadecimal characters.
- `PLATFORM_JWT_SIGNING_SECRET` — independent 32-byte key.
- `DASHBOARD_SESSION_SECRET` — at least 32 bytes.
- `DASHBOARD_ADMIN_PASSCODE` — 8–128 characters.
- `APP_PUBLIC_URL` — exact HTTPS dashboard origin.

The application validates these platform variables at startup/health check and uses the central database for workspace listing, firm CRUD, membership checks, encrypted Supabase connections and deployment metadata. A successful production build does not mean the platform database is configured.

## Important credential and data rules

- The platform key must be a server-side key; do not use a publishable/anon key.
- Never send the platform key or encryption key to the browser or an agent service.
- Each firm must have a separate operational database project and its own secret key.
- Firm database credentials are encrypted before saving to `tenant_integrations`.
- Preserve `TENANT_CREDENTIAL_ENCRYPTION_KEY` exactly. If the old registry stored encrypted keys, the same key must be used to decrypt them before moving the envelope.
- Never rotate the encryption key by simply replacing its environment value.

## Moving data from an older control-plane store

The current code uses Platform Supabase only; it no longer calls an external Worker or D1 API. However, replacing a database backend does not automatically move data.

Before retiring an older registry, export its data and back it up. Map tenant metadata to `companies`, memberships to `tenant_memberships`, encrypted Supabase envelopes to `tenant_integrations`, and redacted audit events to `platform_audit_events`. The complete mapping and validation requirements are in [the platform and per-firm architecture guide](per-agent-supabase-architecture.md).

At the time this code change was prepared, no export from the previous D1 store was available in the connected account. Therefore no old tenant rows or encrypted credential envelopes are claimed as migrated. If there are existing firms in that store, recover an export/backup and import them before using the new central database.

Do not delete the old registry backup, prior encryption key or old deployment environment variables until:
1. the new central project has all migrations applied;
2. all expected firms, Render service identifiers, memberships and connection envelopes have been verified;
3. the new Vercel deployment can list and open the expected firm workspaces;
4. each existing firm database connection can be successfully decrypted and queried.

## Verify after deployment

1. Open `/api/health`; it should return HTTP 200 with `configurationReady: true`.
2. Sign in to the dashboard.
3. Load the firm list and open a firm.
4. Open Integrations and confirm the expected masked firm Supabase reference and schema version.
5. Run the Render deployment status check.
6. Start a browser voice test and test Gemini or Cartesia with a non-confidential test script.
7. If Cal.com is configured, test a real available slot and an out-of-hours slot, then approve a booking/reschedule in the browser and verify both the provider calendar and firm database record.

The dashboard's production runtime will not list firms until the central platform environment variables are set and the central migrations are applied.
