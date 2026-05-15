// Per-request audit context.
//
// We use AsyncLocalStorage so the AuditService can pull actor + IP + UA out
// of the current request without every controller threading them through.
// The interceptor (audit.interceptor.ts) seeds the store on every request.

import { AsyncLocalStorage } from 'node:async_hooks';

export interface RequestContext {
  requestId: string;
  actorKind: 'USER' | 'API_KEY' | 'SYSTEM' | 'AGENT' | 'SUPPORT_IMPERSONATION';
  actorId?: string;
  actorEmail?: string;
  actorIp?: string;
  actorUa?: string;
}

export const CLS_REQUEST_CONTEXT = Symbol('CLS_REQUEST_CONTEXT');

const storage = new AsyncLocalStorage<RequestContext>();

export function provideRequestContext() {
  return {
    provide: CLS_REQUEST_CONTEXT,
    useValue: () => storage.getStore() ?? null,
  };
}

export function runWithContext<T>(ctx: RequestContext, fn: () => T): T {
  return storage.run(ctx, fn);
}
