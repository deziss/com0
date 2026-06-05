import { ExecutionContext, Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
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
    // graphql-ws / APQ contexts may not carry a res — Express attaches it to
    // req, so fall back there to keep the rate-limit headers working.
    return { req: ctx.req, res: ctx.res ?? ctx.req?.res };
  }
}
