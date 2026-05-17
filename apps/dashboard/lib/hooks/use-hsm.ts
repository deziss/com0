// WhatsApp HSM approval polling.
//
// Submit → Meta queues review → poll until APPROVED/REJECTED. The
// backend controller already exposes /whatsapp/status as a GET that
// returns whatever state the last poll observed; we re-invoke it on
// demand from the dashboard's "Re-check now" button.

'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api/client';

export type HSMStatus =
  | 'DRAFT'
  | 'PENDING_APPROVAL'
  | 'APPROVED'
  | 'REJECTED'
  | 'ARCHIVED';

export interface HSMState {
  status: HSMStatus;
  metaTemplateId: string | null;
  metaStatus?: string;            // raw Meta state (PENDING/IN_APPEAL/PAUSED/…)
  rejectedReason?: string;
  lastPolledAt?: string | null;
}

interface Scope {
  tenantId: string;
  projectId: string;
  templateId: string;
}

const path = (s: Scope) =>
  `/v1/tenants/${s.tenantId}/projects/${s.projectId}/templates/${s.templateId}/whatsapp/status`;

export function useHSMStatus(scope: Scope, opts?: { refetchInterval?: number }) {
  return useQuery<HSMState>({
    queryKey: ['hsm-status', scope.templateId],
    enabled: Boolean(scope.tenantId && scope.projectId && scope.templateId),
    // Default 30s background poll; the panel turns this off once the
    // template hits a terminal state.
    refetchInterval: opts?.refetchInterval,
    staleTime: 10_000,
    queryFn: () => api<HSMState>({ method: 'GET', path: path(scope) }),
  });
}

export function useRecheckHSM(scope: Scope) {
  const qc = useQueryClient();
  return useMutation<HSMState, Error, void>({
    mutationFn: () => api<HSMState>({ method: 'GET', path: path(scope) }),
    onSuccess: (next) => qc.setQueryData(['hsm-status', scope.templateId], next),
  });
}

export function useSubmitHSM(scope: Scope) {
  const qc = useQueryClient();
  return useMutation<HSMState, Error, void>({
    mutationFn: () =>
      api<HSMState>({
        method: 'POST',
        path: `/v1/tenants/${scope.tenantId}/projects/${scope.projectId}/templates/${scope.templateId}/whatsapp/submit`,
        body: {},
        idempotencyKey: `hsm-submit:${scope.templateId}`,
      }),
    onSuccess: (next) => qc.setQueryData(['hsm-status', scope.templateId], next),
  });
}
