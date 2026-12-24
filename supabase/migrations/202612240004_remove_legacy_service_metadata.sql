-- Remove obsolete per-firm voice-service deployment metadata.
-- All firms now use the shared Python/Pipecat runtime in the Vercel project.
drop index if exists public.companies_render_service_id_unique;
drop index if exists public.companies_render_status_idx;
alter table public.companies
  drop constraint if exists companies_render_deployment_status_check,
  drop column if exists render_service_id,
  drop column if exists render_service_url,
  drop column if exists render_deployment_status,
  drop column if exists render_last_deploy_id,
  drop column if exists render_last_deploy_at;
