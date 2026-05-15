'use client';

// Post-OAuth landing. The control plane redirects here with the access
// token in the URL fragment (so it's never sent to a server). We:
//
//   1. Read it out of `location.hash`.
//   2. Stash it in sessionStorage so the rest of the dashboard can use it.
//   3. Scrub the fragment so back/forward and bookmarks don't re-leak it.
//   4. Redirect to `?next` (defaults to /).

import { Suspense, useEffect } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';

export default function SsoCompletePage() {
  return (
    <Suspense fallback={<main className="min-h-screen grid place-items-center text-sm text-(--color-fg-muted)">Loading…</main>}>
      <SsoComplete />
    </Suspense>
  );
}

function SsoComplete() {
  const router = useRouter();
  const params = useSearchParams();

  useEffect(() => {
    const hash = window.location.hash;
    const m = hash.match(/token=([^&]+)/);
    const token = m ? decodeURIComponent(m[1] as string) : null;
    if (token) {
      sessionStorage.setItem('com0_access', token);
    }
    // Strip the fragment from the URL bar without adding a history entry.
    window.history.replaceState(null, '', window.location.pathname);
    router.replace(params.get('next') ?? '/');
  }, [router, params]);

  return (
    <main className="min-h-screen grid place-items-center text-sm text-(--color-fg-muted)">
      Signing you in…
    </main>
  );
}
