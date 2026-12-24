import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import {
  assertPlatformSupabaseConfig,
  getPlatformSupabase,
  resetPlatformSupabaseClientForTests,
} from './platform-supabase.js';

const envKeys = ['PLATFORM_SUPABASE_URL', 'PLATFORM_SUPABASE_SECRET_KEY', 'NODE_ENV'];
const originalEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
const originalFetch = globalThis.fetch;

afterEach(() => {
  for (const key of envKeys) {
    const value = originalEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  globalThis.fetch = originalFetch;
  resetPlatformSupabaseClientForTests();
});

function configure() {
  process.env.NODE_ENV = 'test';
  process.env.PLATFORM_SUPABASE_URL = 'https://platformprojectabcdefghijkl.supabase.co';
  process.env.PLATFORM_SUPABASE_SECRET_KEY = 'sb_secret_platform-test-key';
}

test('requires platform Supabase URL and server secret', () => {
  delete process.env.PLATFORM_SUPABASE_URL;
  delete process.env.PLATFORM_SUPABASE_SECRET_KEY;
  assert.throws(assertPlatformSupabaseConfig, { message: /PLATFORM_SUPABASE_URL and PLATFORM_SUPABASE_SECRET_KEY/ });
});

test('rejects unsafe platform Supabase URLs and publishable API keys', () => {
  configure();
  process.env.PLATFORM_SUPABASE_URL = 'https://attacker.example/path';
  assert.throws(assertPlatformSupabaseConfig, { message: /root HTTPS URL/ });
  process.env.PLATFORM_SUPABASE_URL = 'https://platformprojectabcdefghijkl.supabase.co';
  process.env.PLATFORM_SUPABASE_SECRET_KEY = 'sb_publishable_not-a-server-key';
  assert.throws(assertPlatformSupabaseConfig, { message: /server-side Supabase secret\/service-role key/ });
});

function requestUrl(input: string | URL | Request): string {
  return input instanceof Request ? input.url : String(input);
}

test('uses the platform Supabase secret key as apikey without a Bearer header', async () => {
  configure();
  let called = false;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    called = true;
    const headers = new Headers(init?.headers);
    assert.match(String(input), /\/rest\/v1\/companies/);
    assert.equal(headers.get('apikey'), 'sb_secret_platform-test-key');
    assert.equal(headers.get('authorization'), null);
    return new Response('[]', {
      status: 200,
      headers: { 'content-type': 'application/json', 'content-range': '*/0' },
    });
  }) as typeof fetch;

  const result = await getPlatformSupabase().from('companies').select('id').limit(1);
  assert.equal(called, true);
  assert.equal(result.error, null);
  assert.deepEqual(result.data, []);
});
