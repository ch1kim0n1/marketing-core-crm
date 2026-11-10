import { describe, expect, it } from 'vitest';

import { PACKAGE_NAME } from '../src/index.ts';

describe('@bc/semantic', () => {
  it('exposes its package name', () => {
    expect(PACKAGE_NAME).toBe('@bc/semantic');
  });
});
