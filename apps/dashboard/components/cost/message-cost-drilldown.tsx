'use client';

// Per-message cost drill-in.
//
// Operator enters a message id; we hit the cost-log service and render
// a stacked-bar breakdown (provider cost / margin / tax) with the
// ratecard drift highlighted separately in amber when it exceeds 1%.

import { useState } from 'react';
import { AlertTriangle, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input, Label } from '@/components/ui/input';
import { MessageCostBreakdown, useMessageCost } from '@/lib/hooks/use-cost-log';
import { cn } from '@/lib/utils';

interface Props {
  tenantId: string;
  projectId: string;
  className?: string;
}

export function MessageCostDrilldown({ tenantId, projectId, className }: Props) {
  const [draft, setDraft] = useState('');
  const [messageId, setMessageId] = useState<string | undefined>(undefined);
  const { data, isLoading, isError, error } = useMessageCost({ tenantId, projectId, messageId });

  return (
    <section
      className={cn(
        'rounded-lg border border-(--color-border) bg-(--color-bg-elevated) p-4 space-y-4',
        className,
      )}
    >
      <header>
        <h3 className="text-sm font-semibold">Per-message cost drill-in</h3>
        <p className="text-xs text-(--color-fg-muted)">
          Reconstructs the bill for a specific send. If the rate card has moved since the message
          fired, the drift is surfaced in amber.
        </p>
      </header>

      <form
        className="flex items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (draft.trim()) setMessageId(draft.trim());
        }}
      >
        <div className="flex-1 space-y-1">
          <Label htmlFor="msg-id">Message ID</Label>
          <Input
            id="msg-id"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="msg_…"
            spellCheck={false}
          />
        </div>
        <Button type="submit" disabled={!draft.trim()}>
          <Search className="mr-1 size-4" aria-hidden /> Look up
        </Button>
      </form>

      {messageId && isLoading ? (
        <p className="text-sm text-(--color-fg-muted)">Loading…</p>
      ) : null}

      {isError ? (
        <p className="text-sm text-destructive">{(error as Error).message}</p>
      ) : null}

      {data ? <Breakdown data={data} /> : null}
    </section>
  );
}

function Breakdown({ data }: { data: MessageCostBreakdown }) {
  const provider = Math.max(0, data.providerCostMicros);
  const margin = Math.max(0, data.marginMicros);
  const tax = Math.max(0, data.taxMicros);
  const total = Math.max(1, provider + margin + tax);

  const driftPct =
    data.storedCostMicros && data.storedCostMicros > 0
      ? Math.abs(data.ratecardDriftMicros) / data.storedCostMicros
      : 0;
  const driftSignificant = driftPct > 0.01;

  return (
    <div className="space-y-4">
      <dl className="grid grid-cols-2 gap-x-6 gap-y-1.5 text-xs sm:grid-cols-4">
        <Field label="Channel" value={data.channel} mono />
        <Field label="Provider" value={data.provider ?? '—'} mono />
        <Field label="To" value={data.to ?? '—'} mono />
        <Field label="Units" value={`${data.unitCount} ${data.unit}`} mono />
      </dl>

      {/* Stacked bar */}
      <div role="img" aria-label="Cost composition" className="space-y-1">
        <div className="flex h-7 w-full overflow-hidden rounded-md border border-(--color-border) bg-(--color-bg)">
          <Bar pct={(provider / total) * 100} tone="bg-sky-500/80" label="Provider" />
          <Bar pct={(margin / total) * 100} tone="bg-violet-500/80" label="Margin" />
          <Bar pct={(tax / total) * 100} tone="bg-emerald-500/80" label={data.taxLabel || 'Tax'} />
        </div>
        <Legend
          items={[
            { tone: 'bg-sky-500/80', label: 'Provider', value: micros(provider) },
            { tone: 'bg-violet-500/80', label: 'Margin', value: micros(margin) },
            { tone: 'bg-emerald-500/80', label: data.taxLabel || 'Tax', value: micros(tax) },
          ]}
        />
      </div>

      <div className="rounded-md border border-(--color-border) px-3 py-2 text-sm">
        <div className="flex items-center justify-between">
          <span className="text-(--color-fg-muted)">Total</span>
          <span className="font-mono">{micros(data.totalMicros)}</span>
        </div>
        <div className="flex items-center justify-between text-xs">
          <span className="text-(--color-fg-muted)">Stored at send time</span>
          <span className="font-mono">
            {data.storedCostMicros == null ? '—' : micros(data.storedCostMicros)}
          </span>
        </div>
        {driftSignificant ? (
          <div className="mt-2 flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-xs text-amber-700 dark:text-amber-300">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            <div>
              <strong>Ratecard drift: {micros(data.ratecardDriftMicros)}</strong> (
              {(driftPct * 100).toFixed(2)}%). Rate cards moved between the send and now — the
              billed amount on the original invoice is the stored value.
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function Bar({ pct, tone, label }: { pct: number; tone: string; label: string }) {
  if (pct <= 0) return null;
  return (
    <div
      className={cn('h-full', tone)}
      style={{ width: `${pct}%` }}
      title={`${label} · ${pct.toFixed(1)}%`}
      role="presentation"
    />
  );
}

function Legend({ items }: { items: { tone: string; label: string; value: string }[] }) {
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
      {items.map((i) => (
        <li key={i.label} className="flex items-center gap-1.5">
          <span className={cn('size-2 rounded-sm', i.tone)} aria-hidden />
          <span className="text-(--color-fg-muted)">{i.label}</span>
          <span className="font-mono">{i.value}</span>
        </li>
      ))}
    </ul>
  );
}

function Field({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex gap-2">
      <dt className="w-20 shrink-0 text-(--color-fg-muted)">{label}</dt>
      <dd className={cn('min-w-0 break-words', mono && 'font-mono')}>{value}</dd>
    </div>
  );
}

function micros(n: number): string {
  // micro-USD → USD with 4 fractional digits (sub-cent precision is the
  // norm for SMS unit pricing).
  const usd = n / 1_000_000;
  return `$${usd.toFixed(4)}`;
}
