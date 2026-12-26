import type { Company, IntegrationStatus, SessionUser } from './types.js';

const LOCAL_DIRECTORY_KEY = 'counseldesk.connected-clinics.v1';

type LocalDirectoryEntry = Pick<Company, 'id' | 'slug' | 'name' | 'business_type' | 'is_active' | 'timezone' | 'receptionist_config'> & {
  integration_status?: Record<string, unknown>;
};

function directoryEntry(company: Company): LocalDirectoryEntry {
  return {
    id: company.id,
    slug: company.slug,
    name: company.name,
    business_type: company.business_type,
    is_active: company.is_active,
    timezone: company.timezone,
    receptionist_config: {
      firm_name: company.name,
      practice_areas: Array.isArray(company.receptionist_config?.practice_areas) ? company.receptionist_config.practice_areas : [],
      jurisdictions: Array.isArray(company.receptionist_config?.jurisdictions) ? company.receptionist_config.jurisdictions : [],
      voice_output_mode: company.receptionist_config?.voice_output_mode === 'cartesia' ? 'cartesia' : 'native',
    },
    integration_status: {},
  };
}

function readDirectory(): LocalDirectoryEntry[] {
  try {
    const raw = window.localStorage.getItem(LOCAL_DIRECTORY_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is LocalDirectoryEntry =>
      Boolean(item && typeof item === 'object' &&
        typeof (item as LocalDirectoryEntry).id === 'string' &&
        typeof (item as LocalDirectoryEntry).slug === 'string' &&
        typeof (item as LocalDirectoryEntry).name === 'string'),
    ).slice(0, 200);
  } catch {
    return [];
  }
}

function writeDirectory(entries: LocalDirectoryEntry[]): void {
  try { window.localStorage.setItem(LOCAL_DIRECTORY_KEY, JSON.stringify(entries.slice(0, 200))); }
  catch { /* The app still works for this session if browser storage is unavailable. */ }
}

function upsertDirectory(company: Company): void {
  const next = directoryEntry(company);
  const entries = readDirectory().filter((entry) => entry.id !== next.id);
  writeDirectory([next, ...entries]);
}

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
    supabaseManagementToken: string;
  };
}

export interface UsageSummary {
  calls: number;
  appointments: number;
  escalationCount: number;
  talkSeconds: number;
  periodStart: string;
}

export interface IntegrationTestResult {
  id: 'supabase' | 'gemini' | 'cartesia' | 'cartesia_stt' | 'calcom' | 'booking';
  label: string;
  status: 'passed' | 'failed' | 'skipped';
  message: string;
  durationMs: number;
  details?: Record<string, string | number | boolean>;
}

export interface IntegrationTestRun {
  runId: string;
  startedAt: string;
  finishedAt: string;
  ok: boolean;
  results: IntegrationTestResult[];
  cleanupRequired: boolean;
}

export const api = {
  getSession: async () => request<{ authenticated: boolean; user: SessionUser | null }>('/api/session', {}, 20_000),
  login: async (passcode: string) => request<{ ok: boolean }>('/api/auth/login', { method: 'POST', body: JSON.stringify({ passcode }) }, 20_000),
  logout: async () => request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
  // The firm directory is local to this browser. Each saved entry contains no Supabase or provider secret.
  tenants: async () => {
    const entries = readDirectory();
    return Promise.all(entries.map(async (entry) => {
      try {
        const current = await request<{ tenant: Company }>(`/api/tenants/${encodeURIComponent(entry.id)}`);
        const tenant = { ...current.tenant, connectionStatus: 'connected' as const };
        upsertDirectory(tenant);
        return tenant;
      } catch {
        return { ...entry, connectionStatus: 'disconnected' as const } as Company;
      }
    }));
  },
  getTenant: async (id: string) => { const tenant = { ...(await request<{ tenant: Company }>(`/api/tenants/${encodeURIComponent(id)}`)).tenant, connectionStatus: 'connected' as const }; upsertDirectory(tenant); return tenant; },
  createTenant: async (input: NewTenantInput) => {
    const tenant = { ...(await request<{ tenant: Company }>('/api/tenants', { method: 'POST', body: JSON.stringify(input) }, 240_000)).tenant, connectionStatus: 'connected' as const };
    upsertDirectory(tenant);
    return tenant;
  },
  updateTenant: async (id: string, changes: Record<string, unknown>) => {
    const tenant = { ...(await request<{ tenant: Company }>(`/api/tenants/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(changes) })).tenant, connectionStatus: 'connected' as const };
    upsertDirectory(tenant);
    return tenant;
  },
  connectExistingSupabase: async (url: string, secretKey: string, managementToken = '') => {
    const result = await request<{ tenant: Company; supabase: { configured: boolean; projectRef: string; schemaVersion: number; lastVerifiedAt: string } }>('/api/tenants/connect-existing', {
      method: 'POST',
      body: JSON.stringify({ url, secretKey, managementToken }),
    }, 180_000);
    const tenant = { ...result.tenant, connectionStatus: 'connected' as const };
    upsertDirectory(tenant);
    return tenant;
  },
  supabaseStatus: async (id: string) => (await request<{ supabase: { configured: boolean; projectRef?: string; schemaVersion?: number; lastVerifiedAt?: string } }>(`/api/tenants/${encodeURIComponent(id)}/supabase`)).supabase,
  upgradeSupabaseSchema: async (id: string, managementToken: string) => request<{ ok: boolean; schemaVersion: number; projectRef: string; appliedMigrations: string[]; message: string }>(`/api/tenants/${encodeURIComponent(id)}/supabase/upgrade-schema`, { method: 'POST', body: JSON.stringify({ managementToken }) }, 180_000),
  connectSupabase: async (id: string, url: string, secretKey: string, workspace: Company, managementToken = '') => { const result = await request<{ ok: boolean; supabase: { configured: boolean; projectRef: string; schemaVersion: number }; message: string }>(`/api/tenants/${encodeURIComponent(id)}/supabase`, { method: 'PUT', body: JSON.stringify({ url, secretKey, managementToken, workspace: directoryEntry(workspace) }) }, 180_000); await api.getTenant(id); return result; },
  disconnectSupabase: async (id: string) => request<{ ok: boolean; message: string }>(`/api/tenants/${encodeURIComponent(id)}/supabase`, { method: 'DELETE' }),
  integrations: async (id: string) => (await request<{ integrations: Record<string, IntegrationStatus> }>(`/api/tenants/${encodeURIComponent(id)}/integrations`)).integrations,
  updateIntegration: async (id: string, provider: string, values: Record<string, unknown>) => request<{ ok: boolean; provider: string; message: string }>(`/api/tenants/${encodeURIComponent(id)}/integrations`, { method: 'PUT', body: JSON.stringify({ provider, ...values }) }),
  runIntegrationTests: async (id: string, includeBookingTest = false) => request<IntegrationTestRun>(
    `/api/tenants/${encodeURIComponent(id)}/integration-tests`,
    { method: 'POST', body: JSON.stringify({ includeBookingTest }) },
    120_000,
  ),
  deploymentStatus: async (id: string) => request<Record<string, unknown>>(`/api/tenants/${encodeURIComponent(id)}/deployment-status`),
  usage: async (id: string) => request<UsageSummary>(`/api/tenants/${encodeURIComponent(id)}/usage`),
  voiceDiagnostics: async (id: string, limit = 100) => request<{ events: Array<{ id: string; event_type: string; details: Record<string, unknown>; created_at: string }> }>(`/api/tenants/${encodeURIComponent(id)}/voice-diagnostics?limit=${Math.max(1, Math.min(200, Math.trunc(limit)))}`),
  calls: async (id: string) => (await request<{ calls: any[] }>(`/api/tenants/${encodeURIComponent(id)}/calls`)).calls,
};
