'use client';

import { use, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Check, FileText, Sparkles } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { api, Com0Error } from '@/lib/api/client';
import { cn } from '@/lib/utils';

interface Plan {
  id: string;
  slug: string;
  name: string;
  tier: 'FREE' | 'STARTER' | 'GROWTH' | 'BUSINESS' | 'ENTERPRISE' | 'CUSTOM';
  description: string | null;
  priceMicrosUsd: bigint | string | number;
  interval: 'MONTHLY' | 'YEARLY';
  featuresJson: Record<string, unknown>;
  includedQuotasJson: Record<string, number | string>;
}

interface Subscription {
  id: string;
  status: string;
  currentPeriodStart: string;
  currentPeriodEnd: string;
  plan: Plan;
}

interface UsageRow {
  metric: string;
  quantity: number;
  chargedUsd: number;
}

interface InvoiceRow {
  id: string;
  number: string;
  status: 'DRAFT' | 'OPEN' | 'PAID' | 'VOID' | 'UNCOLLECTIBLE';
  totalMicrosUsd: bigint | string | number;
  currency: string;
  periodStart: string;
  periodEnd: string;
  pdfUrl: string | null;
  paidAt: string | null;
  createdAt: string;
}

const METRIC_LABELS: Record<string, string> = {
  EMAIL_SENT: 'Emails sent',
  SMS_SENT: 'SMS sent',
  WHATSAPP_MESSAGE: 'WhatsApp messages',
  PUSH_SENT: 'Push notifications',
  VOICE_MINUTES_OUT: 'Voice minutes (out)',
  VOICE_MINUTES_IN: 'Voice minutes (in)',
  AI_AGENT_RUN: 'AI agent runs',
  AI_TOKENS_INPUT: 'AI tokens (input)',
  AI_TOKENS_OUTPUT: 'AI tokens (output)',
  WEBHOOK_DELIVERY: 'Webhook deliveries',
};

export default function BillingPage({
  params,
}: {
  params: Promise<{ tenant: string; project: string }>;
}) {
  const { tenant } = use(params);
  const tenantId = tenant;
  const qc = useQueryClient();
  const [period, setPeriod] = useState<'day' | 'month'>('month');

  const subscription = useQuery<Subscription | null>({
    queryKey: ['subscription', tenantId],
    queryFn: () =>
      api<Subscription | null>({
        method: 'GET',
        path: `/v1/tenants/${tenantId}/billing/subscription`,
      }),
  });

  const plans = useQuery<Plan[]>({
    queryKey: ['plans'],
    queryFn: () =>
      api<Plan[]>({ method: 'GET', path: `/v1/tenants/${tenantId}/billing/plans` }),
  });

  const usage = useQuery<UsageRow[]>({
    queryKey: ['usage', tenantId, period],
    queryFn: () =>
      api<UsageRow[]>({
        method: 'GET',
        path: `/v1/tenants/${tenantId}/billing/usage`,
        query: { window: period },
      }),
  });

  const invoices = useQuery<InvoiceRow[]>({
    queryKey: ['invoices', tenantId],
    queryFn: () =>
      api<InvoiceRow[]>({ method: 'GET', path: `/v1/tenants/${tenantId}/billing/invoices` }),
  });

  const subscribe = useMutation({
    mutationFn: (planSlug: string) =>
      api<{ subscription: Subscription; checkoutUrl: string | null }>({
        method: 'POST',
        path: `/v1/tenants/${tenantId}/billing/subscribe`,
        body: { planSlug },
      }),
    onSuccess: (out) => {
      if (out.checkoutUrl) {
        window.location.href = out.checkoutUrl;
        return;
      }
      toast.success(`Subscribed to ${out.subscription.plan.name}`);
      qc.invalidateQueries({ queryKey: ['subscription', tenantId] });
    },
    onError: (err) => toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-semibold">Billing</h1>
        <p className="text-sm text-(--color-fg-muted)">
          Plan, usage rollups, and invoices for the whole tenant.
        </p>
      </header>

      {subscription.data ? (
        <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5">
          <div className="flex items-start justify-between gap-4">
            <div>
              <p className="text-xs uppercase tracking-wider text-(--color-fg-muted)">Current plan</p>
              <p className="text-2xl font-semibold mt-0.5">{subscription.data.plan.name}</p>
              <p className="text-sm text-(--color-fg-muted) mt-1">
                {subscription.data.status} ·{' '}
                {priceLabel(subscription.data.plan.priceMicrosUsd, subscription.data.plan.interval)}
              </p>
              <p className="text-xs text-(--color-fg-muted) mt-2">
                Period: {new Date(subscription.data.currentPeriodStart).toLocaleDateString()} →{' '}
                {new Date(subscription.data.currentPeriodEnd).toLocaleDateString()}
              </p>
            </div>
          </div>
        </section>
      ) : (
        <section className="rounded-xl border border-dashed border-(--color-border) p-8 text-center">
          <Sparkles className="size-6 mx-auto text-(--color-fg-muted)" />
          <p className="mt-2 text-sm font-medium">No active plan</p>
          <p className="text-xs text-(--color-fg-muted)">Pick a plan below to start sending in production.</p>
        </section>
      )}

      <section>
        <h2 className="text-base font-semibold mb-3">Plans</h2>
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          {(plans.data ?? []).map((p) => {
            const current = subscription.data?.plan.id === p.id;
            return (
              <article
                key={p.id}
                className={cn(
                  'rounded-xl border p-4 flex flex-col gap-3',
                  current
                    ? 'border-(--color-brand-600) bg-(--color-brand-600)/5'
                    : 'border-(--color-border) bg-(--color-bg-elevated)',
                )}
              >
                <div>
                  <p className="text-xs uppercase tracking-wider text-(--color-fg-muted)">{p.tier}</p>
                  <p className="text-lg font-semibold">{p.name}</p>
                  <p className="text-2xl font-semibold mt-1">
                    {priceLabel(p.priceMicrosUsd, p.interval)}
                  </p>
                </div>
                {p.description ? <p className="text-xs text-(--color-fg-muted)">{p.description}</p> : null}
                {p.includedQuotasJson ? (
                  <ul className="text-xs space-y-1">
                    {Object.entries(p.includedQuotasJson)
                      .slice(0, 6)
                      .map(([k, v]) => (
                        <li key={k} className="flex items-center gap-1.5">
                          <Check className="size-3 text-(--color-success)" />
                          <span className="text-(--color-fg-muted)">
                            {humanQuotaKey(k)}: <span className="text-(--color-fg)">{v}</span>
                          </span>
                        </li>
                      ))}
                  </ul>
                ) : null}
                <Button
                  className="mt-auto"
                  variant={current ? 'outline' : 'default'}
                  disabled={current || subscribe.isPending}
                  onClick={() => subscribe.mutate(p.slug)}
                >
                  {current ? 'Current plan' : subscribe.isPending ? 'Working…' : 'Switch'}
                </Button>
              </article>
            );
          })}
        </div>
      </section>

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated)">
        <header className="px-5 py-4 border-b border-(--color-border) flex items-center justify-between">
          <div>
            <h2 className="text-base font-semibold">Usage</h2>
            <p className="text-xs text-(--color-fg-muted)">
              Aggregated across all projects in this tenant.
            </p>
          </div>
          <div className="flex gap-1">
            {(['day', 'month'] as const).map((p) => (
              <button
                type="button"
                key={p}
                onClick={() => setPeriod(p)}
                className={cn(
                  'rounded-full px-3 py-1 text-xs font-medium border',
                  period === p
                    ? 'border-(--color-brand-600) bg-(--color-brand-600) text-white'
                    : 'border-(--color-border) hover:bg-(--color-bg-muted)',
                )}
              >
                Last 30{p === 'day' ? ' hours' : ' days'}
              </button>
            ))}
          </div>
        </header>
        <table className="w-full text-sm">
          <thead className="text-xs uppercase tracking-wider text-(--color-fg-muted)">
            <tr>
              <th className="px-5 py-2 text-left">Metric</th>
              <th className="px-5 py-2 text-right">Quantity</th>
              <th className="px-5 py-2 text-right">Charged</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-(--color-border)">
            {usage.isLoading ? (
              <tr><td colSpan={3} className="px-5 py-4 text-(--color-fg-muted)">Loading…</td></tr>
            ) : (usage.data ?? []).length === 0 ? (
              <tr>
                <td colSpan={3} className="px-5 py-4 text-(--color-fg-muted)">
                  No usage yet for this window.
                </td>
              </tr>
            ) : (
              usage.data!.map((u) => (
                <tr key={u.metric}>
                  <td className="px-5 py-2">{METRIC_LABELS[u.metric] ?? u.metric}</td>
                  <td className="px-5 py-2 text-right tabular-nums">{u.quantity.toLocaleString()}</td>
                  <td className="px-5 py-2 text-right tabular-nums">${u.chargedUsd.toFixed(2)}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </section>

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated)">
        <header className="px-5 py-4 border-b border-(--color-border)">
          <h2 className="text-base font-semibold">Invoices</h2>
        </header>
        {invoices.isLoading ? (
          <p className="px-5 py-4 text-sm text-(--color-fg-muted)">Loading…</p>
        ) : (invoices.data ?? []).length === 0 ? (
          <p className="px-5 py-4 text-sm text-(--color-fg-muted)">No invoices yet.</p>
        ) : (
          <div className="divide-y divide-(--color-border)">
            {invoices.data!.map((i) => (
              <div key={i.id} className="px-5 py-3 flex items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                  <FileText className="size-4 text-(--color-fg-muted)" />
                  <div>
                    <p className="text-sm font-medium">{i.number}</p>
                    <p className="text-xs text-(--color-fg-muted)">
                      {new Date(i.periodStart).toLocaleDateString()} —{' '}
                      {new Date(i.periodEnd).toLocaleDateString()}
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-3">
                  <span className="text-sm tabular-nums">
                    {(Number(i.totalMicrosUsd) / 1_000_000).toLocaleString(undefined, {
                      style: 'currency',
                      currency: i.currency,
                    })}
                  </span>
                  <span
                    className={cn(
                      'rounded-full px-2 py-0.5 text-[11px] font-medium',
                      i.status === 'PAID'
                        ? 'bg-(--color-success)/15 text-(--color-success)'
                        : i.status === 'OPEN'
                          ? 'bg-(--color-warning)/15'
                          : 'bg-(--color-bg-muted)',
                    )}
                  >
                    {i.status}
                  </span>
                  {i.pdfUrl ? (
                    <Button asChild variant="outline" size="sm">
                      <a href={i.pdfUrl} target="_blank" rel="noreferrer">PDF</a>
                    </Button>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

function priceLabel(priceMicros: bigint | string | number, interval: 'MONTHLY' | 'YEARLY'): string {
  const n = Number(priceMicros) / 1_000_000;
  if (n === 0) return 'Free';
  return `$${n.toFixed(2)}/${interval === 'YEARLY' ? 'yr' : 'mo'}`;
}

function humanQuotaKey(k: string): string {
  return k.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase()).trim();
}
