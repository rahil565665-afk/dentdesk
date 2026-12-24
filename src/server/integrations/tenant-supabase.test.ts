import assert from 'node:assert/strict';
import { createCipheriv, randomBytes } from 'node:crypto';
import { afterEach, test } from 'node:test';
import { connectTenantSupabase, validateSupabaseUrl } from './tenant-supabase.js';
import { decryptTenantCredential, encryptTenantCredential, type CredentialEnvelope } from './credential-encryption.js';
import { resetPlatformSupabaseForTests } from './platform-supabase.js';
import { calcomIntegrationStatus, cartesiaIntegrationStatus } from './provider-status.js';
import { createServerSupabaseClient } from './supabase-server-client.js';

const envKeys = [
  'PLATFORM_SUPABASE_URL',
  'PLATFORM_SUPABASE_SECRET_KEY',
  'TENANT_CREDENTIAL_ENCRYPTION_KEY',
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
  resetPlatformSupabaseForTests();
});

function configure() {
  process.env.PLATFORM_SUPABASE_URL = 'https://platformproject12345.supabase.co';
  process.env.PLATFORM_SUPABASE_SECRET_KEY = 'sb_secret_platform-test-key';
  process.env.TENANT_CREDENTIAL_ENCRYPTION_KEY = 'a'.repeat(64);
  console.error = () => undefined;
}

test('binds new credential envelopes to one tenant and still reads legacy D1 v1 envelopes', () => {
  configure();
  const tenantId = '00000000-0000-4000-8000-000000000001';
  const otherTenantId = '00000000-0000-4000-8000-000000000002';
  const secretPayload = JSON.stringify({
    url: 'https://abcdefghijklmnopqrst.supabase.co',
    secretKey: 'sb_secret_tenant-test-key',
  });

  const current = encryptTenantCredential(secretPayload, tenantId);
  assert.equal(current.keyVersion, 2);
  assert.equal(decryptTenantCredential(current, tenantId), secretPayload);
  assert.throws(() => decryptTenantCredential(current, otherTenantId));

  // The old Cloudflare Worker stored v1 envelopes without AES-GCM AAD.
  const key = Buffer.from(process.env.TENANT_CREDENTIAL_ENCRYPTION_KEY!, 'hex');
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const ciphertext = Buffer.concat([cipher.update(secretPayload, 'utf8'), cipher.final()]);
  const legacy: CredentialEnvelope = {
    ciphertext: ciphertext.toString('base64url'),
    nonce: nonce.toString('base64url'),
    authTag: cipher.getAuthTag().toString('base64url'),
    keyVersion: 1,
  };
  assert.equal(decryptTenantCredential(legacy, tenantId), secretPayload);
});

test('sends sb_secret keys only in apikey for real Supabase table queries', async () => {
  const key = 'sb_secret_server-client-test';
  const captured: Headers[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    captured.push(new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)));
    return new Response('[{"id":"00000000-0000-4000-8000-000000000001"}]', {
      status: 200,
      headers: { 'content-type': 'application/json', 'content-range': '0-0/1' },
    });
  }) as typeof fetch;

  const client = createServerSupabaseClient(
    'https://abcdefghijklmnopqrst.supabase.co',
    key,
  );
  const { data, error } = await client.from('call_logs').select('id');

  assert.equal(error, null);
  assert.equal(data?.length, 1);
  assert.equal(captured.length, 1);
  assert.equal(captured[0]?.get('apikey'), key);
  assert.equal(captured[0]?.get('authorization'), null);
});

test('preserves the legacy service_role Bearer header for database queries', async () => {
  const legacyServiceRole = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.signature';
  const captured: Headers[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    captured.push(new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)));
    return new Response('[]', {
      status: 200,
      headers: { 'content-type': 'application/json', 'content-range': '0-0/0' },
    });
  }) as typeof fetch;

  const client = createServerSupabaseClient(
    'https://abcdefghijklmnopqrst.supabase.co',
    legacyServiceRole,
  );
  const { error } = await client.from('call_logs').select('id');

  assert.equal(error, null);
  assert.equal(captured[0]?.get('apikey'), legacyServiceRole);
  assert.equal(captured[0]?.get('authorization'), `Bearer ${legacyServiceRole}`);
});

test('accepts only a canonical HTTPS Supabase project origin', () => {
  assert.deepEqual(
    validateSupabaseUrl('https://abcdefghijklmnopqrst.supabase.co'),
    {
      url: 'https://abcdefghijklmnopqrst.supabase.co',
      projectRef: 'abcdefghijklmnopqrst',
    },
  );
  for (const invalid of [
    'http://abcdefghijklmnopqrst.supabase.co',
    'https://abcdefghijklmnopqrst.supabase.co/path',
    'https://abcdefghijklmnopqrst.supabase.co.evil.example',
    'https://user:pass@abcdefghijklmnopqrst.supabase.co',
    'https://abcdefghijklmnopqrst.supabase.co:8443',
    'https://127.0.0.1',
  ]) {
    assert.throws(() => validateSupabaseUrl(invalid), /HTTPS project URL/);
  }
});

test('verifies sb_secret keys as apikey and stores only an encrypted platform envelope', async () => {
  configure();
  const tenantKey = 'sb_secret_tenant-test-key';
  const platformKey = process.env.PLATFORM_SUPABASE_SECRET_KEY!;
  const requests: Array<{ url: string; method: string; headers: Headers; body: string }> = [];

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === 'string' ? init.body : '';
    requests.push({ url, method, headers, body });

    if (url.includes('/rest/v1/dentdesk_schema_version')) {
      assert.equal(headers.get('apikey'), tenantKey);
      assert.equal(headers.get('authorization'), null);
      return new Response('[{"version":1}]', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (['call_logs', 'conversation_messages', 'receptionist_appointments'].some((table) => url.includes(`/rest/v1/${table}?`))) {
      assert.equal(headers.get('apikey'), tenantKey);
      assert.equal(headers.get('authorization'), null);
      return new Response('[]', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    assert.equal(headers.get('apikey'), platformKey);
    assert.match(url, /platformproject12345\.supabase\.co\/rest\/v1\/(tenant_integrations|platform_audit_events)/);
    assert.equal(body.includes(tenantKey), false);
    if (url.includes('/tenant_integrations')) {
      assert.equal(method, 'POST');
      const envelope = JSON.parse(body) as Record<string, unknown>;
      assert.equal(envelope.provider, 'supabase');
      assert.equal(envelope.status, 'connected');
      assert.equal(envelope.schema_version, 1);
      assert.equal(typeof envelope.ciphertext, 'string');
      assert.equal(typeof envelope.nonce, 'string');
      assert.equal(typeof envelope.auth_tag, 'string');
      assert.notEqual(envelope.ciphertext, tenantKey);
      return new Response(null, { status: 204 });
    }
    assert.equal(url.includes('/platform_audit_events'), true);
    assert.equal(method, 'POST');
    assert.equal(body.includes(tenantKey), false);
    return new Response(null, { status: 204 });
  }) as typeof fetch;

  const result = await connectTenantSupabase(
    '00000000-0000-4000-8000-000000000001',
    'https://abcdefghijklmnopqrst.supabase.co',
    tenantKey,
  );

  assert.equal(result.connected, true);
  assert.equal(result.schemaVersion, 1);
  assert.equal(result.projectRef, 'abcde…qrst');
  assert.equal(requests.length, 6);
});

test('rejects a partially migrated firm schema before saving credentials', async () => {
  configure();
  let platformWrites = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    if (url.includes('/rest/v1/dentdesk_schema_version')) {
      assert.equal(headers.get('apikey'), 'sb_secret_tenant-test-key');
      return new Response('[{"version":1}]', { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.includes('/rest/v1/call_logs?') || url.includes('/rest/v1/conversation_messages?')) {
      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.includes('/rest/v1/receptionist_appointments?')) {
      return new Response('{"code":"PGRST205","message":"table not found"}', { status: 404 });
    }
    platformWrites += 1;
    return new Response(null, { status: 204 });
  }) as typeof fetch;

  await assert.rejects(
    connectTenantSupabase(
      '00000000-0000-4000-8000-000000000001',
      'https://abcdefghijklmnopqrst.supabase.co',
      'sb_secret_tenant-test-key',
    ),
    { message: /missing or has an outdated receptionist_appointments table/ },
  );
  assert.equal(platformWrites, 0);
});

test('rejects a Supabase project with an invalid key without persisting anything', async () => {
  configure();
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return new Response('{"message":"invalid key"}', { status: 401 });
  }) as typeof fetch;
  await assert.rejects(
    connectTenantSupabase(
      '00000000-0000-4000-8000-000000000001',
      'https://abcdefghijklmnopqrst.supabase.co',
      'sb_publishable_not-secret',
    ),
    { message: /Use the project secret key/ },
  );
  assert.equal(calls, 1);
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
