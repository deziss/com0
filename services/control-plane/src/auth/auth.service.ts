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

interface UserRow {
  id: string;
  email: string;
  full_name: string | null;
  password_hash: string | null;
  email_verified: boolean;
}

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly cfg: ConfigService,
  ) {}

  async signup(email: string, password: string, fullName?: string) {
    const [exists] = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM users WHERE lower(email) = lower($1)`,
      email,
    );
    if (exists) throw new UnauthorizedException('email already in use');
    const passwordHash = await argon2.hash(password, { type: argon2.argon2id });
    const [user] = await this.prisma.$queryRawUnsafe<UserRow[]>(
      `INSERT INTO users (email, full_name, password_hash)
       VALUES ($1, $2, $3)
       RETURNING id, email, full_name, password_hash, email_verified`,
      email.toLowerCase(),
      fullName ?? null,
      passwordHash,
    );
    return this.issueTokens(user.id, user.email, user.full_name);
  }

  async login(email: string, password: string) {
    const [user] = await this.prisma.$queryRawUnsafe<UserRow[]>(
      `SELECT id, email, full_name, password_hash, email_verified
       FROM users WHERE lower(email) = lower($1)`,
      email,
    );
    if (!user || !user.password_hash) throw new UnauthorizedException('invalid credentials');
    const ok = await argon2.verify(user.password_hash, password);
    if (!ok) throw new UnauthorizedException('invalid credentials');
    await this.prisma.$executeRawUnsafe(
      `UPDATE users SET last_login_at = now() WHERE id = $1::uuid`,
      user.id,
    );
    return this.issueTokens(user.id, user.email, user.full_name);
  }

  async refresh(rawToken: string) {
    const tokenHash = createHash('sha256').update(rawToken).digest('hex');
    const [row] = await this.prisma.$queryRawUnsafe<
      Array<{
        user_id: string;
        expires_at: Date;
        revoked_at: Date | null;
        email: string;
        full_name: string | null;
      }>
    >(
      `SELECT rt.user_id, rt.expires_at, rt.revoked_at, u.email, u.full_name
       FROM refresh_tokens rt
       JOIN users u ON u.id = rt.user_id
       WHERE rt.token_hash = $1`,
      tokenHash,
    );
    if (!row || row.revoked_at || row.expires_at < new Date()) {
      throw new UnauthorizedException('invalid refresh token');
    }
    return this.issueTokens(row.user_id, row.email, row.full_name);
  }

  async revokeRefresh(rawToken: string) {
    const tokenHash = createHash('sha256').update(rawToken).digest('hex');
    await this.prisma.$executeRawUnsafe(
      `UPDATE refresh_tokens SET revoked_at = now() WHERE token_hash = $1`,
      tokenHash,
    );
  }

  private async issueTokens(userId: string, email: string, fullName: string | null) {
    const accessToken = await this.jwt.signAsync({ sub: userId, email });
    const refreshRaw = randomBytes(48).toString('base64url');
    const refreshHash = createHash('sha256').update(refreshRaw).digest('hex');
    const ttl = Number(this.cfg.get<number>('JWT_REFRESH_TTL') ?? 2_592_000);
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO refresh_tokens (user_id, token_hash, expires_at)
       VALUES ($1::uuid, $2, $3)`,
      userId,
      refreshHash,
      new Date(Date.now() + ttl * 1000),
    );
    return {
      accessToken,
      refreshToken: refreshRaw,
      expiresIn: Number(this.cfg.get<number>('JWT_ACCESS_TTL') ?? 900),
      user: { id: userId, email, fullName },
    };
  }
}
