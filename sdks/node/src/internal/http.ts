import { randomUUID } from 'node:crypto';
import {
  Com0AuthError,
  Com0NetworkError,
  Com0NotFoundError,
  Com0RateLimitError,
  Com0ServerError,
  Com0ValidationError,
  Com0Error,
  isRetryable,
} from '../errors/index.js';

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  idempotencyKey?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export interface HttpClientConfig {
  baseUrl: string;
  apiKey: string;
  timeoutMs: number;
  maxRetries: number;
  retryBaseDelayMs: number;
  fetchImpl: typeof fetch;
  userAgent: string;
}

/**
 * Low-level HTTP client. Handles auth, retries with jitter on 5xx/429/network,
 * idempotency keys, request id propagation, and structured error mapping.
 *
 * Resource classes consume this; users do not interact with it directly.
 */
export class HttpClient {
  constructor(private readonly cfg: HttpClientConfig) {}

  async request<T>(opts: RequestOptions): Promise<T> {
    const url = this.buildUrl(opts.path, opts.query);
    const headers = this.buildHeaders(opts);
    const body = opts.body === undefined ? undefined : JSON.stringify(opts.body);

    let attempt = 0;
    let lastError: unknown;
    // Total attempts = 1 + maxRetries.
    while (attempt <= this.cfg.maxRetries) {
      try {
        const ac = new AbortController();
        const composedSignal = opts.signal ? anySignal(opts.signal, ac.signal) : ac.signal;
        const timeout = setTimeout(() => ac.abort(), this.cfg.timeoutMs);
        let res: Response;
        try {
          res = await this.cfg.fetchImpl(url, {
            method: opts.method ?? 'GET',
            headers,
            body,
            signal: composedSignal,
          });
        } finally {
          clearTimeout(timeout);
        }
        if (res.ok) return (await res.json()) as T;
        const err = await mapHttpError(res);
        if (!isRetryable(err) || attempt === this.cfg.maxRetries) throw err;
        lastError = err;
      } catch (e) {
        if (e instanceof Com0Error) {
          if (!isRetryable(e) || attempt === this.cfg.maxRetries) throw e;
          lastError = e;
        } else {
          // Network / abort / DNS — wrap as retryable network error.
          const wrapped = new Com0NetworkError((e as Error).message ?? 'network error');
          if (attempt === this.cfg.maxRetries) throw wrapped;
          lastError = wrapped;
        }
      }
      const delay = backoffDelay(attempt, this.cfg.retryBaseDelayMs, lastError);
      await sleep(delay);
      attempt += 1;
    }
    // Unreachable in practice — final iteration throws.
    throw lastError ?? new Com0Error('unknown error');
  }

  private buildUrl(path: string, query?: RequestOptions['query']): string {
    const url = new URL(path.replace(/^\//, ''), this.cfg.baseUrl.endsWith('/') ? this.cfg.baseUrl : `${this.cfg.baseUrl}/`);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
      }
    }
    return url.toString();
  }

  private buildHeaders(opts: RequestOptions): Record<string, string> {
    return {
      Authorization: `Bearer ${this.cfg.apiKey}`,
      'Content-Type': 'application/json',
      'User-Agent': this.cfg.userAgent,
      'X-Com0-Client': '@com0/sdk-node',
      'X-Request-Id': randomUUID(),
      ...(opts.idempotencyKey ? { 'Idempotency-Key': opts.idempotencyKey } : {}),
      ...opts.headers,
    };
  }
}

async function mapHttpError(res: Response): Promise<Com0Error> {
  const requestId = res.headers.get('x-request-id') ?? undefined;
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    body = await res.text().catch(() => undefined);
  }
  const message =
    (typeof body === 'object' && body && 'message' in body && typeof (body as { message: unknown }).message === 'string'
      ? (body as { message: string }).message
      : `request failed with status ${res.status}`);
  const code = (typeof body === 'object' && body && 'code' in body ? String((body as { code?: unknown }).code) : undefined);
  const opts = { status: res.status, code, requestId, raw: body };
  if (res.status === 401 || res.status === 403) return new Com0AuthError(message, opts);
  if (res.status === 404) return new Com0NotFoundError(message, opts);
  if (res.status === 422 || res.status === 400) return new Com0ValidationError(message, opts);
  if (res.status === 429) {
    const retryAfter = res.headers.get('retry-after');
    const retryAfterMs = retryAfter ? Number(retryAfter) * 1000 : undefined;
    return new Com0RateLimitError(message, { ...opts, retryAfterMs });
  }
  if (res.status >= 500) return new Com0ServerError(message, opts);
  return new Com0Error(message, opts);
}

function backoffDelay(attempt: number, base: number, lastError: unknown): number {
  if (lastError instanceof Com0RateLimitError && lastError.retryAfterMs) {
    return lastError.retryAfterMs;
  }
  // Exponential with full jitter, capped at 30s.
  const exp = Math.min(30_000, base * 2 ** attempt);
  return Math.floor(Math.random() * exp);
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function anySignal(...signals: AbortSignal[]): AbortSignal {
  if (signals.length === 1) return signals[0]!;
  const ac = new AbortController();
  for (const s of signals) {
    if (s.aborted) {
      ac.abort(s.reason);
      break;
    }
    s.addEventListener('abort', () => ac.abort(s.reason), { once: true });
  }
  return ac.signal;
}
