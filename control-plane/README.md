# CounselDesk control plane

Private service for platform firm metadata, membership lookup and encrypted integration envelopes. It does not store legal narratives, case documents, transcripts, audio, phone numbers or consultation records.

## Runtime bindings

- D1 binding `DB` -> `dentdesk-control-plane`
- Worker secret `SERVICE_TOKEN` -> high-entropy token shared only with the server-side Vercel backend

All `/v1/*` routes require the service token. Browser clients and firm voice agents must never call this Worker directly or receive the token. The `/health` route exposes process health only.

The dashboard's `CONTROL_PLANE_API_URL` must be the origin of this exact Worker deployment (for example, `https://dentdesk-control-plane.<your-workers-dev-subdomain>.workers.dev`), with no path or query string. The suffix must match the `workers.dev` subdomain of the Cloudflare account where this Worker is deployed. The server-side `CONTROL_PLANE_SERVICE_TOKEN` in Vercel must exactly match this Worker’s `SERVICE_TOKEN` secret. These are separate from `RENDER_API_KEY`, which the dashboard uses only to create, redeploy, update or delete each firm's voice-agent service on Render. A missing Render key must not prevent sign-in or loading saved firm workspaces.

## Deploy

First confirm that Wrangler is authenticated to the Cloudflare account that owns the configured `workers.dev` hostname:

```sh
npx wrangler whoami
npx wrangler d1 list
```

The listed D1 database ID must match `d1_databases[0].database_id` in `wrangler.jsonc`. If the Worker or database is listed under a different Cloudflare account, switch Wrangler to that account; do not create a new empty database or change the dashboard URL until existing firm records have been preserved.

From this directory with Wrangler:

```sh
npx wrangler d1 migrations apply dentdesk-control-plane --remote
npx wrangler secret put SERVICE_TOKEN
npx wrangler deploy
```

The migration is `migrations/0001_initial.sql`. Apply it to the intended D1 database. Before production cutover, provision a separate production D1 database and Worker, configure separate service/encryption/JWT secrets, apply the migration there, and update the production Vercel environment. Do not share preview D1 data or secrets with production.

## API

- `GET /health`
- `GET /v1/tenants`
- `GET /v1/tenants/:id`
- `PUT /v1/tenants/:id`
- `GET /v1/tenants/:tenantId/memberships/:userId`
- `GET|PUT|DELETE /v1/tenants/:id/integrations/:provider`

Integration PUT accepts only an AES-GCM envelope; the Worker never receives plaintext firm credentials. Responses are private/no-store. The Worker uses a high-entropy bearer token and constant-time comparison. Add rate limiting at the edge before enabling public production traffic. Current passcode authentication still provides one platform administrator; firm invitations and full membership administration remain future work.
