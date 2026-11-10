import { describe, expect, it } from 'vitest';

import { identityKey } from '../src/index.ts';

describe('identityKey', () => {
  it('matches the canonical length-prefixed issuer encoding', () => {
    // sha256("22:https://issuer.example" + "user-1") computed independently.
    expect(identityKey('https://issuer.example', 'user-1')).toBe(
      'f06b5f2d15b790f730baaf194f3d5bc8edbbe37cb55bc8c46f2dc5f571a5bfcc',
    );
  });

  it('produces the dev seed key for the local OIDC issuer', () => {
    expect(identityKey('http://localhost:58080/default', 'seed-owner-tenant-a')).toBe(
      '7122c503a84a49d8405be196d3137d3113f7e9b492eed8e3270adf61cd25941b',
    );
  });

  it('is deterministic, lowercase hex, and sensitive to both inputs', () => {
    const key = identityKey('iss', 'sub');
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(identityKey('iss', 'sub')).toBe(key);
    expect(identityKey('iss', 'sub2')).not.toBe(key);
    expect(identityKey('iss2', 'sub')).not.toBe(key);
  });
});
