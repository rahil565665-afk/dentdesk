import assert from 'node:assert/strict';
import { createCipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { afterEach, test } from 'node:test';
import type { Request, Response } from 'express';
import {
  applyTenantMigrations,
  connectTenantSupabase,
  discoverExistingTenantWorkspace,
  disconnectTenantSupabase,
  getTenantSupabase,
  getTenantSupabaseStatus,
  saveTenantIntegrationSecret,
  getTenantIntegrationSecret,
  isVoiceDatabaseSchemaReady,
  upgradeTenantSupabaseSchema,
  VOICE_REQUIRED_SCHEMA_VERSION,
} from './tenant-supabase.js';
import { createCompany, deleteCompany, recordReschedule, updateAppointmentStatus } from './supabase.js';
import { runWithRequestContext } from '../request-context.js';

const TENANT_A = '00000000-0000-4000-8000-000000000001';
const TENANT_B = '00000000-0000-4000-8000-000000000002';
const envKeys = ['DASHBOARD_SESSION_SECRET', 'TENANT_CREDENTIAL_ENCRYPTION_KEY', 'PLATFORM_SUPABASE_URL', 'PLATFORM_SUPABASE_SECRET_KEY', 'NODE_ENV'];
const originalEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
const originalFetch = globalThis.fetch;
const PLATFORM_SUPABASE_URL = 'https://zyxwvutsrqponmlkjihg.supabase.co';
const PLATFORM_SUPABASE_SECRET_KEY = 'sb_secret_platform-test-key';
type RegistryRow = { id: string; connection: string | null; snapshot: string | null; disconnected: boolean };
const registryRows = new Map<string, RegistryRow>();

afterEach(() => {
  for (const key of envKeys) {
    const value = originalEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  globalThis.fetch = originalFetch;
});

function configure() {
  registryRows.clear();
  process.env.NODE_ENV = 'test';
  process.env.DASHBOARD_SESSION_SECRET = 'c'.repeat(64);
  process.env.TENANT_CREDENTIAL_ENCRYPTION_KEY = 'a'.repeat(64);
  process.env.PLATFORM_SUPABASE_URL = PLATFORM_SUPABASE_URL;
  process.env.PLATFORM_SUPABASE_SECRET_KEY = PLATFORM_SUPABASE_SECRET_KEY;
}

function json(payload: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function requestContext(tenantId: string, cookieValue?: string) {
  const name = `counseldesk_tenant_${tenantId}`;
  const req = {
    cookies: cookieValue ? { [name]: cookieValue } : {},
    get: (header: string) => header.toLowerCase() === 'origin' ? 'https://counseldesk.example' : undefined,
  } as unknown as Request;
  const cookieCalls: Array<{ name: string; value: string; options: Record<string, unknown> }> = [];
  const clearCalls: Array<{ name: string; options: Record<string, unknown> }> = [];
  const res = {
    cookie: (cookieName: string, value: string, options: Record<string, unknown>) => cookieCalls.push({ name: cookieName, value, options }),
    clearCookie: (cookieName: string, options: Record<string, unknown>) => clearCalls.push({ name: cookieName, options }),
    setHeader: () => undefined,
  } as unknown as Response;
  return { req, res, cookieCalls, clearCalls };
}

type PlatformRegistryFetch = (input: string | URL | globalThis.Request, init?: RequestInit) => Promise<globalThis.Response>;

function withPlatformRegistry(handler: PlatformRegistryFetch): typeof fetch {
  return (async (input: string | URL | globalThis.Request, init?: RequestInit) => {
    const rawUrl = input instanceof globalThis.Request ? input.url : String(input);
    const url = new URL(rawUrl);
    if (url.origin !== PLATFORM_SUPABASE_URL || url.pathname !== '/rest/v1/counseldesk_directory') {
      return handler(input, init);
    }

    const method = init?.method ?? (input instanceof globalThis.Request ? input.method : 'GET');
    const headers = new Headers(init?.headers ?? (input instanceof globalThis.Request ? input.headers : undefined));
    assert.equal(headers.get('apikey'), PLATFORM_SUPABASE_SECRET_KEY);
    assert.equal(headers.get('authorization'), null);

    if (method === 'POST') {
      const body = JSON.parse(String(init?.body)) as Partial<RegistryRow> & { id: string };
      const previous = registryRows.get(body.id) ?? {
        id: body.id, connection: null, snapshot: null, disconnected: false,
      };
      registryRows.set(body.id, { ...previous, ...body });
      return new Response(null, { status: 204 });
    }

    if (method === 'DELETE') {
      const filter = url.searchParams.get('id');
      if (!filter?.startsWith('eq.')) throw new Error('Registry DELETE must be scoped to one firm ID.');
      registryRows.delete(filter.slice(3));
      return new Response(null, { status: 204 });
    }

    if (method === 'GET') {
      const filter = url.searchParams.get('id');
      let rows = [...registryRows.values()].sort((left, right) => left.id.localeCompare(right.id));
      if (filter?.startsWith('eq.')) rows = rows.filter((row) => row.id === filter.slice(3));
      if (filter?.startsWith('gt.')) rows = rows.filter((row) => row.id > filter.slice(3));
      if (url.searchParams.get('snapshot') === 'not.is.null') rows = rows.filter((row) => row.snapshot !== null);
      const parsedLimit = Number(url.searchParams.get('limit') ?? '100');
      const limit = Number.isInteger(parsedLimit) && parsedLimit >= 0 ? parsedLimit : 100;
      return json(rows.slice(0, limit));
    }

    throw new Error(`Unexpected central registry request: ${method} ${url}`);
  }) as typeof fetch;
}

test('automatically applies all three fixed migrations to a fresh firm project and verifies schema v3', async () => {
  configure();
  const migrationRequests: Array<{ name: string; query: string }> = [];
  let currentVersion = 0;
  globalThis.fetch = withPlatformRegistry(async (input: string | URL | globalThis.Request, init?: RequestInit) => {
    const url = input instanceof globalThis.Request ? input.url : String(input);
    const method = init?.method ?? (input instanceof globalThis.Request ? input.method : 'GET');
    const headers = new Headers(init?.headers ?? (input instanceof globalThis.Request ? input.headers : undefined));

    if (url.includes('/rest/v1/dentdesk_schema_version')) {
      assert.equal(headers.get('apikey'), 'sb_secret_firm-test-key');
      assert.equal(headers.get('authorization'), null);
      return currentVersion === 0
        ? json({ message: 'relation does not exist' }, 404)
        : json([{ version: currentVersion }]);
    }

    if (url === 'https://api.supabase.com/v1/projects/abcdefghijklmnopqrst/database/migrations' && method === 'GET') {
      assert.equal(headers.get('authorization'), 'Bearer sbp_test_management_token');
      return json(migrationRequests.map((migration, index) => ({
        version: String(index + 1),
        name: migration.name,
      })));
    }

    if (url === 'https://api.supabase.com/v1/projects/abcdefghijklmnopqrst/database/migrations' && method === 'POST') {
      assert.equal(headers.get('authorization'), 'Bearer sbp_test_management_token');
      const payload = typeof init?.body === 'string' ? JSON.parse(init.body) as { name: string; query: string } : null;
      assert.ok(payload);
      migrationRequests.push(payload);
      currentVersion = migrationRequests.length;
      return json({ version: String(currentVersion), name: payload.name }, 201);
    }

    throw new Error(`Unexpected request: ${method} ${url}`);
  }) as typeof fetch;

  const result = await applyTenantMigrations(
    'https://abcdefghijklmnopqrst.supabase.co',
    'sb_secret_firm-test-key',
    'sbp_test_management_token',
  );

  assert.equal(result.schemaVersion, 3);
  assert.deepEqual(result.appliedMigrations, [
    '202612250001_dentdesk_operational_schema',
    '202612250002_dentdesk_workspace_and_integrations',
    '202612250003_dentdesk_tenant_foreign_key_compatibility',
  ]);
  assert.equal(migrationRequests.length, 3);
  assert.match(migrationRequests[2]!.query, /tenant_id/);
  assert.match(migrationRequests[2]!.query, /DROP CONSTRAINT/);
  assert.match(migrationRequests[0]!.query, /CREATE TABLE IF NOT EXISTS public\.call_logs/);
  assert.match(migrationRequests[1]!.query, /CREATE TABLE IF NOT EXISTS public\.dentdesk_firm/);
  for (const migration of migrationRequests) {
    assert.doesNotMatch(migration.query, /\bBEGIN\s*;|\bCOMMIT\s*;/i);
  }
  assert.doesNotMatch(JSON.stringify(migrationRequests), /sb_secret_firm-test-key|sbp_test_management_token/);
});

test('does not need a Management API token when firm schema version 3 is already installed', async () => {
  configure();
  let managementCalls = 0;
  globalThis.fetch = withPlatformRegistry(async (input: string | URL | globalThis.Request) => {
    const url = input instanceof globalThis.Request ? input.url : String(input);
    if (url.includes('/rest/v1/dentdesk_schema_version')) return json([{ version: 3 }]);
    managementCalls += 1;
    throw new Error('Existing schema must not call the Management API');
  }) as typeof fetch;

  const result = await applyTenantMigrations(
    'https://abcdefghijklmnopqrst.supabase.co',
    'sb_secret_firm-test-key',
    '',
  );
  assert.deepEqual(result, { schemaVersion: 3, appliedMigrations: [] });
  assert.equal(managementCalls, 0);
});

test('requires a one-time Management API token to upgrade an existing schema v2 database', async () => {
  configure();
  globalThis.fetch = withPlatformRegistry(async (input: string | URL | globalThis.Request) => {
    const url = input instanceof globalThis.Request ? input.url : String(input);
    if (url.includes('/rest/v1/dentdesk_schema_version')) return json([{ version: 2 }]);
    throw new Error(`Unexpected request: ${url}`);
  }) as typeof fetch;
  await assert.rejects(
    applyTenantMigrations('https://abcdefghijklmnopqrst.supabase.co', 'sb_secret_firm-test-key', ''),
    { message: /database_migrations_read and database_migrations_write/ },
  );
});

test('explains the one-time Management API permission required for a fresh firm project', async () => {
  configure();
  globalThis.fetch = withPlatformRegistry(async (input: string | URL | globalThis.Request) => {
    const url = input instanceof globalThis.Request ? input.url : String(input);
    if (url.includes('/rest/v1/dentdesk_schema_version')) return json({ message: 'relation does not exist' }, 404);
    throw new Error(`Unexpected request: ${url}`);
  }) as typeof fetch;

  await assert.rejects(
    applyTenantMigrations(
      'https://abcdefghijklmnopqrst.supabase.co',
      'sb_secret_firm-test-key',
      '',
    ),
    { message: /database_migrations_read and database_migrations_write/ },
  );
});

test('uses migration history to avoid rerunning applied migrations during a partial setup', async () => {
  configure();
  const posts: string[] = [];
  let currentVersion = 1;
  globalThis.fetch = withPlatformRegistry(async (input: string | URL | globalThis.Request, init?: RequestInit) => {
    const url = input instanceof globalThis.Request ? input.url : String(input);
    const method = init?.method ?? (input instanceof globalThis.Request ? input.method : 'GET');
    if (url.includes('/rest/v1/dentdesk_schema_version')) {
      return currentVersion >= 2 ? json([{ version: currentVersion }]) : json({ message: 'relation does not exist' }, 404);
    }
    if (url.endsWith('/database/migrations') && method === 'GET') {
      // The Management API guarantees version but may omit the optional name.
      return json([{ version: '202612250001' }]);
    }
    if (url.endsWith('/database/migrations') && method === 'POST') {
      const payload = JSON.parse(String(init?.body)) as { name: string };
      posts.push(payload.name);
      currentVersion = payload.name === '202612250002_dentdesk_workspace_and_integrations' ? 2 : 3;
      return json({ version: String(currentVersion), name: payload.name }, 201);
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  }) as typeof fetch;

  const result = await applyTenantMigrations(
    'https://abcdefghijklmnopqrst.supabase.co',
    'sb_secret_firm-test-key',
    'sbp_test_management_token',
  );
  assert.equal(result.schemaVersion, 3);
  assert.deepEqual(posts, [
    '202612250002_dentdesk_workspace_and_integrations',
    '202612250003_dentdesk_tenant_foreign_key_compatibility',
  ]);
});

test('reapplies the idempotent first migration when version marker exists but migration history is empty', async () => {
  configure();
  let currentVersion = 1;
  const posts: string[] = [];
  globalThis.fetch = withPlatformRegistry(async (input: string | URL | globalThis.Request, init?: RequestInit) => {
    const url = input instanceof globalThis.Request ? input.url : String(input);
    const method = init?.method ?? (input instanceof globalThis.Request ? input.method : 'GET');
    if (url.includes('/rest/v1/dentdesk_schema_version')) {
      return json([{ version: currentVersion }]);
    }
    if (url.endsWith('/database/migrations') && method === 'GET') return json([]);
    if (url.endsWith('/database/migrations') && method === 'POST') {
      const payload = JSON.parse(String(init?.body)) as { name: string };
      posts.push(payload.name);
      currentVersion = payload.name === '202612250001_dentdesk_operational_schema' ? 1 : payload.name === '202612250002_dentdesk_workspace_and_integrations' ? 2 : 3;
      return json({ version: String(currentVersion), name: payload.name }, 201);
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  }) as typeof fetch;

  const result = await applyTenantMigrations(
    'https://abcdefghijklmnopqrst.supabase.co',
    'sb_secret_firm-test-key',
    'sbp_test_management_token',
  );
  assert.equal(result.schemaVersion, 3);
  assert.deepEqual(posts, [
    '202612250001_dentdesk_operational_schema',
    '202612250002_dentdesk_workspace_and_integrations',
    '202612250003_dentdesk_tenant_foreign_key_compatibility',
  ]);
});

test('stores the firm connection only in the encrypted central registry, never in a browser cookie', async () => {
  configure();
  const requests: Array<{ url: string; headers: Headers }> = [];
  globalThis.fetch = withPlatformRegistry(async (input: string | URL | globalThis.Request, init?: RequestInit) => {
    const url = input instanceof globalThis.Request ? input.url : String(input);
    const headers = new Headers(init?.headers ?? (input instanceof globalThis.Request ? input.headers : undefined));
    requests.push({ url, headers });
    if (url.startsWith('https://abcdefghijklmnopqrst.supabase.co/rest/v1/dentdesk_schema_version')) {
      assert.equal(headers.get('apikey'), 'sb_secret_firm-test-key');
      assert.equal(headers.get('authorization'), null);
      return json([{ version: 3 }]);
    }
    throw new Error(`Unexpected request: ${url}`);
  }) as typeof fetch;

  const context = requestContext(TENANT_A);
  const result = await runWithRequestContext(context.req, () =>
    connectTenantSupabase(
      TENANT_A,
      'https://abcdefghijklmnopqrst.supabase.co',
      'sb_secret_firm-test-key',
      context.req,
      context.res,
    ),
  );

  assert.equal(result.connected, true);
  assert.equal(result.schemaVersion, 3);
  assert.equal(context.cookieCalls.length, 0);
  assert.equal(registryRows.get(TENANT_A)?.disconnected, false);
  const savedConnection = registryRows.get(TENANT_A)?.connection ?? '';
  assert.match(savedConnection, /^v2\./);
  assert.equal(savedConnection.includes('abcdefghijklmnopqrst'), false);
  assert.equal(savedConnection.includes('sb_secret_firm-test-key'), false);
  assert.equal(context.req.cookies?.[`counseldesk_tenant_${TENANT_A}`], undefined);
  assert.equal(requests.length, 1);

  // The central registry remains authoritative if the dashboard session secret
  // rotates; firm connections use the separate, stable tenant encryption key.
  process.env.DASHBOARD_SESSION_SECRET = 'd'.repeat(64);
  const status = await runWithRequestContext(context.req, () => getTenantSupabaseStatus(TENANT_A));
  assert.equal(status.configured, true);
  assert.equal(status.schemaVersion, 3);
  assert.equal(requests.length, 2);
});

function makeLegacyV1ConnectionCookie(tenantId: string): string {
  const secret = process.env.DASHBOARD_SESSION_SECRET ?? '';
  const keyMaterial = /^[0-9a-f]{64}$/i.test(secret) ? Buffer.from(secret, 'hex') : Buffer.from(secret, 'utf8');
  const key = Buffer.from(hkdfSync(
    'sha256',
    keyMaterial,
    Buffer.from(tenantId.toLowerCase(), 'utf8'),
    Buffer.from('counseldesk-tenant-connection-cookie-v1', 'utf8'),
    32,
  ));
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(`tenant:${tenantId.toLowerCase()}`, 'utf8'));
  const value = {
    tenantId,
    url: 'https://abcdefghijklmnopqrst.supabase.co',
    secretKey: 'sb_secret_firm-test-key',
    projectRef: 'abcdefghijklmnopqrst',
    schemaVersion: 3,
    verifiedAt: '2026-12-25T00:00:00.000Z',
  };
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return ['v1', nonce.toString('base64url'), ciphertext.toString('base64url'), cipher.getAuthTag().toString('base64url')].join('.');
}

test('migrates a legacy V1 firm cookie to stable V2 central encryption before session rotation', async () => {
  configure();
  const cookieValue = makeLegacyV1ConnectionCookie(TENANT_A);
  let schemaChecks = 0;
  globalThis.fetch = withPlatformRegistry(async (input: string | URL | globalThis.Request) => {
    const url = input instanceof globalThis.Request ? input.url : String(input);
    if (url.startsWith('https://abcdefghijklmnopqrst.supabase.co/rest/v1/dentdesk_schema_version')) {
      schemaChecks += 1;
      return json([{ version: 3 }]);
    }
    throw new Error(`Unexpected request: ${url}`);
  }) as typeof fetch;
  const context = requestContext(TENANT_A, cookieValue);
  const status = await runWithRequestContext(context.req, () => getTenantSupabaseStatus(TENANT_A));
  assert.equal(status.configured, true);
  assert.equal(status.schemaVersion, 3);
  assert.match(registryRows.get(TENANT_A)?.connection ?? '', /^v2\\./);
  assert.notEqual(registryRows.get(TENANT_A)?.connection, cookieValue);

  // Once imported, the central V2 record must survive dashboard session rotation.
  process.env.DASHBOARD_SESSION_SECRET = 'd'.repeat(64);
  const afterRotation = await runWithRequestContext(context.req, () => getTenantSupabaseStatus(TENANT_A));
  assert.equal(afterRotation.configured, true);
  assert.equal(afterRotation.schemaVersion, 3);
  assert.equal(schemaChecks, 2);
});

test('reports a clear reconnect requirement for legacy V1 cookies after dashboard secret rotation', async () => {
  configure();
  const cookieValue = makeLegacyV1ConnectionCookie(TENANT_A);
  process.env.DASHBOARD_SESSION_SECRET = 'd'.repeat(64);
  globalThis.fetch = withPlatformRegistry(async () => {
    throw new Error('A rotated V1 cookie must fail before reaching the database');
  }) as typeof fetch;
  const context = requestContext(TENANT_A, cookieValue);
  await assert.rejects(
    runWithRequestContext(context.req, () => getTenantSupabaseStatus(TENANT_A)),
    { message: /saved Supabase connection cannot be decrypted.*reconnect.*existing Supabase project/i },
  );
});

test('upgrades an existing connected firm to schema v3 using only a one-time Management API token', async () => {
  configure();
  let currentVersion = 2;
  const postedMigrations: string[] = [];
  const managementToken = 'sbp_one_time_migration_test_token';
  globalThis.fetch = withPlatformRegistry(async (input: string | URL | globalThis.Request, init?: RequestInit) => {
    const url = input instanceof globalThis.Request ? input.url : String(input);
    const method = init?.method ?? (input instanceof globalThis.Request ? input.method : 'GET');
    const headers = new Headers(init?.headers ?? (input instanceof globalThis.Request ? input.headers : undefined));

    if (url.startsWith('https://abcdefghijklmnopqrst.supabase.co/rest/v1/dentdesk_schema_version')) {
      assert.equal(headers.get('apikey'), 'sb_secret_firm-test-key');
      assert.equal(headers.get('authorization'), null);
      return json([{ version: currentVersion }]);
    }

    if (url === 'https://api.supabase.com/v1/projects/abcdefghijklmnopqrst/database/migrations' && method === 'GET') {
      assert.equal(headers.get('authorization'), `Bearer ${managementToken}`);
      return json([
        { version: '202612250001', name: '202612250001_dentdesk_operational_schema' },
        { version: '202612250002', name: '202612250002_dentdesk_workspace_and_integrations' },
      ]);
    }

    if (url === 'https://api.supabase.com/v1/projects/abcdefghijklmnopqrst/database/migrations' && method === 'POST') {
      assert.equal(headers.get('authorization'), `Bearer ${managementToken}`);
      const payload = JSON.parse(String(init?.body)) as { name: string };
      postedMigrations.push(payload.name);
      currentVersion = 3;
      return json({ version: '202612250003', name: payload.name }, 201);
    }

    throw new Error(`Unexpected request: ${method} ${url}`);
  }) as typeof fetch;

  const context = requestContext(TENANT_A);
  const original = await runWithRequestContext(context.req, () =>
    connectTenantSupabase(
      TENANT_A,
      'https://abcdefghijklmnopqrst.supabase.co',
      'sb_secret_firm-test-key',
      context.req,
      context.res,
    ),
  );
  assert.equal(original.schemaVersion, 2);

  // The upgrade reads the encrypted connection from central storage.
  // No browser cookie, Supabase URL, or project key is passed again.
  const upgraded = await runWithRequestContext(context.req, () =>
    upgradeTenantSupabaseSchema(TENANT_A, managementToken, context.req, context.res),
  );

  assert.equal(upgraded.schemaVersion, 3);
  assert.equal(upgraded.projectRef, 'abcde…qrst');
  assert.deepEqual(upgraded.appliedMigrations, ['202612250003_dentdesk_tenant_foreign_key_compatibility']);
  assert.deepEqual(postedMigrations, ['202612250003_dentdesk_tenant_foreign_key_compatibility']);
  assert.equal(context.cookieCalls.length, 0);
  const savedConnection = registryRows.get(TENANT_A)?.connection ?? '';
  assert.ok(savedConnection);
  assert.equal(savedConnection.includes(managementToken), false);
  assert.equal(savedConnection.includes('sb_secret_firm-test-key'), false);
});

test('verifies legacy service_role JWT keys with both apikey and Authorization headers', async () => {
  configure();
  const legacyServiceRoleKey = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.signature';
  let apikeyHeader = '';
  let authorizationHeader = '';
  globalThis.fetch = withPlatformRegistry(async (input: string | URL | globalThis.Request, init?: RequestInit) => {
    const url = input instanceof globalThis.Request ? input.url : String(input);
    assert.ok(url.startsWith('https://abcdefghijklmnopqrst.supabase.co/rest/v1/dentdesk_schema_version'));
    const headers = new Headers(init?.headers ?? (input instanceof globalThis.Request ? input.headers : undefined));
    apikeyHeader = headers.get('apikey') ?? '';
    authorizationHeader = headers.get('authorization') ?? '';
    return json([{ version: 2 }]);
  }) as typeof fetch;

  const context = requestContext(TENANT_A);
  await runWithRequestContext(context.req, () =>
    connectTenantSupabase(
      TENANT_A,
      'https://abcdefghijklmnopqrst.supabase.co',
      legacyServiceRoleKey,
      context.req,
      context.res,
    ),
  );

  assert.equal(apikeyHeader, legacyServiceRoleKey);
  assert.equal(authorizationHeader, `Bearer ${legacyServiceRoleKey}`);
});

test('discovers exactly one existing clinic from the Supabase project that is connected', async () => {
  configure();
  const requested: string[] = [];
  globalThis.fetch = withPlatformRegistry(async (input: string | URL | globalThis.Request, init?: RequestInit) => {
    const url = input instanceof globalThis.Request ? input.url : String(input);
    const headers = new Headers(init?.headers ?? (input instanceof globalThis.Request ? input.headers : undefined));
    requested.push(url);
    assert.equal(headers.get('apikey'), 'sb_secret_existing-clinic');
    assert.equal(headers.get('authorization'), null);
    if (url.includes('/dentdesk_schema_version')) return json([{ version: 2 }]);
    if (url.includes('/dentdesk_firm')) return json([{ id: TENANT_A }]);
    throw new Error(`Unexpected request: ${url}`);
  }) as typeof fetch;

  const result = await discoverExistingTenantWorkspace(
    'https://abcdefghijklmnopqrst.supabase.co',
    'sb_secret_existing-clinic',
  );
  assert.deepEqual(result, {
    tenantId: TENANT_A,
    projectRef: 'abcdefghijklmnopqrst',
    schemaVersion: 2,
  });
  assert.equal(requested.length, 2);
});

test('does not invent a clinic when a database has no workspace or existing operational records', async () => {
  configure();
  globalThis.fetch = withPlatformRegistry(async (input: string | URL | globalThis.Request) => {
    const url = input instanceof globalThis.Request ? input.url : String(input);
    if (url.includes('/dentdesk_schema_version')) return json([{ version: 2 }]);
    if (url.includes('/dentdesk_firm')) return json([]);
    if (url.includes('/call_logs') || url.includes('/receptionist_appointments') || url.includes('/conversation_messages')) return json([]);
    throw new Error(`Unexpected request: ${url}`);
  }) as typeof fetch;

  await assert.rejects(
    discoverExistingTenantWorkspace('https://abcdefghijklmnopqrst.supabase.co', 'sb_secret_existing-clinic'),
    { message: /No CounselDesk workspace or existing clinic records/ },
  );
});

test('recovers the original clinic ID from existing call records and creates only a profile placeholder', async () => {
  configure();
  let insertedProfile: Record<string, unknown> | null = null;
  globalThis.fetch = withPlatformRegistry(async (input: string | URL | globalThis.Request, init?: RequestInit) => {
    const url = input instanceof globalThis.Request ? input.url : String(input);
    const method = init?.method ?? (input instanceof globalThis.Request ? input.method : 'GET');
    if (url.includes('/dentdesk_schema_version')) return json([{ version: 2 }]);
    if (url.includes('/dentdesk_firm') && method === 'GET') return json([]);
    if (url.includes('/call_logs')) return json([{ tenant_id: TENANT_A }, { tenant_id: TENANT_A }]);
    if (url.includes('/receptionist_appointments') || url.includes('/conversation_messages')) return json([]);
    if (url.includes('/dentdesk_firm') && method === 'POST') {
      insertedProfile = typeof init?.body === 'string'
        ? JSON.parse(init.body) as Record<string, unknown>
        : input instanceof Request ? await input.clone().json() as Record<string, unknown> : null;
      return json({ id: TENANT_A }, 201);
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  }) as typeof fetch;

  const result = await discoverExistingTenantWorkspace(
    'https://abcdefghijklmnopqrst.supabase.co',
    'sb_secret_existing-clinic',
  );
  assert.equal(result.tenantId, TENANT_A);
  assert.equal(result.schemaVersion, 2);
  const savedProfile = insertedProfile as unknown as Record<string, unknown>;
  assert.ok(savedProfile);
  assert.equal(savedProfile.id, TENANT_A);
  assert.equal(savedProfile.name, 'Clinic abcdef');
  assert.equal((savedProfile.receptionist_config as Record<string, unknown>).profile_needs_setup, true);
});

test('rejects a clinic project containing multiple workspace rows', async () => {
  configure();
  globalThis.fetch = withPlatformRegistry(async (input: string | URL | globalThis.Request) => {
    const url = input instanceof globalThis.Request ? input.url : String(input);
    if (url.includes('/dentdesk_schema_version')) return json([{ version: 2 }]);
    if (url.includes('/dentdesk_firm')) return json([{ id: TENANT_A }, { id: TENANT_B }]);
    throw new Error(`Unexpected request: ${url}`);
  }) as typeof fetch;

  await assert.rejects(
    discoverExistingTenantWorkspace('https://abcdefghijklmnopqrst.supabase.co', 'sb_secret_existing-clinic'),
    { message: /more than one CounselDesk workspace/ },
  );
});

test('reads only the active clinic connection and rejects a different clinic ID', async () => {
  configure();
  globalThis.fetch = withPlatformRegistry(async (input: string | URL | globalThis.Request, init?: RequestInit) => {
    const url = input instanceof globalThis.Request ? input.url : String(input);
    const headers = new Headers(init?.headers ?? (input instanceof globalThis.Request ? input.headers : undefined));
    if (url.startsWith('https://abcdefghijklmnopqrst.supabase.co/rest/v1/dentdesk_schema_version')) {
      const accept = headers.get('accept') ?? '';
      return accept.includes('application/vnd.pgrst.object+json')
        ? json({ version: 2 })
        : json([{ version: 2 }]);
    }
    throw new Error(`Unexpected request: ${url}`);
  }) as typeof fetch;

  const context = requestContext(TENANT_A);
  await runWithRequestContext(context.req, async () => {
    await connectTenantSupabase(TENANT_A, 'https://abcdefghijklmnopqrst.supabase.co', 'sb_secret_firm-test-key', context.req, context.res);
    const status = await getTenantSupabaseStatus(TENANT_A);
    assert.equal(status.configured, true);
    assert.equal(status.projectRef, 'abcde…qrst');
    assert.equal(status.schemaVersion, 2);
    assert.equal(typeof status.lastVerifiedAt, 'string');
    const client = await getTenantSupabase(TENANT_A);
    assert.ok(client);
    await assert.rejects(getTenantSupabase(TENANT_B), { message: /Connect this firm’s own Supabase project/ });
  });
});

test('stores and retrieves provider credentials in the clinic database, not in a shared project', async () => {
  configure();
  let savedEnvelope: Record<string, unknown> | null = null;
  const requests: string[] = [];
  globalThis.fetch = withPlatformRegistry(async (input: string | URL | globalThis.Request, init?: RequestInit) => {
    const url = input instanceof globalThis.Request ? input.url : String(input);
    const method = init?.method ?? (input instanceof globalThis.Request ? input.method : 'GET');
    const headers = new Headers(init?.headers ?? (input instanceof globalThis.Request ? input.headers : undefined));
    requests.push(`${method} ${url}`);
    assert.ok(url.startsWith('https://abcdefghijklmnopqrst.supabase.co/'));
    assert.equal(headers.get('apikey'), 'sb_secret_firm-test-key');
    assert.equal(headers.get('authorization'), null);

    if (url.includes('/dentdesk_schema_version')) return json([{ version: 2 }]);
    if (url.includes('/dentdesk_tenant_integrations') && method === 'POST') {
      savedEnvelope = typeof init?.body === 'string'
        ? JSON.parse(init.body) as Record<string, unknown>
        : input instanceof Request ? await input.clone().json() as Record<string, unknown> : null;
      return new Response(null, { status: 204 });
    }
    if (url.includes('/dentdesk_tenant_integrations') && method === 'GET') {
      assert.ok(savedEnvelope);
      return json({ ...savedEnvelope, status: 'connected' });
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  }) as typeof fetch;

  const context = requestContext(TENANT_A);
  await runWithRequestContext(context.req, async () => {
    await connectTenantSupabase(TENANT_A, 'https://abcdefghijklmnopqrst.supabase.co', 'sb_secret_firm-test-key', context.req, context.res);
    await saveTenantIntegrationSecret(TENANT_A, 'gemini', { apiKey: 'gemini-private-provider-key' });
    assert.ok(savedEnvelope);
    assert.equal(savedEnvelope.provider, 'gemini');
    assert.equal(savedEnvelope.status, 'connected');
    assert.equal(typeof savedEnvelope.ciphertext, 'string');
    assert.equal(typeof savedEnvelope.nonce, 'string');
    assert.equal(typeof savedEnvelope.auth_tag, 'string');
    assert.equal(JSON.stringify(savedEnvelope).includes('gemini-private-provider-key'), false);

    const result = await getTenantIntegrationSecret(TENANT_A, 'gemini');
    assert.deepEqual(result, { apiKey: 'gemini-private-provider-key' });
  });

  assert.ok(requests.every((entry) => entry.includes('abcdefghijklmnopqrst.supabase.co')));
  assert.equal(requests.some((entry) => entry.includes('platform')), false);
});

test('rejects publishable keys and malformed project URLs before making a network request', async () => {
  configure();
  let called = false;
  globalThis.fetch = withPlatformRegistry(async () => {
    called = true;
    return json([]);
  }) as typeof fetch;
  const context = requestContext(TENANT_A);

  await runWithRequestContext(context.req, async () => {
    await assert.rejects(
      connectTenantSupabase(TENANT_A, 'https://abcdefghijklmnopqrst.supabase.co', 'sb_publishable_not-a-secret', context.req, context.res),
      { message: /secret\/service-role key/ },
    );
    await assert.rejects(
      connectTenantSupabase(TENANT_A, 'http://abcdefghijklmnopqrst.supabase.co', 'sb_secret_test', context.req, context.res),
      { message: /HTTPS project URL/ },
    );
  });
  assert.equal(called, false);
});

test('disconnect disables the shared registry connection and prevents stale device cookies from restoring it', async () => {
  configure();
  globalThis.fetch = withPlatformRegistry(async () => {
    throw new Error('A disconnected firm must not contact its tenant database.');
  }) as typeof fetch;
  const context = requestContext(TENANT_A, 'opaque-encrypted-cookie');
  await disconnectTenantSupabase(TENANT_A, context.req, context.res);
  assert.equal(context.clearCalls.length, 1);
  assert.equal(context.clearCalls[0]!.name, `counseldesk_tenant_${TENANT_A}`);
  assert.equal(context.clearCalls[0]!.options.path, `/api/tenants/${TENANT_A}`);
  assert.equal((context.req.cookies as Record<string, string>)[`counseldesk_tenant_${TENANT_A}`], undefined);
  assert.equal(registryRows.get(TENANT_A)?.connection, null);
  assert.equal(registryRows.get(TENANT_A)?.disconnected, true);

  (context.req as Request & { cookies?: Record<string, string> }).cookies = {
    [`counseldesk_tenant_${TENANT_A}`]: 'stale-device-cookie',
  };
  const status = await runWithRequestContext(context.req, () => getTenantSupabaseStatus(TENANT_A));
  assert.deepEqual(status, { configured: false });
  assert.equal(registryRows.get(TENANT_A)?.disconnected, true);
});

test('rolls back the partially created firm row and encrypted provider secrets after onboarding fails', async () => {
  configure();
  const deleted: string[] = [];
  globalThis.fetch = withPlatformRegistry(async (input: string | URL | globalThis.Request, init?: RequestInit) => {
    const url = input instanceof globalThis.Request ? input.url : String(input);
    const method = init?.method ?? (input instanceof globalThis.Request ? input.method : 'GET');
    if (url.includes('/rest/v1/dentdesk_schema_version')) return json([{ version: 2 }]);
    if (method === 'DELETE' && url.includes('/dentdesk_tenant_integrations')) {
      deleted.push('integrations');
      assert.match(url, /provider=in\./);
      return new Response(null, { status: 204 });
    }
    if (method === 'DELETE' && url.includes('/dentdesk_firm')) {
      deleted.push('firm');
      assert.ok(url.includes('id=eq.' + TENANT_A));
      return new Response(null, { status: 204 });
    }
    throw new Error('Unexpected request: ' + method + ' ' + url);
  }) as typeof fetch;

  const context = requestContext(TENANT_A);
  await runWithRequestContext(context.req, async () => {
    await connectTenantSupabase(
      TENANT_A,
      'https://abcdefghijklmnopqrst.supabase.co',
      'sb_secret_firm-test-key',
      context.req,
      context.res,
    );
    await deleteCompany(TENANT_A);
    await disconnectTenantSupabase(TENANT_A, context.req, context.res);
  });

  assert.deepEqual(deleted.sort(), ['firm', 'integrations']);
  assert.equal(context.clearCalls.length, 1);
});

test('surfaces the sanitized SQL error when Supabase rejects migration 0002', async () => {
  configure();
  let submittedSecondMigration = false;
  globalThis.fetch = withPlatformRegistry(async (input: string | URL | globalThis.Request, init?: RequestInit) => {
    const url = input instanceof globalThis.Request ? input.url : String(input);
    const method = init?.method ?? (input instanceof globalThis.Request ? input.method : 'GET');
    if (url.includes('/rest/v1/dentdesk_schema_version')) return json([{ version: 1 }]);
    if (url.endsWith('/database/migrations') && method === 'GET') {
      return json([{ version: '202612250001', name: '202612250001_dentdesk_operational_schema' }]);
    }
    if (url.endsWith('/database/migrations') && method === 'POST') {
      const body = JSON.parse(String(init?.body)) as { name: string; query: string };
      assert.equal(body.name, '202612250002_dentdesk_workspace_and_integrations');
      assert.doesNotMatch(body.query, /\bBEGIN\s*;|\bCOMMIT\s*;/i);
      submittedSecondMigration = true;
      return json({
        message: 'syntax error at or near "BEGIN"',
        code: '42601',
        details: 'The submitted migration must not manage its own transaction.',
      }, 400);
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  }) as typeof fetch;

  await assert.rejects(
    applyTenantMigrations(
      'https://abcdefghijklmnopqrst.supabase.co',
      'sb_secret_firm-test-key',
      'sbp_test_management_token',
    ),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /syntax error at or near/);
      assert.match(error.message, /PostgreSQL 42601/);
      assert.doesNotMatch(error.message, /sb_secret_firm-test-key|sbp_test_management_token/);
      return true;
    },
  );
  assert.equal(submittedSecondMigration, true);
});

test('creates a fresh firm without adopting or scanning legacy operational rows from other tenant IDs', async () => {
  configure();
  const requests: Array<{ table: string; method: string; url: string }> = [];
  const newTenantId = '00000000-0000-4000-8000-000000000003';
  const firmRow = {
    id: newTenantId,
    slug: 'new-test-firm',
    name: 'New Test Firm',
    business_type: 'law_firm',
    is_active: true,
    timezone: 'America/New_York',
    receptionist_config: { firm_name: 'New Test Firm' },
    integration_status: {},
    created_at: '2026-12-25T00:00:00.000Z',
  };
  globalThis.fetch = withPlatformRegistry(async (input: string | URL | globalThis.Request, init?: RequestInit) => {
    const url = input instanceof globalThis.Request ? input.url : String(input);
    const method = init?.method ?? (input instanceof globalThis.Request ? input.method : 'GET');
    const parsed = new URL(url);
    const table = parsed.pathname.split('/').filter(Boolean).at(-1) ?? '';
    requests.push({ table, method, url });
    if (url.includes('/rest/v1/dentdesk_schema_version')) return json([{ version: 2 }]);
    if (table === 'dentdesk_firm' && method === 'GET') return json([]);
    if (table === 'dentdesk_firm' && method === 'POST') {
      const body = typeof init?.body === 'string'
        ? JSON.parse(init.body) as Record<string, unknown>
        : input instanceof Request ? await input.clone().json() as Record<string, unknown> : {};
      assert.equal(body.id, newTenantId);
      assert.equal(body.name, 'New Test Firm');
      return json(firmRow, 201);
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  }) as typeof fetch;

  const context = requestContext(newTenantId);
  await runWithRequestContext(context.req, async () => {
    await connectTenantSupabase(
      newTenantId,
      'https://abcdefghijklmnopqrst.supabase.co',
      'sb_secret_firm-test-key',
      context.req,
      context.res,
    );
    const created = await createCompany({
      id: newTenantId,
      slug: 'new-test-firm',
      name: 'New Test Firm',
      businessType: 'law_firm',
      timezone: 'America/New_York',
      receptionistConfig: { firm_name: 'New Test Firm' },
    });
    assert.equal(created.id, newTenantId);
    assert.equal(created.name, 'New Test Firm');
  });

  assert.deepEqual(
    requests.map(({ table, method }) => [table, method]),
    [
      ['dentdesk_schema_version', 'GET'],
      ['dentdesk_firm', 'GET'],
      ['dentdesk_firm', 'POST'],
    ],
  );
  assert.ok(requests.every(({ table }) => ![
    'call_logs',
    'receptionist_appointments',
    'conversation_messages',
  ].includes(table)));
});


test('requires firm schema v3 before enabling voice call persistence', () => {
  assert.equal(VOICE_REQUIRED_SCHEMA_VERSION, 3);
  assert.equal(isVoiceDatabaseSchemaReady(undefined), false);
  assert.equal(isVoiceDatabaseSchemaReady(2), false);
  assert.equal(isVoiceDatabaseSchemaReady(3), true);
  assert.equal(isVoiceDatabaseSchemaReady(4), true);
});


test('does not report reschedule persistence when the original dashboard appointment is missing', async () => {
  configure();
  const requests: string[] = [];
  globalThis.fetch = withPlatformRegistry(async (input: string | URL | globalThis.Request, init?: RequestInit) => {
    const url = input instanceof globalThis.Request ? input.url : String(input);
    const method = init?.method ?? (input instanceof globalThis.Request ? input.method : 'GET');
    requests.push(`${method} ${url}`);
    if (url.includes('/rest/v1/dentdesk_schema_version')) return json([{ version: 3 }]);
    if (url.includes('/rest/v1/receptionist_appointments') && method === 'GET') {
      return json({
        code: 'PGRST116',
        details: 'The result contains 0 rows',
        message: 'JSON object requested, multiple (or no) rows returned',
      }, 406);
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  }) as typeof fetch;

  const context = requestContext(TENANT_A);
  await runWithRequestContext(context.req, async () => {
    await connectTenantSupabase(
      TENANT_A,
      'https://abcdefghijklmnopqrst.supabase.co',
      'sb_secret_firm-test-key',
      context.req,
      context.res,
    );
    await assert.rejects(
      recordReschedule(TENANT_A, 'booking-old', 'booking-new', '2026-12-30T15:00:00.000Z'),
      { message: /original consultation is not present/ },
    );
  });
  assert.equal(requests.filter((request) => request.startsWith('PATCH ') || request.startsWith('POST ')).length, 0);
});

test('updates an existing appointment in place when Cal.com retains the booking UID', async () => {
  configure();
  const appointmentWrites: Array<{ method: string; body: Record<string, unknown> }> = [];
  globalThis.fetch = withPlatformRegistry(async (input: string | URL | globalThis.Request, init?: RequestInit) => {
    const url = input instanceof globalThis.Request ? input.url : String(input);
    const method = init?.method ?? (input instanceof globalThis.Request ? input.method : 'GET');
    if (url.includes('/rest/v1/dentdesk_schema_version')) return json([{ version: 3 }]);
    if (url.includes('/rest/v1/receptionist_appointments') && method === 'GET') {
      return json({
        id: 'appointment-row',
        tenant_id: TENANT_A,
        cal_booking_uid: 'booking-same',
        status: 'accepted',
        starts_at: '2026-12-29T15:00:00.000Z',
        ends_at: '2026-12-29T16:00:00.000Z',
        appointment_type: 'Consultation',
        attendee_name: 'Test Client',
        attendee_email: 'client@example.com',
      });
    }
    if (url.includes('/rest/v1/receptionist_appointments') && method === 'PATCH') {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
      appointmentWrites.push({ method, body });
      return json({ id: 'appointment-row' });
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  }) as typeof fetch;

  const context = requestContext(TENANT_A);
  await runWithRequestContext(context.req, async () => {
    await connectTenantSupabase(
      TENANT_A,
      'https://abcdefghijklmnopqrst.supabase.co',
      'sb_secret_firm-test-key',
      context.req,
      context.res,
    );
    await recordReschedule(
      TENANT_A,
      'booking-same',
      'booking-same',
      '2026-12-30T15:00:00.000Z',
      '2026-12-30T16:00:00.000Z',
    );
  });

  assert.equal(appointmentWrites.length, 1);
  assert.equal(appointmentWrites[0]!.body.status, 'accepted');
  assert.equal(appointmentWrites[0]!.body.starts_at, '2026-12-30T15:00:00.000Z');
  assert.equal(appointmentWrites[0]!.body.ends_at, '2026-12-30T16:00:00.000Z');
});

test('archives the old row only after the replacement reschedule record is saved', async () => {
  configure();
  const appointmentWrites: Array<{ method: string; body: Record<string, unknown> }> = [];
  globalThis.fetch = withPlatformRegistry(async (input: string | URL | globalThis.Request, init?: RequestInit) => {
    const url = input instanceof globalThis.Request ? input.url : String(input);
    const method = init?.method ?? (input instanceof globalThis.Request ? input.method : 'GET');
    if (url.includes('/rest/v1/dentdesk_schema_version')) return json([{ version: 3 }]);
    if (url.includes('/rest/v1/receptionist_appointments') && method === 'GET') {
      return json({
        id: 'old-row',
        tenant_id: TENANT_A,
        cal_booking_uid: 'booking-old',
        status: 'accepted',
        starts_at: '2026-12-29T15:00:00.000Z',
        ends_at: '2026-12-29T16:00:00.000Z',
        appointment_type: 'Consultation',
        attendee_name: 'Test Client',
        attendee_email: 'client@example.com',
      });
    }
    if (url.includes('/rest/v1/receptionist_appointments') && (method === 'POST' || method === 'PATCH')) {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
      appointmentWrites.push({ method, body });
      return json({ id: method === 'POST' ? 'new-row' : 'old-row' });
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  }) as typeof fetch;

  const context = requestContext(TENANT_A);
  await runWithRequestContext(context.req, async () => {
    await connectTenantSupabase(
      TENANT_A,
      'https://abcdefghijklmnopqrst.supabase.co',
      'sb_secret_firm-test-key',
      context.req,
      context.res,
    );
    await recordReschedule(
      TENANT_A,
      'booking-old',
      'booking-new',
      '2026-12-30T15:00:00.000Z',
      '2026-12-30T16:00:00.000Z',
    );
  });

  assert.deepEqual(appointmentWrites.map((write) => write.method), ['POST', 'PATCH']);
  assert.equal(appointmentWrites[0]!.body.cal_booking_uid, 'booking-new');
  assert.equal(appointmentWrites[1]!.body.status, 'rescheduled');
});

test('does not report cancellation persistence when no appointment row was updated', async () => {
  configure();
  globalThis.fetch = withPlatformRegistry(async (input: string | URL | globalThis.Request, init?: RequestInit) => {
    const url = input instanceof globalThis.Request ? input.url : String(input);
    const method = init?.method ?? (input instanceof globalThis.Request ? input.method : 'GET');
    if (url.includes('/rest/v1/dentdesk_schema_version')) return json([{ version: 3 }]);
    if (url.includes('/rest/v1/receptionist_appointments') && method === 'PATCH') {
      return json({
        code: 'PGRST116',
        details: 'The result contains 0 rows',
        message: 'JSON object requested, multiple (or no) rows returned',
      }, 406);
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  }) as typeof fetch;

  const context = requestContext(TENANT_A);
  await runWithRequestContext(context.req, async () => {
    await connectTenantSupabase(
      TENANT_A,
      'https://abcdefghijklmnopqrst.supabase.co',
      'sb_secret_firm-test-key',
      context.req,
      context.res,
    );
    await assert.rejects(
      updateAppointmentStatus(TENANT_A, 'booking-missing', 'cancelled'),
      { message: /No matching consultation record/ },
    );
  });
});
