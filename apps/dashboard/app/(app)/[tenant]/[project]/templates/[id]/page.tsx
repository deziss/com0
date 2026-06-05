'use client';

import { use, useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useQuery as useApolloQuery } from '@apollo/client';
import { toast } from 'sonner';
import { Eye, Save } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input, Label } from '@/components/ui/input';
import { JsonEditor } from '@/components/compose/json-editor';
import { HSMStatusPanel } from '@/components/templates/hsm-status-panel';
import { api, Com0Error } from '@/lib/api/client';
import { cn } from '@/lib/utils';
import { PROJECT_BY_SLUG } from '@/lib/gql/queries';

interface TemplateVersion {
  id: string;
  version: number;
  variantsJson: Record<string, unknown>;
  engine: 'HANDLEBARS' | 'LIQUID' | 'MJML';
  createdAt: string;
}

interface Template {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  status: 'DRAFT' | 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED' | 'ARCHIVED';
  activeVersionId: string | null;
  versions: TemplateVersion[];
}

const PREVIEW_CHANNELS = ['EMAIL', 'SMS', 'PUSH', 'WHATSAPP'] as const;

export default function TemplateEditorPage({
  params,
}: {
  params: Promise<{ tenant: string; project: string; id: string }>;
}) {
  const { tenant, project, id } = use(params);
  const qc = useQueryClient();

  const { data: projectData } = useApolloQuery<{ project: { id: string } | null }>(PROJECT_BY_SLUG, {
    variables: { tenantId: tenant, slug: project },
  });
  const projectId = projectData?.project?.id;

  const tpl = useQuery<Template>({
    queryKey: ['template', tenant, projectId, id],
    enabled: Boolean(projectId),
    queryFn: () =>
      api<Template>({
        method: 'GET',
        path: `/v1/tenants/${tenant}/projects/${projectId}/templates/${id}`,
      }),
  });

  const active = useMemo(() => {
    if (!tpl.data) return null;
    return (
      tpl.data.versions.find((v) => v.id === tpl.data?.activeVersionId) ??
      tpl.data.versions[0] ??
      null
    );
  }, [tpl.data]);

  const [variants, setVariants] = useState<Record<string, unknown>>({});
  const [variantsValid, setVariantsValid] = useState(true);

  useEffect(() => {
    if (active) setVariants((active.variantsJson as Record<string, unknown>) ?? {});
  }, [active]);

  const saveAndActivate = useMutation({
    mutationFn: () => {
      if (!projectId) throw new Error('Project ID not resolved yet');
      return api<TemplateVersion>({
        method: 'POST',
        path: `/v1/tenants/${tenant}/projects/${projectId}/templates/${id}/versions`,
        body: { variants, activate: true },
      });
    },
    onSuccess: () => {
      toast.success('Saved as new version + activated');
      qc.invalidateQueries({ queryKey: ['template', tenant, projectId, id] });
    },
    onError: (err) =>
      toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  const activateExisting = useMutation({
    mutationFn: (versionId: string) => {
      if (!projectId) throw new Error('Project ID not resolved yet');
      return api({
        method: 'POST',
        path: `/v1/tenants/${tenant}/projects/${projectId}/templates/${id}/versions/${versionId}/activate`,
      });
    },
    onSuccess: () => {
      toast.success('Version activated');
      qc.invalidateQueries({ queryKey: ['template', tenant, projectId, id] });
    },
  });

  // WhatsApp HSM submission. Only relevant when the active version has a
  // WHATSAPP variant — we still expose the button on every template and
  // let the server reject if it's not applicable, since that error is the
  // most useful prod feedback when someone forgot to add the variant.
  const submitWA = useMutation({
    mutationFn: () => {
      if (!projectId) throw new Error('Project ID not resolved yet');
      return api<{ status: string; metaTemplateId: string | null }>({
        method: 'POST',
        path: `/v1/tenants/${tenant}/projects/${projectId}/templates/${id}/whatsapp/submit`,
      });
    },
    onSuccess: (out) => {
      toast.success(
        out.metaTemplateId
          ? `Submitted to Meta (${out.metaTemplateId.slice(0, 12)}…)`
          : 'Marked PENDING locally — connect Meta credentials to submit upstream',
      );
      qc.invalidateQueries({ queryKey: ['template', tenant, projectId, id] });
    },
    onError: (err) =>
      toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  const pollWA = useMutation({
    mutationFn: () => {
      if (!projectId) throw new Error('Project ID not resolved yet');
      return api<{ status: string; metaTemplateId: string | null; rejectedReason?: string }>({
        method: 'GET',
        path: `/v1/tenants/${tenant}/projects/${projectId}/templates/${id}/whatsapp/status`,
      });
    },
    onSuccess: (out) => {
      if (out.rejectedReason) {
        toast.error(`Rejected: ${out.rejectedReason}`);
      } else {
        toast.success(`Status: ${out.status}`);
      }
      qc.invalidateQueries({ queryKey: ['template', tenant, projectId, id] });
    },
  });

  const [previewChannel, setPreviewChannel] = useState<(typeof PREVIEW_CHANNELS)[number]>('EMAIL');
  const [previewVarsText, setPreviewVarsText] = useState('{\n  "firstName": "Alex"\n}');
  const [preview, setPreview] = useState<unknown>(null);

  const renderPreview = useMutation({
    mutationFn: () => {
      if (!projectId) throw new Error('Project ID not resolved yet');
      return api<unknown>({
        method: 'POST',
        path: `/v1/tenants/${tenant}/projects/${projectId}/templates/${id}/render`,
        body: {
          channel: previewChannel,
          variables: JSON.parse(previewVarsText) as Record<string, unknown>,
        },
      });
    },
    onSuccess: (result) => setPreview(result),
    onError: (err) =>
      toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  if (tpl.isLoading || !tpl.data) {
    return <p className="text-sm text-(--color-fg-muted)">Loading…</p>;
  }
  const t = tpl.data;

  return (
    <div className="space-y-5">
      <header className="flex items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">{t.name}</h1>
          <p className="text-sm text-(--color-fg-muted)">
            <code className="font-mono text-xs bg-(--color-bg-muted) px-1.5 py-0.5 rounded">{t.slug}</code>
            {' · '}
            <span
              className={cn(
                'rounded-full px-2 py-0.5 text-xs',
                t.status === 'APPROVED'
                  ? 'bg-(--color-success)/15 text-(--color-success)'
                  : 'bg-(--color-bg-muted)',
              )}
            >
              {t.status}
            </span>
            {active ? <span className="ml-2 text-xs">Active: v{active.version}</span> : null}
          </p>
        </div>
        <div className="flex gap-2">
          <Button
            variant="outline"
            onClick={() => renderPreview.mutate()}
            disabled={renderPreview.isPending}
          >
            <Eye className="size-4" />
            {renderPreview.isPending ? 'Rendering…' : 'Preview'}
          </Button>
          <Button
            onClick={() => saveAndActivate.mutate()}
            disabled={!variantsValid || saveAndActivate.isPending}
          >
            <Save className="size-4" />
            {saveAndActivate.isPending ? 'Saving…' : 'Save + activate'}
          </Button>
          {hasWhatsAppVariant(variants) ? (
            <>
              <Button
                variant="outline"
                onClick={() => submitWA.mutate()}
                disabled={submitWA.isPending || t.status === 'PENDING_APPROVAL'}
                title="Submit the active version to Meta for HSM approval"
              >
                {submitWA.isPending ? 'Submitting…' : 'Submit to Meta'}
              </Button>
              <Button
                variant="ghost"
                onClick={() => pollWA.mutate()}
                disabled={pollWA.isPending}
                title="Refresh approval status from Meta"
              >
                {pollWA.isPending ? 'Polling…' : 'Refresh status'}
              </Button>
            </>
          ) : null}
        </div>
      </header>

      <div className="grid grid-cols-[1fr_400px] gap-4">
        <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5 space-y-3">
          <header>
            <h2 className="text-base font-semibold">Variants</h2>
            <p className="text-xs text-(--color-fg-muted)">
              Saving creates a new immutable version and activates it. Past versions stay
              addressable for audit + rollback.
            </p>
          </header>
          <JsonEditor
            value={variants}
            onChange={(next, _t, ok) => {
              setVariantsValid(ok);
              if (ok) setVariants(next as Record<string, unknown>);
            }}
            rows={26}
          />
        </section>

        <aside className="space-y-4">
          {tpl.data && hasWhatsAppVariant(active?.variantsJson ?? {}) ? (
            <HSMStatusPanel tenantId={tenant} projectId={projectId || ''} templateId={id} />
          ) : null}

          <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-4 space-y-3">
            <header>
              <h2 className="text-sm font-semibold">Preview</h2>
            </header>
            <div className="grid grid-cols-2 gap-2">
              <select
                value={previewChannel}
                onChange={(e) => setPreviewChannel(e.target.value as typeof previewChannel)}
                className="h-9 rounded-md border border-(--color-border) bg-(--color-bg) px-2 text-sm"
              >
                {PREVIEW_CHANNELS.map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
              <Button
                variant="ghost"
                onClick={() => renderPreview.mutate()}
                disabled={renderPreview.isPending}
              >
                Run
              </Button>
            </div>
            <div>
              <Label htmlFor="pvars" hint="Sample values used to render. JSON.">Variables</Label>
              <textarea
                id="pvars"
                rows={6}
                value={previewVarsText}
                onChange={(e) => setPreviewVarsText(e.target.value)}
                className="w-full font-mono text-xs rounded-md border border-(--color-border) bg-(--color-bg) p-2"
              />
            </div>
            {preview ? (
              <pre className="text-xs font-mono bg-(--color-bg) border border-(--color-border) rounded-md p-2 overflow-auto max-h-72">
                {JSON.stringify(preview, null, 2)}
              </pre>
            ) : (
              <p className="text-xs text-(--color-fg-muted)">
                Click Run to see the rendered output for the selected channel.
              </p>
            )}
          </section>

          <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-4">
            <header className="mb-2">
              <h2 className="text-sm font-semibold">Versions</h2>
            </header>
            <ul className="divide-y divide-(--color-border) -mx-2">
              {t.versions.map((v) => (
                <li key={v.id} className="px-2 py-2 flex items-center justify-between">
                  <div>
                    <p className="text-sm">v{v.version}</p>
                    <p className="text-[11px] text-(--color-fg-muted)">
                      {new Date(v.createdAt).toLocaleString()}
                    </p>
                  </div>
                  {v.id === t.activeVersionId ? (
                    <span className="text-[11px] rounded-full bg-(--color-success)/15 text-(--color-success) px-2 py-0.5">
                      active
                    </span>
                  ) : (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => activateExisting.mutate(v.id)}
                      disabled={activateExisting.isPending}
                    >
                      Activate
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          </section>
        </aside>
      </div>
    </div>
  );
}

function hasWhatsAppVariant(variants: Record<string, unknown>): boolean {
  return Object.keys(variants).some((k) => k === 'WHATSAPP' || k.startsWith('WHATSAPP.'));
}
