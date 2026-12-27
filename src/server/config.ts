import { hkdfSync, randomBytes } from 'node:crypto';
import type { CookieOptions } from 'express';

export const PORT = Number(process.env.PORT ?? process.env.API_PORT ?? 3000);
export const SESSION_COOKIE = 'dentdesk_admin_session';

let developmentSessionSecret: Buffer | undefined;
function sessionSecretBytes(): Buffer {
  const configured = process.env.DASHBOARD_SESSION_SECRET?.trim();
  if (configured) {
    if (/^[0-9a-f]{64}$/i.test(configured)) return Buffer.from(configured, 'hex');
    if (Buffer.byteLength(configured) < 32) throw new Error('DASHBOARD_SESSION_SECRET must be 32 bytes or 64 hexadecimal characters.');
    return Buffer.from(configured, 'utf8');
  }
  if (process.env.NODE_ENV === 'production') throw new Error('DASHBOARD_SESSION_SECRET must be configured in hosted environments.');
  developmentSessionSecret ??= randomBytes(32);
  return developmentSessionSecret;
}

export function sessionSigningKey(): Uint8Array {
  return sessionSecretBytes();
}

function platformJwtSecretBytes(): Buffer {
  const configured = process.env.PLATFORM_JWT_SIGNING_SECRET?.trim();
  if (configured && /^[0-9a-f]{64}$/i.test(configured)) return Buffer.from(configured, 'hex');
  if (configured && Buffer.byteLength(configured) >= 32) return Buffer.from(configured, 'utf8');
  if (process.env.NODE_ENV === 'production') throw new Error('PLATFORM_JWT_SIGNING_SECRET must be configured as a 32-byte secret.');
  return sessionSecretBytes();
}

export function voiceTokenSigningKeyHex(tenantId: string): string {
  return Buffer.from(hkdfSync('sha256', platformJwtSecretBytes(), Buffer.from(`dentdesk-voice:${tenantId}`, 'utf8'), Buffer.from('dentdesk-voice-bridge-v1'), 32)).toString('hex');
}

export function requestIsSecure(origin?: string | null): boolean {
  return Boolean(origin?.startsWith('https://') || process.env.APP_PUBLIC_URL?.startsWith('https://') || process.env.VERCEL_URL);
}

export function cookieOptions(name = SESSION_COOKIE, secure = requestIsSecure()): CookieOptions {
  return {
    httpOnly: true,
    secure,
    sameSite: secure ? 'none' : 'lax',
    path: '/',
    maxAge: name === SESSION_COOKIE ? 8 * 60 * 60 * 1000 : 5 * 60 * 1000,
  };
}

function isSupabaseServerSecretKey(value: string): boolean {
  if (value.startsWith('sb_secret_')) return true;
  if (value.startsWith('sb_publishable_')) return false;
  const parts = value.split('.');
  if (parts.length !== 3 || !parts[1]) return false;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { role?: unknown };
    return payload.role === 'service_role';
  } catch {
    return false;
  }
}

export function assertServerConfig(): void {
  const missing = [
    'DASHBOARD_ADMIN_PASSCODE',
    'TENANT_CREDENTIAL_ENCRYPTION_KEY',
    'PLATFORM_SUPABASE_URL',
    'PLATFORM_SUPABASE_SECRET_KEY',
  ].filter((name) => !process.env[name]?.trim());
  if (missing.length) throw new Error(`Missing server configuration: ${missing.join(', ')}`);
  const passcode = process.env.DASHBOARD_ADMIN_PASSCODE ?? '';
  if (passcode.length < 8 || passcode.length > 128) throw new Error('DASHBOARD_ADMIN_PASSCODE must be between 8 and 128 characters.');
  if (!/^[0-9a-f]{64}$/i.test(process.env.TENANT_CREDENTIAL_ENCRYPTION_KEY ?? '')) {
    throw new Error('TENANT_CREDENTIAL_ENCRYPTION_KEY must be a 32-byte key encoded as 64 hexadecimal characters.');
  }
  const key = process.env.PLATFORM_SUPABASE_SECRET_KEY?.trim() ?? '';
  if (!isSupabaseServerSecretKey(key)) {
    throw new Error('PLATFORM_SUPABASE_SECRET_KEY must be a Supabase secret/service_role key, never a publishable or anon key.');
  }
  let registryUrl: URL;
  try { registryUrl = new URL(process.env.PLATFORM_SUPABASE_URL ?? ''); } catch {
    throw new Error('PLATFORM_SUPABASE_URL must be a valid HTTPS Supabase project URL.');
  }
  if (registryUrl.protocol !== 'https:' || !/^[a-z0-9]{20}\.supabase\.co$/i.test(registryUrl.hostname)
    || registryUrl.port || registryUrl.username || registryUrl.password || registryUrl.pathname !== '/'
    || registryUrl.search || registryUrl.hash) {
    throw new Error('PLATFORM_SUPABASE_URL must be the HTTPS origin of a Supabase project, without credentials, port, path, or query parameters.');
  }
  sessionSecretBytes();
  platformJwtSecretBytes();
}
