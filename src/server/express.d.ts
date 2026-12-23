import type { AppUser } from './types.js';

declare global {
  namespace Express {
    interface Request {
      cookies: Record<string, string>;
      user?: AppUser | null;
    }
  }
}

export {};
