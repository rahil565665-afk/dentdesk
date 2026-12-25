-- Run this after 0001_dentdesk_operational_schema.sql in EACH clinic's own Supabase project.
-- This clinic database holds only this clinic's settings, encrypted integration keys,
-- call metadata and consultation metadata. There is no platform-wide Supabase database.
-- Supabase's Management API migration runner owns the transaction.
-- Keep transaction-control statements out of this migration.
CREATE TABLE IF NOT EXISTS public.dentdesk_firm (
  id uuid PRIMARY KEY,
  slug text NOT NULL UNIQUE,
  name text NOT NULL,
  business_type text NOT NULL DEFAULT 'law_firm',
  is_active boolean NOT NULL DEFAULT true,
  timezone text NOT NULL DEFAULT 'America/New_York',
  receptionist_config jsonb NOT NULL DEFAULT '{}'::jsonb,
  integration_status jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT dentdesk_firm_slug_format CHECK (slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'),
  CONSTRAINT dentdesk_firm_name_length CHECK (char_length(name) BETWEEN 1 AND 160)
);

CREATE TABLE IF NOT EXISTS public.dentdesk_tenant_integrations (
  provider text PRIMARY KEY,
  status text NOT NULL CHECK (status IN ('connected', 'disconnected')),
  ciphertext text NOT NULL,
  nonce text NOT NULL,
  auth_tag text NOT NULL,
  key_version integer NOT NULL DEFAULT 1 CHECK (key_version >= 1),
  last_verified_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT dentdesk_tenant_integrations_provider_check CHECK (provider ~ '^[a-z][a-z0-9_-]{0,63}$')
);

CREATE TABLE IF NOT EXISTS public.dentdesk_audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS dentdesk_audit_events_created_idx
  ON public.dentdesk_audit_events (created_at DESC);

ALTER TABLE public.dentdesk_firm ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.dentdesk_tenant_integrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.dentdesk_audit_events ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.dentdesk_firm, public.dentdesk_tenant_integrations, public.dentdesk_audit_events FROM anon, authenticated;
GRANT ALL ON public.dentdesk_firm, public.dentdesk_tenant_integrations, public.dentdesk_audit_events TO service_role;
GRANT USAGE ON SCHEMA public TO service_role;

INSERT INTO public.dentdesk_schema_version(version) VALUES (2)
ON CONFLICT (version) DO NOTHING;
