import type { NextConfig } from 'next';

const config: NextConfig = {
  reactStrictMode: true,
  experimental: {
    typedRoutes: true,
    serverActions: { bodySizeLimit: '10mb' },
    optimizePackageImports: ['lucide-react', 'date-fns'],
  },
  async rewrites() {
    // Control-plane listens on API_PORT (default 3000); the prior default
    // of :4000 pointed at the realtime service and broke every REST/GraphQL
    // call when API_BASE_URL was unset.
    const apiBase = process.env.API_BASE_URL ?? 'http://localhost:3000';
    return [
      {
        source: '/api/v1/:path*',
        destination: `${apiBase}/v1/:path*`,
      },
      {
        source: '/api/graphql',
        destination: `${apiBase}/graphql`,
      },
    ];
  },
};

export default config;
