import { Module } from '@nestjs/common';
import { PubSub } from 'graphql-subscriptions';
import { TenantResolver } from './tenant.resolver.js';
import { MessageResolver, PUB_SUB } from './message.resolver.js';
import { TemplateResolver } from './template.resolver.js';
import { ConversationResolver } from './conversation.resolver.js';
import { AgentResolver } from './agent.resolver.js';

@Module({
  providers: [
    TenantResolver,
    MessageResolver,
    TemplateResolver,
    ConversationResolver,
    AgentResolver,
    { provide: PUB_SUB, useValue: new PubSub() },
  ],
  exports: [PUB_SUB],
})
export class Com0GraphQLModule {}
