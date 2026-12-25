import type {} from './express.js';
import 'dotenv/config';
import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import { sessionMiddleware, login, logout, assertTrustedOrigin } from './auth/passcode.js';
import { apiRouter } from './routes/api.js';
import { safeErrorMessage } from './http.js';
import { runWithRequestContext } from './request-context.js';

export const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb' }));
app.use((req: Request, _res: Response, next: NextFunction) => {
  const cookies: Record<string, string> = {};
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    const name = part.slice(0, separator).trim();
    try { cookies[name] = decodeURIComponent(part.slice(separator + 1).trim()); } catch { /* Ignore malformed cookies. */ }
  }
  req.cookies = cookies;
  runWithRequestContext(req, () => next());
});
app.use(sessionMiddleware);
app.post('/api/auth/login', (req: Request, res: Response, next: NextFunction) => { void login(req, res).catch(next); });
app.post('/api/auth/logout', (req: Request, res: Response, next: NextFunction) => { try { logout(req, res); } catch (error) { next(error); } });
app.use('/api', (req: Request, _res: Response, next: NextFunction) => {
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && req.path !== '/auth/login' && req.path !== '/auth/logout') {
    // Python's private server-to-server bridge has no browser Origin header.
    // Its /agent/* handlers independently require a short-lived, tenant-bound
    // HS256 bearer token. Every browser-facing write route still needs Origin.
    if (req.path.startsWith('/agent/')) { next(); return; }
    try { assertTrustedOrigin(req); } catch (error) { next(error); return; }
  }
  next();
});
app.use('/api', apiRouter);
app.use('/api', (req: Request, res: Response) => {
  res.status(404).json({ error: `API route not found (${req.method} ${req.path}).` });
});
app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const status = typeof error === 'object' && error && 'status' in error && typeof error.status === 'number' ? error.status : 500;
  if (status >= 500) console.error('[api-error]', safeErrorMessage(error));
  res.status(status).json({ error: safeErrorMessage(error) });
});
