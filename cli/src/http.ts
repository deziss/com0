// Tiny HTTP wrapper used by every command. We intentionally don't pull
// in @com0/sdk here yet — the SDK is fetch-based but it expects a
// TypeScript ESM dep at build time, and the CLI build needs to ship as
// a single file that runs on a stock Node 20 install. Once the SDK is
// stabilised we can switch.

import type { Config } from './config.js';

export class HttpError extends Error {
  constructor(public status: number, public body: string) {
    super(`HTTP ${status}: ${body.slice(0, 240)}`);
  }
}

export async function request<T>(
  cfg: Config,
  options: {
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    path: string;
    query?: Record<string, string | number | undefined>;
    body?: unknown;
    accept?: string;
  },
): Promise<T> {
  if (!cfg.apiKey) {
    throw new Error('No API key. Run `com0 login` or set COM0_API_KEY.');
  }
  const url = new URL(options.path.startsWith('/') ? options.path : '/' + options.path, cfg.baseUrl);
  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }
  }
  const res = await fetch(url, {
    method: options.method,
    headers: {
      authorization: `Bearer ${cfg.apiKey}`,
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      accept: options.accept ?? 'application/json',
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  if (!res.ok) {
    throw new HttpError(res.status, await res.text());
  }
  if (options.accept === 'text/event-stream') {
    return res as unknown as T;
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export function requireProject(cfg: Config): { tenantId: string; projectId: string } {
  if (!cfg.tenantId || !cfg.projectId) {
    throw new Error('Tenant + project required. Use --tenant <id> --project <id> or run `com0 use`.');
  }
  return { tenantId: cfg.tenantId, projectId: cfg.projectId };
}
