import { encryptTenantCredential, decryptTenantCredential } from './credential-encryption.js';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createServerSupabaseClient } from './supabase-server-client.js';
import { HttpError } from '../http.js';
import { getPlatformSupabase, writePlatformAuditEvent } from './platform-supabase.js';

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

function decrypt(row: { ciphertext: string; nonce: string; authTag: string; keyVersion: number }, tenantId: string): string {
  try {
    return decryptTenantCredential(row, tenantId);
  } catch {
    throw new HttpError(503, 'The saved firm Supabase connection cannot be decrypted. Check the original credential encryption key and do not rotate it until every legacy envelope has been upgraded.');
  }
}

export function validateSupabaseUrl(raw: string): { url: string; projectRef: string } {
  let parsed: URL;
  try { parsed = new URL(raw.trim()); } catch { throw new HttpError(400, 'Enter a valid Supabase project URL.'); }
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

async function getStoredIntegration(tenantId: string): Promise<StoredIntegration | null> {
  const { data, error } = await getPlatformSupabase()
    .from('tenant_integrations')
    .select('ciphertext,nonce,auth_tag,key_version,masked_project_ref,schema_version,status,updated_at,last_verified_at')
    .eq('tenant_id', tenantId)
    .eq('provider', 'supabase')
    .maybeSingle();
  if (error) {
    console.error('[tenant-database] integration lookup failed', {
      code: typeof error.code === 'string' ? error.code : 'unknown',
    });
    throw new HttpError(503, 'Could not load this firm’s encrypted database connection from the platform database. Check the platform database migration.');
  }
  return data as StoredIntegration | null;
}

export async function connectTenantSupabase(
  tenantId: string,
  rawUrl: string,
  rawKey: string,
): Promise<{ connected: boolean; projectRef: string; schemaVersion: number }> {
  const secretKey = rawKey.trim();
  if (!secretKey || secretKey.length > 4096 || /[\r\n]/.test(secretKey)) {
    throw new HttpError(400, 'Enter a valid Supabase secret key.');
  }
  const { url, projectRef } = validateSupabaseUrl(rawUrl);

  let response: Response;
  try {
    response = await fetch(`${url}/rest/v1/dentdesk_schema_version?select=version&limit=1`, {
      // New Supabase sb_secret_* keys are opaque API keys, not JWTs. Send them
      // through the apikey header. Legacy service_role JWT keys work there too.
      headers: { apikey: secretKey, accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
      redirect: 'error',
    });
  } catch {
    throw new HttpError(503, 'Could not reach this firm’s Supabase project. Check the project URL and network access, then retry.');
  }

  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new HttpError(400, 'Supabase rejected this key. Use the project secret key (sb_secret_*) or legacy service_role key, not a publishable/anon key.');
    }
    if (response.status === 404) {
      throw new HttpError(400, 'The DentDesk schema-version endpoint was not found. Apply the current firm database migration, then retry.');
    }
    throw new HttpError(502, `Firm Supabase verification failed with HTTP ${response.status}. Check the project URL, key and migration.`);
  }

  const rows: unknown = await response.json().catch(() => null);
  const row = Array.isArray(rows) ? rows[0] as Record<string, unknown> | undefined : undefined;
  const version = Number(row?.version);
  if (!Number.isInteger(version) || version < 1) {
    throw new HttpError(400, 'The DentDesk schema version table is missing or invalid. Apply the current firm database migration.');
  }

  // A schema marker alone is not enough: a partially applied migration could
  // leave it present while one of the operational tables is still missing.
  // Verify the exact tables used by the dashboard before saving this connection.
  const requiredTables = ['call_logs', 'conversation_messages', 'receptionist_appointments'] as const;
  let tableResponses: Response[];
  try {
    tableResponses = await Promise.all(requiredTables.map((table) => fetch(
      `${url}/rest/v1/${table}?select=id&limit=1`,
      {
        headers: { apikey: secretKey, accept: 'application/json' },
        signal: AbortSignal.timeout(8000),
        redirect: 'error',
      },
    )));
  } catch {
    throw new HttpError(503, 'Could not verify all firm database tables. Check project availability and network access, then retry.');
  }

  const failedTable = tableResponses.findIndex((tableResponse) => !tableResponse.ok);
  if (failedTable >= 0) {
    const failed = tableResponses[failedTable]!;
    if (failed.status === 401 || failed.status === 403) {
      throw new HttpError(400, 'Supabase rejected this key while verifying the operational tables. Use the project secret key or legacy service_role key.');
    }
    if (failed.status === 404 || failed.status === 400) {
      throw new HttpError(400, `The firm database is missing or has an outdated ${requiredTables[failedTable]} table. Apply the complete CounselDesk firm database migration, then retry.`);
    }
    throw new HttpError(502, `Firm database table verification failed with HTTP ${failed.status}. Check the migration and project configuration.`);
  }

  // Store a fresh authenticated envelope in the platform database. Neither the
  // plaintext Supabase key nor its Authorization header is sent to a firm agent.
  const envelope = encryptTenantCredential(JSON.stringify({ url, secretKey }), tenantId);
  const now = new Date().toISOString();
  const maskedProjectRef = `${projectRef.slice(0, 5)}…${projectRef.slice(-4)}`;
  const { error } = await getPlatformSupabase()
    .from('tenant_integrations')
    .upsert({
      tenant_id: tenantId,
      provider: 'supabase',
      status: 'connected',
      ciphertext: envelope.ciphertext,
      nonce: envelope.nonce,
      auth_tag: envelope.authTag,
      key_version: envelope.keyVersion,
      masked_project_ref: maskedProjectRef,
      schema_version: version,
      last_verified_at: now,
      updated_at: now,
    }, { onConflict: 'tenant_id,provider' });
  if (error) {
    console.error('[tenant-database] encrypted credential save failed', {
      code: typeof error.code === 'string' ? error.code : 'unknown',
    });
    throw new HttpError(503, 'Supabase was verified, but its encrypted connection could not be saved in the platform database. Apply the platform integration migration and retry.');
  }

  clients.delete(tenantId);
  await writePlatformAuditEvent(tenantId, 'integration.supabase.connected', {
    maskedProjectRef,
    schemaVersion: version,
  });
  return { connected: true, projectRef: maskedProjectRef, schemaVersion: version };
}

export async function disconnectTenantSupabase(tenantId: string): Promise<void> {
  const { error } = await getPlatformSupabase()
    .from('tenant_integrations')
    .delete()
    .eq('tenant_id', tenantId)
    .eq('provider', 'supabase');
  if (error) {
    console.error('[tenant-database] credential disconnect failed', {
      code: typeof error.code === 'string' ? error.code : 'unknown',
    });
    throw new HttpError(503, 'Could not disconnect this firm’s Supabase project from the platform database.');
  }
  clients.delete(tenantId);
  await writePlatformAuditEvent(tenantId, 'integration.supabase.disconnected');
}

export async function getTenantSupabaseStatus(tenantId: string): Promise<{
  configured: boolean;
  projectRef?: string;
  schemaVersion?: number;
  lastVerifiedAt?: string;
}> {
  const row = await getStoredIntegration(tenantId);
  if (!row || row.status !== 'connected') return { configured: false };
  return {
    configured: true,
    projectRef: row.masked_project_ref,
    schemaVersion: Number(row.schema_version ?? 0),
    lastVerifiedAt: typeof row.last_verified_at === 'string' ? row.last_verified_at : undefined,
  };
}

const clients = new Map<string, { version: string; client: SupabaseClient }>();

export async function getTenantSupabase(tenantId: string): Promise<SupabaseClient> {
  const row = await getStoredIntegration(tenantId);
  if (!row || row.status !== 'connected' || !row.ciphertext || !row.nonce || !row.auth_tag) {
    throw new HttpError(409, 'Connect and verify this firm’s Supabase project before using its call and consultation records.');
  }

  // Include the random nonce so two rotations in the same timestamp tick still
  // produce distinct cache versions.
  const cachedVersion = `${row.key_version}:${row.updated_at ?? row.last_verified_at ?? ''}:${row.nonce}`;
  const cached = clients.get(tenantId);
  if (row.key_version >= 2 && cached?.version === cachedVersion) return cached.client;

  const config = JSON.parse(decrypt({
    ciphertext: row.ciphertext,
    nonce: row.nonce,
    authTag: row.auth_tag,
    keyVersion: row.key_version,
  }, tenantId)) as { url: string; secretKey: string };
  const validated = validateSupabaseUrl(config.url);
  if (!config.secretKey || config.secretKey.length > 4096) {
    throw new HttpError(503, 'The saved firm Supabase credential is invalid. Reconnect this firm’s database.');
  }

  let version = cachedVersion;
  if (row.key_version === 1) {
    // Legacy D1 envelopes used AES-GCM without AAD. Keep them readable during
    // migration, then rewrite once into the tenant-bound v2 envelope. The
    // original encryption key must remain configured until all old rows upgrade.
    const upgraded = encryptTenantCredential(JSON.stringify({ url: validated.url, secretKey: config.secretKey }), tenantId);
    const now = new Date().toISOString();
    const { data, error } = await getPlatformSupabase()
      .from('tenant_integrations')
      .update({
        ciphertext: upgraded.ciphertext,
        nonce: upgraded.nonce,
        auth_tag: upgraded.authTag,
        key_version: upgraded.keyVersion,
        updated_at: now,
      })
      .eq('tenant_id', tenantId)
      .eq('provider', 'supabase')
      // Compare-and-set: never overwrite a newly rotated v2 key with a stale
      // v1 credential that another request decrypted before the rotation.
      .eq('key_version', 1)
      .eq('ciphertext', row.ciphertext)
      .eq('nonce', row.nonce)
      .select('tenant_id')
      .maybeSingle();
    if (error) {
      console.error('[tenant-database] legacy credential envelope upgrade failed', {
        code: typeof error.code === 'string' ? error.code : 'unknown',
      });
    } else if (!data) {
      throw new HttpError(409, 'This firm’s Supabase connection changed while it was being loaded. Refresh the workspace and retry.');
    } else {
      version = `${upgraded.keyVersion}:${now}:${upgraded.nonce}`;
      await writePlatformAuditEvent(tenantId, 'integration.supabase.envelope_upgraded');
    }
  }

  const client = createServerSupabaseClient(validated.url, config.secretKey);
  // If the legacy upgrade failed transiently, do not cache version 1: retry the
  // re-encryption on the next operation rather than leaving an old envelope.
  if (row.key_version >= 2 || version.startsWith('2:')) {
    clients.set(tenantId, { version, client });
  }
  return client;
}

export function invalidateTenantSupabase(tenantId: string): void {
  clients.delete(tenantId);
}
