'use client';

import { use } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  CheckCircle2,
  AlertTriangle,
  XCircle,
  FileText,
  Globe,
  ShieldCheck,
  ExternalLink,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { api, Com0Error } from '@/lib/api/client';
import { cn } from '@/lib/utils';

type Tier = 'STANDARD' | 'HIPAA' | 'PCI' | 'FEDRAMP';
type Residency = 'US' | 'EU' | 'IN' | 'AP';

interface ComplianceDocument {
  id: string;
  title: string;
  description: string;
  kind: string;
  href: string;
  requiresTier?: Tier;
  revision: string;
  updatedAt: string;
}
interface SubProcessor {
  vendor: string;
  purpose: string;
  region: string;
  dataClass: 'PII' | 'CONTENT' | 'METADATA' | 'BILLING' | 'AUTH';
  dpaUrl?: string;
}
interface Signal {
  id: string;
  label: string;
  status: 'OK' | 'WARN' | 'ERROR';
  detail: string;
}
interface Posture {
  tenant: { id: string; name: string; region: string; dataResidency: Residency; complianceTiers: Tier[] };
  signals: Signal[];
  documents: ComplianceDocument[];
  subProcessors: SubProcessor[];
  toggles: {
    messageRetentionDays: number;
    auditRetentionDays: number;
    redactPiiInLogs: boolean;
    redactPiiInAnalytics: boolean;
    requireMfaAdmins: boolean;
    pinDataRegion: boolean;
  };
}

const RESIDENCY_LABEL: Record<Residency, string> = {
  US: 'United States (us-east-1)',
  EU: 'European Union (eu-west-1)',
  IN: 'India (ap-south-1)',
  AP: 'Asia-Pacific (ap-southeast-1)',
};

const OPTIONAL_TIERS: { tier: Tier; label: string; description: string }[] = [
  { tier: 'HIPAA', label: 'HIPAA', description: 'BAA required. Isolates PHI; redacts content from logs/analytics.' },
  { tier: 'PCI', label: 'PCI DSS', description: 'Inbound message scrubbing for cardholder data; SAQ-A scope.' },
  { tier: 'FEDRAMP', label: 'FedRAMP Moderate', description: 'GovCloud deployment; full NIST 800-53 control inventory.' },
];

export default function CompliancePage({
  params,
}: {
  params: Promise<{ tenant: string; project: string }>;
}) {
  const { tenant } = use(params);
  const tenantId = tenant;
  const qc = useQueryClient();

  const posture = useQuery<Posture>({
    queryKey: ['compliance', tenantId],
    queryFn: () =>
      api<Posture>({ method: 'GET', path: `/v1/tenants/${tenantId}/compliance` }),
  });

  const updateToggles = useMutation({
    mutationFn: (patch: Partial<Posture['toggles']>) =>
      api<Posture>({
        method: 'PATCH',
        path: `/v1/tenants/${tenantId}/compliance/toggles`,
        body: patch,
      }),
    onSuccess: (next) => {
      qc.setQueryData(['compliance', tenantId], next);
      toast.success('Compliance settings saved');
    },
    onError: (err) => toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  const setResidency = useMutation({
    mutationFn: (residency: Residency) =>
      api<Posture>({
        method: 'POST',
        path: `/v1/tenants/${tenantId}/compliance/residency`,
        body: { residency },
      }),
    onSuccess: (next) => {
      qc.setQueryData(['compliance', tenantId], next);
      toast.success('Data residency updated. Re-residency window has started.');
    },
    onError: (err) => toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  const setTiers = useMutation({
    mutationFn: (tiers: Tier[]) =>
      api<Posture>({
        method: 'POST',
        path: `/v1/tenants/${tenantId}/compliance/tiers`,
        body: { tiers },
      }),
    onSuccess: (next) => {
      qc.setQueryData(['compliance', tenantId], next);
      toast.success('Compliance tiers updated');
    },
    onError: (err) => toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  const data = posture.data;
  const toggleTier = (tier: Tier) => {
    if (!data) return;
    const next = data.tenant.complianceTiers.includes(tier)
      ? data.tenant.complianceTiers.filter((t) => t !== tier)
      : [...data.tenant.complianceTiers, tier];
    setTiers.mutate(next.filter((t) => t !== 'STANDARD') as Tier[]);
  };

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-semibold">Compliance vault</h1>
        <p className="text-sm text-(--color-fg-muted)">
          Self-serve evidence pack — DPA, BAA, SOC 2, sub-processors, residency, and tenant
          posture signals. Closes 80% of security questionnaires without an email round-trip.
        </p>
      </header>

      {posture.isLoading || !data ? (
        <p className="text-sm text-(--color-fg-muted)">Loading compliance posture…</p>
      ) : (
        <>
          <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5 space-y-4">
            <div className="flex items-center gap-2">
              <ShieldCheck className="size-4 text-(--color-brand-600)" />
              <h2 className="text-base font-semibold">Posture signals</h2>
              <span className="text-xs text-(--color-fg-muted) ml-auto">
                {countByStatus(data.signals, 'OK')} green ·{' '}
                {countByStatus(data.signals, 'WARN')} warn ·{' '}
                {countByStatus(data.signals, 'ERROR')} error
              </span>
            </div>
            <ul className="space-y-2">
              {data.signals.map((s) => (
                <li
                  key={s.id}
                  className={cn(
                    'rounded-lg border p-3 flex items-start gap-3',
                    s.status === 'OK'
                      ? 'border-(--color-success)/30 bg-(--color-success)/5'
                      : s.status === 'WARN'
                        ? 'border-(--color-warning)/30 bg-(--color-warning)/5'
                        : 'border-(--color-danger)/30 bg-(--color-danger)/5',
                  )}
                >
                  <SignalIcon status={s.status} />
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium">{s.label}</p>
                    <p className="text-xs text-(--color-fg-muted) mt-0.5">{s.detail}</p>
                  </div>
                </li>
              ))}
            </ul>
          </section>

          <section className="grid gap-4 md:grid-cols-2">
            <div className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5 space-y-4">
              <div className="flex items-center gap-2">
                <Globe className="size-4 text-(--color-fg-muted)" />
                <h2 className="text-base font-semibold">Data residency</h2>
              </div>
              <p className="text-xs text-(--color-fg-muted)">
                Home region for new tenant data. Existing data migrates asynchronously after a
                change; expect a re-residency window before enforcement is total.
              </p>
              <div className="space-y-1.5">
                {(['US', 'EU', 'IN', 'AP'] as Residency[]).map((r) => (
                  <label
                    key={r}
                    className={cn(
                      'flex items-center gap-2 rounded-md border px-3 py-2 cursor-pointer text-sm',
                      data.tenant.dataResidency === r
                        ? 'border-(--color-brand-600) bg-(--color-brand-600)/5'
                        : 'border-(--color-border) hover:bg-(--color-bg-muted)',
                    )}
                  >
                    <input
                      type="radio"
                      name="residency"
                      checked={data.tenant.dataResidency === r}
                      onChange={() => setResidency.mutate(r)}
                      disabled={setResidency.isPending}
                    />
                    <span>{RESIDENCY_LABEL[r]}</span>
                  </label>
                ))}
              </div>
            </div>

            <div className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5 space-y-4">
              <h2 className="text-base font-semibold">Compliance tiers</h2>
              <p className="text-xs text-(--color-fg-muted)">
                STANDARD is always active. Higher tiers require an executed addendum and apply
                stricter handling of message content + logs.
              </p>
              <div className="space-y-2">
                {OPTIONAL_TIERS.map((t) => {
                  const active = data.tenant.complianceTiers.includes(t.tier);
                  return (
                    <div
                      key={t.tier}
                      className={cn(
                        'rounded-md border p-3 flex items-start gap-3',
                        active ? 'border-(--color-brand-600) bg-(--color-brand-600)/5' : 'border-(--color-border)',
                      )}
                    >
                      <input
                        type="checkbox"
                        className="mt-1"
                        checked={active}
                        onChange={() => toggleTier(t.tier)}
                        disabled={setTiers.isPending}
                      />
                      <div>
                        <p className="text-sm font-medium">{t.label}</p>
                        <p className="text-xs text-(--color-fg-muted)">{t.description}</p>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </section>

          <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5 space-y-4">
            <h2 className="text-base font-semibold">Tenant toggles</h2>
            <div className="grid gap-3 md:grid-cols-2">
              <ToggleRow
                label="Redact PII in logs"
                checked={data.toggles.redactPiiInLogs}
                onToggle={(v) => updateToggles.mutate({ redactPiiInLogs: v })}
                hint="Mask phone + email in observability logs before egress."
              />
              <ToggleRow
                label="Redact PII in analytics"
                checked={data.toggles.redactPiiInAnalytics}
                onToggle={(v) => updateToggles.mutate({ redactPiiInAnalytics: v })}
                hint="Strip recipient identifiers from ClickHouse rows. Required for HIPAA tenants."
              />
              <ToggleRow
                label="Require MFA for admins"
                checked={data.toggles.requireMfaAdmins}
                onToggle={(v) => updateToggles.mutate({ requireMfaAdmins: v })}
                hint="ADMIN + SUPERADMIN must complete TOTP on sign-in."
              />
              <ToggleRow
                label="Pin data to home region"
                checked={data.toggles.pinDataRegion}
                onToggle={(v) => updateToggles.mutate({ pinDataRegion: v })}
                hint="Disable cross-region replication; data does not leave the home region."
              />
              <NumberRow
                label="Message retention (days)"
                value={data.toggles.messageRetentionDays}
                min={7}
                max={3650}
                onCommit={(v) => updateToggles.mutate({ messageRetentionDays: v })}
                hint="After this many days, message bodies are dropped from the partitioned tables."
              />
              <NumberRow
                label="Audit retention (days)"
                value={data.toggles.auditRetentionDays}
                min={30}
                max={3650}
                onCommit={(v) => updateToggles.mutate({ auditRetentionDays: v })}
                hint="SOC 2 evidence period. Default 365d covers a full audit window."
              />
            </div>
          </section>

          <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated)">
            <header className="px-5 py-4 border-b border-(--color-border)">
              <h2 className="text-base font-semibold">Documents</h2>
              <p className="text-xs text-(--color-fg-muted)">
                Versioned legal + security artifacts. Each document is pinned to a revision so
                your DPA references a known state.
              </p>
            </header>
            <ul className="divide-y divide-(--color-border)">
              {data.documents.map((d) => (
                <li key={d.id} className="px-5 py-3 flex items-start justify-between gap-4">
                  <div className="flex items-start gap-3 min-w-0">
                    <FileText className="size-4 mt-0.5 text-(--color-fg-muted)" />
                    <div className="min-w-0">
                      <p className="text-sm font-medium">
                        {d.title}{' '}
                        <span className="text-xs text-(--color-fg-muted) font-normal">
                          rev {d.revision}
                        </span>
                      </p>
                      <p className="text-xs text-(--color-fg-muted) mt-0.5">{d.description}</p>
                    </div>
                  </div>
                  <Button asChild size="sm" variant="outline">
                    <a href={d.href} target="_blank" rel="noreferrer">
                      Open <ExternalLink className="size-3 ml-1" />
                    </a>
                  </Button>
                </li>
              ))}
            </ul>
          </section>

          <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated)">
            <header className="px-5 py-4 border-b border-(--color-border)">
              <h2 className="text-base font-semibold">Sub-processors</h2>
              <p className="text-xs text-(--color-fg-muted)">
                Third parties that may access tenant data. We give 30 days' notice before adding
                a new sub-processor — subscribe via your billing email to receive notifications.
              </p>
            </header>
            <table className="w-full text-sm">
              <thead className="text-xs uppercase tracking-wider text-(--color-fg-muted)">
                <tr>
                  <th className="px-5 py-2 text-left">Vendor</th>
                  <th className="px-5 py-2 text-left">Purpose</th>
                  <th className="px-5 py-2 text-left">Region</th>
                  <th className="px-5 py-2 text-left">Data class</th>
                  <th className="px-5 py-2" />
                </tr>
              </thead>
              <tbody className="divide-y divide-(--color-border)">
                {data.subProcessors.map((p) => (
                  <tr key={p.vendor}>
                    <td className="px-5 py-2 font-medium">{p.vendor}</td>
                    <td className="px-5 py-2 text-(--color-fg-muted)">{p.purpose}</td>
                    <td className="px-5 py-2 text-(--color-fg-muted)">{p.region}</td>
                    <td className="px-5 py-2">
                      <span className="rounded-full bg-(--color-bg-muted) px-2 py-0.5 text-[11px] font-medium">
                        {p.dataClass}
                      </span>
                    </td>
                    <td className="px-5 py-2 text-right">
                      {p.dpaUrl ? (
                        <a
                          href={p.dpaUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="text-xs text-(--color-brand-600) hover:underline"
                        >
                          DPA →
                        </a>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        </>
      )}
    </div>
  );
}

function SignalIcon({ status }: { status: Signal['status'] }) {
  if (status === 'OK') return <CheckCircle2 className="size-4 mt-0.5 text-(--color-success)" />;
  if (status === 'WARN') return <AlertTriangle className="size-4 mt-0.5 text-(--color-warning)" />;
  return <XCircle className="size-4 mt-0.5 text-(--color-danger)" />;
}

function countByStatus(signals: Signal[], status: Signal['status']): number {
  return signals.filter((s) => s.status === status).length;
}

function ToggleRow({
  label,
  checked,
  onToggle,
  hint,
}: {
  label: string;
  checked: boolean;
  onToggle: (v: boolean) => void;
  hint: string;
}) {
  return (
    <label className="flex items-start gap-3 rounded-md border border-(--color-border) p-3 cursor-pointer">
      <input
        type="checkbox"
        className="mt-1"
        checked={checked}
        onChange={(e) => onToggle(e.target.checked)}
      />
      <div>
        <p className="text-sm font-medium">{label}</p>
        <p className="text-xs text-(--color-fg-muted) mt-0.5">{hint}</p>
      </div>
    </label>
  );
}

function NumberRow({
  label,
  value,
  min,
  max,
  hint,
  onCommit,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  hint: string;
  onCommit: (v: number) => void;
}) {
  return (
    <div className="rounded-md border border-(--color-border) p-3">
      <p className="text-sm font-medium">{label}</p>
      <p className="text-xs text-(--color-fg-muted) mb-2">{hint}</p>
      <input
        type="number"
        defaultValue={value}
        min={min}
        max={max}
        onBlur={(e) => {
          const v = Number(e.target.value);
          if (Number.isFinite(v) && v >= min && v <= max && v !== value) onCommit(v);
        }}
        className="h-9 w-32 rounded-md border border-(--color-border) bg-(--color-bg) px-2 text-sm tabular-nums"
      />
    </div>
  );
}
