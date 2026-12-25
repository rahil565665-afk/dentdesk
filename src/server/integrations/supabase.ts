import type {} from '../express.js';
import type { Company } from '../types.js';
import type { ProviderIntegrationStatus } from './provider-status.js';
import { getTenantSupabase } from './tenant-supabase.js';
import { HttpError } from '../http.js';

export type ManagedCompany = Company & {
  integration_status?: Record<string, ProviderIntegrationStatus>;
};

function unwrap<T>(result: { data: T | null; error: { message: string } | null }): T {
  if (result.error) {
    console.error('[tenant-db] database operation failed', { message: result.error.message.slice(0, 180) });
    throw new HttpError(503, 'The firm’s own Supabase database could not complete this operation. Check its migration and connection.');
  }
  if (result.data === null) throw new HttpError(404, 'The firm workspace record was not found in this Supabase project.');
  return result.data;
}

function parseJsonRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    } catch { return {}; }
  }
  return {};
}

function mapCompany(row: Record<string, unknown>): ManagedCompany {
  return {
    id: String(row.id ?? ''),
    slug: String(row.slug ?? ''),
    name: String(row.name ?? ''),
    business_type: String(row.business_type ?? 'law_firm'),
    is_active: row.is_active === true || row.is_active === 1,
    timezone: String(row.timezone ?? 'America/New_York'),
    receptionist_config: parseJsonRecord(row.receptionist_config) as Company['receptionist_config'],
    created_at: typeof row.created_at === 'string' ? row.created_at : undefined,
    integration_status: parseJsonRecord(row.integration_status) as ManagedCompany['integration_status'],
  };
}

/** Every workspace is read from that workspace's own Supabase project. */
export async function getCompany(tenantId: string): Promise<ManagedCompany> {
  const result = await (await getTenantSupabase(tenantId))
    .from('dentdesk_firm')
    .select('*')
    .eq('id', tenantId)
    .maybeSingle();
  if (result.error) {
    console.error('[tenant-db] workspace read failed', { code: result.error.code ?? 'unknown' });
    throw new HttpError(503, 'Could not load this workspace from its own Supabase project.');
  }
  if (!result.data) throw new HttpError(404, 'This workspace is not registered in the connected Supabase project.');
  return mapCompany(result.data as Record<string, unknown>);
}

/** Create the workspace record inside the clinic's own Supabase project. */
export async function createCompany(input: {
  id: string;
  slug: string;
  name: string;
  businessType: string;
  timezone: string;
  receptionistConfig: Record<string, unknown>;
}): Promise<ManagedCompany> {
  const db = await getTenantSupabase(input.id);
  const existing = await db.from('dentdesk_firm').select('id').limit(1);
  if (existing.error) throw new HttpError(503, 'Could not inspect the clinic’s own Supabase project before creating its workspace.');
  if ((existing.data ?? []).length) throw new HttpError(409, 'This Supabase project already has a clinic workspace. Use Connect existing clinic instead of creating a second clinic.');
  const result = await db.from('dentdesk_firm').insert({
    id: input.id,
    slug: input.slug,
    name: input.name,
    business_type: input.businessType,
    timezone: input.timezone,
    is_active: true,
    receptionist_config: input.receptionistConfig,
    integration_status: {},
  }).select('*').single();
  if (result.error?.code === '23505') throw new HttpError(409, 'A workspace with this slug or identifier already exists in this Supabase project.');
  return mapCompany(unwrap(result) as Record<string, unknown>);
}

export async function updateCompany(tenantId: string, changes: Partial<Pick<ManagedCompany,
  'name' | 'business_type' | 'timezone' | 'is_active' | 'receptionist_config' | 'integration_status'>>): Promise<ManagedCompany> {
  const current = await getCompany(tenantId);
  const incomingConfig = changes.receptionist_config;
  const mergedConfig = incomingConfig
    ? {
        ...current.receptionist_config,
        ...incomingConfig,
        profile_needs_setup: false,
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
  for (const key of ['name', 'business_type', 'timezone', 'is_active', 'integration_status'] as const) {
    if (changes[key] !== undefined) payload[key] = changes[key];
  }
  payload.receptionist_config = mergedConfig;
  const result = await (await getTenantSupabase(tenantId))
    .from('dentdesk_firm')
    .update(payload)
    .eq('id', tenantId)
    .select('*')
    .single();
  return mapCompany(unwrap(result) as Record<string, unknown>);
}

export async function updateIntegrationStatus(tenantId: string, provider: string, status: ProviderIntegrationStatus): Promise<ManagedCompany> {
  const company = await getCompany(tenantId);
  const integration_status = { ...(company.integration_status ?? {}), [provider]: status };
  return updateCompany(tenantId, { integration_status });
}

export async function createCallLog(tenantId: string, userId: string | null, transport: 'browser' | 'twilio'): Promise<string> {
  const db = await getTenantSupabase(tenantId);
  const row = unwrap(await db.from('call_logs').insert({ tenant_id: tenantId, user_id: userId, transport }).select('id').single()) as { id: string };
  return row.id;
}

export async function markTransferRequest(tenantId: string, callId: string, reason: string): Promise<void> {
  const db = await getTenantSupabase(tenantId);
  const result = await db.from('call_logs').update({ status: 'transfer_requested', transfer_requested: true, transfer_reason: reason }).eq('tenant_id', tenantId).eq('id', callId);
  if (result.error) throw new Error(`Could not mark the transfer request: ${result.error.message}`);
}

export async function endCallLog(tenantId: string, callId: string, status: 'completed' | 'error' | 'transfer_requested', reason?: string): Promise<void> {
  const db = await getTenantSupabase(tenantId);
  const result = await db.from('call_logs').update({ status, ended_at: new Date().toISOString(), ...(status === 'transfer_requested' ? { transfer_requested: true, transfer_reason: reason ?? null } : {}) }).eq('tenant_id', tenantId).eq('id', callId);
  if (result.error) throw new Error(`Could not end the call log: ${result.error.message}`);
}

export async function updateAgentCallLog(tenantId: string, callId: string, fields: Record<string, unknown>): Promise<void> {
  const db = await getTenantSupabase(tenantId);
  const result = await db.from('call_logs').update(fields).eq('tenant_id', tenantId).eq('id', callId).select('id').maybeSingle();
  if (result.error) throw new Error(`Could not update the call log: ${result.error.message}`);
  if (!result.data) throw new HttpError(404, 'Call log was not found in this firm’s Supabase project.');
}

export async function addMessage(tenantId: string, callId: string, role: string, content: string): Promise<void> {
  const db = await getTenantSupabase(tenantId);
  const result = await db.from('conversation_messages').insert({ tenant_id: tenantId, call_id: callId, role, content: content.slice(0, 8000) });
  if (result.error) throw new Error(`Could not save the conversation message: ${result.error.message}`);
}

export async function recordAppointment(input: { tenantId: string; bookingUid: string; status: string; start: string; end?: string; type: string; name: string; email?: string; phone?: string; callId?: string }): Promise<void> {
  const db = await getTenantSupabase(input.tenantId);
  const result = await db.from('receptionist_appointments').upsert({
    tenant_id: input.tenantId,
    cal_booking_uid: input.bookingUid,
    status: input.status,
    starts_at: input.start,
    ends_at: input.end ?? null,
    appointment_type: input.type,
    attendee_name: input.name,
    attendee_email: input.email ?? null,
    attendee_phone: input.phone ?? null,
    last_call_id: input.callId ?? null,
    updated_at: new Date().toISOString(),
  }, { onConflict: 'tenant_id,cal_booking_uid' });
  if (result.error) throw new Error(`Could not save the consultation record: ${result.error.message}`);
}

export async function updateAppointmentStatus(tenantId: string, bookingUid: string, status: string): Promise<void> {
  const db = await getTenantSupabase(tenantId);
  const result = await db.from('receptionist_appointments').update({ status, updated_at: new Date().toISOString() }).eq('tenant_id', tenantId).eq('cal_booking_uid', bookingUid);
  if (result.error) throw new Error(`Could not update the consultation status: ${result.error.message}`);
}

export async function recordReschedule(tenantId: string, oldUid: string, newUid: string | undefined, start: string, callId?: string): Promise<void> {
  const db = await getTenantSupabase(tenantId);
  const previous = await db.from('receptionist_appointments').select('*').eq('tenant_id', tenantId).eq('cal_booking_uid', oldUid).maybeSingle();
  if (previous.error) throw new Error(`Could not find the previous consultation: ${previous.error.message}`);
  const updated = await db.from('receptionist_appointments').update({ status: 'rescheduled', updated_at: new Date().toISOString() }).eq('tenant_id', tenantId).eq('cal_booking_uid', oldUid);
  if (updated.error) throw new Error(`Could not update the previous consultation: ${updated.error.message}`);
  if (newUid && previous.data) {
    const row = previous.data as Record<string, unknown>;
    const inserted = await db.from('receptionist_appointments').upsert({
      tenant_id: tenantId,
      cal_booking_uid: newUid,
      status: 'accepted',
      starts_at: start,
      ends_at: row.ends_at ?? null,
      appointment_type: row.appointment_type ?? 'Consultation',
      attendee_name: row.attendee_name,
      attendee_email: row.attendee_email ?? null,
      attendee_phone: row.attendee_phone ?? null,
      last_call_id: callId ?? row.last_call_id ?? null,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'tenant_id,cal_booking_uid' });
    if (inserted.error) throw new Error(`Could not save the rescheduled consultation: ${inserted.error.message}`);
  }
}

export async function listRecentCalls(tenantId: string, limit = 20): Promise<unknown[]> {
  const db = await getTenantSupabase(tenantId);
  return unwrap(await db.from('call_logs').select('id,status,transport,started_at,ended_at,caller_name,transfer_requested,transfer_reason').eq('tenant_id', tenantId).order('started_at', { ascending: false }).limit(limit)) as unknown[];
}

export async function getUsageSummary(tenantId: string, since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)): Promise<{ calls: number; appointments: number; escalationCount: number; talkSeconds: number; periodStart: string }> {
  const db = await getTenantSupabase(tenantId);
  const periodStart = since.toISOString();
  const [calls, appointments, rows] = await Promise.all([
    db.from('call_logs').select('id', { count: 'exact', head: true }).eq('tenant_id', tenantId).gte('started_at', periodStart),
    db.from('receptionist_appointments').select('id', { count: 'exact', head: true }).eq('tenant_id', tenantId).gte('created_at', periodStart),
    db.from('call_logs').select('started_at,ended_at,transfer_requested').eq('tenant_id', tenantId).gte('started_at', periodStart).order('started_at', { ascending: false }).limit(2000),
  ]);
  if (calls.error || appointments.error || rows.error) throw new HttpError(503, 'Could not calculate usage from this firm’s Supabase project.');
  type UsageCallRow = { started_at: string | null; ended_at: string | null; transfer_requested: boolean | null };
  const callRows = (rows.data ?? []) as UsageCallRow[];
  const talkSeconds = callRows.reduce<number>((sum: number, row: UsageCallRow) => {
    const start = Date.parse(String(row.started_at));
    const end = row.ended_at ? Date.parse(String(row.ended_at)) : NaN;
    return Number.isFinite(start) && Number.isFinite(end) && end >= start ? sum + (end - start) / 1000 : sum;
  }, 0);
  return {
    calls: calls.count ?? 0,
    appointments: appointments.count ?? 0,
    escalationCount: callRows.filter((row) => row.transfer_requested === true).length,
    talkSeconds: Math.round(talkSeconds),
    periodStart,
  };
}
