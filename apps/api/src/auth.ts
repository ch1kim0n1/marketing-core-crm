import { decodeProtectedHeader, jwtVerify } from 'jose';

export interface VerifiedIdentity {
  readonly issuer: string;
  readonly subject: string;
  /** Optional email claim, used only by invitation accept (contract v13). */
  readonly email?: string;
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

// OIDC_ISSUER may end with '/' (Auth0 issuers do). One trailing slash is
// stripped from both sides before the iss comparison (contract v13 section 9).
function stripOneTrailingSlash(value: string): string {
  return value.endsWith('/') ? value.slice(0, -1) : value;
}

// Verifies signature, issuer, audience, exp, nbf and token type through jose.
// Any failure rejects the token.
export function createOidcVerifier(options: OidcVerifierOptions): TokenVerifier {
  const expectedIssuer = stripOneTrailingSlash(options.issuer);
  return {
    async verify(token: string): Promise<VerifiedIdentity> {
      const { payload } = await jwtVerify(token, options.jwks, {
        // Issuer is compared manually below so a trailing slash on either
        // side does not matter; jose gets no issuer option.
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
      if (
        typeof payload.iss !== 'string' ||
        stripOneTrailingSlash(payload.iss) !== expectedIssuer
      ) {
        throw new Error('token issuer does not match');
      }
      if (typeof payload.sub !== 'string') {
        throw new Error('token is missing sub claim');
      }
      return {
        issuer: payload.iss,
        subject: payload.sub,
        ...(typeof payload.email === 'string' ? { email: payload.email } : {}),
      };
    },
  };
}
