import { Body, Controller, Get, HttpCode, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { IsIn, IsObject } from 'class-validator';
import { AttestationService, type AttestationManifest, type PackKind } from './attestation.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class GenerateDto {
  @IsIn(['SOC2_PACK', 'HIPAA_PACK', 'PROCUREMENT']) packKind!: PackKind;
}

class VerifyDto {
  @IsObject() manifest!: AttestationManifest;
}

@ApiTags('compliance')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/compliance/attestations')
export class AttestationController {
  constructor(private readonly attestation: AttestationService) {}

  @Get('packs')
  @ApiOperation({
    summary:
      'List packs available to this tenant. HIPAA pack is hidden from non-HIPAA tenants so ' +
      'the dashboard never dangles a pack the operator cannot legitimately request.',
  })
  packs(@Param('tenantId') tenantId: string) {
    return this.attestation.availablePacks(tenantId);
  }

  @Post()
  @Audit('compliance.attestation_generate', { resourceType: 'Tenant' })
  @ApiOperation({
    summary:
      'Generate a signed evidence-pack manifest for procurement / SOC 2 / HIPAA reviews. ' +
      'The actual ZIP is assembled on a worker; this endpoint returns the manifest the ' +
      'recipient verifies the bundle against.',
  })
  generate(@Param('tenantId') tenantId: string, @Body() dto: GenerateDto) {
    return this.attestation.generate({ tenantId, packKind: dto.packKind });
  }

  @Post('verify')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Verify a manifest a recipient sends back. Useful when a customer wants to ' +
      'cross-reference vendor bundles ("here\'s what Com0 sent us — is this still your ' +
      'signed copy?").',
  })
  verify(@Body() dto: VerifyDto) {
    return this.attestation.verify(dto.manifest);
  }
}
