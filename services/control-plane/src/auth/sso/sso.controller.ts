// OAuth SSO — Google + Microsoft.
//
// Flow:
//   1. Browser hits /v1/auth/sso/:provider/start (with optional ?next=)
//   2. We mint a state nonce (signed cookie), redirect to the provider's
//      authorization endpoint with our redirect_uri.
//   3. Provider redirects back to /v1/auth/sso/:provider/callback?code=...
//      with the same state.
//   4. We exchange code for tokens, fetch the user profile, find or create
//      a User row by email, mint our own JWT pair, set the refresh cookie,
//      and redirect to the dashboard with the access token in the URL
//      fragment (the dashboard reads + clears it on mount).
//
// SAML lives in a sibling controller — the OIDC plumbing for enterprise
// IdPs (Okta, Auth0, Microsoft Entra) reuses this same controller because
// the protocol shape is identical to Google/Microsoft once you have a
// configured issuer URL.

import {
  BadRequestException,
  Controller,
  Get,
  Logger,
  Param,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import { PrismaService } from '../../common/prisma.service.js';

interface ProviderProfile {
  email: string;
  emailVerified: boolean;
  fullName?: string;
  avatarUrl?: string;
  externalId: string;
}

interface OAuthProviderCfg {
  authorize: string;
  token: string;
  userInfo: string;
  scope: string;
  clientId?: string;
  clientSecret?: string;
}

const STATE_COOKIE = 'com0_sso_state';
const STATE_TTL_MS = 10 * 60 * 1000;

@ApiTags('sso')
@Controller('auth/sso')
export class SsoController {
  private readonly log = new Logger(SsoController.name);

  constructor(
    private readonly cfg: ConfigService,
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
  ) {}

  @Get(':provider/start')
  @ApiOperation({
    summary: 'Begin an OAuth flow. Redirects the browser to the provider.',
  })
  start(
    @Param('provider') provider: 'google' | 'microsoft' | 'keycloak',
    @Query('next') next: string | undefined,
    @Res({ passthrough: false }) res: Response,
  ) {
    const cfg = this.providerCfg(provider);
    if (!cfg.clientId) {
      throw new BadRequestException(`SSO provider ${provider} not configured`);
    }
    const stateNonce = randomBytes(24).toString('base64url');
    const stateBody = JSON.stringify({
      nonce: stateNonce,
      next: next ?? '/',
      ts: Date.now(),
    });
    const stateValue = `${stateBody}.${this.signState(stateBody)}`;
    res.cookie(STATE_COOKIE, stateValue, {
      httpOnly: true,
      sameSite: 'lax',
      secure: this.cfg.get<string>('COOKIE_SECURE') === 'true',
      maxAge: STATE_TTL_MS,
      path: '/',
    });

    const url = new URL(cfg.authorize);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', cfg.clientId);
    url.searchParams.set('redirect_uri', this.redirectUri(provider));
    url.searchParams.set('scope', cfg.scope);
    url.searchParams.set('state', stateNonce);
    url.searchParams.set('access_type', 'offline');
    url.searchParams.set('prompt', 'select_account');

    res.redirect(url.toString());
  }

  @Get(':provider/callback')
  async callback(
    @Param('provider') provider: 'google' | 'microsoft' | 'keycloak',
    @Query('code') code: string,
    @Query('state') state: string,
    @Req() req: Request,
    @Res({ passthrough: false }) res: Response,
  ) {
    const stateCookie = req.cookies?.[STATE_COOKIE] as string | undefined;
    if (!stateCookie) throw new BadRequestException('missing state cookie');
    const next = this.verifyState(stateCookie, state);
    res.clearCookie(STATE_COOKIE, { path: '/' });

    const cfg = this.providerCfg(provider);
    if (!cfg.clientId || !cfg.clientSecret) {
      throw new BadRequestException(`SSO provider ${provider} not configured`);
    }
    const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded' };
    if (provider === 'keycloak') {
      const realmUrl = this.cfg.get<string>('KEYCLOAK_OAUTH_REALM_URL') ?? 'http://localhost:8080/realms/com0';
      headers['Host'] = new URL(realmUrl).host;
    }

    const tokenRes = await fetch(cfg.token, {
      method: 'POST',
      headers,
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: this.redirectUri(provider),
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
      }),
    });
    if (!tokenRes.ok) {
      const body = await tokenRes.text();
      throw new BadRequestException(`token exchange failed: ${body.slice(0, 200)}`);
    }
    const tokens = (await tokenRes.json()) as { access_token: string; id_token?: string };

    const profile = await this.fetchProfile(provider, tokens.access_token, cfg);
    const { user, refreshToken, accessToken } = await this.upsertUser(provider, profile);

    res.cookie('com0_refresh', refreshToken, {
      httpOnly: true,
      sameSite: 'lax',
      secure: this.cfg.get<string>('COOKIE_SECURE') === 'true',
      maxAge: 30 * 24 * 60 * 60 * 1000,
      path: '/',
    });

    const dashboard = this.cfg.get<string>('DASHBOARD_URL') ?? 'http://localhost:3001';
    const url = new URL(`${dashboard.replace(/\/$/, '')}/auth/sso/complete`);
    url.searchParams.set('next', next);
    // Pass the access token through the URL fragment — fragments aren't
    // sent to servers, and the dashboard's complete page reads + scrubs
    // it before redirecting onward.
    res.redirect(`${url.toString()}#token=${encodeURIComponent(accessToken)}`);
    void user;
  }

  // ------------------------------------------------------------------ helpers

  private providerCfg(provider: 'google' | 'microsoft' | 'keycloak'): OAuthProviderCfg {
    if (provider === 'google') {
      return {
        authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
        token: 'https://oauth2.googleapis.com/token',
        userInfo: 'https://openidconnect.googleapis.com/v1/userinfo',
        scope: 'openid email profile',
        clientId: this.cfg.get<string>('GOOGLE_OAUTH_CLIENT_ID'),
        clientSecret: this.cfg.get<string>('GOOGLE_OAUTH_CLIENT_SECRET'),
      };
    }
    if (provider === 'microsoft') {
      return {
        authorize: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
        token: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
        userInfo: 'https://graph.microsoft.com/oidc/userinfo',
        scope: 'openid email profile User.Read',
        clientId: this.cfg.get<string>('MICROSOFT_OAUTH_CLIENT_ID'),
        clientSecret: this.cfg.get<string>('MICROSOFT_OAUTH_CLIENT_SECRET'),
      };
    }
    if (provider === 'keycloak') {
      const realmUrl = this.cfg.get<string>('KEYCLOAK_OAUTH_REALM_URL') ?? 'http://localhost:8080/realms/com0';
      const internalRealmUrl = this.cfg.get<string>('KEYCLOAK_OAUTH_REALM_INTERNAL_URL') ?? realmUrl;
      return {
        authorize: `${realmUrl}/protocol/openid-connect/auth`,
        token: `${internalRealmUrl}/protocol/openid-connect/token`,
        userInfo: `${internalRealmUrl}/protocol/openid-connect/userinfo`,
        scope: 'openid email profile',
        clientId: this.cfg.get<string>('KEYCLOAK_OAUTH_CLIENT_ID') ?? 'com0-client',
        clientSecret: this.cfg.get<string>('KEYCLOAK_OAUTH_CLIENT_SECRET') ?? 'com0-client-secret',
      };
    }
    throw new BadRequestException(`unknown provider: ${provider}`);
  }

  private redirectUri(provider: string): string {
    const apiBase = this.cfg.get<string>('API_BASE_URL') ?? 'http://localhost:3000';
    return `${apiBase.replace(/\/$/, '')}/v1/auth/sso/${provider}/callback`;
  }

  private signState(body: string): string {
    return createHmac('sha256', this.cfg.getOrThrow<string>('JWT_SECRET'))
      .update(body)
      .digest('hex');
  }

  /** Returns the `next` path encoded in the state. Throws on tamper. */
  private verifyState(cookie: string, providedNonce: string): string {
    const idx = cookie.lastIndexOf('.');
    if (idx === -1) throw new BadRequestException('malformed state cookie');
    const body = cookie.slice(0, idx);
    const sig = cookie.slice(idx + 1);
    const expected = this.signState(body);
    const a = Buffer.from(expected, 'hex');
    const b = Buffer.from(sig, 'hex');
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new BadRequestException('state signature mismatch');
    }
    let parsed: { nonce: string; next: string; ts: number };
    try {
      parsed = JSON.parse(body) as { nonce: string; next: string; ts: number };
    } catch {
      throw new BadRequestException('state body parse failed');
    }
    if (Date.now() - parsed.ts > STATE_TTL_MS) {
      throw new BadRequestException('state expired');
    }
    if (parsed.nonce !== providedNonce) {
      throw new BadRequestException('state nonce mismatch');
    }
    return parsed.next || '/';
  }

  private async fetchProfile(
    provider: 'google' | 'microsoft' | 'keycloak',
    accessToken: string,
    cfg: OAuthProviderCfg,
  ): Promise<ProviderProfile> {
    const headers: Record<string, string> = { Authorization: `Bearer ${accessToken}` };
    if (provider === 'keycloak') {
      const realmUrl = this.cfg.get<string>('KEYCLOAK_OAUTH_REALM_URL') ?? 'http://localhost:8080/realms/com0';
      headers['Host'] = new URL(realmUrl).host;
    }

    const res = await fetch(cfg.userInfo, { headers });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      this.log.error(`profile fetch failed: ${res.status} - ${body}`);
      throw new BadRequestException(`profile fetch failed: ${res.status}`);
    }
    const raw = (await res.json()) as Record<string, unknown>;
    if (provider === 'google' || provider === 'keycloak') {
      return {
        email: String(raw.email ?? ''),
        emailVerified: Boolean(raw.email_verified),
        fullName: typeof raw.name === 'string' ? raw.name : undefined,
        avatarUrl: typeof raw.picture === 'string' ? raw.picture : undefined,
        externalId: String(raw.sub ?? ''),
      };
    }
    // microsoft
    return {
      email: String(raw.email ?? raw.preferred_username ?? ''),
      emailVerified: Boolean(raw.email_verified ?? true), // Entra rarely sets it
      fullName: typeof raw.name === 'string' ? raw.name : undefined,
      avatarUrl: undefined, // Graph requires a separate request
      externalId: String(raw.sub ?? ''),
    };
  }

  private async upsertUser(provider: 'google' | 'microsoft' | 'keycloak', p: ProviderProfile) {
    if (!p.email) throw new BadRequestException('provider returned no email');

    return this.prisma.$transaction(async (tx) => {
      const idpProvider = provider === 'google' ? 'GOOGLE' : provider === 'microsoft' ? 'MICROSOFT' : 'CUSTOM_OIDC';
      const [userRow] = await tx.$queryRawUnsafe<{ id: string; email: string }[]>(
        `INSERT INTO users (email, full_name, avatar_url, email_verified, last_login_at)
         VALUES ($1, $2, $3, $4, now())
         ON CONFLICT (email) DO UPDATE SET
           full_name = COALESCE(EXCLUDED.full_name, users.full_name),
           avatar_url = COALESCE(EXCLUDED.avatar_url, users.avatar_url),
           email_verified = users.email_verified OR EXCLUDED.email_verified,
           last_login_at = now(),
           updated_at = now()
         RETURNING id, email`,
        p.email,
        p.fullName ?? null,
        p.avatarUrl ?? null,
        p.emailVerified,
      );
      const user = userRow!;

      // Track the social account so a returning user gets the same row
      // regardless of which IdP they choose, AND so we can audit the link.
      await tx.$executeRawUnsafe(
        `INSERT INTO social_accounts
           (user_id, provider, provider_id, email, raw_profile)
         VALUES ($1::uuid, $2, $3, $4, $5::jsonb)
         ON CONFLICT (provider, provider_id) DO UPDATE SET
           raw_profile = EXCLUDED.raw_profile,
           updated_at = now()`,
        user.id, idpProvider, p.externalId, p.email,
        JSON.stringify({ ...p }),
      );

      const accessToken = await this.jwt.signAsync({ sub: user.id, email: user.email });
      const refreshRaw = randomBytes(48).toString('base64url');
      const refreshHash = createHash('sha256').update(refreshRaw).digest('hex');
      const ttl = Number(this.cfg.get<number>('JWT_REFRESH_TTL') ?? 2_592_000);
      await tx.$executeRawUnsafe(
        `INSERT INTO refresh_tokens (user_id, token_hash, expires_at)
         VALUES ($1::uuid, $2, $3::timestamptz)`,
        user.id, refreshHash, new Date(Date.now() + ttl * 1000),
      );
      return { user, refreshToken: refreshRaw, accessToken };
    });
  }
}
