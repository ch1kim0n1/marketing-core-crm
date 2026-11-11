import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';

import { createOidcVerifier } from '../../src/auth.ts';

// OIDC_ISSUER may end with '/' (Auth0 issuers do, contract v13 section 9).
// One trailing slash is stripped from both the configured issuer and the
// token iss claim before they are compared; audience validation is unchanged.

const AUDIENCE = 'bc-test';

async function setup() {
  const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true });
  const jwk = await exportJWK(publicKey);
  jwk.kid = 'issuer-key';
  jwk.alg = 'RS256';
  jwk.use = 'sig';
  const jwks = createLocalJWKSet({ keys: [jwk] });
  const sign = async (issuer: string): Promise<string> =>
    new SignJWT({})
      .setProtectedHeader({ alg: 'RS256', kid: 'issuer-key' })
      .setIssuer(issuer)
      .setAudience(AUDIENCE)
      .setSubject('person-1')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);
  return { jwks, sign };
}

describe('OIDC issuer trailing slash', () => {
  it('accepts a configured issuer with a trailing slash and a token without', async () => {
    const { jwks, sign } = await setup();
    const verifier = createOidcVerifier({
      jwks,
      issuer: 'https://idp.example/',
      audience: AUDIENCE,
    });
    const identity = await verifier.verify(await sign('https://idp.example'));
    expect(identity.subject).toBe('person-1');
  });

  it('accepts a token issuer with a trailing slash and a configured issuer without', async () => {
    const { jwks, sign } = await setup();
    const verifier = createOidcVerifier({
      jwks,
      issuer: 'https://idp.example',
      audience: AUDIENCE,
    });
    const identity = await verifier.verify(await sign('https://idp.example/'));
    expect(identity.subject).toBe('person-1');
  });

  it('accepts when both sides carry the trailing slash', async () => {
    const { jwks, sign } = await setup();
    const verifier = createOidcVerifier({
      jwks,
      issuer: 'https://idp.example/',
      audience: AUDIENCE,
    });
    const identity = await verifier.verify(await sign('https://idp.example/'));
    expect(identity.subject).toBe('person-1');
  });

  it('still rejects a different issuer', async () => {
    const { jwks, sign } = await setup();
    const verifier = createOidcVerifier({
      jwks,
      issuer: 'https://idp.example/',
      audience: AUDIENCE,
    });
    await expect(verifier.verify(await sign('https://evil.example'))).rejects.toThrow();
  });
});
