import type { NextConfig } from 'next';

const config: NextConfig = {
  reactStrictMode: true,
  experimental: {
    typedRoutes: true,
    serverActions: { bodySizeLimit: '10mb' },
    optimizePackageImports: ['lucide-react', 'date-fns'],
  },
  async rewrites() {
    return [
      {
        source: '/api/v1/:path*',
        destination: `${process.env.API_BASE_URL ?? 'http://control-plane:4000'}/v1/:path*`,
      },
      {
        source: '/api/graphql',
        destination: `${process.env.API_BASE_URL ?? 'http://control-plane:4000'}/graphql`,
      },
    ];
  },
};

export default config;
