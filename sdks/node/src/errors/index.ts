export class Com0Error extends Error {
  readonly status?: number;
  readonly code?: string;
  readonly requestId?: string;
  readonly raw?: unknown;
  constructor(message: string, opts: { status?: number; code?: string; requestId?: string; raw?: unknown } = {}) {
    super(message);
    this.name = 'Com0Error';
    this.status = opts.status;
    this.code = opts.code;
    this.requestId = opts.requestId;
    this.raw = opts.raw;
  }
}

export class Com0AuthError extends Com0Error { override name = 'Com0AuthError'; }
export class Com0RateLimitError extends Com0Error {
  override name = 'Com0RateLimitError';
  readonly retryAfterMs?: number;
  constructor(message: string, opts: ConstructorParameters<typeof Com0Error>[1] & { retryAfterMs?: number } = {}) {
    super(message, opts);
    this.retryAfterMs = opts.retryAfterMs;
  }
}
export class Com0ValidationError extends Com0Error { override name = 'Com0ValidationError'; }
export class Com0NotFoundError extends Com0Error { override name = 'Com0NotFoundError'; }
export class Com0ServerError extends Com0Error { override name = 'Com0ServerError'; }
export class Com0NetworkError extends Com0Error { override name = 'Com0NetworkError'; }

export function isRetryable(err: unknown): boolean {
  if (err instanceof Com0NetworkError) return true;
  if (err instanceof Com0RateLimitError) return true;
  if (err instanceof Com0ServerError) return true;
  return false;
}
