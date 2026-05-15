import { Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as argon2 from 'argon2';
import { randomBytes, createHash } from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export interface AuthenticatedUser {
  id: string;
  email: string;
  fullName: string | null;
}

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly cfg: ConfigService,
  ) {}

  async signup(email: string, password: string, fullName?: string) {
    const exists = await this.prisma.user.findUnique({ where: { email } });
    if (exists) throw new UnauthorizedException('email already in use');
    const passwordHash = await argon2.hash(password, { type: argon2.argon2id });
    const user = await this.prisma.user.create({
      data: { email, passwordHash, fullName },
    });
    return this.issueTokens(user.id, user.email, user.fullName);
  }

  async login(email: string, password: string) {
    const user = await this.prisma.user.findUnique({ where: { email } });
    if (!user || !user.passwordHash) throw new UnauthorizedException('invalid credentials');
    const ok = await argon2.verify(user.passwordHash, password);
    if (!ok) throw new UnauthorizedException('invalid credentials');
    await this.prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date() },
    });
    return this.issueTokens(user.id, user.email, user.fullName);
  }

  async refresh(rawToken: string) {
    const tokenHash = createHash('sha256').update(rawToken).digest('hex');
    const record = await this.prisma.refreshToken.findUnique({
      where: { tokenHash },
      include: { user: true },
    });
    if (!record || record.revokedAt || record.expiresAt < new Date()) {
      throw new UnauthorizedException('invalid refresh token');
    }
    return this.issueTokens(record.user.id, record.user.email, record.user.fullName);
  }

  async revokeRefresh(rawToken: string) {
    const tokenHash = createHash('sha256').update(rawToken).digest('hex');
    await this.prisma.refreshToken.update({
      where: { tokenHash },
      data: { revokedAt: new Date() },
    });
  }

  private async issueTokens(userId: string, email: string, fullName: string | null) {
    const accessToken = await this.jwt.signAsync({ sub: userId, email });
    const refreshRaw = randomBytes(48).toString('base64url');
    const refreshHash = createHash('sha256').update(refreshRaw).digest('hex');
    const ttl = Number(this.cfg.get<number>('JWT_REFRESH_TTL') ?? 2_592_000);
    await this.prisma.refreshToken.create({
      data: {
        userId,
        tokenHash: refreshHash,
        expiresAt: new Date(Date.now() + ttl * 1000),
      },
    });
    return {
      accessToken,
      refreshToken: refreshRaw,
      expiresIn: Number(this.cfg.get<number>('JWT_ACCESS_TTL') ?? 900),
      user: { id: userId, email, fullName },
    };
  }
}
