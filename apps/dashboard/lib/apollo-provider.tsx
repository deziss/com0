'use client';

import {
  ApolloClient,
  ApolloProvider as Provider,
  HttpLink,
  InMemoryCache,
  split,
} from '@apollo/client';
import { getMainDefinition } from '@apollo/client/utilities';
import { GraphQLWsLink } from '@apollo/client/link/subscriptions';
import { createClient } from 'graphql-ws';
import { useState } from 'react';

function makeClient() {
  const httpLink = new HttpLink({ uri: '/api/graphql', credentials: 'include' });

  const wsLink =
    typeof window === 'undefined'
      ? null
      : new GraphQLWsLink(
          createClient({
            url:
              (process.env.NEXT_PUBLIC_API_BASE_URL ?? 'ws://localhost:3000').replace(
                /^http/,
                'ws',
              ) + '/graphql',
            connectionParams: () => ({}),
          }),
        );

  const link = wsLink
    ? split(
        ({ query }) => {
          const def = getMainDefinition(query);
          return def.kind === 'OperationDefinition' && def.operation === 'subscription';
        },
        wsLink,
        httpLink,
      )
    : httpLink;

  return new ApolloClient({
    link,
    cache: new InMemoryCache(),
    defaultOptions: { watchQuery: { fetchPolicy: 'cache-and-network' } },
  });
}

export function ApolloProvider({ children }: { children: React.ReactNode }) {
  const [client] = useState(makeClient);
  return <Provider client={client}>{children}</Provider>;
}
