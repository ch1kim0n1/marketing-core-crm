import { describe, expect, it } from 'vitest';

import { PACKAGE_NAME, stableStringify } from '../src/index.ts';

describe('@bc/domain', () => {
  it('exposes its package name', () => {
    expect(PACKAGE_NAME).toBe('@bc/domain');
  });
});

describe('stableStringify', () => {
  it('sorts object keys recursively', () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
  });

  it('produces identical output regardless of key insertion order', () => {
    const left = { x: 1, nested: { p: 'a', q: [1, 2] } };
    const right = { nested: { q: [1, 2], p: 'a' }, x: 1 };
    expect(stableStringify(left)).toBe(stableStringify(right));
  });

  it('preserves array order and drops undefined members', () => {
    expect(stableStringify({ list: [3, 1, 2], skip: undefined })).toBe('{"list":[3,1,2]}');
  });

  it('handles primitives and null', () => {
    expect(stableStringify(null)).toBe('null');
    expect(stableStringify('s')).toBe('"s"');
    expect(stableStringify(4)).toBe('4');
  });
});
