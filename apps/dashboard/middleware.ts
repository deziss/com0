import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

export function middleware(request: NextRequest) {
  const { pathname, search } = request.nextUrl;

  if (pathname.startsWith('/api/v1/')) {
    const apiBase = process.env['API_BASE_URL'] ?? 'http://localhost:3000';
    const pathWithoutApi = pathname.replace(/^\/api/, '');
    const targetUrl = `${apiBase}${pathWithoutApi}${search}`;
    return NextResponse.rewrite(new URL(targetUrl, request.url));
  }

  if (pathname === '/api/graphql') {
    const apiBase = process.env['API_BASE_URL'] ?? 'http://localhost:3000';
    const targetUrl = `${apiBase}/graphql${search}`;
    return NextResponse.rewrite(new URL(targetUrl, request.url));
  }

  return NextResponse.next();
}

export const config = {
  matcher: ['/api/v1/:path*', '/api/graphql'],
};
