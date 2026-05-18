// BYOK LLM credentials — list, create (one-shot reveal), update, delete.
//
// Backed by services/control-plane/src/llm-credentials/llm-credentials.controller.ts.
// The dashboard surface lives at /tenants/[tenant]/settings/byok and uses
// these hooks; the secret in ``createMutation`` is shown exactly once and
// then thrown away by the caller.

'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api/client';

export type LlmProvider = 'anthropic' | 'openai' | 'google' | 'mistral' | 'azure';

export interface LlmCredentialSummary {
  id: string;
  provider: LlmProvider;
  label: string;
  key_fingerprint: string;
  key_last4: string;
  endpoint: string | null;
  enabled: boolean;
  created_at: string;
  rotated_at: string | null;
  last_used_at: string | null;
}

export interface LlmCredentialCreated extends LlmCredentialSummary {
  /** Cleartext API key — server reveals it ONCE on POST. Discard immediately after display. */
  password?: string;
}

export interface CreateLlmCredentialInput {
  provider: LlmProvider;
  label: string;
  secret: string;
  endpoint?: string;
}

export interface UpdateLlmCredentialInput {
  label?: string;
  enabled?: boolean;
}

const key = (tenantId: string) => ['llm-credentials', tenantId];
const path = (tenantId: string) => `/v1/tenants/${tenantId}/llm-credentials`;

export function useLlmCredentials(tenantId: string) {
  return useQuery<LlmCredentialSummary[]>({
    queryKey: key(tenantId),
    enabled: Boolean(tenantId),
    queryFn: () => api<LlmCredentialSummary[]>({ method: 'GET', path: path(tenantId) }),
  });
}

export function useCreateLlmCredential(tenantId: string) {
  const qc = useQueryClient();
  return useMutation<LlmCredentialCreated, Error, CreateLlmCredentialInput>({
    mutationFn: (body) =>
      api<LlmCredentialCreated>({
        method: 'POST', path: path(tenantId), body,
        // Idempotency key derived from the secret fingerprint so a double-click
        // doesn't create two rows. The server fingerprint is server-side
        // but the secret is in our hand; sha256 the first 32 chars is enough.
        idempotencyKey: `llm-cred:${cheapFingerprint(body.secret)}`,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: key(tenantId) }),
  });
}

export function useUpdateLlmCredential(tenantId: string) {
  const qc = useQueryClient();
  return useMutation<LlmCredentialSummary, Error, { id: string; patch: UpdateLlmCredentialInput }>({
    mutationFn: ({ id, patch }) =>
      api<LlmCredentialSummary>({
        method: 'PATCH', path: `${path(tenantId)}/${id}`, body: patch,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: key(tenantId) }),
  });
}

export function useDeleteLlmCredential(tenantId: string) {
  const qc = useQueryClient();
  return useMutation<void, Error, string>({
    mutationFn: (id) =>
      api<void>({ method: 'DELETE', path: `${path(tenantId)}/${id}` }),
    onSuccess: () => qc.invalidateQueries({ queryKey: key(tenantId) }),
  });
}

// Lightweight non-crypto fingerprint — only used for idempotency
// dedup of the same user clicking Save twice in a row. The server
// computes its own crypto-strength fingerprint independently.
function cheapFingerprint(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length && i < 64; i++) h = ((h << 5) + h) ^ s.charCodeAt(i);
  return (h >>> 0).toString(36);
}
