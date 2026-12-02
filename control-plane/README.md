# DentDesk control plane

Private service for platform metadata and encrypted integration envelopes. It does not store patient data, transcripts, phone numbers, or appointment records.

## Runtime bindings

- D1 binding `DB` -> `dentdesk-control-plane`
- Worker secret `SERVICE_TOKEN` -> high-entropy token shared only with the server-side Vercel backend

All `/v1/*` routes require the service token. Browser clients must never call this Worker or receive the token. The `/health` route exposes only process health.

## Deploy

From this directory with Wrangler:
```sh
npx wrangler d1 migrations apply dentdesk-control-plane --remote
npx wrangler secret put SERVICE_TOKEN
npx wrangler deploy
```

The migration is in `migrations/0001_initial.sql`. It has been applied to the D1 currently used by the protected Vercel preview. Before production cutover, provision a separate production D1 database and Worker, configure separate service/encryption/JWT secrets, apply the migration there, and update the production Vercel environment. Do not share preview D1 data or secrets with production.

## API

- `GET /health`
- `GET /v1/tenants`
- `GET /v1/tenants/:id`
- `PUT /v1/tenants/:id`
- `GET /v1/tenants/:tenantId/memberships/:userId`
- `GET|PUT|DELETE /v1/tenants/:id/integrations/:provider`

Integration PUT accepts only an AES-GCM envelope; the Worker never receives plaintext provider credentials. Responses are private/no-store. The Worker uses a high-entropy bearer token and constant-time comparison. Add rate limiting at the edge before enabling public production traffic. Current passcode authentication still provides one platform administrator; membership management and invitations remain future work.
