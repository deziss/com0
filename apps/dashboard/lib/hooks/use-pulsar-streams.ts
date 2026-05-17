// Hooks for the Pulsar event-stream surface.
//
// The plan §5.1 ships a customer-facing streaming product. Three things
// the dashboard needs to expose:
//
//   1. List configured stream tokens (consume credentials).
//   2. Issue a fresh token (scoped to one stream and one consumer).
//   3. Show the geo-replication state for the tenant's namespace.

'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api/client';

export interface StreamToken {
  id: string;
  stream: 'messages.v1' | 'conversations.v1' | 'audit.v1';
  // Subscription name (Pulsar) = consumer group (Kafka via KoP).
  subscription: string;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
}

export interface StreamReplicationStatus {
  tenant: string;
  namespace: string;
  clusters: string[];   // ["us-east-1", "eu-west-1", "ap-south-1"]
  homeCluster: string;
  replicationBacklogBytes: Record<string, number>; // per-cluster
}

interface Scope {
  tenantId: string;
}

const basePath = (scope: Scope) => `/v1/tenants/${scope.tenantId}/streams`;

export function useStreamTokens(scope: Scope) {
  return useQuery<StreamToken[]>({
    queryKey: ['stream-tokens', scope.tenantId],
    enabled: Boolean(scope.tenantId),
    queryFn: () => api<StreamToken[]>({ method: 'GET', path: `${basePath(scope)}/tokens` }),
  });
}

export interface IssueStreamTokenInput {
  stream: StreamToken['stream'];
  subscription: string;
  ttlDays?: number;
}

export interface IssuedStreamToken extends StreamToken {
  // The plaintext token is returned exactly once. The dashboard must
  // display it then never store it (matches Stripe API key flow).
  token: string;
  // Kafka client compatibility — same token works against the KoP bridge.
  kafkaBootstrap: string;
  pulsarServiceUrl: string;
}

export function useIssueStreamToken(scope: Scope) {
  const qc = useQueryClient();
  return useMutation<IssuedStreamToken, Error, IssueStreamTokenInput>({
    mutationFn: (input) =>
      api<IssuedStreamToken>({
        method: 'POST',
        path: `${basePath(scope)}/tokens`,
        body: input,
        idempotencyKey: `stream-token:${input.stream}:${input.subscription}`,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['stream-tokens', scope.tenantId] }),
  });
}

export function useRevokeStreamToken(scope: Scope) {
  const qc = useQueryClient();
  return useMutation<void, Error, { id: string }>({
    mutationFn: ({ id }) =>
      api<void>({
        method: 'DELETE',
        path: `${basePath(scope)}/tokens/${id}`,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['stream-tokens', scope.tenantId] }),
  });
}

export function useStreamReplication(scope: Scope) {
  return useQuery<StreamReplicationStatus>({
    queryKey: ['stream-replication', scope.tenantId],
    enabled: Boolean(scope.tenantId),
    // Replication state moves slowly; 30s cache is fine for the
    // dashboard's at-a-glance health card.
    staleTime: 30_000,
    queryFn: () => api<StreamReplicationStatus>({ method: 'GET', path: `${basePath(scope)}/replication` }),
  });
}
