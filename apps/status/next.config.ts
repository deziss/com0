import type { NextConfig } from 'next';

const config: NextConfig = {
  reactStrictMode: true,
  // The status page polls the public /health/status endpoint; in production
  // it reads the API base from a build-time env var injected by the Helm
  // chart. Default to the local dev address.
  env: {
    NEXT_PUBLIC_STATUS_URL:
      process.env.NEXT_PUBLIC_STATUS_URL ?? 'http://localhost:3000/health/status',
  },
};

export default config;
