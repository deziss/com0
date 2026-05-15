import { BadRequestException, Body, Controller, Get, HttpCode, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsOptional, IsString, MinLength } from 'class-validator';
import { InviteService } from './invite.service.js';

class ClaimDto {
  @IsString() token!: string;
  @IsString() userId!: string;
  @IsString() @MinLength(12) password!: string;
  @IsOptional() @IsString() fullName?: string;
}

// Public — no JWT guard. The token + userId combination IS the auth.
@ApiTags('invites')
@Controller('invites')
export class InviteController {
  constructor(private readonly invites: InviteService) {}

  @Get('preview')
  @ApiOperation({
    summary:
      'Look up an invite by raw token + user id. The dashboard hits this on the ' +
      'claim page to render the invitee + tenant name without exposing other rows.',
  })
  preview(@Query('t') token: string, @Query('u') userId: string) {
    if (!token || !userId) throw new BadRequestException('missing token or user id');
    return this.invites.lookup(token, userId);
  }

  @Post('claim')
  @HttpCode(200)
  @ApiOperation({
    summary:
      "Set the user's password, mark the email verified, accept the membership, " +
      'and revoke the invite. Returns (tenantId, userId) so the dashboard can ' +
      'redirect into the post-claim onboarding.',
  })
  claim(@Body() dto: ClaimDto) {
    return this.invites.claim(dto.token, dto.userId, dto.password, dto.fullName);
  }
}
