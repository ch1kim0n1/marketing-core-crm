import { createHash } from 'node:crypto';

export const PACKAGE_NAME = '@bc/domain';

// Collision-resistant principal identity from a validated OIDC issuer and
// subject: lowercase hex SHA256 of the UTF-8 byte length of iss as decimal
// ASCII, a colon, iss, then sub. Matches the workspace-bootstrap spec; stored
// in principals.subject and copied to auth_private.workspace_directory.
export function identityKey(iss: string, sub: string): string {
  const byteLength = new TextEncoder().encode(iss).byteLength;
  return createHash('sha256')
    .update(`${byteLength}:${iss}${sub}`, 'utf8')
    .digest('hex');
}

// Deterministic JSON serialization: object keys sorted recursively, arrays keep
// order, undefined object members dropped. Used for stable hashes of JSONB
// payloads (audit before/after hashes, idempotency payload digests).
export function stableStringify(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortValue);
  }
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      const member = source[key];
      if (member !== undefined) {
        out[key] = sortValue(member);
      }
    }
    return out;
  }
  return value;
}

// Hash of a plan's steps (M11b). Approval is bound to this value: the stored plan is hashed again at
// approval time and must match, so a plan cannot change between what was shown and what runs.
export function hashPlanSteps(steps: unknown): string {
  return createHash('sha256').update(stableStringify(steps), 'utf8').digest('hex');
}
