import type { NextConfig } from 'next';

const config: NextConfig = {
  reactStrictMode: true,
  experimental: {
    typedRoutes: true,
    serverActions: { bodySizeLimit: '10mb' },
    optimizePackageImports: ['lucide-react', 'date-fns'],
  },
};

export default config;
