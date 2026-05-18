// KoP (Kafka-on-Pulsar) admin hooks.
//
// Backed by services/control-plane/src/streaming/kop-admin.controller.ts.
// The dashboard's /streaming page lists topics + credentials, mints a
// new SASL/PLAIN credential (one-shot reveal), and surfaces backlog +
// subscriptions per topic.

'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api/client';

export interface KopTopic {
  pulsar_topic: string;
  kafka_topic: string;
  backlog_msgs: number;
  subscriptions: string[];
}

export interface KopCredentialCreated {
  id: string;
  username: string;
  password: string;             // one-shot
  sasl_mechanism: 'PLAIN';
  bootstrap_servers: string;
  created_at: string;
}

const topicKey = (tenantId: string) => ['kop', 'topics', tenantId];
const path = (tenantId: string) => `/v1/tenants/${tenantId}/streaming/kop`;

export function useKopTopics(tenantId: string) {
  return useQuery<KopTopic[]>({
    queryKey: topicKey(tenantId),
    enabled: Boolean(tenantId),
    queryFn: () => api<KopTopic[]>({ method: 'GET', path: `${path(tenantId)}/topics` }),
    // Backlog moves on its own; auto-poll every 15s while the page is open.
    refetchInterval: 15_000,
  });
}

export function useCreateKopCredential(tenantId: string) {
  const qc = useQueryClient();
  return useMutation<
    KopCredentialCreated, Error,
    { label: string; namespaces?: string[] }
  >({
    mutationFn: (body) =>
      api<KopCredentialCreated>({
        method: 'POST', path: `${path(tenantId)}/credentials`, body,
        // Per-label key — re-clicks within 24h dedup; a real "I need
        // another credential with the same label" call needs a different
        // label, which is the right UX anyway.
        idempotencyKey: `kop-cred:${body.label}`,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: topicKey(tenantId) }),
  });
}

export function useRevokeKopCredential(tenantId: string) {
  const qc = useQueryClient();
  return useMutation<void, Error, string>({
    mutationFn: (id) =>
      api<void>({ method: 'DELETE', path: `${path(tenantId)}/credentials/${id}` }),
    onSuccess: () => qc.invalidateQueries({ queryKey: topicKey(tenantId) }),
  });
}

export function useResetKopOffset(tenantId: string) {
  return useMutation<
    { pending: boolean; topic: string; subscription: string; target: string; offset: number | null },
    Error,
    { topic: string; subscription: string; target: 'earliest' | 'latest' | 'at'; offset?: number }
  >({
    mutationFn: (body) =>
      api({ method: 'POST', path: `${path(tenantId)}/reset-offset`, body }),
  });
}
