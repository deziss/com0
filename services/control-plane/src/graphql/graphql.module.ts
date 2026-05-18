import { Module } from '@nestjs/common';
import { GraphQLModule } from '@nestjs/graphql';
import { ApolloDriver, ApolloDriverConfig } from '@nestjs/apollo';
import { GraphQLError, GraphQLSchema } from 'graphql';
import { PubSub } from 'graphql-subscriptions';
import depthLimit from 'graphql-depth-limit';
import {
  fieldExtensionsEstimator,
  simpleEstimator,
  getComplexity,
} from 'graphql-query-complexity';

import { TenantResolver } from './tenant.resolver.js';
import { MessageResolver, PUB_SUB } from './message.resolver.js';
import { TemplateResolver } from './template.resolver.js';
import { ConversationResolver } from './conversation.resolver.js';
import { AgentResolver } from './agent.resolver.js';

const MAX_QUERY_COMPLEXITY = 1000;
const MAX_QUERY_DEPTH = 10;

/** Apollo server plugin that rejects queries exceeding {@link MAX_QUERY_COMPLEXITY}. */
function complexityPlugin(schema: GraphQLSchema) {
  return {
    requestDidStart: () => ({
      didResolveOperation({
        request,
        document,
      }: {
        request: { variables?: Record<string, unknown> };
        document: Parameters<typeof getComplexity>[0]['query'];
      }) {
        const complexity = getComplexity({
          schema,
          query: document,
          variables: request.variables,
          estimators: [
            fieldExtensionsEstimator(),
            simpleEstimator({ defaultComplexity: 1 }),
          ],
        });

        if (complexity > MAX_QUERY_COMPLEXITY) {
          throw new GraphQLError(
            `Query too complex: complexity ${complexity} exceeds the maximum allowed complexity of ${MAX_QUERY_COMPLEXITY}.`,
            { extensions: { code: 'QUERY_TOO_COMPLEX', complexity } },
          );
        }
      },
    }),
  };
}

@Module({
  imports: [
    GraphQLModule.forRoot<ApolloDriverConfig>({
      driver: ApolloDriver,
      autoSchemaFile: true,
      subscriptions: {
        'graphql-ws': true,
      },
      // Automatic Persisted Queries — cache hashed queries for 24 h.
      persistedQueries: {
        ttl: 86400,
      },
      // Depth limiting: reject queries deeper than MAX_QUERY_DEPTH.
      validationRules: [depthLimit(MAX_QUERY_DEPTH)],
      // Complexity limiting is applied via an Apollo plugin so we have
      // access to the resolved schema at runtime.
      plugins: [],
      buildSchemaOptions: {},
      // We wire the complexity plugin after the schema is built by using
      // the transformSchema hook available in the NestJS Apollo driver.
      transformSchema(schema: GraphQLSchema): GraphQLSchema {
        // Attach the complexity plugin into the driver config plugins array.
        // NestJS Apollo driver calls transformSchema synchronously and passes
        // the built schema; we close over it here.
        //
        // Note: Because NestJS does not expose a clean way to pass a
        // schema-dependent plugin via forRoot(), we attach the plugin by
        // mutating the already-registered plugins list that Apollo Server
        // will pick up before it starts.  The driver merges the `plugins`
        // array from the config with the list returned here.
        (this as { plugins?: unknown[] }).plugins ??= [];
        (this as { plugins: unknown[] }).plugins.push(complexityPlugin(schema));
        return schema;
      },
    }),
  ],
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
