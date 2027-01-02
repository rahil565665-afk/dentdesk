# Historical architecture and release notes — superseded

> **Do not use this file as the current deployment plan.** The checklist and production references below were written during the December 2026 transition and describe an earlier architecture. They are retained only to explain why older branches and documents may refer to a browser-local directory, Cloudflare D1, per-firm Render services, or a design with no central registry.

## Current source of truth

Use these current documents instead:

- [Current shared runtime and tenant-data architecture](docs/shared-vercel-runtime-architecture.md)
- [Developer handoff and repository sweep record](docs/DEVELOPMENT_HANDOFF.md)
- [Current validation checklist](TODO.md)

The current `main` branch uses one Vercel project for the dashboard, Node API, and shared Python/Pipecat voice runtime. Each firm retains an independent Supabase project for operational settings and records. A separate central Supabase project stores the encrypted firm connection registry and minimal encrypted directory snapshots in `counseldesk_directory`.

This supersedes the older assertions in this file that there is no central Supabase registry, that firm connections are browser-local cookies only, that only two tenant migrations exist, or that a new browser must re-enter each firm's database key.

## Historical migration context

Earlier designs used Cloudflare D1 for a directory and per-firm Render voice services. An intermediate design moved platform metadata into a central Supabase project, while another corrective proposal removed the central registry. Those older branches/PRs are not authoritative for the current `main` implementation.

The current code has an explicit central directory implementation in `src/server/integrations/tenant-registry.ts`, configuration checks in `src/server/config.ts`, and schema in `supabase/central-directory.sql`. Firm operational data remains in each firm's own Supabase project. Existing path-scoped encrypted connection cookies are retained only as a compatibility/migration source.

The former production deployment IDs and status snapshots quoted in the earlier version of this document are historical observations only. They must not be used to decide what is live today. Confirm the current Production deployment and environment settings in Vercel before changing DNS, environment variables, database keys, or the Production alias.
