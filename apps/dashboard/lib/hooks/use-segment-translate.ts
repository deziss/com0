// NL→DSL segment translation hook.
//
// The dashboard's segment-builder lets an operator type "users who
// opened in the last 30 days and prefer SMS" — this hook POSTs to the
// control plane (which delegates to the AI plane) and returns the
// validated DSL clause + which path produced it. Heuristic-path
// responses come back immediately; LLM-path responses can take a few
// seconds, so the UI shows a spinner.

'use client';

import { useMutation } from '@tanstack/react-query';
import { api } from '@/lib/api/client';

export type Clause =
  | { all: Clause[] }
  | { any: Clause[] }
  | { not: Clause }
  | { attribute: { name: string; op: string; value: unknown } }
  | { consent: { channel: string; granted: boolean } }
  | { activity: { kind: string; channel?: string; within: { days: number } } }
  | { activity_negate: { kind: string; channel?: string; within: { days: number } } };

export interface TranslateResponse {
  dsl: Clause;
  source: 'heuristic' | 'llm';
}

export function useTranslateSegment(scope: { tenantId: string; projectId: string }) {
  return useMutation<TranslateResponse, Error, { phrase: string }>({
    mutationFn: ({ phrase }) =>
      api<TranslateResponse>({
        method: 'POST',
        path: `/v1/tenants/${scope.tenantId}/projects/${scope.projectId}/segments/translate`,
        body: { phrase, dslVersion: 1 },
      }),
  });
}
