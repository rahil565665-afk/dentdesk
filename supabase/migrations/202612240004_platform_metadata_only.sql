-- Keep the platform Supabase project metadata-only. Operational call and
-- consultation data lives in each firm's independent Supabase project.
-- This migration refuses to drop any non-empty legacy tables.
do $$
declare
  has_rows boolean;
begin
  if to_regclass('public.conversation_messages') is not null then
    execute 'select exists (select 1 from public.conversation_messages limit 1)' into has_rows;
    if has_rows then
      raise exception 'Platform conversation_messages contains data. Export and migrate it before applying the metadata-only migration.';
    end if;
  end if;

  if to_regclass('public.receptionist_appointments') is not null then
    execute 'select exists (select 1 from public.receptionist_appointments limit 1)' into has_rows;
    if has_rows then
      raise exception 'Platform receptionist_appointments contains data. Export and migrate it before applying the metadata-only migration.';
    end if;
  end if;

  if to_regclass('public.call_logs') is not null then
    execute 'select exists (select 1 from public.call_logs limit 1)' into has_rows;
    if has_rows then
      raise exception 'Platform call_logs contains data. Export and migrate it before applying the metadata-only migration.';
    end if;
  end if;
end;
$$;

drop table if exists public.conversation_messages;
drop table if exists public.receptionist_appointments;
drop table if exists public.call_logs;

alter table public.companies
  alter column business_type set default 'law_firm';
