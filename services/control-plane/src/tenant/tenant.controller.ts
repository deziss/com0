import { Body, Controller, Get, Param, Post, Req, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsEmail, IsInt, IsString, Matches, IsOptional, Max, Min, MinLength, MaxLength } from 'class-validator';
import type { Request } from 'express';
import { TenantService } from './tenant.service.js';

class CreateTenantDto {
  @IsString() @MinLength(2) @MaxLength(80) name!: string;
  @IsString() @Matches(/^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/, { message: 'slug must be lowercase kebab' })
  slug!: string;
  @IsOptional() @IsString() region?: string;
  // Optional: owner email + name drive the onboarding email drip
  // enrollment. When the dashboard signup form omits these, the drip is
  // skipped silently — tenant creation still succeeds.
  @IsOptional() @IsEmail() ownerEmail?: string;
  @IsOptional() @IsString() ownerName?: string;
  // Optional: trial plan + duration override. Defaults are STARTER / 14
  // days; sales reps can supply different values when creating a tenant
  // on behalf of an enterprise prospect.
  @IsOptional() @IsString() trialPlanTier?: string;
  @IsOptional() @IsInt() @Min(1) @Max(90) trialDurationDays?: number;
}

@ApiTags('tenants')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants')
export class TenantController {
  constructor(private readonly tenants: TenantService) {}

  @Post()
  create(@Req() req: Request, @Body() dto: CreateTenantDto) {
    const user = req.user as { id: string };
    return this.tenants.create({ ...dto, ownerUserId: user.id });
  }

  @Get()
  list(@Req() req: Request) {
    const user = req.user as { id: string };
    return this.tenants.listForUser(user.id);
  }

  @Get(':slug')
  getBySlug(@Param('slug') slug: string) {
    return this.tenants.getBySlug(slug);
  }
}
