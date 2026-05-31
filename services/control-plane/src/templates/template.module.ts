import { Module } from '@nestjs/common';
import { TemplateRenderer } from './template.renderer.js';
import { TemplateService } from './template.service.js';
import { TemplateController } from './template.controller.js';
import { WhatsAppHSMService } from './whatsapp/hsm.service.js';
import { WhatsAppFlowsService } from './whatsapp/flows.service.js';
import { WhatsAppFlowsController } from './whatsapp/flows.controller.js';
import { ExperimentService } from './ab/experiment.service.js';
import { ExperimentController } from './ab/experiment.controller.js';
import { TemplateVariablesService } from './variables.service.js';
import { TemplateVariablesController } from './variables.controller.js';
import { TemplateTranslationService } from './translation.service.js';
import { TemplateTranslationController } from './translation.controller.js';
import { ResourceVersioningModule } from '../resource-versioning/snapshots.module.js';
import { MultilangTemplatesModule } from '../multilang-templates/multilang-templates.module.js';

@Module({
  imports: [ResourceVersioningModule, MultilangTemplatesModule],
  controllers: [
    TemplateController,
    ExperimentController,
    WhatsAppFlowsController,
    TemplateVariablesController,
    TemplateTranslationController,
  ],
  providers: [
    TemplateRenderer,
    TemplateService,
    WhatsAppHSMService,
    WhatsAppFlowsService,
    ExperimentService,
    TemplateVariablesService,
    TemplateTranslationService,
  ],
  exports: [
    TemplateService,
    TemplateRenderer,
    WhatsAppHSMService,
    WhatsAppFlowsService,
    ExperimentService,
    TemplateVariablesService,
    TemplateTranslationService,
  ],
})
export class TemplateModule {}
