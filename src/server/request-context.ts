import { AsyncLocalStorage } from 'node:async_hooks';
import type { Request } from 'express';

const requestStorage = new AsyncLocalStorage<Request>();

/** Keep the active HTTP request (and its tenant-specific HttpOnly cookie) scoped to this async call tree. */
export function runWithRequestContext<T>(request: Request, next: () => T): T {
  return requestStorage.run(request, next);
}

export function currentRequest(): Request | undefined {
  return requestStorage.getStore();
}
