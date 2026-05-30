import { Module } from '@nestjs/common';
import { WebRtcSignalingService } from './webrtc-signaling.service.js';
import { WebRtcSignalingController } from './webrtc-signaling.controller.js';

@Module({
  controllers: [WebRtcSignalingController],
  providers: [WebRtcSignalingService],
  exports: [WebRtcSignalingService],
})
export class WebRtcSignalingModule {}
