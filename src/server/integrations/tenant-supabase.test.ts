import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { connectTenantSupabase, listControlPlaneTenants } from './tenant-supabase.js';
import { calcomIntegrationStatus, cartesiaIntegrationStatus } from './provider-status.js';

const envKeys = ['CONTROL_PLANE_API_URL', 'CONTROL_PLANE_SERVICE_TOKEN', 'TENANT_CREDENTIAL_ENCRYPTION_KEY'];
const originalEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
const originalFetch = globalThis.fetch;
const originalConsoleError = console.error;

afterEach(() => {
  for (const key of envKeys) {
    const value = originalEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  globalThis.fetch = originalFetch;
  console.error = originalConsoleError;
});

function configure(url = 'https://control-plane.example.workers.dev') {
  process.env.CONTROL_PLANE_API_URL = url;
  process.env.CONTROL_PLANE_SERVICE_TOKEN = 'test-only-control-plane-token';
  console.error = () => undefined;
}

function mockResponse(status: number, payload: unknown) {
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer test-only-control-plane-token');
    return new Response(JSON.stringify(payload), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
}

test('lists tenants through the protected control-plane endpoint', async () => {
  configure();
  mockResponse(200, { tenants: [{ id: 'tenant-1' }] });
  assert.deepEqual(await listControlPlaneTenants(), [{ id: 'tenant-1' }]);
});

test('identifies a mismatched Vercel and Worker service token', async () => {
  configure();
  mockResponse(401, { error: 'Unauthorized' });
  await assert.rejects(listControlPlaneTenants(), {
    message: /CONTROL_PLANE_SERVICE_TOKEN.*match.*SERVICE_TOKEN/,
  });
});

test('identifies a missing Worker or incorrect control-plane URL', async () => {
  configure();
  mockResponse(404, { error: 'Not found' });
  await assert.rejects(listControlPlaneTenants(), {
    message: /HTTP 404.*CONTROL_PLANE_API_URL.*Worker is deployed/,
  });
});

test('identifies a missing D1 binding or unapplied control-plane migration', async () => {
  configure();
  mockResponse(500, { error: 'Internal server error' });
  await assert.rejects(listControlPlaneTenants(), {
    message: /D1 database.*DB binding.*migrations/,
  });
});

test('rejects a control-plane URL containing a path or query string', async () => {
  configure('https://control-plane.example.workers.dev/v1');
  await assert.rejects(listControlPlaneTenants(), {
    message: /must contain only the control-plane origin/,
  });
});

test('reports a network or workers.dev reachability failure separately', async () => {
  configure();
  globalThis.fetch = (async () => { throw new TypeError('connection failed'); }) as typeof fetch;
  await assert.rejects(listControlPlaneTenants(), {
    message: /could not be reached.*CONTROL_PLANE_API_URL.*workers.dev/,
  });
});

test('stores Supabase secret keys as apikey credentials, not bearer JWTs', async () => {
  configure();
  process.env.TENANT_CREDENTIAL_ENCRYPTION_KEY = 'a'.repeat(64);
  let calls = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls += 1;
    const headers = new Headers(init?.headers);
    if (calls === 1) {
      assert.match(String(input), /\/rest\/v1\/dentdesk_schema_version/);
      assert.equal(headers.get('apikey'), 'sb_secret_test-key');
      assert.equal(headers.get('authorization'), null);
      return new Response('[{"version":1}]', { status: 200, headers: { 'content-type': 'application/json' } });
    }
    assert.match(String(input), /\/v1\/tenants\//);
    assert.equal(headers.get('authorization'), 'Bearer test-only-control-plane-token');
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    assert.equal(body.schemaVersion, 1);
    assert.equal(typeof body.ciphertext, 'string');
    assert.equal(typeof body.nonce, 'string');
    assert.equal(typeof body.authTag, 'string');
    return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  const result = await connectTenantSupabase(
    '00000000-0000-4000-8000-000000000001',
    'https://abcdefghijklmnopqrst.supabase.co',
    ' sb_secret_test-key ',
  );
  assert.equal(calls, 2);
  assert.equal(result.connected, true);
  assert.equal(result.schemaVersion, 1);
});

test('allows Cartesia API key and voice ID to be saved in separate steps', () => {
  const withKey = cartesiaIntegrationStatus(
    { configured: false },
    { apiKeyProvided: true, voiceIdConfigured: false, updatedAt: '2026-12-23T00:00:00.000Z' },
  );
  assert.equal(withKey.configured, false);
  assert.equal(withKey.apiKeyConfigured, true);

  const complete = cartesiaIntegrationStatus(
    withKey,
    { apiKeyProvided: false, voiceIdConfigured: true, updatedAt: '2026-12-23T00:01:00.000Z' },
  );
  assert.equal(complete.configured, true);
  assert.equal(complete.apiKeyConfigured, true);
  assert.equal(complete.voiceIdConfigured, true);
});

test('allows Cal.com API key and event selector to be saved in separate steps', () => {
  const withKey = calcomIntegrationStatus(
    { configured: false },
    { apiKeyProvided: true, selectorConfigured: false, updatedAt: '2026-12-23T00:00:00.000Z' },
  );
  assert.equal(withKey.configured, false);
  assert.equal(withKey.apiKeyConfigured, true);

  const complete = calcomIntegrationStatus(
    withKey,
    { apiKeyProvided: false, selectorConfigured: true, updatedAt: '2026-12-23T00:01:00.000Z' },
  );
  assert.equal(complete.configured, true);
  assert.equal(complete.apiKeyConfigured, true);
  assert.equal(complete.selectorConfigured, true);
});
