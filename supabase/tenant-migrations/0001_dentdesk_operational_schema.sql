-- Run this migration in each law firm's own Supabase SQL Editor.
-- Prospective-client contact, call and consultation metadata remains within this firm's project. Avoid storing confidential matter narratives here.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS public.dentdesk_schema_version (
  version integer PRIMARY KEY,
  installed_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.dentdesk_schema_version(version) VALUES (1)
ON CONFLICT (version) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.call_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  user_id uuid,
  transport text NOT NULL CHECK (transport IN ('browser','twilio')),
  status text NOT NULL DEFAULT 'in_progress',
  started_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  caller_name text,
  caller_phone text,
  transfer_requested boolean NOT NULL DEFAULT false,
  transfer_reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS call_logs_tenant_started_idx ON public.call_logs(tenant_id, started_at DESC);

CREATE TABLE IF NOT EXISTS public.conversation_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  call_id uuid NOT NULL REFERENCES public.call_logs(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('user','assistant','tool','system')),
  content text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS conversation_messages_call_idx ON public.conversation_messages(tenant_id, call_id, created_at);

CREATE TABLE IF NOT EXISTS public.receptionist_appointments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  cal_booking_uid text NOT NULL,
  status text NOT NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz,
  appointment_type text NOT NULL,
  attendee_name text NOT NULL,
  attendee_email text,
  attendee_phone text,
  last_call_id uuid REFERENCES public.call_logs(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, cal_booking_uid)
);
CREATE INDEX IF NOT EXISTS receptionist_appointments_tenant_start_idx ON public.receptionist_appointments(tenant_id, starts_at DESC);

ALTER TABLE public.call_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.conversation_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.receptionist_appointments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.dentdesk_schema_version ENABLE ROW LEVEL SECURITY;

-- The elevated server key bypasses RLS. No anon/authenticated policy is added:
-- the browser must never access prospective-client data directly.
REVOKE ALL ON public.call_logs, public.conversation_messages, public.receptionist_appointments, public.dentdesk_schema_version FROM anon, authenticated;
GRANT ALL ON public.call_logs, public.conversation_messages, public.receptionist_appointments, public.dentdesk_schema_version TO service_role;
