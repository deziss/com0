/**
 * /api/[...path] — transparent reverse-proxy to the control-plane.
 *
 * Architecture:
 *  - Browser → Next.js /api/* (same origin, no CORS issues)
 *  - Next.js → http://control-plane:4000/* (Docker-internal DNS)
 *
 * Why not Next.js rewrites()? Rewrites only work for GET. We need POST/PATCH/
 * DELETE and must forward the raw body verbatim for webhook HMAC verification.
 *
 * Resilience: retries up to MAX_ATTEMPTS times on transient connection errors
 * (ECONNREFUSED, EAI_AGAIN) with exponential backoff. This handles the window
 * where control-plane is starting up or briefly restarting.
 */

import { type NextRequest, NextResponse } from 'next/server';

// ─── Configuration ────────────────────────────────────────────────────────────

const UPSTREAM = (process.env.API_BASE_URL ?? 'http://localhost:4000').replace(/\/$/, '');
const MAX_ATTEMPTS = 4;
const BASE_DELAY_MS = 120; // doubles each retry: 120 → 240 → 480 ms

// Headers that must not be forwarded (hop-by-hop per RFC 7230 §6.1)
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailers', 'transfer-encoding', 'upgrade', 'host',
]);

// Transient error codes worth retrying
const RETRYABLE_CODES = new Set(['ECONNREFUSED', 'EAI_AGAIN', 'ETIMEDOUT', 'ECONNRESET']);

// ─── Helpers ──────────────────────────────────────────────────────────────────

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function isRetryable(err: unknown): boolean {
  return RETRYABLE_CODES.has((err as NodeJS.ErrnoException)?.code ?? '');
}

function buildUpstreamHeaders(req: NextRequest): Headers {
  const out = new Headers();
  req.headers.forEach((value, key) => {
    if (!HOP_BY_HOP.has(key.toLowerCase())) out.set(key, value);
  });
  return out;
}

// ─── Core proxy ───────────────────────────────────────────────────────────────

async function proxy(req: NextRequest, segments: string[]): Promise<NextResponse> {
  const upstreamUrl = new URL(
    '/' + segments.join('/') + req.nextUrl.search,
    UPSTREAM,
  );

  const headers = buildUpstreamHeaders(req);

  // Read body once — can't be re-read after streaming
  let body: ArrayBuffer | null = null;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    body = await req.arrayBuffer();
  }

  let lastErr: unknown;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const upstream = await fetch(upstreamUrl.toString(), {
        method: req.method,
        headers,
        body: body ?? undefined,
        // Prevent Node's fetch from auto-decompressing before we re-stream
        // @ts-expect-error — supported in Node 18+
        duplex: 'half',
      });

      // Forward upstream response headers (strip hop-by-hop)
      const resHeaders = new Headers();
      upstream.headers.forEach((value, key) => {
        if (!HOP_BY_HOP.has(key.toLowerCase())) resHeaders.set(key, value);
      });

      return new NextResponse(upstream.body, {
        status: upstream.status,
        headers: resHeaders,
      });
    } catch (err) {
      lastErr = err;
      if (!isRetryable(err) || attempt === MAX_ATTEMPTS) break;
      const delay = BASE_DELAY_MS * 2 ** (attempt - 1);
      console.warn(
        `[api-proxy] ${(err as NodeJS.ErrnoException).code} → ${upstreamUrl.pathname} (attempt ${attempt}/${MAX_ATTEMPTS}, retry in ${delay}ms)`,
      );
      await sleep(delay);
    }
  }

  // All attempts exhausted
  const code = (lastErr as NodeJS.ErrnoException)?.code ?? 'UNKNOWN';
  console.error(`[api-proxy] gave up after ${MAX_ATTEMPTS} attempts → ${upstreamUrl} (${code})`);
  return NextResponse.json(
    {
      error: 'gateway_unavailable',
      message: 'Control plane is temporarily unavailable. Please retry.',
      code,
    },
    { status: 502 },
  );
}

// ─── Route exports (Next.js App Router) ──────────────────────────────────────

type RouteContext = { params: Promise<{ path: string[] }> };

export async function GET(req: NextRequest, ctx: RouteContext) {
  return proxy(req, (await ctx.params).path);
}
export async function POST(req: NextRequest, ctx: RouteContext) {
  return proxy(req, (await ctx.params).path);
}
export async function PUT(req: NextRequest, ctx: RouteContext) {
  return proxy(req, (await ctx.params).path);
}
export async function PATCH(req: NextRequest, ctx: RouteContext) {
  return proxy(req, (await ctx.params).path);
}
export async function DELETE(req: NextRequest, ctx: RouteContext) {
  return proxy(req, (await ctx.params).path);
}
export async function OPTIONS(req: NextRequest, ctx: RouteContext) {
  return proxy(req, (await ctx.params).path);
}
