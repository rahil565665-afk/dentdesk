import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { HttpError } from '../http.js';

type Envelope = { ciphertext: string; nonce: string; authTag: string; keyVersion: number; maskedProjectRef: string; schemaVersion: number };
type StoredIntegration = { ciphertext: string; nonce: string; auth_tag: string; key_version: number; masked_project_ref: string; schema_version: number; status: string; updated_at?: string; last_verified_at?: string };

function controlPlane(): { url: string; token: string } {
  const rawUrl = process.env.CONTROL_PLANE_API_URL?.trim();
  const token = process.env.CONTROL_PLANE_SERVICE_TOKEN?.trim();
  if (!rawUrl || !token) {
    throw new HttpError(503, 'The secure integration control plane is not configured. Set CONTROL_PLANE_API_URL and CONTROL_PLANE_SERVICE_TOKEN in the dashboard environment.');
  }

  let parsed: URL;
  try { parsed = new URL(rawUrl); } catch {
    throw new HttpError(503, 'CONTROL_PLANE_API_URL is not a valid URL.');
  }
  if (parsed.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(parsed.hostname)) {
    throw new HttpError(503, 'The integration control plane must use HTTPS.');
  }
  if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new HttpError(503, 'CONTROL_PLANE_API_URL must contain only the control-plane origin, without credentials, paths, query parameters or fragments.');
  }
  return { url: parsed.origin, token };
}

function safeControlPlanePath(path: string): string {
  return path.replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, ':id');
}

function controlPlaneFailure(status: number, path: string, remoteError: unknown): HttpError {
  const message = typeof remoteError === 'string' ? remoteError : '';
  if (status === 401) {
    return new HttpError(503, 'The control-plane Worker rejected its service token. CONTROL_PLANE_SERVICE_TOKEN in Vercel must exactly match SERVICE_TOKEN on the Cloudflare Worker.');
  }
  if (status === 403) {
    return new HttpError(503, 'The control-plane Worker denied this service request. Check the Cloudflare Worker authorization and SERVICE_TOKEN configuration.');
  }
  if (status === 404) {
    if (message === 'Tenant not found') return new HttpError(404, 'This firm workspace record does not exist in the control-plane database.');
    return new HttpError(503, `The control-plane endpoint returned HTTP 404 for ${safeControlPlanePath(path)}. Verify CONTROL_PLANE_API_URL and confirm that the dentdesk-control-plane Worker is deployed at that address.`);
  }
  if (status === 429) {
    return new HttpError(503, 'The control-plane Worker is rate-limiting requests. Check its Cloudflare rate-limit rules and retry.');
  }
  if (status >= 500) {
    return new HttpError(503, 'The control-plane Worker failed while accessing its D1 database. Verify the DB binding and apply control-plane/migrations/0001_initial.sql to the configured database.');
  }
  return new HttpError(502, `The control-plane Worker rejected the request with HTTP ${status}. Check the request route and control-plane configuration.`);
}

function encryptionKey(): Buffer {
  const value = process.env.TENANT_CREDENTIAL_ENCRYPTION_KEY?.trim() ?? '';
  if (!/^[0-9a-f]{64}$/i.test(value)) throw new HttpError(503, 'The tenant credential encryption key must be configured as 64 hexadecimal characters.');
  return Buffer.from(value, 'hex');
}

async function cp(path: string, init: RequestInit = {}): Promise<any> {
  const { url, token } = controlPlane();
  const method = (init.method ?? 'GET').toUpperCase();
  const safePath = safeControlPlanePath(path);
  let response: Response;
  try {
    response = await fetch(`${url}${path}`, {
      ...init,
      signal: AbortSignal.timeout(8000),
      headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(init.body ? { 'content-type': 'application/json' } : {}), ...init.headers },
    });
  } catch (error) {
    const errorName = error instanceof Error ? error.name : 'UnknownError';
    console.error('[control-plane] request could not reach Worker', { method, path: safePath, errorName });
    throw new HttpError(503, 'The control-plane Worker could not be reached. Verify CONTROL_PLANE_API_URL, the Cloudflare workers.dev hostname, and that the Worker is deployed.');
  }

  const data = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok) {
    console.error('[control-plane] Worker rejected request', { method, path: safePath, status: response.status });
    throw controlPlaneFailure(response.status, path, data.error);
  }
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
  const secretKey = rawKey.trim();
  if (!secretKey || secretKey.length > 4096 || /[\r\n]/.test(secretKey)) throw new HttpError(400, 'Enter a valid Supabase secret key.');
  const { url, projectRef } = validateSupabaseUrl(rawUrl);
  let response: Response;
  try {
    response = await fetch(`${url}/rest/v1/dentdesk_schema_version?select=version&limit=1`, {
      // Supabase's current sb_secret_* keys are API keys, not JWTs. Send them
      // in the apikey header only; do not place them in Authorization: Bearer.
      // Legacy service_role JWT keys also work as the apikey value.
      headers: { apikey: secretKey, accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
      redirect: 'error',
    });
  } catch {
    throw new HttpError(503, 'Could not reach this Supabase project. Check the project URL and network access, then retry.');
  }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new HttpError(400, 'Supabase rejected this key. Use the project secret key (sb_secret_*) or legacy service_role key, not the publishable/anon key.');
    }
    if (response.status === 404) {
      throw new HttpError(400, 'The DentDesk schema-version endpoint was not found. Apply the current firm database migration, then retry.');
    }
    throw new HttpError(502, `Supabase project verification failed with HTTP ${response.status}. Check the project URL, key and migration.`);
  }
  const rows: unknown = await response.json().catch(() => null);
  const row = Array.isArray(rows) ? rows[0] as Record<string, unknown> | undefined : undefined;
  const version = Number(row?.version);
  if (!Number.isInteger(version) || version < 1) throw new HttpError(400, 'The DentDesk schema version table is missing or invalid. Apply the current migration.');
  const envelope = encrypt(JSON.stringify({ url, secretKey }));
  await cp(`/v1/tenants/${encodeURIComponent(tenantId)}/integrations/supabase`, {
    method: 'PUT',
    body: JSON.stringify({ ...envelope, maskedProjectRef: `${projectRef.slice(0, 5)}…${projectRef.slice(-4)}`, schemaVersion: version }),
  });
  clients.delete(tenantId);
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
