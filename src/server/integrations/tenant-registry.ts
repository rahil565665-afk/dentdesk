import { HttpError } from '../http.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TABLE = 'counseldesk_directory';

function id(value: string): string {
  if (!UUID_RE.test(value)) throw new HttpError(400, 'Firm identifier is invalid.');
  return value.toLowerCase();
}
function isSupabaseServerSecretKey(value: string): boolean {
  if (value.startsWith('sb_secret_')) return true;
  if (value.startsWith('sb_publishable_')) return false;
  const parts = value.split('.');
  if (parts.length !== 3 || !parts[1]) return false;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { role?: unknown };
    return payload.role === 'service_role';
  } catch {
    return false;
  }
}
function config(): { url: string; key: string } {
  const key = process.env.PLATFORM_SUPABASE_SECRET_KEY?.trim() ?? '';
  try {
    const url = new URL(process.env.PLATFORM_SUPABASE_URL?.trim() ?? '');
    if (url.protocol !== 'https:' || !/^[a-z0-9]{20}\.supabase\.co$/i.test(url.hostname)
      || url.port || url.username || url.password || url.pathname !== '/' || url.search || url.hash
      || !isSupabaseServerSecretKey(key)) throw new Error();
    return { url: url.origin, key };
  } catch { throw new HttpError(503, 'Configure the central Supabase URL and a server-only secret/service_role key in Vercel.'); }
}
export function isTenantRegistryConfigured(): boolean {
  try { config(); return true; } catch { return false; }
}
async function request(path: string, method = 'GET', body?: unknown, prefer?: string): Promise<unknown> {
  const { url, key } = config();
  let response: Response;
  try {
    response = await fetch(`${url}/rest/v1/${TABLE}${path}`, {
      method, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(8000),
      headers: { apikey: key, ...(!key.startsWith('sb_secret_') ? { Authorization: `Bearer ${key}` } : {}),
        'Content-Type': 'application/json', Accept: 'application/json', ...(prefer ? { Prefer: prefer } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch { throw new HttpError(503, 'The central firm directory is temporarily unavailable.'); }
  if (!response.ok) {
    console.error('[tenant-registry] Supabase request failed', { status: response.status });
    throw new HttpError(503, 'The central firm directory could not complete the request. Check its Supabase configuration and migration.');
  }
  if (response.status === 204 || method === 'DELETE' || (prefer?.includes('return=minimal'))) return null;
  try { return await response.json(); } catch { throw new HttpError(503, 'Invalid central directory response.'); }
}
async function row(tenantId: string): Promise<Record<string, unknown> | null> {
  const data = await request(`?id=eq.${id(tenantId)}&select=id,connection,snapshot,disconnected`);
  if (!Array.isArray(data) || data.length > 1) throw new HttpError(503, 'Invalid central directory response.');
  return data[0] ?? null;
}
async function patch(tenantId: string, fields: Record<string, unknown>): Promise<void> {
  await request('?on_conflict=id', 'POST', { id: id(tenantId), ...fields }, 'resolution=merge-duplicates,return=minimal');
}
export async function getTenantConnectionRecord(tenantId: string): Promise<string | null> {
  const value = (await row(tenantId))?.connection;
  return typeof value === 'string' && value ? value : null;
}
export async function saveTenantConnectionRecord(tenantId: string, encryptedConnection: string): Promise<void> {
  if (!encryptedConnection || encryptedConnection.length > 12000) throw new HttpError(400, 'Invalid firm connection.');
  await patch(tenantId, { connection: encryptedConnection, disconnected: false });
}
export async function isTenantConnectionDisabled(tenantId: string): Promise<boolean> {
  return (await row(tenantId))?.disconnected === true;
}
export async function deleteTenantConnectionRecord(tenantId: string): Promise<void> {
  await patch(tenantId, { connection: null, disconnected: true });
}
export async function deleteTenantRegistryEntry(tenantId: string): Promise<void> {
  await request(`?id=eq.${id(tenantId)}`, 'DELETE');
}
export async function getTenantRegistrySnapshotRecord(tenantId: string): Promise<string | null> {
  const value = (await row(tenantId))?.snapshot;
  return typeof value === 'string' && value ? value : null;
}
export async function saveTenantRegistrySnapshotRecord(tenantId: string, encryptedSnapshot: string): Promise<void> {
  if (!encryptedSnapshot || encryptedSnapshot.length > 100000) throw new HttpError(400, 'Invalid firm profile.');
  await patch(tenantId, { snapshot: encryptedSnapshot });
}
export async function listTenantRegistryIds(): Promise<string[]> {
  const ids: string[] = [];
  // PostgREST has a configurable maximum row count; keyset pagination avoids truncation.
  let cursor = '';
  for (;;) {
    const data = await request(`?select=id&snapshot=not.is.null&order=id.asc&limit=100${cursor ? '&id=gt.' + cursor : ''}`);
    if (!Array.isArray(data)) throw new HttpError(503, 'Invalid directory list.');
    if (!data.length) break;
    for (const item of data) {
      if (!item || typeof item.id !== 'string' || !UUID_RE.test(item.id) || item.id <= cursor) throw new HttpError(503, 'Invalid directory ordering.');
      cursor = item.id; ids.push(cursor);
    }
  }
  return ids;
}
export async function verifyTenantRegistryConnection(): Promise<void> {
  const data = await request('?select=id,connection,snapshot,disconnected&limit=1');
  if (!Array.isArray(data)) throw new HttpError(503, 'Invalid directory health response.');
}
