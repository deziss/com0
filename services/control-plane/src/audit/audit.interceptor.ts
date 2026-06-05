// Request-level interceptor that:
//
//   1. Seeds the AsyncLocalStorage with actor info pulled off the request
//      (so AuditService can find it later without ceremony).
//   2. Extracts the audit-action hint set by the @Audit() decorator and,
//      on success, records an AuditEvent.
//
// Mutations explicitly opt-in via @Audit('action.name', { resourceType }).
// Reads do NOT generate audit rows by default — the table would explode
// at our message volumes. Sensitive reads can opt in case-by-case.

import {
  CallHandler,
  ExecutionContext,
  Injectable,
  Logger,
  NestInterceptor,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { GqlExecutionContext } from '@nestjs/graphql';
import { Observable, tap } from 'rxjs';
import type { Request } from 'express';
import { randomUUID } from 'node:crypto';
import { AuditService } from './audit.service.js';
import { runWithContext, type RequestContext } from './context.js';
import type { ApiKeyPrincipal } from '../auth/api-key.service.js';

const META_AUDIT = Symbol('com0.audit');

interface AuditMeta {
  action: string;
  resourceType: string;
  resourceIdParam?: string;
}

/** Decorator for controller methods. Names use dotted form, e.g. "project.create". */
export function Audit(action: string, opts: { resourceType: string; resourceIdParam?: string }) {
  return SetMetadata(META_AUDIT, { action, resourceType: opts.resourceType, resourceIdParam: opts.resourceIdParam });
}

@Injectable()
export class AuditInterceptor implements NestInterceptor {
  private readonly log = new Logger(AuditInterceptor.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly audit: AuditService,
  ) {}

  intercept(execCtx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const meta = this.reflector.get<AuditMeta | undefined>(META_AUDIT, execCtx.getHandler());
    let req: any;
    if ((execCtx.getType() as string) === 'graphql') {
      const gqlCtx = GqlExecutionContext.create(execCtx);
      req = gqlCtx.getContext()?.req;
    } else {
      req = execCtx.switchToHttp().getRequest<Request>();
    }
    const ctx = buildContext(req);

    return new Observable((subscriber) => {
      runWithContext(ctx, () => {
        next
          .handle()
          .pipe(
            tap({
              next: (result: unknown) => {
                if (!meta) return;
                const tenantId = (req?.params as Record<string, string> | undefined)?.tenantId;
                const projectId = (req?.params as Record<string, string> | undefined)?.projectId;
                const resourceId =
                  (meta.resourceIdParam &&
                    (req?.params as Record<string, string> | undefined)?.[meta.resourceIdParam]) ??
                  pickId(result) ??
                  null;
                if (!tenantId) return;
                void this.audit.record({
                  tenantId,
                  projectId: projectId ?? null,
                  action: meta.action,
                  resourceType: meta.resourceType,
                  resourceId,
                  outcome: 'SUCCESS',
                });
              },
              error: (err: unknown) => {
                if (!meta) return;
                const tenantId = (req?.params as Record<string, string> | undefined)?.tenantId;
                if (!tenantId) return;
                void this.audit.record({
                  tenantId,
                  projectId:
                    (req?.params as Record<string, string> | undefined)?.projectId ?? null,
                  action: meta.action,
                  resourceType: meta.resourceType,
                  outcome: 'FAILURE',
                  reason: (err as Error).message?.slice(0, 280),
                });
              },
            }),
          )
          .subscribe(subscriber);
      });
    });
  }
}

function buildContext(req?: Request): RequestContext {
  const reqId = (req?.headers?.['x-request-id'] as string | undefined) ?? randomUUID();
  const ip = (req?.headers?.['x-forwarded-for'] as string | undefined)?.split(',')[0]?.trim() ?? req?.ip;
  const ua = req?.headers?.['user-agent'] as string | undefined;

  // Auth strategies attach to req.user. JWT users have an email; API keys
  // expose tenantId + projectId via ApiKeyPrincipal.
  const user = req?.user as { id?: string; email?: string } | undefined;
  if (user?.id) {
    return {
      requestId: reqId,
      actorKind: 'USER',
      actorId: user.id,
      actorEmail: user.email,
      actorIp: ip,
      actorUa: ua,
    };
  }
  const key = req?.user as ApiKeyPrincipal | undefined;
  if (key && 'apiKeyId' in key) {
    return {
      requestId: reqId,
      actorKind: 'API_KEY',
      actorId: key.apiKeyId,
      actorIp: ip,
      actorUa: ua,
    };
  }
  return { requestId: reqId, actorKind: 'SYSTEM', actorIp: ip, actorUa: ua };
}

function pickId(result: unknown): string | null {
  if (result && typeof result === 'object' && 'id' in result) {
    const v = (result as { id?: unknown }).id;
    if (typeof v === 'string') return v;
  }
  return null;
}
