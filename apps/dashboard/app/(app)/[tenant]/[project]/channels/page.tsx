'use client';

import { use, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useQuery as useApolloQuery } from '@apollo/client';
import { toast } from 'sonner';
import { CheckCircle2, ShieldCheck, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input, Label } from '@/components/ui/input';
import { api, Com0Error } from '@/lib/api/client';
import { PROJECT_BY_SLUG } from '@/lib/gql/queries';
import { cn } from '@/lib/utils';

interface SenderRow {
  id: string;
  channel: string;
  kind: string;
  identifier: string;
  displayName: string | null;
  status: 'PENDING' | 'VERIFYING' | 'VERIFIED' | 'ACTIVE' | 'SUSPENDED' | 'FAILED';
  countryCode: string | null;
  capabilities: string[];
  throughputTier: string | null;
  lifecycleJson: Record<string, unknown> | null;
  createdAt: string;
}

const CHANNEL_TABS = ['EMAIL', 'SMS', 'WHATSAPP', 'VOICE', 'PUSH'] as const;

const KIND_BY_CHANNEL: Record<string, string[]> = {
  EMAIL: ['EMAIL_DOMAIN', 'EMAIL_ADDRESS'],
  SMS: ['PHONE_LONG_CODE', 'PHONE_SHORT_CODE', 'PHONE_TOLL_FREE', 'ALPHANUMERIC_SENDER_ID'],
  WHATSAPP: ['WHATSAPP_BUSINESS_NUMBER'],
  VOICE: ['PHONE_LONG_CODE', 'PHONE_TOLL_FREE'],
  PUSH: ['PUSH_BUNDLE_IOS', 'PUSH_PROJECT_ANDROID'],
};

const IDENT_PLACEHOLDER: Record<string, string> = {
  EMAIL_DOMAIN: 'mail.your-domain.com',
  EMAIL_ADDRESS: 'no-reply@your-domain.com',
  PHONE_LONG_CODE: '+15555550100',
  PHONE_SHORT_CODE: '12345',
  PHONE_TOLL_FREE: '+18005550100',
  ALPHANUMERIC_SENDER_ID: 'YourBrand',
  WHATSAPP_BUSINESS_NUMBER: '+15555550100',
  PUSH_BUNDLE_IOS: 'com.yourapp.ios',
  PUSH_PROJECT_ANDROID: 'your-fcm-project',
};

export default function ChannelsPage({
  params,
}: {
  params: Promise<{ tenant: string; project: string }>;
}) {
  const { tenant, project } = use(params);
  const tenantId = tenant;
  const [tab, setTab] = useState<(typeof CHANNEL_TABS)[number]>('EMAIL');

  const { data: projectData } = useApolloQuery<{ project: { id: string } | null }>(PROJECT_BY_SLUG, {
    variables: { tenantId, slug: project },
  });
  const projectId = projectData?.project?.id;

  const qc = useQueryClient();

  const list = useQuery<SenderRow[]>({
    queryKey: ['senders', tenantId, projectId, tab],
    enabled: Boolean(projectId),
    queryFn: () =>
      api<SenderRow[]>({
        method: 'GET',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/senders`,
        query: { channel: tab },
      }),
  });

  const allowedKinds = KIND_BY_CHANNEL[tab];
  const [kind, setKind] = useState(allowedKinds[0]);
  const [identifier, setIdentifier] = useState('');
  const [displayName, setDisplayName] = useState('');

  const create = useMutation({
    mutationFn: () => {
      if (!projectId) throw new Error('Project not loaded');
      return api<SenderRow>({
        method: 'POST',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/senders`,
        body: { channel: tab, kind, identifier, displayName: displayName || undefined },
      });
    },
    onSuccess: () => {
      setIdentifier('');
      setDisplayName('');
      qc.invalidateQueries({ queryKey: ['senders', tenantId, projectId, tab] });
      toast.success('Sender added');
    },
    onError: (err) => toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  const verify = useMutation({
    mutationFn: (id: string) => {
      if (!projectId) throw new Error('Project not loaded');
      return api<SenderRow>({
        method: 'POST',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/senders/${id}/verify`,
      });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['senders', tenantId, projectId, tab] });
    },
  });

  const remove = useMutation({
    mutationFn: (id: string) => {
      if (!projectId) throw new Error('Project not loaded');
      return api({
        method: 'DELETE',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/senders/${id}`,
      });
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['senders', tenantId, projectId, tab] }),
  });

  const senders = useMemo(() => list.data ?? [], [list.data]);

  return (
    <div className="space-y-5">
      <header>
        <h1 className="text-2xl font-semibold">Channels</h1>
        <p className="text-sm text-(--color-fg-muted)">
          Sender identities — phone numbers, email domains, WhatsApp business numbers, push apps.
          You need at least one verified sender per channel before messages will dispatch.
        </p>
      </header>

      <div className="flex gap-1 border-b border-(--color-border)">
        {CHANNEL_TABS.map((c) => (
          <button
            type="button"
            key={c}
            onClick={() => {
              setTab(c);
              setKind(KIND_BY_CHANNEL[c][0]);
            }}
            className={cn(
              'px-4 py-2 text-sm font-medium border-b-2 -mb-px transition',
              tab === c
                ? 'border-(--color-brand-600) text-(--color-fg)'
                : 'border-transparent text-(--color-fg-muted) hover:text-(--color-fg)',
            )}
          >
            {c}
          </button>
        ))}
      </div>

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5 space-y-4">
        <div className="grid grid-cols-[180px_180px_1fr_auto] gap-3 items-end">
          <div>
            <Label htmlFor="kind">Kind</Label>
            <select
              id="kind"
              value={kind}
              onChange={(e) => setKind(e.target.value)}
              className="h-10 w-full rounded-md border border-(--color-border) bg-(--color-bg) px-3 text-sm"
            >
              {allowedKinds.map((k) => (
                <option key={k} value={k}>
                  {k.replaceAll('_', ' ').toLowerCase()}
                </option>
              ))}
            </select>
          </div>
          <div>
            <Label htmlFor="display">Display name</Label>
            <Input id="display" value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="Optional" />
          </div>
          <div>
            <Label htmlFor="identifier">Identifier</Label>
            <Input
              id="identifier"
              value={identifier}
              onChange={(e) => setIdentifier(e.target.value)}
              placeholder={IDENT_PLACEHOLDER[kind] ?? 'Identifier'}
            />
          </div>
          <Button onClick={() => create.mutate()} disabled={!identifier.trim() || create.isPending}>
            {create.isPending ? 'Adding…' : 'Add sender'}
          </Button>
        </div>
      </section>

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated)">
        <header className="px-5 py-4 border-b border-(--color-border)">
          <h2 className="text-base font-semibold">{tab} senders</h2>
        </header>
        {list.isLoading ? (
          <p className="px-5 py-6 text-sm text-(--color-fg-muted)">Loading…</p>
        ) : senders.length === 0 ? (
          <p className="px-5 py-6 text-sm text-(--color-fg-muted)">
            No {tab} senders yet. Add one above.
          </p>
        ) : (
          <div className="divide-y divide-(--color-border)">
            {senders.map((s) => (
              <SenderCard
                key={s.id}
                s={s}
                onVerify={() => verify.mutate(s.id)}
                onRemove={() => {
                  if (window.confirm(`Delete sender "${s.identifier}"?`)) remove.mutate(s.id);
                }}
              />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

function SenderCard({ s, onVerify, onRemove }: { s: SenderRow; onVerify: () => void; onRemove: () => void }) {
  const lifecycle = (s.lifecycleJson ?? {}) as Record<string, string>;
  return (
    <div className="px-5 py-4 grid grid-cols-[1fr_auto_auto] gap-4 items-start">
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <p className="font-mono text-sm">{s.identifier}</p>
          <span className="text-[11px] uppercase tracking-wider text-(--color-fg-muted)">
            {s.kind.replaceAll('_', ' ').toLowerCase()}
          </span>
        </div>
        {s.displayName ? <p className="text-xs text-(--color-fg-muted)">{s.displayName}</p> : null}
        {s.kind === 'EMAIL_DOMAIN' && lifecycle.dkimSelector ? (
          <div className="mt-2 rounded-md bg-(--color-bg) border border-(--color-border) p-2 text-xs space-y-0.5 font-mono">
            <p>
              Add this DKIM record to <span className="font-semibold">{s.identifier}</span>:
            </p>
            <p className="text-(--color-fg-muted)">
              <span>{lifecycle.dkimSelector}._domainkey</span> TXT v=DKIM1; …
            </p>
            {lifecycle.verificationToken ? (
              <p className="text-(--color-fg-muted)">
                _com0-verify TXT {lifecycle.verificationToken}
              </p>
            ) : null}
          </div>
        ) : null}
      </div>
      <span
        className={cn(
          'rounded-full px-2 py-0.5 text-xs font-medium self-center',
          s.status === 'VERIFIED' || s.status === 'ACTIVE'
            ? 'bg-(--color-success)/15 text-(--color-success)'
            : s.status === 'FAILED' || s.status === 'SUSPENDED'
              ? 'bg-(--color-danger)/15 text-(--color-danger)'
              : 'bg-(--color-warning)/15',
        )}
      >
        {s.status}
      </span>
      <div className="flex gap-1 self-center">
        {s.status !== 'VERIFIED' && s.status !== 'ACTIVE' ? (
          <Button variant="ghost" size="icon" onClick={onVerify} aria-label="Mark verified">
            <ShieldCheck className="size-4" />
          </Button>
        ) : (
          <span className="size-9 grid place-items-center text-(--color-success)" aria-label="Verified">
            <CheckCircle2 className="size-4" />
          </span>
        )}
        <Button variant="ghost" size="icon" onClick={onRemove} aria-label="Delete">
          <Trash2 className="size-4 text-(--color-danger)" />
        </Button>
      </div>
    </div>
  );
}
