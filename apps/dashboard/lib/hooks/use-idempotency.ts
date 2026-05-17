// Idempotency-key helpers backed by the conversation service.
//
// The conversation service's /v1/idempotency/{lookup,put} endpoints are
// internal — the dashboard never calls them directly. But the dashboard
// *does* need to construct stable keys so a double-submit of a form
// doesn't cause two API requests.
//
// This hook returns a key generator scoped to the current form mount,
// plus a ``reset()`` that mints a new key when the form has actually
// changed (so a user can re-submit on purpose).

'use client';

import { useCallback, useMemo, useRef, useState } from 'react';

export function useIdempotencyKey(prefix: string) {
  const [version, setVersion] = useState(0);
  const seedRef = useRef<string>(mintSeed());

  const key = useMemo(() => `${prefix}:${seedRef.current}:${version}`, [prefix, version]);

  // Mint a fresh seed — typically called from the form's onChange when
  // the user has demonstrably edited the payload, so a retry after edit
  // produces a new key.
  const reset = useCallback(() => {
    seedRef.current = mintSeed();
    setVersion((v) => v + 1);
  }, []);

  return { key, reset };
}

function mintSeed(): string {
  // crypto.randomUUID() is available in every modern browser + edge
  // runtime; fall back to Math.random for the rare SSR path that runs
  // before the browser hydrates.
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  }
  return Math.random().toString(36).slice(2, 18);
}
