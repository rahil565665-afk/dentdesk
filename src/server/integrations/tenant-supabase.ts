import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { HttpError } from '../http.js';

type Envelope = { ciphertext: string; nonce: string; authTag: string; keyVersion: number; maskedProjectRef: string; schemaVersion: number };
type StoredIntegration = { ciphertext: string; nonce: string; auth_tag: string; key_version: number; masked_project_ref: string; schema_version: number; status: string; updated_at?: string; last_verified_at?: string };

function controlPlane(): { url: string; token: string } {
  const url = process.env.CONTROL_PLANE_API_URL?.trim().replace(/\/$/, '');
  const token = process.env.CONTROL_PLANE_SERVICE_TOKEN?.trim();
  if (!url || !token) throw new HttpError(503, 'The secure integration control plane is not configured.');
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw new HttpError(503, 'The integration control-plane URL is invalid.'); }
  if (parsed.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(parsed.hostname)) throw new HttpError(503, 'The integration control plane must use HTTPS.');
  return { url: parsed.origin, token };
}

function encryptionKey(): Buffer {
  const value = process.env.TENANT_CREDENTIAL_ENCRYPTION_KEY?.trim() ?? '';
  if (!/^[0-9a-f]{64}$/i.test(value)) throw new HttpError(503, 'The tenant credential encryption key must be configured as 64 hexadecimal characters.');
  return Buffer.from(value, 'hex');
}

async function cp(path: string, init: RequestInit = {}): Promise<any> {
  const { url, token } = controlPlane();
  let response: Response;
  try {
    response = await fetch(`${url}${path}`, {
      ...init,
      signal: AbortSignal.timeout(8000),
      headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(init.body ? { 'content-type': 'application/json' } : {}), ...init.headers },
    });
  } catch { throw new HttpError(503, 'The integration control plane is temporarily unavailable.'); }
  const data = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok) throw new HttpError(response.status === 404 ? 404 : 502, 'The integration control plane rejected the request.');
  return data;
}

function encrypt(value: string): { ciphertext: string; nonce: string; authTag: string; keyVersion: number } {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), nonce);
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return { ciphertext: ciphertext.toString('base64url'), nonce: nonce.toString('base64url'), authTag: cipher.getAuthTag().toString('base64url'), keyVersion: 1 };
}

function decrypt(row: { ciphertext: string; nonce: string; authTag: string }): string {
  try {
    const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), Buffer.from(row.nonce, 'base64url'));
    decipher.setAuthTag(Buffer.from(row.authTag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(row.ciphertext, 'base64url')), decipher.final()]).toString('utf8');
  } catch { throw new HttpError(503, 'The saved Supabase connection cannot be decrypted. Check the credential encryption key.'); }
}

export function validateSupabaseUrl(raw: string): { url: string; projectRef: string } {
  let parsed: URL;
  try { parsed = new URL(raw.trim()); } catch { throw new HttpError(400, 'Enter a valid Supabase project URL.'); }
  const match = /^([a-z0-9]{20})\.supabase\.co$/i.exec(parsed.hostname);
  if (parsed.protocol !== 'https:' || !match || parsed.port || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new HttpError(400, 'Use the HTTPS project URL from Supabase (https://your-project-ref.supabase.co).');
  }
  return { url: parsed.origin, projectRef: match[1]!.toLowerCase() };
}


export async function syncTenantMetadata(tenant: { id: string; slug: string; name: string; business_type: string; timezone: string; is_active?: boolean; receptionist_config: Record<string, unknown>; integration_status?: Record<string, unknown>; render_service_id?: string | null; render_service_url?: string | null; render_deployment_status?: string | null; render_last_deploy_id?: string | null; render_last_deploy_at?: string | null }): Promise<void> {
  await cp(`/v1/tenants/${encodeURIComponent(tenant.id)}`, {
    method: 'PUT',
    body: JSON.stringify({ slug: tenant.slug, name: tenant.name, businessType: tenant.business_type, timezone: tenant.timezone, isActive: tenant.is_active, receptionistConfig: tenant.receptionist_config, integrationStatus: tenant.integration_status, voiceServiceId: tenant.render_service_id, voiceServiceUrl: tenant.render_service_url, voiceDeploymentStatus: tenant.render_deployment_status, voiceLastDeployId: tenant.render_last_deploy_id, voiceLastDeployAt: tenant.render_last_deploy_at }),
  });
}


export async function getControlPlaneTenant(tenantId: string): Promise<Record<string, unknown>> {
  const result = await cp(`/v1/tenants/${encodeURIComponent(tenantId)}`);
  if (!result.tenant || typeof result.tenant !== 'object') throw new HttpError(404, 'Clinic not found.');
  return result.tenant as Record<string, unknown>;
}

export async function getControlPlaneMembership(tenantId: string, userId: string): Promise<{ role: string } | null> {
  const result = await cp(`/v1/tenants/${encodeURIComponent(tenantId)}/memberships/${encodeURIComponent(userId)}`);
  return result.membership && typeof result.membership === 'object' ? result.membership as { role: string } : null;
}

export async function listControlPlaneTenants(): Promise<Record<string, unknown>[]> {
  const result = await cp('/v1/tenants');
  return Array.isArray(result.tenants) ? result.tenants as Record<string, unknown>[] : [];
}

export async function connectTenantSupabase(tenantId: string, rawUrl: string, rawKey: string): Promise<{ connected: boolean; projectRef: string; schemaVersion: number }> {
  if (!rawKey || rawKey.length > 4096 || /[\r\n]/.test(rawKey)) throw new HttpError(400, 'Enter a valid Supabase secret key.');
  const { url, projectRef } = validateSupabaseUrl(rawUrl);
  const response = await fetch(`${url}/rest/v1/dentdesk_schema_version?select=version&limit=1`, {
    headers: { apikey: rawKey, authorization: `Bearer ${rawKey}`, accept: 'application/json' },
    signal: AbortSignal.timeout(8000),
    redirect: 'error',
  }).catch(() => null);
  if (!response || !response.ok) throw new HttpError(400, 'Could not verify this Supabase project. Apply the DentDesk database migration first, then check the URL and secret key.');
  const rows: unknown = await response.json().catch(() => null);
  const row = Array.isArray(rows) ? rows[0] as Record<string, unknown> | undefined : undefined;
  const version = Number(row?.version);
  if (!Number.isInteger(version) || version < 1) throw new HttpError(400, 'The DentDesk schema version table is missing or invalid. Apply the current migration.');
  const envelope = encrypt(JSON.stringify({ url, secretKey: rawKey }));
  await cp(`/v1/tenants/${encodeURIComponent(tenantId)}/integrations/supabase`, {
    method: 'PUT',
    body: JSON.stringify({ ...envelope, maskedProjectRef: `${projectRef.slice(0, 5)}…${projectRef.slice(-4)}`, schemaVersion: version }),
  });
  return { connected: true, projectRef: `${projectRef.slice(0, 5)}…${projectRef.slice(-4)}`, schemaVersion: version };
}

export async function disconnectTenantSupabase(tenantId: string): Promise<void> {
  await cp(`/v1/tenants/${encodeURIComponent(tenantId)}/integrations/supabase`, { method: 'DELETE' });
  clients.delete(tenantId);
}

export async function getTenantSupabaseStatus(tenantId: string): Promise<{ configured: boolean; projectRef?: string; schemaVersion?: number; lastVerifiedAt?: string }> {
  const data = await cp(`/v1/tenants/${encodeURIComponent(tenantId)}/integrations/supabase`);
  const row = data.integration as Record<string, unknown> | null;
  if (!row || row.status !== 'connected') return { configured: false };
  return { configured: true, projectRef: String(row.masked_project_ref ?? ''), schemaVersion: Number(row.schema_version ?? 0), lastVerifiedAt: typeof row.last_verified_at === 'string' ? row.last_verified_at : undefined };
}

const clients = new Map<string, { version: string; client: SupabaseClient }>();
export async function getTenantSupabase(tenantId: string): Promise<SupabaseClient> {
  const data = await cp(`/v1/tenants/${encodeURIComponent(tenantId)}/integrations/supabase`);
  const row = data.integration as StoredIntegration | null;
  if (!row || row.status !== 'connected') throw new HttpError(409, 'Connect and verify this clinic’s Supabase project before using patient and call records.');
  const version = `${row.key_version}:${row.updated_at ?? row.last_verified_at ?? ''}`;
  const cached = clients.get(tenantId);
  if (cached?.version === version) return cached.client;
  const config = JSON.parse(decrypt({ ciphertext: row.ciphertext, nonce: row.nonce, authTag: row.auth_tag })) as { url: string; secretKey: string };
  const client = createClient(config.url, config.secretKey, { auth: { persistSession: false, autoRefreshToken: false } });
  clients.set(tenantId, { version, client });
  return client;
}

export function invalidateTenantSupabase(tenantId: string): void { clients.delete(tenantId); }
