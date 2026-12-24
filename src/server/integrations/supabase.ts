import type { AppUser, Company } from '../types.js';
import type { ProviderIntegrationStatus } from './provider-status.js';
import { getPlatformSupabase } from './platform-supabase.js';
import { getTenantSupabase } from './tenant-supabase.js';
import { HttpError } from '../http.js';

export interface RenderCompanyFields {
  render_service_id?: string | null;
  render_service_url?: string | null;
  render_deployment_status?: 'not_created' | 'creating' | 'building' | 'live' | 'failed' | 'suspended';
  render_last_deploy_id?: string | null;
  render_last_deploy_at?: string | null;
  integration_status?: Record<string, ProviderIntegrationStatus>;
}

export type ManagedCompany = Company & RenderCompanyFields;

function unwrap<T>(result: { data: T | null; error: { message: string } | null }): T {
  if (result.error) throw new Error(`Database operation failed: ${result.error.message}`);
  if (result.data === null) throw new Error('Database returned no data.');
  return result.data;
}

function platformData<T>(
  result: { data: T | null; error: { message: string; code?: string } | null },
  operation: string,
): T {
  if (result.error) {
    console.error('[platform-db] database operation failed', {
      operation,
      code: result.error.code ?? 'unknown',
    });
    if (result.error.code === '23505') {
      throw new HttpError(409, 'A firm with this slug already exists in the platform database.');
    }
    throw new HttpError(
      503,
      `The platform database could not ${operation}. Verify the platform Supabase connection and apply all platform migrations.`,
    );
  }
  if (result.data === null) {
    throw new HttpError(503, `The platform database returned no data while trying to ${operation}.`);
  }
  return result.data;
}

function parseJsonRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    } catch {
      return {};
    }
  }
  return {};
}

function mapCompany(row: Record<string, unknown>): ManagedCompany {
  return {
    id: String(row.id ?? ''),
    slug: String(row.slug ?? ''),
    name: String(row.name ?? ''),
    business_type: row.business_type === 'water_leak_repair' ? 'law_firm' : String(row.business_type ?? ''),
    is_active: row.is_active === true || row.is_active === 1,
    timezone: String(row.timezone ?? 'UTC'),
    receptionist_config: parseJsonRecord(row.receptionist_config) as Company['receptionist_config'],
    created_at: typeof row.created_at === 'string' ? row.created_at : undefined,
    integration_status: parseJsonRecord(row.integration_status) as ManagedCompany['integration_status'],
    render_service_id: typeof row.render_service_id === 'string' ? row.render_service_id : null,
    render_service_url: typeof row.render_service_url === 'string' ? row.render_service_url : null,
    render_deployment_status: (typeof row.render_deployment_status === 'string' ? row.render_deployment_status : 'not_created') as ManagedCompany['render_deployment_status'],
    render_last_deploy_id: typeof row.render_last_deploy_id === 'string' ? row.render_last_deploy_id : null,
    render_last_deploy_at: typeof row.render_last_deploy_at === 'string' ? row.render_last_deploy_at : null,
  };
}

export async function getMembership(tenantId: string, userId: string): Promise<{ role: string } | null> {
  const result = await getPlatformSupabase()
    .from('tenant_memberships')
    .select('role')
    .eq('tenant_id', tenantId)
    .eq('user_id', userId)
    .maybeSingle();
  if (result.error) {
    console.error('[platform-db] membership lookup failed', { code: result.error.code ?? 'unknown' });
    throw new HttpError(503, 'Could not verify firm membership in the platform database.');
  }
  return result.data ? { role: String(result.data.role) } : null;
}

export async function listCompanies(user: AppUser): Promise<ManagedCompany[]> {
  const db = getPlatformSupabase();
  if (user.is_platform_admin) {
    const result = await db.from('companies').select('*').order('created_at', { ascending: false }).limit(500);
    const rows = platformData(result, 'list law-firm workspaces');
    return (rows as Record<string, unknown>[]).map(mapCompany);
  }

  const membershipResult = await db.from('tenant_memberships').select('tenant_id').eq('user_id', user.id).limit(500);
  const memberships = platformData(membershipResult, 'load firm memberships') as Array<{ tenant_id: string }>;
  const tenantIds = memberships.map((membership) => membership.tenant_id).filter((id): id is string => typeof id === 'string' && id.length > 0);
  if (!tenantIds.length) return [];
  const companyResult = await db.from('companies').select('*').in('id', tenantIds).order('created_at', { ascending: false }).limit(500);
  const rows = platformData(companyResult, 'list your firm workspaces');
  return (rows as Record<string, unknown>[]).map(mapCompany);
}

export async function getCompany(tenantId: string): Promise<ManagedCompany> {
  const result = await getPlatformSupabase().from('companies').select('*').eq('id', tenantId).maybeSingle();
  if (result.error) {
    console.error('[platform-db] firm lookup failed', { code: result.error.code ?? 'unknown' });
    throw new HttpError(503, 'Could not load this firm from the platform database.');
  }
  if (!result.data) throw new HttpError(404, 'Firm workspace not found.');
  return mapCompany(result.data as Record<string, unknown>);
}

export async function getCompanyBySlug(slug: string): Promise<ManagedCompany | null> {
  const result = await getPlatformSupabase().from('companies').select('*').eq('slug', slug).maybeSingle();
  if (result.error) {
    console.error('[platform-db] firm slug lookup failed', { code: result.error.code ?? 'unknown' });
    throw new HttpError(503, 'Could not look up the firm in the platform database.');
  }
  return result.data ? mapCompany(result.data as Record<string, unknown>) : null;
}

export async function createCompany(input: {
  slug: string;
  name: string;
  businessType: string;
  timezone: string;
  receptionistConfig: Record<string, unknown>;
}): Promise<ManagedCompany> {
  const result = await getPlatformSupabase().from('companies').insert({
    slug: input.slug,
    name: input.name,
    business_type: input.businessType,
    timezone: input.timezone,
    is_active: true,
    receptionist_config: input.receptionistConfig,
    integration_status: {},
    render_deployment_status: 'not_created',
  }).select('*').single();
  return mapCompany(platformData(result, 'create the firm workspace') as Record<string, unknown>);
}

export async function updateCompany(tenantId: string, changes: Partial<Pick<ManagedCompany,
  'name' | 'business_type' | 'timezone' | 'is_active' | 'receptionist_config' | 'render_service_id' | 'render_service_url' | 'render_deployment_status' | 'render_last_deploy_id' | 'render_last_deploy_at' | 'integration_status'>>): Promise<ManagedCompany> {
  const current = await getCompany(tenantId);
  const incomingConfig = changes.receptionist_config;
  const mergedConfig = incomingConfig
    ? {
        ...current.receptionist_config,
        ...incomingConfig,
        ...(changes.name ? { firm_name: changes.name, clinic_name: changes.name } : {}),
        cartesia: {
          ...(typeof current.receptionist_config.cartesia === 'object' && current.receptionist_config.cartesia ? current.receptionist_config.cartesia : {}),
          ...(typeof incomingConfig.cartesia === 'object' && incomingConfig.cartesia ? incomingConfig.cartesia : {}),
        },
        calcom: {
          ...(typeof current.receptionist_config.calcom === 'object' && current.receptionist_config.calcom ? current.receptionist_config.calcom : {}),
          ...(typeof incomingConfig.calcom === 'object' && incomingConfig.calcom ? incomingConfig.calcom : {}),
        },
      }
    : changes.name
      ? { ...current.receptionist_config, firm_name: changes.name, clinic_name: changes.name }
      : current.receptionist_config;

  const payload: Record<string, unknown> = { updated_at: new Date().toISOString() };
  for (const key of [
    'name', 'business_type', 'timezone', 'is_active',
    'render_service_id', 'render_service_url', 'render_deployment_status',
    'render_last_deploy_id', 'render_last_deploy_at', 'integration_status',
  ] as const) {
    if (changes[key] !== undefined) payload[key] = changes[key];
  }
  payload.receptionist_config = mergedConfig;

  const result = await getPlatformSupabase()
    .from('companies')
    .update(payload)
    .eq('id', tenantId)
    .select('*')
    .single();
  return mapCompany(platformData(result, 'update the firm workspace') as Record<string, unknown>);
}

export async function updateIntegrationStatus(tenantId: string, provider: string, status: ProviderIntegrationStatus): Promise<ManagedCompany> {
  const company = await getCompany(tenantId);
  const integration_status = { ...(company.integration_status ?? {}), [provider]: status };
  return updateCompany(tenantId, { integration_status });
}

export async function updateDeployment(tenantId: string, fields: Partial<Pick<ManagedCompany,
  'render_service_id' | 'render_service_url' | 'render_deployment_status' | 'render_last_deploy_id' | 'render_last_deploy_at'>>): Promise<ManagedCompany> {
  return updateCompany(tenantId, fields);
}

export async function createCallLog(tenantId: string, userId: string | null, transport: 'browser' | 'twilio'): Promise<string> {
  const db = await getTenantSupabase(tenantId);
  const row = unwrap(await db.from('call_logs').insert({ tenant_id: tenantId, user_id: userId, transport }).select('id').single()) as { id: string };
  return row.id;
}

export async function markTransferRequest(tenantId: string, callId: string, reason: string): Promise<void> {
  const db = await getTenantSupabase(tenantId);
  const result = await db.from('call_logs').update({ status: 'transfer_requested', transfer_requested: true, transfer_reason: reason }).eq('tenant_id', tenantId).eq('id', callId);
  if (result.error) throw new Error(`Could not record call handoff: ${result.error.message}`);
}

export async function endCallLog(tenantId: string, callId: string, status: 'completed' | 'error' | 'transfer_requested', reason?: string): Promise<void> {
  const db = await getTenantSupabase(tenantId);
  const result = await db.from('call_logs').update({ status, ended_at: new Date().toISOString(), ...(status === 'transfer_requested' ? { transfer_requested: true, transfer_reason: reason ?? null } : {}) }).eq('tenant_id', tenantId).eq('id', callId);
  if (result.error) throw new Error(`Could not close call log: ${result.error.message}`);
}

export async function updateAgentCallLog(tenantId: string, callId: string, fields: Record<string, unknown>): Promise<void> {
  const db = await getTenantSupabase(tenantId);
  const result = await db.from('call_logs').update(fields).eq('tenant_id', tenantId).eq('id', callId).select('id').maybeSingle();
  if (result.error) throw new Error(`Could not update call log: ${result.error.message}`);
  if (!result.data) throw new Error('Call log was not found for this firm.');
}

export async function addMessage(tenantId: string, callId: string, role: string, content: string): Promise<void> {
  if (!content.trim()) return;
  const db = await getTenantSupabase(tenantId);
  const result = await db.from('conversation_messages').insert({ tenant_id: tenantId, call_id: callId, role, content: content.slice(0, 8000) });
  if (result.error) throw new Error(`Could not store conversation transcript: ${result.error.message}`);
}

export async function recordAppointment(input: { tenantId: string; bookingUid: string; status: string; start: string; end?: string; type: string; name: string; email?: string; phone?: string; callId?: string }): Promise<void> {
  const db = await getTenantSupabase(input.tenantId);
  const result = await db.from('receptionist_appointments').upsert({ tenant_id: input.tenantId, cal_booking_uid: input.bookingUid, status: input.status, starts_at: input.start, ends_at: input.end ?? null, appointment_type: input.type, attendee_name: input.name, attendee_email: input.email ?? null, attendee_phone: input.phone ?? null, last_call_id: input.callId ?? null, updated_at: new Date().toISOString() }, { onConflict: 'tenant_id,cal_booking_uid' });
  if (result.error) throw new Error(`Could not store booking record: ${result.error.message}`);
}

export async function updateAppointmentStatus(tenantId: string, bookingUid: string, status: string): Promise<void> {
  const db = await getTenantSupabase(tenantId);
  const result = await db.from('receptionist_appointments').update({ status, updated_at: new Date().toISOString() }).eq('tenant_id', tenantId).eq('cal_booking_uid', bookingUid);
  if (result.error) throw new Error(`Could not update booking record: ${result.error.message}`);
}

export async function recordReschedule(tenantId: string, oldUid: string, newUid: string | undefined, start: string, callId?: string): Promise<void> {
  const db = await getTenantSupabase(tenantId);
  const previous = await db.from('receptionist_appointments').select('*').eq('tenant_id', tenantId).eq('cal_booking_uid', oldUid).maybeSingle();
  if (previous.error) throw new Error(`Could not load prior booking: ${previous.error.message}`);
  if (!previous.data) throw new Error('The prior consultation record was not found.');
  const updated = await db.from('receptionist_appointments').update({ status: 'rescheduled', updated_at: new Date().toISOString() }).eq('tenant_id', tenantId).eq('cal_booking_uid', oldUid);
  if (updated.error) throw new Error(`Could not update prior booking: ${updated.error.message}`);
  if (newUid) {
    const result = await db.from('receptionist_appointments').upsert({
      tenant_id: tenantId, cal_booking_uid: newUid, status: 'accepted', starts_at: start,
      ends_at: null, appointment_type: previous.data.appointment_type, attendee_name: previous.data.attendee_name,
      attendee_email: previous.data.attendee_email, attendee_phone: previous.data.attendee_phone, last_call_id: callId ?? null,
    }, { onConflict: 'tenant_id,cal_booking_uid' });
    if (result.error) throw new Error(`Could not record rescheduled booking: ${result.error.message}`);
  }
}

export async function listRecentCalls(tenantId: string, limit = 20): Promise<unknown[]> {
  const db = await getTenantSupabase(tenantId);
  return unwrap(await db.from('call_logs').select('id,status,transport,started_at,ended_at,caller_name,transfer_requested,transfer_reason').eq('tenant_id', tenantId).order('started_at', { ascending: false }).limit(limit)) as unknown[];
}

export async function getUsageSummary(tenantId: string, since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)): Promise<{ calls: number; appointments: number; escalationCount: number; talkSeconds: number; periodStart: string }> {
  const db = await getTenantSupabase(tenantId);
  const periodStart = since.toISOString();
  const [callCount, appointmentCount, rows] = await Promise.all([
    db.from('call_logs').select('id', { count: 'exact', head: true }).eq('tenant_id', tenantId).gte('started_at', periodStart),
    db.from('receptionist_appointments').select('id', { count: 'exact', head: true }).eq('tenant_id', tenantId).gte('created_at', periodStart),
    db.from('call_logs').select('started_at,ended_at,transfer_requested').eq('tenant_id', tenantId).gte('started_at', periodStart).order('started_at', { ascending: false }).limit(2000),
  ]);
  if (callCount.error || appointmentCount.error || rows.error) throw new Error('Could not load usage summary.');
  const records = rows.data ?? [];
  const talkSeconds = records.reduce((sum, call) => {
    if (!call.ended_at) return sum;
    const seconds = (Date.parse(call.ended_at) - Date.parse(call.started_at)) / 1000;
    return sum + (Number.isFinite(seconds) ? Math.max(0, Math.min(seconds, 4 * 60 * 60)) : 0);
  }, 0);
  return {
    calls: callCount.count ?? 0,
    appointments: appointmentCount.count ?? 0,
    escalationCount: records.filter((call) => call.transfer_requested).length,
    talkSeconds: Math.round(talkSeconds),
    periodStart,
  };
}
