import type {} from '../express.js';
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import type { Request, Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import { HttpError } from '../http.js';
import { sessionSigningKey } from '../config.js';
import { currentRequest } from '../request-context.js';
import { createServerSupabaseClient } from './supabase-server-client.js';
import { TENANT_MIGRATIONS } from './tenant-migrations.js';
import { deleteTenantConnectionRecord, getTenantConnectionRecord, getTenantRegistrySnapshotRecord, isTenantConnectionDisabled, saveTenantConnectionRecord, saveTenantRegistrySnapshotRecord } from './tenant-registry.js';

type TenantConnection = {
  tenantId: string;
  url: string;
  secretKey: string;
  projectRef: string;
  schemaVersion: number;
  verifiedAt: string;
};
type CachedClient = { cookieFingerprint: string; client: SupabaseClient; connection: TenantConnection };
type RequestWithTenantCookies = Request & { cookies?: Record<string, string> };
type TenantCookieOptions = {
  httpOnly: boolean;
  secure: boolean;
  sameSite: 'lax';
  path: string;
  maxAge?: number;
};
type ResponseWithTenantCookies = {
  cookie(name: string, value: string, options: TenantCookieOptions): unknown;
  clearCookie(name: string, options: TenantCookieOptions): unknown;
  setHeader(name: string, value: string): unknown;
};

const clients = new Map<string, CachedClient>();
const SECRET_INTEGRATION_PROVIDERS = new Set(['gemini', 'cartesia', 'calcom', 'twilio']);
const COOKIE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const VOICE_REQUIRED_SCHEMA_VERSION = 3;

export function isVoiceDatabaseSchemaReady(schemaVersion: number | undefined): boolean {
  return typeof schemaVersion === 'number'
    && Number.isInteger(schemaVersion)
    && schemaVersion >= VOICE_REQUIRED_SCHEMA_VERSION;
}

export function tenantConnectionCookieName(tenantId: string): string {
  if (!UUID_RE.test(tenantId)) throw new HttpError(400, 'Firm identifier is invalid.');
  return `counseldesk_tenant_${tenantId.toLowerCase()}`;
}

function tenantConnectionCookiePath(tenantId: string): string {
  return `/api/tenants/${tenantId.toLowerCase()}`;
}

/** Build PostgREST headers for both new Supabase API keys and legacy JWT service-role keys. */
function firmProjectApiHeaders(secretKey: string): Record<string, string> {
  const headers: Record<string, string> = {
    apikey: secretKey,
    accept: 'application/json',
  };
  // New sb_secret_* keys are opaque API keys; legacy service_role keys are JWTs
  // and must also be supplied as the PostgREST Authorization bearer identity.
  if (!secretKey.startsWith('sb_secret_')) {
    headers.Authorization = `Bearer ${secretKey}`;
  }
  return headers;
}

function secureRequest(req?: Request): boolean {
  const requestWithOrigin = req as (Request & { get?: (name: string) => string | undefined }) | undefined;
  return Boolean(requestWithOrigin?.get?.('origin')?.startsWith('https://') || process.env.APP_PUBLIC_URL?.startsWith('https://') || process.env.VERCEL_URL);
}

function legacyCookieKey(tenantId: string): Buffer {
  // V1 cookies were coupled to the dashboard session secret. Keep this
  // derivation only so cookies continue to work until that secret is rotated.
  return Buffer.from(hkdfSync(
    'sha256',
    sessionSigningKey(),
    Buffer.from(tenantId.toLowerCase(), 'utf8'),
    Buffer.from('counseldesk-tenant-connection-cookie-v1', 'utf8'),
    32,
  ));
}

function cookieKey(tenantId: string): Buffer {
  // Connection cookies must survive dashboard session rotation. Use the
  // separate, stable tenant-credential encryption key for V2.
  return Buffer.from(hkdfSync(
    'sha256',
    credentialEncryptionKey(),
    Buffer.from(tenantId.toLowerCase(), 'utf8'),
    Buffer.from('counseldesk-tenant-connection-cookie-v2', 'utf8'),
    32,
  ));
}

function encryptConnection(connection: TenantConnection): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', cookieKey(connection.tenantId), nonce);
  cipher.setAAD(Buffer.from(`tenant:${connection.tenantId.toLowerCase()}:v2`, 'utf8'));
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(connection), 'utf8'),
    cipher.final(),
  ]);
  return [
    'v2',
    nonce.toString('base64url'),
    ciphertext.toString('base64url'),
    cipher.getAuthTag().toString('base64url'),
  ].join('.');
}

function decryptConnection(tenantId: string, encoded: string): TenantConnection {
  try {
    const [version, nonceValue, ciphertextValue, authTagValue, ...extra] = encoded.split('.');
    if (!['v1', 'v2'].includes(version ?? '') || !nonceValue || !ciphertextValue || !authTagValue || extra.length) {
      throw new Error('format');
    }
    const nonce = Buffer.from(nonceValue, 'base64url');
    const ciphertext = Buffer.from(ciphertextValue, 'base64url');
    const decipher = createDecipheriv(
      'aes-256-gcm',
      version === 'v1' ? legacyCookieKey(tenantId) : cookieKey(tenantId),
      nonce,
    );
    decipher.setAAD(Buffer.from(
      version === 'v1' ? `tenant:${tenantId.toLowerCase()}` : `tenant:${tenantId.toLowerCase()}:v2`,
      'utf8',
    ));
    decipher.setAuthTag(Buffer.from(authTagValue, 'base64url'));
    const parsed = JSON.parse(Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')) as TenantConnection;
    if (
      parsed.tenantId?.toLowerCase() !== tenantId.toLowerCase() ||
      typeof parsed.url !== 'string' ||
      typeof parsed.secretKey !== 'string' ||
      typeof parsed.projectRef !== 'string' ||
      !Number.isInteger(parsed.schemaVersion) ||
      parsed.schemaVersion < 2
    ) throw new Error('claims');
    return parsed;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(
      401,
      'This firm’s saved Supabase connection cannot be decrypted. Sign in again if your dashboard session expired, then reconnect the firm’s existing Supabase project in Provider Connections. Reconnecting does not delete the firm’s database or its records.',
    );
  }
}

/**
 * The shared registry is authoritative. A browser cookie is accepted only as a
 * one-time migration path for firms created before the shared registry existed.
 */
async function loadTenantConnectionRecord(tenantId: string): Promise<string | null> {
  const stored = await getTenantConnectionRecord(tenantId);
  if (stored) {
    decryptConnection(tenantId, stored);
    return stored;
  }
  // Explicit shared disconnects are authoritative. Never re-import an old
  // per-device cookie after the firm has been disconnected application-wide.
  if (await isTenantConnectionDisabled(tenantId)) return null;
  const requestWithCookies = currentRequest() as RequestWithTenantCookies | undefined;
  const legacy = requestWithCookies?.cookies?.[tenantConnectionCookieName(tenantId)];
  if (!legacy || typeof legacy !== 'string') return null;
  const connection = decryptConnection(tenantId, legacy);
  if (legacy.startsWith('v1.')) {
    // V1 records use DASHBOARD_SESSION_SECRET. Re-encrypt them immediately
    // with the stable TENANT_CREDENTIAL_ENCRYPTION_KEY before central storage,
    // so a later dashboard-session rotation cannot strand the firm connection.
    await migrateLegacyTenantConnection(tenantId, legacy);
    const migrated = await getTenantConnectionRecord(tenantId);
    if (!migrated || !migrated.startsWith('v2.')) {
      throw new HttpError(503, 'The legacy firm connection could not be migrated to central encryption. Reconnect the firm in Provider Connections.');
    }
    return migrated;
  }
  await saveTenantConnectionRecord(tenantId, legacy);
  return legacy;
}

/** Import a pre-registry connection from the current browser and verify it before sharing it. */
export async function migrateLegacyTenantConnection(tenantId: string, encoded: string): Promise<void> {
  const connection = decryptConnection(tenantId, encoded);
  const schemaVersion = await verifyFirmProject(connection.url, connection.secretKey);
  const refreshed = encryptConnection({
    ...connection,
    schemaVersion,
    verifiedAt: new Date().toISOString(),
  });
  await saveTenantConnectionRecord(tenantId, refreshed);
}

function safeTenantDirectorySnapshot(tenantId: string, value: unknown): Record<string, unknown> {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const name = typeof source.name === 'string' && source.name.trim() ? source.name.trim().slice(0, 160) : `Firm ${tenantId.slice(0, 8)}`;
  const slug = typeof source.slug === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(source.slug) ? source.slug : `firm-${tenantId.slice(0, 8)}`;
  const businessType = source.business_type === 'water_leak_repair' ? 'water_leak_repair' : 'law_firm';
  const timezone = typeof source.timezone === 'string' && source.timezone.length <= 80 ? source.timezone : 'America/New_York';
  return {
    id: tenantId.toLowerCase(),
    slug,
    name,
    business_type: businessType,
    is_active: source.is_active !== false,
    timezone,
    // The registry deliberately contains no knowledge base, legal intake text,
    // caller records, provider credentials, or other firm operational data.
    // It stores just enough for a safe directory placeholder while the firm's
    // own Supabase project remains the authoritative source.
    receptionist_config: { firm_name: name, profile_needs_setup: true },
    integration_status: {},
  };
}

/** Store only minimal encrypted directory metadata, not the firm's receptionist knowledge base. */
export async function saveTenantRegistrySnapshot(tenantId: string, snapshot: Record<string, unknown>): Promise<void> {
  const safeSnapshot = safeTenantDirectorySnapshot(tenantId, snapshot);
  const envelope = encryptSecret(JSON.stringify({ tenantId: tenantId.toLowerCase(), snapshot: safeSnapshot }));
  await saveTenantRegistrySnapshotRecord(tenantId, JSON.stringify(envelope));
}

export async function getTenantRegistrySnapshot(tenantId: string): Promise<Record<string, unknown> | null> {
  const encoded = await getTenantRegistrySnapshotRecord(tenantId);
  if (!encoded) return null;
  try {
    const envelope = JSON.parse(encoded) as { ciphertext: string; nonce: string; authTag: string };
    const decoded = JSON.parse(decryptSecret(envelope)) as { tenantId?: string; snapshot?: unknown };
    if (decoded.tenantId?.toLowerCase() !== tenantId.toLowerCase() || !decoded.snapshot || typeof decoded.snapshot !== 'object' || Array.isArray(decoded.snapshot)) {
      throw new Error('claims');
    }
    return safeTenantDirectorySnapshot(tenantId, decoded.snapshot);
  } catch {
    throw new HttpError(503, 'The saved firm directory record cannot be decrypted. Check TENANT_CREDENTIAL_ENCRYPTION_KEY before reconnecting.');
  }
}

function credentialEncryptionKey(): Buffer {
  const value = process.env.TENANT_CREDENTIAL_ENCRYPTION_KEY?.trim() ?? '';
  if (!/^[0-9a-f]{64}$/i.test(value)) {
    throw new HttpError(503, 'TENANT_CREDENTIAL_ENCRYPTION_KEY must be configured as 64 hexadecimal characters.');
  }
  return Buffer.from(value, 'hex');
}

function encryptSecret(value: string): { ciphertext: string; nonce: string; authTag: string; keyVersion: number } {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', credentialEncryptionKey(), nonce);
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return {
    ciphertext: ciphertext.toString('base64url'),
    nonce: nonce.toString('base64url'),
    authTag: cipher.getAuthTag().toString('base64url'),
    keyVersion: 1,
  };
}

function decryptSecret(row: { ciphertext: string; nonce: string; authTag: string }): string {
  try {
    const decipher = createDecipheriv('aes-256-gcm', credentialEncryptionKey(), Buffer.from(row.nonce, 'base64url'));
    decipher.setAuthTag(Buffer.from(row.authTag, 'base64url'));
    return Buffer.concat([
      decipher.update(Buffer.from(row.ciphertext, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    throw new HttpError(503, 'The saved provider credential cannot be decrypted. Check TENANT_CREDENTIAL_ENCRYPTION_KEY.');
  }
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

export async function discoverExistingTenantWorkspace(
  rawUrl: string,
  rawKey: string,
): Promise<{ tenantId: string; projectRef: string; schemaVersion: number }> {
  const secretKey = rawKey.trim();
  if (!secretKey || secretKey.length > 3000 || /[\r\n]/.test(secretKey) || secretKey.startsWith('sb_publishable_')) {
    throw new HttpError(400, 'Enter a Supabase project secret/service-role key, not a publishable or anon key.');
  }
  const { url, projectRef } = validateSupabaseUrl(rawUrl);
  const schemaVersion = await verifyFirmProject(url, secretKey);
  const client = createServerSupabaseClient(url, secretKey);
  const existing = await client.from('dentdesk_firm').select('id').limit(2);
  if (existing.error) {
    console.error('[tenant-db] existing workspace discovery failed', { code: existing.error.code ?? 'unknown' });
    throw new HttpError(400, 'This Supabase project has not been provisioned for CounselDesk. To create a new receptionist, use Add Law Firm and provide a Supabase Management API token for automatic setup. To reconnect an existing clinic, use Connect existing clinic and provide a one-time Management API token to apply any missing migrations.');
  }
  const existingRows = existing.data ?? [];
  if (existingRows.length > 1) {
    throw new HttpError(409, 'This Supabase project contains more than one CounselDesk workspace. Each clinic must use its own Supabase project.');
  }
  if (existingRows.length === 1) {
    const tenantId = String((existingRows[0] as Record<string, unknown>).id ?? '');
    if (!UUID_RE.test(tenantId)) throw new HttpError(503, 'The CounselDesk workspace in this project has an invalid identifier.');
    return { tenantId: tenantId.toLowerCase(), projectRef, schemaVersion };
  }

  // Older clinic projects contain operational rows but may not yet have a
  // dentdesk_firm row. Recover the original clinic UUID from those clinic-owned
  // records before creating a small profile placeholder; this keeps their old
  // call/consultation rows attached to the same tenant ID.
  const [calls, appointments, messages] = await Promise.all([
    client.from('call_logs').select('tenant_id').limit(5000),
    client.from('receptionist_appointments').select('tenant_id').limit(5000),
    client.from('conversation_messages').select('tenant_id').limit(5000),
  ]);
  const failed = [calls, appointments, messages].find((result) => result.error);
  if (failed?.error) {
    console.error('[tenant-db] legacy tenant ID recovery failed', { code: failed.error.code ?? 'unknown' });
    throw new HttpError(503, 'Could not inspect this clinic’s existing operational records. Verify migration 0001 and reconnect.');
  }
  const recoveredIds = new Set(
    [...(calls.data ?? []), ...(appointments.data ?? []), ...(messages.data ?? [])]
      .map((row) => String((row as Record<string, unknown>).tenant_id ?? '').toLowerCase())
      .filter((id) => UUID_RE.test(id)),
  );
  if (recoveredIds.size > 1) {
    throw new HttpError(409, 'This Supabase project contains operational records for multiple clinic IDs. It cannot be connected as a single-clinic database.');
  }
  if (recoveredIds.size === 0) {
    throw new HttpError(404, 'No CounselDesk workspace or existing clinic records were found in this project. Use Add new clinic only when creating a new clinic.');
  }

  const tenantId = [...recoveredIds][0]!;
  const placeholderName = `Clinic ${projectRef.slice(0, 6)}`;
  const seeded = await client.from('dentdesk_firm').insert({
    id: tenantId,
    slug: `clinic-${projectRef}`,
    name: placeholderName,
    business_type: 'law_firm',
    is_active: true,
    timezone: 'America/New_York',
    receptionist_config: {
      firm_name: placeholderName,
      greeting: 'Thank you for calling. How can I help you today?',
      practice_areas: [],
      jurisdictions: [],
      knowledge_base: '',
      faqs: [],
      working_hours: {},
      voice_output_mode: 'native',
      profile_needs_setup: true,
    },
    integration_status: {},
  }).select('id').single();
  if (seeded.error) {
    console.error('[tenant-db] legacy clinic workspace recovery failed', { code: seeded.error.code ?? 'unknown' });
    throw new HttpError(503, 'Recovered the existing clinic ID but could not create its workspace profile. Check migration 0002 and try again.');
  }
  return { tenantId, projectRef, schemaVersion };
}

async function verifyFirmProject(url: string, secretKey: string): Promise<number> {
  let response: globalThis.Response;
  try {
    response = await fetch(`${url}/rest/v1/dentdesk_schema_version?select=version&order=version.desc&limit=1`, {
      // New sb_secret_* keys are API keys, not JWTs. Send them only in apikey.
      headers: firmProjectApiHeaders(secretKey),
      signal: AbortSignal.timeout(8000),
      redirect: 'error',
    });
  } catch {
    throw new HttpError(503, 'Could not reach this firm Supabase project. Check the project URL and network access, then retry.');
  }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new HttpError(400, 'Supabase rejected this key. Use the project secret key (sb_secret_*) or legacy service_role key, not a publishable/anon key.');
    }
    if (response.status === 404) {
      throw new HttpError(400, 'This Supabase project has not been provisioned for CounselDesk. For a new receptionist, use Add Law Firm with a Supabase Management API token; for an existing clinic, use Connect existing clinic with a one-time Management API token to apply any missing migration.');
    }
    throw new HttpError(502, `Firm Supabase project verification failed with HTTP ${response.status}. Check its URL, key and migrations.`);
  }
  const rows: unknown = await response.json().catch(() => null);
  const row = Array.isArray(rows) ? rows[0] as Record<string, unknown> | undefined : undefined;
  const version = Number(row?.version);
  if (!Number.isInteger(version) || version < 2) {
    throw new HttpError(400, 'This Supabase project has only a partial CounselDesk schema. To finish provisioning a new firm, use Add Law Firm with a Supabase Management API token. For an existing clinic, apply migration 0002 before reconnecting.');
  }
  return version;
}

function migrationFailureDetails(payload: unknown, secrets: string[]): { message: string; code?: string } {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { message: '' };
  const value = payload as Record<string, unknown>;
  const nested = value.error && typeof value.error === 'object' && !Array.isArray(value.error)
    ? value.error as Record<string, unknown>
    : undefined;
  const candidates = [
    value.message,
    typeof value.error === 'string' ? value.error : nested?.message,
    value.details,
    value.hint,
  ];
  const message = candidates
    .filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
    .map((item) => {
      let safe = item.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
      for (const secret of secrets) if (secret) safe = safe.split(secret).join('[redacted]');
      return safe;
    })
    .join(' · ')
    .slice(0, 600);
  const rawCode = typeof value.code === 'string' ? value.code : nested?.code;
  const code = typeof rawCode === 'string' && /^[0-9A-Z]{5}$/i.test(rawCode) ? rawCode : undefined;
  return { message, ...(code ? { code } : {}) };
}

/**
 * Install the three CounselDesk schema migrations in a connected firm project.
 * The Supabase project API key cannot execute DDL. The project-scoped Management API
 * token is used only for these migration requests and is never persisted.
 */
export async function applyTenantMigrations(
  rawUrl: string,
  rawKey: string,
  rawManagementToken: string,
): Promise<{ schemaVersion: number; appliedMigrations: string[] }> {
  const secretKey = rawKey.trim();
  if (!secretKey || secretKey.length > 3000 || /[\r\n]/.test(secretKey) || secretKey.startsWith('sb_publishable_')) {
    throw new HttpError(400, 'Enter a Supabase project secret/service-role key, not a publishable or anon key.');
  }
  const { url, projectRef } = validateSupabaseUrl(rawUrl);

  let currentVersion = 0;
  try {
    const schemaResponse = await fetch(`${url}/rest/v1/dentdesk_schema_version?select=version&order=version.desc&limit=1`, {
      headers: firmProjectApiHeaders(secretKey),
      signal: AbortSignal.timeout(8000),
      redirect: 'error',
    });
    if (schemaResponse.status === 401 || schemaResponse.status === 403) {
      throw new HttpError(400, 'Supabase rejected this key. Use the project secret key (sb_secret_*) or legacy service_role key, not a publishable/anon key.');
    }
    if (schemaResponse.status !== 404 && !schemaResponse.ok) {
      throw new HttpError(502, `Could not inspect the firm database (HTTP ${schemaResponse.status}). Check the project URL and API key.`);
    }
    if (schemaResponse.ok) {
      const rows: unknown = await schemaResponse.json().catch(() => null);
      if (!Array.isArray(rows)) throw new HttpError(502, 'Supabase returned an invalid schema-version response.');
      const latest = rows[0] as Record<string, unknown> | undefined;
      currentVersion = latest ? Number(latest.version) : 0;
      if (!Number.isInteger(currentVersion) || currentVersion < 0) {
        throw new HttpError(502, 'The firm database returned an invalid CounselDesk schema version.');
      }
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(503, 'Could not reach this firm Supabase project to inspect its schema. Check its URL and network access.');
  }

  if (currentVersion >= 3) return { schemaVersion: currentVersion, appliedMigrations: [] };

  const managementToken = rawManagementToken.trim();
  if (!managementToken || managementToken.length > 512 || /[\r\n]/.test(managementToken)) {
    throw new HttpError(
      400,
      'This Supabase project is reachable, but it does not contain the CounselDesk schema. Add a Supabase Management API token with database_migrations_read and database_migrations_write permissions so CounselDesk can install its three migrations automatically.',
    );
  }

  const managementHeaders = {
    Authorization: `Bearer ${managementToken}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };
  const historyUrl = `https://api.supabase.com/v1/projects/${encodeURIComponent(projectRef)}/database/migrations`;
  let historyResponse: globalThis.Response;
  try {
    historyResponse = await fetch(historyUrl, {
      method: 'GET',
      headers: managementHeaders,
      signal: AbortSignal.timeout(15000),
      redirect: 'error',
    });
  } catch {
    throw new HttpError(503, 'Could not reach the Supabase Management API to install the firm schema. Check the network and try again.');
  }
  if (historyResponse.status === 401 || historyResponse.status === 403) {
    throw new HttpError(403, 'The Supabase Management API token is invalid or lacks access to this project. Grant database_migrations_read and database_migrations_write permissions, then retry.');
  }
  if (!historyResponse.ok) {
    throw new HttpError(502, `Supabase could not read migration history (HTTP ${historyResponse.status}). No firm workspace was created.`);
  }
  const historyPayload: unknown = await historyResponse.json().catch(() => null);
  if (!Array.isArray(historyPayload)) {
    throw new HttpError(502, 'Supabase returned an invalid migration-history response. No firm workspace was created.');
  }
  const migrationHistory = historyPayload
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item) => ({
      version: typeof item.version === 'string' ? item.version : '',
      name: typeof item.name === 'string' ? item.name : '',
    }));

  // Supabase guarantees migration.version but its response schema makes name
  // optional. Match the timestamp version first, and use the full name as an
  // additional guard. The schema-version marker is intentionally not used:
  // migration 0001 inserts it before the rest of its idempotent DDL completes.
  const requiredMigrations = TENANT_MIGRATIONS.filter((migration) => {
    const version = migration.name.split('_', 1)[0] ?? '';
    return !migrationHistory.some((applied) =>
      applied.version === version || applied.name === migration.name
    );
  });
  const appliedMigrations: string[] = [];
  for (const migration of requiredMigrations) {
    let response: globalThis.Response;
    try {
      response = await fetch(historyUrl, {
        method: 'POST',
        headers: managementHeaders,
        body: JSON.stringify({ name: migration.name, query: migration.sql }),
        signal: AbortSignal.timeout(30000),
        redirect: 'error',
      });
    } catch {
      throw new HttpError(503, `The ${migration.name} migration could not reach Supabase. Retry creation; completed migrations will not be applied twice.`);
    }
    if (response.status === 401 || response.status === 403) {
      throw new HttpError(403, 'Supabase rejected the Management API token while applying the firm schema. Check its database_migrations_write permission.');
    }
    if (!response.ok) {
      const failurePayload: unknown = await response.json().catch(() => null);
      const failure = migrationFailureDetails(failurePayload, [managementToken, secretKey]);
      const sqlCode = failure.code ? `, PostgreSQL ${failure.code}` : '';
      const sqlMessage = failure.message ? `: ${failure.message}` : '';
      throw new HttpError(
        502,
        `Supabase rejected the ${migration.name} migration (HTTP ${response.status}${sqlCode})${sqlMessage}. No receptionist was created. Check migration history before retrying.`,
      );
    }
    appliedMigrations.push(migration.name);
  }

  const schemaVersion = await verifyFirmProject(url, secretKey);
  if (schemaVersion < 3) {
    throw new HttpError(502, 'The firm database migration history was updated, but schema version 3 could not be verified. No new workspace was created. Check the migration history and retry.');
  }
  return { schemaVersion, appliedMigrations };
}

export async function connectTenantSupabase(
  tenantId: string,
  rawUrl: string,
  rawKey: string,
  req: Request,
  res: Response,
): Promise<{ connected: boolean; projectRef: string; schemaVersion: number; lastVerifiedAt: string }> {
  const secretKey = rawKey.trim();
  if (!secretKey || secretKey.length > 3000 || /[\r\n]/.test(secretKey) || secretKey.startsWith('sb_publishable_')) {
    throw new HttpError(400, 'Enter a Supabase project secret/service-role key, not a publishable or anon key.');
  }
  const { url, projectRef } = validateSupabaseUrl(rawUrl);
  const schemaVersion = await verifyFirmProject(url, secretKey);
  const verifiedAt = new Date().toISOString();
  const connection: TenantConnection = { tenantId, url, secretKey, projectRef, schemaVersion, verifiedAt };
  // The complete encrypted firm connection exists only in the central registry.
  // Do not issue or refresh a per-firm connection cookie on new connections.
  const encryptedConnection = encryptConnection(connection);
  await saveTenantConnectionRecord(tenantId, encryptedConnection);

  const name = tenantConnectionCookieName(tenantId);
  const responseWithCookies = res as unknown as ResponseWithTenantCookies;
  const requestWithCookies = req as RequestWithTenantCookies;
  if (requestWithCookies.cookies?.[name]) {
    responseWithCookies.clearCookie(name, {
      httpOnly: true,
      secure: secureRequest(req),
      sameSite: 'lax',
      path: tenantConnectionCookiePath(tenantId),
    });
    delete requestWithCookies.cookies[name];
  }
  const client = createServerSupabaseClient(url, secretKey);
  clients.set(tenantId, {
    cookieFingerprint: createHash('sha256').update(encryptedConnection).digest('hex'),
    client,
    connection,
  });
  responseWithCookies.setHeader('Cache-Control', 'no-store');
  return {
    connected: true,
    projectRef: `${projectRef.slice(0, 5)}…${projectRef.slice(-4)}`,
    schemaVersion,
    lastVerifiedAt: verifiedAt,
  };
}


/**
 * Upgrade the database behind the current firm connection without asking the
 * operator to paste its project URL or secret key again. The Management API
 * token is used only for this request and is never written to the cookie/DB.
 */
export async function upgradeTenantSupabaseSchema(
  tenantId: string,
  rawManagementToken: string,
  req: Request,
  res: Response,
): Promise<{ schemaVersion: number; projectRef: string; appliedMigrations: string[] }> {
  const encoded = await loadTenantConnectionRecord(tenantId);
  if (!encoded) throw new HttpError(409, 'Reconnect this firm’s existing Supabase project before upgrading its schema.');
  const connection = decryptConnection(tenantId, encoded);
  const migration = await applyTenantMigrations(
    connection.url,
    connection.secretKey,
    rawManagementToken,
  );
  // Re-verify the live schema and reissue the connection cookie with the new
  // version marker. This is also a guard against a partially applied upgrade.
  const refreshed = await connectTenantSupabase(
    tenantId,
    connection.url,
    connection.secretKey,
    req,
    res,
  );
  if (refreshed.schemaVersion < VOICE_REQUIRED_SCHEMA_VERSION) {
    throw new HttpError(
      503,
      `The firm database is still at schema version ${refreshed.schemaVersion}. The migration did not reach v${VOICE_REQUIRED_SCHEMA_VERSION}; review Supabase migration history before retrying.`,
    );
  }
  return {
    schemaVersion: refreshed.schemaVersion,
    projectRef: refreshed.projectRef,
    appliedMigrations: migration.appliedMigrations,
  };
}

export async function getTenantSupabaseConnectionCookie(tenantId: string): Promise<string> {
  const encoded = await loadTenantConnectionRecord(tenantId);
  if (!encoded) {
    throw new HttpError(409, 'Connect this firm’s own Supabase project before starting a voice session.');
  }
  // This encrypted, tenant-bound value is included only in a short-lived signed voice token.
  return encoded;
}

export async function getTenantSupabase(tenantId: string): Promise<SupabaseClient> {
  const encoded = await loadTenantConnectionRecord(tenantId);
  if (!encoded) {
    throw new HttpError(409, 'Connect this firm’s own Supabase project in Provider Connections before using this workspace.');
  }
  const fingerprint = createHash('sha256').update(encoded).digest('hex');
  const cached = clients.get(tenantId);
  if (cached?.cookieFingerprint === fingerprint) return cached.client;

  const connection = decryptConnection(tenantId, encoded);
  const client = createServerSupabaseClient(connection.url, connection.secretKey);
  clients.set(tenantId, { cookieFingerprint: fingerprint, client, connection });
  return client;
}

export async function getTenantSupabaseStatus(tenantId: string): Promise<{
  configured: boolean;
  projectRef?: string;
  schemaVersion?: number;
  lastVerifiedAt?: string;
}> {
  const cookieValue = await loadTenantConnectionRecord(tenantId);
  if (!cookieValue) return { configured: false };
  const connection = decryptConnection(tenantId, cookieValue);
  const result = await (await getTenantSupabase(tenantId))
    .from('dentdesk_schema_version')
    .select('version')
    .order('version', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (result.error || !result.data || Number(result.data.version) < 2) {
    throw new HttpError(503, 'This clinic’s Supabase project could not be verified. Check the project status and clinic migrations.');
  }
  return {
    configured: true,
    projectRef: `${connection.projectRef.slice(0, 5)}…${connection.projectRef.slice(-4)}`,
    schemaVersion: Number(result.data.version),
    lastVerifiedAt: connection.verifiedAt,
  };
}

export async function disconnectTenantSupabase(tenantId: string, req: Request, res: Response): Promise<void> {
  // This is now a shared disconnect: it removes the central credential for all devices.
  await deleteTenantConnectionRecord(tenantId);
  const name = tenantConnectionCookieName(tenantId);
  const responseWithCookies = res as unknown as ResponseWithTenantCookies;
  responseWithCookies.clearCookie(name, {
    httpOnly: true,
    secure: secureRequest(req),
    sameSite: 'lax',
    path: tenantConnectionCookiePath(tenantId),
  });
  const requestWithCookies = req as RequestWithTenantCookies;
  if (requestWithCookies.cookies) delete requestWithCookies.cookies[name];
  clients.delete(tenantId);
}

export async function saveTenantIntegrationSecret(
  tenantId: string,
  provider: string,
  values: Record<string, string>,
): Promise<void> {
  if (!SECRET_INTEGRATION_PROVIDERS.has(provider)) throw new HttpError(400, 'The requested provider integration is not supported.');
  const safeValues: Record<string, string> = {};
  for (const [key, value] of Object.entries(values)) {
    if (!/^[a-z][a-zA-Z0-9_]{0,63}$/.test(key) || typeof value !== 'string' || value.length > 4096 || /[\r\n]/.test(value)) {
      throw new HttpError(400, 'The provider integration contains an invalid credential field.');
    }
    if (value.trim()) safeValues[key] = value.trim();
  }
  if (!Object.keys(safeValues).length) return;
  const envelope = encryptSecret(JSON.stringify(safeValues));
  const now = new Date().toISOString();
  const result = await (await getTenantSupabase(tenantId)).from('dentdesk_tenant_integrations').upsert({
    provider,
    status: 'connected',
    ciphertext: envelope.ciphertext,
    nonce: envelope.nonce,
    auth_tag: envelope.authTag,
    key_version: envelope.keyVersion,
    last_verified_at: now,
    updated_at: now,
  }, { onConflict: 'provider' });
  if (result.error) {
    console.error('[tenant-db] provider credential write failed', { provider, code: result.error.code ?? 'unknown' });
    throw new HttpError(503, 'Could not save this provider credential in the firm’s own Supabase project.');
  }
}

export async function getTenantIntegrationSecret(
  tenantId: string,
  provider: string,
): Promise<Record<string, string> | null> {
  if (!SECRET_INTEGRATION_PROVIDERS.has(provider)) return null;
  const result = await (await getTenantSupabase(tenantId))
    .from('dentdesk_tenant_integrations')
    .select('ciphertext,nonce,auth_tag,status')
    .eq('provider', provider)
    .maybeSingle();
  if (result.error) throw new HttpError(503, 'Could not load this provider connection from the firm’s own Supabase project.');
  const row = result.data as { ciphertext?: string; nonce?: string; auth_tag?: string; status?: string } | null;
  if (!row || row.status !== 'connected' || !row.ciphertext || !row.nonce || !row.auth_tag) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(decryptSecret({ ciphertext: row.ciphertext, nonce: row.nonce, authTag: row.auth_tag }));
  } catch {
    throw new HttpError(503, 'The saved provider credential cannot be decrypted. Check TENANT_CREDENTIAL_ENCRYPTION_KEY.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new HttpError(503, 'The saved provider integration is invalid.');
  return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

export async function deleteTenantIntegrationSecret(tenantId: string, provider: string): Promise<void> {
  if (!SECRET_INTEGRATION_PROVIDERS.has(provider)) return;
  const result = await (await getTenantSupabase(tenantId))
    .from('dentdesk_tenant_integrations')
    .delete()
    .eq('provider', provider);
  if (result.error) throw new HttpError(503, 'Could not remove this provider connection from the firm’s own Supabase project.');
}
