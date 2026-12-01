# DentDesk — Cloudflare-hosted receptionist console

DentDesk is a multi-tenant receptionist dashboard with a real-time Python/Pipecat voice agent. Cloudflare hosts the application frontend, dashboard API, and isolated voice-agent runtimes. Supabase remains the system of record, and Cal.com remains the optional calendar/booking provider.

## Architecture

- **Workers Static Assets** serves the React + Vite dashboard.
- **DashboardContainer** is one Cloudflare Durable Object-managed Node.js container running the existing Express API.
- **AgentContainer** is a separate Durable Object-managed Python/Pipecat container for each clinic. Each clinic receives its own environment and provider credentials.
- **Supabase** stores users, clinic settings, call metadata, and appointment metadata. Provider API keys are not stored in Supabase.
- **Cal.com** provides live availability, bookings, rescheduling, and cancellation when configured.
- **Deepgram** provides speech recognition; Gemini provides the conversation model and default speech output; Cartesia is optional.

The Cloudflare Worker routes `/api/*` to the shared dashboard container and `/agent/{tenantId}/*` to that clinic's isolated voice container. A clinic's voice container starts on the first health check or voice connection and stops after its inactivity timeout. Audio is streamed over a WebSocket; it is not stored by the application.

## Cloudflare deployment

The repository contains `wrangler.jsonc`, Dockerfiles for both runtimes, and the Worker entry point at `worker/index.ts`.

1. In Cloudflare, create a Worker named **dentdesk** and connect the GitHub repository `rahil565665-afk/dentdesk` through Workers Builds. Authorize the Cloudflare GitHub App to access the repository.
2. Set the production branch to `main`.
3. Set the build command to:

   ```bash
   pnpm install --frozen-lockfile && pnpm build
   ```

4. Set the deploy command to:

   ```bash
   npx wrangler@4.136.0 deploy
   ```

5. Add the required runtime secrets under the Worker’s Settings → Variables and Secrets. Do not commit these values.

### Required Cloudflare Worker secrets

| Secret | Purpose |
|---|---|
| `SUPABASE_URL` | Supabase project URL |
| `SUPABASE_SECRET_KEY` | Server-side Supabase secret key |
| `DASHBOARD_ADMIN_PASSCODE` | Workspace sign-in passcode (minimum 8 characters) |
| `DASHBOARD_SESSION_SECRET` | Stable 32-byte signing secret, preferably 64 hexadecimal characters |
| `DEEPGRAM_API_KEY` | Shared Deepgram key passed to isolated clinic voice containers |

Optional Worker variables/secrets:

- `GEMINI_API_KEY`: shared fallback when a clinic does not supply its own Gemini key.
- `APP_PUBLIC_URL`: exact public HTTPS origin, such as the Worker’s `workers.dev` URL. Leave unset if the Worker hostname is not yet known; trusted-origin checks use forwarded host information.
- `CARTESIA_API_KEY`, `CARTESIA_VOICE_ID`, `CALCOM_API_KEY`: optional shared defaults.

The same `DASHBOARD_SESSION_SECRET` is passed to the dashboard container and used by the Worker to derive each clinic’s tenant-specific voice-token key. Keep it stable across deployments; changing it invalidates existing sessions and agent bridge tokens.

The Worker passes each clinic’s Gemini, Cartesia, and Cal.com credentials to that clinic’s dedicated container. The container stores its runtime configuration in its Durable Object storage and receives it as process environment at startup. Secret values are never returned to the browser or written to the Supabase clinic row. Existing Render environment secrets cannot be exported automatically; for every existing clinic, re-enter its Gemini key and any Cartesia or Cal.com keys in the Integrations page after the Cloudflare Worker secrets are configured. The dashboard reports provider keys as unconfigured until they are present in the new clinic container.

## Container sizing and costs

- The shared dashboard uses the `basic` Cloudflare Container instance type.
- Each clinic voice agent uses `standard-1` (1/2 vCPU, 4 GiB RAM) because Pipecat, the audio transport, and provider SDKs need substantially more headroom than a tiny edge isolate.
- Containers use outbound Internet access for Supabase, Deepgram, Gemini, Cartesia, and Cal.com.
- Container instances stop after a 10-minute inactivity window. A first call after shutdown has a cold start; the browser waits up to 90 seconds for the health endpoint.
- Cloudflare Containers are currently a public-beta product. Usage is billable; review the current Cloudflare Containers pricing and account limits before enabling real clinics.

Each agent process accepts one active browser voice session at a time. Load testing, telephony/PSTN routing, and production healthcare compliance are not implemented by this demo.

## Local development

Install Node.js 22+, pnpm 11.25.0, Python 3.12+, and a Docker-compatible engine.

For the dashboard-only development loop:

```bash
pnpm install --frozen-lockfile
pnpm dev
```

To run the Cloudflare Worker and local Durable Object Containers:

```bash
pnpm dev:cloudflare
```

The Cloudflare local runtime requires Docker to build and run both images. Use Wrangler 4.136.0 or newer for Durable Object-managed Containers.

## Supabase setup

Apply the existing migrations to the intended Supabase project in order:

1. `supabase/migrations/202610260001_initial_schema.sql`
2. `supabase/migrations/202610270002_render_agents.sql`

The second migration adds legacy deployment metadata columns that are retained for backward compatibility; the URL field is now used to hold the Cloudflare per-clinic agent route. The migrations are not automatically applied by the application. Back up and inspect the target project before applying schema changes.

## Voice and booking behavior

- Incoming speech is transcribed by Deepgram Flux.
- Gemini handles conversation; Gemini TTS is the default output. Cartesia streaming TTS is optional.
- Cal.com live availability is required before offering appointment slots when scheduling is enabled. Booking changes require browser approval.
- The application records appointment metadata in Supabase after Cal.com confirms the booking. A Supabase write failure is surfaced separately from calendar success.
- Call logs and appointment metadata are stored; raw audio and full transcripts are not written to Supabase.
- Twilio settings are not connected to a phone transport. No PSTN calls or telephone transfers are implemented.

## Security and privacy

Keep all API keys and passcodes in Cloudflare Worker secrets or the clinic’s isolated runtime configuration. Never put credentials in source control, browser bundles, SQL migrations, build arguments, or logs. Use synthetic test callers; do not test with real patient data. This demo is not a healthcare-compliance certification and requires a separate privacy, consent, retention, and security review before production patient use.
