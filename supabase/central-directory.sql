-- Run once in the central Supabase project's SQL editor as postgres.
-- Does not modify any existing firm tables.
begin;
create table if not exists public.counseldesk_directory (
  id uuid primary key,
  connection text,
  snapshot text,
  disconnected boolean not null default false
);
alter table public.counseldesk_directory enable row level security;
revoke all on table public.counseldesk_directory from public, anon, authenticated;
grant select, insert, update, delete on table public.counseldesk_directory to service_role;
commit;
