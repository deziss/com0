// Per-message cost breakdown.
//
// Mirrors cost-log.service.ts `forMessage()` output 1-to-1 so the
// stacked-bar visualization can read the fields without further
// mapping. ``ratecardDriftMicros`` highlights the gap between the
// stored cost and the recomputed total (rate cards may have moved).

'use client';

import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api/client';

export interface MessageCostBreakdown {
  messageId: string;
  channel: string;
  provider: string | null;
  to: string | null;
  unitCount: number;
  unit: 'message' | 'segment' | 'minute';
  providerCostMicros: number;
  marginMicros: number;
  subtotalMicros: number;
  taxMicros: number;
  taxLabel: string;
  totalMicros: number;
  storedCostMicros: number | null;
  ratecardDriftMicros: number;
  finalisedAt: string | null;
  createdAt: string;
}

interface Scope {
  tenantId: string;
  projectId: string;
  messageId: string | undefined;
}

export function useMessageCost(scope: Scope) {
  return useQuery<MessageCostBreakdown>({
    queryKey: ['cost-log', scope.tenantId, scope.projectId, scope.messageId],
    enabled: Boolean(scope.tenantId && scope.projectId && scope.messageId),
    // Cost rows are immutable once finalised; cache aggressively so a
    // re-open of the drawer doesn't re-fetch.
    staleTime: 10 * 60_000,
    queryFn: () =>
      api<MessageCostBreakdown>({
        method: 'GET',
        path: `/v1/tenants/${scope.tenantId}/projects/${scope.projectId}/cost-log/messages/${scope.messageId}`,
      }),
  });
}
