import type { Company, IntegrationStatus, SessionUser } from './types.js';

async function request<T>(path: string, init: RequestInit = {}, timeoutMs = 25_000): Promise<T> {
  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(path, {
      credentials: 'same-origin',
      ...init,
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...(init.headers ?? {}) },
      signal: controller.signal,
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = body && typeof body.error === 'string' ? body.error : `Request failed (${response.status}).`;
      throw new Error(message);
    }
    return body as T;
  } catch (cause) {
    if (controller.signal.aborted) {
      throw new Error(`This request timed out after ${Math.ceil(timeoutMs / 1000)} seconds. Please try again.`);
    }
    throw cause;
  } finally {
    window.clearTimeout(timeoutId);
  }
}

export interface NewTenantInput {
  name: string;
  slug: string;
  timezone: string;
  receptionist_config: { firm_name: string; practice_areas: string[]; jurisdictions: string[]; greeting: string; knowledge_base: string; voice_output_mode?: 'native' | 'cartesia'; working_hours: Record<string, { enabled: boolean; start: string; end: string }> };
  integrations: {
    geminiApiKey: string;
    cartesiaApiKey: string;
    cartesiaVoiceId: string;
    calcomApiKey: string;
    calcomEventTypeId: number | null;
    calcomEventTypeSlug: string;
    calcomUsername: string;
    calcomTeamSlug: string;
    supabaseUrl: string;
    supabaseSecretKey: string;
  };
}

export interface UsageSummary {
  calls: number;
  appointments: number;
  escalationCount: number;
  talkSeconds: number;
  periodStart: string;
}

export const api = {
  getSession: async () => request<{ authenticated: boolean; user: SessionUser | null }>('/api/session', {}, 20_000),
  login: async (passcode: string) => request<{ ok: boolean }>('/api/auth/login', { method: 'POST', body: JSON.stringify({ passcode }) }, 20_000),
  logout: async () => request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
  tenants: async () => (await request<{ tenants: Company[] }>('/api/tenants')).tenants,
  createTenant: async (input: NewTenantInput) => (await request<{ tenant: Company }>('/api/tenants', { method: 'POST', body: JSON.stringify(input) }, 55_000)).tenant,
  updateTenant: async (id: string, changes: Record<string, unknown>) => (await request<{ tenant: Company }>(`/api/tenants/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(changes) })).tenant,
  supabaseStatus: async (id: string) => (await request<{ supabase: { configured: boolean; projectRef?: string; schemaVersion?: number; lastVerifiedAt?: string } }>(`/api/tenants/${encodeURIComponent(id)}/supabase`)).supabase,
  connectSupabase: async (id: string, url: string, secretKey: string) => request<{ ok: boolean; supabase: { configured: boolean; projectRef: string; schemaVersion: number }; message: string }>(`/api/tenants/${encodeURIComponent(id)}/supabase`, { method: 'PUT', body: JSON.stringify({ url, secretKey }) }),
  disconnectSupabase: async (id: string) => request<{ ok: boolean; message: string }>(`/api/tenants/${encodeURIComponent(id)}/supabase`, { method: 'DELETE' }),
  integrations: async (id: string) => (await request<{ integrations: Record<string, IntegrationStatus> }>(`/api/tenants/${encodeURIComponent(id)}/integrations`)).integrations,
  updateIntegration: async (id: string, provider: string, values: Record<string, unknown>) => request<{ ok: boolean; provider: string; message: string }>(`/api/tenants/${encodeURIComponent(id)}/integrations`, { method: 'PUT', body: JSON.stringify({ provider, ...values }) }),
  deploymentStatus: async (id: string) => request<Record<string, unknown>>(`/api/tenants/${encodeURIComponent(id)}/deployment-status`),
  redeploy: async (id: string) => request<{ ok: boolean; deployId: string | null; message: string }>(`/api/tenants/${encodeURIComponent(id)}/redeploy`, { method: 'POST', body: '{}' }),
  deleteAgent: async (id: string) => request<{ ok: boolean; tenant: Company; message: string }>(`/api/tenants/${encodeURIComponent(id)}/agent`, { method: 'DELETE' }),
  usage: async (id: string) => request<UsageSummary>(`/api/tenants/${encodeURIComponent(id)}/usage`),
  calls: async (id: string) => (await request<{ calls: any[] }>(`/api/tenants/${encodeURIComponent(id)}/calls`)).calls,
};
