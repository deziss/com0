import { Body, Controller, Post, HttpCode, Req, Res, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import type { Request, Response } from 'express';
import { IsEmail, IsOptional, IsString, MinLength } from 'class-validator';
import { AuthService } from './auth.service.js';

class SignupDto {
  @IsEmail() email!: string;
  @IsString() @MinLength(12) password!: string;
  @IsOptional() @IsString() fullName?: string;
}

class LoginDto {
  @IsEmail() email!: string;
  @IsString() password!: string;
}

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Post('signup')
  @ApiOperation({ summary: 'Create a new user account.' })
  signup(@Body() dto: SignupDto) {
    return this.auth.signup(dto.email, dto.password, dto.fullName);
  }

  @Post('login')
  @HttpCode(200)
  @ApiOperation({ summary: 'Exchange credentials for access + refresh tokens.' })
  async login(@Body() dto: LoginDto, @Res({ passthrough: true }) res: Response) {
    const tokens = await this.auth.login(dto.email, dto.password);
    res.cookie('com0_refresh', tokens.refreshToken, {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.COOKIE_SECURE === 'true',
      maxAge: 30 * 24 * 60 * 60 * 1000,
      path: '/v1/auth',
    });
    return tokens;
  }

  @Post('refresh')
  @HttpCode(200)
  @ApiOperation({ summary: 'Rotate the access token using the refresh cookie.' })
  refresh(@Req() req: Request) {
    const raw = req.cookies?.com0_refresh ?? (req.body as { refreshToken?: string })?.refreshToken;
    return this.auth.refresh(raw);
  }

  @Post('logout')
  @HttpCode(204)
  @UseGuards(AuthGuard('jwt'))
  @ApiOperation({ summary: 'Revoke the current refresh token.' })
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const raw = req.cookies?.com0_refresh;
    if (raw) await this.auth.revokeRefresh(raw);
    res.clearCookie('com0_refresh', { path: '/v1/auth' });
  }
}
