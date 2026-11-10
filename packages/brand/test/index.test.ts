import { describe, expect, it } from 'vitest';

import * as brand from '../src/index.ts';

describe('@bc/brand', () => {
  it('loads', () => {
    expect(brand).toBeTypeOf('object');
  });
});
