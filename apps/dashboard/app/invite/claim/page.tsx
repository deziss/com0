'use client';

// Invite claim page.
//
// User lands here from the URL the admin pasted to them:
//   /invite/claim?t=<token>&u=<userId>
//
// On mount we hit /v1/invites/preview to confirm the token and pull the
// invitee's email + tenant name (so they know what they're accepting). On
// submit we POST password + (optional) name to /v1/invites/claim, which
// sets the password, marks emailVerified, accepts the membership, and
// revokes the token.
//
// We deliberately don't auto-login post-claim — the user goes through the
// regular login flow once. That keeps the auth surface simpler and lets
// us measure conversion separately.

import { use, useEffect, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import Link from 'next/link';
import { Mail, ShieldCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input, Label } from '@/components/ui/input';
import { api, Com0Error } from '@/lib/api/client';

interface InvitePreview {
  tenantId: string;
  userId: string;
  email: string;
  fullName: string | null;
  tenantName: string;
}

export default function InviteClaimPage({
  searchParams,
}: {
  searchParams: Promise<{ t?: string; u?: string }>;
}) {
  const { t: token, u: userId } = use(searchParams);
  const router = useRouter();

  const [preview, setPreview] = useState<InvitePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [fullName, setFullName] = useState('');

  useEffect(() => {
    if (!token || !userId) {
      setError('Missing token. Make sure you used the full link.');
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const p = await api<InvitePreview>({
          method: 'GET',
          path: `/v1/invites/preview`,
          query: { t: token, u: userId },
        });
        if (cancelled) return;
        setPreview(p);
        if (p.fullName) setFullName(p.fullName);
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Com0Error ? err.message : (err as Error).message);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [token, userId]);

  const claim = useMutation({
    mutationFn: () =>
      api<{ tenantId: string; userId: string }>({
        method: 'POST',
        path: `/v1/invites/claim`,
        body: { token, userId, password, fullName: fullName || undefined },
      }),
    onSuccess: () => {
      toast.success(`Welcome to ${preview?.tenantName ?? 'Com0'}`);
      router.push(`/login?email=${encodeURIComponent(preview?.email ?? '')}`);
    },
    onError: (err) => toast.error(err instanceof Com0Error ? err.message : (err as Error).message),
  });

  if (error) {
    return (
      <main className="min-h-screen grid place-items-center px-6">
        <div className="max-w-sm rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-8 text-center space-y-3">
          <p className="text-base font-semibold">Can't open this invite</p>
          <p className="text-sm text-(--color-fg-muted)">{error}</p>
          <Link href="/login" className="text-sm text-(--color-brand-600) hover:underline">
            Sign in instead
          </Link>
        </div>
      </main>
    );
  }
  if (!preview) {
    return <p className="min-h-screen grid place-items-center text-sm text-(--color-fg-muted)">Loading invite…</p>;
  }

  const passwordsMatch = password.length === 0 || password === confirm;
  const canSubmit = password.length >= 12 && passwordsMatch && !claim.isPending;

  return (
    <main className="min-h-screen grid place-items-center px-6">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (canSubmit) claim.mutate();
        }}
        className="w-full max-w-md space-y-5 rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-8 shadow-sm"
      >
        <header className="space-y-2">
          <div className="size-10 rounded-full bg-(--color-brand-500)/15 grid place-items-center">
            <Mail className="size-5 text-(--color-brand-700)" />
          </div>
          <h1 className="text-xl font-semibold">
            Join {preview.tenantName}
          </h1>
          <p className="text-sm text-(--color-fg-muted)">
            <span className="font-medium text-(--color-fg)">{preview.email}</span> was invited.
            Set a password to finish creating your account.
          </p>
        </header>

        <div>
          <Label htmlFor="fname">Your name</Label>
          <Input id="fname" value={fullName} onChange={(e) => setFullName(e.target.value)} />
        </div>
        <div>
          <Label htmlFor="pw" hint="Min 12 characters. Use a passphrase you don't reuse.">
            Password
          </Label>
          <Input
            id="pw"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="new-password"
          />
        </div>
        <div>
          <Label htmlFor="pwc">Confirm</Label>
          <Input
            id="pwc"
            type="password"
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            autoComplete="new-password"
          />
          {!passwordsMatch ? (
            <p className="text-xs text-(--color-danger) mt-1">Passwords don't match.</p>
          ) : null}
        </div>

        <Button type="submit" className="w-full" disabled={!canSubmit}>
          {claim.isPending ? 'Creating account…' : 'Create account'}
        </Button>

        <p className="flex items-center gap-2 text-xs text-(--color-fg-muted)">
          <ShieldCheck className="size-3.5" />
          Your password is hashed with Argon2id. We never see it.
        </p>
      </form>
    </main>
  );
}
