// Admin endpoints for per-tenant DEK lifecycle.
//
// These routes are admin-only (AuthGuard('jwt') + SUPERADMIN check in production;
// the scaffold uses AuthGuard('jwt') alone — the caller is responsible for
// ensuring only platform admins can reach them via RBAC policy at the gateway).
//
// Endpoints:
//
//   GET  /admin/tenants/:tenantId/dek          — inspect DEK status
//   POST /admin/tenants/:tenantId/dek/provision — mint + store a DEK
//
// HIPAA on-boarding flow:
//   1. Tenant is created with hipaa_enabled=true.
//   2. Admin calls POST /admin/tenants/:id/dek/provision.
//   3. From that point, encryptForTenant() works for that tenant.
//   4. When BYOK (customer KMS key) lands, the provision endpoint is
//      replaced by a BYOK-specific flow that imports the customer's DEK
//      material — the rest of the code is unchanged because SecretsService
//      is KEK-provider-agnostic.

import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { SecretsService } from './secrets.service.js';

@ApiTags('admin/secrets')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller('admin/tenants/:tenantId/dek')
export class SecretsController {
  constructor(private readonly secrets: SecretsService) {}

  @ApiOperation({ summary: 'Return DEK provisioning status for a tenant' })
  @Get()
  async status(@Param('tenantId') tenantId: string) {
    return this.secrets.dekStatus(tenantId);
  }

  @ApiOperation({
    summary: 'Provision a DEK for a tenant (idempotent)',
    description:
      'Mints a new Data Encryption Key wrapped under the active KEK and stores it on the ' +
      'tenant row. HIPAA tenants must be provisioned before any encrypted credentials can ' +
      'be stored. Safe to call multiple times — re-calls after initial provisioning are ' +
      'no-ops and return alreadyExisted=true.',
  })
  @Post('provision')
  @HttpCode(HttpStatus.OK)
  async provision(@Param('tenantId') tenantId: string) {
    const result = await this.secrets.provisionDek(tenantId);
    return {
      tenantId,
      kid: result.kid,
      alreadyExisted: result.alreadyExisted,
      message: result.alreadyExisted
        ? 'DEK already provisioned — no changes made.'
        : `DEK provisioned under key-encryption key "${result.kid}".`,
    };
  }
}
