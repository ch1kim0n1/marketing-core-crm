import { decodeProtectedHeader, jwtVerify } from 'jose';

export interface VerifiedIdentity {
  readonly issuer: string;
  readonly subject: string;
}

export interface TokenVerifier {
  verify(token: string): Promise<VerifiedIdentity>;
}

type JwksResolver = Parameters<typeof jwtVerify>[1];

export interface OidcVerifierOptions {
  readonly jwks: JwksResolver;
  readonly issuer: string;
  readonly audience: string | string[];
}

// Recognized JOSE typ values for OIDC access tokens. Tokens without a typ
// header are accepted; an unrecognized typ is rejected as a non-access token.
const ALLOWED_TOKEN_TYPES = new Set(['JWT', 'at+jwt', 'application/at+jwt', 'Bearer']);

// Verifies signature, issuer, audience, exp, nbf and token type through jose.
// Any failure rejects the token.
export function createOidcVerifier(options: OidcVerifierOptions): TokenVerifier {
  return {
    async verify(token: string): Promise<VerifiedIdentity> {
      const { payload } = await jwtVerify(token, options.jwks, {
        issuer: options.issuer,
        audience: options.audience,
        // Asymmetric algorithms only; jose does not require exp unless listed here.
        algorithms: ['RS256', 'PS256', 'ES256', 'EdDSA'],
        requiredClaims: ['exp', 'iss', 'sub'],
        clockTolerance: 30,
      });
      const header = decodeProtectedHeader(token);
      if (typeof header.typ === 'string' && !ALLOWED_TOKEN_TYPES.has(header.typ)) {
        throw new Error('unsupported token type');
      }
      if (typeof payload.iss !== 'string' || typeof payload.sub !== 'string') {
        throw new Error('token is missing iss or sub claims');
      }
      return { issuer: payload.iss, subject: payload.sub };
    },
  };
}
