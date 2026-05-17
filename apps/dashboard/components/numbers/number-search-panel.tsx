// Number search + purchase panel.
//
// Drops into the numbers page above the existing brand/campaign tabs:
// operator picks a country + (optional) area code + provider, gets a
// list of available numbers, clicks one to provision. The whole flow
// is two REST calls (search → purchase) routed via the control-plane
// to the Go number-manager service.

'use client';

import { useState } from 'react';
import { toast } from 'sonner';
import { CheckCircle2, Phone, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input, Label } from '@/components/ui/input';
import {
  AvailableNumber,
  useSearchNumbers,
  usePurchaseNumber,
} from '@/lib/hooks/use-numbers';

interface Props {
  tenantId: string;
  projectId: string;
}

const PROVIDERS = ['twilio', 'vonage', 'messagebird', 'plivo'] as const;
type Provider = (typeof PROVIDERS)[number];

export function NumberSearchPanel({ tenantId, projectId }: Props) {
  const [provider, setProvider] = useState<Provider>('twilio');
  const [countryCode, setCountryCode] = useState('US');
  const [areaCode, setAreaCode] = useState('');
  const [contains, setContains] = useState('');

  const search = useSearchNumbers({ tenantId, projectId });
  const purchase = usePurchaseNumber({ tenantId, projectId });

  const onSearch = () =>
    search.mutate(
      {
        providerName: provider,
        countryCode,
        areaCode: areaCode || undefined,
        contains: contains || undefined,
        capabilities: ['SMS'],
        limit: 20,
      },
      {
        onError: (err) => toast.error(`Search failed: ${err.message}`),
      },
    );

  const onPurchase = (n: AvailableNumber) =>
    purchase.mutate(
      {
        providerName: provider,
        address: n.address,
        providerRef: n.providerRef,
        kind: 'SMS_LONG_CODE',
      },
      {
        onSuccess: () => toast.success(`${n.address} provisioned`),
        onError: (err) => toast.error(`Purchase failed: ${err.message}`),
      },
    );

  const numbers = search.data?.numbers ?? [];

  return (
    <section className="rounded-lg border border-border bg-card p-4">
      <header className="mb-3 flex items-center gap-2">
        <Phone className="size-4 text-muted-foreground" aria-hidden />
        <h3 className="text-sm font-semibold">Search and provision a number</h3>
      </header>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-5">
        <div className="space-y-1">
          <Label htmlFor="provider">Carrier</Label>
          <select
            id="provider"
            value={provider}
            onChange={(e) => setProvider(e.target.value as Provider)}
            className="block h-9 w-full rounded-md border border-input bg-background px-2 text-sm"
          >
            {PROVIDERS.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        </div>
        <div className="space-y-1">
          <Label htmlFor="country">Country (ISO-2)</Label>
          <Input
            id="country"
            value={countryCode}
            onChange={(e) => setCountryCode(e.target.value.toUpperCase().slice(0, 2))}
            placeholder="US"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="area">Area code</Label>
          <Input
            id="area"
            value={areaCode}
            onChange={(e) => setAreaCode(e.target.value.replace(/\D/g, '').slice(0, 4))}
            placeholder="415"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="contains">Contains digits</Label>
          <Input
            id="contains"
            value={contains}
            onChange={(e) => setContains(e.target.value.replace(/\D/g, '').slice(0, 7))}
            placeholder="optional"
          />
        </div>
        <div className="flex items-end">
          <Button onClick={onSearch} disabled={search.isPending} className="w-full">
            <Search className="mr-1 size-4" aria-hidden />
            {search.isPending ? 'Searching…' : 'Search'}
          </Button>
        </div>
      </div>

      {numbers.length > 0 && (
        <div className="mt-4 divide-y divide-border rounded-md border border-border">
          {numbers.map((n) => (
            <div key={n.address} className="flex items-center justify-between px-3 py-2 text-sm">
              <div className="flex items-center gap-3">
                <span className="font-mono">{n.address}</span>
                <span className="text-xs text-muted-foreground">{n.countryCode}</span>
                <div className="flex flex-wrap gap-1">
                  {n.capabilities.map((c) => (
                    <span
                      key={c}
                      className="rounded bg-muted px-1.5 py-0.5 text-[10px] uppercase text-muted-foreground"
                    >
                      {c}
                    </span>
                  ))}
                </div>
                <span className="text-xs text-muted-foreground">
                  ${(n.priceMicros / 1_000_000).toFixed(2)} / mo
                </span>
              </div>
              <Button
                size="sm"
                variant="outline"
                onClick={() => onPurchase(n)}
                disabled={purchase.isPending}
              >
                {purchase.isPending && purchase.variables?.address === n.address ? (
                  'Provisioning…'
                ) : (
                  <>
                    <CheckCircle2 className="mr-1 size-3.5" aria-hidden />
                    Provision
                  </>
                )}
              </Button>
            </div>
          ))}
        </div>
      )}

      {search.isSuccess && numbers.length === 0 && (
        <p className="mt-3 text-sm text-muted-foreground">
          No numbers matched. Try a different area code or carrier.
        </p>
      )}
    </section>
  );
}
