// Billing hooks — plan + usage + invoices + dunning state.
//
// Provider-agnostic: the control-plane decides Stripe vs Razorpay
// based on tenant region; the dashboard just renders the result.

'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api/client';

export interface PlanSummary {
  tier: 'free' | 'starter' | 'growth' | 'business' | 'enterprise';
  status: 'active' | 'past_due' | 'canceled' | 'unpaid';
  provider: 'stripe' | 'razorpay';
  current_period_end: string;
  cancel_at_period_end: boolean;
}

export interface UsageSnapshot {
  metric: string;
  quantity: number;
  cost_micros: number;
  currency: string;
  period_start: string;
  period_end: string;
}

export interface InvoiceRow {
  id: string;
  number: string;
  amount_micros: number;
  currency: string;
  status: 'draft' | 'open' | 'paid' | 'void' | 'uncollectible';
  pdf_url: string | null;
  hosted_url: string | null;
  due_at: string;
}

export type DunningStage = 'pending' | 'soft' | 'firm' | 'final' | 'suspended' | 'recovered';
export interface DunningRow {
  invoice_id: string;
  stage: DunningStage;
  attempt: number;
  amount_micros: number;
  currency: string;
  next_attempt_at: string;
  reason: string | null;
}

const k = {
  plan: (t: string) => ['billing', 'plan', t],
  usage: (t: string) => ['billing', 'usage', t],
  invoices: (t: string) => ['billing', 'invoices', t],
  dunning: (t: string) => ['billing', 'dunning', t],
};
const base = (tenantId: string) => `/v1/tenants/${tenantId}/billing`;

export function usePlan(tenantId: string) {
  return useQuery<PlanSummary>({
    queryKey: k.plan(tenantId),
    enabled: Boolean(tenantId),
    queryFn: () => api<PlanSummary>({ method: 'GET', path: `${base(tenantId)}/plan` }),
  });
}

export function useUsage(tenantId: string) {
  return useQuery<UsageSnapshot[]>({
    queryKey: k.usage(tenantId),
    enabled: Boolean(tenantId),
    queryFn: () => api<UsageSnapshot[]>({ method: 'GET', path: `${base(tenantId)}/usage` }),
    refetchInterval: 60_000,
  });
}

export function useInvoices(tenantId: string) {
  return useQuery<InvoiceRow[]>({
    queryKey: k.invoices(tenantId),
    enabled: Boolean(tenantId),
    queryFn: () => api<InvoiceRow[]>({ method: 'GET', path: `${base(tenantId)}/invoices` }),
  });
}

export function useDunning(tenantId: string) {
  return useQuery<DunningRow[]>({
    queryKey: k.dunning(tenantId),
    enabled: Boolean(tenantId),
    queryFn: () => api<DunningRow[]>({ method: 'GET', path: `${base(tenantId)}/dunning` }),
    // Surfaced as a banner — refresh every 30s so a recovery in
    // another tab reflects without a manual refresh.
    refetchInterval: 30_000,
  });
}

export function useUpgradePlan(tenantId: string) {
  const qc = useQueryClient();
  return useMutation<{ hosted_url: string }, Error, { tier: PlanSummary['tier'] }>({
    mutationFn: ({ tier }) =>
      api({
        method: 'POST', path: `${base(tenantId)}/upgrade`, body: { tier },
        idempotencyKey: `upgrade:${tenantId}:${tier}`,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: k.plan(tenantId) }),
  });
}
