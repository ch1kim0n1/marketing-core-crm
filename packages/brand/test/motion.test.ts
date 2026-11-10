import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

// vitest runs with cwd set to this package directory.
const motionCssPath = resolve(process.cwd(), 'src/motion.css');
const requiredClasses = [
  'bc-enter',
  'bc-stagger',
  'bc-press',
  'bc-lift',
  'bc-skeleton',
  'bc-spin',
  'bc-pulse-dot',
];

function reducedMotionBlock(css: string): string | null {
  const mediaIndex = css.search(/@media[^{]*prefers-reduced-motion/);
  if (mediaIndex === -1) {
    return null;
  }
  const openBrace = css.indexOf('{', mediaIndex);
  let depth = 0;
  for (let i = openBrace; i < css.length; i += 1) {
    if (css[i] === '{') {
      depth += 1;
    } else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        return css.slice(mediaIndex, i + 1);
      }
    }
  }
  return null;
}

describe('motion.css', () => {
  it('has a prefers-reduced-motion block containing every motion class', () => {
    const css = readFileSync(motionCssPath, 'utf8');
    const block = reducedMotionBlock(css);
    expect(block, 'motion.css has no @media (prefers-reduced-motion: reduce) block').not.toBeNull();
    for (const className of requiredClasses) {
      expect(block, `${className} is missing from the reduced-motion block`).toContain(
        `.${className}`,
      );
    }
  });
});
