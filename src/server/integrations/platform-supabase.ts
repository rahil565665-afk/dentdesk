import { createServerSupabaseClient } from './supabase-server-client.js';
import type { SupabaseClient } from '@supabase/supabase-js';
import { HttpError } from '../http.js';

type PlatformConfig = { url: string; secretKey: string };

let cached: { fingerprint: string; client: SupabaseClient } | undefined;

function readConfig(): PlatformConfig {
  const rawUrl = process.env.PLATFORM_SUPABASE_URL?.trim() ?? '';
  const secretKey = process.env.PLATFORM_SUPABASE_SECRET_KEY?.trim() ?? '';
  if (!rawUrl || !secretKey) {
    throw new HttpError(
      503,
      'The platform database is not configured. Set PLATFORM_SUPABASE_URL and PLATFORM_SUPABASE_SECRET_KEY as protected dashboard-server environment variables.',
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new HttpError(503, 'PLATFORM_SUPABASE_URL is not a valid URL.');
  }

  const local = ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname);
  const allowedRemoteHost = /^[a-z0-9-]+\.supabase\.co$/i.test(parsed.hostname);
  if (
    (parsed.protocol !== 'https:' && !(local && parsed.protocol === 'http:' && process.env.NODE_ENV !== 'production')) ||
    (!local && !allowedRemoteHost) ||
    parsed.username ||
    parsed.password ||
    parsed.port && !local ||
    parsed.pathname !== '/' ||
    parsed.search ||
    parsed.hash
  ) {
    throw new HttpError(
      503,
      'PLATFORM_SUPABASE_URL must be the root HTTPS URL of the platform Supabase project (for example, https://project-ref.supabase.co).',
    );
  }

  if (secretKey.startsWith('sb_publishable_') || /[\r\n]/.test(secretKey) || secretKey.length > 4096) {
    throw new HttpError(503, 'PLATFORM_SUPABASE_SECRET_KEY must be a server-side Supabase secret/service-role key, not a publishable key.');
  }

  return { url: parsed.origin, secretKey };
}

/** Server-only client for the central platform registry and encrypted tenant integrations. */
export function getPlatformSupabase(): SupabaseClient {
  const { url, secretKey } = readConfig();
  const fingerprint = `${url}\u0000${secretKey}`;
  if (cached?.fingerprint === fingerprint) return cached.client;

  const client = createServerSupabaseClient(url, secretKey, {
    'X-Client-Info': 'counseldesk-platform-server',
  });
  cached = { fingerprint, client };
  return client;
}

export function assertPlatformSupabaseConfig(): void {
  readConfig();
}

export async function recordPlatformAuditEvent(
  tenantId: string,
  eventType: string,
  details: Record<string, unknown> = {},
): Promise<void> {
  try {
    const { error } = await getPlatformSupabase().from('platform_audit_events').insert({
      tenant_id: tenantId,
      event_type: eventType,
      details,
    });
    if (error) console.error('[platform-db] audit event could not be recorded', { code: error.code, eventType });
  } catch (error) {
    console.error('[platform-db] audit event could not be recorded', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
      eventType,
    });
  }
}

/** Test-only reset; production callers never need to invoke this. */
export function resetPlatformSupabaseClientForTests(): void {
  cached = undefined;
}
