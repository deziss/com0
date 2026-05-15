'use client';

// Deliverability advisor widget — a graded score with the top three
// findings and a CTA into Channels / Webhooks. We render it on Overview
// because that's where new operators land first; the full advisor lives
// at /analytics for power users who want the full list.

import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, ChevronRight, ShieldCheck, ShieldAlert } from 'lucide-react';
import { api } from '@/lib/api/client';
import { cn } from '@/lib/utils';

interface Finding {
  id: string;
  severity: 'CRITICAL' | 'WARNING' | 'INFO';
  channel?: string;
  title: string;
  detail: string;
  nextStep?: { label: string; href: string };
}

interface AdvisorResponse {
  score: number;
  grade: 'A' | 'B' | 'C' | 'D' | 'F';
  findings: Finding[];
  summary: { critical: number; warnings: number; info: number };
}

const GRADE_TONE: Record<AdvisorResponse['grade'], { ring: string; fg: string }> = {
  A: { ring: 'ring-(--color-success)', fg: 'text-(--color-success)' },
  B: { ring: 'ring-(--color-success)', fg: 'text-(--color-success)' },
  C: { ring: 'ring-(--color-warning)', fg: 'text-(--color-warning)' },
  D: { ring: 'ring-(--color-warning)', fg: 'text-(--color-warning)' },
  F: { ring: 'ring-(--color-danger)', fg: 'text-(--color-danger)' },
};

const SEVERITY_TONE: Record<Finding['severity'], string> = {
  CRITICAL: 'bg-(--color-danger)/15 text-(--color-danger)',
  WARNING: 'bg-(--color-warning)/15',
  INFO: 'bg-(--color-bg-muted) text-(--color-fg-muted)',
};

export function DeliverabilityCard({
  tenantId,
  projectId,
  basePath,
}: {
  tenantId: string;
  projectId: string;
  basePath: string;
}) {
  const advisor = useQuery<AdvisorResponse>({
    queryKey: ['deliverability', tenantId, projectId],
    queryFn: () =>
      api<AdvisorResponse>({
        method: 'GET',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/analytics/deliverability-advisor`,
      }),
  });

  if (advisor.isLoading || !advisor.data) {
    return (
      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5">
        <p className="text-sm text-(--color-fg-muted)">Running deliverability checks…</p>
      </section>
    );
  }

  const { score, grade, findings, summary } = advisor.data;
  const gradeTone = GRADE_TONE[grade];
  const top = findings.slice(0, 3);

  return (
    <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5">
      <header className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div
            className={cn(
              'size-12 rounded-full grid place-items-center font-semibold ring-2',
              gradeTone.ring,
              gradeTone.fg,
            )}
            aria-label={`Score ${score}`}
          >
            {grade}
          </div>
          <div>
            <p className="text-sm font-semibold flex items-center gap-2">
              {summary.critical > 0 ? (
                <ShieldAlert className="size-4 text-(--color-danger)" />
              ) : (
                <ShieldCheck className="size-4 text-(--color-success)" />
              )}
              Deliverability score: {score}
            </p>
            <p className="text-xs text-(--color-fg-muted)">
              {summary.critical} critical · {summary.warnings} warning · {summary.info} info
            </p>
          </div>
        </div>
        <Link
          href={`${basePath}/analytics`}
          className="text-xs text-(--color-brand-600) hover:underline inline-flex items-center gap-0.5"
        >
          Full report
          <ChevronRight className="size-3" />
        </Link>
      </header>

      {top.length === 0 ? (
        <p className="text-sm text-(--color-fg-muted) mt-4">
          No findings — your project is shipped tight. We re-check every five minutes.
        </p>
      ) : (
        <ul className="mt-4 space-y-2">
          {top.map((f) => (
            <li
              key={f.id}
              className="rounded-lg border border-(--color-border) p-3 flex items-start gap-3"
            >
              <span
                className={cn(
                  'rounded-full px-2 py-0.5 text-[10px] font-medium uppercase tracking-wider mt-0.5 shrink-0',
                  SEVERITY_TONE[f.severity],
                )}
              >
                {f.severity}
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium">
                  {f.channel ? (
                    <span className="font-mono text-xs text-(--color-fg-muted) mr-2">
                      {f.channel}
                    </span>
                  ) : null}
                  {f.title}
                </p>
                <p className="text-xs text-(--color-fg-muted) mt-0.5">{f.detail}</p>
              </div>
              {f.nextStep ? (
                <Link
                  href={`${basePath}${f.nextStep.href}`}
                  className="text-xs text-(--color-brand-600) hover:underline shrink-0 mt-1"
                >
                  {f.nextStep.label} →
                </Link>
              ) : (
                <AlertTriangle className="size-4 text-(--color-fg-muted) shrink-0 mt-1" />
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
