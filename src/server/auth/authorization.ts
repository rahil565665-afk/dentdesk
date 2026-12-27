import type {} from '../express.js';
import type { Request } from 'express';
import type { AppUser } from '../types.js';
import { HttpError } from '../http.js';

export async function requireUser(req: Request): Promise<AppUser> {
  const user = req.user;
  if (!user?.is_active) throw new HttpError(401, 'Sign in to continue.');
  return user;
}

export async function requirePlatformAdmin(req: Request): Promise<AppUser> {
  const user = await requireUser(req);
  if (!user.is_platform_admin) throw new HttpError(403, 'Administrator access is required.');
  return user;
}

export async function requireTenantRole(req: Request, tenantId: string, roles: string[] = ['owner', 'manager', 'viewer']): Promise<{ user: AppUser; role: string }> {
  const user = await requireUser(req);
  // This is a single-operator passcode dashboard. Firm discovery is shared across
  // authenticated devices; each firm's own Supabase database remains its source of truth.
  if (!user.is_platform_admin || !tenantId) throw new HttpError(403, 'Administrator access is required.');
  return { user, role: 'platform_admin' };
}
