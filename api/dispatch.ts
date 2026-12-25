import type {} from '../src/server/express.js';
/// <reference path="../src/server/express.d.ts" />
import type { IncomingHttpHeaders } from 'node:http';
import type { Request, Response } from 'express';

type DispatchRequest = Request & { url?: string; headers: IncomingHttpHeaders };
type DispatchResponse = Response & { statusCode: number };
import { app } from '../src/server/app.js';

/**
 * Vercel rewrites API URLs to this fixed function and provides the original
 * API sub-path in __vercel_route. Restore the public /api/... URL before
 * handing the request to Express so the existing router sees the same paths
 * locally and on Vercel.
 */
export default function dispatchApiRequest(req: DispatchRequest, res: DispatchResponse): void {
  const rewrittenUrl = new URL(req.url ?? '/api/dispatch', `https://${req.headers.host || 'localhost'}`);
  const routeValue = rewrittenUrl.searchParams.get('__vercel_route');

  if (!routeValue) {
    res.statusCode = 400;
    res.json({ error: 'Missing API route provided by the deployment router.' });
    return;
  }

  // Vercel's optional :path* wildcard is empty for collection routes such as
  // /api/tenants. That rewrite can arrive as "tenants/" (or with a leading
  // slash), so trim only the outer separators while still rejecting empty
  // internal segments and path traversal.
  let route = routeValue;
  while (route.startsWith('/')) route = route.slice(1);
  while (route.endsWith('/')) route = route.slice(0, -1);
  const segments = route.split('/');
  if (
    !route ||
    segments.some((segment) =>
      !segment ||
      segment === '.' ||
      segment === '..' ||
      !/^[A-Za-z0-9._~-]+$/.test(segment)
    )
  ) {
    res.statusCode = 400;
    res.json({ error: 'Invalid API route.' });
    return;
  }

  // Drop the private routing parameter but preserve any query string that
  // belonged to the original API request.
  rewrittenUrl.searchParams.delete('__vercel_route');
  const encodedRoute = segments.map((segment) => encodeURIComponent(segment)).join('/');
  req.url = `/api/${encodedRoute}${rewrittenUrl.search}`;

  app(req, res);
}
