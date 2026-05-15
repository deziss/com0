import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { Strategy } from 'passport-custom';
import type { Request } from 'express';
import { ApiKeyService } from '../api-key.service.js';

@Injectable()
export class ApiKeyStrategy extends PassportStrategy(Strategy, 'apikey') {
  constructor(private readonly apiKeys: ApiKeyService) {
    super();
  }

  async validate(req: Request) {
    const header = req.headers.authorization ?? '';
    const raw = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : header;
    if (!raw || !raw.startsWith('com0_')) throw new UnauthorizedException('missing api key');
    const result = await this.apiKeys.verify(raw, req.ip);
    if (!result) throw new UnauthorizedException('invalid api key');
    return result;
  }
}
