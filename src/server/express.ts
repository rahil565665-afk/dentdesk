import type { IncomingHttpHeaders } from 'node:http';
import type { AppUser } from './types.js';
import type { ParamsDictionary, Query } from 'express-serve-static-core';

declare global {
  namespace Express {
    interface Request {
      cookies: Record<string, string>;
      user?: AppUser | null;
    }
  }
}

/**
 * Keep the Express contracts explicit for Vercel's isolated Node-function
 * type analysis as well as the repository-wide TypeScript project.
 */
declare module 'express-serve-static-core' {
  interface Request<
    P = ParamsDictionary,
    ResBody = any,
    ReqBody = any,
    ReqQuery = Query,
    LocalsObj extends Record<string, any> = Record<string, any>
  > {
    body: ReqBody;
    params: P;
    url?: string;
    headers: IncomingHttpHeaders;
    cookies: Record<string, string>;
    user?: AppUser | null;
  }

  interface Response<
    ResBody = any,
    LocalsObj extends Record<string, any> = Record<string, any>
  > {
    json(body?: ResBody): this;
    status(code: number): this;
    setHeader(name: string, value: string | number | readonly string[]): this;
  }
}


export {};
