import { Module } from '@nestjs/common';
import { LlmCredentialsController } from './llm-credentials.controller.js';

@Module({ controllers: [LlmCredentialsController] })
export class LlmCredentialsModule {}
