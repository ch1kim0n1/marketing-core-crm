import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { NextConfig } from 'next';

const appDir = path.dirname(fileURLToPath(import.meta.url));
const twentyUiSrc = path.resolve(appDir, '../../packages/twenty-ui/src');

// In crew worktrees the root node_modules can be a symlink into the main
// checkout. Turbopack only compiles files inside its filesystem root, so the
// real location of that store must be registered as an additional root.
function sharedModulesRoot(): string | null {
  try {
    return fs.realpathSync(path.resolve(appDir, '../../node_modules'));
  } catch {
    return null;
  }
}

const depsRoot = sharedModulesRoot();

// twenty-ui scss modules expect the same sass prelude its vite config injects:
// shared abstracts resolved from packages/twenty-ui/src/styles.
const sassAdditionalData = [
  `@use 'abstracts/functions' as *;`,
  `@use 'abstracts/mixins' as *;`,
  `@use 'abstracts/breakpoints' as *;`,
  '',
].join('\n');

// Same-origin API proxy: the browser calls /v1/* on this origin and Next
// forwards to the API, so oidc and dev modes need no CORS setup. MSW still
// intercepts these paths first in mock mode. API_INTERNAL_URL is server-only.
const apiInternalUrl = process.env.API_INTERNAL_URL ?? 'http://localhost:3001';

const nextConfig: NextConfig = {
  // The full-stack test run keeps its own build folder so it never reuses compiled pages that
  // were built with different NEXT_PUBLIC_* values (mock mode) by another run.
  distDir: process.env.NEXT_DIST_DIR ?? '.next',
  transpilePackages: ['twenty-ui', '@bc/ui', '@bc/brand'],
  experimental: {
    turbopackAdditionalRoots:
      depsRoot === null
        ? undefined
        : {
            sharedDeps: { path: depsRoot, ignoreIfMissing: true },
          },
  },
  async rewrites() {
    return [
      { source: '/v1/:path*', destination: `${apiInternalUrl}/v1/:path*` },
      { source: '/health-api', destination: `${apiInternalUrl}/health` },
    ];
  },
  sassOptions: {
    loadPaths: [path.join(twentyUiSrc, 'styles')],
    additionalData: sassAdditionalData,
  },
  turbopack: {
    resolveAlias: {
      '@ui': twentyUiSrc,
      '@assets': path.join(twentyUiSrc, 'assets'),
      '@styles': path.join(twentyUiSrc, 'styles'),
    },
    rules: {
      '*.svg': [
        {
          // twenty-ui icons import svg files with a ?react query (vite svgr
          // convention). Compile them to React components.
          condition: { query: /react/ },
          loaders: ['@svgr/webpack'],
          as: '*.js',
        },
        {
          // Assistant avatar art imports svg files with a ?url query.
          condition: { query: /url/ },
          type: 'asset',
        },
      ],
    },
  },
};

export default nextConfig;
