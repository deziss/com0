import { ExecutionContext, Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import type { ThrottlerRequest } from '@nestjs/throttler';
import { GqlContextType, GqlExecutionContext } from '@nestjs/graphql';

@Injectable()
export class GqlThrottlerGuard extends ThrottlerGuard {
  protected override getRequestResponse(context: ExecutionContext) {
    // REST: let the base guard extract req/res from the HTTP context. The
    // previous GraphQL-first branch could match REST calls and hand the
    // throttler an undefined response, crashing on res.header (TS500 on
    // /v1/auth/login).
    if (context.getType<GqlContextType>() !== 'graphql') {
      return super.getRequestResponse(context);
    }
    const ctx = GqlExecutionContext.create(context).getContext();
    // graphql-ws subscription contexts carry no HTTP req/res (WebSocket
    // transport). Return undefineds so handleRequest can short-circuit below.
    // Cast to Record<string,any> to satisfy the base-class return signature.
    // The `if (!req)` guard in handleRequest below catches the undefined case
    // at runtime — WS subscription contexts genuinely have no HTTP req object.
    return {
      req: ctx?.req as unknown as Record<string, any>,
      res: (ctx?.res ?? ctx?.req?.res) as unknown as Record<string, any>,
    };
  }

  // graphql-ws subscription connections have no HTTP req/res (WebSocket
  // transport). The base ThrottlerGuard crashes calling `res.header(...)` on
  // undefined. Skip throttling for any context where there is no HTTP request.
  protected override handleRequest(requestProps: ThrottlerRequest): Promise<boolean> {
    const { req, res } = this.getRequestResponse(requestProps.context);
    if (!req || !res) {
      return Promise.resolve(true);
    }
    return super.handleRequest(requestProps);
  }
}
