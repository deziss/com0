// Client-side auth-token lifecycle.
//
// The control-plane issues a short-lived JWT access token (15 min) plus an
// httpOnly refresh cookie (`com0_refresh`, scoped to /v1/auth on the API
// origin). We keep the access token in sessionStorage and silently refresh
// it when a request 401s. The refresh cookie is sent automatically by the
// browser on the refresh call (credentials: 'include'), so the dashboard
// never sees or stores it.

import { apiBase } from '@/lib/utils';

const ACCESS_KEY = 'com0_access';

export function getAccessToken(): string {
  if (typeof window === 'undefined') return '';
  return sessionStorage.getItem(ACCESS_KEY) ?? '';
}

export function setAccessToken(token: string): void {
  if (typeof window === 'undefined') return;
  sessionStorage.setItem(ACCESS_KEY, token);
}

export function clearAccessToken(): void {
  if (typeof window === 'undefined') return;
  sessionStorage.removeItem(ACCESS_KEY);
}

export function isAuthenticated(): boolean {
  return Boolean(getAccessToken());
}

// Single-flight refresh: concurrent 401s share one network call rather than
// stampeding the refresh endpoint.
let inFlight: Promise<string | null> | null = null;

export async function refreshAccessToken(): Promise<string | null> {
  if (inFlight) return inFlight;
  inFlight = (async () => {
    try {
      const res = await fetch(`${apiBase}/v1/auth/refresh`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      if (!res.ok) return null;
      const data = (await res.json().catch(() => null)) as { accessToken?: string } | null;
      if (!data?.accessToken) return null;
      setAccessToken(data.accessToken);
      return data.accessToken;
    } catch {
      return null;
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

export async function logout(): Promise<void> {
  try {
    await fetch(`${apiBase}/v1/auth/logout`, {
      method: 'POST',
      credentials: 'include',
    });
  } catch {
    // best-effort — clear local state regardless
  }
  clearAccessToken();
}
