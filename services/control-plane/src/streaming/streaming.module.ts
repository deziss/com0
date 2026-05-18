import { Module } from '@nestjs/common';
import { KopAdminController } from './kop-admin.controller.js';

@Module({ controllers: [KopAdminController] })
export class StreamingModule {}
