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
  return Boolean(origin?.startsWith('https://') || process.env.APP_PUBLIC_URL?.startsWith('https://') || process.env.VERCEL_URL || process.env.RENDER_EXTERNAL_URL?.startsWith('https://'));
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

export function assertServerConfig(): void {
  const required = [
    'DASHBOARD_ADMIN_PASSCODE',
    'PLATFORM_SUPABASE_URL',
    'PLATFORM_SUPABASE_SECRET_KEY',
    'TENANT_CREDENTIAL_ENCRYPTION_KEY',
  ];
  const missing = required.filter((name) => !process.env[name]?.trim());
  if (missing.length) throw new Error(`Missing server configuration: ${missing.join(', ')}`);

  const passcode = process.env.DASHBOARD_ADMIN_PASSCODE ?? '';
  if (passcode.length < 8 || passcode.length > 128) {
    throw new Error('DASHBOARD_ADMIN_PASSCODE must be between 8 and 128 characters.');
  }
  const encryptionKey = process.env.TENANT_CREDENTIAL_ENCRYPTION_KEY ?? '';
  if (!/^[0-9a-f]{64}$/i.test(encryptionKey)) {
    throw new Error('TENANT_CREDENTIAL_ENCRYPTION_KEY must be a 32-byte key encoded in 64 hexadecimal characters.');
  }

  const platformUrl = process.env.PLATFORM_SUPABASE_URL ?? '';
  let parsedPlatformUrl: URL;
  try { parsedPlatformUrl = new URL(platformUrl); } catch {
    throw new Error('PLATFORM_SUPABASE_URL must be a valid Supabase project URL.');
  }
  if (
    parsedPlatformUrl.protocol !== 'https:' ||
    !/^[a-z0-9]{20}\\.supabase\\.co$/i.test(parsedPlatformUrl.hostname) ||
    parsedPlatformUrl.port ||
    parsedPlatformUrl.username ||
    parsedPlatformUrl.password ||
    parsedPlatformUrl.pathname !== '/' ||
    parsedPlatformUrl.search ||
    parsedPlatformUrl.hash
  ) {
    throw new Error('PLATFORM_SUPABASE_URL must be the HTTPS origin of the platform Supabase project.');
  }

  sessionSecretBytes();
  platformJwtSecretBytes();
}
