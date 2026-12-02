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

The migration is in `migrations/0001_initial.sql`. Apply it to a staging database first before a production cutover. The checked-in D1 identifier points at the newly provisioned production control-plane database; do not apply application data migrations to it until reviewed.

## API

- `GET /health`
- `GET /v1/tenants`
- `GET /v1/tenants/:id`
- `PUT /v1/tenants/:id`
- `GET|PUT|DELETE /v1/tenants/:id/integrations/:provider`

Integration PUT accepts only an AES-GCM envelope; the Worker never receives plaintext provider credentials. Responses are private/no-store. Add rate limiting at the edge before enabling public production traffic.
