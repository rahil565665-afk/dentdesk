import { randomUUID } from 'node:crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { AppUser, Company } from '../types.js';
import { getTenantSupabase, getControlPlaneTenant, listControlPlaneTenants, syncTenantMetadata } from './tenant-supabase.js';

export interface RenderCompanyFields {
  render_service_id?: string | null;
  render_service_url?: string | null;
  render_deployment_status?: 'not_created' | 'creating' | 'building' | 'live' | 'failed' | 'suspended';
  render_last_deploy_id?: string | null;
  render_last_deploy_at?: string | null;
  integration_status?: Record<string, { configured: boolean; updatedAt?: string; note?: string }>;
}

export type ManagedCompany = Company & RenderCompanyFields;

let client: SupabaseClient | undefined;
export function getSupabase(): SupabaseClient {
  if (client) return client;
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SECRET_KEY;
  if (!url || !key) throw new Error('Supabase server configuration is missing.');
  client = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  return client;
}

function unwrap<T>(result: { data: T | null; error: { message: string } | null }): T {
  if (result.error) throw new Error(`Database operation failed: ${result.error.message}`);
  if (result.data === null) throw new Error('Database returned no data.');
  return result.data;
}

export async function findOrCreateUser(identity: { openId: string; email: string; name: string }): Promise<AppUser> {
  const db = getSupabase(); const email = identity.email.trim().toLowerCase();
  const admins = (process.env.ADMIN_EMAILS ?? '').split(',').map((entry) => entry.trim().toLowerCase()).filter(Boolean);
  const isPlatformAdmin = admins.includes(email);
  const existing = await db.from('app_users').select('*').eq('manus_open_id', identity.openId).maybeSingle();
  if (existing.error) throw new Error(`Could not load user profile: ${existing.error.message}`);
  if (existing.data) return unwrap(await db.from('app_users').update({ email, display_name: identity.name, is_platform_admin: isPlatformAdmin, updated_at: new Date().toISOString() }).eq('id', existing.data.id).select('*').single());
  return unwrap(await db.from('app_users').insert({ manus_open_id: identity.openId, email, display_name: identity.name, is_platform_admin: isPlatformAdmin }).select('*').single());
}

export async function getUserByOpenId(openId: string): Promise<AppUser | null> {
  const result = await getSupabase().from('app_users').select('*').eq('manus_open_id', openId).eq('is_active', true).maybeSingle();
  if (result.error) throw new Error(`Could not load user: ${result.error.message}`);
  return result.data as AppUser | null;
}

export async function getMembership(tenantId: string, userId: string): Promise<{ role: string } | null> {
  const result = await getSupabase().from('tenant_memberships').select('role').eq('tenant_id', tenantId).eq('user_id', userId).maybeSingle();
  if (result.error) throw new Error(`Could not verify tenant membership: ${result.error.message}`);
  return result.data;
}

function parseJsonRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value === 'string') { try { const parsed: unknown = JSON.parse(value); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}; } catch { return {}; } }
  return {};
}

function mapControlPlaneTenant(row: Record<string, unknown>): ManagedCompany {
  return {
    id: String(row.id ?? ''), slug: String(row.slug ?? ''), name: String(row.name ?? ''),
    business_type: String(row.business_type ?? ''), is_active: row.is_active === true || row.is_active === 1,
    timezone: String(row.timezone ?? 'UTC'), receptionist_config: parseJsonRecord(row.receptionist_config) as Company['receptionist_config'],
    created_at: typeof row.created_at === 'string' ? row.created_at : undefined,
    integration_status: parseJsonRecord(row.integration_status) as ManagedCompany['integration_status'],
    render_service_id: typeof row.voice_service_id === 'string' ? row.voice_service_id : null,
    render_service_url: typeof row.voice_service_url === 'string' ? row.voice_service_url : null,
    render_deployment_status: (typeof row.voice_deployment_status === 'string' ? row.voice_deployment_status : 'not_created') as ManagedCompany['render_deployment_status'],
    render_last_deploy_id: typeof row.voice_last_deploy_id === 'string' ? row.voice_last_deploy_id : null,
    render_last_deploy_at: typeof row.voice_last_deploy_at === 'string' ? row.voice_last_deploy_at : null,
  };
}

export async function listCompanies(user: AppUser): Promise<ManagedCompany[]> {
  const rows = await listControlPlaneTenants();
  if (user.is_platform_admin) return rows.map(mapControlPlaneTenant);
  const memberships = await Promise.all(rows.map(async (row) => ({ row, membership: await getMembership(String(row.id), user.id) })));
  return memberships.filter((entry) => entry.membership).map((entry) => mapControlPlaneTenant(entry.row));
}

export async function getCompany(tenantId: string): Promise<ManagedCompany> {
  return mapControlPlaneTenant(await getControlPlaneTenant(tenantId));
}

export async function createCompany(input: {
  slug: string; name: string; businessType: string; timezone: string; receptionistConfig: Record<string, unknown>;
}): Promise<ManagedCompany> {
  const company: ManagedCompany = {
    id: randomUUID(), slug: input.slug, name: input.name, business_type: input.businessType,
    timezone: input.timezone, is_active: true, receptionist_config: input.receptionistConfig as Company['receptionist_config'],
    integration_status: {}, render_deployment_status: 'not_created',
  };
  await syncTenantMetadata(company);
  return company;
}

export async function updateCompany(tenantId: string, changes: Partial<Pick<ManagedCompany,
  'name' | 'business_type' | 'timezone' | 'is_active' | 'receptionist_config' | 'render_service_id' | 'render_service_url' | 'render_deployment_status' | 'render_last_deploy_id' | 'render_last_deploy_at' | 'integration_status'>>): Promise<ManagedCompany> {
  const current = await getCompany(tenantId);
  const updated = { ...current, ...changes };
  await syncTenantMetadata(updated);
  return updated;
}

export async function updateIntegrationStatus(tenantId: string, provider: string, status: { configured: boolean; updatedAt?: string; note?: string }): Promise<ManagedCompany> {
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
  if (!result.data) throw new Error('Call log was not found for this clinic.');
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
  const updated = await db.from('receptionist_appointments').update({ status: 'rescheduled', updated_at: new Date().toISOString() }).eq('tenant_id', tenantId).eq('cal_booking_uid', oldUid);
  if (updated.error) throw new Error(`Could not update prior booking: ${updated.error.message}`);
  if (newUid && previous.data) {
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
