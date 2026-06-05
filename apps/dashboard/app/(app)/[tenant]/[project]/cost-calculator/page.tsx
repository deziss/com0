'use client';

import { use, useMemo, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useQuery as useApolloQuery } from '@apollo/client';
import { Calculator, Trophy } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input, Label, Textarea } from '@/components/ui/input';
import { MessageCostDrilldown } from '@/components/cost/message-cost-drilldown';
import { api } from '@/lib/api/client';
import { PROJECT_BY_SLUG } from '@/lib/gql/queries';
import { cn } from '@/lib/utils';

type Channel = 'EMAIL' | 'SMS' | 'WHATSAPP' | 'PUSH' | 'VOICE' | 'RCS';

interface ProviderEstimate {
  provider: string;
  unit: 'message' | 'segment' | 'minute';
  unitCount: number;
  providerCostMicros: number;
  marginMicros: number;
  subtotalMicros: number;
  taxMicros: number;
  taxLabel: string;
  totalMicros: number;
  pricePerUnit: { providerMicros: number; marginMicros: number };
}

interface Estimate {
  countryName: string;
  unitCountPerMessage: number;
  totalUnits: number;
  providers: ProviderEstimate[];
  recommended: string | null;
}

interface Catalog {
  channels: Channel[];
  countries: { code: string; name: string }[];
}

export default function CostCalculatorPage({
  params,
}: {
  params: Promise<{ tenant: string; project: string }>;
}) {
  const { tenant, project } = use(params);
  const tenantId = tenant;

  const { data: projectData } = useApolloQuery<{ project: { id: string } | null }>(PROJECT_BY_SLUG, {
    variables: { tenantId, slug: project },
  });
  const projectId = projectData?.project?.id;

  const [channel, setChannel] = useState<Channel>('SMS');
  const [countryCode, setCountryCode] = useState('US');
  const [volume, setVolume] = useState(10000);
  const [smsBody, setSmsBody] = useState('Your verification code is 123456. Reply STOP to opt out.');
  const [voiceMinutes, setVoiceMinutes] = useState(2);

  const catalog = useQuery<Catalog>({
    queryKey: ['cost-catalog', tenantId],
    queryFn: () => api<Catalog>({ method: 'GET', path: `/v1/tenants/${tenantId}/cost/catalog` }),
  });

  const estimate = useMutation({
    mutationFn: () =>
      api<Estimate>({
        method: 'POST',
        path: `/v1/tenants/${tenantId}/cost/estimate`,
        body: {
          channel,
          countryCode,
          volume,
          ...(channel === 'SMS' ? { smsBody } : {}),
          ...(channel === 'VOICE' ? { voiceMinutes } : {}),
        },
      }),
  });

  const sortedProviders = useMemo(
    () => (estimate.data?.providers ?? []).slice().sort((a, b) => a.totalMicros - b.totalMicros),
    [estimate.data],
  );

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-semibold">Cost calculator</h1>
        <p className="text-sm text-(--color-fg-muted)">
          Compare provider pricing for any send before you commit. Cheapest path is flagged —
          you can pick a different provider per project under Channels.
        </p>
      </header>

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5 grid grid-cols-1 md:grid-cols-2 gap-4">
        <div>
          <Label>Channel</Label>
          <select
            value={channel}
            onChange={(e) => setChannel(e.target.value as Channel)}
            className="h-10 w-full rounded-md border border-(--color-border) bg-(--color-bg) px-3 text-sm"
          >
            {(catalog.data?.channels ?? ['EMAIL', 'SMS', 'WHATSAPP', 'PUSH', 'VOICE', 'RCS']).map((c) => (
              <option key={c} value={c}>{c}</option>
            ))}
          </select>
        </div>
        <div>
          <Label>Destination country</Label>
          <select
            value={countryCode}
            onChange={(e) => setCountryCode(e.target.value)}
            className="h-10 w-full rounded-md border border-(--color-border) bg-(--color-bg) px-3 text-sm"
          >
            {(catalog.data?.countries ?? [{ code: 'US', name: 'United States' }]).map((c) => (
              <option key={c.code} value={c.code}>
                {c.name} ({c.code})
              </option>
            ))}
          </select>
        </div>
        <div>
          <Label>Volume</Label>
          <Input
            type="number"
            min={1}
            value={volume}
            onChange={(e) => setVolume(Number(e.target.value))}
          />
        </div>
        {channel === 'VOICE' ? (
          <div>
            <Label>Average minutes per call</Label>
            <Input
              type="number"
              min={1}
              value={voiceMinutes}
              onChange={(e) => setVoiceMinutes(Number(e.target.value))}
            />
          </div>
        ) : null}
        {channel === 'SMS' ? (
          <div className="md:col-span-2">
            <Label>Sample SMS body (drives segment count)</Label>
            <Textarea rows={2} value={smsBody} onChange={(e) => setSmsBody(e.target.value)} />
            <p className="text-[11px] text-(--color-fg-muted) mt-1">
              GSM-7 fits 160 chars/segment; emoji or non-Latin chars flip to UCS-2 (70/segment).
            </p>
          </div>
        ) : null}
        <div className="md:col-span-2 flex justify-end">
          <Button onClick={() => estimate.mutate()} disabled={estimate.isPending}>
            <Calculator className="size-4" />
            {estimate.isPending ? 'Calculating…' : 'Calculate'}
          </Button>
        </div>
      </section>

      {estimate.data ? (
        <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated)">
          <header className="px-5 py-4 border-b border-(--color-border) flex items-baseline justify-between">
            <div>
              <h2 className="text-base font-semibold">{estimate.data.countryName}</h2>
              <p className="text-xs text-(--color-fg-muted)">
                {estimate.data.totalUnits.toLocaleString()} {sortedProviders[0]?.unit}
                {sortedProviders[0]?.unit !== 'minute' ? 's' : ''}{' '}
                ({estimate.data.unitCountPerMessage.toFixed(1)} per message ×{' '}
                {volume.toLocaleString()})
              </p>
            </div>
          </header>
          <table className="w-full text-sm">
            <thead className="text-xs uppercase tracking-wider text-(--color-fg-muted)">
              <tr>
                <th className="px-5 py-2 text-left">Provider</th>
                <th className="px-5 py-2 text-right">Carrier cost</th>
                <th className="px-5 py-2 text-right">Com0 margin</th>
                <th className="px-5 py-2 text-right">Tax</th>
                <th className="px-5 py-2 text-right">Total</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-(--color-border)">
              {sortedProviders.map((p) => {
                const isRec = p.provider === estimate.data?.recommended;
                return (
                  <tr key={p.provider} className={cn(isRec ? 'bg-(--color-success)/5' : '')}>
                    <td className="px-5 py-2 font-medium">
                      <div className="flex items-center gap-2">
                        {isRec ? <Trophy className="size-3 text-(--color-success)" /> : null}
                        {p.provider}
                      </div>
                    </td>
                    <td className="px-5 py-2 text-right tabular-nums">{toUsd(p.providerCostMicros)}</td>
                    <td className="px-5 py-2 text-right tabular-nums">{toUsd(p.marginMicros)}</td>
                    <td className="px-5 py-2 text-right tabular-nums">
                      {toUsd(p.taxMicros)}
                      <span className="text-[11px] text-(--color-fg-muted) ml-1">
                        {p.taxLabel}
                      </span>
                    </td>
                    <td className="px-5 py-2 text-right font-semibold tabular-nums">
                      {toUsd(p.totalMicros)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <footer className="px-5 py-3 border-t border-(--color-border) text-xs text-(--color-fg-muted)">
            Wholesale rates. Enterprise tier passes through carrier cost at flat platform fee.
          </footer>
        </section>
      ) : null}

      <MessageCostDrilldown tenantId={tenant} projectId={projectId || ''} />
    </div>
  );
}

function toUsd(micros: number): string {
  return (micros / 1_000_000).toLocaleString(undefined, {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 4,
    maximumFractionDigits: 4,
  });
}
