import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { listCompanies, updateCompany } from './supabase.js';
import { resetPlatformSupabaseClientForTests } from './platform-supabase.js';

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

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    slug: 'north-star-law',
    name: 'North Star Law',
    business_type: 'law_firm',
    is_active: true,
    timezone: 'America/New_York',
    receptionist_config: {
      greeting: 'Welcome',
      cartesia: { voice_id: 'voice-old' },
      calcom: { event_type_slug: 'consultation', username: 'northstar' },
    },
    integration_status: {},
    render_service_id: 'srv-123abc',
    render_service_url: 'https://agent.example.com',
    render_deployment_status: 'live',
    render_last_deploy_id: 'dep-123',
    render_last_deploy_at: '2026-12-24T00:00:00.000Z',
    created_at: '2026-12-20T00:00:00.000Z',
    ...overrides,
  };
}

function requestUrl(input: string | URL | Request): string {
  return input instanceof Request ? input.url : String(input);
}

test('platform administrators list firm workspaces from the Platform Supabase registry', async () => {
  configure();
  const expected = row();
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    assert.equal(init?.method ?? (input instanceof Request ? input.method : 'GET'), 'GET');
    assert.match(requestUrl(input), /\/rest\/v1\/companies\?select=\*&order=created_at\.desc&limit=500/);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    assert.equal(headers.get('apikey'), 'sb_secret_platform-test-key');
    assert.equal(headers.get('authorization'), null);
    return new Response(JSON.stringify([expected]), {
      status: 200,
      headers: { 'content-type': 'application/json', 'content-range': '0-0/1' },
    });
  }) as typeof fetch;

  const companies = await listCompanies({
    id: 'admin',
    manus_open_id: 'admin',
    email: 'admin@example.com',
    display_name: 'Admin',
    is_platform_admin: true,
    is_active: true,
  });
  assert.equal(companies.length, 1);
  assert.equal(companies[0]?.name, 'North Star Law');
  assert.equal(companies[0]?.render_service_id, 'srv-123abc');
  assert.equal(companies[0]?.render_deployment_status, 'live');
});

test('company updates preserve nested Cal.com and Cartesia settings', async () => {
  configure();
  const original = row();
  let patchBody: Record<string, unknown> | undefined;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = requestUrl(input);
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    assert.equal(headers.get('apikey'), 'sb_secret_platform-test-key');
    assert.equal(headers.get('authorization'), null);

    if (method === 'GET') {
      assert.match(url, /\/rest\/v1\/companies\?select=\*&id=eq\./);
      return new Response(JSON.stringify([original]), {
        status: 200,
        headers: { 'content-type': 'application/json', 'content-range': '0-0/1' },
      });
    }
    if (method === 'PATCH') {
      const rawBody = init?.body ?? (input instanceof Request ? await input.clone().text() : '');
      patchBody = JSON.parse(String(rawBody)) as Record<string, unknown>;
      const merged = row({ receptionist_config: patchBody.receptionist_config });
      return new Response(JSON.stringify(merged), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`Unexpected HTTP method: ${method}`);
  }) as typeof fetch;

  const updated = await updateCompany(original.id as string, {
    receptionist_config: {
      greeting: 'Updated greeting',
      cartesia: { voice_id: 'voice-new' },
    } as never,
  });

  const config = patchBody?.receptionist_config as Record<string, unknown>;
  assert.equal(updated.receptionist_config.greeting, 'Updated greeting');
  assert.deepEqual(config.cartesia, { voice_id: 'voice-new' });
  assert.deepEqual(config.calcom, { event_type_slug: 'consultation', username: 'northstar' });
});
