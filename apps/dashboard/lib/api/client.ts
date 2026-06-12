// Lightweight typed REST client used by dashboard pages that don't need
// GraphQL — primarily the send + idempotency-sensitive flows.
//
// On a 401 it transparently refreshes the access token once and retries.
// If the refresh fails the caller gets the original 401 to handle (the
// AuthGuard will bounce them to /login on the next render).

import { apiBase } from '@/lib/utils';
import { getAccessToken, refreshAccessToken } from '@/lib/auth';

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
  let res = await send(opts, getAccessToken());

  // Token expired mid-session — refresh once and retry.
  if (res.status === 401) {
    const fresh = await refreshAccessToken();
    if (fresh) res = await send(opts, fresh);
  }

  if (!res.ok) {
    const raw = await res.json().catch(() => ({}));
    const message = (raw as { message?: string }).message ?? `request failed (${res.status})`;
    throw new Com0Error(message, res.status, raw);
  }
  if (res.status === 204) return undefined as T;
  const json = await res.json();
  return mapDbKeys(json) as T;
}

function mapDbKeys(obj: any): any {
  if (Array.isArray(obj)) {
    return obj.map(mapDbKeys);
  }
  if (obj !== null && typeof obj === 'object') {
    const next: any = {};
    for (const key of Object.keys(obj)) {
      const camelKey = key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
      
      // Do not deep map known raw JSON blobs/configs to preserve user schema
      if (
        key.endsWith('_json') || 
        key === 'variants' || 
        key === 'variables' || 
        key === 'config' || 
        key === 'variable_schema'
      ) {
        next[camelKey] = obj[key];
      } else {
        next[camelKey] = mapDbKeys(obj[key]);
      }
    }
    return next;
  }
  return obj;
}

function send(opts: Com0RequestOptions, token: string): Promise<Response> {
  const baseOrigin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000';
  const base = apiBase.startsWith('http') ? apiBase : `${baseOrigin}${apiBase}`;
  const url = new URL(opts.path.replace(/^\//, ''), base.endsWith('/') ? base : `${base}/`);
  for (const [k, v] of Object.entries(opts.query ?? {})) {
    if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  }
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
  };
  if (opts.idempotencyKey) headers['Idempotency-Key'] = opts.idempotencyKey;
  return fetch(url, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    credentials: 'include',
    signal: opts.signal,
  });
}
