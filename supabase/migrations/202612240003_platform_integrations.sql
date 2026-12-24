-- Platform control-plane tables in the central Supabase project.
-- Apply after 202610260001_initial_schema.sql and 202610270002_company_integrations.sql.
-- Tenant operational records remain in each firm's own Supabase project.

create table if not exists public.tenant_integrations (
  tenant_id uuid not null references public.companies(id) on delete cascade,
  provider text not null,
  status text not null default 'disconnected'
    check (status in ('connected', 'disconnected', 'error')),
  ciphertext text,
  nonce text,
  auth_tag text,
  key_version integer not null default 1 check (key_version > 0),
  masked_project_ref text,
  schema_version integer,
  last_verified_at timestamptz,
  updated_at timestamptz not null default now(),
  primary key (tenant_id, provider),
  constraint tenant_integrations_provider_check check (provider ~ '^[a-z][a-z0-9_-]{0,63}$'),
  constraint tenant_integrations_connected_envelope_check check (
    status <> 'connected'
    or (
      provider <> 'supabase'
      or (
        ciphertext is not null
        and nonce is not null
        and auth_tag is not null
        and masked_project_ref is not null
        and schema_version is not null
      )
    )
  )
);

create index if not exists tenant_integrations_status_idx
  on public.tenant_integrations (status, provider);

create table if not exists public.platform_audit_events (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid references public.companies(id) on delete set null,
  actor_id uuid references public.app_users(id) on delete set null,
  event_type text not null check (char_length(event_type) between 1 and 120),
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists platform_audit_events_tenant_created_idx
  on public.platform_audit_events (tenant_id, created_at desc);

alter table public.tenant_integrations enable row level security;
alter table public.platform_audit_events enable row level security;

revoke all on table public.tenant_integrations, public.platform_audit_events from anon, authenticated;
grant all on table public.tenant_integrations, public.platform_audit_events to service_role;

grant usage on schema public to service_role;

comment on table public.tenant_integrations is
  'Server-only encrypted envelopes for each firm’s external Supabase connection. Never store plaintext keys.';
comment on table public.platform_audit_events is
  'Redacted platform administrative events; never include provider secrets, credentials, tokens or caller matter details.';
comment on column public.tenant_integrations.ciphertext is
  'AES-256-GCM ciphertext encrypted with TENANT_CREDENTIAL_ENCRYPTION_KEY.';
