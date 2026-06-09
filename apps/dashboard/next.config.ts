import type { NextConfig } from 'next';

const sfuUrl = process.env.SFU_URL || 'http://127.0.0.1:8088';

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
        source: '/ms-sfu',
        destination: `${sfuUrl}/`,
      },
      {
        source: '/ms-sfu/:path*',
        destination: `${sfuUrl}/:path*`,
      },
    ];
  },
};

export default config;
