import { Module } from '@nestjs/common';
import { CentrifugoController } from './centrifugo.controller.js';

@Module({ controllers: [CentrifugoController] })
export class RealtimeModule {}
