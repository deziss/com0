// RCS send hook.
//
// RCS messages are scheduled via the same /v1/messages endpoint as every
// other channel — the channel discriminator routes the dispatch into the
// RCS dispatcher's queue. The shape of ``cards``/``suggestions`` matches
// the Go dispatcher's ``adapter.RCSMessage`` 1-to-1.

'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api/client';

export interface RCSSuggestion {
  text: string;
  kind: 'ACTION_REPLY' | 'ACTION_OPEN_URL' | 'ACTION_DIAL' | 'ACTION_LOCATION';
  payload: string;
}

export interface RCSCard {
  title: string;
  description: string;
  imageUrl?: string;
  suggestions?: RCSSuggestion[];
}

export interface SendRCSInput {
  tenantId: string;
  projectId: string;
  to: string;
  agentId?: string;
  text?: string;
  cards?: RCSCard[];
  suggestions?: RCSSuggestion[];
  // Per-tenant override of the SMS fallback when RCS is unavailable.
  fallbackChannel?: 'SMS' | 'NONE';
}

export interface SendResult {
  messageId: string;
  channel: 'RCS' | 'SMS';
  fellBackToSMS?: boolean;
}

function buildIdempotencyKey(input: SendRCSInput): string {
  // (to, body hash) keeps repeat clicks on "Send" idempotent for 24h
  // (matches the conversation service's IdempotencyTTL).
  const bodyHash = input.text
    ? input.text.length + ':' + input.text.slice(0, 32)
    : `cards:${input.cards?.length ?? 0}`;
  return `rcs:${input.to}:${bodyHash}`;
}

export function useSendRCS() {
  const qc = useQueryClient();
  return useMutation<SendResult, Error, SendRCSInput>({
    mutationFn: (input) =>
      api<SendResult>({
        method: 'POST',
        path: `/v1/tenants/${input.tenantId}/projects/${input.projectId}/messages`,
        body: {
          channel: 'RCS',
          to: input.to,
          agentId: input.agentId,
          text: input.text,
          cards: input.cards,
          suggestions: input.suggestions,
          fallbackChannel: input.fallbackChannel ?? 'SMS',
        },
        idempotencyKey: buildIdempotencyKey(input),
      }),
    onSuccess: (_data, variables) => {
      // Bump conversation + message log queries that may surface this send.
      qc.invalidateQueries({ queryKey: ['conversations', variables.tenantId, variables.projectId] });
      qc.invalidateQueries({ queryKey: ['messages', variables.projectId] });
    },
  });
}
