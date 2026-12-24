-- Platform registry metadata for the shared Vercel voice runtime.
-- Firms do not create or own separate application/agent deployments.

alter table public.companies
  add column if not exists integration_status jsonb not null default '{}'::jsonb;

comment on column public.companies.integration_status is
  'Presence-only integration status metadata; provider secrets remain encrypted in tenant_integrations.';
