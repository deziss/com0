// Centrifugo client-token endpoint.
//
// The dashboard's ``useCentrifugoToken()`` hook fetches a short-lived
// JWT that authorises the browser to subscribe to its tenant's
// dashboard:* channels. Tokens expire every 10 minutes; the dashboard
// refreshes via TanStack's 15-second stale time on this query.
//
// Spec (Centrifugo v5 connection tokens):
//
//   header  : { "alg": "HS256", "typ": "JWT" }
//   payload : {
//     "sub": "<user_id>",
//     "exp": <unix>,
//     "channels": ["dashboard:tenant.<tenant_id>.*"]
//   }
//
// Signed with HS256 against the same ``token_hmac_secret_key`` that
// Centrifugo holds (configured via deploy/centrifugo/config.json
// + CENTRIFUGO_TOKEN_HMAC_SECRET env). For namespace-scoped
// subscription tokens we sign a separate token per channel with a
// ``b1`` claim, but the dashboard only needs the connection token —
// channels: claim covers everything it subscribes to.

import {
  BadRequestException,
  Controller,
  Get,
  Param,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import * as crypto from 'node:crypto';

const TTL_SECONDS = 10 * 60;

@ApiTags('realtime')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/realtime')
export class CentrifugoController {
  @Get('token')
  @ApiOperation({
    summary:
      "Mint a short-lived Centrifugo connection token. The token's channels claim restricts the holder to the dashboard:tenant.<id>.* namespace plus the public status:* namespace. Refresh every 10 minutes.",
  })
  token(@Param('tenantId') tenantId: string, @Req() req: { user?: { sub?: string } }) {
    const secret = process.env.CENTRIFUGO_TOKEN_HMAC_SECRET;
    if (!secret) {
      throw new BadRequestException('CENTRIFUGO_TOKEN_HMAC_SECRET not configured');
    }
    const sub = req.user?.sub ?? '';
    if (!sub) throw new BadRequestException('jwt missing sub');

    const now = Math.floor(Date.now() / 1000);
    const payload = {
      sub,
      iat: now,
      exp: now + TTL_SECONDS,
      // Note: Centrifugo treats this as an *additional* allow-list on
      // top of the namespace ACLs. Both must permit a subscription.
      channels: [
        `dashboard:tenant.${tenantId}.*`,
        'status:#',
      ],
      info: { tenantId },
    };

    const url = process.env.CENTRIFUGO_WS_URL ?? 'wss://realtime.com0.dev/connection/websocket';
    return {
      token: signHS256(secret, payload),
      url,
      expires_in: TTL_SECONDS,
    };
  }
}

// ---------------------------------------------------------------------------

function signHS256(secret: string, payload: Record<string, unknown>): string {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify(payload));
  const sig = crypto
    .createHmac('sha256', secret)
    .update(`${header}.${body}`)
    .digest();
  return `${header}.${body}.${b64urlBytes(sig)}`;
}

function b64url(s: string): string {
  return Buffer.from(s, 'utf8')
    .toString('base64')
    .replace(/=+$/, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function b64urlBytes(b: Buffer): string {
  return b
    .toString('base64')
    .replace(/=+$/, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}
