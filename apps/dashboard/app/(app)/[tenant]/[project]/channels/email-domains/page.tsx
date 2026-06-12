'use client';

import { use, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useQuery as useApolloQuery } from '@apollo/client';
import { toast } from 'sonner';
import {
  Check,
  Copy,
  Download,
  Globe,
  Loader2,
  Plus,
  RefreshCw,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input, Label } from '@/components/ui/input';
import { api, Com0Error } from '@/lib/api/client';
import { PROJECT_BY_SLUG } from '@/lib/gql/queries';
import { cn } from '@/lib/utils';

type CheckStatus = 'OK' | 'MISSING' | 'WRONG' | 'CHECKING';

interface DnsRecord {
  type: 'TXT' | 'CNAME' | 'MX';
  name: string;
  value: string;
  ttl: number;
  required: boolean;
  description: string;
  status: CheckStatus;
  lastChecked: string | null;
  failureReason: string | null;
}

interface SenderDnsState {
  senderId: string;
  identifier: string;
  selector: string;
  status: string;
  dkim: DnsRecord;
  spf: DnsRecord;
  dmarc: DnsRecord;
  ready: boolean;
  nextStep: string;
}

export default function EmailDomainsPage({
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
  const [domain, setDomain] = useState('');
  const [activeSenderId, setActiveSenderId] = useState<string | null>(null);
  const qc = useQueryClient();

  const add = useMutation({
    mutationFn: () => {
      if (!projectId) throw new Error('Project not loaded');
      return api<SenderDnsState>({
        method: 'POST',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/email-domains`,
        body: { domain },
      });
    },
    onSuccess: (state) => {
      toast.success('Domain added — paste the DNS records below.');
      setActiveSenderId(state.senderId);
      setDomain('');
      qc.setQueryData(['email-domain', tenantId, projectId, state.senderId], state);
    },
    onError: (err) => toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  const state = useQuery<SenderDnsState>({
    queryKey: ['email-domain', tenantId, projectId, activeSenderId],
    enabled: Boolean(projectId && activeSenderId),
    refetchInterval: 5000,
    queryFn: () =>
      api<SenderDnsState>({
        method: 'GET',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/email-domains/${activeSenderId}/dns`,
      }),
  });

  const recheck = useMutation({
    mutationFn: () => {
      if (!projectId) throw new Error('Project not loaded');
      return api<SenderDnsState>({
        method: 'POST',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/email-domains/${activeSenderId}/dns/recheck`,
      });
    },
    onSuccess: (next) => {
      qc.setQueryData(['email-domain', tenantId, projectId, activeSenderId], next);
      toast.success('Re-check requested. Most providers propagate within seconds.');
    },
  });

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-semibold">Email sending domains</h1>
        <p className="text-sm text-(--color-fg-muted)">
          Add the domain you want to send <em>From:</em>. We generate DKIM keys + SPF / DMARC
          records you paste into your DNS provider, then watch propagation in real time.
        </p>
      </header>

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5">
        <h2 className="text-base font-semibold mb-3 flex items-center gap-2">
          <Globe className="size-4 text-(--color-fg-muted)" />
          Add a domain
        </h2>
        <div className="flex items-end gap-3">
          <div className="flex-1">
            <Label htmlFor="domain">Domain</Label>
            <Input
              id="domain"
              value={domain}
              onChange={(e) => setDomain(e.target.value.toLowerCase().trim())}
              placeholder="mail.your-domain.com"
            />
          </div>
          <Button
            onClick={() => add.mutate()}
            disabled={add.isPending || !projectId || !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain)}
          >
            <Plus className="size-4" />
            {add.isPending ? 'Generating keys…' : 'Add'}
          </Button>
        </div>
        <p className="text-xs text-(--color-fg-muted) mt-2">
          Use a subdomain (e.g. <code>mail.your-domain.com</code>) so you can keep your apex
          domain's existing email setup untouched.
        </p>
      </section>

      {state.data ? (
        <SenderState
          state={state.data}
          recheck={() => recheck.mutate()}
          recheckPending={recheck.isPending}
          downloadHref={`/api/proxy/v1/tenants/${tenantId}/projects/${projectId}/email-domains/${state.data.senderId}/dns/zone-file`}
        />
      ) : null}
    </div>
  );
}

function SenderState({
  state,
  recheck,
  recheckPending,
  downloadHref,
}: {
  state: SenderDnsState;
  recheck: () => void;
  recheckPending: boolean;
  downloadHref: string;
}) {
  return (
    <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5 space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-base font-semibold">{state.identifier}</h2>
          <p className="text-xs text-(--color-fg-muted)">
            Selector <code>{state.selector}</code> · status {state.status}
          </p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" asChild>
            <a href={downloadHref}>
              <Download className="size-3" /> Zone file
            </a>
          </Button>
          <Button size="sm" onClick={recheck} disabled={recheckPending}>
            <RefreshCw className={cn('size-3', recheckPending && 'animate-spin')} />
            Re-check now
          </Button>
        </div>
      </div>

      <div
        className={cn(
          'rounded-lg border p-3 text-sm',
          state.ready
            ? 'border-(--color-success)/30 bg-(--color-success)/5'
            : 'border-(--color-warning)/30 bg-(--color-warning)/5',
        )}
      >
        {state.ready ? (
          <p>
            <Check className="inline size-4 text-(--color-success) mr-1" />
            {state.nextStep}
          </p>
        ) : (
          <p>{state.nextStep}</p>
        )}
      </div>

      <div className="space-y-3">
        {[state.dkim, state.spf, state.dmarc].map((r) => (
          <RecordCard key={r.name} record={r} />
        ))}
      </div>
    </section>
  );
}

function RecordCard({ record }: { record: DnsRecord }) {
  return (
    <div className="rounded-lg border border-(--color-border) bg-(--color-bg)">
      <header className="px-4 py-2 border-b border-(--color-border) flex items-center gap-3">
        <StatusIcon status={record.status} />
        <p className="text-sm font-medium">
          {record.type} record {record.required ? '' : '(optional)'}
        </p>
        {record.lastChecked ? (
          <p className="text-[11px] text-(--color-fg-muted) ml-auto">
            Last checked {new Date(record.lastChecked).toLocaleTimeString()}
          </p>
        ) : null}
      </header>
      <div className="p-4 space-y-3">
        <p className="text-xs text-(--color-fg-muted)">{record.description}</p>
        <CopyRow label="Name" value={record.name} />
        <CopyRow label="Value" value={record.value} mono />
        <CopyRow label="TTL" value={String(record.ttl)} />
        {record.failureReason ? (
          <p className="text-xs text-(--color-warning)">
            <strong>Why it's failing:</strong> {record.failureReason}
          </p>
        ) : null}
      </div>
    </div>
  );
}

function StatusIcon({ status }: { status: CheckStatus }) {
  if (status === 'OK') return <Check className="size-4 text-(--color-success)" />;
  if (status === 'WRONG') return <X className="size-4 text-(--color-danger)" />;
  if (status === 'MISSING') return <X className="size-4 text-(--color-warning)" />;
  return <Loader2 className="size-4 text-(--color-fg-muted) animate-spin" />;
}

function CopyRow({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="grid grid-cols-[80px_1fr_auto] gap-2 items-start text-xs">
      <p className="text-(--color-fg-muted)">{label}</p>
      <code
        className={cn(
          'block break-all bg-(--color-bg-muted)/60 rounded px-2 py-1',
          mono ? 'font-mono' : '',
        )}
      >
        {value}
      </code>
      <button
        type="button"
        onClick={() => {
          navigator.clipboard?.writeText(value);
          toast.success('Copied');
        }}
        className="text-(--color-fg-muted) hover:text-(--color-fg) p-1"
        aria-label="Copy"
      >
        <Copy className="size-3" />
      </button>
    </div>
  );
}
