import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { NextConfig } from 'next';

const appDir = path.dirname(fileURLToPath(import.meta.url));
const twentyUiSrc = path.resolve(appDir, '../../packages/twenty-ui/src');

// twenty-ui scss modules expect the same sass prelude its vite config injects:
// shared abstracts resolved from packages/twenty-ui/src/styles.
const sassAdditionalData = [
  `@use 'abstracts/functions' as *;`,
  `@use 'abstracts/mixins' as *;`,
  `@use 'abstracts/breakpoints' as *;`,
  '',
].join('\n');

const nextConfig: NextConfig = {
  transpilePackages: ['twenty-ui', '@bc/ui', '@bc/brand'],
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
