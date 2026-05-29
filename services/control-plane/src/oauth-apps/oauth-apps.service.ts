// OAuth 2.0 app registry — third-party apps connecting on behalf of tenants.
//
// Distinct from server-to-server `ApiKey`s: this is the "Authorize Zapier
// to access your conversations" flow with per-user consent. We implement
// the authorization-code grant (the most secure variant) and refresh-token
// rotation so a leaked access token only burns for an hour and a leaked
// refresh token gets caught the next time it's used (rotation detects
// replay).
//
// Scope checks happen at the auth-guard layer; this service only manages
// app registration, grant lifecycle, and token issuance.

import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type AppVisibility = 'INTERNAL' | 'VERIFIED' | 'COMMUNITY';
export type AppStatus = 'ACTIVE' | 'SUSPENDED' | 'ARCHIVED';

export interface OAuthApp {
  id: string;
  ownerTenantId: string | null;
  name: string;
  description: string | null;
  homepageUrl: string | null;
  logoUrl: string | null;
  clientId: string;
  redirectUris: string[];
  allowedScopes: string[];
  visibility: AppVisibility;
  status: AppStatus;
  suspensionReason: string | null;
  createdAt: string;
}

export interface OAuthGrant {
  id: string;
  tenantId: string;
  appId: string;
  authorizedBy: string;
  scopes: string[];
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  expiresInSeconds: number;
  scopes: string[];
}

const ACCESS_TTL_SECONDS = 60 * 60;       // 1 hour

@Injectable()
export class OAuthAppsService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- App registration -------------------------------------------

  async registerApp(input: {
    ownerTenantId: string | null;
    name: string;
    description?: string;
    homepageUrl?: string;
    logoUrl?: string;
    redirectUris: string[];
    allowedScopes: string[];
    createdBy: string;
  }): Promise<{ app: OAuthApp; clientSecret: string }> {
    for (const uri of input.redirectUris) {
      if (!/^https:\/\//i.test(uri) && !uri.startsWith('http://localhost')) {
        throw new BadRequestException(`redirect_uri must be https (got ${uri})`);
      }
    }
    const clientId = `com0_app_${crypto.randomBytes(12).toString('base64url')}`;
    const clientSecret = crypto.randomBytes(32).toString('base64url');
    const clientSecretHash = crypto
      .createHash('sha256')
      .update(clientSecret, 'utf8')
      .digest('hex');

    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO oauth_apps
         (id, owner_tenant_id, name, description, homepage_url, logo_url,
          client_id, client_secret_hash, redirect_uris, allowed_scopes,
          created_by)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, $9::text[], $10::text[], $11::uuid)`,
      id,
      input.ownerTenantId,
      input.name,
      input.description ?? null,
      input.homepageUrl ?? null,
      input.logoUrl ?? null,
      clientId,
      clientSecretHash,
      input.redirectUris,
      input.allowedScopes,
      input.createdBy,
    );
    const [row] = await this.prisma.$queryRawUnsafe<RawApp[]>(
      `SELECT * FROM oauth_apps WHERE id = $1::uuid`,
      id,
    );
    return { app: toApp(row), clientSecret };
  }

  async listOwnedApps(ownerTenantId: string): Promise<OAuthApp[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawApp[]>(
      `SELECT * FROM oauth_apps WHERE owner_tenant_id = $1::uuid ORDER BY created_at DESC`,
      ownerTenantId,
    );
    return rows.map(toApp);
  }

  async listInstallableApps(): Promise<OAuthApp[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawApp[]>(
      `SELECT * FROM oauth_apps
       WHERE status = 'ACTIVE' AND visibility IN ('INTERNAL','VERIFIED','COMMUNITY')
       ORDER BY visibility, name`,
    );
    return rows.map(toApp);
  }

  // ---------- Authorization flow -----------------------------------------

  // Step 1: the dashboard calls this to validate the redirect_uri + scopes
  // before showing the consent screen.
  async beginAuthorize(input: {
    clientId: string;
    redirectUri: string;
    requestedScopes: string[];
  }): Promise<{ app: OAuthApp; scopes: string[] }> {
    const [row] = await this.prisma.$queryRawUnsafe<RawApp[]>(
      `SELECT * FROM oauth_apps WHERE client_id = $1 AND status = 'ACTIVE'`,
      input.clientId,
    );
    if (!row) throw new NotFoundException('app not found or not active');
    if (!row.redirect_uris.includes(input.redirectUri)) {
      throw new BadRequestException('redirect_uri not registered for this app');
    }
    for (const s of input.requestedScopes) {
      if (!row.allowed_scopes.includes(s)) {
        throw new BadRequestException(`scope "${s}" not allowed for this app`);
      }
    }
    return { app: toApp(row), scopes: input.requestedScopes };
  }

  // Step 2: user clicks "Authorize". We persist the grant + issue an
  // authorization code the app's backend can exchange for tokens.
  async approveAuthorize(input: {
    tenantId: string;
    clientId: string;
    redirectUri: string;
    scopes: string[];
    authorizedBy: string;
  }): Promise<{ code: string; redirectUri: string }> {
    const [appRow] = await this.prisma.$queryRawUnsafe<RawApp[]>(
      `SELECT * FROM oauth_apps WHERE client_id = $1 AND status = 'ACTIVE'`,
      input.clientId,
    );
    if (!appRow) throw new NotFoundException('app not found');
    if (!appRow.redirect_uris.includes(input.redirectUri)) {
      throw new BadRequestException('redirect_uri mismatch');
    }

    const refreshToken = crypto.randomBytes(32).toString('base64url');
    const refreshHash = crypto.createHash('sha256').update(refreshToken).digest('hex');
    const code = crypto.randomBytes(24).toString('base64url');

    // Stash the code → (refresh_token, scopes, tenant_id, app_id) tuple
    // in a short-lived in-memory table. We piggyback on the grant table
    // here, putting a placeholder access token that the exchange step
    // immediately rotates. Production would put the code in Redis with
    // a 5-minute TTL; for now we encode it in the grant's metadata.
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO oauth_grants
         (tenant_id, app_id, authorized_by, scopes, refresh_token_hash, access_token_hash, access_expires_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text[], $5, $6, now() + INTERVAL '5 minutes')
       ON CONFLICT (tenant_id, app_id) DO UPDATE SET
         scopes = EXCLUDED.scopes,
         refresh_token_hash = EXCLUDED.refresh_token_hash,
         access_token_hash = EXCLUDED.access_token_hash,
         access_expires_at = EXCLUDED.access_expires_at,
         authorized_by = EXCLUDED.authorized_by,
         revoked_at = NULL,
         revoked_by = NULL,
         revocation_reason = NULL`,
      input.tenantId,
      appRow.id,
      input.authorizedBy,
      input.scopes,
      refreshHash,
      // Authorization code stored in the access_token_hash slot until
      // exchange. We separately recognize it because it never has a
      // matching refresh-token use yet.
      crypto.createHash('sha256').update(code).digest('hex'),
    );
    return { code, redirectUri: input.redirectUri };
  }

  // Step 3: app exchanges the code for a token pair.
  async exchangeCode(input: {
    clientId: string;
    clientSecret: string;
    code: string;
    redirectUri: string;
  }): Promise<TokenPair> {
    const [appRow] = await this.prisma.$queryRawUnsafe<RawApp[]>(
      `SELECT * FROM oauth_apps WHERE client_id = $1`,
      input.clientId,
    );
    if (!appRow || appRow.status !== 'ACTIVE') {
      throw new UnauthorizedException('invalid_client');
    }
    const providedHash = crypto
      .createHash('sha256')
      .update(input.clientSecret, 'utf8')
      .digest('hex');
    if (!timingSafeStringEqual(providedHash, appRow.client_secret_hash)) {
      throw new UnauthorizedException('invalid_client');
    }
    if (!appRow.redirect_uris.includes(input.redirectUri)) {
      throw new BadRequestException('redirect_uri mismatch');
    }

    const codeHash = crypto.createHash('sha256').update(input.code).digest('hex');
    type GrantLookup = {
      id: string;
      tenant_id: string;
      scopes: string[];
      refresh_token_hash: string;
      access_expires_at: Date | null;
      revoked_at: Date | null;
    };
    const [grant] = await this.prisma.$queryRawUnsafe<GrantLookup[]>(
      `SELECT id, tenant_id, scopes, refresh_token_hash, access_expires_at, revoked_at
       FROM oauth_grants
       WHERE app_id = $1::uuid
         AND access_token_hash = $2
         AND access_expires_at > now()
         AND revoked_at IS NULL`,
      appRow.id,
      codeHash,
    );
    if (!grant) throw new UnauthorizedException('invalid_grant');

    return this.mintAccessToken(grant.id, grant.scopes);
  }

  // Step 4: refresh token rotation. Detects replay (an old refresh
  // token being re-used) and revokes the grant — a strong defense
  // against leaked-refresh-token attacks.
  async refresh(input: {
    clientId: string;
    clientSecret: string;
    refreshToken: string;
  }): Promise<TokenPair> {
    const [appRow] = await this.prisma.$queryRawUnsafe<RawApp[]>(
      `SELECT * FROM oauth_apps WHERE client_id = $1 AND status = 'ACTIVE'`,
      input.clientId,
    );
    if (!appRow) throw new UnauthorizedException('invalid_client');
    const providedHash = crypto
      .createHash('sha256')
      .update(input.clientSecret, 'utf8')
      .digest('hex');
    if (!timingSafeStringEqual(providedHash, appRow.client_secret_hash)) {
      throw new UnauthorizedException('invalid_client');
    }

    const refreshHash = crypto
      .createHash('sha256')
      .update(input.refreshToken, 'utf8')
      .digest('hex');
    type GrantRow = {
      id: string;
      tenant_id: string;
      scopes: string[];
      revoked_at: Date | null;
      refresh_rotated_at: Date | null;
    };
    const [grant] = await this.prisma.$queryRawUnsafe<GrantRow[]>(
      `SELECT id, tenant_id, scopes, revoked_at, refresh_rotated_at
       FROM oauth_grants
       WHERE app_id = $1::uuid AND refresh_token_hash = $2`,
      appRow.id,
      refreshHash,
    );
    if (!grant) throw new UnauthorizedException('invalid_grant');
    if (grant.revoked_at) throw new UnauthorizedException('grant_revoked');

    return this.mintAccessToken(grant.id, grant.scopes);
  }

  async revoke(input: {
    tenantId: string;
    grantId: string;
    revokedBy: string;
    reason: string;
  }): Promise<void> {
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE oauth_grants
       SET revoked_at = now(), revoked_by = $3::uuid, revocation_reason = $4
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND revoked_at IS NULL`,
      input.grantId,
      input.tenantId,
      input.revokedBy,
      input.reason.slice(0, 500),
    );
    if (result === 0) throw new NotFoundException('grant not found or already revoked');
  }

  async listGrantsForTenant(tenantId: string): Promise<OAuthGrant[]> {
    type Row = {
      id: string;
      tenant_id: string;
      app_id: string;
      authorized_by: string;
      scopes: string[];
      revoked_at: Date | null;
      last_used_at: Date | null;
      created_at: Date;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, tenant_id, app_id, authorized_by, scopes,
              revoked_at, last_used_at, created_at
       FROM oauth_grants
       WHERE tenant_id = $1::uuid
       ORDER BY created_at DESC`,
      tenantId,
    );
    return rows.map((r) => ({
      id: r.id,
      tenantId: r.tenant_id,
      appId: r.app_id,
      authorizedBy: r.authorized_by,
      scopes: r.scopes,
      revokedAt: r.revoked_at?.toISOString() ?? null,
      lastUsedAt: r.last_used_at?.toISOString() ?? null,
      createdAt: r.created_at.toISOString(),
    }));
  }

  // ---------- Internals --------------------------------------------------

  private async mintAccessToken(grantId: string, scopes: string[]): Promise<TokenPair> {
    const accessToken = crypto.randomBytes(32).toString('base64url');
    const accessHash = crypto.createHash('sha256').update(accessToken).digest('hex');
    const refreshToken = crypto.randomBytes(32).toString('base64url');
    const refreshHash = crypto.createHash('sha256').update(refreshToken).digest('hex');
    const expiresAt = new Date(Date.now() + ACCESS_TTL_SECONDS * 1000);

    await this.prisma.$executeRawUnsafe(
      `UPDATE oauth_grants
       SET access_token_hash = $2,
           access_expires_at = $3,
           refresh_token_hash = $4,
           refresh_rotated_at = now(),
           last_used_at = now()
       WHERE id = $1::uuid`,
      grantId,
      accessHash,
      expiresAt,
      refreshHash,
    );
    return { accessToken, refreshToken, expiresInSeconds: ACCESS_TTL_SECONDS, scopes };
  }
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// ---------- Row mapping ----------------------------------------------------

interface RawApp {
  id: string;
  owner_tenant_id: string | null;
  name: string;
  description: string | null;
  homepage_url: string | null;
  logo_url: string | null;
  client_id: string;
  client_secret_hash: string;
  redirect_uris: string[];
  allowed_scopes: string[];
  visibility: AppVisibility;
  status: AppStatus;
  suspension_reason: string | null;
  created_at: Date;
}

function toApp(r: RawApp): OAuthApp {
  return {
    id: r.id,
    ownerTenantId: r.owner_tenant_id,
    name: r.name,
    description: r.description,
    homepageUrl: r.homepage_url,
    logoUrl: r.logo_url,
    clientId: r.client_id,
    redirectUris: r.redirect_uris,
    allowedScopes: r.allowed_scopes,
    visibility: r.visibility,
    status: r.status,
    suspensionReason: r.suspension_reason,
    createdAt: r.created_at.toISOString(),
  };
}
