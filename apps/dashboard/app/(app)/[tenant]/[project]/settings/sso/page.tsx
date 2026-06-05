'use client';

// SSO config — tenant-level. Lists existing connections + lets an admin
// add SAML/OIDC. Google/Microsoft work without per-tenant config (they're
// platform-level OAuth apps); tenants only configure SSO when they want
// their workforce IdP (Okta, Auth0, Entra ID) to be the only auth path.

import { use, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Plus, ShieldCheck, Trash2, X } from 'lucide-react';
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
    <div className="space-y-5">
      <header className="flex items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">SSO</h1>
          <p className="text-sm text-(--color-fg-muted)">
            Single sign-on for the dashboard. Email-domain matching auto-routes users on login —
            anyone with an email at a configured domain is forced through that IdP.
          </p>
        </div>
        <Button onClick={() => setShowAdd(true)}>
          <Plus className="size-4" />
          Add SSO
        </Button>
      </header>

      {showAdd ? (
        <AddSsoCard
          tenantId={tenantId}
          onClose={() => setShowAdd(false)}
          onAdded={() => qc.invalidateQueries({ queryKey: ['sso', tenantId] })}
        />
      ) : null}

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated)">
        {list.isLoading ? (
          <p className="px-5 py-6 text-sm text-(--color-fg-muted)">Loading…</p>
        ) : (list.data ?? []).length === 0 ? (
          <div className="px-5 py-10 text-center">
            <ShieldCheck className="size-8 mx-auto text-(--color-fg-muted)" />
            <p className="mt-3 text-sm font-medium">No SSO connections yet</p>
            <p className="text-xs text-(--color-fg-muted) max-w-sm mx-auto">
              Google and Microsoft work platform-wide without per-tenant config. Add a connection
              here only when you want to enforce your own IdP for this tenant's workforce.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-(--color-border)">
            {list.data!.map((s) => (
              <article
                key={s.id}
                className="px-5 py-4 grid grid-cols-[1fr_auto_auto_auto_auto] gap-4 items-center"
              >
                <div className="min-w-0">
                  <p className="font-medium">{s.name} <span className="text-xs text-(--color-fg-muted)">({s.protocol})</span></p>
                  <p className="text-xs text-(--color-fg-muted)">
                    Domain hint:{' '}
                    {s.domainHint ? (
                      <code className="font-mono">{s.domainHint}</code>
                    ) : (
                      <span>not set</span>
                    )}
                  </p>
                </div>
                <span
                  className={cn(
                    'rounded-full px-2 py-0.5 text-[11px] font-medium',
                    s.status === 'ACTIVE'
                      ? 'bg-(--color-success)/15 text-(--color-success)'
                      : s.status === 'TESTING'
                      ? 'bg-(--color-brand-500)/15 text-(--color-brand-500)'
                      : 'bg-(--color-bg-muted)',
                  )}
                >
                  {STATUS_LABELS[s.status]}
                </span>
                <span
                  className={cn(
                    'rounded-full px-2 py-0.5 text-[11px] font-medium',
                    s.enforced
                      ? 'bg-(--color-danger)/15 text-(--color-danger)'
                      : 'bg-(--color-bg-muted)',
                  )}
                >
                  {s.enforced ? 'enforced' : 'not enforced'}
                </span>
                <div className="flex gap-2">
                  <select
                    value={s.status}
                    onChange={(e) => updateStatus.mutate({ id: s.id, status: e.target.value as SsoConfig['status'] })}
                    className="h-8 rounded-md border border-(--color-border) bg-(--color-bg) px-2 text-xs"
                  >
                    <option value="TESTING">Testing</option>
                    <option value="ACTIVE">Active</option>
                    <option value="DISABLED">Disabled</option>
                  </select>

                  <Button
                    variant="outline"
                    size="sm"
                    disabled={s.status !== 'ACTIVE'}
                    onClick={() => enforceSso.mutate({ id: s.id, enforce: !s.enforced })}
                  >
                    {s.enforced ? 'Unenforce' : 'Enforce'}
                  </Button>
                </div>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => {
                    if (window.confirm('Delete this SSO connection?')) remove.mutate(s.id);
                  }}
                  aria-label="Delete connection"
                >
                  <Trash2 className="size-4 text-(--color-danger)" />
                </Button>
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
    <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5 relative space-y-3">
      <Button
        variant="ghost"
        size="icon"
        className="absolute top-3 right-3"
        onClick={onClose}
        aria-label="Close"
      >
        <X className="size-4" />
      </Button>
      <h2 className="text-base font-semibold">Add SSO connection</h2>
      <div className="grid grid-cols-3 gap-3">
        <div className="col-span-2">
          <Label htmlFor="sname">Name</Label>
          <Input
            id="sname"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Okta or Google Workspace"
          />
        </div>
        <div>
          <Label htmlFor="sprotocol">Protocol</Label>
          <select
            id="sprotocol"
            value={protocol}
            onChange={(e) => setProtocol(e.target.value as 'SAML' | 'OIDC')}
            className="h-10 w-full rounded-md border border-(--color-border) bg-(--color-bg) px-3 text-sm"
          >
            <option value="SAML">SAML 2.0</option>
            <option value="OIDC">OIDC (OpenID Connect)</option>
          </select>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <div>
          <Label htmlFor="sdom" hint="Auto-routes users with this email domain.">
            Email domain
          </Label>
          <Input
            id="sdom"
            value={domainHint}
            onChange={(e) => setDomainHint(e.target.value)}
            placeholder="acme.com"
          />
        </div>
      </div>

      {protocol === 'SAML' ? (
        <div className="space-y-3">
          <div>
            <Label htmlFor="idpUrl">IdP Metadata URL</Label>
            <Input
              id="idpUrl"
              value={idpMetadataUrl}
              onChange={(e) => setIdpMetadataUrl(e.target.value)}
              placeholder="https://example.okta.com/app/.../sso/saml/metadata"
            />
          </div>
          <div>
            <Label htmlFor="idpXml">IdP Metadata XML (alternative to URL)</Label>
            <Textarea
              id="idpXml"
              value={idpMetadataXml}
              onChange={(e) => setIdpMetadataXml(e.target.value)}
              placeholder="<md:EntityDescriptor ..."
            />
          </div>
          <div>
            <Label htmlFor="acsUrl">Assertion Consumer Service (ACS) URL override</Label>
            <Input
              id="acsUrl"
              value={assertionConsumerUrl}
              onChange={(e) => setAssertionConsumerUrl(e.target.value)}
              placeholder="https://api.com0.dev/v1/auth/sso/saml/callback"
            />
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          <div>
            <Label htmlFor="issUrl">Issuer URL</Label>
            <Input
              id="issUrl"
              value={issuerUrl}
              onChange={(e) => setIssuerUrl(e.target.value)}
              placeholder="https://accounts.google.com or https://example.auth0.com"
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label htmlFor="cId">Client ID</Label>
              <Input
                id="cId"
                value={clientId}
                onChange={(e) => setClientId(e.target.value)}
                placeholder="your-client-id"
              />
            </div>
            <div>
              <Label htmlFor="cSecret">Client Secret</Label>
              <Input
                id="cSecret"
                type="password"
                value={clientSecret}
                onChange={(e) => setClientSecret(e.target.value)}
                placeholder="your-client-secret"
              />
            </div>
          </div>
        </div>
      )}

      {error ? <p className="text-xs text-(--color-danger) mt-1">{error}</p> : null}
      
      <div className="flex justify-end gap-2">
        <Button variant="outline" onClick={onClose}>Cancel</Button>
        <Button onClick={() => create.mutate()} disabled={create.isPending}>
          {create.isPending ? 'Adding…' : 'Add connection'}
        </Button>
      </div>
    </section>
  );
}
