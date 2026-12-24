import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { HttpError } from '../http.js';
import { getPlatformSupabase, recordPlatformAuditEvent } from './platform-supabase.js';
import { createServerSupabaseClient } from './supabase-server-client.js';

type StoredIntegration = {
  ciphertext: string;
  nonce: string;
  auth_tag: string;
  key_version: number;
  masked_project_ref: string;
  schema_version: number;
  status: string;
  updated_at?: string;
  last_verified_at?: string;
};

const clients = new Map<string, { version: string; client: SupabaseClient }>();

function platformStoreFailure(operation: string, error: { code?: string; message?: string }): HttpError {
  console.error('[platform-db] tenant integration operation failed', {
    operation,
    code: error.code ?? 'unknown',
  });
  if (error.code === '42P01' || error.code === 'PGRST205') {
    return new HttpError(
      503,
      'The platform database is missing the tenant_integrations table. Apply the latest platform Supabase migration before connecting firm data.',
    );
  }
  return new HttpError(
    503,
    `The platform database could not ${operation}. Check the platform Supabase credentials and migration status.`,
  );
}

function encryptionKey(): Buffer {
  const value = process.env.TENANT_CREDENTIAL_ENCRYPTION_KEY?.trim() ?? '';
  if (!/^[0-9a-f]{64}$/i.test(value)) {
    throw new HttpError(503, 'TENANT_CREDENTIAL_ENCRYPTION_KEY must be configured as 64 hexadecimal characters.');
  }
  return Buffer.from(value, 'hex');
}

function encrypt(value: string): { ciphertext: string; nonce: string; authTag: string; keyVersion: number } {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), nonce);
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return {
    ciphertext: ciphertext.toString('base64url'),
    nonce: nonce.toString('base64url'),
    authTag: cipher.getAuthTag().toString('base64url'),
    keyVersion: 1,
  };
}

function decrypt(row: { ciphertext: string; nonce: string; authTag: string }): string {
  try {
    const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), Buffer.from(row.nonce, 'base64url'));
    decipher.setAuthTag(Buffer.from(row.authTag, 'base64url'));
    return Buffer.concat([
      decipher.update(Buffer.from(row.ciphertext, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    throw new HttpError(503, 'The saved firm Supabase connection cannot be decrypted. Check the credential encryption key.');
  }
}

export function validateSupabaseUrl(raw: string): { url: string; projectRef: string } {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new HttpError(400, 'Enter a valid Supabase project URL.');
  }
  const match = /^([a-z0-9]{20})\.supabase\.co$/i.exec(parsed.hostname);
  if (
    parsed.protocol !== 'https:' ||
    !match ||
    parsed.port ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== '/' ||
    parsed.search ||
    parsed.hash
  ) {
    throw new HttpError(400, 'Use the HTTPS project URL from Supabase (https://your-project-ref.supabase.co).');
  }
  return { url: parsed.origin, projectRef: match[1]!.toLowerCase() };
}

async function verifyFirmProject(url: string, secretKey: string): Promise<number> {
  let response: Response;
  try {
    response = await fetch(`${url}/rest/v1/dentdesk_schema_version?select=version&limit=1`, {
      // Current sb_secret_* keys are not JWTs. The API key belongs only in apikey;
      // legacy service_role JWT keys are also accepted as the apikey value.
      headers: { apikey: secretKey, accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
      redirect: 'error',
    });
  } catch {
    throw new HttpError(503, 'Could not reach this firm Supabase project. Check the project URL and network access, then retry.');
  }

  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new HttpError(400, 'Supabase rejected this key. Use the project secret key (sb_secret_*) or legacy service_role key, not the publishable/anon key.');
    }
    if (response.status === 404) {
      throw new HttpError(400, 'The DentDesk schema-version endpoint was not found. Apply the firm database migration, then retry.');
    }
    throw new HttpError(502, `Firm Supabase project verification failed with HTTP ${response.status}. Check the project URL, key and migration.`);
  }

  const rows: unknown = await response.json().catch(() => null);
  const row = Array.isArray(rows) ? rows[0] as Record<string, unknown> | undefined : undefined;
  const version = Number(row?.version);
  if (!Number.isInteger(version) || version < 1) {
    throw new HttpError(400, 'The firm DentDesk schema version is missing or invalid. Apply the current firm database migration.');
  }
  return version;
}

export async function connectTenantSupabase(
  tenantId: string,
  rawUrl: string,
  rawKey: string,
): Promise<{ connected: boolean; projectRef: string; schemaVersion: number }> {
  const secretKey = rawKey.trim();
  if (!secretKey || secretKey.length > 4096 || /[\r\n]/.test(secretKey) || secretKey.startsWith('sb_publishable_')) {
    throw new HttpError(400, 'Enter a Supabase project secret/service-role key, not a publishable or anon key.');
  }

  const { url, projectRef } = validateSupabaseUrl(rawUrl);
  const schemaVersion = await verifyFirmProject(url, secretKey);
  const envelope = encrypt(JSON.stringify({ url, secretKey }));
  const now = new Date().toISOString();
  const result = await getPlatformSupabase().from('tenant_integrations').upsert({
    tenant_id: tenantId,
    provider: 'supabase',
    status: 'connected',
    ciphertext: envelope.ciphertext,
    nonce: envelope.nonce,
    auth_tag: envelope.authTag,
    key_version: envelope.keyVersion,
    masked_project_ref: `${projectRef.slice(0, 5)}…${projectRef.slice(-4)}`,
    schema_version: schemaVersion,
    last_verified_at: now,
    updated_at: now,
  }, { onConflict: 'tenant_id,provider' });
  if (result.error) throw platformStoreFailure('save the encrypted firm Supabase connection', result.error);

  clients.delete(tenantId);
  await recordPlatformAuditEvent(tenantId, 'firm_supabase_connected', {
    projectRef: `${projectRef.slice(0, 5)}…${projectRef.slice(-4)}`,
    schemaVersion,
  });
  return {
    connected: true,
    projectRef: `${projectRef.slice(0, 5)}…${projectRef.slice(-4)}`,
    schemaVersion,
  };
}

export async function disconnectTenantSupabase(tenantId: string): Promise<void> {
  const result = await getPlatformSupabase()
    .from('tenant_integrations')
    .delete()
    .eq('tenant_id', tenantId)
    .eq('provider', 'supabase');
  if (result.error) throw platformStoreFailure('disconnect the firm Supabase project', result.error);
  clients.delete(tenantId);
  await recordPlatformAuditEvent(tenantId, 'firm_supabase_disconnected');
}

export async function getTenantSupabaseStatus(tenantId: string): Promise<{
  configured: boolean;
  projectRef?: string;
  schemaVersion?: number;
  lastVerifiedAt?: string;
}> {
  const result = await getPlatformSupabase()
    .from('tenant_integrations')
    .select('status,masked_project_ref,schema_version,last_verified_at')
    .eq('tenant_id', tenantId)
    .eq('provider', 'supabase')
    .maybeSingle();
  if (result.error) throw platformStoreFailure('read the firm Supabase connection status', result.error);
  const row = result.data as Record<string, unknown> | null;
  if (!row || row.status !== 'connected') return { configured: false };
  return {
    configured: true,
    projectRef: String(row.masked_project_ref ?? ''),
    schemaVersion: Number(row.schema_version ?? 0),
    lastVerifiedAt: typeof row.last_verified_at === 'string' ? row.last_verified_at : undefined,
  };
}

export async function getTenantSupabase(tenantId: string): Promise<SupabaseClient> {
  const result = await getPlatformSupabase()
    .from('tenant_integrations')
    .select('ciphertext,nonce,auth_tag,key_version,masked_project_ref,schema_version,status,updated_at,last_verified_at')
    .eq('tenant_id', tenantId)
    .eq('provider', 'supabase')
    .maybeSingle();
  if (result.error) throw platformStoreFailure('load the firm Supabase connection', result.error);

  const row = result.data as StoredIntegration | null;
  if (!row || row.status !== 'connected') {
    throw new HttpError(409, 'Connect and verify this firm’s Supabase project before using call and consultation records.');
  }

  const version = `${row.key_version}:${row.updated_at ?? row.last_verified_at ?? ''}`;
  const cached = clients.get(tenantId);
  if (cached?.version === version) return cached.client;

  const config = JSON.parse(decrypt({
    ciphertext: row.ciphertext,
    nonce: row.nonce,
    authTag: row.auth_tag,
  })) as { url: string; secretKey: string };
  const client = createServerSupabaseClient(config.url, config.secretKey);
  clients.set(tenantId, { version, client });
  return client;
}

export function invalidateTenantSupabase(tenantId: string): void {
  clients.delete(tenantId);
}


const SECRET_INTEGRATION_PROVIDERS = new Set(['gemini', 'cartesia', 'calcom', 'twilio']);

/** Store provider credentials as AES-256-GCM envelopes in the private platform database. */
export async function saveTenantIntegrationSecret(
  tenantId: string,
  provider: string,
  values: Record<string, string>,
): Promise<void> {
  if (!SECRET_INTEGRATION_PROVIDERS.has(provider)) {
    throw new HttpError(400, 'The requested provider integration is not supported.');
  }
  const safeValues: Record<string, string> = {};
  for (const [key, value] of Object.entries(values)) {
    if (!/^[a-z][a-zA-Z0-9_]{0,63}$/.test(key) || typeof value !== 'string' || value.length > 4096 || /[\\r\\n]/.test(value)) {
      throw new HttpError(400, 'The provider integration contains an invalid credential field.');
    }
    if (value.trim()) safeValues[key] = value.trim();
  }
  if (!Object.keys(safeValues).length) return;
  const envelope = encrypt(JSON.stringify(safeValues));
  const now = new Date().toISOString();
  const result = await getPlatformSupabase().from('tenant_integrations').upsert({
    tenant_id: tenantId,
    provider,
    status: 'connected',
    ciphertext: envelope.ciphertext,
    nonce: envelope.nonce,
    auth_tag: envelope.authTag,
    key_version: envelope.keyVersion,
    masked_project_ref: null,
    schema_version: null,
    last_verified_at: now,
    updated_at: now,
  }, { onConflict: 'tenant_id,provider' });
  if (result.error) throw platformStoreFailure('save the encrypted provider integration', result.error);
  await recordPlatformAuditEvent(tenantId, 'provider_integration_updated', { provider });
}

/** Decrypt one firm/provider credential envelope for a trusted server-side voice request only. */
export async function getTenantIntegrationSecret(
  tenantId: string,
  provider: string,
): Promise<Record<string, string> | null> {
  if (!SECRET_INTEGRATION_PROVIDERS.has(provider)) return null;
  const result = await getPlatformSupabase()
    .from('tenant_integrations')
    .select('ciphertext,nonce,auth_tag,status')
    .eq('tenant_id', tenantId)
    .eq('provider', provider)
    .maybeSingle();
  if (result.error) throw platformStoreFailure('load the encrypted provider integration', result.error);
  const row = result.data as { ciphertext?: string; nonce?: string; auth_tag?: string; status?: string } | null;
  if (!row || row.status !== 'connected' || !row.ciphertext || !row.nonce || !row.auth_tag) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(decrypt({ ciphertext: row.ciphertext, nonce: row.nonce, authTag: row.auth_tag }));
  } catch {
    throw new HttpError(503, 'The saved provider integration cannot be decrypted. Check the credential encryption key.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(503, 'The saved provider integration is invalid.');
  }
  return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

/** Delete a firm/provider envelope without affecting its operational call history. */
export async function deleteTenantIntegrationSecret(tenantId: string, provider: string): Promise<void> {
  if (!SECRET_INTEGRATION_PROVIDERS.has(provider)) return;
  const result = await getPlatformSupabase()
    .from('tenant_integrations')
    .delete()
    .eq('tenant_id', tenantId)
    .eq('provider', provider);
  if (result.error) throw platformStoreFailure('remove the encrypted provider integration', result.error);
  await recordPlatformAuditEvent(tenantId, 'provider_integration_removed', { provider });
}
