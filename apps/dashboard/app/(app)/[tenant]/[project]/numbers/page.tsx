'use client';

import { use, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useQuery as useApolloQuery } from '@apollo/client';
import { toast } from 'sonner';
import { CheckCircle2, Hash, Plus, ShieldCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input, Label, Textarea } from '@/components/ui/input';
import { api, Com0Error } from '@/lib/api/client';
import { PROJECT_BY_SLUG } from '@/lib/gql/queries';
import { cn } from '@/lib/utils';
import { NumberSearchPanel } from '@/components/numbers/number-search-panel';

type Status = 'PENDING' | 'SUBMITTED' | 'APPROVED' | 'REJECTED' | 'SUSPENDED';

interface Brand {
  brandId: string;
  legalName: string;
  ein: string;
  website: string;
  vertical: string;
  contactEmail: string;
  status: Status;
  rejectionReason: string | null;
  submittedAt: string | null;
}
interface Campaign {
  campaignId: string;
  brandId: string;
  useCase: string;
  description: string;
  sampleMessages: string[];
  optInWorkflow: string;
  helpMessage: string;
  status: Status;
  rejectionReason: string | null;
  submittedAt: string | null;
}
interface NumberRow {
  id: string;
  identifier: string;
  countryCode: string | null;
  displayName: string | null;
  status: string;
  capabilities: string[];
  brandId: string | null;
  campaignId: string | null;
  throughputTier: string | null;
}

const USE_CASES = [
  'MARKETING',
  'ACCOUNT_NOTIFICATION',
  'TWO_FACTOR_AUTH',
  'CUSTOMER_CARE',
  'DELIVERY_NOTIFICATION',
  'POLLING_VOTING',
  'PUBLIC_SERVICE',
] as const;

export default function NumbersPage({
  params,
}: {
  params: Promise<{ tenant: string; project: string }>;
}) {
  const { tenant, project } = use(params);
  const tenantId = tenant;
  const qc = useQueryClient();
  const [tab, setTab] = useState<'numbers' | 'brands' | 'campaigns'>('numbers');

  const { data: projectData } = useApolloQuery<{ project: { id: string } | null }>(PROJECT_BY_SLUG, {
    variables: { tenantId, slug: project },
  });
  const projectId = projectData?.project?.id;

  const numbers = useQuery<NumberRow[]>({
    queryKey: ['numbers', tenantId, projectId],
    enabled: Boolean(projectId),
    queryFn: () =>
      api<NumberRow[]>({
        method: 'GET',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/numbers`,
      }),
  });

  const brands = useQuery<Brand[]>({
    queryKey: ['brands', tenantId, projectId],
    enabled: Boolean(projectId),
    queryFn: () =>
      api<Brand[]>({
        method: 'GET',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/numbers/brands`,
      }),
  });

  const campaigns = useQuery<Campaign[]>({
    queryKey: ['campaigns', tenantId, projectId],
    enabled: Boolean(projectId),
    queryFn: () =>
      api<Campaign[]>({
        method: 'GET',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/numbers/campaigns`,
      }),
  });

  const assign = useMutation({
    mutationFn: ({ senderId, campaignId }: { senderId: string; campaignId: string }) => {
      if (!projectId) throw new Error('Project not loaded');
      return api<NumberRow>({
        method: 'POST',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/numbers/${senderId}/assign-campaign`,
        body: { campaignId },
      });
    },
    onSuccess: () => {
      toast.success('Campaign assigned');
      qc.invalidateQueries({ queryKey: ['numbers', tenantId, projectId] });
    },
    onError: (err) => toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-semibold">Numbers & 10DLC</h1>
        <p className="text-sm text-(--color-fg-muted)">
          Register your brand and campaigns with TCR (The Campaign Registry), then bind numbers
          to approved campaigns. US A2P SMS is throttled or blocked without a registration.
        </p>
      </header>

      <nav className="flex gap-1">
        {([
          { id: 'numbers', label: 'Numbers' },
          { id: 'brands', label: '10DLC brands' },
          { id: 'campaigns', label: 'Campaigns' },
        ] as const).map((t) => (
          <button
            type="button"
            key={t.id}
            onClick={() => setTab(t.id)}
            className={cn(
              'rounded-full px-3 py-1 text-xs font-medium border',
              tab === t.id
                ? 'border-(--color-brand-600) bg-(--color-brand-600) text-white'
                : 'border-(--color-border) hover:bg-(--color-bg-muted)',
            )}
          >
            {t.label}
          </button>
        ))}
      </nav>

      {tab === 'numbers' ? (
        <div className="space-y-6">
          {projectId ? (
            <NumberSearchPanel tenantId={tenantId} projectId={projectId} />
          ) : null}
          <NumbersTable
            rows={numbers.data ?? []}
            campaigns={campaigns.data ?? []}
            loading={numbers.isLoading}
            onAssign={(senderId, campaignId) => assign.mutate({ senderId, campaignId })}
          />
        </div>
      ) : tab === 'brands' ? (
        <BrandsTab
          tenantId={tenantId}
          projectId={projectId ?? ''}
          brands={brands.data ?? []}
          loading={brands.isLoading}
          onCreated={() => qc.invalidateQueries({ queryKey: ['brands', tenantId, projectId] })}
        />
      ) : (
        <CampaignsTab
          tenantId={tenantId}
          projectId={projectId ?? ''}
          brands={brands.data ?? []}
          campaigns={campaigns.data ?? []}
          loading={campaigns.isLoading}
          onCreated={() => qc.invalidateQueries({ queryKey: ['campaigns', tenantId, projectId] })}
        />
      )}
    </div>
  );
}

function NumbersTable({
  rows,
  campaigns,
  loading,
  onAssign,
}: {
  rows: NumberRow[];
  campaigns: Campaign[];
  loading: boolean;
  onAssign: (senderId: string, campaignId: string) => void;
}) {
  return (
    <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated)">
      <table className="w-full text-sm">
        <thead className="text-xs uppercase tracking-wider text-(--color-fg-muted) bg-(--color-bg-muted)">
          <tr>
            <th className="px-4 py-2 text-left">Number</th>
            <th className="px-4 py-2 text-left">Country</th>
            <th className="px-4 py-2 text-left">Capabilities</th>
            <th className="px-4 py-2 text-left">Throughput</th>
            <th className="px-4 py-2 text-left">Campaign</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-(--color-border)">
          {loading ? (
            <tr><td colSpan={5} className="px-4 py-6 text-(--color-fg-muted)">Loading…</td></tr>
          ) : rows.length === 0 ? (
            <tr><td colSpan={5} className="px-4 py-6 text-(--color-fg-muted)">
              No numbers yet. Add a sender identity from the Channels page.
            </td></tr>
          ) : (
            rows.map((r) => (
              <tr key={r.id}>
                <td className="px-4 py-2 font-mono">{r.identifier}</td>
                <td className="px-4 py-2 text-(--color-fg-muted)">{r.countryCode ?? '—'}</td>
                <td className="px-4 py-2 text-xs">{r.capabilities.join(', ') || '—'}</td>
                <td className="px-4 py-2 text-xs text-(--color-fg-muted)">{r.throughputTier ?? '—'}</td>
                <td className="px-4 py-2">
                  <select
                    value={r.campaignId ?? ''}
                    onChange={(e) => e.target.value && onAssign(r.id, e.target.value)}
                    className="h-8 rounded-md border border-(--color-border) bg-(--color-bg) px-2 text-xs"
                  >
                    <option value="">Unassigned</option>
                    {campaigns.map((c) => (
                      <option key={c.campaignId} value={c.campaignId}>
                        {c.useCase} · {c.campaignId.slice(-6)}
                      </option>
                    ))}
                  </select>
                </td>
              </tr>
            ))
          )}
        </tbody>
      </table>
    </section>
  );
}

function StatusPill({ status }: { status: Status }) {
  return (
    <span
      className={cn(
        'rounded-full px-2 py-0.5 text-[11px] font-medium',
        status === 'APPROVED'
          ? 'bg-(--color-success)/15 text-(--color-success)'
          : status === 'REJECTED' || status === 'SUSPENDED'
            ? 'bg-(--color-danger)/15 text-(--color-danger)'
            : 'bg-(--color-warning)/15',
      )}
    >
      {status}
    </span>
  );
}

function BrandsTab({
  tenantId,
  projectId,
  brands,
  loading,
  onCreated,
}: {
  tenantId: string;
  projectId: string;
  brands: Brand[];
  loading: boolean;
  onCreated: () => void;
}) {
  const [showForm, setShowForm] = useState(false);
  return (
    <div className="space-y-4">
      <div className="flex justify-end">
        <Button onClick={() => setShowForm((s) => !s)} disabled={!projectId}>
          <Plus className="size-4" />
          Register brand
        </Button>
      </div>
      {showForm ? (
        <BrandForm
          tenantId={tenantId}
          projectId={projectId}
          onCreated={() => {
            setShowForm(false);
            onCreated();
          }}
          onCancel={() => setShowForm(false)}
        />
      ) : null}
      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated)">
        {loading ? (
          <p className="px-5 py-4 text-sm text-(--color-fg-muted)">Loading…</p>
        ) : brands.length === 0 ? (
          <p className="px-5 py-4 text-sm text-(--color-fg-muted)">
            No brands registered yet. Register one before sending US A2P SMS in production.
          </p>
        ) : (
          <ul className="divide-y divide-(--color-border)">
            {brands.map((b) => (
              <li key={b.brandId} className="px-5 py-3 flex items-center gap-4">
                <ShieldCheck className="size-4 text-(--color-fg-muted)" />
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium">
                    {b.legalName}{' '}
                    <span className="text-xs font-mono text-(--color-fg-muted)">{b.brandId}</span>
                  </p>
                  <p className="text-xs text-(--color-fg-muted)">
                    EIN {b.ein} · {b.vertical} · {b.website}
                  </p>
                </div>
                <StatusPill status={b.status} />
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function BrandForm({
  tenantId,
  projectId,
  onCreated,
  onCancel,
}: {
  tenantId: string;
  projectId: string;
  onCreated: () => void;
  onCancel: () => void;
}) {
  const [form, setForm] = useState({
    legalName: '',
    ein: '',
    website: '',
    vertical: 'Technology',
    contactEmail: '',
    contactPhone: '',
  });

  const create = useMutation({
    mutationFn: () => {
      if (!projectId) throw new Error('Project not loaded');
      return api<Brand>({
        method: 'POST',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/numbers/brands`,
        body: form,
      });
    },
    onSuccess: () => {
      toast.success('Brand registration submitted to TCR');
      onCreated();
    },
    onError: (err) => toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  return (
    <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5 space-y-4">
      <h3 className="text-base font-semibold">Register a 10DLC brand</h3>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <Label>Legal name</Label>
          <Input value={form.legalName} onChange={(e) => setForm({ ...form, legalName: e.target.value })} />
        </div>
        <div>
          <Label>EIN</Label>
          <Input value={form.ein} onChange={(e) => setForm({ ...form, ein: e.target.value })} placeholder="12-3456789" />
        </div>
        <div>
          <Label>Website</Label>
          <Input value={form.website} onChange={(e) => setForm({ ...form, website: e.target.value })} placeholder="https://acme.com" />
        </div>
        <div>
          <Label>Vertical</Label>
          <Input value={form.vertical} onChange={(e) => setForm({ ...form, vertical: e.target.value })} />
        </div>
        <div>
          <Label>Contact email</Label>
          <Input value={form.contactEmail} onChange={(e) => setForm({ ...form, contactEmail: e.target.value })} />
        </div>
        <div>
          <Label>Contact phone</Label>
          <Input value={form.contactPhone} onChange={(e) => setForm({ ...form, contactPhone: e.target.value })} />
        </div>
      </div>
      <div className="flex justify-end gap-2">
        <Button variant="outline" onClick={onCancel}>Cancel</Button>
        <Button onClick={() => create.mutate()} disabled={create.isPending || !form.legalName.trim()}>
          {create.isPending ? 'Submitting…' : 'Submit to TCR'}
        </Button>
      </div>
    </section>
  );
}

function CampaignsTab({
  tenantId,
  projectId,
  brands,
  campaigns,
  loading,
  onCreated,
}: {
  tenantId: string;
  projectId: string;
  brands: Brand[];
  campaigns: Campaign[];
  loading: boolean;
  onCreated: () => void;
}) {
  const [showForm, setShowForm] = useState(false);
  return (
    <div className="space-y-4">
      <div className="flex justify-end">
        <Button onClick={() => setShowForm((s) => !s)} disabled={brands.length === 0}>
          <Plus className="size-4" />
          Register campaign
        </Button>
      </div>
      {showForm ? (
        <CampaignForm
          tenantId={tenantId}
          projectId={projectId}
          brands={brands}
          onCreated={() => {
            setShowForm(false);
            onCreated();
          }}
          onCancel={() => setShowForm(false)}
        />
      ) : null}
      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated)">
        {loading ? (
          <p className="px-5 py-4 text-sm text-(--color-fg-muted)">Loading…</p>
        ) : campaigns.length === 0 ? (
          <p className="px-5 py-4 text-sm text-(--color-fg-muted)">
            No campaigns registered yet.
          </p>
        ) : (
          <ul className="divide-y divide-(--color-border)">
            {campaigns.map((c) => (
              <li key={c.campaignId} className="px-5 py-3 flex items-start gap-4">
                <Hash className="size-4 mt-0.5 text-(--color-fg-muted)" />
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium">
                    {c.useCase}{' '}
                    <span className="text-xs font-mono text-(--color-fg-muted)">{c.campaignId}</span>
                  </p>
                  <p className="text-xs text-(--color-fg-muted) mt-0.5">{c.description}</p>
                  <p className="text-[11px] text-(--color-fg-muted) mt-1">Brand: {c.brandId}</p>
                </div>
                <div className="flex flex-col items-end gap-1">
                  <StatusPill status={c.status} />
                  {c.status === 'APPROVED' ? (
                    <CheckCircle2 className="size-3 text-(--color-success)" />
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function CampaignForm({
  tenantId,
  projectId,
  brands,
  onCreated,
  onCancel,
}: {
  tenantId: string;
  projectId: string;
  brands: Brand[];
  onCreated: () => void;
  onCancel: () => void;
}) {
  const [form, setForm] = useState({
    brandId: brands[0]?.brandId ?? '',
    useCase: 'CUSTOMER_CARE' as (typeof USE_CASES)[number],
    description: '',
    sampleMessages: '',
    optInWorkflow: '',
    helpMessage: 'Reply HELP for help, STOP to unsubscribe.',
  });

  const create = useMutation({
    mutationFn: () => {
      if (!projectId) throw new Error('Project not loaded');
      return api<Campaign>({
        method: 'POST',
        path: `/v1/tenants/${tenantId}/projects/${projectId}/numbers/campaigns`,
        body: {
          ...form,
          sampleMessages: form.sampleMessages
            .split('\n')
            .map((s) => s.trim())
            .filter(Boolean),
        },
      });
    },
    onSuccess: () => {
      toast.success('Campaign submitted to TCR');
      onCreated();
    },
    onError: (err) => toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  return (
    <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5 space-y-4">
      <h3 className="text-base font-semibold">Register a 10DLC campaign</h3>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <Label>Brand</Label>
          <select
            value={form.brandId}
            onChange={(e) => setForm({ ...form, brandId: e.target.value })}
            className="h-10 w-full rounded-md border border-(--color-border) bg-(--color-bg) px-3 text-sm"
          >
            {brands.map((b) => (
              <option key={b.brandId} value={b.brandId}>{b.legalName}</option>
            ))}
          </select>
        </div>
        <div>
          <Label>Use case</Label>
          <select
            value={form.useCase}
            onChange={(e) => setForm({ ...form, useCase: e.target.value as typeof form.useCase })}
            className="h-10 w-full rounded-md border border-(--color-border) bg-(--color-bg) px-3 text-sm"
          >
            {USE_CASES.map((u) => (
              <option key={u} value={u}>{u}</option>
            ))}
          </select>
        </div>
      </div>
      <div>
        <Label>Description</Label>
        <Textarea
          rows={3}
          value={form.description}
          onChange={(e) => setForm({ ...form, description: e.target.value })}
          placeholder="What kind of messages will this campaign send?"
        />
      </div>
      <div>
        <Label>Sample messages (one per line, 1–5)</Label>
        <Textarea
          rows={4}
          value={form.sampleMessages}
          onChange={(e) => setForm({ ...form, sampleMessages: e.target.value })}
          placeholder={'Your code is 123456.\nReminder: your appt is tomorrow at 3pm.'}
          className="font-mono text-xs"
        />
      </div>
      <div>
        <Label>Opt-in workflow</Label>
        <Textarea
          rows={2}
          value={form.optInWorkflow}
          onChange={(e) => setForm({ ...form, optInWorkflow: e.target.value })}
          placeholder="Where do users consent? E.g., checkout checkbox + double-opt-in email."
        />
      </div>
      <div>
        <Label>HELP response</Label>
        <Input value={form.helpMessage} onChange={(e) => setForm({ ...form, helpMessage: e.target.value })} />
      </div>
      <div className="flex justify-end gap-2">
        <Button variant="outline" onClick={onCancel}>Cancel</Button>
        <Button onClick={() => create.mutate()} disabled={create.isPending || !form.description.trim()}>
          {create.isPending ? 'Submitting…' : 'Submit to TCR'}
        </Button>
      </div>
    </section>
  );
}
