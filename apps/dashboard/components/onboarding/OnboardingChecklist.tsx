'use client';

// Onboarding checklist tile — drops onto the overview page until the
// tenant clears all required steps. After that we hide it from the
// default view; an operator can still re-open it from Settings.

import { useQuery } from '@tanstack/react-query';
import { Check, Circle, Sparkles } from 'lucide-react';
import { api } from '@/lib/api/client';
import { cn } from '@/lib/utils';
import Link from 'next/link';

interface ChecklistStep {
  id: string;
  title: string;
  description: string;
  required: boolean;
  done: boolean;
  evidence?: string;
  cta?: { label: string; href: string };
}

interface ChecklistState {
  steps: ChecklistStep[];
  completedRequiredCount: number;
  totalRequiredCount: number;
  fullyOnboarded: boolean;
}

export function OnboardingChecklist({ tenantId }: { tenantId: string }) {
  const checklist = useQuery<ChecklistState>({
    queryKey: ['onboarding', tenantId],
    queryFn: () =>
      api<ChecklistState>({
        method: 'GET',
        path: `/v1/tenants/${tenantId}/onboarding/checklist`,
      }),
    staleTime: 30_000,
  });

  if (!checklist.data || checklist.data.fullyOnboarded) return null;

  const data = checklist.data;
  const pct = Math.round((data.completedRequiredCount / data.totalRequiredCount) * 100);

  return (
    <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5">
      <header className="flex items-baseline justify-between mb-4">
        <div className="flex items-center gap-2">
          <Sparkles className="size-4 text-(--color-brand-600)" />
          <h2 className="text-base font-semibold">Get production-ready</h2>
        </div>
        <p className="text-xs text-(--color-fg-muted)">
          {data.completedRequiredCount} of {data.totalRequiredCount} required steps
        </p>
      </header>
      <div className="h-1.5 rounded-full bg-(--color-bg-muted) overflow-hidden mb-4">
        <div
          className="h-full bg-(--color-brand-600) transition-all"
          style={{ width: `${pct}%` }}
          aria-hidden
        />
      </div>
      <ul className="space-y-2">
        {data.steps.map((s) => (
          <li
            key={s.id}
            className={cn(
              'rounded-lg border p-3 flex items-start gap-3',
              s.done
                ? 'border-(--color-success)/30 bg-(--color-success)/5'
                : 'border-(--color-border)',
            )}
          >
            {s.done ? (
              <Check className="size-4 mt-0.5 text-(--color-success)" />
            ) : (
              <Circle className="size-4 mt-0.5 text-(--color-fg-muted)" />
            )}
            <div className="flex-1 min-w-0">
              <p className="text-sm font-medium flex items-center gap-2">
                {s.title}
                {!s.required ? (
                  <span className="text-[10px] uppercase tracking-wider text-(--color-fg-muted)">
                    optional
                  </span>
                ) : null}
              </p>
              <p className="text-xs text-(--color-fg-muted) mt-0.5">{s.description}</p>
              {s.evidence ? (
                <p className="text-[11px] text-(--color-success) mt-1">{s.evidence}</p>
              ) : null}
            </div>
            {!s.done && s.cta ? (
              <Link
                href={s.cta.href}
                className="text-xs text-(--color-brand-600) hover:underline whitespace-nowrap"
              >
                {s.cta.label} →
              </Link>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
