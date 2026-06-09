'use client';

import { use, useState, useMemo } from 'react';
import { useRouter } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useQuery as useApolloQuery } from '@apollo/client';
import { toast } from 'sonner';
import { Copy, Plus, Trash2, X, Search, ShieldCheck, Mail } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input, Label } from '@/components/ui/input';
import { api, Com0Error } from '@/lib/api/client';
import { cn } from '@/lib/utils';
import { getAccessToken } from '@/lib/auth';
import { PROJECT_BY_SLUG } from '@/lib/gql/queries';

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

const getAvatarGradient = (str: string) => {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = str.charCodeAt(i) + ((hash << 5) - hash);
  }
  const colors = [
    'from-pink-500 to-rose-500',
    'from-purple-500 to-indigo-500',
    'from-blue-500 to-cyan-500',
    'from-emerald-500 to-teal-500',
    'from-amber-500 to-orange-500',
  ];
  return colors[Math.abs(hash) % colors.length];
};

export default function TeamPage({
  params,
}: {
  params: Promise<{ tenant: string; project: string }>;
}) {
  const { tenant, project } = use(params);
  const tenantId = tenant;
  const qc = useQueryClient();
  const router = useRouter();

  const { data: projectData, loading: projectLoading } = useApolloQuery<{ project: { id: string } | null }>(PROJECT_BY_SLUG, {
    variables: { tenantId: tenant, slug: project },
  });

  const [search, setSearch] = useState('');
  const [roleFilter, setRoleFilter] = useState<string>('ALL');

  const list = useQuery<Member[]>({
    queryKey: ['team', tenantId],
    enabled: !!projectData?.project,
    queryFn: () => api<Member[]>({ method: 'GET', path: `/v1/tenants/${tenantId}/team` }),
  });

  const [showInvite, setShowInvite] = useState(false);
  const [claimUrl, setClaimUrl] = useState<string | null>(null);

  if (projectLoading) {
    return (
      <div className="flex h-[50vh] items-center justify-center">
        <div className="flex items-center gap-2 text-(--color-fg-muted)">
          <span className="size-4 rounded-full border-2 border-(--color-brand-500) border-t-transparent animate-spin"></span>
          <span>Loading team members…</span>
        </div>
      </div>
    );
  }

  if (projectData && !projectData.project) {
    return (
      <div className="flex h-[50vh] flex-col items-center justify-center space-y-4">
        <h2 className="text-xl font-semibold">Tenant/Project not found</h2>
        <p className="text-sm text-(--color-fg-muted)">
          The workspace for "{project}" could not be found or you don't have access.
        </p>
        <Button variant="outline" onClick={() => router.push('/')}>
          Return to Dashboard
        </Button>
      </div>
    );
  }

  const currentUserId = useMemo(() => {
    const token = getAccessToken();
    if (!token) return null;
    try {
      const payload = JSON.parse(atob(token.split('.')[1]));
      return payload.sub || payload.userId || null;
    } catch {
      return null;
    }
  }, []);

  const remove = useMutation({
    mutationFn: (userId: string) =>
      api({ method: 'DELETE', path: `/v1/tenants/${tenantId}/team/${userId}` }),
    onSuccess: () => {
      toast.success('Member removed successfully');
      qc.invalidateQueries({ queryKey: ['team', tenantId] });
    },
    onError: (err) => toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  const changeRole = useMutation({
    mutationFn: ({ userId, role }: { userId: string; role: Role }) =>
      api({
        method: 'PATCH',
        path: `/v1/tenants/${tenantId}/team/${userId}/role`,
        body: { role },
      }),
    onSuccess: () => {
      toast.success('Role updated successfully');
      qc.invalidateQueries({ queryKey: ['team', tenantId] });
    },
    onError: (err) => toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  const resendInvite = useMutation({
    mutationFn: (userId: string) =>
      api<{ claimUrl: string }>({
        method: 'POST',
        path: `/v1/tenants/${tenantId}/team/${userId}/resend-invite`,
      }),
    onSuccess: (out) => {
      toast.success('Invitation link regenerated');
      setClaimUrl(out.claimUrl);
    },
    onError: (err) => toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  const filteredMembers = useMemo(() => {
    return (list.data ?? []).filter((m) => {
      const nameOrEmail = (m.user.fullName ?? m.user.email).toLowerCase();
      const matchesSearch = nameOrEmail.includes(search.toLowerCase()) || m.user.email.toLowerCase().includes(search.toLowerCase());
      const matchesRole = roleFilter === 'ALL' || m.role === roleFilter;
      return matchesSearch && matchesRole;
    });
  }, [list.data, search, roleFilter]);

  return (
    <div className="space-y-6 max-w-6xl mx-auto p-4 md:p-6">
      <header className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-(--color-border) pb-5">
        <div className="space-y-1">
          <h1 className="text-3xl font-bold tracking-tight bg-gradient-to-r from-(--color-brand-600) to-(--color-brand-400) bg-clip-text text-transparent">Team Members</h1>
          <p className="text-sm text-(--color-fg-muted)">
            Manage tenant-wide membership, roles, and pending invitations.
          </p>
        </div>
        <Button onClick={() => setShowInvite(true)} className="shadow-sm hover:scale-[1.01] active:scale-[0.99] transition-all self-start md:self-center">
          <Plus className="size-4 mr-1.5" />
          Invite Member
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
        <div className="rounded-xl border border-amber-500/20 bg-amber-500/5 p-5 space-y-3 shadow-sm animate-in fade-in slide-in-from-top-2 duration-200">
          <div className="flex items-center gap-2 text-amber-600 dark:text-amber-400">
            <Mail className="size-4" />
            <p className="text-sm font-medium">Invitation regenerated: copy claim link</p>
          </div>
          <div className="flex items-center gap-2">
            <code className="flex-1 rounded-lg bg-(--color-bg) border border-(--color-border) px-3.5 py-2.5 text-xs font-mono break-all select-all shadow-inner">
              {claimUrl}
            </code>
            <Button
              variant="outline"
              size="icon"
              onClick={() => {
                void navigator.clipboard.writeText(claimUrl);
                toast.success('Copied to clipboard');
              }}
              aria-label="Copy claim link"
              className="hover:bg-(--color-bg-muted)"
            >
              <Copy className="size-4" />
            </Button>
            <Button variant="ghost" onClick={() => setClaimUrl(null)} className="text-xs hover:bg-(--color-bg-muted)">Done</Button>
          </div>
          <p className="text-xs text-(--color-fg-muted)">
            Note: In production environments, this link is dispatched automatically via the configured email sender.
          </p>
        </div>
      ) : null}

      <div className="flex flex-col sm:flex-row gap-3">
        <div className="relative flex-1">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 size-4 text-(--color-fg-muted)" />
          <Input
            placeholder="Search members by name or email..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="pl-9 h-10 w-full transition-all focus:ring-2 focus:ring-(--color-brand-500)/20"
          />
        </div>
        <select
          value={roleFilter}
          onChange={(e) => setRoleFilter(e.target.value)}
          className="h-10 rounded-md border border-(--color-border) bg-(--color-bg-elevated) px-3 py-1.5 text-sm font-medium focus:border-(--color-brand-500) focus:ring-2 focus:ring-(--color-brand-500)/20 focus:outline-none transition-all cursor-pointer"
        >
          <option value="ALL">All Roles</option>
          {ROLES.map((r) => (
            <option key={r} value={r}>{r}</option>
          ))}
        </select>
      </div>

      <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) shadow-sm overflow-hidden backdrop-blur-md">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-(--color-bg-muted)/80 text-xs uppercase tracking-wider text-(--color-fg-muted) border-b border-(--color-border)">
              <tr>
                <th className="px-5 py-3.5 text-left font-semibold">Member</th>
                <th className="px-5 py-3.5 text-left font-semibold">Role</th>
                <th className="px-5 py-3.5 text-right font-semibold">Last Login</th>
                <th className="px-5 py-3.5 text-right font-semibold">Joined</th>
                <th className="w-16" />
              </tr>
            </thead>
            <tbody className="divide-y divide-(--color-border)">
              {list.isLoading ? (
                <tr>
                  <td colSpan={5} className="px-5 py-8 text-center text-(--color-fg-muted)">
                    <div className="flex items-center justify-center gap-2">
                      <span className="size-4 rounded-full border-2 border-(--color-brand-500) border-t-transparent animate-spin"></span>
                      <span>Loading team directory…</span>
                    </div>
                  </td>
                </tr>
              ) : filteredMembers.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-5 py-8 text-center text-(--color-fg-muted)">
                    No members match your criteria.
                  </td>
                </tr>
              ) : (
                filteredMembers.map((m) => (
                  <tr key={m.userId} className="hover:bg-(--color-bg-muted)/30 transition-colors group">
                    <td className="px-5 py-4">
                      <div className="flex items-center gap-3">
                        <div className={cn(
                          "size-9 rounded-full bg-gradient-to-br grid place-items-center text-xs font-semibold text-white shadow-sm shrink-0",
                          getAvatarGradient(m.user.fullName ?? m.user.email)
                        )}>
                          {(m.user.fullName ?? m.user.email)[0]?.toUpperCase()}
                        </div>
                        <div>
                          <p className="font-medium flex items-center gap-2 text-(--color-fg)">
                            {m.user.fullName ?? m.user.email}
                            {m.userId === currentUserId && (
                              <span className="rounded-full bg-(--color-brand-50) dark:bg-(--color-brand-900)/30 px-2 py-0.5 text-[10px] font-semibold text-(--color-brand-700)">
                                You
                              </span>
                            )}
                          </p>
                          <p className="text-xs text-(--color-fg-muted)">{m.user.email}</p>
                        </div>
                        {!m.acceptedAt ? (
                          <div className="flex items-center gap-2 ml-2">
                            <span className="relative flex h-2 w-2 shrink-0">
                              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-75"></span>
                              <span className="relative inline-flex rounded-full h-2 w-2 bg-amber-500"></span>
                            </span>
                            <span className="rounded-full bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-600 dark:text-amber-400 border border-amber-500/20">
                              pending
                            </span>
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => resendInvite.mutate(m.userId)}
                              disabled={resendInvite.isPending}
                              className="h-5 px-1.5 text-[11px] text-blue-500 hover:text-blue-600 hover:bg-blue-500/10 font-medium transition-colors"
                            >
                              Resend
                            </Button>
                          </div>
                        ) : null}
                      </div>
                    </td>
                    <td className="px-5 py-4">
                      <div className="flex flex-col gap-1 max-w-[200px]">
                        <select
                          value={m.role}
                          onChange={(e) => {
                            const newRole = e.target.value as Role;
                            if (m.userId === currentUserId) {
                              if (window.confirm('Warning: You are changing your own role. This might limit your administration rights on this tenant. Proceed?')) {
                                changeRole.mutate({ userId: m.userId, role: newRole });
                              }
                            } else {
                              changeRole.mutate({ userId: m.userId, role: newRole });
                            }
                          }}
                          className={cn(
                            'h-8 rounded-md border border-(--color-border) bg-(--color-bg) px-2 text-xs font-semibold focus:border-(--color-brand-500) focus:outline-none transition-colors cursor-pointer',
                            m.role === 'SUPERADMIN' && 'text-(--color-brand-700)',
                          )}
                        >
                          {ROLES.map((r) => (
                            <option key={r} value={r}>
                              {r}
                            </option>
                          ))}
                        </select>
                        <p className="text-[10px] text-(--color-fg-muted) leading-tight">{ROLE_HINTS[m.role]}</p>
                      </div>
                    </td>
                    <td className="px-5 py-4 text-right text-xs text-(--color-fg-muted) tabular-nums">
                      {m.user.lastLoginAt
                        ? new Date(m.user.lastLoginAt).toLocaleDateString(undefined, {
                            year: 'numeric',
                            month: 'short',
                            day: 'numeric'
                          })
                        : '—'}
                    </td>
                    <td className="px-5 py-4 text-right text-xs text-(--color-fg-muted) tabular-nums">
                      {new Date(m.createdAt).toLocaleDateString(undefined, {
                        year: 'numeric',
                        month: 'short',
                        day: 'numeric'
                      })}
                    </td>
                    <td className="px-5 py-4 text-center">
                      <Button
                        variant="ghost"
                        size="icon"
                        onClick={() => {
                          const isSelf = m.userId === currentUserId;
                          const confirmMsg = isSelf 
                            ? 'Warning: You are removing yourself from this tenant. You will lose access immediately. Proceed?'
                            : `Remove ${m.user.email} from this tenant?`;
                          if (window.confirm(confirmMsg)) {
                            remove.mutate(m.userId);
                          }
                        }}
                        aria-label="Remove member"
                        className="opacity-0 group-hover:opacity-100 hover:bg-(--color-danger)/10 focus:opacity-100 transition-all duration-150 rounded-full"
                      >
                        <Trash2 className="size-4 text-(--color-danger)" />
                      </Button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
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

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (email.trim() && !invite.isPending) {
      invite.mutate();
    }
  };

  return (
    <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-6 relative shadow-md animate-in fade-in slide-in-from-top-3 duration-200">
      <Button
        variant="ghost"
        size="icon"
        className="absolute top-3 right-3 rounded-full hover:bg-(--color-bg-muted)"
        onClick={onClose}
        aria-label="Close"
      >
        <X className="size-4" />
      </Button>
      <h2 className="text-lg font-bold mb-4 text-(--color-fg)">Invite Team Member</h2>
      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="grid grid-cols-1 md:grid-cols-[1fr_1fr_200px] gap-4 items-end">
          <div className="space-y-1.5">
            <Label htmlFor="ie">Email Address</Label>
            <Input 
              id="ie" 
              type="email" 
              value={email} 
              onChange={(e) => setEmail(e.target.value)} 
              placeholder="e.g. user@example.com"
              disabled={invite.isPending}
              required
              className="h-10 transition-all focus:ring-2 focus:ring-(--color-brand-500)/20"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ifn">Full Name (optional)</Label>
            <Input 
              id="ifn" 
              value={fullName} 
              onChange={(e) => setFullName(e.target.value)} 
              placeholder="e.g. John Doe"
              disabled={invite.isPending}
              className="h-10 transition-all focus:ring-2 focus:ring-(--color-brand-500)/20"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ir">Role Assignment</Label>
            <select
              id="ir"
              value={role}
              onChange={(e) => setRole(e.target.value as Role)}
              disabled={invite.isPending}
              className="h-10 w-full rounded-md border border-(--color-border) bg-(--color-bg) px-3 text-sm font-medium focus:border-(--color-brand-500) focus:ring-2 focus:ring-(--color-brand-500)/20 focus:outline-none transition-colors cursor-pointer"
            >
              {ROLES.map((r) => (
                <option key={r} value={r}>{r}</option>
              ))}
            </select>
          </div>
        </div>
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 pt-2 border-t border-(--color-border)/50">
          <p className="text-xs text-(--color-fg-muted)">{ROLE_HINTS[role]}</p>
          <div className="flex justify-end gap-2 shrink-0">
            <Button variant="outline" type="button" onClick={onClose} disabled={invite.isPending} className="hover:bg-(--color-bg-muted)">
              Cancel
            </Button>
            <Button type="submit" disabled={!email.trim() || invite.isPending} className="shadow-sm">
              {invite.isPending ? (
                <span className="flex items-center gap-1.5">
                  <span className="size-3.5 rounded-full border-2 border-white border-t-transparent animate-spin"></span>
                  Inviting…
                </span>
              ) : (
                'Send Invite'
              )}
            </Button>
          </div>
        </div>
      </form>
    </section>
  );
}

