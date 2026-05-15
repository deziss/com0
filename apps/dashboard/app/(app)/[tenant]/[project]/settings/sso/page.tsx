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
  kind: 'SAML' | 'OIDC' | 'GOOGLE' | 'MICROSOFT' | 'KEYCLOAK' | 'AUTH0' | 'LDAP';
  enabled: boolean;
  domainHints: string[];
  configJson: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

const KIND_LABELS: Record<SsoConfig['kind'], string> = {
  SAML: 'SAML 2.0',
  OIDC: 'OIDC (custom issuer)',
  GOOGLE: 'Google Workspace',
  MICROSOFT: 'Microsoft Entra ID',
  KEYCLOAK: 'Keycloak',
  AUTH0: 'Auth0',
  LDAP: 'LDAP',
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
      api<SsoConfig[]>({ method: 'GET', path: `/v1/tenants/${tenantId}/sso-configs` }),
  });

  const remove = useMutation({
    mutationFn: (id: string) =>
      api({ method: 'DELETE', path: `/v1/tenants/${tenantId}/sso-configs/${id}` }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['sso', tenantId] }),
  });

  const toggle = useMutation({
    mutationFn: (s: SsoConfig) =>
      api({
        method: 'PATCH',
        path: `/v1/tenants/${tenantId}/sso-configs/${s.id}`,
        body: { enabled: !s.enabled },
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['sso', tenantId] }),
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
                className="px-5 py-4 grid grid-cols-[1fr_auto_auto_auto] gap-4 items-center"
              >
                <div className="min-w-0">
                  <p className="font-medium">{KIND_LABELS[s.kind]}</p>
                  <p className="text-xs text-(--color-fg-muted)">
                    Domains:{' '}
                    {s.domainHints.length > 0 ? (
                      <code className="font-mono">{s.domainHints.join(', ')}</code>
                    ) : (
                      <span>not set</span>
                    )}
                  </p>
                </div>
                <span
                  className={cn(
                    'rounded-full px-2 py-0.5 text-[11px] font-medium',
                    s.enabled
                      ? 'bg-(--color-success)/15 text-(--color-success)'
                      : 'bg-(--color-bg-muted)',
                  )}
                >
                  {s.enabled ? 'enabled' : 'disabled'}
                </span>
                <Button variant="ghost" size="sm" onClick={() => toggle.mutate(s)}>
                  {s.enabled ? 'Disable' : 'Enable'}
                </Button>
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
  const [kind, setKind] = useState<SsoConfig['kind']>('SAML');
  const [domains, setDomains] = useState('');
  const [config, setConfig] = useState('');
  const [error, setError] = useState<string | null>(null);

  const create = useMutation({
    mutationFn: () => {
      let parsed: Record<string, unknown> = {};
      try {
        parsed = config.trim() ? (JSON.parse(config) as Record<string, unknown>) : {};
      } catch (e) {
        setError((e as Error).message);
        throw e;
      }
      setError(null);
      return api({
        method: 'POST',
        path: `/v1/tenants/${tenantId}/sso-configs`,
        body: {
          kind,
          domainHints: domains
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
          config: parsed,
        },
      });
    },
    onSuccess: () => {
      toast.success('SSO connection added');
      onAdded();
      onClose();
    },
    onError: (err) => toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  const placeholder = useSamlPlaceholder(kind);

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
      <div className="grid grid-cols-2 gap-3">
        <div>
          <Label htmlFor="skind">Kind</Label>
          <select
            id="skind"
            value={kind}
            onChange={(e) => setKind(e.target.value as SsoConfig['kind'])}
            className="h-10 w-full rounded-md border border-(--color-border) bg-(--color-bg) px-3 text-sm"
          >
            <option value="SAML">SAML 2.0</option>
            <option value="OIDC">OIDC (custom issuer)</option>
            <option value="KEYCLOAK">Keycloak</option>
            <option value="AUTH0">Auth0</option>
            <option value="LDAP">LDAP</option>
          </select>
        </div>
        <div>
          <Label htmlFor="sdom" hint="Comma-separated. Auto-routes users with these email domains.">
            Email domains
          </Label>
          <Input
            id="sdom"
            value={domains}
            onChange={(e) => setDomains(e.target.value)}
            placeholder="acme.com, acme-eu.com"
          />
        </div>
      </div>
      <div>
        <Label htmlFor="scfg">Strategy config (JSON)</Label>
        <Textarea
          id="scfg"
          rows={10}
          className="font-mono text-xs"
          value={config}
          onChange={(e) => setConfig(e.target.value)}
          placeholder={placeholder}
        />
        {error ? <p className="text-xs text-(--color-danger) mt-1">{error}</p> : null}
      </div>
      <div className="flex justify-end gap-2">
        <Button variant="outline" onClick={onClose}>Cancel</Button>
        <Button onClick={() => create.mutate()} disabled={create.isPending}>
          {create.isPending ? 'Adding…' : 'Add connection'}
        </Button>
      </div>
    </section>
  );
}

function useSamlPlaceholder(kind: SsoConfig['kind']): string {
  switch (kind) {
    case 'SAML':
      return JSON.stringify(
        {
          entryPoint: 'https://your-idp.example.com/saml/sso',
          issuer: 'com0:tenant:<tenantId>',
          cert: '-----BEGIN CERTIFICATE-----\\n...\\n-----END CERTIFICATE-----',
          attributeMap: { email: 'email', fullName: 'displayName' },
        },
        null,
        2,
      );
    case 'OIDC':
      return JSON.stringify(
        {
          issuer: 'https://your-idp.example.com',
          clientId: 'your-client-id',
          clientSecret: 'your-client-secret',
          scope: 'openid email profile',
        },
        null,
        2,
      );
    default:
      return '{}';
  }
}
