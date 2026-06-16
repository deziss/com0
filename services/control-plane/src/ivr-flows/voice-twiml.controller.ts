// Internal voice-TwiML endpoints, called by the Go inbound-receiver edge.
//
// The inbound-receiver proxies Twilio's webhook here so flow resolution +
// session state live next to the database. Same shared-bearer trust model as
// the inbound-observer callback (INBOUND_CALLBACK_TOKEN) — these routes sit at
// a different trust boundary than tenant-facing APIs.

import {
  Body,
  Controller,
  Header,
  Headers,
  HttpCode,
  Post,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsOptional, IsString } from 'class-validator';
import { IvrRuntimeService } from './ivr-runtime.service.js';

class VoiceStartDto {
  @IsString() to!: string;
  @IsOptional() @IsString() from?: string;
  @IsString() callSid!: string;
}

class VoiceGatherDto {
  @IsString() callSid!: string;
  @IsOptional() @IsString() digits?: string;
  @IsOptional() @IsString() speech?: string;
}

@ApiTags('voice-ivr-internal')
@Controller('internal/voice/twiml')
export class VoiceTwimlController {
  constructor(private readonly runtime: IvrRuntimeService) {}

  @Post('start')
  @HttpCode(200)
  @Header('Content-Type', 'application/xml')
  @ApiOperation({ summary: 'Resolve the IVR flow for an inbound call and return the opening TwiML.' })
  start(
    @Headers('authorization') auth: string | undefined,
    @Body() dto: VoiceStartDto,
  ): Promise<string> {
    assertVoiceAuth(auth);
    return this.runtime.start({ to: dto.to, from: dto.from, callSid: dto.callSid });
  }

  @Post('gather')
  @HttpCode(200)
  @Header('Content-Type', 'application/xml')
  @ApiOperation({ summary: 'Advance an IVR session on a Gather/Record callback and return the next TwiML.' })
  gather(
    @Headers('authorization') auth: string | undefined,
    @Body() dto: VoiceGatherDto,
  ): Promise<string> {
    assertVoiceAuth(auth);
    return this.runtime.gather({ callSid: dto.callSid, digits: dto.digits, speech: dto.speech });
  }
}

function assertVoiceAuth(auth: string | undefined): void {
  const expected = process.env.INBOUND_CALLBACK_TOKEN ?? 'dev-inbound-callback-token';
  if (!auth || auth !== `Bearer ${expected}`) {
    throw new UnauthorizedException('invalid voice callback token');
  }
}
