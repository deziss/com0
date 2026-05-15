import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

interface Props {
  label: string;
  value: string | number;
  hint?: string;
  trend?: 'up' | 'down' | 'flat';
  icon?: ReactNode;
}

export function MetricCard({ label, value, hint, trend, icon }: Props) {
  return (
    <div className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-4 flex flex-col gap-2">
      <div className="flex items-center justify-between">
        <p className="text-xs uppercase tracking-wider text-(--color-fg-muted)">{label}</p>
        {icon}
      </div>
      <p className="text-3xl font-semibold tabular-nums">{value}</p>
      {hint ? (
        <p
          className={cn(
            'text-xs text-(--color-fg-muted)',
            trend === 'up' && 'text-(--color-success)',
            trend === 'down' && 'text-(--color-danger)',
          )}
        >
          {hint}
        </p>
      ) : null}
    </div>
  );
}
