import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { WebRtcSignalingService } from './webrtc-signaling.service.js';
import { WebRtcSignalingController } from './webrtc-signaling.controller.js';

@Module({
  imports: [
    // Re-export JwtModule so the controller can mint SFU JWTs signed with
    // the SFU shared secret (distinct from the main API JWT_SECRET).
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (cfg: ConfigService) => ({
        secret: cfg.get<string>('SFU_JWT_SECRET') ?? 'dev-sfu-secret',
        signOptions: { expiresIn: '1h' },
      }),
    }),
  ],
  controllers: [WebRtcSignalingController],
  providers: [WebRtcSignalingService],
  exports: [WebRtcSignalingService],
})
export class WebRtcSignalingModule {}
