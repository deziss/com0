import { Module } from '@nestjs/common';
import { EmailSenderAuthService } from './email-sender-auth.service.js';
import { EmailSenderAuthController } from './email-sender-auth.controller.js';

@Module({
  controllers: [EmailSenderAuthController],
  providers: [EmailSenderAuthService],
  exports: [EmailSenderAuthService],
})
export class EmailSenderAuthModule {}
