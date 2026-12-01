# DentDesk — Cloudflare frontend, Render backend

DentDesk is a multi-tenant receptionist dashboard with a real-time Python/Pipecat voice agent.

## Architecture

- **Cloudflare Workers Static Assets** serves the React/Vite dashboard.
- **Cloudflare Worker** proxies same-origin `/api/*` requests to the Render dashboard API.
- **Render dashboard service** runs the Express API.
- **Render clinic services** run isolated Python/Pipecat agents, one service per clinic. Each receives its own tenant ID, provider credentials, and tenant-scoped voice signing key.
- **Supabase** stores clinic settings and call/appointment metadata. Provider API keys remain in Render service environments.

The browser obtains a short-lived signed voice token from the dashboard API and connects directly to the clinic's Render agent URL over WebSocket. The agent verifies the token and dashboard origin before starting a session.

## Deploy the Render backend

Connect this repository to Render and create the Blueprint:

[Create Render Blueprint](https://dashboard.render.com/blueprint/new?repo=https://github.com/rahil565665-afk/dentdesk)

The Blueprint creates the dashboard web service. Clinic agent services are provisioned dynamically by the dashboard using the Render API.

Set these protected environment variables on the dashboard service:

- `DASHBOARD_ADMIN_PASSCODE` — 8–128 character workspace passcode.
- `DASHBOARD_SESSION_SECRET` — stable 64-character hexadecimal secret (32 random bytes).
- `SUPABASE_URL` and `SUPABASE_SECRET_KEY` — server-side Supabase credentials.
- `RENDER_API_KEY` — Render API key with permission to create/manage services in the target workspace.
- `RENDER_REPO_URL` — repository URL without `.git`.
- `RENDER_BRANCH` — branch used for per-clinic agents (normally `main`).
- `RENDER_REGION` — one of `singapore`, `oregon`, `ohio`, `virginia`, or `frankfurt`.
- `RENDER_OWNER_ID` — optional when the API key can access exactly one workspace; otherwise set the workspace ID.
- `DEEPGRAM_API_KEY` — shared Deepgram key copied to each isolated clinic agent.
- `APP_PUBLIC_URL` — exact HTTPS Cloudflare frontend origin.

Optional shared defaults: `GEMINI_API_KEY`, `CARTESIA_API_KEY`, `CARTESIA_VOICE_ID`, and Cal.com credentials/event selectors. Individual clinic credentials are entered through the dashboard and stored in that clinic's Render environment. Never commit secret values to GitHub or Wrangler config.

The dashboard Docker image is built from `Dockerfile.dashboard`; each Python agent uses `agent/Dockerfile`. Render health checks use `/api/health` for the dashboard and `/health` for each agent.

## Deploy the Cloudflare frontend

1. Build with `pnpm install --frozen-lockfile && pnpm build`.
2. After the dashboard is live, replace `API_ORIGIN` in `wrangler.jsonc` with its HTTPS `onrender.com` URL.
3. Deploy with `npx wrangler@4.136.0 deploy`.

Cloudflare hosts static assets and a lightweight API reverse proxy only. This architecture does not use Cloudflare Containers or Durable Objects.

## Existing clinics

Existing clinic rows may still contain Cloudflare agent URLs and no Render service IDs. Recreate their agent services from the dashboard admin workflow once Render provisioning is configured. Existing provider keys cannot be recovered from the old runtime; re-enter Gemini and optional Cartesia/Cal.com credentials as required.

## Local development

```bash
pnpm install --frozen-lockfile
pnpm dev
```

The Vite client runs on port 3000 and Express on port 3001. Copy `.env.example` to an untracked `.env` for local configuration.

## Supabase

Apply existing migrations in order:

1. `supabase/migrations/202610260001_initial_schema.sql`
2. `supabase/migrations/202610270002_render_agents.sql`

Review and back up the target project before applying schema changes. Migrations are not applied automatically.

## Privacy

The agent streams audio to configured providers. Raw audio and full transcripts are not written to Supabase. Call and appointment metadata may contain caller details. Use synthetic test data until consent, retention, security, and regulatory requirements have been reviewed. This demo is not a healthcare-compliance certification.
