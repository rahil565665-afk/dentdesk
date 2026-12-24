import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createServerSupabaseClient } from './supabase-server-client.js';
import { HttpError } from '../http.js';

type PlatformCompany = {
  id: string;
  slug: string;
  name: string;
  business_type: string;
  timezone: string;
  is_active: boolean;
  receptionist_config: Record<string, unknown>;
  integration_status?: Record<string, unknown>;
  render_service_id?: string | null;
  render_service_url?: string | null;
  render_deployment_status?: string | null;
  render_last_deploy_id?: string | null;
  render_last_deploy_at?: string | null;
  created_at?: string;
};

let cachedClient: { fingerprint: string; client: SupabaseClient } | undefined;

function platformSettings(): { url: string; secretKey: string } {
  const rawUrl = process.env.PLATFORM_SUPABASE_URL?.trim() ?? '';
  const secretKey = process.env.PLATFORM_SUPABASE_SECRET_KEY?.trim() ?? '';
  if (!rawUrl || !secretKey) {
    throw new HttpError(503, 'The platform database is not configured. Set PLATFORM_SUPABASE_URL and PLATFORM_SUPABASE_SECRET_KEY in the dashboard environment.');
  }

  let parsed: URL;
  try { parsed = new URL(rawUrl); } catch {
    throw new HttpError(503, 'PLATFORM_SUPABASE_URL is not a valid URL.');
  }
  if (
    parsed.protocol !== 'https:' ||
    !/^[a-z0-9]{20}\.supabase\.co$/i.test(parsed.hostname) ||
    parsed.port ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== '/' ||
    parsed.search ||
    parsed.hash
  ) {
    throw new HttpError(503, 'PLATFORM_SUPABASE_URL must be the HTTPS URL of a Supabase project, without a path or query string.');
  }
  if (secretKey.length < 20 || secretKey.length > 4096 || /[\r\n]/.test(secretKey)) {
    throw new HttpError(503, 'PLATFORM_SUPABASE_SECRET_KEY is missing or invalid. Use a backend-only Supabase secret key or legacy service_role key.');
  }
  return { url: parsed.origin, secretKey };
}

export function getPlatformSupabase(): SupabaseClient {
  const { url, secretKey } = platformSettings();
  const fingerprint = createHash('sha256').update(url).update('\0').update(secretKey).digest('hex');
  if (!cachedClient || cachedClient.fingerprint !== fingerprint) {
    cachedClient = {
      fingerprint,
      client: createServerSupabaseClient(url, secretKey, {
        'X-Client-Info': 'counseldesk-platform-server',
      }),
    };
  }
  return cachedClient.client;
}

function databaseFailure(operation: string, error: { code?: string; message?: string }): HttpError {
  const code = typeof error.code === 'string' ? error.code : 'unknown';
  // Do not return provider error text to the browser; it can contain schema and
  // implementation details. Keep only a stable operation label and SQLSTATE.
  console.error('[platform-database] operation failed', { operation, code });
  return new HttpError(503, `The platform database could not ${operation} (database error ${code}). Check the platform Supabase project and apply the current platform migrations.`);
}

export async function listPlatformCompanies(): Promise<Record<string, unknown>[]> {
  const { data, error } = await getPlatformSupabase()
    .from('companies')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(500);
  if (error) throw databaseFailure('load law-firm workspaces', error);
  return (data ?? []) as Record<string, unknown>[];
}

export async function getPlatformCompany(tenantId: string): Promise<Record<string, unknown>> {
  const { data, error } = await getPlatformSupabase()
    .from('companies')
    .select('*')
    .eq('id', tenantId)
    .maybeSingle();
  if (error) throw databaseFailure('load this firm workspace', error);
  if (!data) throw new HttpError(404, 'Firm workspace not found.');
  return data as Record<string, unknown>;
}

export async function getPlatformCompanyBySlug(slug: string): Promise<Record<string, unknown> | null> {
  const { data, error } = await getPlatformSupabase()
    .from('companies')
    .select('*')
    .eq('slug', slug)
    .maybeSingle();
  if (error) throw databaseFailure('look up this firm workspace', error);
  return data as Record<string, unknown> | null;
}

export async function getPlatformMembership(tenantId: string, userId: string): Promise<{ role: string } | null> {
  const { data, error } = await getPlatformSupabase()
    .from('tenant_memberships')
    .select('role')
    .eq('tenant_id', tenantId)
    .eq('user_id', userId)
    .maybeSingle();
  if (error) throw databaseFailure('check firm membership', error);
  return data as { role: string } | null;
}

export type PlatformCompanyPatch = Partial<Pick<PlatformCompany,
  'name' | 'business_type' | 'timezone' | 'is_active' | 'receptionist_config' |
  'integration_status' | 'render_service_id' | 'render_service_url' |
  'render_deployment_status' | 'render_last_deploy_id' | 'render_last_deploy_at'
>>;

export async function updatePlatformCompany(
  tenantId: string,
  changes: PlatformCompanyPatch,
): Promise<void> {
  const payload = {
    ...changes,
    updated_at: new Date().toISOString(),
  };
  const { data, error } = await getPlatformSupabase()
    .from('companies')
    .update(payload)
    .eq('id', tenantId)
    .select('id')
    .maybeSingle();
  if (error) throw databaseFailure('update firm workspace settings', error);
  if (!data) throw new HttpError(404, 'Firm workspace not found.');
}

export async function savePlatformCompany(company: PlatformCompany): Promise<void> {
  const payload = {
    id: company.id,
    slug: company.slug,
    name: company.name,
    business_type: company.business_type,
    timezone: company.timezone,
    is_active: company.is_active !== false,
    receptionist_config: company.receptionist_config ?? {},
    integration_status: company.integration_status ?? {},
    render_service_id: company.render_service_id ?? null,
    render_service_url: company.render_service_url ?? null,
    render_deployment_status: company.render_deployment_status ?? 'not_created',
    render_last_deploy_id: company.render_last_deploy_id ?? null,
    render_last_deploy_at: company.render_last_deploy_at ?? null,
    ...(company.created_at ? { created_at: company.created_at } : {}),
    updated_at: new Date().toISOString(),
  };
  const { error } = await getPlatformSupabase()
    .from('companies')
    .upsert(payload, { onConflict: 'id' });
  if (error) throw databaseFailure('save firm workspace settings', error);
}

export async function mergePlatformIntegrationStatus(
  tenantId: string,
  provider: string,
  status: object,
): Promise<void> {
  const { data, error } = await getPlatformSupabase().rpc('merge_company_integration_status', {
    p_tenant_id: tenantId,
    p_provider: provider,
    p_status: status,
  });
  if (error) throw databaseFailure('update provider integration status', error);
  if (data !== true) throw new HttpError(404, 'Firm workspace not found.');
}

export async function writePlatformAuditEvent(
  tenantId: string,
  eventType: string,
  details: Record<string, unknown> = {},
): Promise<void> {
  const { error } = await getPlatformSupabase()
    .from('platform_audit_events')
    .insert({ tenant_id: tenantId, event_type: eventType, details });
  if (error) {
    // Audit failures must be visible to operators but must not turn a completed
    // credential rotation into an apparent failure that gets repeated.
    console.error('[platform-database] audit event could not be stored', {
      eventType,
      code: typeof error.code === 'string' ? error.code : 'unknown',
    });
  }
}

export async function checkPlatformDatabase(): Promise<void> {
  const db = getPlatformSupabase();
  const checks = await Promise.all([
    db.from('companies').select('id', { head: true }).limit(1),
    db.from('app_users').select('id', { head: true }).limit(1),
    db.from('tenant_memberships').select('tenant_id', { head: true }).limit(1),
    db.from('tenant_integrations').select('tenant_id', { head: true }).limit(1),
    db.from('platform_audit_events').select('id', { head: true }).limit(1),
  ]);
  const failedTableIndex = checks.findIndex((result) => result.error);
  if (failedTableIndex >= 0) {
    const tables = ['companies', 'app_users', 'tenant_memberships', 'tenant_integrations', 'platform_audit_events'];
    const result = checks[failedTableIndex]!;
    throw databaseFailure(`verify platform table ${tables[failedTableIndex]}`, result.error!);
  }

  // A no-row update probes that the atomic status-merge RPC was installed and
  // executable by the backend key without changing any company record.
  const { error: rpcError } = await db.rpc('merge_company_integration_status', {
    p_tenant_id: '00000000-0000-0000-0000-000000000000',
    p_provider: 'gemini',
    p_status: {},
  });
  if (rpcError) throw databaseFailure('verify platform integration-status function', rpcError);
}

export function resetPlatformSupabaseForTests(): void {
  cachedClient = undefined;
}
