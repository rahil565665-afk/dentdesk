import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { listControlPlaneTenants } from './tenant-supabase.js';

const envKeys = ['CONTROL_PLANE_API_URL', 'CONTROL_PLANE_SERVICE_TOKEN'];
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
