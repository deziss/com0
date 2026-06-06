/**
 * Catch-all proxy: /api/[...path] → http://control-plane:4000/[...path]
 *
 * Why this exists:
 *  - The browser cannot reach "control-plane:4000" directly (it's an internal
 *    Docker hostname).
 *  - NEXT_PUBLIC_API_BASE_URL is set to "/api" so all dashboard fetches —
 *    both Apollo GraphQL (/api/graphql) and the REST client (/api/v1/...) —
 *    hit this Next.js server, which can resolve "control-plane" on the Docker
 *    bridge network.
 *  - We forward the Authorization header verbatim so the JWT guard on the
 *    control-plane continues to work unchanged.
 */

import { type NextRequest, NextResponse } from 'next/server';

// Server-side base URL — only resolvable inside the container network.
const UPSTREAM = (process.env.API_BASE_URL ?? 'http://localhost:4000').replace(/\/$/, '');

// Headers that must NOT be forwarded to avoid confusion / duplicates.
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
  // Next.js sets its own host header when forwarding
  'host',
]);

async function proxy(req: NextRequest, segments: string[]): Promise<NextResponse> {
  const upstreamPath = '/' + segments.join('/');
  const upstreamUrl = new URL(upstreamPath + req.nextUrl.search, UPSTREAM);

  // Forward safe request headers
  const outHeaders = new Headers();
  req.headers.forEach((value, key) => {
    if (!HOP_BY_HOP.has(key.toLowerCase())) {
      outHeaders.set(key, value);
    }
  });

  let body: BodyInit | null = null;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    body = await req.arrayBuffer();
  }

  let upstream: Response;
  try {
    upstream = await fetch(upstreamUrl.toString(), {
      method: req.method,
      headers: outHeaders,
      body,
      // Required so fetch doesn't decompress before we re-stream
      // @ts-expect-error — Node 18+ fetch supports this
      duplex: 'half',
    });
  } catch (err) {
    console.error('[api-proxy] upstream unreachable', upstreamUrl.toString(), err);
    return NextResponse.json(
      { message: 'Control plane unreachable', upstream: upstreamUrl.toString() },
      { status: 502 },
    );
  }

  // Forward response headers
  const resHeaders = new Headers();
  upstream.headers.forEach((value, key) => {
    if (!HOP_BY_HOP.has(key.toLowerCase())) {
      resHeaders.set(key, value);
    }
  });

  return new NextResponse(upstream.body, {
    status: upstream.status,
    headers: resHeaders,
  });
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  return proxy(req, (await params).path);
}
export async function POST(req: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  return proxy(req, (await params).path);
}
export async function PUT(req: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  return proxy(req, (await params).path);
}
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  return proxy(req, (await params).path);
}
export async function DELETE(req: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  return proxy(req, (await params).path);
}
export async function OPTIONS(req: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  return proxy(req, (await params).path);
}
