import type { AppUser } from './types.js';

/**
 * Shared Express request metadata used by the dashboard session middleware.
 * Request's HTTP/Express fields (url, headers, params, body, status, json, ...)
 * are already declared by @types/express and must not be redeclared here.
 */
declare global {
  namespace Express {
    interface Request {
      user?: AppUser | null;
    }
  }
}

export {};
