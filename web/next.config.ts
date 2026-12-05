// The preliminary creator web app. It imports the back end straight from ../lib (lib/projects, lib/credits,
// lib/payments): the repository's root is Turbopack's root so files outside web/ are compiled, and `pg` is left to
// Node at run time (resolved from the repository's own node_modules, where the back end's tests use it too).
import path from 'node:path';
import type { NextConfig } from 'next';
import { STATIC_SECURITY_HEADERS } from './server/headers';

const repoRoot = path.resolve(__dirname, '..');

/**
 * The build's folder: `.next` unless VF_WEB_DIST_DIR names another, so a test (tests/helpers/web-app.ts) builds into
 * its own folder and never replaces the build another process is serving. Only `.next-<letters, digits, dashes>`.
 */
function distDir(): string {
  const v = process.env.VF_WEB_DIST_DIR?.trim();
  if (!v) return '.next';
  if (!/^\.next-[a-z0-9-]{1,40}$/.test(v)) throw new Error('VF_WEB_DIST_DIR must be .next-<a-z, 0-9, ->');
  return v;
}

const nextConfig: NextConfig = {
  distDir: distDir(),
  turbopack: { root: repoRoot },
  outputFileTracingRoot: repoRoot,
  serverExternalPackages: ['pg'],
  // The database's public CA certificate rides along with every function, so DATABASE_CA_FILE can name it on Vercel,
  // where there is no folder outside the deployment (deploy/vercel/README.md).
  outputFileTracingIncludes: { '/**': ['../deploy/vercel/supabase-ca.crt'] },
  poweredByHeader: false,
  reactStrictMode: true,
  productionBrowserSourceMaps: false,
  async headers() {
    return [
      {
        source: '/:path*',
        // Every file, the static ones included; pages and routes also get the content security policy and no-store
        // from the proxy (proxy.ts, server/headers.ts).
        headers: STATIC_SECURITY_HEADERS.map(([key, value]) => ({ key, value })),
      },
    ];
  },
};

export default nextConfig;
