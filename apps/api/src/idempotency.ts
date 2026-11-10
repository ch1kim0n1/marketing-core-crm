import { createHash } from 'node:crypto';

import type { IdempotencyKey, StoredResponse, TenantTx, Uuid } from '@bc/contracts';

// Canonical JSON stringify with sorted object keys so the payload hash does not
// depend on client key order.
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const parts = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`);
  return `{${parts.join(',')}}`;
}

export function payloadSha256(value: unknown): string {
  return createHash('sha256').update(stableStringify(value), 'utf8').digest('hex');
}

export function buildIdempotencyKey(input: {
  principalId: Uuid;
  operation: string;
  key: string;
  payload: unknown;
}): IdempotencyKey {
  return {
    principalId: input.principalId,
    operation: input.operation,
    key: input.key,
    payloadSha256: payloadSha256(input.payload),
  };
}

export type { StoredResponse, TenantTx };
