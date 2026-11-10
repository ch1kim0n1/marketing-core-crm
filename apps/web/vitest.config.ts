import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';
import type { Plugin } from 'vite';

const here = path.dirname(fileURLToPath(import.meta.url));
const twentyUiSrc = path.resolve(here, '../../packages/twenty-ui/src');

// twenty-ui icon modules import "*.svg?react" and "*.svg?url" (vite query
// convention). Vitest has no svgr pipeline, so stub them.
const svgQueryPlugin = (): Plugin => ({
  name: 'bc-svg-query',
  enforce: 'pre',
  resolveId(id) {
    if (/\.svg\?(react|url)$/.test(id)) return `\0bc-svg:${id}`;
    return null;
  },
  load(id) {
    if (!id.startsWith('\0bc-svg:')) return null;
    if (id.endsWith('?react')) {
      return [
        `import * as React from 'react';`,
        `export default function SvgIcon(props) {`,
        `  return React.createElement('svg', { ...props, 'aria-hidden': props['aria-hidden'] ?? true });`,
        `}`,
      ].join('\n');
    }
    return `export default '';`;
  },
});

export default defineConfig({
  plugins: [svgQueryPlugin()],
  resolve: {
    alias: {
      '@ui': twentyUiSrc,
      '@assets': path.join(twentyUiSrc, 'assets'),
      '@styles': path.join(twentyUiSrc, 'styles'),
      '@': path.resolve(here, 'src'),
      'twenty-ui/src': twentyUiSrc,
    },
  },
  test: {
    environment: 'jsdom',
    env: {
      NEXT_PUBLIC_API_MOCKS: '1',
      NEXT_PUBLIC_WORKSPACE_ID: 'mock-workspace',
    },
    include: ['test/**/*.test.{ts,tsx}'],
    setupFiles: ['./test/setup.ts'],
  },
});
