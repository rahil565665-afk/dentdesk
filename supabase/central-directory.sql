-- Run once in the central Supabase project's SQL editor as postgres.
-- This stores only the shared firm directory and a minimal, non-tenant heartbeat.
-- It does not modify any existing firm's operational database.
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

create table if not exists public.counseldesk_platform_heartbeat (
  id uuid primary key default gen_random_uuid(),
  heartbeat_at timestamptz not null default now(),
  source text not null default 'database-cron'
    check (source in ('vercel-schedule', 'database-cron', 'manual-initialization'))
);
create index if not exists counseldesk_platform_heartbeat_at_idx
  on public.counseldesk_platform_heartbeat (heartbeat_at desc);
alter table public.counseldesk_platform_heartbeat enable row level security;
revoke all on table public.counseldesk_platform_heartbeat from public, anon, authenticated;
grant insert on table public.counseldesk_platform_heartbeat to service_role;

comment on table public.counseldesk_directory is
  'Central encrypted firm directory only. Firm settings, knowledge bases, provider secrets, call records and appointments remain in each firm database.';
comment on column public.counseldesk_directory.connection is
  'Encrypted firm Supabase connection envelope; never plaintext credentials.';
comment on column public.counseldesk_directory.snapshot is
  'Encrypted minimal directory metadata; excludes operational firm and caller data.';
comment on table public.counseldesk_platform_heartbeat is
  'Minimal append-only database activity record used by the central project keepalive; contains no tenant or user data.';

commit;

-- Supabase Cron (pg_cron) runs inside this database, so no application visit
-- or Vercel schedule is required for the heartbeat. Re-running this named
-- cron.schedule call replaces the existing job rather than creating duplicates.
create extension if not exists pg_cron with schema pg_catalog;
grant usage on schema cron to postgres;
grant all privileges on all tables in schema cron to postgres;

insert into public.counseldesk_platform_heartbeat (source)
values ('manual-initialization');

select cron.schedule(
  'counseldesk-central-heartbeat',
  '0 */6 * * *',
  $$insert into public.counseldesk_platform_heartbeat (source)
    values ('database-cron');$$
);
