import { describe, expect, it } from 'vitest';

import { identityKey } from '@bc/domain';

describe('identityKey', () => {
  it('produces a lowercase hex sha256 digest', () => {
    const key = identityKey('https://issuer.example', 'user-1');
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(key).toBe('f06b5f2d15b790f730baaf194f3d5bc8edbbe37cb55bc8c46f2dc5f571a5bfcc');
  });

  it('is deterministic', () => {
    expect(identityKey('iss', 'sub')).toBe(identityKey('iss', 'sub'));
  });

  it('changes when the subject changes', () => {
    expect(identityKey('iss', 'sub-a')).not.toBe(identityKey('iss', 'sub-b'));
  });

  it('changes when the issuer changes', () => {
    expect(identityKey('iss-a', 'sub')).not.toBe(identityKey('iss-b', 'sub'));
  });

  it('length-prefixes the issuer so boundary shifts cannot collide', () => {
    expect(identityKey('ab', 'c')).not.toBe(identityKey('a', 'bc'));
  });
});
