import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

// vitest runs with cwd set to this package directory.
const packageDir = process.cwd();
const repoRoot = resolve(packageDir, '../..');
const scannedDirs = ['apps/web/src', 'packages/ui/src', 'packages/twenty-ui/src/primitives'];
const scannedExtensions = new Set(['.css', '.ts', '.tsx', '.js', '.jsx', '.scss', '.sass', '.md']);

const visualVariablePattern = /background|font-color|border-color|border-radius|box-shadow|font-family|accent/;
const usagePattern = /var\(\s*(--t-[A-Za-z0-9_-]+)/g;

function collectFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      files.push(...collectFiles(full));
    } else if (scannedExtensions.has(full.slice(full.lastIndexOf('.')))) {
      files.push(full);
    }
  }
  return files;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

describe('theme completeness', () => {
  it('defines every --t-* color, radius, shadow and font variable used by apps and ui', () => {
    const used = new Set<string>();
    for (const dir of scannedDirs) {
      for (const file of collectFiles(resolve(repoRoot, dir))) {
        for (const match of readFileSync(file, 'utf8').matchAll(usagePattern)) {
          const name = match[1];
          if (name !== undefined && visualVariablePattern.test(name)) {
            used.add(name);
          }
        }
      }
    }

    const themeCss = readFileSync(resolve(packageDir, 'src/theme.css'), 'utf8');
    const missing = [...used].filter(
      (name) => !new RegExp(`${escapeRegExp(name)}\\s*:`).test(themeCss),
    );

    expect(missing, `theme.css is missing definitions for: ${missing.join(', ')}`).toEqual([]);
  });
});
