// SCIM 2.0 endpoint mount.
//
// IdPs use a static bearer token issued out-of-band (one per tenant).
// We don't reuse the regular JWT here because most IdPs send a long-
// lived token they can't refresh. The interceptor (in production)
// validates the token against the tenant's `scim_token_hash` column.
// For the scaffold we accept the regular JWT.

import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { ScimService } from './scim.service.js';

@ApiTags('scim')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('scim/v2/tenants/:tenantId')
export class ScimController {
  constructor(private readonly scim: ScimService) {}

  // ---------- Service discovery -----------------------------------------

  @Get('Schemas')
  schemas() {
    return this.scim.schemas();
  }

  @Get('ResourceTypes')
  resourceTypes() {
    return this.scim.resourceTypes();
  }

  @Get('ServiceProviderConfig')
  serviceProviderConfig() {
    return this.scim.serviceProviderConfig();
  }

  // ---------- Users ------------------------------------------------------

  @Get('Users')
  listUsers(
    @Param('tenantId') tenantId: string,
    @Query('filter') filter?: string,
    @Query('startIndex') startIndex?: string,
    @Query('count') count?: string,
  ) {
    return this.scim.listUsers(
      tenantId,
      filter,
      startIndex ? Number(startIndex) : 1,
      count ? Number(count) : 100,
    );
  }

  @Get('Users/:id')
  getUser(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.scim.getUser(tenantId, id);
  }

  @Post('Users')
  createUser(
    @Param('tenantId') tenantId: string,
    @Body() body: Record<string, unknown>,
  ) {
    return this.scim.createUser(tenantId, body);
  }

  @Put('Users/:id')
  replaceUser(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() body: Record<string, unknown>,
  ) {
    return this.scim.replaceUser(tenantId, id, body);
  }

  @Patch('Users/:id')
  patchUser(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() body: { Operations?: Array<{ op: string; path?: string; value?: unknown }> },
  ) {
    return this.scim.patchUser(tenantId, id, body.Operations ?? []);
  }

  @Delete('Users/:id')
  @HttpCode(204)
  async deleteUser(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    await this.scim.deactivateUser(tenantId, id);
  }

  // ---------- Groups -----------------------------------------------------

  @Get('Groups')
  listGroups(@Param('tenantId') tenantId: string, @Query('filter') filter?: string) {
    return this.scim.listGroups(tenantId, filter);
  }

  @Get('Groups/:id')
  getGroup(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.scim.getGroup(tenantId, id);
  }

  @Patch('Groups/:id')
  patchGroup(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() body: { Operations?: Array<{ op: string; path?: string; value?: unknown }> },
  ) {
    return this.scim.patchGroup(tenantId, id, body.Operations ?? []);
  }
}
