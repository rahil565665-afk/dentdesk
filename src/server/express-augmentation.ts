import type { IncomingHttpHeaders } from 'node:http';
import type { Socket } from 'node:net';
import type { AppUser } from './types.js';

/**
 * Runtime-imported Express contracts for Vercel's isolated API-function graph.
 *
 * Keep the request/response augmentation in a .ts module and import it from
 * the server entrypoint. Vercel's function analyzer does not consistently
 * include ambient-only .d.ts files when it constructs the API dependency graph.
 */
declare global {
  namespace Express {
    interface Request {
      body: any;
      params: any;
      headers: IncomingHttpHeaders;
      url: string;
      method: string;
      path: string;
      ip: string;
      socket: Socket;
      cookies: Record<string, string>;
      user?: AppUser | null;
      get(name: string): string | undefined;
      header(name: string): string | undefined;
    }

    interface Response {
      json(body?: any): this;
      status(code: number): this;
      setHeader(name: string, value: string | number | readonly string[]): this;
      cookie(name: string, value: string, options?: Record<string, unknown>): this;
      clearCookie(name: string, options?: Record<string, unknown>): this;
    }
  }
}

export {};
