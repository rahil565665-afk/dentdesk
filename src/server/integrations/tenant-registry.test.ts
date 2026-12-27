import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type { Request, Response } from 'express';
import { runWithRequestContext } from '../request-context.js';
import {
  deleteTenantConnectionRecord,
  deleteTenantRegistryEntry,
  getTenantConnectionRecord,
  getTenantRegistrySnapshotRecord,
  isTenantConnectionDisabled,
  listTenantRegistryIds,
  saveTenantConnectionRecord,
  saveTenantRegistrySnapshotRecord,
  verifyTenantRegistryConnection,
} from './tenant-registry.js';

const tenantA = '00000000-0000-4000-8000-000000000001';
const tenantB = '00000000-0000-4000-8000-000000000002';
const originalEnv = {
  nodeEnv: process.env.NODE_ENV,
  url: process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN,
};
const originalFetch = globalThis.fetch;
const hashes = new Map<string, Map<string, string>>();
const sets = new Map<string, Set<string>>();
const syncTokensSeen: string[] = [];

function configure() {
  process.env.NODE_ENV = 'test';
  process.env.UPSTASH_REDIS_REST_URL = 'https://example-upstash.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'unit-test-token';
  hashes.clear();
  sets.clear();
  syncTokensSeen.length = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    assert.equal(new URL(url).origin, 'https://example-upstash.test');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer unit-test-token');
    const incomingSyncToken = new Headers(init?.headers).get('upstash-sync-token');
    if (incomingSyncToken) syncTokensSeen.push(incomingSyncToken);
    const payload = JSON.parse(String(init?.body ?? 'null')) as string[] | string[][];
    const execute = (command: string[]) => {
      const [operation, key, field, value] = command;
      if (operation === 'HSET') {
        const hash = hashes.get(key!) ?? new Map<string, string>();
        hash.set(field!, value!);
        hashes.set(key!, hash);
        return { result: 1 };
      }
      if (operation === 'HGET') return { result: hashes.get(key!)?.get(field!) ?? null };
      if (operation === 'HDEL') return { result: hashes.get(key!)?.delete(field!) ? 1 : 0 };
      if (operation === 'DEL') return { result: hashes.delete(key!) ? 1 : 0 };
      if (operation === 'SADD') {
        const set = sets.get(key!) ?? new Set<string>();
        const added = !set.has(field!);
        set.add(field!);
        sets.set(key!, set);
        return { result: added ? 1 : 0 };
      }
      if (operation === 'SREM') return { result: sets.get(key!)?.delete(field!) ? 1 : 0 };
      if (operation === 'SMEMBERS') return { result: [...(sets.get(key!) ?? [])] };
      if (operation === 'PING') return { result: 'PONG' };
      throw new Error('Unexpected Redis command: ' + operation);
    };
    const response = (result: unknown) => new Response(JSON.stringify(result), {
      headers: { 'content-type': 'application/json', 'upstash-sync-token': 'test-sync-token' },
    });
    if (new URL(url).pathname === '/multi-exec') {
      return response((payload as string[][]).map(execute));
    }
    return response(execute(payload as string[]));
  }) as typeof fetch;
}

afterEach(() => {
  if (originalEnv.nodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = originalEnv.nodeEnv;
  if (originalEnv.url === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
  else process.env.UPSTASH_REDIS_REST_URL = originalEnv.url;
  if (originalEnv.token === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
  else process.env.UPSTASH_REDIS_REST_TOKEN = originalEnv.token;
  globalThis.fetch = originalFetch;
});

test('verifies a live connection to the shared registry', async () => {
  configure();
  await verifyTenantRegistryConnection();
});

test('persists firm connections and profile snapshots in shared storage for any device', async () => {
  configure();
  const encryptedConnection = 'v2.encrypted-firm-connection';
  const encryptedSnapshot = 'encrypted-firm-profile';
  await saveTenantConnectionRecord(tenantA, encryptedConnection);
  await saveTenantRegistrySnapshotRecord(tenantA, encryptedSnapshot);

  assert.equal(await getTenantConnectionRecord(tenantA), encryptedConnection);
  assert.equal(await getTenantRegistrySnapshotRecord(tenantA), encryptedSnapshot);
  assert.deepEqual(await listTenantRegistryIds(), [tenantA]);
  assert.equal(JSON.stringify([...hashes.values()].map((hash) => [...hash.values()])).includes('firm-secret'), false);
});


test('passes Upstash Read-Your-Writes tokens between separate Redis calls in one API request', async () => {
  configure();
  const responseHeaders = new Map<string, string>();
  const res = { setHeader: (name: string, value: string) => responseHeaders.set(name.toLowerCase(), value) } as unknown as Response;
  const req = { res, get: () => undefined } as unknown as Request;
  await runWithRequestContext(req, async () => {
    await saveTenantConnectionRecord(tenantA, 'v2.connection');
    assert.equal(await getTenantConnectionRecord(tenantA), 'v2.connection');
  });
  assert.deepEqual(syncTokensSeen, ['test-sync-token']);
  assert.equal(responseHeaders.get('upstash-sync-token'), 'test-sync-token');
});

test('disconnect removes credentials but preserves directory membership and the saved profile', async () => {
  configure();
  await saveTenantConnectionRecord(tenantA, 'v2.connection');
  await saveTenantRegistrySnapshotRecord(tenantA, 'encrypted-profile');

  await deleteTenantConnectionRecord(tenantA);

  assert.equal(await getTenantConnectionRecord(tenantA), null);
  assert.equal(await isTenantConnectionDisabled(tenantA), true);
  assert.equal(await getTenantRegistrySnapshotRecord(tenantA), 'encrypted-profile');
  assert.deepEqual(await listTenantRegistryIds(), [tenantA]);
});

test('failed onboarding cleanup removes only its own registry entry', async () => {
  configure();
  await saveTenantConnectionRecord(tenantA, 'v2.a');
  await saveTenantRegistrySnapshotRecord(tenantA, 'snapshot-a');
  await saveTenantConnectionRecord(tenantB, 'v2.b');
  await saveTenantRegistrySnapshotRecord(tenantB, 'snapshot-b');

  await deleteTenantRegistryEntry(tenantA);

  assert.deepEqual(await listTenantRegistryIds(), [tenantB]);
  assert.equal(await getTenantConnectionRecord(tenantA), null);
  assert.equal(await getTenantRegistrySnapshotRecord(tenantA), null);
  assert.equal(await getTenantConnectionRecord(tenantB), 'v2.b');
});
