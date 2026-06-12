'use client';

import {
  ApolloClient,
  ApolloProvider as Provider,
  HttpLink,
  InMemoryCache,
  split,
  Observable,
  ApolloLink,
} from '@apollo/client';
import { getMainDefinition } from '@apollo/client/utilities';
import { setContext } from '@apollo/client/link/context';
import { onError } from '@apollo/client/link/error';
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

  const errorLink = onError(({ graphQLErrors, networkError, operation, forward }) => {
    if (graphQLErrors) {
      for (const err of graphQLErrors) {
        if (err.message === 'Unauthorized' || err.extensions?.code === 'UNAUTHENTICATED') {
          // Attempt refresh
          const { refreshAccessToken } = require('@/lib/auth');
          return new Observable((observer) => {
            refreshAccessToken()
              .then((newToken: string | null) => {
                if (!newToken) {
                  if (typeof window !== 'undefined') window.location.href = '/login';
                  observer.error(err);
                  return;
                }
                const oldHeaders = operation.getContext().headers;
                operation.setContext({
                  headers: {
                    ...oldHeaders,
                    authorization: `Bearer ${newToken}`,
                  },
                });
                forward(operation).subscribe({
                  next: observer.next.bind(observer),
                  error: observer.error.bind(observer),
                  complete: observer.complete.bind(observer),
                });
              })
              .catch((e: Error) => observer.error(e));
          });
        }
      }
    }
  });

  const authHttpLink = ApolloLink.from([errorLink, authLink, httpLink]);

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
