'use client';

import { use, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Copy, Plus, Trash2, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input, Label } from '@/components/ui/input';
import { api, Com0Error } from '@/lib/api/client';
import { cn } from '@/lib/utils';

const ROLES = ['SUPERADMIN', 'ADMIN', 'DEVELOPER', 'OPERATOR', 'VIEWER', 'BILLING'] as const;
type Role = (typeof ROLES)[number];

const ROLE_HINTS: Record<Role, string> = {
  SUPERADMIN: 'Full control. Can transfer ownership.',
  ADMIN: 'Manage tenant + members + billing.',
  DEVELOPER: 'Read/write API + projects.',
  OPERATOR: 'Send messages + manage templates.',
  VIEWER: 'Read-only across the tenant.',
  BILLING: 'Billing-only access.',
};

interface Member {
  userId: string;
  role: Role;
  acceptedAt: string | null;
  createdAt: string;
  user: {
    id: string;
    email: string;
    fullName: string | null;
    avatarUrl: string | null;
    lastLoginAt: string | null;
    createdAt: string;
  };
}

export default function TeamPage({
  params,
}: {
  params: Promise<{ tenant: string; project: string }>;
}) {
  const { tenant } = use(params);
  const tenantId = tenant;
  const qc = useQueryClient();

  const list = useQuery<Member[]>({
    queryKey: ['team', tenantId],
    queryFn: () => api<Member[]>({ method: 'GET', path: `/v1/tenants/${tenantId}/team` }),
  });

  const [showInvite, setShowInvite] = useState(false);
  const [claimUrl, setClaimUrl] = useState<string | null>(null);

  const remove = useMutation({
    mutationFn: (userId: string) =>
      api({ method: 'DELETE', path: `/v1/tenants/${tenantId}/team/${userId}` }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['team', tenantId] }),
    onError: (err) => toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  const changeRole = useMutation({
    mutationFn: ({ userId, role }: { userId: string; role: Role }) =>
      api({
        method: 'PATCH',
        path: `/v1/tenants/${tenantId}/team/${userId}/role`,
        body: { role },
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['team', tenantId] }),
  });

  return (
    <div className="space-y-5">
      <header className="flex items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Team</h1>
          <p className="text-sm text-(--color-fg-muted)">
            Tenant-wide membership. Per-project ACLs land alongside SSO + SAML.
          </p>
        </div>
        <Button onClick={() => setShowInvite(true)}>
          <Plus className="size-4" />
          Invite member
        </Button>
      </header>

      {showInvite ? (
        <InviteCard
          tenantId={tenantId}
          onClose={() => setShowInvite(false)}
          onInvited={(url) => {
            setClaimUrl(url);
            qc.invalidateQueries({ queryKey: ['team', tenantId] });
          }}
        />
      ) : null}

      {claimUrl ? (
        <div className="rounded-lg border border-(--color-warning) bg-(--color-warning)/5 p-4 space-y-2">
          <p className="text-sm font-medium">Send this claim link to the invitee</p>
          <div className="flex items-center gap-2">
            <code className="flex-1 rounded-md bg-(--color-bg) border border-(--color-border) px-3 py-2 text-xs font-mono break-all">
              {claimUrl}
            </code>
            <Button
              variant="outline"
              size="icon"
              onClick={() => {
                void navigator.clipboard.writeText(claimUrl);
                toast.success('Copied');
              }}
              aria-label="Copy claim link"
            >
              <Copy className="size-4" />
            </Button>
            <Button variant="ghost" onClick={() => setClaimUrl(null)}>Done</Button>
          </div>
          <p className="text-xs text-(--color-fg-muted)">
            Production sends this automatically via your configured email sender.
          </p>
        </div>
      ) : null}

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) overflow-hidden">
        <table className="w-full text-sm">
          <thead className="bg-(--color-bg-muted) text-xs uppercase tracking-wider text-(--color-fg-muted)">
            <tr>
              <th className="px-4 py-2 text-left">Member</th>
              <th className="px-4 py-2 text-left">Role</th>
              <th className="px-4 py-2 text-right">Last login</th>
              <th className="px-4 py-2 text-right">Joined</th>
              <th className="w-12" />
            </tr>
          </thead>
          <tbody className="divide-y divide-(--color-border)">
            {list.isLoading ? (
              <tr><td colSpan={5} className="px-4 py-6 text-(--color-fg-muted)">Loading…</td></tr>
            ) : (list.data ?? []).length === 0 ? (
              <tr><td colSpan={5} className="px-4 py-6 text-(--color-fg-muted)">No members yet.</td></tr>
            ) : (
              list.data!.map((m) => (
                <tr key={m.userId} className="hover:bg-(--color-bg-muted)/40">
                  <td className="px-4 py-2">
                    <div className="flex items-center gap-2">
                      <div className="size-8 rounded-full bg-(--color-bg-muted) grid place-items-center text-xs font-medium">
                        {(m.user.fullName ?? m.user.email)[0]?.toUpperCase()}
                      </div>
                      <div>
                        <p className="font-medium">{m.user.fullName ?? m.user.email}</p>
                        <p className="text-xs text-(--color-fg-muted)">{m.user.email}</p>
                      </div>
                      {!m.acceptedAt ? (
                        <span className="ml-2 rounded-full bg-(--color-warning)/15 px-2 py-0.5 text-[11px]">
                          pending
                        </span>
                      ) : null}
                    </div>
                  </td>
                  <td className="px-4 py-2">
                    <select
                      value={m.role}
                      onChange={(e) =>
                        changeRole.mutate({ userId: m.userId, role: e.target.value as Role })
                      }
                      className={cn(
                        'h-8 rounded-md border border-(--color-border) bg-(--color-bg) px-2 text-xs font-medium',
                        m.role === 'SUPERADMIN' && 'text-(--color-brand-700)',
                      )}
                    >
                      {ROLES.map((r) => (
                        <option key={r} value={r}>
                          {r}
                        </option>
                      ))}
                    </select>
                    <p className="text-[11px] text-(--color-fg-muted) mt-0.5">{ROLE_HINTS[m.role]}</p>
                  </td>
                  <td className="px-4 py-2 text-right text-xs text-(--color-fg-muted) tabular-nums">
                    {m.user.lastLoginAt
                      ? new Date(m.user.lastLoginAt).toLocaleDateString()
                      : '—'}
                  </td>
                  <td className="px-4 py-2 text-right text-xs text-(--color-fg-muted) tabular-nums">
                    {new Date(m.createdAt).toLocaleDateString()}
                  </td>
                  <td className="px-2">
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={() => {
                        if (window.confirm(`Remove ${m.user.email} from this tenant?`)) {
                          remove.mutate(m.userId);
                        }
                      }}
                      aria-label="Remove member"
                    >
                      <Trash2 className="size-4 text-(--color-danger)" />
                    </Button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </section>
    </div>
  );
}

function InviteCard({
  tenantId,
  onClose,
  onInvited,
}: {
  tenantId: string;
  onClose: () => void;
  onInvited: (claimUrl: string) => void;
}) {
  const [email, setEmail] = useState('');
  const [fullName, setFullName] = useState('');
  const [role, setRole] = useState<Role>('DEVELOPER');

  const invite = useMutation({
    mutationFn: () =>
      api<{ claimUrl: string }>({
        method: 'POST',
        path: `/v1/tenants/${tenantId}/team/invites`,
        body: { email, role, fullName: fullName || undefined },
      }),
    onSuccess: (out) => {
      toast.success('Invite created');
      onInvited(out.claimUrl);
      onClose();
    },
    onError: (err) => toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  return (
    <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5 relative">
      <Button
        variant="ghost"
        size="icon"
        className="absolute top-3 right-3"
        onClick={onClose}
        aria-label="Close"
      >
        <X className="size-4" />
      </Button>
      <h2 className="text-base font-semibold mb-4">Invite team member</h2>
      <div className="grid grid-cols-[1fr_1fr_180px] gap-3 items-end">
        <div>
          <Label htmlFor="ie">Email</Label>
          <Input id="ie" type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
        </div>
        <div>
          <Label htmlFor="ifn">Full name (optional)</Label>
          <Input id="ifn" value={fullName} onChange={(e) => setFullName(e.target.value)} />
        </div>
        <div>
          <Label htmlFor="ir">Role</Label>
          <select
            id="ir"
            value={role}
            onChange={(e) => setRole(e.target.value as Role)}
            className="h-10 w-full rounded-md border border-(--color-border) bg-(--color-bg) px-3 text-sm"
          >
            {ROLES.map((r) => (
              <option key={r} value={r}>{r}</option>
            ))}
          </select>
        </div>
      </div>
      <p className="text-xs text-(--color-fg-muted) mt-2">{ROLE_HINTS[role]}</p>
      <div className="flex justify-end mt-4 gap-2">
        <Button variant="outline" onClick={onClose}>Cancel</Button>
        <Button onClick={() => invite.mutate()} disabled={!email.trim() || invite.isPending}>
          {invite.isPending ? 'Inviting…' : 'Send invite'}
        </Button>
      </div>
    </section>
  );
}
