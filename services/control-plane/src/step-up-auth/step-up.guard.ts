// StepUp guard + @StepUp() decorator.
//
// Drop-in protection for any sensitive endpoint:
//
//   @StepUp('api_key.rotate', { resourceFrom: 'params.id', type: 'ApiKey' })
//   @Post(':id/rotate')
//   rotate(...) { ... }
//
// The guard:
//   1. Reads the X-StepUp-Token header.
//   2. Calls StepUpAuthService.verify({ token, tenantId, userId, action,
//      resourceType?, resourceId? }) which enforces:
//      - token is valid + one-shot consumed,
//      - it was issued for THIS user + tenant,
//      - it was issued for THIS exact (action, resource) tuple,
//      - it hasn't expired.
//   3. On any failure → 401 with a structured "step-up required" body
//      so the client knows to start a new challenge.
//
// `resourceFrom` is a dotted path into the Express request — supports
// 'params.id', 'body.subscriptionId', 'query.targetUserId' etc. — so
// we never bind the guard to a specific param name.

import {
  CanActivate,
  ExecutionContext,
  Injectable,
  SetMetadata,
  UnauthorizedException,
  applyDecorators,
  UseGuards,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { StepUpAuthService } from './step-up-auth.service.js';

export interface StepUpOptions {
  // Path inside the Request to read the resource id from. Examples:
  //   'params.id', 'params.subscriptionId', 'body.targetUserId',
  //   'query.exportId'. Omit when the action is not resource-scoped.
  resourceFrom?: string;
  // Display name of the resource type that pairs with the action.
  // Must match what was supplied to /step-up/challenges on issue.
  type?: string;
}

const STEP_UP_KEY = 'com0:step-up';
interface StepUpMetadata {
  action: string;
  options: StepUpOptions;
}

export function StepUp(action: string, options: StepUpOptions = {}) {
  return applyDecorators(
    SetMetadata(STEP_UP_KEY, { action, options }),
    UseGuards(StepUpGuard),
  );
}

@Injectable()
export class StepUpGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly stepUp: StepUpAuthService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const meta = this.reflector.get<StepUpMetadata>(STEP_UP_KEY, ctx.getHandler());
    if (!meta) return true;
    const req = ctx.switchToHttp().getRequest<Request>();

    // The JWT guard runs before us in the chain — req.user is already
    // populated. Tenant id is on req.user (set by the JWT strategy) or
    // pulled from :tenantId in params for tenant-scoped routes.
    const user = req.user as { id?: string; tenantId?: string } | undefined;
    if (!user?.id) {
      throw new UnauthorizedException('authentication required');
    }
    const tenantId =
      user.tenantId ??
      (req.params as Record<string, string> | undefined)?.tenantId;
    if (!tenantId) {
      throw new UnauthorizedException('tenant id required');
    }

    const stepUpToken = readHeader(req, 'x-stepup-token') ?? readHeader(req, 'x-step-up-token');
    if (!stepUpToken) {
      throw new UnauthorizedException({
        error: 'step_up_required',
        message: 'this action requires a fresh step-up challenge',
        action: meta.action,
      });
    }

    const resourceId = meta.options.resourceFrom
      ? readDottedPath(req, meta.options.resourceFrom)
      : undefined;

    await this.stepUp.verify({
      tenantId,
      userId: user.id,
      action: meta.action,
      resourceType: meta.options.type,
      resourceId,
      stepUpToken,
    });

    return true;
  }
}

function readHeader(req: Request, name: string): string | undefined {
  const value = (req.headers as Record<string, string | string[] | undefined>)[name];
  if (Array.isArray(value)) return value[0];
  return value;
}

function readDottedPath(req: Request, path: string): string | undefined {
  const parts = path.split('.');
  let cur: unknown = req;
  for (const part of parts) {
    if (cur && typeof cur === 'object' && part in (cur as Record<string, unknown>)) {
      cur = (cur as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return typeof cur === 'string' ? cur : undefined;
}
