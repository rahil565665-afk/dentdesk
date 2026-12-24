-- Platform-owned metadata and encrypted tenant provider credentials.
-- Apply after 202610260001_initial_schema.sql and 202610270002_render_agents.sql.
-- This database stores firm metadata and encrypted integration envelopes only.
-- Call logs, transcripts, appointments and other operational records remain in
-- each firm's separate Supabase project.

create table if not exists public.tenant_integrations (
  tenant_id uuid not null references public.companies(id) on delete cascade,
  provider text not null,
  status text not null default 'disconnected'
    check (status in ('connected', 'disconnected', 'error')),
  ciphertext text,
  nonce text,
  auth_tag text,
  key_version integer not null default 1 check (key_version >= 1),
  masked_project_ref text,
  schema_version integer,
  last_verified_at timestamptz,
  updated_at timestamptz not null default now(),
  primary key (tenant_id, provider),
  constraint tenant_integrations_envelope_check check (
    status <> 'connected'
    or (
      ciphertext is not null
      and nonce is not null
      and auth_tag is not null
    )
  )
);

create index if not exists tenant_integrations_status_provider_idx
  on public.tenant_integrations (status, provider);

create table if not exists public.platform_audit_events (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid references public.companies(id) on delete set null,
  actor_id uuid,
  event_type text not null,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists platform_audit_events_tenant_created_idx
  on public.platform_audit_events (tenant_id, created_at desc);

alter table public.tenant_integrations enable row level security;
alter table public.platform_audit_events enable row level security;

revoke all on table public.tenant_integrations, public.platform_audit_events
  from anon, authenticated;
grant all on table public.tenant_integrations, public.platform_audit_events
  to service_role;

comment on table public.tenant_integrations is
  'AES-256-GCM encrypted integration credentials; plaintext provider keys must never be stored here.';
comment on column public.tenant_integrations.ciphertext is
  'Base64url ciphertext only. The dashboard backend holds the encryption key.';
comment on table public.platform_audit_events is
  'Redacted non-clinical audit events; never store tokens, credentials, call transcripts or client matter narratives.';


-- Merge one provider's status atomically so concurrent Gemini/Cartesia/Cal.com
-- updates cannot overwrite each other's JSONB status entries.
create or replace function public.merge_company_integration_status(
  p_tenant_id uuid,
  p_provider text,
  p_status jsonb
)
returns boolean
language plpgsql
set search_path = public
as $$
begin
  if p_provider not in ('gemini', 'cartesia', 'calcom', 'twilio', 'supabase') then
    raise exception 'Unsupported integration provider';
  end if;

  update public.companies
  set integration_status =
        coalesce(integration_status, '{}'::jsonb) ||
        jsonb_build_object(p_provider, p_status),
      updated_at = now()
  where id = p_tenant_id;

  return found;
end;
$$;

revoke all on function public.merge_company_integration_status(uuid, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.merge_company_integration_status(uuid, text, jsonb)
  to service_role;
