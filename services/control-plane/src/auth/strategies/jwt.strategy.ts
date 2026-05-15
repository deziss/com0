import { Injectable } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ConfigService } from '@nestjs/config';
import { ExtractJwt, Strategy } from 'passport-jwt';

interface JwtPayload {
  sub: string;
  email: string;
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy, 'jwt') {
  constructor(cfg: ConfigService) {
    super({
      jwtFromRequest: ExtractJwt.fromExtractors([
        ExtractJwt.fromAuthHeaderAsBearerToken(),
        // Fallback: cookie set by the dashboard for video/audio elements that
        // can't send Authorization headers (matches meet-admin pattern).
        (req) => (req?.cookies?.com0_access as string | undefined) ?? null,
      ]),
      secretOrKey: cfg.getOrThrow<string>('JWT_SECRET'),
      issuer: cfg.get<string>('JWT_ISSUER'),
      ignoreExpiration: false,
    });
  }

  validate(payload: JwtPayload) {
    return { id: payload.sub, email: payload.email };
  }
}
