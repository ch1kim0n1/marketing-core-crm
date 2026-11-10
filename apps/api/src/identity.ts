import { createHash } from 'node:crypto';

// identity_key = lowercase hex SHA256 of a length-prefixed UTF-8 issuer followed by the UTF-8 subject.
// The issuer byte length and a colon prefix the issuer so the issuer/subject boundary is unambiguous.
// packages/db must store the same value in principals.subject; see
// engineering/workspace-bootstrap-and-identity-resolution.md.
export function computeIdentityKey(issuer: string, subject: string): string {
  const iss = Buffer.from(issuer, 'utf8');
  const prefix = Buffer.from(`${iss.length}:`, 'utf8');
  const sub = Buffer.from(subject, 'utf8');
  return createHash('sha256').update(prefix).update(iss).update(sub).digest('hex');
}
