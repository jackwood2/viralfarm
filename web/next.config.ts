// The preliminary creator web app. It imports the back end straight from ../lib (lib/projects, lib/credits,
// lib/payments): the repository's root is Turbopack's root so files outside web/ are compiled, and `pg` is left to
// Node at run time (resolved from the repository's own node_modules, where the back end's tests use it too).
import path from 'node:path';
import type { NextConfig } from 'next';

const repoRoot = path.resolve(__dirname, '..');

const nextConfig: NextConfig = {
  turbopack: { root: repoRoot },
  outputFileTracingRoot: repoRoot,
  serverExternalPackages: ['pg'],
  poweredByHeader: false,
  reactStrictMode: true,
  productionBrowserSourceMaps: false,
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'x-content-type-options', value: 'nosniff' },
          { key: 'x-frame-options', value: 'DENY' },
          { key: 'referrer-policy', value: 'same-origin' },
        ],
      },
    ];
  },
};

export default nextConfig;
