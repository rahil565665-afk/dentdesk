/** Canonical SQL payloads used by automated first-time firm provisioning. */
export const TENANT_MIGRATIONS = [
  {
    name: '202612250001_dentdesk_operational_schema',
    sql: "-- Run this migration in each law firm's own Supabase SQL Editor.\n-- Prospective-client contact, call and consultation metadata remains within this firm's project. Avoid storing confidential matter narratives here.\nCREATE EXTENSION IF NOT EXISTS pgcrypto;\n\nCREATE TABLE IF NOT EXISTS public.dentdesk_schema_version (\n  version integer PRIMARY KEY,\n  installed_at timestamptz NOT NULL DEFAULT now()\n);\nINSERT INTO public.dentdesk_schema_version(version) VALUES (1)\nON CONFLICT (version) DO NOTHING;\n\nCREATE TABLE IF NOT EXISTS public.call_logs (\n  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),\n  tenant_id uuid NOT NULL,\n  user_id uuid,\n  transport text NOT NULL CHECK (transport IN ('browser','twilio')),\n  status text NOT NULL DEFAULT 'in_progress',\n  started_at timestamptz NOT NULL DEFAULT now(),\n  ended_at timestamptz,\n  caller_name text,\n  caller_phone text,\n  transfer_requested boolean NOT NULL DEFAULT false,\n  transfer_reason text,\n  created_at timestamptz NOT NULL DEFAULT now()\n);\nCREATE INDEX IF NOT EXISTS call_logs_tenant_started_idx ON public.call_logs(tenant_id, started_at DESC);\n\nCREATE TABLE IF NOT EXISTS public.conversation_messages (\n  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),\n  tenant_id uuid NOT NULL,\n  call_id uuid NOT NULL REFERENCES public.call_logs(id) ON DELETE CASCADE,\n  role text NOT NULL CHECK (role IN ('user','assistant','tool','system')),\n  content text NOT NULL,\n  created_at timestamptz NOT NULL DEFAULT now()\n);\nCREATE INDEX IF NOT EXISTS conversation_messages_call_idx ON public.conversation_messages(tenant_id, call_id, created_at);\n\nCREATE TABLE IF NOT EXISTS public.receptionist_appointments (\n  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),\n  tenant_id uuid NOT NULL,\n  cal_booking_uid text NOT NULL,\n  status text NOT NULL,\n  starts_at timestamptz NOT NULL,\n  ends_at timestamptz,\n  appointment_type text NOT NULL,\n  attendee_name text NOT NULL,\n  attendee_email text,\n  attendee_phone text,\n  last_call_id uuid REFERENCES public.call_logs(id) ON DELETE SET NULL,\n  created_at timestamptz NOT NULL DEFAULT now(),\n  updated_at timestamptz NOT NULL DEFAULT now(),\n  UNIQUE (tenant_id, cal_booking_uid)\n);\nCREATE INDEX IF NOT EXISTS receptionist_appointments_tenant_start_idx ON public.receptionist_appointments(tenant_id, starts_at DESC);\n\nALTER TABLE public.call_logs ENABLE ROW LEVEL SECURITY;\nALTER TABLE public.conversation_messages ENABLE ROW LEVEL SECURITY;\nALTER TABLE public.receptionist_appointments ENABLE ROW LEVEL SECURITY;\nALTER TABLE public.dentdesk_schema_version ENABLE ROW LEVEL SECURITY;\n\n-- The elevated server key bypasses RLS. No anon/authenticated policy is added:\n-- the browser must never access prospective-client data directly.\nREVOKE ALL ON public.call_logs, public.conversation_messages, public.receptionist_appointments, public.dentdesk_schema_version FROM anon, authenticated;\nGRANT ALL ON public.call_logs, public.conversation_messages, public.receptionist_appointments, public.dentdesk_schema_version TO service_role;\n",
  },
  {
    name: '202612250002_dentdesk_workspace_and_integrations',
    sql: "-- Run this after 0001_dentdesk_operational_schema.sql in EACH clinic's own Supabase project.\n-- This clinic database holds only this clinic's settings, encrypted integration keys,\n-- call metadata and consultation metadata. There is no platform-wide Supabase database.\n-- Supabase's Management API migration runner owns the transaction.\n-- Keep transaction-control statements out of this migration.\nCREATE TABLE IF NOT EXISTS public.dentdesk_firm (\n  id uuid PRIMARY KEY,\n  slug text NOT NULL UNIQUE,\n  name text NOT NULL,\n  business_type text NOT NULL DEFAULT 'law_firm',\n  is_active boolean NOT NULL DEFAULT true,\n  timezone text NOT NULL DEFAULT 'America/New_York',\n  receptionist_config jsonb NOT NULL DEFAULT '{}'::jsonb,\n  integration_status jsonb NOT NULL DEFAULT '{}'::jsonb,\n  created_at timestamptz NOT NULL DEFAULT now(),\n  updated_at timestamptz NOT NULL DEFAULT now(),\n  CONSTRAINT dentdesk_firm_slug_format CHECK (slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'),\n  CONSTRAINT dentdesk_firm_name_length CHECK (char_length(name) BETWEEN 1 AND 160)\n);\n\nCREATE TABLE IF NOT EXISTS public.dentdesk_tenant_integrations (\n  provider text PRIMARY KEY,\n  status text NOT NULL CHECK (status IN ('connected', 'disconnected')),\n  ciphertext text NOT NULL,\n  nonce text NOT NULL,\n  auth_tag text NOT NULL,\n  key_version integer NOT NULL DEFAULT 1 CHECK (key_version >= 1),\n  last_verified_at timestamptz,\n  updated_at timestamptz NOT NULL DEFAULT now(),\n  CONSTRAINT dentdesk_tenant_integrations_provider_check CHECK (provider ~ '^[a-z][a-z0-9_-]{0,63}$')\n);\n\nCREATE TABLE IF NOT EXISTS public.dentdesk_audit_events (\n  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),\n  event_type text NOT NULL,\n  details jsonb NOT NULL DEFAULT '{}'::jsonb,\n  created_at timestamptz NOT NULL DEFAULT now()\n);\nCREATE INDEX IF NOT EXISTS dentdesk_audit_events_created_idx\n  ON public.dentdesk_audit_events (created_at DESC);\n\nALTER TABLE public.dentdesk_firm ENABLE ROW LEVEL SECURITY;\nALTER TABLE public.dentdesk_tenant_integrations ENABLE ROW LEVEL SECURITY;\nALTER TABLE public.dentdesk_audit_events ENABLE ROW LEVEL SECURITY;\n\nREVOKE ALL ON public.dentdesk_firm, public.dentdesk_tenant_integrations, public.dentdesk_audit_events FROM anon, authenticated;\nGRANT ALL ON public.dentdesk_firm, public.dentdesk_tenant_integrations, public.dentdesk_audit_events TO service_role;\nGRANT USAGE ON SCHEMA public TO service_role;\n\nINSERT INTO public.dentdesk_schema_version(version) VALUES (2)\nON CONFLICT (version) DO NOTHING;\n",
  },
  {
    name: '202612250003_dentdesk_tenant_foreign_key_compatibility',
    sql: `-- Remove stale tenant_id foreign keys from pre-CounselDesk operational tables.
-- Each firm has an independent database; tenant_id is a scoped identifier in that
-- database, not a foreign key to a legacy platform table or the current firm row.
-- Keep call_id and last_call_id references intact.
DO $migration$
DECLARE
  legacy_constraint record;
BEGIN
  FOR legacy_constraint IN
    SELECT table_class.relname AS table_name, constraint_row.conname AS constraint_name
    FROM pg_constraint AS constraint_row
    JOIN pg_class AS table_class ON table_class.oid = constraint_row.conrelid
    JOIN pg_namespace AS table_schema ON table_schema.oid = table_class.relnamespace
    JOIN pg_attribute AS table_column
      ON table_column.attrelid = table_class.oid
     AND table_column.attnum = ANY(constraint_row.conkey)
    WHERE constraint_row.contype = 'f'
      AND cardinality(constraint_row.conkey) = 1
      AND cardinality(constraint_row.confkey) = 1
      AND table_schema.nspname = 'public'
      AND table_class.relname IN ('call_logs', 'conversation_messages', 'receptionist_appointments')
      AND table_column.attname = 'tenant_id'
  LOOP
    EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT %I', legacy_constraint.table_name, legacy_constraint.constraint_name);
  END LOOP;
END
$migration$;

INSERT INTO public.dentdesk_schema_version(version) VALUES (3)
ON CONFLICT (version) DO NOTHING;
`,
  },
] as const;
