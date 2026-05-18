// Centrifugo client-token hook.
//
// Fetches a short-lived JWT + WS URL from the control plane. Tokens
// expire in 10 minutes; a 9-minute stale time keeps the page connected
// without ever showing a "your subscription expired" toast in
// production. The hook deliberately doesn't open the WebSocket itself
// — the realtime SubscribeBoundary (in components/realtime/) holds
// the long-lived connection and reuses this token on reconnect.

'use client';

import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api/client';

export interface CentrifugoToken {
  token: string;
  url: string;
  expires_in: number;
}

export function useCentrifugoToken(tenantId: string) {
  return useQuery<CentrifugoToken>({
    queryKey: ['centrifugo', 'token', tenantId],
    enabled: Boolean(tenantId),
    queryFn: () =>
      api<CentrifugoToken>({
        method: 'GET',
        path: `/v1/tenants/${tenantId}/realtime/token`,
      }),
    staleTime: 9 * 60 * 1000,   // 9 minutes — token lives 10
    refetchInterval: 9 * 60 * 1000,
    refetchOnWindowFocus: false,
  });
}
