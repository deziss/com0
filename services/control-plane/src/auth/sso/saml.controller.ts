import {
  Controller,
  Get,
  Post,
  Param,
  Req,
  Res,
  NotFoundException,
  InternalServerErrorException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { Request, Response } from 'express';
import { PrismaService } from '../../common/prisma.service.js';

@ApiTags('auth-saml')
@Controller('auth/saml')
export class SamlController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
  ) {}

  /** SP metadata XML — tell the IdP how to reach us. */
  @Get(':tenantSlug/metadata')
  @ApiOperation({ summary: 'SAML SP metadata for the given tenant.' })
  async metadata(@Param('tenantSlug') tenantSlug: string, @Res() res: Response) {
    const tenant = await this.loadTenantBySlug(tenantSlug);
    const apiBase = this.apiBase();
    const spConfig = await this.spCert(tenant.id);

    if (!spConfig) {
      res.type('text/xml').send(
        `<?xml version="1.0"?><SPMetadata note="SAML SP setup not yet complete for ${tenantSlug}. Configure via the compliance settings page." />`,
      );
      return;
    }

    const entityId = `${apiBase}/auth/saml/${tenantSlug}`;
    const acsUrl = `${apiBase}/auth/saml/${tenantSlug}/acs`;

    res.type('text/xml').send(`<?xml version="1.0"?>
<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata"
  entityID="${entityId}">
  <md:SPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol"
    AuthnRequestsSigned="false" WantAssertionsSigned="true">
    <md:AssertionConsumerService
      Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST"
      Location="${acsUrl}" index="1"/>
  </md:SPSSODescriptor>
</md:EntityDescriptor>`);
  }

  /** Assertion Consumer Service — validates IdP response and issues JWT. */
  @Post(':tenantSlug/acs')
  @ApiOperation({ summary: 'SAML ACS endpoint — validates assertion from IdP.' })
  async acs(
    @Param('tenantSlug') tenantSlug: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const idpConfig = await this.loadIdpConfig(tenantSlug);

    let saml: { validatePostResponseAsync: (body: Record<string, string>) => Promise<{ profile: Record<string, unknown> }> };
    try {
      const mod = await import('node-saml' as string).catch(() => null) as { SAML: new (opts: Record<string, unknown>) => typeof saml } | null;
      if (!mod) throw new InternalServerErrorException('node-saml not installed');
      saml = new mod.SAML({
        entryPoint: idpConfig.entry_point,
        issuer: idpConfig.issuer,
        cert: idpConfig.cert,
        callbackUrl: `${this.apiBase()}/auth/saml/${tenantSlug}/acs`,
      });
    } catch {
      throw new InternalServerErrorException('SAML library unavailable');
    }

    const body = req.body as Record<string, string>;
    const { profile } = await saml.validatePostResponseAsync(body);
    const email = (profile['email'] ?? profile['http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress']) as string;
    if (!email) throw new InternalServerErrorException('SAML response missing email attribute');

    const tenant = await this.loadTenantBySlug(tenantSlug);

    // Find or create user.
    const userRows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `INSERT INTO users (email, full_name, email_verified)
       VALUES ($1, $2, true)
       ON CONFLICT (email) DO UPDATE SET last_login_at = now()
       RETURNING id`,
      email,
      (profile['displayName'] ?? email) as string,
    );
    const userId = userRows[0].id;

    // Ensure tenant membership
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO tenant_members (tenant_id, user_id, role)
       VALUES ($1::uuid, $2::uuid, 'VIEWER')
       ON CONFLICT (tenant_id, user_id) DO NOTHING`,
      tenant.id,
      userId,
    );

    const accessToken = this.jwt.sign({ sub: userId, tid: tenant.id }, { expiresIn: '15m' });
    const refreshToken = this.jwt.sign({ sub: userId, tid: tenant.id, type: 'refresh' }, { expiresIn: '7d' });

    res
      .cookie('com0_refresh', refreshToken, { httpOnly: true, secure: true, sameSite: 'lax', maxAge: 7 * 24 * 3600 * 1000 })
      .redirect(`/app/${tenantSlug}#access_token=${accessToken}`);
  }

  /** SP-initiated logout. */
  @Get(':tenantSlug/logout')
  async logout(@Param('tenantSlug') tenantSlug: string, @Res() res: Response) {
    const idpConfig = await this.loadIdpConfig(tenantSlug).catch(() => null);
    res.clearCookie('com0_refresh');
    if (idpConfig?.slo_url) {
      res.redirect(idpConfig.slo_url);
    } else {
      res.redirect(`/app/${tenantSlug}/auth/login`);
    }
  }

  // -----------------------------------------------------------------------

  private apiBase(): string {
    return this.config.get<string>('API_BASE_URL') ?? 'http://localhost:3000';
  }

  private async loadTenantBySlug(slug: string) {
    const rows = await this.prisma.$queryRawUnsafe<{ id: string; slug: string }[]>(
      `SELECT id, slug FROM tenants WHERE slug = $1 LIMIT 1`,
      slug,
    );
    if (!rows[0]) throw new NotFoundException(`tenant ${slug} not found`);
    return rows[0];
  }

  private async loadIdpConfig(tenantSlug: string) {
    const tenant = await this.loadTenantBySlug(tenantSlug);
    const rows = await this.prisma.$queryRawUnsafe<
      { entry_point: string; issuer: string; cert: string; slo_url: string | null }[]
    >(
      `SELECT entry_point, issuer, cert, slo_url
       FROM saml_idp_configs
       WHERE tenant_id = $1::uuid AND enabled = true LIMIT 1`,
      tenant.id,
    );
    if (!rows[0]) throw new NotFoundException(`SAML IdP not configured for ${tenantSlug}`);
    return rows[0];
  }

  private async spCert(tenantId: string) {
    const rows = await this.prisma.$queryRawUnsafe<{ sp_cert: string }[]>(
      `SELECT sp_cert FROM saml_sp_configs WHERE tenant_id = $1::uuid LIMIT 1`,
      tenantId,
    );
    return rows[0] ?? null;
  }
}
