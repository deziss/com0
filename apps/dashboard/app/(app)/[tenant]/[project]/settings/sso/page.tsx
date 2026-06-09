'use client';

// SSO config — tenant-level. Lists existing connections + lets an admin
// add SAML/OIDC. Google/Microsoft work without per-tenant config (they're
// platform-level OAuth apps); tenants only configure SSO when they want
// their workforce IdP (Okta, Auth0, Entra ID) to be the only auth path.

import { use, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Plus, ShieldCheck, Trash2, X, KeyRound, ExternalLink } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input, Label, Textarea } from '@/components/ui/input';
import { api, Com0Error } from '@/lib/api/client';
import { cn } from '@/lib/utils';

interface SsoConfig {
  id: string;
  tenantId: string;
  name: string;
  protocol: 'SAML' | 'OIDC';
  status: 'ACTIVE' | 'TESTING' | 'DISABLED';
  defaultConfig: boolean;
  idpMetadataUrl: string | null;
  spEntityId: string | null;
  assertionConsumerUrl: string | null;
  attributeMap: Record<string, string>;
  issuerUrl: string | null;
  clientId: string | null;
  hasClientSecret: boolean;
  scopes: string[];
  jitProvisioning: boolean;
  jitDefaultRole: string;
  domainHint: string | null;
  enforced: boolean;
  enforcedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

const STATUS_LABELS: Record<SsoConfig['status'], string> = {
  ACTIVE: 'Active',
  TESTING: 'Testing',
  DISABLED: 'Disabled',
};

export default function SsoSettingsPage({
  params,
}: {
  params: Promise<{ tenant: string; project: string }>;
}) {
  const { tenant } = use(params);
  const tenantId = tenant;
  const qc = useQueryClient();
  const [showAdd, setShowAdd] = useState(false);

  const list = useQuery<SsoConfig[]>({
    queryKey: ['sso', tenantId],
    queryFn: () =>
      api<SsoConfig[]>({ method: 'GET', path: `/v1/tenants/${tenantId}/sso` }),
  });

  const remove = useMutation({
    mutationFn: (id: string) =>
      api({ method: 'DELETE', path: `/v1/tenants/${tenantId}/sso/${id}` }),
    onSuccess: () => {
      toast.success('SSO connection removed');
      qc.invalidateQueries({ queryKey: ['sso', tenantId] });
    },
    onError: (err) => toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  const updateStatus = useMutation({
    mutationFn: ({ id, status }: { id: string; status: SsoConfig['status'] }) =>
      api({
        method: 'PATCH',
        path: `/v1/tenants/${tenantId}/sso/${id}`,
        body: { status },
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['sso', tenantId] }),
    onError: (err) => toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  const enforceSso = useMutation({
    mutationFn: ({ id, enforce }: { id: string; enforce: boolean }) =>
      api({
        method: 'POST',
        path: `/v1/tenants/${tenantId}/sso/${id}/${enforce ? 'enforce' : 'unenforce'}`,
      }),
    onSuccess: () => {
      toast.success('SSO enforcement updated');
      qc.invalidateQueries({ queryKey: ['sso', tenantId] });
    },
    onError: (err) => toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  return (
    <div className="space-y-8 animate-in fade-in duration-200">
      <header className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-6 border-b border-(--color-border)">
        <div className="space-y-1">
          <h1 className="text-3xl font-extrabold tracking-tight bg-gradient-to-r from-(--color-brand-600) to-(--color-brand-400) bg-clip-text text-transparent flex items-center gap-2.5">
            <KeyRound className="size-8 text-(--color-brand-600) shrink-0" />
            SSO Configurations
          </h1>
          <p className="text-sm text-(--color-fg-muted)">
            Configure Single Sign-On (SSO) for your tenant. Auto-route workforce authentication based on email domains.
          </p>
        </div>
        <Button onClick={() => setShowAdd(true)} className="shrink-0">
          <Plus className="size-4" />
          Add SSO Connection
        </Button>
      </header>

      {showAdd ? (
        <AddSsoCard
          tenantId={tenantId}
          onClose={() => setShowAdd(false)}
          onAdded={() => qc.invalidateQueries({ queryKey: ['sso', tenantId] })}
        />
      ) : null}

      <section>
        {list.isLoading ? (
          <p className="py-6 text-sm text-(--color-fg-muted)">Loading SSO configurations…</p>
        ) : (list.data ?? []).length === 0 ? (
          <div className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated)/40 backdrop-blur-md px-5 py-12 text-center max-w-2xl mx-auto space-y-4">
            <ShieldCheck className="size-10 mx-auto text-(--color-fg-muted)/70" />
            <div className="space-y-1.5">
              <p className="text-sm font-semibold text-(--color-fg)">No Custom SSO Connections</p>
              <p className="text-xs text-(--color-fg-muted) max-w-md mx-auto leading-relaxed">
                Google and Microsoft Workspace authentication work platform-wide without per-tenant setup. Add a connection here only to enforce your own IdP for this tenant's workforce.
              </p>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4">
            {list.data!.map((s) => (
              <article
                key={s.id}
                className="group relative flex flex-col md:flex-row md:items-center justify-between rounded-xl border border-(--color-border) bg-(--color-bg-elevated)/40 backdrop-blur-md p-5 shadow-sm hover:shadow-md hover:border-(--color-brand-500)/30 hover:scale-[1.005] transition-all duration-300"
              >
                <div className="space-y-1.5">
                  <div className="flex items-center gap-2.5">
                    <h3 className="font-semibold text-(--color-fg) tracking-tight">{s.name}</h3>
                    <span className="inline-flex items-center rounded-md bg-(--color-bg-muted) px-2 py-0.5 text-xs font-semibold text-(--color-fg-muted) border border-(--color-border)/30">
                      {s.protocol}
                    </span>
                  </div>
                  <p className="text-xs text-(--color-fg-muted) flex items-center gap-1.5">
                    <span className="font-medium">Domain hint:</span>
                    {s.domainHint ? (
                      <code className="font-mono bg-(--color-bg-muted) px-1.5 py-0.5 rounded text-(--color-brand-600) text-[11px] border border-(--color-border)/30">
                        {s.domainHint}
                      </code>
                    ) : (
                      <span className="italic">not configured</span>
                    )}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-3 mt-4 md:mt-0">
                  <span
                    className={cn(
                      'rounded-full px-2.5 py-0.5 text-[11px] font-semibold border',
                      s.status === 'ACTIVE'
                        ? 'bg-emerald-500/10 text-emerald-600 border-emerald-500/20'
                        : s.status === 'TESTING'
                        ? 'bg-amber-500/10 text-amber-600 border-amber-500/20'
                        : 'bg-(--color-bg-muted) text-(--color-fg-muted) border-(--color-border)/50',
                    )}
                  >
                    {STATUS_LABELS[s.status]}
                  </span>

                  <span
                    className={cn(
                      'rounded-full px-2.5 py-0.5 text-[11px] font-semibold border',
                      s.enforced
                        ? 'bg-rose-500/10 text-rose-600 border-rose-500/20'
                        : 'bg-(--color-bg-muted) text-(--color-fg-muted) border-(--color-border)/50',
                    )}
                  >
                    {s.enforced ? 'Enforced' : 'Not Enforced'}
                  </span>

                  <div className="flex items-center gap-2">
                    <select
                      value={s.status}
                      onChange={(e) => updateStatus.mutate({ id: s.id, status: e.target.value as SsoConfig['status'] })}
                      className="h-8 rounded-md border border-(--color-border) bg-(--color-bg) px-2 text-xs font-semibold focus:ring-1 focus:ring-(--color-brand-500) outline-none"
                    >
                      <option value="TESTING">Testing</option>
                      <option value="ACTIVE">Active</option>
                      <option value="DISABLED">Disabled</option>
                    </select>

                    <Button
                      variant="outline"
                      size="sm"
                      className="h-8 text-xs font-semibold"
                      disabled={s.status !== 'ACTIVE'}
                      onClick={() => enforceSso.mutate({ id: s.id, enforce: !s.enforced })}
                    >
                      {s.enforced ? 'Unenforce' : 'Enforce'}
                    </Button>

                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8 hover:bg-rose-500/10 hover:text-rose-600 transition-colors"
                      onClick={() => {
                        if (window.confirm('Delete this SSO connection?')) remove.mutate(s.id);
                      }}
                      aria-label="Delete connection"
                    >
                      <Trash2 className="size-4" />
                    </Button>
                  </div>
                </div>
              </article>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

function AddSsoCard({
  tenantId,
  onClose,
  onAdded,
}: {
  tenantId: string;
  onClose: () => void;
  onAdded: () => void;
}) {
  const [name, setName] = useState('');
  const [protocol, setProtocol] = useState<'SAML' | 'OIDC'>('SAML');
  const [domainHint, setDomainHint] = useState('');
  
  // SAML fields
  const [idpMetadataUrl, setIdpMetadataUrl] = useState('');
  const [idpMetadataXml, setIdpMetadataXml] = useState('');
  const [assertionConsumerUrl, setAssertionConsumerUrl] = useState('');

  // OIDC fields
  const [issuerUrl, setIssuerUrl] = useState('');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');

  const [error, setError] = useState<string | null>(null);

  const create = useMutation({
    mutationFn: () => {
      if (!name.trim()) {
        const err = 'Name is required';
        setError(err);
        throw new Error(err);
      }
      setError(null);
      const payload: Record<string, any> = {
        name: name.trim(),
        protocol,
        domainHint: domainHint.trim() || undefined,
      };
      if (protocol === 'SAML') {
        if (idpMetadataUrl.trim()) payload.idpMetadataUrl = idpMetadataUrl.trim();
        if (idpMetadataXml.trim()) payload.idpMetadataXml = idpMetadataXml.trim();
        if (assertionConsumerUrl.trim()) payload.assertionConsumerUrl = assertionConsumerUrl.trim();
      } else {
        if (issuerUrl.trim()) payload.issuerUrl = issuerUrl.trim();
        if (clientId.trim()) payload.clientId = clientId.trim();
        if (clientSecret.trim()) payload.clientSecret = clientSecret.trim();
      }

      return api({
        method: 'POST',
        path: `/v1/tenants/${tenantId}/sso`,
        body: payload,
      });
    },
    onSuccess: () => {
      toast.success('SSO connection added');
      onAdded();
      onClose();
    },
    onError: (err) => toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  return (
    <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated)/40 backdrop-blur-md p-6 relative space-y-4 shadow-md animate-in slide-in-from-top-4 duration-300">
      <Button
        variant="ghost"
        size="icon"
        className="absolute top-4 right-4 h-8 w-8 rounded-lg"
        onClick={onClose}
        aria-label="Close"
      >
        <X className="size-4" />
      </Button>
      
      <div className="space-y-1">
        <h2 className="text-base font-bold text-(--color-fg) tracking-tight">Add SSO Connection</h2>
        <p className="text-xs text-(--color-fg-muted)">Configure your custom identity provider integration.</p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="md:col-span-2 space-y-1.5">
          <Label htmlFor="sname" className="text-xs font-semibold text-(--color-fg-muted)">Name</Label>
          <Input
            id="sname"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Okta, Microsoft Entra, or Google Workspace"
            className="h-10 bg-(--color-bg)/50 border-(--color-border)"
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="sprotocol" className="text-xs font-semibold text-(--color-fg-muted)">Protocol</Label>
          <select
            id="sprotocol"
            value={protocol}
            onChange={(e) => setProtocol(e.target.value as 'SAML' | 'OIDC')}
            className="h-10 w-full rounded-md border border-(--color-border) bg-(--color-bg)/50 px-3 text-sm font-semibold outline-none focus:ring-1 focus:ring-(--color-brand-500)"
          >
            <option value="SAML">SAML 2.0</option>
            <option value="OIDC">OIDC (OpenID Connect)</option>
          </select>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="space-y-1.5">
          <Label htmlFor="sdom" className="text-xs font-semibold text-(--color-fg-muted)">
            Email domain
          </Label>
          <Input
            id="sdom"
            value={domainHint}
            onChange={(e) => setDomainHint(e.target.value)}
            placeholder="acme.com"
            className="h-10 bg-(--color-bg)/50 border-(--color-border)"
          />
          <p className="text-[10px] text-(--color-fg-muted)">Auto-routes workforce login attempts with matching domains.</p>
        </div>
      </div>

      {protocol === 'SAML' ? (
        <div className="space-y-4 pt-2 border-t border-(--color-border)/50">
          <div className="space-y-1.5">
            <Label htmlFor="idpUrl" className="text-xs font-semibold text-(--color-fg-muted)">IdP Metadata URL</Label>
            <Input
              id="idpUrl"
              value={idpMetadataUrl}
              onChange={(e) => setIdpMetadataUrl(e.target.value)}
              placeholder="https://example.okta.com/app/.../sso/saml/metadata"
              className="h-10 bg-(--color-bg)/50 border-(--color-border)"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="idpXml" className="text-xs font-semibold text-(--color-fg-muted)">IdP Metadata XML (alternative to URL)</Label>
            <Textarea
              id="idpXml"
              value={idpMetadataXml}
              onChange={(e) => setIdpMetadataXml(e.target.value)}
              placeholder="<md:EntityDescriptor ..."
              className="bg-(--color-bg)/50 border-(--color-border) min-h-[100px] text-xs font-mono"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="acsUrl" className="text-xs font-semibold text-(--color-fg-muted)">Assertion Consumer Service (ACS) URL override</Label>
            <Input
              id="acsUrl"
              value={assertionConsumerUrl}
              onChange={(e) => setAssertionConsumerUrl(e.target.value)}
              placeholder="https://api.com0.dev/v1/auth/sso/saml/callback"
              className="h-10 bg-(--color-bg)/50 border-(--color-border)"
            />
          </div>
        </div>
      ) : (
        <div className="space-y-4 pt-2 border-t border-(--color-border)/50">
          <div className="space-y-1.5">
            <Label htmlFor="issUrl" className="text-xs font-semibold text-(--color-fg-muted)">Issuer URL</Label>
            <Input
              id="issUrl"
              value={issuerUrl}
              onChange={(e) => setIssuerUrl(e.target.value)}
              placeholder="https://accounts.google.com or https://example.auth0.com"
              className="h-10 bg-(--color-bg)/50 border-(--color-border)"
            />
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <Label htmlFor="cId" className="text-xs font-semibold text-(--color-fg-muted)">Client ID</Label>
              <Input
                id="cId"
                value={clientId}
                onChange={(e) => setClientId(e.target.value)}
                placeholder="your-client-id"
                className="h-10 bg-(--color-bg)/50 border-(--color-border)"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="cSecret" className="text-xs font-semibold text-(--color-fg-muted)">Client Secret</Label>
              <Input
                id="cSecret"
                type="password"
                value={clientSecret}
                onChange={(e) => setClientSecret(e.target.value)}
                placeholder="your-client-secret"
                className="h-10 bg-(--color-bg)/50 border-(--color-border)"
              />
            </div>
          </div>
        </div>
      )}

      {error ? <p className="text-xs text-(--color-danger) mt-1">{error}</p> : null}
      
      <div className="flex justify-end gap-2 pt-2 border-t border-(--color-border)/30">
        <Button variant="outline" onClick={onClose} size="sm">Cancel</Button>
        <Button onClick={() => create.mutate()} disabled={create.isPending} size="sm">
          {create.isPending ? 'Adding…' : 'Add connection'}
        </Button>
      </div>
    </section>
  );
}
