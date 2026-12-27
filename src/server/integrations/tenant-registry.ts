import { currentRequest } from '../request-context.js';
import { HttpError } from '../http.js';

const TENANT_INDEX_KEY = 'counseldesk:tenant-registry:v1:ids';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function tenantRecordKey(tenantId: string): string {
  if (!UUID_RE.test(tenantId)) throw new HttpError(400, 'Firm identifier is invalid.');
  return `counseldesk:tenant-registry:v1:tenant:${tenantId.toLowerCase()}`;
}

function redisConfig(): { url: string; token: string } {
  const rawUrl = process.env.UPSTASH_REDIS_REST_URL?.trim() ?? '';
  const token = process.env.UPSTASH_REDIS_REST_TOKEN?.trim() ?? '';
  let parsed: URL;
  try { parsed = new URL(rawUrl); } catch { throw new HttpError(503, 'The shared firm directory is not configured. Add UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN to the Vercel project before creating or opening firms.'); }
  if (parsed.protocol !== 'https:' || parsed.pathname !== '/' || parsed.username || parsed.password || parsed.search || parsed.hash || !token) {
    throw new HttpError(503, 'The shared firm directory configuration is invalid. Check the Upstash Redis REST URL and token in Vercel.');
  }
  return { url: parsed.origin, token };
}

export function isTenantRegistryConfigured(): boolean {
  try {
    const rawUrl = process.env.UPSTASH_REDIS_REST_URL?.trim() ?? '';
    const token = process.env.UPSTASH_REDIS_REST_TOKEN?.trim() ?? '';
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' && parsed.pathname === '/' && !parsed.username && !parsed.password && !parsed.search && !parsed.hash && Boolean(token);
  } catch { return false; }
}

async function redisRequest<T>(path: string, body?: unknown): Promise<T> {
  const { url, token } = redisConfig();
  let response: globalThis.Response;
  const request = currentRequest() as (import('express').Request & { __tenantRegistrySyncToken?: string }) | undefined;
  const incomingSyncToken = request?.__tenantRegistrySyncToken || request?.get('upstash-sync-token');
  try {
    response = await fetch(`${url}${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        ...(incomingSyncToken ? { 'Upstash-Sync-Token': incomingSyncToken } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(8_000),
      redirect: 'error',
      cache: 'no-store',
    });
  } catch {
    throw new HttpError(503, 'The shared firm directory is temporarily unreachable. Check the Redis connection and retry.');
  }
  // Carry Upstash's primary-state checkpoint through this request and back to
  // the browser. The next API call can then read from a replica only after it
  // has caught up with the write performed by this call.
  const nextSyncToken = response.headers.get('upstash-sync-token');
  if (nextSyncToken) {
    if (request) {
      request.__tenantRegistrySyncToken = nextSyncToken;
      (request as import('express').Request & { res?: import('express').Response }).res?.setHeader('upstash-sync-token', nextSyncToken);
    }
  }
  if (!response.ok) {
    console.error('[tenant-registry] Redis request failed', { status: response.status });
    throw new HttpError(503, 'The shared firm directory could not complete the request. Check the Redis service and retry.');
  }
  const payload: unknown = await response.json().catch(() => null);
  if (!payload || typeof payload !== 'object') {
    throw new HttpError(503, 'The shared firm directory returned an invalid response.');
  }
  // Upstash /multi-exec returns one result object per Redis command, while a
  // normal command returns { result }. Preserve both response shapes.
  if (Array.isArray(payload)) {
    if (payload.some((item) => !item || typeof item !== 'object' || 'error' in item)) {
      console.error('[tenant-registry] Redis transaction returned a command error');
      throw new HttpError(503, 'The shared firm directory could not complete the request.');
    }
    return payload as T;
  }
  const record = payload as { result?: unknown; error?: unknown };
  if (typeof record.error === 'string') {
    console.error('[tenant-registry] Redis command returned an error');
    throw new HttpError(503, 'The shared firm directory could not complete the request.');
  }
  return record.result as T;
}

async function redisTransaction(commands: string[][]): Promise<void> {
  const result = await redisRequest<unknown[]>('/multi-exec', commands);
  if (!Array.isArray(result) || result.some((item) => !item || typeof item !== 'object' || 'error' in item)) {
    throw new HttpError(503, 'The shared firm directory could not commit its update.');
  }
}

/** Read the encrypted, tenant-bound Supabase connection record. */
export async function getTenantConnectionRecord(tenantId: string): Promise<string | null> {
  if (process.env.NODE_ENV === 'test' && !isTenantRegistryConfigured()) return null;
  const value = await redisRequest<unknown>('/', ['HGET', tenantRecordKey(tenantId), 'connection']);
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** Atomically persist a connection and clear any previous disconnect tombstone. */
export async function saveTenantConnectionRecord(tenantId: string, encryptedConnection: string): Promise<void> {
  if (process.env.NODE_ENV === 'test' && !isTenantRegistryConfigured()) return;
  if (!encryptedConnection || encryptedConnection.length > 12_000) throw new HttpError(400, 'The firm connection record is invalid.');
  await redisTransaction([
    ['HSET', tenantRecordKey(tenantId), 'connection', encryptedConnection],
    ['HDEL', tenantRecordKey(tenantId), 'disconnected'],
  ]);
}

/** Check a disconnect tombstone so a stale browser cookie cannot resurrect credentials. */
export async function isTenantConnectionDisabled(tenantId: string): Promise<boolean> {
  if (process.env.NODE_ENV === 'test' && !isTenantRegistryConfigured()) return false;
  const value = await redisRequest<unknown>('/', ['HGET', tenantRecordKey(tenantId), 'disconnected']);
  return value === '1';
}

/** Remove the shared database connection for every device; keep the firm visible. */
export async function deleteTenantConnectionRecord(tenantId: string): Promise<void> {
  if (process.env.NODE_ENV === 'test' && !isTenantRegistryConfigured()) return;
  await redisTransaction([
    ['HDEL', tenantRecordKey(tenantId), 'connection'],
    ['HSET', tenantRecordKey(tenantId), 'disconnected', '1'],
  ]);
}

/** Remove a failed onboarding attempt completely from the shared directory. */
export async function deleteTenantRegistryEntry(tenantId: string): Promise<void> {
  if (process.env.NODE_ENV === 'test' && !isTenantRegistryConfigured()) return;
  await redisTransaction([
    ['DEL', tenantRecordKey(tenantId)],
    ['SREM', TENANT_INDEX_KEY, tenantId.toLowerCase()],
  ]);
}

/** Store or retrieve an encrypted snapshot used to show a firm while its DB is unreachable. */
export async function getTenantRegistrySnapshotRecord(tenantId: string): Promise<string | null> {
  if (process.env.NODE_ENV === 'test' && !isTenantRegistryConfigured()) return null;
  const value = await redisRequest<unknown>('/', ['HGET', tenantRecordKey(tenantId), 'snapshot']);
  return typeof value === 'string' && value.length > 0 ? value : null;
}

export async function saveTenantRegistrySnapshotRecord(tenantId: string, encryptedSnapshot: string): Promise<void> {
  if (process.env.NODE_ENV === 'test' && !isTenantRegistryConfigured()) return;
  if (!encryptedSnapshot || encryptedSnapshot.length > 100_000) throw new HttpError(400, 'The firm profile snapshot is invalid.');
  await redisTransaction([
    ['HSET', tenantRecordKey(tenantId), 'snapshot', encryptedSnapshot],
    ['SADD', TENANT_INDEX_KEY, tenantId.toLowerCase()],
  ]);
}

/** List all registered firm IDs independently of any browser or device. */
export async function listTenantRegistryIds(): Promise<string[]> {
  if (process.env.NODE_ENV === 'test' && !isTenantRegistryConfigured()) return [];
  const result = await redisRequest<unknown>('/', ['SMEMBERS', TENANT_INDEX_KEY]);
  if (!Array.isArray(result)) throw new HttpError(503, 'The shared firm directory returned an invalid firm list.');
  return [...new Set(result.filter((item): item is string => typeof item === 'string' && UUID_RE.test(item)).map((item) => item.toLowerCase()))].sort();
}


/** Verify the configured shared registry can execute commands, not just parse its URL. */
export async function verifyTenantRegistryConnection(): Promise<void> {
  const result = await redisRequest<unknown>('/', ['PING']);
  if (result !== 'PONG') {
    throw new HttpError(503, 'The shared firm directory did not respond to its health check.');
  }
}
