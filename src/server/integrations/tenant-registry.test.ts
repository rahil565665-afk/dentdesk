import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { deleteTenantConnectionRecord, deleteTenantRegistryEntry, getTenantConnectionRecord,
  getTenantRegistrySnapshotRecord, isTenantConnectionDisabled, listTenantRegistryIds,
  saveTenantConnectionRecord, saveTenantRegistrySnapshotRecord, verifyTenantRegistryConnection,
  isTenantRegistryConfigured } from './tenant-registry.js';

const a = '00000000-0000-4000-8000-000000000001';
const b = '00000000-0000-4000-8000-000000000002';
const originalFetch = globalThis.fetch;
const originalUrl = process.env.PLATFORM_SUPABASE_URL;
const originalKey = process.env.PLATFORM_SUPABASE_SECRET_KEY;
type Row = { id: string; connection: string | null; snapshot: string | null; disconnected: boolean };
const rows = new Map<string, Row>();
function setup() {
  rows.clear();
  process.env.PLATFORM_SUPABASE_URL = 'https://abcdefghijklmnopqrst.supabase.co';
  process.env.PLATFORM_SUPABASE_SECRET_KEY = 'sb_secret_test';
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://abcdefghijklmnopqrst.supabase.co');
    assert.equal(url.pathname, '/rest/v1/counseldesk_directory');
    assert.equal(new Headers(init?.headers).get('apikey'), 'sb_secret_test');
    const method = init?.method ?? 'GET';
    if (method === 'POST') {
      const body = JSON.parse(String(init?.body)) as Partial<Row> & { id: string };
      const previous = rows.get(body.id) ?? { id: body.id, connection: null, snapshot: null, disconnected: false };
      rows.set(body.id, { ...previous, ...body });
      return new Response(null, { status: 204 });
    }
    const filter = url.searchParams.get('id');
    if (method === 'DELETE') {
      rows.delete(filter!.slice(3));
      return new Response(null, { status: 204 });
    }
    let result = [...rows.values()].sort((x,y) => x.id.localeCompare(y.id));
    if (filter?.startsWith('eq.')) result = result.filter(x => x.id === filter.slice(3));
    if (filter?.startsWith('gt.')) result = result.filter(x => x.id > filter.slice(3));
    if (url.searchParams.get('snapshot') === 'not.is.null') result = result.filter(x => x.snapshot !== null);
    return new Response(JSON.stringify(result.slice(0, Number(url.searchParams.get('limit') ?? 100))), {status: 200});
  }) as typeof fetch;
}
afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalUrl === undefined) delete process.env.PLATFORM_SUPABASE_URL; else process.env.PLATFORM_SUPABASE_URL = originalUrl;
  if (originalKey === undefined) delete process.env.PLATFORM_SUPABASE_SECRET_KEY; else process.env.PLATFORM_SUPABASE_SECRET_KEY = originalKey;
});
test('central registry persists connections and snapshots independently', async () => {
  setup(); await verifyTenantRegistryConnection();
  await saveTenantConnectionRecord(a, 'encrypted-a');
  await saveTenantRegistrySnapshotRecord(a, 'snapshot-a');
  assert.equal(await getTenantConnectionRecord(a), 'encrypted-a');
  assert.equal(await getTenantRegistrySnapshotRecord(a), 'snapshot-a');
  assert.deepEqual(await listTenantRegistryIds(), [a]);
  await deleteTenantConnectionRecord(a);
  assert.equal(await getTenantConnectionRecord(a), null);
  assert.equal(await isTenantConnectionDisabled(a), true);
  assert.deepEqual(await listTenantRegistryIds(), [a]);
  await saveTenantConnectionRecord(a, 'reconnected');
  assert.equal(await isTenantConnectionDisabled(a), false);
});
test('cleanup does not remove other firms', async () => {
  setup();
  await saveTenantConnectionRecord(a, 'a'); await saveTenantRegistrySnapshotRecord(a, 'a');
  await saveTenantConnectionRecord(b, 'b'); await saveTenantRegistrySnapshotRecord(b, 'b');
  await deleteTenantRegistryEntry(a);
  assert.deepEqual(await listTenantRegistryIds(), [b]);
  assert.equal(await getTenantConnectionRecord(b), 'b');
});
test('rejects public and anon keys for the central server-side registry', () => {
  setup();
  process.env.PLATFORM_SUPABASE_SECRET_KEY = 'sb_publishable_not-for-server';
  assert.equal(isTenantRegistryConfigured(), false);

  const anonPayload = Buffer.from(JSON.stringify({ role: 'anon' })).toString('base64url');
  process.env.PLATFORM_SUPABASE_SECRET_KEY = `e30.${anonPayload}.signature`;
  assert.equal(isTenantRegistryConfigured(), false);

  const servicePayload = Buffer.from(JSON.stringify({ role: 'service_role' })).toString('base64url');
  process.env.PLATFORM_SUPABASE_SECRET_KEY = `e30.${servicePayload}.signature`;
  assert.equal(isTenantRegistryConfigured(), true);
});

test('rejects invalid tenant IDs before making requests', async () => {
  setup(); await assert.rejects(() => getTenantConnectionRecord('invalid'));
});
