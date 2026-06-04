'use client';

// Client-side route protection for the authenticated app shell.
//
// The access token lives in sessionStorage (not a dashboard-readable
// cookie), so route protection can't run in Next middleware — it has to be
// a client check. On mount: if there's no token, try a silent refresh
// (the httpOnly com0_refresh cookie may still be valid after a reload);
// only bounce to /login if that also fails. While deciding, render a
// lightweight placeholder so protected content never flashes.

import { useEffect, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { getAccessToken, refreshAccessToken } from '@/lib/auth';

type Status = 'checking' | 'authed';

export function AuthGuard({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const [status, setStatus] = useState<Status>('checking');

  useEffect(() => {
    let active = true;
    (async () => {
      if (getAccessToken()) {
        if (active) setStatus('authed');
        return;
      }
      const fresh = await refreshAccessToken();
      if (!active) return;
      if (fresh) {
        setStatus('authed');
      } else {
        const next = encodeURIComponent(pathname ?? '/');
        router.replace(`/login?next=${next}`);
      }
    })();
    return () => {
      active = false;
    };
  }, [pathname, router]);

  if (status === 'checking') {
    return (
      <div className="flex min-h-screen items-center justify-center bg-(--color-bg)">
        <span
          className="size-6 animate-spin rounded-full border-2 border-(--color-border) border-t-(--color-brand-600)"
          role="status"
          aria-label="Loading"
        />
      </div>
    );
  }

  return <>{children}</>;
}
