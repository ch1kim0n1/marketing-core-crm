import { describe, expect, it } from 'vitest';

import { computeIdentityKey } from '../../src/identity.ts';

describe('computeIdentityKey', () => {
  it('produces a lowercase hex sha256 digest', () => {
    const key = computeIdentityKey('https://issuer.example', 'user-1');
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(key).toBe('f06b5f2d15b790f730baaf194f3d5bc8edbbe37cb55bc8c46f2dc5f571a5bfcc');
  });

  it('is deterministic', () => {
    expect(computeIdentityKey('iss', 'sub')).toBe(computeIdentityKey('iss', 'sub'));
  });

  it('changes when the subject changes', () => {
    expect(computeIdentityKey('iss', 'sub-a')).not.toBe(computeIdentityKey('iss', 'sub-b'));
  });

  it('changes when the issuer changes', () => {
    expect(computeIdentityKey('iss-a', 'sub')).not.toBe(computeIdentityKey('iss-b', 'sub'));
  });

  it('length-prefixes the issuer so boundary shifts cannot collide', () => {
    expect(computeIdentityKey('ab', 'c')).not.toBe(computeIdentityKey('a', 'bc'));
  });
});
