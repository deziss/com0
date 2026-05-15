// Lightweight typed REST client used by dashboard pages that don't need
// GraphQL — primarily the send + idempotency-sensitive flows.

import { apiBase } from '@/lib/utils';

export interface Com0RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  path: string;
  body?: unknown;
  idempotencyKey?: string;
  query?: Record<string, string | number | boolean | undefined>;
  signal?: AbortSignal;
}

export class Com0Error extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly raw?: unknown,
  ) {
    super(message);
    this.name = 'Com0Error';
  }
}

export async function api<T>(opts: Com0RequestOptions): Promise<T> {
  const url = new URL(opts.path.replace(/^\//, ''), `${apiBase}/`);
  for (const [k, v] of Object.entries(opts.query ?? {})) {
    if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  }
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${getAccessToken()}`,
  };
  if (opts.idempotencyKey) headers['Idempotency-Key'] = opts.idempotencyKey;
  const res = await fetch(url, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    credentials: 'include',
    signal: opts.signal,
  });
  if (!res.ok) {
    const raw = await res.json().catch(() => ({}));
    const message = (raw as { message?: string }).message ?? `request failed (${res.status})`;
    throw new Com0Error(message, res.status, raw);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

function getAccessToken(): string {
  if (typeof window === 'undefined') return '';
  return sessionStorage.getItem('com0_access') ?? '';
}
