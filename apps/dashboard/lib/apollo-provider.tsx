'use client';

import {
  ApolloClient,
  ApolloProvider as Provider,
  HttpLink,
  InMemoryCache,
  split,
} from '@apollo/client';
import { getMainDefinition } from '@apollo/client/utilities';
import { setContext } from '@apollo/client/link/context';
import { GraphQLWsLink } from '@apollo/client/link/subscriptions';
import { createClient } from 'graphql-ws';
import { useState } from 'react';

function makeClient() {
  const httpLink = new HttpLink({ uri: '/api/graphql', credentials: 'include' });

  const authLink = setContext((_, { headers }) => {
    const token = typeof window !== 'undefined' ? sessionStorage.getItem('com0_access') : null;
    return {
      headers: {
        ...headers,
        authorization: token ? `Bearer ${token}` : '',
      },
    };
  });

  const authHttpLink = authLink.concat(httpLink);

  const wsLink =
    typeof window === 'undefined'
      ? null
      : new GraphQLWsLink(
          createClient({
            url: (() => {
              const base = process.env.NEXT_PUBLIC_API_BASE_URL ?? '/api';
              const origin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3001';
              const resolved = base.startsWith('/') ? `${origin}${base}` : base;
              return resolved.replace(/^http/, 'ws') + '/graphql';
            })(),
            connectionParams: () => {
              const token = typeof window !== 'undefined' ? sessionStorage.getItem('com0_access') : null;
              return {
                Authorization: token ? `Bearer ${token}` : '',
              };
            },
          }),
        );

  const link = wsLink
    ? split(
        ({ query }) => {
          const def = getMainDefinition(query);
          return def.kind === 'OperationDefinition' && def.operation === 'subscription';
        },
        wsLink,
        authHttpLink,
      )
    : authHttpLink;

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
