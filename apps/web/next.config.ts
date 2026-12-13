import type { NextConfig } from 'next';

/** Where the Express API listens. The browser never talks to it directly. */
const API_URL = (process.env.API_URL ?? 'http://127.0.0.1:4000').replace(/\/$/, '');

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // The shared zod DTOs are TypeScript source in the workspace.
  transpilePackages: ['@app/shared'],
  rewrites() {
    return Promise.resolve([{ source: '/api/:path*', destination: `${API_URL}/api/:path*` }]);
  },
  headers() {
    return Promise.resolve([
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'same-origin' },
          { key: 'X-Frame-Options', value: 'DENY' },
        ],
      },
    ]);
  },
};

export default nextConfig;
