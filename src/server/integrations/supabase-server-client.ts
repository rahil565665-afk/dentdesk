import { createClient, type SupabaseClient } from '@supabase/supabase-js';

/**
 * Create a server-only Supabase client that supports both new API keys and
 * legacy JWT service_role keys. Supabase's JS client still uses the API key as
 * an Authorization fallback for PostgREST in some paths; new sb_secret keys
 * are not JWTs and must be sent only in apikey. Preserve any caller-supplied
 * Authorization header, and remove only the exact fallback generated from
 * this client's new-format API key.
 */
export function createServerSupabaseClient(
  url: string,
  apiKey: string,
  headers: Record<string, string> = {},
): SupabaseClient {
  const apiKeyOnly = apiKey.startsWith('sb_secret_') || apiKey.startsWith('sb_publishable_');
  const fetchWithCorrectApiKeyHeaders: typeof fetch = async (input, init) => {
    if (!apiKeyOnly) return fetch(input, init);

    const requestHeaders = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    if (requestHeaders.get('Authorization') === `Bearer ${apiKey}`) {
      requestHeaders.delete('Authorization');
    }
    return fetch(input, { ...init, headers: requestHeaders });
  };

  return createClient(url, apiKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    global: {
      headers,
      fetch: fetchWithCorrectApiKeyHeaders,
    },
  });
}
