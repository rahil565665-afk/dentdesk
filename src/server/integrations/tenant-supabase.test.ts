import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import {
  connectTenantSupabase,
  disconnectTenantSupabase,
  getTenantSupabase,
  getTenantSupabaseStatus,
  saveTenantIntegrationSecret,
  getTenantIntegrationSecret,
} from './tenant-supabase.js';
import { resetPlatformSupabaseClientForTests } from './platform-supabase.js';
import { calcomIntegrationStatus, cartesiaIntegrationStatus } from './provider-status.js';

const envKeys = [
  'PLATFORM_SUPABASE_URL',
  'PLATFORM_SUPABASE_SECRET_KEY',
  'TENANT_CREDENTIAL_ENCRYPTION_KEY',
  'NODE_ENV',
];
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
  resetPlatformSupabaseClientForTests();
});

function configure() {
  process.env.NODE_ENV = 'test';
  process.env.PLATFORM_SUPABASE_URL = 'https://platformprojectabcdefghijkl.supabase.co';
  process.env.PLATFORM_SUPABASE_SECRET_KEY = 'sb_secret_platform-test-key';
  process.env.TENANT_CREDENTIAL_ENCRYPTION_KEY = 'a'.repeat(64);
  console.error = () => undefined;
}

function reply(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json', 'content-range': '0-0/1' },
  });
}

test('verifies firm Supabase and stores only an encrypted envelope in Platform Supabase', async () => {
  configure();
  const requests: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));

    if (url.startsWith('https://abcdefghijklmnopqrst.supabase.co/')) {
      assert.equal(method, 'GET');
      assert.equal(headers.get('apikey'), 'sb_secret_firm-test-key');
      assert.equal(headers.get('authorization'), null);
      return reply([{ version: 1 }]);
    }

    if (url.startsWith(process.env.PLATFORM_SUPABASE_URL!)) {
      assert.equal(headers.get('apikey'), 'sb_secret_platform-test-key');
      assert.equal(headers.get('authorization'), null);
      const body = typeof init?.body === 'string'
        ? JSON.parse(init.body) as Record<string, unknown>
        : input instanceof Request
          ? await input.clone().json() as Record<string, unknown>
          : undefined;
      requests.push({ url, method, body });
      if (url.includes('/tenant_integrations')) return new Response(null, { status: 204 });
      if (url.includes('/platform_audit_events')) return new Response(null, { status: 201 });
    }

    throw new Error(`Unexpected request: ${method} ${url}`);
  }) as typeof fetch;

  const result = await connectTenantSupabase(
    '00000000-0000-4000-8000-000000000001',
    'https://abcdefghijklmnopqrst.supabase.co',
    ' sb_secret_firm-test-key ',
  );

  assert.deepEqual(result, {
    connected: true,
    projectRef: 'abcde…qrst',
    schemaVersion: 1,
  });
  const save = requests.find((request) => request.url.includes('/tenant_integrations'));
  assert.ok(save);
  assert.equal(save.method, 'POST');
  assert.equal(save.body?.provider, 'supabase');
  assert.equal(save.body?.status, 'connected');
  assert.equal(typeof save.body?.ciphertext, 'string');
  assert.equal(typeof save.body?.nonce, 'string');
  assert.equal(typeof save.body?.auth_tag, 'string');
  assert.equal(JSON.stringify(save.body).includes('sb_secret_firm-test-key'), false);
  assert.ok(requests.some((request) => request.url.includes('/platform_audit_events')));
});

test('decrypts the saved firm credential only on the server and queries that firm project', async () => {
  configure();
  const saved: { current: Record<string, unknown> | null } = { current: null };
  let savedVerified = false;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));

    if (url.startsWith('https://abcdefghijklmnopqrst.supabase.co/rest/v1/dentdesk_schema_version')) {
      return reply([{ version: 1 }]);
    }

    if (url.startsWith(process.env.PLATFORM_SUPABASE_URL!)) {
      assert.equal(headers.get('apikey'), 'sb_secret_platform-test-key');
      assert.equal(headers.get('authorization'), null);
      if (url.includes('/tenant_integrations') && method === 'POST') {
        saved.current = typeof init?.body === 'string'
          ? JSON.parse(init.body) as Record<string, unknown>
          : input instanceof Request ? await input.clone().json() as Record<string, unknown> : null;
        savedVerified = true;
        return new Response(null, { status: 204 });
      }
      if (url.includes('/tenant_integrations') && method === 'GET') {
        return reply({
          ...saved.current,
          tenant_id: '00000000-0000-4000-8000-000000000001',
          updated_at: '2026-12-24T00:00:00.000Z',
          last_verified_at: '2026-12-24T00:00:00.000Z',
          status: 'connected',
        });
      }
      if (url.includes('/platform_audit_events')) return new Response(null, { status: 201 });
    }

    if (url.startsWith('https://abcdefghijklmnopqrst.supabase.co/rest/v1/call_logs')) {
      assert.equal(savedVerified, true);
      assert.equal(headers.get('apikey'), 'sb_secret_firm-test-key');
      assert.equal(headers.get('authorization'), null);
      return reply([{ id: 'call-1' }]);
    }

    throw new Error(`Unexpected request: ${method} ${url}`);
  }) as typeof fetch;

  const tenantId = '00000000-0000-4000-8000-000000000001';
  await connectTenantSupabase(tenantId, 'https://abcdefghijklmnopqrst.supabase.co', 'sb_secret_firm-test-key');

  const status = await getTenantSupabaseStatus(tenantId);
  assert.deepEqual(status, {
    configured: true,
    projectRef: 'abcde…qrst',
    schemaVersion: 1,
    lastVerifiedAt: '2026-12-24T00:00:00.000Z',
  });

  const db = await getTenantSupabase(tenantId);
  const result = await db.from('call_logs').select('id').limit(1);
  assert.equal(result.error, null);
  assert.equal(result.data?.[0]?.id, 'call-1');
});

test('rejects publishable firm keys and malformed URLs before saving any integration', async () => {
  configure();
  let called = false;
  globalThis.fetch = (async () => {
    called = true;
    return reply([]);
  }) as typeof fetch;

  await assert.rejects(
    connectTenantSupabase(
      '00000000-0000-4000-8000-000000000001',
      'https://abcdefghijklmnopqrst.supabase.co',
      'sb_publishable_not-a-secret',
    ),
    { message: /secret\/service-role key/ },
  );
  await assert.rejects(
    connectTenantSupabase(
      '00000000-0000-4000-8000-000000000001',
      'http://abcdefghijklmnopqrst.supabase.co',
      'sb_secret_test',
    ),
    { message: /HTTPS project URL/ },
  );
  assert.equal(called, false);
});

test('disconnect deletes only the firm Supabase integration and records a redacted audit event', async () => {
  configure();
  const requests: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    requests.push(`${method} ${url}`);
    return new Response(null, { status: method === 'POST' ? 201 : 204 });
  }) as typeof fetch;

  await disconnectTenantSupabase('00000000-0000-4000-8000-000000000001');
  assert.equal(requests.length, 2);
  assert.match(requests[0]!, /^DELETE .*tenant_integrations/);
  assert.match(requests[0]!, /provider=eq\.supabase/);
  assert.match(requests[1]!, /^POST .*platform_audit_events/);
});

test('allows Cartesia API key and voice ID to be saved in separate steps', () => {
  const withKey = cartesiaIntegrationStatus(
    { configured: false },
    { apiKeyProvided: true, voiceIdConfigured: false, updatedAt: '2026-12-24T00:00:00.000Z' },
  );
  assert.equal(withKey.configured, false);
  assert.equal(withKey.apiKeyConfigured, true);

  const complete = cartesiaIntegrationStatus(
    withKey,
    { apiKeyProvided: false, voiceIdConfigured: true, updatedAt: '2026-12-24T00:01:00.000Z' },
  );
  assert.equal(complete.configured, true);
  assert.equal(complete.apiKeyConfigured, true);
  assert.equal(complete.voiceIdConfigured, true);
});

test('allows Cal.com API key and event selector to be saved in separate steps', () => {
  const withKey = calcomIntegrationStatus(
    { configured: false },
    { apiKeyProvided: true, selectorConfigured: false, updatedAt: '2026-12-24T00:00:00.000Z' },
  );
  assert.equal(withKey.configured, false);
  assert.equal(withKey.apiKeyConfigured, true);

  const complete = calcomIntegrationStatus(
    withKey,
    { apiKeyProvided: false, selectorConfigured: true, updatedAt: '2026-12-24T00:01:00.000Z' },
  );
  assert.equal(complete.configured, true);
  assert.equal(complete.apiKeyConfigured, true);
  assert.equal(complete.selectorConfigured, true);
});

test('encrypts firm-specific voice-provider keys and decrypts them only server-side', async () => {
  configure();
  const saved: { current: Record<string, unknown> | null } = { current: null };

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    if (url.includes('/tenant_integrations') && method === 'POST') {
      saved.current = typeof init?.body === 'string'
        ? JSON.parse(init.body) as Record<string, unknown>
        : input instanceof Request ? await input.clone().json() as Record<string, unknown> : null;
      return new Response(null, { status: 204 });
    }
    if (url.includes('/tenant_integrations') && method === 'GET') {
      assert.ok(saved.current);
      return reply({ ...saved.current, status: 'connected' });
    }
    if (url.includes('/platform_audit_events')) return new Response(null, { status: 201 });
    throw new Error(`Unexpected request: ${method} ${url}`);
  }) as typeof fetch;

  const tenantId = '00000000-0000-4000-8000-000000000001';
  await saveTenantIntegrationSecret(tenantId, 'gemini', { apiKey: 'gemini-secret-provider-key' });
  assert.ok(saved.current);
  assert.equal(saved.current.provider, 'gemini');
  assert.equal(saved.current.status, 'connected');
  assert.equal(typeof saved.current.ciphertext, 'string');
  assert.equal(typeof saved.current.nonce, 'string');
  assert.equal(typeof saved.current.auth_tag, 'string');
  assert.equal(JSON.stringify(saved.current).includes('gemini-secret-provider-key'), false);

  const decrypted = await getTenantIntegrationSecret(tenantId, 'gemini');
  assert.deepEqual(decrypted, { apiKey: 'gemini-secret-provider-key' });
});
