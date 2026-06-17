import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { ConfigService } from '@nestjs/config';
import { AuthService } from './auth.service.js';
import { AuthController } from './auth.controller.js';
import { JwtStrategy } from './strategies/jwt.strategy.js';
import { ApiKeyStrategy } from './strategies/api-key.strategy.js';
import { ApiKeyService } from './api-key.service.js';
import { ApiKeyController } from './api-key.controller.js';
import { SsoController } from './sso/sso.controller.js';
import { SamlController } from './sso/saml.controller.js';

@Module({
  imports: [
    PassportModule.register({ defaultStrategy: 'jwt', session: false }),
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (cfg: ConfigService) => ({
        secret: cfg.getOrThrow<string>('JWT_SECRET'),
        signOptions: {
          issuer: cfg.get<string>('JWT_ISSUER'),
          expiresIn: Number(cfg.get<number>('JWT_ACCESS_TTL') ?? 900),
        },
      }),
    }),
  ],
  controllers: [AuthController, ApiKeyController, SsoController, SamlController],
  providers: [AuthService, ApiKeyService, JwtStrategy, ApiKeyStrategy],
  exports: [AuthService, ApiKeyService],
})
export class AuthModule {}
